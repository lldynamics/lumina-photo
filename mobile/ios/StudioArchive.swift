import Foundation

// References keep the user's order without making additional photo or video copies.
struct StudioReference: Hashable, Codable, Sendable {
    let local: String?
    let remote: Int?
    let revision: String?

    init(_ item: GalleryItem) {
        local = item.local?.id
        remote = local == nil ? item.remote?.id : nil
        revision = local == nil ? item.remote?.preferenceRevision : nil
    }

    func resolve(local photos: [String: LocalPhoto], remote library: [Int: RemotePhoto], scope: UUID? = nil, defaults: UserDefaults = .standard) -> GalleryItem? {
        if let local, let photo = photos[local] { return GalleryItem(local: photo) }
        guard let remote, let item = library[remote], item.isMissing != true,
              let revision, item.preferenceRevisions.contains(revision) else { return nil }
        if revision == item.unverifiedRevision && revision != item.preferenceRevision {
            let key = "draft.version." + ReplicaState.digest((scope?.uuidString ?? "") + revision)
            guard EditHistory.bindDraft(key, to: item.preferenceRevision, defaults: defaults) else { return nil }
        }
        return GalleryItem(local: nil, remote: item)
    }
}

struct StudioHistory: Codable, Sendable {
    var viewed = [StudioReference]()
    var edited = [StudioReference]()

    mutating func add(_ items: [StudioReference], editing: Bool) {
        var seen = Set<StudioReference>()
        let values = items + (editing ? edited : viewed)
        let recent = Array(values.filter { seen.insert($0).inserted }.prefix(24))
        if editing { edited = recent } else { viewed = recent }
    }
}

struct MovieRecord: Identifiable, Codable, Sendable {
    struct Settings: Equatable, Codable, Sendable {
        let title: String
        let slides: [StudioReference]
        let seconds: Int
        let portrait: Bool
        let hd: Bool
        let sound: String
        let fade: Bool
        let track: UUID?

        init(_ draft: StoryDraft) {
            title = String(draft.title.prefix(60))
            slides = draft.slides.map(StudioReference.init)
            seconds = draft.seconds
            portrait = draft.portrait
            hd = draft.hd
            sound = draft.sound
            fade = draft.fade
            track = draft.trackID
        }
    }

    let id: UUID
    let updated: Date
    let settings: Settings
    private(set) var choices: [StudioReference]
    var audioExtension: String?
    var title: String { settings.title.isEmpty ? "未命名回忆" : settings.title }
    var duration: Int { settings.slides.count * settings.seconds }

    init(_ draft: StoryDraft, options: [GalleryItem], updated: Date = Date()) {
        id = draft.id
        self.updated = updated
        settings = Settings(draft)
        choices = options.filter { !$0.video }.map(StudioReference.init)
    }

    // A partially loaded library can temporarily hide unselected photos from the picker.
    // Saving another edit must preserve the original list of choices for later sessions.
    mutating func retainChoices(from earlier: Self) {
        var seen = Set<StudioReference>()
        choices = (earlier.choices + choices).filter { seen.insert($0).inserted }
    }

    // A missing original must never silently change the cover or shorten an existing project.
    func restore(_ assets: [StudioReference: GalleryItem]) throws -> (StoryDraft, [GalleryItem]) {
        let slides = settings.slides.compactMap { assets[$0] }
        guard !slides.isEmpty, slides.count == settings.slides.count, slides.allSatisfy({ !$0.video }),
              Set(slides.map(\.id)).count == slides.count, (2...8).contains(settings.seconds) else {
            throw StudioFailure.missing(max(1, settings.slides.count - slides.count))
        }
        var unique = Set<String>()
        let options = (choices.compactMap { assets[$0] } + slides).filter { !$0.video && unique.insert($0.id).inserted }
        return (StoryDraft(id: id, trackID: settings.track, title: settings.title, slides: slides, seconds: settings.seconds,
                           portrait: settings.portrait, hd: settings.hd, sound: settings.sound, fade: settings.fade), options)
    }
}

enum StudioFailure: LocalizedError {
    case missing(Int), audio, obsolete
    var errorDescription: String? {
        switch self {
        case .missing(let count): "有 \(count) 张照片不可用或已变更。请检查照片权限和 NAS 连接后重试，原草稿已保留。"
        case .audio: "配乐暂时不可用，请重新选择音频或切换配乐。"
        case .obsolete: "该草稿已删除或已在其他窗口更新，请重新打开。"
        }
    }
}

actor StudioArchive {
    static let shared = StudioArchive()
    private let base: URL
    private let files = FileManager.default
    private var expired = Set<UUID>()
    private var deleted = Set<UUID>()

    init(directory: URL = .applicationSupportDirectory) {
        base = directory.appending(path: "LuminaStudio", directoryHint: .isDirectory)
    }

    private func folder(_ scope: UUID?) -> URL {
        base.appending(path: scope?.uuidString ?? "local", directoryHint: .isDirectory)
    }

    private func validate(_ scope: UUID?) throws {
        if let scope, expired.contains(scope) { throw GalleryError.expired }
    }

    private func prepare(_ url: URL) throws {
        var directory = url
        try files.createDirectory(at: directory, withIntermediateDirectories: true)
        var attributes = URLResourceValues()
        attributes.isExcludedFromBackup = true
        try directory.setResourceValues(attributes)
    }

    func history(_ scope: UUID?) throws -> StudioHistory {
        try validate(scope)
        let url = folder(scope).appending(path: "history.json")
        guard files.fileExists(atPath: url.path) else { return StudioHistory() }
        return try JSONDecoder().decode(StudioHistory.self, from: Data(contentsOf: url))
    }

    func record(_ refs: [StudioReference], editing: Bool, scope: UUID?) throws {
        var recent = try history(scope)
        recent.add(refs, editing: editing)
        let dir = folder(scope)
        try prepare(dir)
        try JSONEncoder().encode(recent).write(to: dir.appending(path: "history.json"), options: [.atomic, .completeFileProtection])
    }

    func clearHistory(_ scope: UUID?) throws {
        let url = folder(scope).appending(path: "history.json")
        if files.fileExists(atPath: url.path) { try files.removeItem(at: url) }
    }

    func movies(_ scope: UUID?) throws -> [MovieRecord] {
        try validate(scope)
        let root = folder(scope)
        guard files.fileExists(atPath: root.path) else { return [] }
        var entries = [MovieRecord]()
        for dir in try files.contentsOfDirectory(at: root, includingPropertiesForKeys: nil, options: .skipsHiddenFiles) {
            guard let id = UUID(uuidString: dir.lastPathComponent),
                  let item = try? read(id, scope: scope) else { continue }
            entries.append(item)
        }
        return entries.sorted { $0.updated > $1.updated }
    }

    private func read(_ id: UUID, scope: UUID?) throws -> MovieRecord {
        try validate(scope)
        let path = folder(scope).appending(path: id.uuidString).appending(path: "draft.json")
        let record = try JSONDecoder().decode(MovieRecord.self, from: Data(contentsOf: path))
        guard record.id == id else { throw StudioFailure.obsolete }
        return record
    }

    private func audio(_ item: MovieRecord, at directory: URL) -> URL? {
        guard let id = item.settings.track, let ext = item.audioExtension,
              ext.count <= 10, ext.allSatisfy({ $0.isLetter || $0.isNumber }) else { return nil }
        return directory.appending(path: id.uuidString + "." + ext)
    }

    func save(_ draft: MovieRecord, audio source: URL?, scope: UUID?) throws {
        try validate(scope)
        guard !deleted.contains(draft.id), !draft.settings.slides.isEmpty else { throw StudioFailure.obsolete }
        let dir = folder(scope).appending(path: draft.id.uuidString, directoryHint: .isDirectory)
        let json = dir.appending(path: "draft.json")
        let prior = files.fileExists(atPath: json.path) ? try read(draft.id, scope: scope) : nil
        if let prior, prior.updated > draft.updated { throw StudioFailure.obsolete }
        var next = draft
        if let prior { next.retainChoices(from: prior) }
        try prepare(dir)
        var added: URL?
        do {
            if draft.settings.track != nil {
                next.audioExtension = source?.pathExtension ?? prior?.audioExtension
                guard let target = audio(next, at: dir) else { throw StudioFailure.audio }
                if !files.fileExists(atPath: target.path) {
                    guard let source, source.isFileURL else { throw StudioFailure.audio }
                    let staging = dir.appending(path: UUID().uuidString + ".part")
                    defer { try? files.removeItem(at: staging) }
                    try files.copyItem(at: source, to: staging)
                    #if os(iOS)
                    try files.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: staging.path)
                    #endif
                    try files.moveItem(at: staging, to: target)
                    added = target
                }
            }
            try JSONEncoder().encode(next).write(to: json, options: [.atomic, .completeFileProtection])
        } catch {
            if let added { try? files.removeItem(at: added) }
            throw error
        }
        if let prior, let old = audio(prior, at: dir), old != audio(next, at: dir) { try? files.removeItem(at: old) }
    }

    func copyMusic(_ id: UUID, scope: UUID?, into target: URL) throws -> URL? {
        let item = try read(id, scope: scope)
        guard item.settings.track != nil else { return nil }
        let dir = folder(scope).appending(path: id.uuidString)
        guard let file = audio(item, at: dir), files.fileExists(atPath: file.path) else { throw StudioFailure.audio }
        let result = target.appending(path: "music." + file.pathExtension)
        try files.copyItem(at: file, to: result)
        return result
    }

    func delete(_ id: UUID, scope: UUID?) throws {
        try validate(scope)
        try files.removeItem(at: folder(scope).appending(path: id.uuidString))
        deleted.insert(id)
    }

    func erase(_ scope: UUID) throws {
        expired.insert(scope)
        let url = folder(scope)
        if files.fileExists(atPath: url.path) { try files.removeItem(at: url) }
    }
}
