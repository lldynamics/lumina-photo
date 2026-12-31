import CryptoKit
import Foundation
import ImageIO
import os
import Photos

// A quick import saves one file per selection. A rendered copy must never
// silently turn into the unedited original if Photos reports an adjustment.
enum VaultImportVersion: Hashable, Sendable {
    case original, rendered

    func resourceIndex(movie: Bool, types: [PHAssetResourceType]) -> Int? {
        let original: PHAssetResourceType = movie ? .video : .photo
        if self == .rendered {
            let rendered: PHAssetResourceType = movie ? .fullSizeVideo : .fullSizePhoto
            if let index = types.firstIndex(of: rendered) { return index }
            if types.contains(where: {
                [.adjustmentData, .adjustmentBasePhoto, .adjustmentBasePairedVideo, .adjustmentBaseVideo].contains($0)
            }) { return nil }
        }
        return types.firstIndex(of: original)
    }
}

// Snapshot the selection for the lifetime of the sheet. Only advance once
// VaultArchive.add has atomically published the encrypted file.
struct VaultImportBatch: Sendable {
    private let items: [GalleryItem]
    let liveCount: Int
    let hasLocal: Bool
    private(set) var completed = 0
    var count: Int { items.count }
    var remaining: Int { count - completed }
    var next: GalleryItem? { completed < count ? items[completed] : nil }

    init(_ selection: [GalleryItem]) {
        var seen = Set<String>()
        items = selection.filter { seen.insert($0.id).inserted }
        liveCount = items.lazy.filter(\.live).count
        hasLocal = items.contains { $0.local != nil }
    }

    mutating func didStore(_ item: GalleryItem) {
        guard next?.id == item.id else { return }
        completed += 1
    }
}

enum VaultFailure: LocalizedError {
    case format, code, empty, locked, catalog
    var errorDescription: String? {
        switch self {
        case .format: String(localized: "备份不完整、格式错误或恢复码不匹配，未导入任何内容。")
        case .code: String(localized: "请填写导出时单独保存的完整恢复码。")
        case .empty: String(localized: "此相册没有可导出的项目。")
        case .catalog: String(localized: "无法验证原有私密空间，可能是相册目录损坏或密钥不匹配。所有文件均已保留，可在新空间恢复备份。")
        case .locked: String(localized: "原有私密空间的密钥不可用。可凭加密备份和恢复码恢复到新空间，原文件将保留。")
        }
    }
}

// Each staging name is reserved before creation and kept live through publication.
// Another window can unlock this same vault while an import is in progress.
private enum VaultStaging {
    static let live = OSAllocatedUnfairLock(initialState: Set<UUID>())

    static func reserve() -> UUID {
        let id = UUID()
        _ = live.withLock { $0.insert(id) }
        return id
    }

    static func release(_ id: UUID) {
        _ = live.withLock { $0.remove(id) }
    }

    static func removeAbandoned(in directory: URL, root: Bool) {
        let fm = FileManager.default
        let flags: Set<URLResourceKey> = [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey]
        guard (try? directory.resourceValues(forKeys: flags).isSymbolicLink) == false,
              let files = try? fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) else { return }
        for file in files {
            if Task.isCancelled { return }
            let name = file.lastPathComponent
            let isImport = root && name.hasPrefix(".import-")
            let prefix = isImport ? ".import-" : ".partial-"
            guard name.hasPrefix(prefix), let id = UUID(uuidString: String(name.dropFirst(prefix.count))),
                  !live.withLock({ $0.contains(id) }),
                  let values = try? file.resourceValues(forKeys: flags), values.isSymbolicLink == false,
                  (isImport ? values.isDirectory : values.isRegularFile) == true else { continue }
            try? fm.removeItem(at: file)
        }
    }
}

struct VaultAlbum: Identifiable, Sendable, Hashable {
    let folder: URL
    let name: String
    var id: URL { folder }

    func files() throws -> [URL] {
        guard FileManager.default.fileExists(atPath: folder.path) else { return [] }
        return try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.isRegularFileKey, .isSymbolicLinkKey],
                                                          options: .skipsHiddenFiles).filter {
            guard ["sealed", "clip", "image"].contains($0.pathExtension) else { return false }
            let attributes = try $0.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
            return attributes.isRegularFile == true && attributes.isSymbolicLink != true
        }.sorted { $0.lastPathComponent > $1.lastPathComponent }
    }

    static func prepare(_ directory: URL) throws {
        let fm = FileManager.default
        try fm.createDirectory(at: directory, withIntermediateDirectories: true,
                               attributes: [.protectionKey: FileProtectionType.complete])
        #if os(iOS)
        var root = directory
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try root.setResourceValues(flags)
        #endif
    }

    struct Catalog: Sendable {
        var albums: [VaultAlbum]
        var unreadable = 0
    }

    static func catalog(in root: URL, key: SymmetricKey) throws -> Catalog {
        let primary = Self(folder: root, name: "私密收藏")
        var result = Catalog(albums: [primary])
        guard FileManager.default.fileExists(atPath: root.path) else { return result }
        let folders = try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
                                                               options: .skipsHiddenFiles).sorted { $0.lastPathComponent < $1.lastPathComponent }
        var damaged = [URL]()
        for folder in folders where UUID(uuidString: folder.lastPathComponent) != nil {
            try Task.checkCancellation()
            do {
                let flags = try folder.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
                guard flags.isDirectory == true, flags.isSymbolicLink != true else { continue }
                let title = folder.appending(path: "album")
                let info = try title.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
                guard info.isRegularFile == true, info.isSymbolicLink != true, (info.fileSize ?? 0) <= 64 * 1024 else {
                    throw VaultFailure.format
                }
                let sealed = try Data(contentsOf: title)
                let bytes = try AES.GCM.open(AES.GCM.SealedBox(combined: sealed), using: key, authenticating: Data("album".utf8))
                guard let name = String(data: bytes, encoding: .utf8), (1...80).contains(name.count) else { throw VaultFailure.format }
                result.albums.append(Self(folder: folder, name: name))
            } catch {
                result.unreadable += 1
                if let flags = try? folder.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
                   flags.isDirectory == true && flags.isSymbolicLink == false { damaged.append(folder) }
            }
        }
        // A failed directory must not make a wrong key look like an empty vault. When no
        // title authenticated, require an authenticated media frame in any nonempty space.
        if result.albums.count == 1 {
            let files = try primary.files()
            if !files.isEmpty || result.unreadable > 0 {
                var verified = try VaultArchive.authenticatesAny(files, key: key)
                for folder in damaged where !verified {
                    let content = (try? Self(folder: folder, name: "").files()) ?? []
                    verified = try VaultArchive.authenticatesAny(content, key: key)
                }
                guard verified else { throw VaultFailure.catalog }
            }
        }
        for album in result.albums {
            VaultStaging.removeAbandoned(in: album.folder, root: album.folder == root)
        }
        return result
    }

    static func create(_ name: String, in root: URL, key: SymmetricKey, stagingID: UUID? = nil) throws -> Self {
        let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty, title.count <= 80,
              let sealed = try AES.GCM.seal(Data(title.utf8), using: key, authenticating: Data("album".utf8)).combined
        else { throw VaultFailure.format }
        try prepare(root)
        let folder = root.appending(path: stagingID.map { ".import-" + $0.uuidString } ?? UUID().uuidString, directoryHint: .isDirectory)
        try prepare(folder)
        do {
            try sealed.write(to: folder.appending(path: "album"), options: [.atomic, .completeFileProtection])
            return Self(folder: folder, name: title)
        } catch { try? FileManager.default.removeItem(at: folder); throw error }
    }
}

// Each frame is independently authenticated against its stream id and sequence.
// Authenticated empty frames terminate files. A reader also checks the exact EOF.
enum VaultArchive {
    static let chunk = 1_048_576
    private static let magic = Data("Lumina-Vault-2".utf8)
    private struct Manifest: Codable { let title: String, count: Int }

    static func recoveryCode() -> String {
        let bytes = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        return stride(from: 0, to: bytes.count, by: 4).map { start in
            bytes[start..<(start+4)].map { String(format: "%02X", $0) }.joined()
        }.joined(separator: "-")
    }
    private static func archiveKey(_ code: String) throws -> SymmetricKey {
        let hex = code.filter { !$0.isWhitespace && $0 != "-" }
        guard hex.utf8.count == 64, hex.allSatisfy({ $0.isASCII && $0.isHexDigit }) else { throw VaultFailure.code }
        var bytes = Data()
        var part = hex[...]
        while !part.isEmpty {
            guard let byte = UInt8(part.prefix(2), radix: 16) else { throw VaultFailure.code }
            bytes.append(byte)
            part = part.dropFirst(2)
        }
        return SymmetricKey(data: bytes)
    }

    private final class Stream {
        let handle: FileHandle
        private let key: SymmetricKey
        private let prefix: Data
        private var sequence: UInt64 = 0

        init(_ url: URL, key: SymmetricKey, writing: Bool, purpose: String) throws {
            self.key = key
            let header = magic + Data(purpose.utf8)
            if writing {
                try Data().write(to: url, options: [.withoutOverwriting, .completeFileProtection])
                handle = try FileHandle(forWritingTo: url)
                prefix = header + SymmetricKey(size: .bits128).withUnsafeBytes { Data($0) }
                try handle.write(contentsOf: prefix)
            } else {
                handle = try FileHandle(forReadingFrom: url)
                prefix = try Self.exact(handle, header.count + 16)
                guard prefix.starts(with: header) else { throw VaultFailure.format }
            }
        }
        deinit { try? handle.close() }

        private static func exact(_ handle: FileHandle, _ length: Int) throws -> Data {
            var result = Data()
            while result.count < length {
                guard let bytes = try handle.read(upToCount: length - result.count), !bytes.isEmpty else { throw VaultFailure.format }
                result.append(bytes)
            }
            return result
        }
        private func aad() -> Data {
            defer { sequence += 1 }
            return prefix + withUnsafeBytes(of: sequence.bigEndian) { Data($0) }
        }
        func write(_ data: Data) throws {
            try Task.checkCancellation()
            guard data.count <= chunk, let sealed = try AES.GCM.seal(data, using: key, authenticating: aad()).combined
            else { throw VaultFailure.format }
            try handle.write(contentsOf: withUnsafeBytes(of: UInt32(sealed.count).bigEndian) { Data($0) })
            try handle.write(contentsOf: sealed)
        }
        func read() throws -> Data {
            try Task.checkCancellation()
            let size = try Self.exact(handle, 4).reduce(0) { ($0 << 8) + Int($1) }
            guard (28...(chunk + 28)).contains(size) else { throw VaultFailure.format }
            let box = try AES.GCM.SealedBox(combined: Self.exact(handle, size))
            do { return try AES.GCM.open(box, using: key, authenticating: aad()) }
            catch { throw VaultFailure.format }
        }
        func finish() throws {
            if let tail = try handle.read(upToCount: 1), !tail.isEmpty { throw VaultFailure.format }
            try handle.close()
        }
    }

    private static func save(to album: VaultAlbum, movie: Bool, key: SymmetricKey, sequence: Int? = nil,
                             write: (Stream) throws -> Void) throws {
        try VaultAlbum.prepare(album.folder)
        let id = VaultStaging.reserve()
        defer { VaultStaging.release(id) }
        let stem = id.uuidString
        let temp = album.folder.appending(path: ".partial-" + stem)
        let timestamp = sequence.map { String(format: "%020d", $0) } ?? String(Date().timeIntervalSince1970)
        let file = album.folder.appending(path: timestamp + "-" + stem + (movie ? ".clip" : ".image"))
        defer { if FileManager.default.fileExists(atPath: temp.path) { try? FileManager.default.removeItem(at: temp) } }
        let output = try Stream(temp, key: key, writing: true, purpose: movie ? "movie" : "photo")
        try write(output)
        try output.write(Data())
        try output.handle.close()
        try Task.checkCancellation()
        try FileManager.default.moveItem(at: temp, to: file)
    }

    static func add(file: URL, movie: Bool, to album: VaultAlbum, key: SymmetricKey) throws {
        let input = try FileHandle(forReadingFrom: file)
        defer { try? input.close() }
        try save(to: album, movie: movie, key: key) { output in
            var wrote = false
            while let bytes = try input.read(upToCount: chunk), !bytes.isEmpty { try output.write(bytes); wrote = true }
            guard wrote else { throw VaultFailure.empty }
        }
    }

    static func authenticatesAny(_ files: [URL], key: SymmetricKey) throws -> Bool {
        for file in files {
            try Task.checkCancellation()
            do {
                if file.pathExtension == "sealed" {
                    _ = try AES.GCM.open(AES.GCM.SealedBox(combined: Data(contentsOf: file)), using: key)
                } else {
                    let stream = try Stream(file, key: key, writing: false, purpose: file.pathExtension == "clip" ? "movie" : "photo")
                    guard try !stream.read().isEmpty else { continue }
                }
                return true
            } catch is CancellationError { throw CancellationError() }
            catch { continue }
        }
        return false
    }

    private static func content(_ file: URL, key: SymmetricKey, consume: (Data) throws -> Void) throws {
        if file.pathExtension == "sealed" {
            let data = try AES.GCM.open(AES.GCM.SealedBox(combined: Data(contentsOf: file)), using: key)
            for i in stride(from: 0, to: data.count, by: chunk) { try consume(data.subdata(in: i..<min(i + chunk, data.count))) }
        } else {
            let input = try Stream(file, key: key, writing: false, purpose: file.pathExtension == "clip" ? "movie" : "photo")
            while true {
                let bytes = try input.read()
                if bytes.isEmpty { break }
                try consume(bytes)
            }
            try input.finish()
        }
    }

    static func extract(_ file: URL, to output: URL, key: SymmetricKey) throws {
        try Data().write(to: output, options: [.withoutOverwriting, .completeFileProtection])
        do {
            let handle = try FileHandle(forWritingTo: output)
            defer { try? handle.close() }
            try content(file, key: key) { try handle.write(contentsOf: $0) }
            try Task.checkCancellation()
        } catch { try? FileManager.default.removeItem(at: output); throw error }
    }

    /// Random-access authenticated in-memory video reader for `.clip` and legacy `.sealed` vault items.
    /// Decrypts only the 1 MiB chunk(s) required for the requested byte range without writing plaintext to disk.
    /// After initialization, lock serializes seeks, reads, cache changes and close. Frame metadata is immutable.
    final class VideoReader: @unchecked Sendable {
        private struct Frame {
            let sequence: UInt64
            let fileOffset: UInt64
            let sealedLength: Int
            let plainOffset: Int64
            let plainLength: Int
        }

        let contentLength: Int64
        let contentType: String

        private let lock = NSLock()
        private let key: SymmetricKey
        private let prefix: Data
        private let frames: [Frame]
        private var handle: FileHandle?
        private var sealedPlaintext: Data?
        private var cache: [(sequence: UInt64, data: Data)] = []
        private let maxCachedChunks = 3
        private var closed = false

        init(file: URL, key: SymmetricKey) throws {
            self.key = key
            if file.pathExtension == "sealed" {
                let raw = try Data(contentsOf: file)
                guard !raw.isEmpty else { throw VaultFailure.format }
                let plain: Data
                do { plain = try AES.GCM.open(AES.GCM.SealedBox(combined: raw), using: key) }
                catch { throw VaultFailure.format }
                guard !plain.isEmpty else { throw VaultFailure.format }
                self.prefix = Data()
                self.frames = []
                self.handle = nil
                self.sealedPlaintext = plain
                self.contentLength = Int64(plain.count)
                self.contentType = Self.detectContentType(plain)
                return
            }

            guard file.pathExtension == "clip" else { throw VaultFailure.format }
            let fh = try FileHandle(forReadingFrom: file)
            do {
                let expectedHeader = VaultArchive.magic + Data("movie".utf8)
                let prefixLen = expectedHeader.count + 16
                let fileSize = try fh.seekToEnd()
                guard fileSize >= UInt64(prefixLen + 32) else { throw VaultFailure.format }
                try fh.seek(toOffset: 0)
                let prefixData = try Self.readExact(fh, count: prefixLen)
                guard prefixData.starts(with: expectedHeader) else { throw VaultFailure.format }

                var parsed = [Frame]()
                var pos = UInt64(prefixLen)
                var seq: UInt64 = 0
                var plainCursor: Int64 = 0
                var foundTerminator = false

                while pos < fileSize {
                    try Task.checkCancellation()
                    guard fileSize - pos >= 4 else { throw VaultFailure.format }
                    try fh.seek(toOffset: pos)
                    let lenBytes = try Self.readExact(fh, count: 4)
                    let sealedLen = lenBytes.reduce(0) { ($0 << 8) + Int($1) }
                    guard (28...(VaultArchive.chunk + 28)).contains(sealedLen) else { throw VaultFailure.format }
                    let bodyOffset = pos + 4
                    guard UInt64(sealedLen) <= fileSize - bodyOffset else { throw VaultFailure.format }

                    if sealedLen == 28 {
                        // Authenticated empty terminator frame must land at exact EOF.
                        guard bodyOffset + 28 == fileSize else { throw VaultFailure.format }
                        let termBytes = try Self.readExact(fh, count: 28)
                        let termAAD = prefixData + withUnsafeBytes(of: seq.bigEndian) { Data($0) }
                        let termPlain: Data
                        do {
                            termPlain = try AES.GCM.open(AES.GCM.SealedBox(combined: termBytes),
                                                         using: key, authenticating: termAAD)
                        } catch { throw VaultFailure.format }
                        guard termPlain.isEmpty else { throw VaultFailure.format }
                        foundTerminator = true
                        break
                    }

                    let plainLen = sealedLen - 28
                    parsed.append(Frame(sequence: seq, fileOffset: bodyOffset, sealedLength: sealedLen,
                                        plainOffset: plainCursor, plainLength: plainLen))
                    plainCursor += Int64(plainLen)
                    pos = bodyOffset + UInt64(sealedLen)
                    seq += 1
                }

                guard foundTerminator, !parsed.isEmpty, plainCursor > 0 else { throw VaultFailure.format }

                // Authenticate frame 0 immediately to validate key and detect ISO BMFF container type.
                let first = parsed[0]
                try fh.seek(toOffset: first.fileOffset)
                let firstSealed = try Self.readExact(fh, count: first.sealedLength)
                let firstAAD = prefixData + withUnsafeBytes(of: first.sequence.bigEndian) { Data($0) }
                let firstPlain: Data
                do {
                    firstPlain = try AES.GCM.open(AES.GCM.SealedBox(combined: firstSealed),
                                                  using: key, authenticating: firstAAD)
                } catch { throw VaultFailure.format }
                guard firstPlain.count == first.plainLength else { throw VaultFailure.format }

                self.prefix = prefixData
                self.frames = parsed
                self.handle = fh
                self.sealedPlaintext = nil
                self.contentLength = plainCursor
                self.contentType = Self.detectContentType(firstPlain)
                self.cache = [(first.sequence, firstPlain)]
            } catch {
                try? fh.close()
                throw error
            }
        }

        deinit { close() }

        // An open-ended AVFoundation request ignores requestedLength. Limit the
        // size of each response, never the total size of the requested range.
        func stream(requestedOffset: Int64, currentOffset: Int64, requestedLength: Int, toEnd: Bool,
                    cancelled: () -> Bool, respond: (Data) throws -> Void) throws {
            guard let range = PlaybackByteRange.remaining(total: contentLength, requestedOffset: requestedOffset,
                                                         currentOffset: currentOffset, requestedLength: requestedLength,
                                                         toEnd: toEnd) else { throw VaultFailure.format }
            var position = range.lowerBound
            while position < range.upperBound {
                guard !Task.isCancelled, !cancelled() else { throw CancellationError() }
                let length = Int(min(256 * 1024, range.upperBound - position))
                let bytes = try read(offset: position, length: length)
                guard !Task.isCancelled, !cancelled() else { throw CancellationError() }
                guard bytes.count == length else { throw VaultFailure.format }
                try respond(bytes)
                position += Int64(bytes.count)
            }
        }

        func read(offset: Int64, length: Int) throws -> Data {
            guard offset >= 0, length >= 0 else { throw VaultFailure.format }
            if length == 0 || offset >= contentLength { return Data() }
            let want = Int(min(Int64(length), contentLength - offset))
            return try lock.withLock {
                guard !closed else { throw VaultFailure.locked }
                if let plain = sealedPlaintext {
                    let start = Int(offset)
                    let end = min(plain.count, start + want)
                    guard start >= 0, start <= end else { throw VaultFailure.format }
                    return plain.subdata(in: start..<end)
                }
                guard let fh = handle else { throw VaultFailure.locked }
                var out = Data()
                out.reserveCapacity(want)
                var cursor = offset
                let targetEnd = offset + Int64(want)
                while cursor < targetEnd {
                    try Task.checkCancellation()
                    guard let frame = frame(containing: cursor) else { throw VaultFailure.format }
                    let chunkData = try decryptFrame(frame, handle: fh)
                    let localStart = Int(cursor - frame.plainOffset)
                    let take = min(frame.plainLength - localStart, Int(targetEnd - cursor))
                    guard localStart >= 0, take > 0, localStart + take <= chunkData.count else {
                        throw VaultFailure.format
                    }
                    out.append(chunkData.subdata(in: localStart..<(localStart + take)))
                    cursor += Int64(take)
                }
                return out
            }
        }

        func close() {
            lock.withLock {
                closed = true
                for idx in cache.indices {
                    if !cache[idx].data.isEmpty {
                        cache[idx].data.resetBytes(in: 0..<cache[idx].data.count)
                    }
                }
                cache.removeAll()
                // Mutate the sole owner. Binding a local Data before the wipe
                // would trigger a copy of the entire legacy movie.
                sealedPlaintext?.withUnsafeMutableBytes { bytes in
                    guard let address = bytes.baseAddress, !bytes.isEmpty else { return }
                    _ = memset_s(address, bytes.count, 0, bytes.count)
                }
                sealedPlaintext = nil
                try? handle?.close()
                handle = nil
            }
        }

        private func frame(containing offset: Int64) -> Frame? {
            var lo = 0
            var hi = frames.count - 1
            while lo <= hi {
                let mid = (lo + hi) >> 1
                let f = frames[mid]
                if offset < f.plainOffset {
                    hi = mid - 1
                } else if offset >= f.plainOffset + Int64(f.plainLength) {
                    lo = mid + 1
                } else {
                    return f
                }
            }
            return nil
        }

        private func decryptFrame(_ frame: Frame, handle fh: FileHandle) throws -> Data {
            if let hitIndex = cache.firstIndex(where: { $0.sequence == frame.sequence }) {
                let hit = cache.remove(at: hitIndex)
                cache.append(hit)
                return hit.data
            }
            try fh.seek(toOffset: frame.fileOffset)
            let sealed = try Self.readExact(fh, count: frame.sealedLength)
            let aad = prefix + withUnsafeBytes(of: frame.sequence.bigEndian) { Data($0) }
            let plain: Data
            do {
                plain = try AES.GCM.open(AES.GCM.SealedBox(combined: sealed), using: key, authenticating: aad)
            } catch { throw VaultFailure.format }
            guard plain.count == frame.plainLength else { throw VaultFailure.format }
            cache.append((frame.sequence, plain))
            while cache.count > maxCachedChunks {
                var evicted = cache.removeFirst()
                if !evicted.data.isEmpty {
                    evicted.data.resetBytes(in: 0..<evicted.data.count)
                }
            }
            return plain
        }

        private static func readExact(_ handle: FileHandle, count: Int) throws -> Data {
            var result = Data()
            result.reserveCapacity(count)
            while result.count < count {
                guard let chunk = try handle.read(upToCount: count - result.count), !chunk.isEmpty else {
                    throw VaultFailure.format
                }
                result.append(chunk)
            }
            return result
        }

        private static func detectContentType(_ head: Data) -> String {
            if head.count >= 12 {
                let box = String(decoding: head[4..<8], as: UTF8.self)
                if box == "ftyp" {
                    let brand = String(decoding: head[8..<12], as: UTF8.self)
                    switch brand {
                    case "qt  ": return "com.apple.quicktime-movie"
                    case "M4V ": return "com.apple.m4v-video"
                    case "mp41", "mp42", "isom", "iso2", "iso5", "iso6", "avc1", "hev1", "hvc1":
                        return "public.mpeg-4"
                    default: break
                    }
                }
            }
            return "com.apple.quicktime-movie"
        }
    }

    static func image(_ file: URL, key: SymmetricKey) throws -> Data {
        var data = Data()
        try content(file, key: key) { bytes in
            guard data.count + bytes.count <= 256 * chunk else { throw VaultFailure.format }
            data.append(bytes)
        }
        return data
    }

    private static func legacyMovie(_ firstChunk: Data) -> Bool {
        guard firstChunk.count >= 12, firstChunk[4..<8].elementsEqual("ftyp".utf8) else { return false }
        // HEIC/AVIF are also ISO BMFF. Never classify their ftyp as video.
        if let source = CGImageSourceCreateWithData(firstChunk as CFData, nil), CGImageSourceGetType(source) != nil {
            return false
        }
        let brand = String(decoding: firstChunk[8..<12], as: UTF8.self)
        return ["qt  ", "M4V ", "mp41", "mp42", "isom", "iso2", "iso5", "iso6", "avc1", "hev1", "hvc1"].contains(brand)
    }

    @discardableResult
    static func export(_ album: VaultAlbum, key: SymmetricKey, code: String, to destination: URL) throws -> VaultCheckpoint {
        let items = try album.files()
        guard !items.isEmpty else { throw VaultFailure.empty }
        let output = try Stream(destination, key: archiveKey(code), writing: true, purpose: "backup")
        do {
            try output.write(JSONEncoder().encode(Manifest(title: album.name, count: items.count)))
            for file in items {
                var marked = false
                try content(file, key: key) { bytes in
                    if !marked {
                        let movie = file.pathExtension == "clip" || (file.pathExtension == "sealed" && legacyMovie(bytes))
                        try output.write(Data([movie ? 1 : 0]))
                        marked = true
                    }
                    try output.write(bytes)
                }
                guard marked else { throw VaultFailure.format }
                try output.write(Data())
            }
            try output.write(Data())
            try output.handle.close()
            return VaultCheckpoint(files: items)
        } catch { try? FileManager.default.removeItem(at: destination); throw error }
    }

    struct Audit: Sendable {
        let title: String
        var photos = 0
        var movies = 0
        var bytes: Int64 = 0
    }

    // Verification uses exactly the same authenticated reader as restoration.
    // Without a target it never opens an output file, creates a vault or changes a key.
    static func verify(_ archive: URL, code: String) throws -> Audit {
        try process(archive, code: code, destination: nil).0
    }

    static func restore(_ archive: URL, code: String, into root: URL, key: SymmetricKey) throws -> VaultAlbum {
        _ = try VaultAlbum.catalog(in: root, key: key)
        guard let result = try process(archive, code: code, destination: (root, key)).1 else { throw VaultFailure.format }
        return result
    }

    private static func process(_ archive: URL, code: String, destination: (URL, SymmetricKey)?) throws -> (Audit, VaultAlbum?) {
        let input = try Stream(archive, key: archiveKey(code), writing: false, purpose: "backup")
        let header = try JSONDecoder().decode(Manifest.self, from: input.read())
        guard (1...1_000_000).contains(header.count), (1...80).contains(header.title.count),
              !header.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw VaultFailure.format }
        var summary = Audit(title: header.title)
        let id = VaultStaging.reserve()
        defer { VaultStaging.release(id) }
        let album = try destination.map { root, key in
            try VaultAlbum.create(String(header.title.prefix(72)) + " · 恢复", in: root, key: key, stagingID: id)
        }
        defer { if let album { try? FileManager.default.removeItem(at: album.folder) } }
        for index in 0..<header.count {
            let marker = try input.read()
            guard marker == Data([0]) || marker == Data([1]) else { throw VaultFailure.format }
            let movie = marker == Data([1])
            if movie { summary.movies += 1 } else { summary.photos += 1 }
            func consume(_ output: Stream?) throws {
                var wrote = false
                while true {
                    let bytes = try input.read()
                    if bytes.isEmpty { break }
                    try output?.write(bytes)
                    summary.bytes += Int64(bytes.count)
                    wrote = true
                }
                guard wrote else { throw VaultFailure.format }
            }
            if let album, let (_, key) = destination {
                try save(to: album, movie: movie, key: key, sequence: header.count - index) { try consume($0) }
            } else { try consume(nil) }
        }
        guard try input.read().isEmpty else { throw VaultFailure.format }
        try input.finish()
        try Task.checkCancellation()
        guard let album, let (root, _) = destination else { return (summary, nil) }
        let output = root.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.moveItem(at: album.folder, to: output)
        return (summary, VaultAlbum(folder: output, name: album.name))
    }
}

// Only a completed document export advances this marker. File identities distinguish
// additions from replacements even if the total number of items is unchanged.
struct VaultCheckpoint: Codable, Sendable {
    let saved: Date
    private let items: Set<String>

    init(files: [URL], saved: Date = Date()) {
        self.saved = saved
        items = Set(files.map(\.lastPathComponent))
    }

    func additions(_ files: [URL]) -> Int {
        files.reduce(0) { $0 + (items.contains($1.lastPathComponent) ? 0 : 1) }
    }

    private static func aad(_ album: VaultAlbum) -> Data {
        Data(("Lumina.backup.marker." + album.folder.lastPathComponent).utf8)
    }

    func record(_ album: VaultAlbum, key: SymmetricKey) throws {
        let encoded = try JSONEncoder().encode(self)
        guard let sealed = try AES.GCM.seal(encoded, using: key, authenticating: Self.aad(album)).combined
        else { throw VaultFailure.format }
        try sealed.write(to: album.folder.appending(path: ".backup-status"), options: [.atomic, .completeFileProtection])
    }

    static func read(_ album: VaultAlbum, key: SymmetricKey) throws -> Self? {
        let url = album.folder.appending(path: ".backup-status")
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let data = try AES.GCM.open(AES.GCM.SealedBox(combined: Data(contentsOf: url)), using: key, authenticating: aad(album))
        return try JSONDecoder().decode(Self.self, from: data)
    }
}
