import Foundation
import ImageIO
import UniformTypeIdentifiers
@preconcurrency import AVFoundation

private actor RestoredDirectories {
    var paths = Set<URL>()
    func record(_ file: URL) { paths.insert(file.deletingLastPathComponent()) }
}

@main private enum SampleChecks {
    static func main() async throws {
        if CommandLine.arguments.dropFirst().first == "--receiver" {
            try await checkReceiver()
            return
        }
        let fm = FileManager.default
        let scratch = URL(fileURLWithPath: CommandLine.arguments[1])
        let prior = scratch.appending(path: "LuminaSample-" + UUID().uuidString)
        let unrelated = scratch.appending(path: "LuminaSample-personal")
        let link = scratch.appending(path: "LuminaSample-" + UUID().uuidString)
        try fm.createDirectory(at: prior, withIntermediateDirectories: false)
        try fm.createDirectory(at: unrelated, withIntermediateDirectories: false)
        try fm.createSymbolicLink(at: link, withDestinationURL: unrelated)
        BackupSample.cleanInterruptedSamples(in: scratch)
        precondition(!fm.fileExists(atPath: prior.path))
        precondition(fm.fileExists(atPath: unrelated.path) && fm.fileExists(atPath: link.path))
        let picture = URL(fileURLWithPath: CommandLine.arguments[2])
        let clip = scratch.appending(path: "test.mov")
        let pairID = UUID().uuidString
        try await movie(at: clip, pairID: pairID)
        let photo = try Data(contentsOf: picture)
        let video = try Data(contentsOf: clip)
        let directories = RestoredDirectories()

        func receipt(_ files: [(URL,String)]) throws -> Receipt {
            let parts = try files.map { try AssetPart.hash($0.0, role: $0.1, filename: $0.0.lastPathComponent) }
            return Receipt(id: "mock", label: "sample", parts: parts, totalBytes: parts.reduce(0) { $0 + $1.bytes },
                reused: false, fromLocalCache: true, cleanupAllowedByAsset: false, backupVerified: false,
                serverEligible: false, syntheticOnly: true, ingestStatus: "pending", receiptId: String(repeating: "f", count: 64),
                isVideo: parts.first?.role == "video", scope: "test", resourceCount: files.count)
        }

        func inspect(_ row: Receipt, _ blobs: [Data]) async throws -> String {
            try await BackupSample.run(row) { index, destination in
                await directories.record(destination)
                precondition(!FileManager.default.fileExists(atPath: destination.path))
                try blobs[index].write(to: destination)
            }
        }
        let still = try receipt([(picture,"photo")])
        let suite = "lumina.test." + UUID().uuidString
        let preferences = UserDefaults(suiteName: suite)!
        defer { preferences.removePersistentDomain(forName: suite) }
        var observed = still
        observed.scope = String(repeating: "a", count: 64)
        let summary = BackupSampleSummary(date: Date(timeIntervalSince1970: 1_700_000_000), selected: 1, completed: 1, passed: 1)
        summary.save(for: [observed], defaults: preferences)
        precondition(BackupSampleSummary.last(scope: observed.scope, defaults: preferences) == nil)
        observed.syntheticOnly = false
        summary.save(for: [observed], defaults: preferences)
        precondition(BackupSampleSummary.last(scope: observed.scope, defaults: preferences) == summary)
        precondition(BackupSampleSummary.last(scope: String(repeating: "b", count: 64), defaults: preferences) == nil)
        let incomplete = BackupSampleSummary(date: Date(), selected: 1, completed: 0, passed: 0)
        incomplete.save(for: [observed], defaults: preferences)
        precondition(BackupSampleSummary.last(scope: observed.scope, defaults: preferences)?.complete == false)
        let saved = try JSONEncoder().encode(summary)
        let fields = try JSONSerialization.jsonObject(with: saved) as! [String: Any]
        precondition(Set(fields.keys) == ["date", "selected", "completed", "passed"])
        let restored = try await inspect(still, [photo])
        precondition(restored.contains("照片已解码") && !still.verifiedBackup)
        let movieRow = try receipt([(clip,"video")])
        let motion = try await inspect(movieRow, [video])
        precondition(motion.contains("抽帧成功"))
        do { _ = try await inspect(still,[Data(repeating: 0, count: photo.count)]); fatalError("accepted changed bytes") }
        catch BackupSample.Issue.integrity {}
        let corrupted = scratch.appending(path: "broken.mov")
        try Data("not a movie".utf8).write(to: corrupted)
        do {
            _ = try await inspect(try receipt([(corrupted,"video")]),[try Data(contentsOf: corrupted)])
            fatalError("accepted a non-playable file")
        } catch BackupSample.Issue.movie {}
        do {
            _ = try await inspect(try receipt([(corrupted,"photo")]),[try Data(contentsOf: corrupted)])
            fatalError("accepted a non-image")
        } catch BackupSample.Issue.photo {}
        let stillURL = scratch.appending(path: "paired.jpg")
        let paired = try liveStill(picture, identifier: pairID)
        try paired.write(to: stillURL)
        let pair = try receipt([(stillURL,"live-photo"),(clip,"live-video")])
        let liveResult = try await inspect(pair, [paired, video])
        precondition(liveResult.contains("实况配对一致"))
        // The read-back path must work using only a reopened recovery manifest,
        // including legacy receipts without an explicit resource count.
        var source = pair
        source.scope = observed.scope
        source.syntheticOnly = false
        source.cleanupAllowedByAsset = true
        source.resourceCount = nil
        let indexURL = scratch.appending(path: "recovery.sqlite")
        let recoveryScope = try TransferStore.RecoveryScope(receiver: source.scope, device: "phone", token: "original")
        try TransferStore(url: indexURL).preserveForSampling([source], scope: recoveryScope)
        let recovered = try TransferStore(url: indexURL).recoveryPage(scope: recoveryScope, after: nil)
        precondition(recovered.receipts.count == 1 && recovered.invalid == 0)
        let archived = recovered.receipts[0]
        precondition(archived.parts == source.parts && archived.receiptId == source.receiptId)
        precondition(BackupSample.eligible(archived) && !archived.verifiedBackup && !archived.cleanupAllowedByAsset)
        let readBack = try await inspect(archived, [paired, video])
        precondition(readBack.contains("实况配对一致"))
        let other = try liveStill(picture, identifier: UUID().uuidString)
        try other.write(to: stillURL)
        let wrong = try receipt([(stillURL,"live-photo"),(clip,"live-video")])
        do { _ = try await inspect(wrong, [other,video]); fatalError("accepted a different content identifier") }
        catch BackupSample.Issue.pair {}
        let live = try receipt([(picture,"live-photo"),(clip,"live-video")])
        precondition(BackupSample.eligible(live))
        do { _ = try await inspect(live, [photo,video]); fatalError("accepted an unpaired live photo") }
        catch BackupSample.Issue.pair {}
        precondition(BackupSample.matches(pairID, pairID.lowercased()))
        precondition(!BackupSample.matches("", "") && !BackupSample.matches(nil,nil) && !BackupSample.matches("x","y"))
        var partial = live
        partial.parts.removeLast()
        precondition(!BackupSample.eligible(partial))
        var invalid = live
        invalid.parts[0].sha256 = String(repeating: "x", count: 64)
        precondition(!BackupSample.eligible(invalid))
        invalid = live
        invalid.totalBytes += 1
        precondition(!BackupSample.eligible(invalid))
        try paired.write(to: stillURL)
        do {
            _ = try await BackupSample.run(live) { _, url in
                await directories.record(url)
                try photo.write(to: url)
                throw CancellationError()
            }
            fatalError("ignored cancellation")
        } catch is CancellationError {}
        let paths = await directories.paths
        precondition(paths.count == 10 && paths.allSatisfy { !fm.fileExists(atPath: $0.path) })
        let preserved = try Data(contentsOf: picture)
        precondition(preserved == photo)
        print("PASS sample restore: HEIC decode, real video playback probes, integrity, damaged formats, matching and mismatched JPEG / MOV identifiers, cancellation and scratch cleanup")
    }

    private static func checkReceiver() async throws {
        struct Receiver: Decodable {
            let port, redirectPort: UInt16
            let token, serverId, targetId, deviceId: String
            let samples: [Receipt]
        }
        let fixture = try JSONDecoder().decode(Receiver.self, from: FileHandle.standardInput.readDataToEndOfFile())
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        func get(_ row: Receipt, port: UInt16, device: String) async throws -> String {
            var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/v1/restore/sample")!)
            request.httpMethod = "POST"
            request.setValue("Bearer " + fixture.token, forHTTPHeaderField: "Authorization")
            return try await BackupSample.restore(row, serverId: fixture.serverId, targetId: fixture.targetId,
                deviceId: device, request: request, session: session)
        }
        precondition(fixture.samples.count == 7)
        for (index, detail) in ["照片已解码", "抽帧成功", "实况配对一致"].enumerated() {
            let report = try await get(fixture.samples[index], port: fixture.port, device: fixture.deviceId)
            precondition(report.contains(detail))
        }
        do {
            _ = try await get(fixture.samples[3], port: fixture.port, device: fixture.deviceId)
            fatalError("read a primary without a backup")
        } catch BackupSample.Issue.missing {}
        let edited = fixture.samples[4]
        precondition(edited.hasCompleteInventory && !edited.verifiedBackup && edited.hasEditAttachment)
        let all = try await get(edited, port: fixture.port, device: fixture.deviceId)
        precondition(all.contains("4 个资源读回一致") && all.contains("原片和编辑后照片已解码"))
        do {
            _ = try await get(fixture.samples[5], port: fixture.port, device: fixture.deviceId)
            fatalError("accepted a missing edit attachment")
        } catch BackupSample.Issue.missing {}
        do {
            _ = try await get(fixture.samples[6], port: fixture.port, device: fixture.deviceId)
            fatalError("accepted an unreadable edited image")
        } catch BackupSample.Issue.photo {}
        print("PASS edited photo: four independent resources, missing attachment and unreadable render")
        do {
            _ = try await get(fixture.samples[0], port: fixture.port, device: "different")
            fatalError("restored for a different device")
        } catch BackupSample.Issue.owner {}
        do {
            _ = try await get(fixture.samples[0], port: fixture.redirectPort, device: fixture.deviceId)
            fatalError("followed a restore redirect")
        } catch BackupSample.Issue.rejected(307) {}
        print("PASS Swift receiver loopback: photo, video, Live pair, missing backup, mismatched device and redirect refusal")
    }

    // Assemble a minimal synthetic JPEG EXIF maker note. ImageIO strips
    // custom camera fields when exporting a new JPEG from CGImage.
    private static func liveStill(_ source: URL, identifier: String) throws -> Data {
        func short(_ value: Int) -> Data {
            var number = UInt16(value).bigEndian
            return withUnsafeBytes(of: &number) { Data($0) }
        }
        func long(_ value: Int) -> Data {
            var number = UInt32(value).bigEndian
            return withUnsafeBytes(of: &number) { Data($0) }
        }
        func entry(_ tag: Int, _ type: Int, _ count: Int, _ offset: Int) -> Data {
            short(tag) + short(type) + long(count) + long(offset)
        }
        let value = Data((identifier + "\0").utf8)
        var note = Data("Apple iOS\0".utf8) + short(1) + Data("MM".utf8)
        note += short(1) + entry(17, 2, value.count, 32) + long(0) + value
        var tiff = Data("MM".utf8) + short(42) + long(8)
        tiff += short(3) + entry(0x010f, 2, 6, 50) + entry(0x0110, 2, 10, 56)
        tiff += entry(0x8769, 4, 1, 66) + long(0) + Data("Apple\0iPhone 18\0".utf8)
        precondition(tiff.count == 66)
        tiff += short(2) + entry(0x9000, 7, 4, 0x30323331)
        tiff += entry(0x927c, 7, note.count, 96) + long(0) + note
        let exif = Data("Exif\0\0".utf8) + tiff
        let jpeg = NSMutableData()
        guard let image = CGImageSourceCreateWithURL(source as CFURL, nil),
              let frame = CGImageSourceCreateImageAtIndex(image, 0, nil),
              let output = CGImageDestinationCreateWithData(jpeg, UTType.jpeg.identifier as CFString, 1, nil)
        else { throw BackupSample.Issue.photo }
        CGImageDestinationAddImage(output, frame, nil)
        guard CGImageDestinationFinalize(output) else { throw BackupSample.Issue.photo }
        return Data([0xff,0xd8,0xff,0xe1]) + short(exif.count + 2) + exif + (jpeg as Data).dropFirst(2)
    }

    private static func movie(at file: URL, pairID: String) async throws {
        let writer = try AVAssetWriter(outputURL: file, fileType: .mov)
        let identifier = AVMutableMetadataItem()
        identifier.identifier = .quickTimeMetadataContentIdentifier
        identifier.value = pairID as NSString
        writer.metadata = [identifier]
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 64, AVVideoHeightKey: 64
        ])
        let attributes = CVPixelBufferCreationAttributes(pixelFormatType: .init(rawValue: kCVPixelFormatType_32BGRA),
                                                          size: .init(width: 64, height: 64))
        let receiver = writer.inputPixelBufferReceiver(for: input, pixelBufferAttributes: attributes)
        try writer.start()
        writer.startSession(atSourceTime: .zero)
        for i in 0..<8 {
            let frame = try CVMutablePixelBuffer(attributes)
            frame.withUnsafeBuffer { pixel in
                CVPixelBufferLockBaseAddress(pixel, [])
                memset(CVPixelBufferGetBaseAddress(pixel), Int32(i * 30), CVPixelBufferGetBytesPerRow(pixel) * 64)
                CVPixelBufferUnlockBaseAddress(pixel, [])
            }
            try await receiver.append(CVReadOnlyPixelBuffer(frame), with: CMTime(value: Int64(i), timescale: 8))
        }
        receiver.finish()
        await writer.finishWriting()
        guard writer.status == .completed else { throw writer.error ?? BackupSample.Issue.movie }
    }
}
