import Foundation
import os
import CryptoKit
import Security

// Only explicitly enabled, account-specific previews survive a restart. Never persist originals.
actor GalleryCache {
    func availability(_ matches: [RemotePhoto], saved: [Int:RemotePhoto]) throws -> [Int: OfflineAvailability] {
        var result = [Int:OfflineAvailability]()
        for photo in matches {
            try Task.checkCancellation()
            let hasThumb = saved[photo.id]?.canRepresent(photo) != true && hasPreview(photo.revision)
            result[photo.id] = OfflineAvailability.resolve(photo, saved: saved, preview: hasThumb)
        }
        return result
    }

    private let root: URL
    private var enabled: Bool
    private var rootCreated = false
    private var writes = 0
    private let capacity: Int
    private var accessTimes = [String: Date]()

    init(scope: UUID, enabled: Bool, directory: URL = .cachesDirectory, capacity: Int = 128 * 1024 * 1024) {
        self.capacity = capacity
        root = directory.appending(path: "LuminaGallery/" + scope.uuidString, directoryHint: .isDirectory)
        self.enabled = enabled
    }

    func setEnabled(_ value: Bool) {
        enabled = value
        accessTimes.removeAll()
        if !enabled {
            rootCreated = false
            try? FileManager.default.removeItem(at: root)
        }
    }

    // An outstanding thumbnail request can still hold this actor. It must
    // never write back into the next grant's cache.
    func retireForPrivacyChange() throws {
        enabled = false
        rootCreated = false
        accessTimes.removeAll()
        do { try FileManager.default.removeItem(at: root) }
        catch CocoaError.fileNoSuchFile { return }
    }

    private func file(_ name: String) -> URL {
        root.appending(path: ReplicaState.digest(name))
    }

    func hasPreview(_ key: String) -> Bool {
        guard enabled, let size = try? file(key).resourceValues(forKeys: [.fileSizeKey]).fileSize else { return false }
        return size > 0
    }

    func read(_ key: String) -> Data? {
        guard enabled else { return nil }
        let url = file(key)
        guard let data = try? Data(contentsOf: url) else { return nil }
        let name = url.lastPathComponent
        let now = Date()
        let prev = accessTimes[name]
        accessTimes[name] = now
        if prev == nil || now.timeIntervalSince(prev!) > 60 {
            try? FileManager.default.setAttributes([.modificationDate: now], ofItemAtPath: url.path)
        }
        return data
    }

    func store(_ data: Data, key: String) {
        guard enabled, key == "index" || data.count < capacity else { return }
        do {
            if !rootCreated {
                try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
                rootCreated = true
            }
            let target = file(key)
            do {
                try data.write(to: target, options: [.atomic, .completeFileProtection])
            } catch {
                try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
                rootCreated = true
                try data.write(to: target, options: [.atomic, .completeFileProtection])
            }
            accessTimes[target.lastPathComponent] = Date()
            writes += 1
            if writes == 1 || writes % 32 == 0 || data.count >= min(1_000_000, capacity / 32) { trim() }
        } catch { return }
    }

    private struct Piece: Codable {
        let key: UUID
        let first: Int
        let count: Int
        var range: Range<Int> { first..<(first + count) }
    }

    private struct Directory: Codable {
        let first: Int
        let last: Int
        let pieces: [Piece]

        var valid: Bool {
            first >= 0 && last >= first && last - first <= WallWindow.limit &&
                pieces.allSatisfy { $0.first >= 0 && $0.count > 0 && $0.count <= 256 && $0.first <= Int.max - $0.count }
        }
    }

    private var pageFolder: URL { root.appending(path: "timeline-v2", directoryHint: .isDirectory) }
    private func pageURL(_ piece: Piece) -> URL { pageFolder.appending(path: piece.key.uuidString) }

    // Write the new page first. The atomic manifest swap is the commit point,
    // so a failed write never leaves a partial offline timeline.
    private func publish(_ pieces: [Piece], keeping range: Range<Int>) throws {
        let next = Directory(first: range.lowerBound, last: range.upperBound, pieces: pieces)
        let flags: Data.WritingOptions = [.atomic, .completeFileProtection]
        try JSONEncoder().encode(next).write(to: file("index"), options: flags)
        let keep = Set(pieces.map { $0.key.uuidString })
        for url in (try? FileManager.default.contentsOfDirectory(at: pageFolder, includingPropertiesForKeys: nil)) ?? []
        where UUID(uuidString: url.lastPathComponent) != nil && !keep.contains(url.lastPathComponent) {
            try? FileManager.default.removeItem(at: url)
        }
    }

    private func writePage(_ photos: [RemotePhoto], first: Int) throws -> Piece {
        try FileManager.default.createDirectory(at: pageFolder, withIntermediateDirectories: true)
        let piece = Piece(key: UUID(), first: first, count: photos.count)
        try JSONEncoder().encode(photos).write(to: pageURL(piece), options: [.atomic, .completeFileProtection])
        return piece
    }

    func snapshot(_ photos: [RemotePhoto], first: Int = 0) {
        guard enabled else { return }
        do {
            var pieces = [Piece]()
            try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
            for i in stride(from: 0, to: photos.count, by: 256) {
                pieces.append(try writePage(Array(photos[i..<min(photos.count, i + 256)]), first: first + i))
            }
            try publish(pieces, keeping: first..<(first + photos.count))
        } catch { return }
    }

    func extend(_ photos: [RemotePhoto], page: Range<Int>, prior: Range<Int>, keeping range: Range<Int>,
                fallback: [RemotePhoto]) {
        guard enabled else { return }
        guard photos.count == page.count, page.count <= 256, !page.isEmpty, range.count == fallback.count,
              let data = read("index"), let old = try? JSONDecoder().decode(Directory.self, from: data),
              old.valid, old.first == prior.lowerBound, old.last == prior.upperBound,
              page.lowerBound == old.last || page.upperBound == old.first else {
            snapshot(fallback, first: range.lowerBound)
            return
        }
        do {
            let new = try writePage(photos, first: page.lowerBound)
            // Boundary pages may have been clipped at either end. Keep their true
            // file offsets, newest page first when two pieces cover the same rank.
            var covered = IndexSet(integersIn: page)
            var retained = [new]
            for part in old.pieces {
                let slice = part.range.clamped(to: range)
                if !slice.isEmpty && !covered.contains(integersIn: slice) {
                    retained.append(part)
                    covered.insert(integersIn: slice)
                }
            }
            guard covered.contains(integersIn: range) else {
                snapshot(fallback, first: range.lowerBound)
                return
            }
            try publish(retained, keeping: range)
        } catch { return }
    }

    func snapshot() -> [RemotePhoto] {
        guard let data = read("index") else { return [] }
        let decoder = JSONDecoder()
        guard let manifest = try? decoder.decode(Directory.self, from: data) else {
            // v1 used a single JSON array. Upgrade lazily on the next successful refresh.
            return (try? decoder.decode([RemotePhoto].self, from: data)) ?? []
        }
        guard manifest.valid else { return [] }
        var slots = [RemotePhoto?](repeating: nil, count: manifest.last - manifest.first)
        for part in manifest.pieces {
            guard let data = try? Data(contentsOf: pageURL(part)),
                  let rows = try? decoder.decode([RemotePhoto].self, from: data), rows.count == part.count else { return [] }
            for rank in part.range.clamped(to: manifest.first..<manifest.last) {
                let i = rank - manifest.first
                if slots[i] == nil { slots[i] = rows[rank - part.first] }
            }
        }
        let items = slots.compactMap { $0 }
        return items.count == slots.count ? items : []
    }

    // Make acknowledgements visible to a new offline session. Only rewrite
    // touched pieces and never transfer a mark to a replacement with the same ID.
    func markFavorites(_ updates: [Int: FavoriteChange], ranks: IndexSet) throws {
        guard !ranks.isEmpty, let data = read("index") else { return }
        let decoder = JSONDecoder()
        guard let index = try? decoder.decode(Directory.self, from: data) else {
            var legacy = try decoder.decode([RemotePhoto].self, from: data)
            for i in legacy.indices {
                if let mark = updates[legacy[i].id], mark.matches(legacy[i]) { legacy[i].isFavorite = mark.value }
            }
            try JSONEncoder().encode(legacy).write(to: file("index"), options: [.atomic, .completeFileProtection])
            return
        }
        guard index.valid else { throw GalleryError.invalid }
        var pieces = index.pieces
        var changed = false
        for (offset, part) in index.pieces.enumerated() where ranks.intersects(integersIn: part.range) {
            var rows = try decoder.decode([RemotePhoto].self, from: Data(contentsOf: pageURL(part)))
            guard rows.count == part.count else { throw GalleryError.invalid }
            var touched = false
            for i in rows.indices {
                guard let mark = updates[rows[i].id], mark.matches(rows[i]), mark.value != rows[i].isFavorite else { continue }
                rows[i].isFavorite = mark.value
                touched = true
            }
            if touched {
                pieces[offset] = try writePage(rows, first: part.first)
                changed = true
            }
        }
        if changed { try publish(pieces, keeping: index.first..<index.last) }
    }

    // Only thumbnail blobs in this login's cache. Keep the offline index and
    // separately downloaded originals intact, even if the device is offline.
    func previews(clear: Bool = false) throws -> Int64 {
        let fm = FileManager.default
        guard fm.fileExists(atPath: root.path) else { return 0 }
        let index = file("index").lastPathComponent
        let files = try fm.contentsOfDirectory(at: root, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey],
                                             options: .skipsHiddenFiles)
        var bytes: Int64 = 0
        for path in files {
            let name = path.lastPathComponent
            guard name != index, name.count == 64, name.allSatisfy(\.isHexDigit) else { continue }
            let properties = try path.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
            guard properties.isRegularFile == true else { continue }
            if clear { try fm.removeItem(at: path) }
            bytes += Int64(properties.fileSize ?? 0)
        }
        return bytes
    }

    private func trim() {
        let keys: Set<URLResourceKey> = [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]
        let index = file("index").lastPathComponent
        let urls = (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: Array(keys))) ?? []
        var size = 0
        let files = urls.compactMap { url -> (URL, Int, Date)? in
            let name = url.lastPathComponent
            guard name != index, name.count == 64, name.allSatisfy(\.isHexDigit),
                  let info = try? url.resourceValues(forKeys: keys), info.isRegularFile == true else { return nil }
            size += info.fileSize ?? 0
            let mtime = info.contentModificationDate ?? .distantPast
            let recent = max(mtime, accessTimes[name] ?? .distantPast)
            return (url, info.fileSize ?? 0, recent)
        }
        if size > capacity {
            for (url, count, _) in files.sorted(by: { $0.2 < $1.2 }) where size > capacity {
                do {
                    try FileManager.default.removeItem(at: url)
                    accessTimes.removeValue(forKey: url.lastPathComponent)
                    size -= count
                } catch { continue }
            }
        }
    }
}

struct ThumbBatchItem: Sendable, Equatable {
    let id: Int
    let mtimeMs: Double
    let status: String
    let data: Data?
}

struct ThumbBatchResult: Sendable {
    let items: [Int: ThumbBatchItem]
    let persistAllowed: Bool
}

enum ThumbBatchCodec {
    static let magic: UInt32 = 0x3154_4d4c // ASCII "LMT1" little-endian

    private struct Header: Decodable {
        struct Entry: Decodable {
            let id: Int
            let mtimeMs: Double
            let byteLength: Int
            let status: String
        }
        let version: Int
        let items: [Entry]
    }

    static func decode(_ data: Data) throws -> [ThumbBatchItem] {
        guard data.count >= 8 else { throw GalleryError.invalid }
        let bytes = [UInt8](data.prefix(8))
        let foundMagic = UInt32(bytes[0]) | (UInt32(bytes[1]) << 8) | (UInt32(bytes[2]) << 16) | (UInt32(bytes[3]) << 24)
        guard foundMagic == magic else { throw GalleryError.invalid }
        let headerLen = Int(UInt32(bytes[4]) | (UInt32(bytes[5]) << 8) | (UInt32(bytes[6]) << 16) | (UInt32(bytes[7]) << 24))
        let headerEnd = 8 + headerLen
        guard headerLen > 0, headerEnd <= data.count else { throw GalleryError.invalid }
        let headerSlice = data.subdata(in: 8..<headerEnd)
        let header: Header
        do { header = try JSONDecoder().decode(Header.self, from: headerSlice) }
        catch { throw GalleryError.invalid }
        guard header.version == 1 else { throw GalleryError.invalid }

        var offset = headerEnd
        var out = [ThumbBatchItem]()
        out.reserveCapacity(header.items.count)
        let validStatuses: Set<String> = ["ok", "denied", "pending", "missing"]
        for entry in header.items {
            guard entry.id > 0, entry.mtimeMs.isFinite, entry.byteLength >= 0,
                  validStatuses.contains(entry.status),
                  (entry.status == "ok") == (entry.byteLength > 0) else {
                throw GalleryError.invalid
            }
            if entry.status == "ok" {
                guard entry.byteLength <= data.count - offset else { throw GalleryError.invalid }
                let blob = data.subdata(in: offset..<(offset + entry.byteLength))
                offset += entry.byteLength
                out.append(ThumbBatchItem(id: entry.id, mtimeMs: entry.mtimeMs, status: entry.status, data: blob))
            } else {
                out.append(ThumbBatchItem(id: entry.id, mtimeMs: entry.mtimeMs, status: entry.status, data: nil))
            }
        }
        guard offset == data.count else { throw GalleryError.invalid }
        return out
    }
}
