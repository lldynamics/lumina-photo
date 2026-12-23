import Foundation

// MARK: - Background URLSession Upload Runner

final class BackgroundUploadRunner: NSObject, URLSessionTaskDelegate, URLSessionDataDelegate, @unchecked Sendable {
    static let shared = BackgroundUploadRunner()

    private struct PendingUpload {
        var continuation: CheckedContinuation<(Data, URLResponse), Error>
        let requestedURL: URL?
        var buffer: Data
        var onProgress: (@Sendable (Int64, Int64) -> Void)?
    }

    private let lock = NSLock()
    private struct TaskKey: Hashable {
        var session: ObjectIdentifier
        var task: Int
        init(_ session: URLSession, _ task: URLSessionTask) {
            self.session = ObjectIdentifier(session)
            self.task = task.taskIdentifier
        }
    }
    static let identifier = "com.jinfang.luminatransfer.bg.v1"
    private var pending: [TaskKey: PendingUpload] = [:]
    private var finishHandlers: [@Sendable () -> Void] = []
    private let sessionLock = NSLock()
    private let launchID = UUID().uuidString

    private lazy var bgSession: URLSession = {
        let cfg = URLSessionConfiguration.background(withIdentifier: Self.identifier)
        cfg.httpShouldSetCookies = false
        cfg.httpCookieStorage = nil
        cfg.urlCredentialStorage = nil
        cfg.urlCache = nil
        cfg.allowsCellularAccess = true
        cfg.isDiscretionary = false
        cfg.sessionSendsLaunchEvents = true
        cfg.timeoutIntervalForRequest = 180
        cfg.timeoutIntervalForResource = 900
        return URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    }()

    private lazy var fgSession: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpShouldSetCookies = false
        cfg.httpCookieStorage = nil
        cfg.urlCredentialStorage = nil
        cfg.urlCache = nil
        cfg.allowsCellularAccess = true
        cfg.timeoutIntervalForRequest = 180
        cfg.timeoutIntervalForResource = 1800
        return URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    }()

    func reconnect(completion: @escaping @Sendable () -> Void) {
        lock.withLock { finishHandlers.append(completion) }
        reconcile()
    }

    // The durable upload queue is authoritative. A task left by a terminated
    // process has no continuation. Re-probe its chunks instead of accepting a
    // late HTTP completion as a receipt or running two writers for one part.
    func reconcile() {
        let session = sessionLock.withLock { bgSession }
        session.getAllTasks { [weak self] tasks in
            guard let self else { return }
            for task in tasks where task.taskDescription != self.launchID {
                task.cancel()
            }
        }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        guard session.configuration.identifier == Self.identifier else { return }
        let handlers = lock.withLock {
            let copy = finishHandlers
            finishHandlers.removeAll()
            return copy
        }
        DispatchQueue.main.async { for completion in handlers { completion() } }
    }

    func uploadFile(
        _ fileURL: URL,
        request: URLRequest,
        useBackground: Bool,
        onProgress: (@Sendable (Int64, Int64) -> Void)? = nil
    ) async throws -> (Data, URLResponse) {
        let session = sessionLock.withLock { useBackground ? bgSession : fgSession }
        let task = session.uploadTask(with: request, fromFile: fileURL)
        task.taskDescription = launchID
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                lock.lock()
                guard !Task.isCancelled else {
                    lock.unlock()
                    task.cancel()
                    continuation.resume(throwing: CancellationError())
                    return
                }
                pending[TaskKey(session, task)] = PendingUpload(
                    continuation: continuation,
                    requestedURL: request.url,
                    buffer: Data(),
                    onProgress: onProgress
                )
                lock.unlock()
                task.resume()
            }
        } onCancel: {
            let registered = self.lock.withLock { self.pending[TaskKey(session, task)] != nil }
            if registered { task.cancel() }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        lock.lock()
        let cb = pending[TaskKey(session, task)]?.onProgress
        lock.unlock()
        cb?(totalBytesSent, totalBytesExpectedToSend)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.lock()
        let key = TaskKey(session, dataTask)
        guard let count = pending[key]?.buffer.count else { lock.unlock(); return }
        guard data.count <= 1024 * 1024 - count else {
            let entry = pending.removeValue(forKey: key)
            lock.unlock()
            dataTask.cancel()
            entry?.continuation.resume(throwing: TransferError.wrongReceipt)
            return
        }
        pending[key]?.buffer.append(data)
        lock.unlock()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        let entry = pending.removeValue(forKey: TaskKey(session, task))
        lock.unlock()
        guard let entry else { return }
        if let error {
            if (error as NSError).code == NSURLErrorCancelled {
                entry.continuation.resume(throwing: CancellationError())
            } else {
                entry.continuation.resume(throwing: error)
            }
        } else if let response = task.response, let requestedURL = entry.requestedURL,
                  response.url == requestedURL, task.currentRequest?.url == requestedURL {
            // A system-managed transfer can complete without a redirect callback.
            // Never accept a receipt from a different endpoint.
            entry.continuation.resume(returning: (entry.buffer, response))
        } else {
            entry.continuation.resume(throwing: TransferError.wrongReceipt)
        }
    }
}
