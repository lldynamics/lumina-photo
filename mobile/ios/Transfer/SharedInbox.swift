import Foundation
import UniformTypeIdentifiers

/// Only the published, single-file UUID folders created by the share extension are eligible.
struct ShareCopy: Identifiable, Equatable, Sendable {
    let id: URL
    let bytes: Int
    let modified: Date
    let inode: UInt64

    init(_ url: URL) throws {
        let folder = url.deletingLastPathComponent()
        let fm = FileManager.default
        guard let inbox = TransferSnapshot.inbox,
              folder.deletingLastPathComponent().standardizedFileURL.path == inbox.standardizedFileURL.path,
              UUID(uuidString: folder.lastPathComponent) != nil,
              try folder.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink == false,
              try fm.contentsOfDirectory(atPath: folder.path) == [url.lastPathComponent]
        else { throw TransferError.changedAsset }
        let attributes = try fm.attributesOfItem(atPath: url.path)
        guard attributes[.type] as? FileAttributeType == .typeRegular,
              let size = attributes[.size] as? NSNumber,
              let timestamp = attributes[.modificationDate] as? Date,
              let fileID = attributes[.systemFileNumber] as? NSNumber else { throw TransferError.changedAsset }
        id = url
        bytes = size.intValue
        modified = timestamp
        inode = fileID.uint64Value
    }

    func check() throws {
        guard try ShareCopy(id) == self else { throw TransferError.changedAsset }
    }

    func discard() throws {
        try check()
        try FileManager.default.removeItem(at: id)
        // rmdir never recursively removes a new file published in the meantime.
        _ = id.deletingLastPathComponent().withUnsafeFileSystemRepresentation { path in
            path.map { rmdir($0) }
        }
    }
}

struct ShareUpload: Identifiable {
    let id = UUID()
    let client: NASClient
    let generation: UUID
    let scope: String
    let copies: [ShareCopy]
}

extension TransferAutomation {
    func refreshShares() {
        guard let inbox = TransferSnapshot.inbox else { pendingShares = []; return }
        let fm = FileManager.default
        let folders = (try? fm.contentsOfDirectory(at: inbox, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        for dir in folders where dir.lastPathComponent.hasPrefix(".") {
            guard UUID(uuidString: String(dir.lastPathComponent.dropFirst())) != nil,
                  let info = try? dir.resourceValues(forKeys: [.contentModificationDateKey, .isDirectoryKey, .isSymbolicLinkKey]),
                  info.isDirectory == true, info.isSymbolicLink == false,
                  let date = info.contentModificationDate, date.timeIntervalSinceNow < -86400 else { continue }
            try? fm.removeItem(at: dir)
        }
        pendingShares = folders.compactMap { dir -> URL? in
            guard UUID(uuidString: dir.lastPathComponent) != nil,
                  let files = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil), files.count == 1,
                  let file = files.first, (try? ShareCopy(file)) != nil else { return nil }
            return file
        }.sorted {
            $0.lastPathComponent == $1.lastPathComponent ? $0.path < $1.path : $0.lastPathComponent < $1.lastPathComponent
        }
    }

    func discardShare(_ copy: ShareCopy) {
        guard !shareBusy, pendingShares.contains(copy.id) else { return }
        do { try copy.discard() }
        catch { work.message = "暂存副本已变化或无法移除，请重新查看。" }
        refreshShares()
        publish(force: true)
    }

    @discardableResult
    func discardShares(_ copies: [ShareCopy]) -> Int {
        guard !shareBusy, !copies.isEmpty else { return 0 }
        let allowed = Set(pendingShares)
        var removed = 0
        var failed = 0
        for copy in copies where allowed.contains(copy.id) {
            do {
                try copy.discard()
                removed += 1
            } catch {
                failed += 1
            }
        }
        if failed > 0 {
            work.message = "已丢弃 \(removed) 项暂存副本，\(failed) 项已变化或无法移除。"
        } else if removed > 0 {
            work.message = "已丢弃 \(removed) 项暂存副本，系统原件保持不变。"
        }
        refreshShares()
        publish(force: true)
        return removed
    }

    func prepareShares(_ files: [URL], client: NASClient) async throws -> ShareUpload {
        guard !shareBusy, !work.running, !autoRunning, !files.isEmpty,
              Set(files).count == files.count, Set(files).isSubset(of: Set(pendingShares))
        else { throw TransferError.changedAsset }
        shareBusy = true
        defer { shareBusy = false }
        let copies = try files.map(ShareCopy.init)
        let (route, status) = try await resolveReceiver(endpoint: client.canonicalEndpoint, token: client.token)
        let scope = route.scope(for: status)
        guard scope.stable else { throw TransferError.changedTarget }
        try Task.checkCancellation()
        return ShareUpload(client: route, generation: work.queueGeneration, scope: scope.key, copies: copies)
    }

    func sendShares(_ batch: ShareUpload, progress: (@MainActor (Int, Int, String) -> Void)? = nil) async {
        guard !shareBusy, !work.running, !autoRunning, !work.preparingQueue, !work.preflighting else { return }
        shareBusy = true
        let total = batch.copies.count
        defer {
            progress?(total, total, "")
            shareBusy = false
            refreshShares()
            publish(force: true)
        }
        var count = 0
        var waiting = 0
        var errors = [String]()
        do {
            // Revalidate the pairing on confirmation. The verified LAN/WAN
            // address may have changed while the user reviewed the files.
            guard work.queueGeneration == batch.generation else { throw TransferError.changedTarget }
            let (route, initial) = try await resolveReceiver(
                endpoint: batch.client.canonicalEndpoint, token: batch.client.token, scope: batch.scope
            )
            let client = try route.boundForWriting(initial)
            for (index, copy) in batch.copies.enumerated() {
                try Task.checkCancellation()
                if ProcessInfo.processInfo.thermalState == .critical {
                    errors.append("设备温度过高，已暂停发送。")
                    break
                }
                progress?(index, total, copy.id.lastPathComponent)
                let status = index == 0 ? initial : try await client.fetchStatus()
                guard work.queueGeneration == batch.generation, client.scope(for: status).key == batch.scope else {
                    throw TransferError.changedTarget
                }
                do {
                    try copy.check()
                    let file = copy.id
                    let name = file.lastPathComponent
                    guard copy.bytes > 0, let type = UTType(filenameExtension: file.pathExtension),
                          type.conforms(to: .image) || type.conforms(to: .movie) else { throw TransferError.unsupported }
                    if let maxBytes = status.maxResourceBytes, copy.bytes > maxBytes {
                        throw TransferError.unsupported
                    }
                    let role = type.conforms(to: .image) ? "photo" : "video"
                    let part = try await Task.detached { try UploadModel.hash(file, role: role, filename: name) }.value
                    try copy.check()
                    if try await !client.verify([part]).complete {
                        // Hashing a large shared video can outlast a network change.
                        // Check again before sending the first file byte.
                        let destination = try await client.fetchStatus()
                        guard work.queueGeneration == batch.generation,
                              client.scope(for: destination).key == batch.scope else { throw TransferError.changedTarget }
                        try Task.checkCancellation()
                        var scratch = FileManager.default.temporaryDirectory.appending(path: "lumina-stage-" + UUID().uuidString)
                        try FileManager.default.createDirectory(
                            at: scratch,
                            withIntermediateDirectories: false,
                            attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
                        )
                        var flags = URLResourceValues()
                        flags.isExcludedFromBackup = true
                        try? scratch.setResourceValues(flags)
                        defer { try? FileManager.default.removeItem(at: scratch) }
                        try copy.check()
                        try await client.uploadSmart(
                            part,
                            file: file,
                            stageDir: scratch,
                            useBackground: work.useBackgroundSession,
                            supportsChunked: destination.chunkedUploadSupported == true,
                            preferredChunkSize: destination.chunkSizeBytes
                        )
                    }
                    guard try await client.verify([part]).complete else { throw TransferError.wrongReceipt }
                    let current = try await client.fetchStatus()
                    guard work.queueGeneration == batch.generation, client.scope(for: current).key == batch.scope else {
                        throw TransferError.changedTarget
                    }
                    try copy.check()
                    try Task.checkCancellation()
                    let mtime = (try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate)
                        .map { Int64(($0.timeIntervalSince1970 * 1000).rounded()) }
                    let receipt = try await client.commitItem(filename: name, albumName: "系统分享", mtimeMs: mtime, parts: [part])
                    work.galleryChanges.remoteChanged = true
                    if current.exportEnabled == true && !["imported", "duplicate"].contains(receipt.ingestStatus) {
                        waiting += 1
                        continue
                    }
                    try copy.discard()
                    count += 1
                } catch TransferError.changedTarget { throw TransferError.changedTarget }
                catch is CancellationError { throw CancellationError() }
                catch { errors.append("\(copy.id.lastPathComponent)：\(error.localizedDescription)") }
            }
        } catch { errors.append(error.localizedDescription) }
        if count > 0 || waiting > 0 { work.publishGalleryChanges() }
        let errorSummary = errors.isEmpty ? "" : " 失败 \(errors.count) 项：" + errors.prefix(2).joined(separator: "；")
        work.message = "分享副本已确认 \(count) 项，待入库 \(waiting) 项。\(errorSummary)"
    }
}
