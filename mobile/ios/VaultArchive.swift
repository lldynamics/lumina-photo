import CryptoKit
import Foundation

enum VaultFailure: LocalizedError {
    case format, code, empty, locked, catalog
    var errorDescription: String? {
        switch self {
        case .format: "备份不完整、格式错误或恢复码不匹配，未导入任何内容。"
        case .code: "请填写导出时单独保存的完整恢复码。"
        case .empty: "此相册没有可导出的项目。"
        case .catalog: "无法验证原有私密空间，可能是相册目录损坏或密钥不匹配。所有文件均已保留，可在新空间恢复备份。"
        case .locked: "原有私密空间的密钥不可用。可凭加密备份和恢复码恢复到新空间，原文件将保留。"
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

    static func albums(in root: URL, key: SymmetricKey) throws -> [Self] {
        try catalog(in: root, key: key).albums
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
        return result
    }

    static func create(_ name: String, in root: URL, key: SymmetricKey, staging: Bool = false) throws -> Self {
        let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty, title.count <= 80,
              let sealed = try AES.GCM.seal(Data(title.utf8), using: key, authenticating: Data("album".utf8)).combined
        else { throw VaultFailure.format }
        try prepare(root)
        let folder = root.appending(path: (staging ? ".import-" : "") + UUID().uuidString, directoryHint: .isDirectory)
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
        let stem = UUID().uuidString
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

    static func image(_ file: URL, key: SymmetricKey) throws -> Data {
        var data = Data()
        try content(file, key: key) { bytes in
            guard data.count + bytes.count <= 256 * chunk else { throw VaultFailure.format }
            data.append(bytes)
        }
        return data
    }

    @discardableResult
    static func export(_ album: VaultAlbum, key: SymmetricKey, code: String, to destination: URL) throws -> VaultCheckpoint {
        let items = try album.files()
        guard !items.isEmpty else { throw VaultFailure.empty }
        let output = try Stream(destination, key: archiveKey(code), writing: true, purpose: "backup")
        do {
            try output.write(JSONEncoder().encode(Manifest(title: album.name, count: items.count)))
            for file in items {
                try output.write(Data([file.pathExtension == "clip" ? 1 : 0]))
                try content(file, key: key) { try output.write($0) }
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
        let album = try destination.map { root, key in
            try VaultAlbum.create(String(header.title.prefix(72)) + " · 恢复", in: root, key: key, staging: true)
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
