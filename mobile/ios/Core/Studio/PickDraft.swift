import Foundation

/// Keep a frozen ordered selection, not photos, URLs or session credentials.
/// A merged card must still refer to the same originals on both sides.
struct PickReference: Codable, Sendable, Equatable {
    let localID: String?
    let modified: TimeInterval?
    let remoteID: Int?
    let libraryID: Int?
    let revision: String?

    init(_ item: GalleryItem) {
        localID = item.local?.id
        modified = item.local?.modified
        remoteID = item.remote?.id
        libraryID = item.remote?.libraryId
        revision = item.remote?.preferenceRevision
    }

    func resolve(local: [String: LocalPhoto], remote: [Int: RemotePhoto]) -> GalleryItem? {
        let phone = localID.flatMap { local[$0] }
        let nas = remoteID.flatMap { remote[$0] }
        guard phone != nil || nas != nil else { return nil }
        if localID != nil {
            guard let phone, phone.modified == modified else { return nil }
        }
        if remoteID != nil {
            guard let nas, nas.deletedAt == nil, nas.isMissing != true, nas.libraryId == libraryID,
                  nas.preferenceRevision == revision else { return nil }
        }
        return GalleryItem(local: phone, remote: nas)
    }

    /// A limited Photos selection can change while authorization stays “limited”.
    /// Don't close a review when an unrelated photo arrives in the library.
    static func lostAccess(to items: [GalleryItem], in available: [LocalPhoto], excluding removed: Set<String> = []) -> Bool {
        var ids = Set(items.compactMap { $0.local?.id })
        ids.subtract(removed)
        guard !ids.isEmpty else { return false }
        for photo in available {
            ids.remove(photo.id)
            if ids.isEmpty { return false }
        }
        return true
    }

    static func resolve(_ references: [Self], local: [LocalPhoto], remote: [RemotePhoto]) throws -> [GalleryItem?] {
        let wanted = Set(references.compactMap(\.localID))
        var device = [String: LocalPhoto](), server = [Int: RemotePhoto]()
        for photo in local where wanted.contains(photo.id) { device[photo.id] = photo }
        for photo in remote {
            guard server.updateValue(photo, forKey: photo.id) == nil else { throw GalleryError.invalid }
        }
        return try references.map { ref in
            try Task.checkCancellation()
            return ref.resolve(local: device, remote: server)
        }
    }
}

extension GalleryAPI {
    /// A removed, replaced or relocked photo may disappear between sessions.
    /// Keep absent rows distinct from a network failure, which aborts resume.
    func draftItems(_ ids: [Int], progress: SelectionProgress) async throws -> [RemotePhoto] {
        guard ids.count == Set(ids).count else { throw GalleryError.invalid }
        var page = GalleryPage(ids: ids, filter: [:])
        var result = [RemotePhoto]()
        while page.remaining > 0 {
            try Task.checkCancellation()
            let expected = Set(page.next)
            let batch = try await items(page)
            guard batch.allSatisfy({ expected.contains($0.id) }),
                  Set(batch.map(\.id)).count == batch.count else { throw GalleryError.invalid }
            result += batch
            page.cursor += expected.count
            await progress(page.cursor, ids.count)
        }
        try Task.checkCancellation()
        return result
    }
}

/// Each session has a distinct, device-only directory, including local-only use.
/// Actor isolation serializes writes with account removal.
actor PickShelf {
    static let shared = PickShelf()
    private let root: URL
    private var retired = Set<UUID>()

    init(directory: URL = .applicationSupportDirectory) {
        root = directory.appending(path: "LuminaSelections", directoryHint: .isDirectory)
    }

    func folder(_ scope: UUID?) -> URL {
        root.appending(path: scope?.uuidString ?? "device", directoryHint: .isDirectory)
    }

    func read<T: Decodable>(_ type: T.Type, at url: URL) throws -> T? {
        do { return try JSONDecoder().decode(type, from: Data(contentsOf: url)) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile { return nil }
    }

    func write<T: Encodable>(_ value: T, to url: URL) throws {
        var dir = url.deletingLastPathComponent()
        if let scope = UUID(uuidString: dir.lastPathComponent), retired.contains(scope) {
            throw GalleryError.differentAccount
        }
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        var attributes = URLResourceValues()
        attributes.isExcludedFromBackup = true
        try dir.setResourceValues(attributes)
        try JSONEncoder().encode(value).write(to: url, options: [.atomic, .completeFileProtection])
    }

    func erase(_ scope: UUID) throws {
        retired.insert(scope)
        try remove(folder(scope))
    }

    func remove(_ url: URL) throws {
        do { try FileManager.default.removeItem(at: url) }
        catch let error as CocoaError where error.code == .fileNoSuchFile { return }
    }
}
