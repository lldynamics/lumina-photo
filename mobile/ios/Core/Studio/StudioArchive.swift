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
    var screenshotActivity: [String:Date]?

    mutating func noteScreenshots(_ ids: [String], now: Date = Date()) {
        guard !ids.isEmpty else { return }
        let limit = now.addingTimeInterval(-180 * 86400)
        var saved = (screenshotActivity ?? [:]).filter { $0.value >= limit }
        for id in ids { saved[id] = now }
        screenshotActivity = saved
    }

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
        var track: UUID?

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

    private(set) var id: UUID
    private(set) var updated: Date
    private(set) var settings: Settings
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

    // The picker can include NAS photos which are not on the current timeline.
    // Never move those references or their titles to a device-wide archive.
    var deviceOnly: Bool {
        !settings.slides.isEmpty && (settings.slides + choices).allSatisfy {
            $0.local != nil && $0.remote == nil && $0.revision == nil
        }
    }

    func storageScope(_ account: UUID?) -> UUID? { deviceOnly ? nil : account }

    func copyForEditing() -> Self {
        var next = self
        next.id = UUID()
        next.updated = Date()
        return next
    }

    // Audio is a separate user-selected file. An exported plan never carries
    // that file, its name, a media URL, or a reusable project identifier.
    func portableCopy() -> Self {
        var copy = copyForEditing()
        copy.settings.track = nil
        copy.audioExtension = nil
        return copy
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

/// Explicitly exported references and editing parameters. Account identity
/// checks prevent accidental imports into the wrong library. Authorization and
/// version checks still run against the current library before saving a copy.
struct StudioPlan: Codable, Sendable {
    private let format: String
    private let owner: String?
    let project: MovieRecord
    private static let current = "lumina.story.v1"
    static let limit = 8 * 1024 * 1024

    private static func identity(_ session: GallerySession?) throws -> String {
        guard let session, !session.isLocked, let host = session.origin.host,
              let account = session.account, account.corresponds(to: account),
              let name = account.username, let role = account.role,
              session.username == name, session.role == role else { throw StudioFailure.owner }
        let fields = [session.origin.scheme ?? "", host.lowercased(), String(session.origin.port ?? 443),
                      account.id.map(String.init) ?? "", name, role,
                      account.allowedLibraryIds?.sorted().map(String.init).joined(separator: ",") ?? "all"]
        return ReplicaState.digest(fields.map { "\($0.utf8.count):\($0)" }.joined())
    }

    static func export(_ record: MovieRecord, session: GallerySession?) throws -> Data {
        let owner = record.deviceOnly ? nil : try identity(session)
        let plan = StudioPlan(format: current, owner: owner, project: record.portableCopy())
        _ = try plan.validate(session: session)
        let data = try JSONEncoder().encode(plan)
        guard data.count <= limit else { throw StudioFailure.planSize }
        return data
    }

    static func decode(_ data: Data, session: GallerySession?) throws -> Self {
        guard data.count <= limit else { throw StudioFailure.planSize }
        guard let plan = try? JSONDecoder().decode(Self.self, from: data) else { throw StudioFailure.invalidPlan }
        _ = try plan.validate(session: session)
        return plan
    }

    static func read(_ url: URL, session: GallerySession?) throws -> Self {
        guard url.isFileURL else { throw StudioFailure.invalidPlan }
        let access = url.startAccessingSecurityScopedResource()
        defer { if access { url.stopAccessingSecurityScopedResource() } }
        let info = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
        guard info.isRegularFile == true, let length = info.fileSize, length > 0 else { throw StudioFailure.invalidPlan }
        guard length <= limit else { throw StudioFailure.planSize }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        guard let bytes = try handle.read(upToCount: limit + 1), bytes.count == length else { throw StudioFailure.invalidPlan }
        return try decode(bytes, session: session)
    }

    fileprivate func validate(session: GallerySession?) throws -> MovieRecord {
        let edit = project.settings
        guard format == Self.current, edit.title.count <= 60, !edit.slides.isEmpty,
              (2...8).contains(edit.seconds), edit.track == nil, project.audioExtension == nil,
              StorySound(anyValue: edit.sound) != nil,
              Set(edit.slides).count == edit.slides.count else { throw StudioFailure.invalidPlan }
        for ref in edit.slides + project.choices {
            if let local = ref.local {
                guard !local.isEmpty, local.utf8.count <= 1024, ref.remote == nil, ref.revision == nil else {
                    throw StudioFailure.invalidPlan
                }
            } else {
                guard let id = ref.remote, id > 0, let revision = ref.revision,
                      revision.hasPrefix("\(id)-"), revision.utf8.count <= 1024 else { throw StudioFailure.invalidPlan }
            }
        }
        let expected = project.deviceOnly ? nil : try Self.identity(session)
        guard owner == expected else { throw StudioFailure.owner }
        return project.portableCopy()
    }
}

enum StudioFailure: LocalizedError {
    case missing(Int), audio, obsolete, unreadable, owner, invalidPlan, planSize
    var errorDescription: String? {
        switch self {
        case .owner: "请登录原 NAS 账号，并确认服务器地址和图库权限与导出时一致。"
        case .invalidPlan: "无法识别此回忆方案，未更改已有草稿。"
        case .planSize: "编辑方案超过 8 MB，请减少备选照片后重试。"
        case .missing(let count): "有 \(count) 张照片不可用或已变更。请检查照片权限和 NAS 连接后重试，原草稿已保留。"
        case .audio: "配乐暂时不可用，请重新选择音频或切换配乐。"
        case .unreadable: "部分草稿无法读取，原记录和配乐已保留。请解锁设备并检查存储后重试。"
        case .obsolete: "该草稿已删除或已在其他窗口更新，请重新打开。"
        }
    }
}

actor StudioArchive {
    static let shared = StudioArchive()
    private let base: URL
    private let files = FileManager.default
    private var expired = Set<UUID>()
    private var erased = Set<UUID>()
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

    func record(_ refs: [StudioReference], editing: Bool, scope: UUID?, screenshots: [String] = []) throws {
        var recent = try history(scope)
        recent.add(refs, editing: editing)
        recent.noteScreenshots(screenshots)
        let dir = folder(scope)
        try prepare(dir)
        try JSONEncoder().encode(recent).write(to: dir.appending(path: "history.json"), options: [.atomic, .completeFileProtection])
    }

    func clearHistory(_ scope: UUID?) throws {
        let url = folder(scope).appending(path: "history.json")
        if files.fileExists(atPath: url.path) { try files.removeItem(at: url) }
    }

    func movieList(_ scope: UUID?) throws -> (items: [MovieRecord], partial: Bool) {
        try validate(scope)
        let root = folder(scope)
        let children: [URL]
        do { children = try files.contentsOfDirectory(at: root, includingPropertiesForKeys: nil, options: .skipsHiddenFiles) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            return ([], false)
        }
        var entries = [MovieRecord]()
        var partial = false
        for dir in children {
            guard let id = UUID(uuidString: dir.lastPathComponent) else { continue }
            do { entries.append(try read(id, scope: scope)) }
            catch { partial = true }
        }
        return (entries.sorted { $0.updated > $1.updated }, partial)
    }

    // Move the whole directory within Application Support. A failed move leaves
    // both the original project and its music intact. Never replace a saved edit.
    private func preserveDeviceDrafts(_ scope: UUID) throws {
        // Preserve every readable local project even if another project is
        // corrupt. Never remove a directory whose contents could not be read.
        let projects = try movieList(scope)
        for project in projects.items where project.deviceOnly {
            let local = folder(nil)
            try prepare(local)
            let name = project.id.uuidString
            let old = folder(scope).appending(path: name, directoryHint: .isDirectory)
            let destination = local.appending(path: name, directoryHint: .isDirectory)
            if files.fileExists(atPath: destination.path) {
                let duplicate = project.copyForEditing()
                try save(duplicate, audio: audio(project, at: old), scope: nil)
                try files.removeItem(at: old)
            } else {
                try files.moveItem(at: old, to: destination)
            }
        }
        if projects.partial { throw StudioFailure.unreadable }
    }

    func visibleList(_ scope: UUID?) throws -> (items: [MovieRecord], partial: Bool) {
        if let scope, expired.contains(scope) {
            let local = try movieList(nil)
            return (local.items.filter(\.deviceOnly), local.partial || files.fileExists(atPath: folder(scope).path))
        }
        if let scope {
            do { try preserveDeviceDrafts(scope) }
            catch StudioFailure.unreadable { /* list readable projects and surface a warning */ }
        }
        let local = try movieList(nil)
        let safe = local.items.filter(\.deviceOnly)
        guard let scope else { return (safe, local.partial) }
        let account = try movieList(scope)
        return ((safe + account.items).sorted { $0.updated > $1.updated }, local.partial || account.partial)
    }

    @discardableResult
    func saveForEditing(_ item: MovieRecord, audio: URL?, account: UUID?) throws -> Bool {
        let destination = item.storageScope(account)
        guard destination != nil || item.deviceOnly else { throw GalleryError.expired }
        // An existing mixed project stays scoped even if not all picker assets
        // could be resolved at reopen time.
        if let account {
            try validate(account)
            let url = folder(account).appending(path: item.id.uuidString).appending(path: "draft.json")
            if files.fileExists(atPath: url.path) {
                let previous = try read(item.id, scope: account)
                if !previous.deviceOnly {
                    try save(item, audio: audio, scope: account)
                    return false
                }
                try preserveDeviceDrafts(account)
            }
        }
        try save(item, audio: audio, scope: destination)
        return destination == nil
    }

    func exportPlan(_ item: MovieRecord, session: GallerySession?) throws -> Data {
        guard item.deviceOnly || session != nil else { throw StudioFailure.owner }
        let stored = try read(item.id, scope: item.storageScope(session?.scope))
        guard stored.updated == item.updated else { throw StudioFailure.obsolete }
        return try StudioPlan.export(stored, session: session)
    }

    func restorePlan(_ plan: StudioPlan, assets: [StudioReference: GalleryItem], session: GallerySession?) throws {
        let item = try plan.validate(session: session)
        // Require every slide to match its original reference, in particular
        // when the same numeric NAS ID now represents different bytes.
        for ref in item.settings.slides {
            guard let row = assets[ref], StudioReference(row) == ref, row.remote?.isMissing != true,
                  row.remote?.deletedAt == nil else { throw StudioFailure.missing(1) }
        }
        _ = try item.restore(assets)
        try save(item, audio: nil, scope: item.storageScope(session?.scope))
    }

    func duplicate(_ item: MovieRecord, account: UUID?) throws {
        let owner = item.storageScope(account)
        let stored = try read(item.id, scope: owner)
        guard stored.updated == item.updated else { throw StudioFailure.obsolete }
        let dir = folder(owner).appending(path: item.id.uuidString)
        try save(stored.copyForEditing(), audio: audio(stored, at: dir), scope: owner)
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
        guard !erased.contains(scope) else { return }
        // This actor method never suspends. Only the cleanup itself may read a
        // failed scope on retry. Keep blocking all other operations on failure.
        expired.remove(scope)
        defer { expired.insert(scope) }
        try clearHistory(scope)
        do { try preserveDeviceDrafts(scope) }
        catch StudioFailure.unreadable {
            for project in try movieList(scope).items where !project.deviceOnly {
                try delete(project.id, scope: scope)
            }
            throw StudioFailure.unreadable
        }
        let url = folder(scope)
        do { try files.removeItem(at: url) }
        catch let error as CocoaError where error.code == .fileNoSuchFile {}
        erased.insert(scope)
    }
}
