import Foundation

// MARK: - Background URLSession Upload Runner

// A large upload can have several files and chunks in flight. Only hold one
// frame's plaintext and ciphertext in memory at a time, off the main actor.
private actor UploadSealer {
    func write(_ seal: SealedUpload, source: URL, ticket: String, output: URL) throws {
        try Task.checkCancellation()
        do { try seal.seal(file: source, ticket: ticket, to: output) }
        catch SealedUpload.Failure.changedSource { throw TransferError.changedAsset }
    }
}

// sessionLock serializes access to the lazy sessions. lock protects pending uploads and
// finish events. Only the callback that removes a pending entry may resume its continuation.
final class BackgroundUploadRunner: NSObject, URLSessionTaskDelegate, URLSessionDataDelegate, @unchecked Sendable {
    static let shared = BackgroundUploadRunner()

    private struct PendingUpload {
        var continuation: CheckedContinuation<(Data, URLResponse), Error>
        let requestedURL: URL?
        var redirected = false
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
    static let wifiIdentifier = "com.jinfang.luminatransfer.bg.wifi.v1"
    static let identifiers: Set<String> = [identifier, wifiIdentifier]
    private var pending: [TaskKey: PendingUpload] = [:]
    private var redirects = UploadRedirectPolicy()
    private var finishHandlers: [String: [@Sendable () -> Void]] = [:]
    private var finishedEvents = Set<String>()
    private let sessionLock = NSLock()
    private let launchID = UUID().uuidString
    private let sealer = UploadSealer()

    private func makeBackgroundSession(identifier: String, allowsCellular: Bool) -> URLSession {
        let cfg = URLSessionConfiguration.background(withIdentifier: identifier)
        cfg.httpShouldSetCookies = false
        cfg.httpCookieStorage = nil
        cfg.urlCredentialStorage = nil
        cfg.urlCache = nil
        cfg.allowsCellularAccess = allowsCellular
        cfg.isDiscretionary = false
        cfg.sessionSendsLaunchEvents = true
        cfg.timeoutIntervalForRequest = 180
        cfg.timeoutIntervalForResource = 900
        return URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
    }

    private lazy var bgCellularSession: URLSession = makeBackgroundSession(identifier: Self.identifier, allowsCellular: true)
    private lazy var bgWifiSession: URLSession = makeBackgroundSession(identifier: Self.wifiIdentifier, allowsCellular: false)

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

    func reconnect(identifier: String = BackgroundUploadRunner.identifier, completion: @escaping @Sendable () -> Void) {
        let alreadyFinished = lock.withLock { () -> Bool in
            if finishedEvents.remove(identifier) != nil { return true }
            finishHandlers[identifier, default: []].append(completion)
            return false
        }
        reconcile(identifier: identifier)
        if alreadyFinished {
            DispatchQueue.main.async { completion() }
        }
    }

    // The durable upload queue is authoritative. A task left by a terminated
    // process has no continuation. Re-probe its chunks instead of accepting a
    // late HTTP completion as a receipt or running two writers for one part.
    func reconcile(identifier: String? = nil) {
        let sessions: [URLSession] = sessionLock.withLock {
            switch identifier {
            case Self.identifier: [bgCellularSession]
            case Self.wifiIdentifier: [bgWifiSession]
            default: [bgWifiSession, bgCellularSession]
            }
        }
        for session in sessions {
            session.getAllTasks { [weak self] tasks in
                guard let self else { return }
                // A new task becomes visible to getAllTasks before its owner
                // tag is assigned. Wait for creation and tagging to finish.
                let stale = self.sessionLock.withLock {
                    tasks.filter { $0.taskDescription != self.launchID }
                }
                for task in stale {
                    task.cancel()
                }
            }
        }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        guard let id = session.configuration.identifier, Self.identifiers.contains(id) else { return }
        let handlers = lock.withLock { () -> [@Sendable () -> Void] in
            let existing = finishHandlers.removeValue(forKey: id) ?? []
            if existing.isEmpty { finishedEvents.insert(id) }
            return existing
        }
        if !handlers.isEmpty {
            DispatchQueue.main.async { for completion in handlers { completion() } }
        }
    }

    // Requests with credentials and original bytes always use the ephemeral
    // session. Its delegate can refuse a redirect before a second request.
    func uploadFile(
        _ fileURL: URL,
        request: URLRequest,
        onProgress: (@Sendable (Int64, Int64) -> Void)? = nil
    ) async throws -> (Data, URLResponse) {
        let session = sessionLock.withLock { fgSession }
        let task = session.uploadTask(with: request, fromFile: fileURL)
        return try await run(session, task: task, requestedURL: request.url, onProgress: onProgress)
    }

    // This is the only path that submits files to a system-managed session.
    // Neither the caller's request nor its source file can reach uploadTask.
    func uploadSealed(
        _ seal: SealedUpload, source: URL, stageDir: URL, base: URL, ticket: String,
        allowsCellular: Bool, checkBackgroundAccess: @Sendable () throws -> Bool,
        onProgress: (@Sendable (Int64, Int64) -> Void)? = nil
    ) async throws -> (Data, URLResponse) {
        let request = try seal.backgroundRequest(base: base, ticket: ticket, allowsCellular: allowsCellular)
        let output = stageDir.appending(path: "sealed-" + UUID().uuidString + ".bin")
        defer { try? FileManager.default.removeItem(at: output) }
        try await sealer.write(seal, source: source, ticket: ticket, output: output)
        try Task.checkCancellation()
        let confirmed = try checkBackgroundAccess()
        let background = confirmed && lock.withLock { redirects.allowsBackground(request.url) }
        let (session, task) = sessionLock.withLock {
            let session = background ? (allowsCellular ? bgCellularSession : bgWifiSession) : fgSession
            let task = session.uploadTask(with: request, fromFile: output)
            task.taskDescription = launchID
            return (session, task)
        }
        let bytes = Int64(seal.request.bytes)
        return try await run(session, task: task, requestedURL: request.url) { sent, _ in
            onProgress?(min(bytes, sent), bytes)
        }
    }

    private func run(_ session: URLSession, task: URLSessionUploadTask, requestedURL: URL?,
                     onProgress: (@Sendable (Int64, Int64) -> Void)?) async throws -> (Data, URLResponse) {
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                lock.lock()
                guard !Task.isCancelled, task.state == .suspended else {
                    lock.unlock()
                    task.cancel()
                    continuation.resume(throwing: CancellationError())
                    return
                }
                pending[TaskKey(session, task)] = PendingUpload(
                    continuation: continuation,
                    requestedURL: requestedURL,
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
        recordRedirect(session, task)
        completionHandler(nil)
    }

    // A redirect chain may return to the original URL. Metrics can expose
    // the intermediate hops even if the system skipped the redirect delegate.
    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        if metrics.redirectCount > 0 { recordRedirect(session, task) }
    }

    private func recordRedirect(_ session: URLSession, _ task: URLSessionTask) {
        let key = TaskKey(session, task)
        lock.withLock {
            pending[key]?.redirected = true
            redirects.recordRedirect(from: task.originalRequest?.url)
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock()
        let entry = pending.removeValue(forKey: TaskKey(session, task))
        if let requested = entry?.requestedURL, let final = task.response?.url, final != requested {
            redirects.recordRedirect(from: requested)
        }
        lock.unlock()
        guard let entry else { return }
        if entry.redirected {
            entry.continuation.resume(throwing: TransferError.wrongReceipt)
        } else if let error {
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
