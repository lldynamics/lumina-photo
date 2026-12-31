import Foundation
import CryptoKit

struct ReplicaEntry: Codable, Sendable, Equatable {
    let kind: String
    let item: Int
    var revision: Int
    let payload: String
    var mtime: Double?
    var bytes: Int64?
    var sourceVersion: String?
    var contentKey: String?
    var key: String { kind == "wall" ? "wall" : "\(kind).\(item)" }
    var fitsPayloadLimit: Bool { payload.utf16.count <= 16_384 }

    // A 409 must never be resolved by stamping another original's metadata
    // on a pending edit. Retry only if the same scan is still visible.
    func stillApplies(to photo: RemotePhoto?) -> Bool {
        if item == 0 { return kind == "layout" }
        guard let photo, photo.id == item, photo.isMissing != true,
              photo.deletedAt == nil, photo.fileSize == bytes, photo.mtimeMs == mtime,
              sourceVersion == nil || sourceVersion == photo.sourceVersion,
              contentKey == nil || contentKey == photo.contentKey else { return false }
        return (kind != "progress" || photo.mediaType == "video") &&
            (kind != "adjust" || photo.mediaType == "photo")
    }
    func same(_ other: Self?) -> Bool {
        guard let other, item == other.item, kind == other.kind else { return false }
        if payload == other.payload { return true }
        guard kind == "adjust", let lhs: Adjustments = try? value(), let rhs: Adjustments = try? other.value() else {
            return false
        }
        return lhs == rhs
    }
    func value<T: Decodable>() throws -> T {
        try JSONDecoder().decode(T.self, from: Data(payload.utf8))
    }

    static func entry<T: Encodable>(_ kind: String, _ photo: RemotePhoto?, _ value: T) throws -> Self {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let encoded = try encoder.encode(value)
        return Self(kind: kind, item: photo?.id ?? 0, revision: 0, payload: String(decoding: encoded, as: UTF8.self),
                    mtime: photo?.mtimeMs, bytes: photo?.fileSize, sourceVersion: photo?.sourceVersion, contentKey: photo?.contentKey)
    }
}

struct ReplicaState: Codable, Sendable, Equatable {
    struct Layout: Codable, Equatable, Sendable {
        var order = ""
        var hidden = ""
        var pins = [String]()
    }
    struct Review: Codable, Equatable, Sendable {
        var pending = false
        var kept = [String]()
        var ignored = [String]()
    }
    struct Wall: Codable, Equatable, Sendable { var source: String }
    struct Progress: Codable, Equatable, Sendable { var seconds: Double }
    struct Acknowledgment: Decodable, Sendable {
        var kind: String, item: Int, revision: Int, conflict: Bool
    }
    struct Response: Decodable, Sendable { var result: [Acknowledgment] }
    struct Page: Decodable, Sendable {
        var changes: [ReplicaEntry], more: Bool, photos: [RemotePhoto], readonly: Bool
    }
    struct Pull: Sendable {
        var changes = [String: ReplicaEntry]()
        var photos = [Int: RemotePhoto]()
        var readonly = false
        mutating func accept(_ page: Page) {
            readonly = page.readonly
            for entry in page.changes { changes[entry.key] = entry }
            for photo in page.photos { photos[photo.id] = photo }
        }
    }

    enum Decision: Equatable { case send, receive, unchanged, conflict, ignore }
    var known = [String: ReplicaEntry]()
    var mirrors = [String: String]()
    var projectedPins: [String]?

    // An absent pin is a removal only if it was previously displayed and its
    // album is still accessible. Locked folders can disappear between pulls.
    func fullPins(_ visible: [String], available: Set<String>? = nil) throws -> [String] {
        guard let saved: Layout = try known["layout.0"]?.value() else { return visible }
        let removable = (projectedPins ?? saved.pins).filter { available?.contains($0) != false }
        if visible == removable { return saved.pins }
        let seen = Set(removable + visible)
        var pins = visible
        for (index, id) in saved.pins.enumerated() where !seen.contains(id) {
            pins.insert(id, at: min(index, pins.count))
        }
        return pins
    }

    // Missing preferences do not constitute a local edit, even after a key migration.
    func chooseEdit(item: Int, key: String, primary: Adjustments?, secondary: Adjustments?) throws -> Adjustments {
        guard let primary else { return secondary ?? Adjustments() }
        guard let secondary else { return primary }
        let name = "adjust.\(item)"
        if mirrors[name] != key { return primary == Adjustments() ? secondary : primary }
        let last: Adjustments? = try known[name]?.value()
        return primary == (last ?? Adjustments()) ? secondary : primary
    }

    func decision(_ local: ReplicaEntry, empty: Bool, remote: ReplicaEntry?) -> Decision {
        let base = known[local.key]
        guard let remote else { return empty ? .ignore : .send }
        if local.same(remote) { return .unchanged }
        if empty && (local.kind == "progress" || local.kind == "adjust") { return .receive }
        if let base {
            if local.same(base) { return .receive }
            if remote.same(base) { return .send }
        } else if empty { return .receive }
        return .conflict
    }

    static func digest(_ text: String) -> String {
        let alphabet = Array("0123456789abcdef".utf8)
        var result = [UInt8]()
        result.reserveCapacity(64)
        for value in SHA256.hash(data: Data(text.utf8)) {
            result.append(alphabet[Int(value >> 4)])
            result.append(alphabet[Int(value & 15)])
        }
        return String(decoding: result, as: UTF8.self)
    }
    static func progressKeys(_ item: GalleryItem, scope: UUID?) -> [String] {
        let origin = item.local != nil ? "phone" : (scope?.uuidString ?? "")
        let prefix = origin + "\(item.id):\(item.local?.modified ?? 0):"
        return (item.remote?.preferenceRevisions ?? [""]).map { "movie." + digest(prefix + $0) }
    }
    static func progressKey(_ item: GalleryItem, scope: UUID?, defaults: UserDefaults = .standard) -> String {
        EditHistory.resolve(progressKeys(item, scope: scope), defaults: defaults)
    }
    // A video viewed in a merged timeline and in a local album has one playback position.
    static func localProgressKey(_ photo: LocalPhoto) -> String {
        progressKey(GalleryItem(local: photo), scope: nil)
    }
    static func groupKey(_ group: ReviewSet, records: [String: PhotoInsight]) -> String? {
        let values = group.photos.compactMap { p in
            p.identity ?? records[p.id].flatMap { $0.modified == p.modified ? $0.digest : nil }
        }
        guard values.count == group.photos.count else { return nil }
        return digest(group.kind + values.sorted().joined(separator: "|"))
    }

    private static func file(_ id: UUID) -> URL {
        URL.applicationSupportDirectory.appending(path: "Replica-\(id.uuidString).json")
    }
    static func read(_ id: UUID) throws -> Self {
        guard FileManager.default.fileExists(atPath: file(id).path) else { return Self() }
        return try JSONDecoder().decode(Self.self, from: Data(contentsOf: file(id)))
    }
    func persist(_ id: UUID) throws {
        try FileManager.default.createDirectory(at: .applicationSupportDirectory, withIntermediateDirectories: true)
        var destination = Self.file(id)
        try JSONEncoder().encode(self).write(to: destination, options: [.atomic, .completeFileProtection])
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try destination.setResourceValues(flags)
    }
    static func erase(_ id: UUID) { try? FileManager.default.removeItem(at: file(id)) }
}

actor ReplicaDisk {
    static let shared = ReplicaDisk()
    private var erased = Set<UUID>()
    func read(_ scope: UUID) throws -> ReplicaState { try ReplicaState.read(scope) }
    func persist(_ state: ReplicaState, scope: UUID, acknowledged: Bool = false) throws {
        if !acknowledged { try Task.checkCancellation() }
        guard !erased.contains(scope) else { throw GalleryError.expired }
        try state.persist(scope)
    }
    func recordAdjustmentBase(_ entry: ReplicaEntry, scope: UUID) throws -> Bool {
        guard !erased.contains(scope), entry.kind == "adjust", entry.item > 0 else { return false }
        var state = try read(scope)
        if let existing = state.known[entry.key], existing.revision >= entry.revision {
            return existing.revision == entry.revision && existing.same(entry)
        }
        state.known[entry.key] = entry
        try persist(state, scope: scope)
        return true
    }
    func erase(_ scope: UUID) {
        erased.insert(scope)
        ReplicaState.erase(scope)
    }
}

extension GalleryAPI {
    func pullReplica() async throws -> ReplicaState.Pull {
        var result = ReplicaState.Pull()
        var cursor = 0
        while true {
            try Task.checkCancellation()
            let page: ReplicaState.Page = try await get("mobile/sync", ["after": String(cursor)])
            result.accept(page)
            guard page.more else { break }
            guard let last = page.changes.last, last.revision > cursor else { throw GalleryError.invalid }
            cursor = last.revision
        }
        return result
    }

    func pushReplica(_ changes: [ReplicaEntry]) async throws -> [ReplicaState.Acknowledgment] {
        let data = try await mutate("mobile/sync", ["changes": changes])
        let response = try JSONDecoder().decode(ReplicaState.Response.self, from: data)
        guard response.result.count == changes.count,
              zip(response.result, changes).allSatisfy({ $0.kind == $1.kind && $0.item == $1.item })
        else { throw GalleryError.invalid }
        return response.result
    }
}

struct ReplicaMatches: Sendable {
    struct Group: Sendable { var id: String, signature: String }
    var locals = [Int: LocalPhoto]()
    var groups = [String: [Group]]()
    var remoteIDs = [String: Int]()

    init(photos: [LocalPhoto], candidates: [Int: RemotePhoto], records: [String: PhotoInsight], sets: [ReviewSet]) {
        var ids = [String: Int]()
        for photo in candidates.values {
            if let identity = photo.identity { ids[identity] = ids[identity] == nil ? photo.id : -1 }
        }
        for photo in photos {
            let identity = photo.identity ?? records[photo.id].flatMap { $0.modified == photo.modified ? $0.digest : nil }
            guard let identity, let id = ids[identity], id > 0 else { continue }
            if let conflict = locals[id] {
                ids[identity] = -1
                remoteIDs[conflict.id] = nil
                locals[id] = nil
            } else {
                locals[id] = photo
                remoteIDs[photo.id] = id
            }
        }
        for set in sets where set.photos.contains(where: { remoteIDs[$0.id] != nil }) {
            guard let signature = ReplicaState.groupKey(set, records: records) else { continue }
            for photo in set.photos where remoteIDs[photo.id] != nil {
                groups[photo.id, default: []].append(Group(id: set.id, signature: signature))
            }
        }
    }

    func review(_ photo: LocalPhoto, _ choices: ReviewDecisions) -> ReplicaState.Review {
        let related = groups[photo.id] ?? []
        return ReplicaState.Review(pending: photo.modified != nil && choices.pending[photo.id] == photo.modified,
            kept: related.filter { choices.picks[$0.id] == photo.id }.map(\.signature).sorted(),
            ignored: related.filter { choices.hidden.contains($0.id) }.map(\.signature).sorted())
    }

    func apply(_ value: ReplicaState.Review, to photo: LocalPhoto, choices: inout ReviewDecisions) {
        choices.pending[photo.id] = value.pending ? photo.modified : nil
        for group in groups[photo.id] ?? [] {
            if value.ignored.contains(group.signature) { choices.hidden.insert(group.id); choices.picks[group.id] = nil }
            else { choices.hidden.remove(group.id) }
            if value.kept.contains(group.signature) { choices.picks[group.id] = photo.id; choices.pending[photo.id] = nil }
            else if choices.picks[group.id] == photo.id { choices.picks[group.id] = nil }
        }
    }
}

// Build the work list off the main actor. A large wall can contain hundreds of
// thousands of untouched photos. Only materialize settings for changed rows.
struct ReplicaPlan: Sendable {
    struct Tracking: Sendable {
        var completed: Set<Int>
        private(set) var skipped: Int

        init(changed: Set<Int>, rows: [RemotePhoto], readonly: Bool) {
            // A successful page request need not return every requested ID.
            // Only a row actually reconciled can retire its local dirty flag.
            let checked = changed.intersection(rows.lazy.map(\.id))
            skipped = changed.count - checked.count
            completed = readonly ? [] : checked
        }

        mutating func skip(_ entry: ReplicaEntry) {
            completed.remove(entry.item)
            skipped += 1
        }
    }

    let matches: ReplicaMatches
    let rows: [RemotePhoto]
    let tracking: Tracking

    init(scope: UUID, local: [LocalPhoto], photos: [Int: RemotePhoto], records: [String: PhotoInsight],
         sets: [ReviewSet], choices: ReviewDecisions, known: [String: ReplicaEntry], pulled: ReplicaState.Pull,
         changed: Set<Int>, keys: Set<String>, verified: Set<Int>? = nil) {
        let matches = ReplicaMatches(photos: local, candidates: photos, records: records, sets: sets)
        self.matches = matches
        let relevant = Set(pulled.photos.keys).union(changed).union(known.values.map(\.item))
        let edits = keys.contains { $0.hasPrefix("adjust.") }
        let movies = keys.contains { $0.hasPrefix("movie.") }
        rows = photos.values.filter { photo in
            guard verified?.contains(photo.id) != false, photo.mtimeMs != nil, photo.isMissing != true,
                  photo.deletedAt == nil else { return false }
            if relevant.contains(photo.id) { return true }
            let local = matches.locals[photo.id]
            if let local, matches.review(local, choices) != .init() { return true }
            let remote = GalleryItem(local: nil, remote: photo)
            if remote.video {
                guard movies else { return false }
                if !keys.isDisjoint(with: ReplicaState.progressKeys(remote, scope: scope)) { return true }
                guard let local else { return false }
                return keys.contains(ReplicaState.localProgressKey(local)) ||
                    !keys.isDisjoint(with: ReplicaState.progressKeys(GalleryItem(local: local, remote: photo), scope: scope))
            }
            guard edits else { return false }
            return !keys.isDisjoint(with: Adjustments.lookupKeys(remote, scope)) || local.map {
                keys.contains(Adjustments.key(GalleryItem(local: $0), scope))
            } == true
        }.sorted { $0.id < $1.id }
        tracking = Tracking(changed: changed, rows: rows, readonly: pulled.readonly)
    }
}
