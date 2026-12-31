import Foundation

protocol OfflineService: Sendable {
  var session: GallerySession { get }
  func selection(_ filter: [String: String]) async throws -> GalleryPage
  func items(_ page: GalleryPage) async throws -> [RemotePhoto]
  func verifyIdentity(_ photo: RemotePhoto) async throws -> RemotePhoto?
  func original(_ photo: RemotePhoto, motion: Bool, directory: URL, progress: ResourceProgress.Handler?) async throws -> URL
  func motionBytes(_ photo: RemotePhoto) async throws -> Int64?
  func thumbnail(_ photo: RemotePhoto, large: Bool) async throws -> Data
}

extension GalleryAPI: OfflineService {
  func motionBytes(_ photo: RemotePhoto) async throws -> Int64? {
    struct Detail: Decodable { let livePhotoSize: Int64? }
    let value: Detail = try await get("media/\(photo.id)")
    return value.livePhotoSize
  }
}

struct SavedAlbum: Codable, Identifiable, Sendable {
  struct Entry: Identifiable, Codable, Sendable {
    let id: Int
    let video: Bool
    let original: String
    let motion: String?
    var photo: RemotePhoto?
    var size: Int64?
    func matches(_ current: RemotePhoto) -> Bool {
      photo?.canRepresent(current) == true
    }
  }
  let id: UUID
  let title: String
  let date: Date
  let source: String
  let bytes: Int64
  let entries: [Entry]
  var directory: URL
}

struct OfflineFootprint: Sendable, Equatable {
  let albums: Int
  let count: Int
  let bytes: Int64

  init(_ items: [SavedAlbum]) {
    albums = items.count
    count = Set(items.flatMap { $0.entries.map(\.id) }).count
    bytes = items.reduce(0) { $0 + $1.bytes }
  }
}

enum OfflineShareInfo: Equatable, Sendable {
  case saved(count: Int, earliest: Date, latest: Date)
  case unavailable

  var notice: String {
    switch self {
    case .unavailable:
      return "部分 NAS 原件缺少可核对的离线副本，请联网后重试。"
    case let .saved(count, earliest, latest):
      let start = earliest.formatted(date: .numeric, time: .shortened)
      let end = latest.formatted(date: .numeric, time: .shortened)
      let saved = start == end ? start : "\(start) 至 \(end)"
      return "NAS 已离线。\(count) 项将使用 \(saved) 保存的版本，可能与 NAS 当前内容不同。"
    }
  }
}

actor OfflineFiles {
  func footprint(_ scope: UUID) throws -> OfflineFootprint { try OfflineFootprint(list(scope)) }

  static let shared = OfflineFiles()
  private let directory: URL
  init(directory: URL = .applicationSupportDirectory) { self.directory = directory }
  private var active = Set<UUID>()
  private var indexed = [UUID: [Int: (SavedAlbum.Entry, URL, Date)]]()
  private var invalidated = Set<UUID>()
  private var locked = Set<UUID>()

  // Keep previously available files quarantined even across a restart or
  // loss of connectivity between a privacy change and its visibility check.
  static func privacyReviewKey(_ scope: UUID) -> String { "gallery." + scope.uuidString + ".privacyReview" }
  static func privacyReview(_ scope: UUID) -> String? {
    UserDefaults.standard.string(forKey: privacyReviewKey(scope))
  }
  func pendingReviewIDs(_ scope: UUID) throws -> Set<Int> {
    indexed[scope] = nil
    return Set(try storedAlbums(scope, requireComplete: true).flatMap { $0.entries.map(\.id) })
  }
  func lock(_ scope: UUID) {
    locked.insert(scope)
    indexed[scope] = nil
  }
  func unlock(_ scope: UUID) { locked.remove(scope) }
  private func folder(_ scope: UUID) -> URL {
    directory.appending(path: "SavedAlbums").appending(path: scope.uuidString)
  }
  func erase(_ scope: UUID) throws {
    locked.remove(scope)
    invalidated.insert(scope)
    indexed[scope] = nil
    let url = folder(scope)
    if FileManager.default.fileExists(atPath: url.path) {
      try FileManager.default.removeItem(at: url)
    }
  }
  func list(_ scope: UUID) throws -> [SavedAlbum] {
    guard Self.privacyReview(scope) == nil else { return [] }
    return try storedAlbums(scope)
  }
  private func storedAlbums(_ scope: UUID, requireComplete: Bool = false) throws -> [SavedAlbum] {
    let base = folder(scope)
    let paths: [URL]
    do {
      paths = try FileManager.default.contentsOfDirectory(
        at: base, includingPropertiesForKeys: nil, options: .skipsHiddenFiles
      )
    } catch CocoaError.fileReadNoSuchFile, CocoaError.fileNoSuchFile {
      return []
    }
    // Only committed UUID directories participate. A privacy review must
    // account for every one, even when a manifest is temporarily unreadable.
    return try paths.compactMap { url -> SavedAlbum? in
      guard let id = UUID(uuidString: url.lastPathComponent) else { return nil }
      do {
        let data = try Data(contentsOf: url.appending(path: "album.json"))
        var record = try JSONDecoder().decode(SavedAlbum.self, from: data)
        guard record.id == id else { throw GalleryError.mismatch }
        record.directory = url
        return record
      } catch {
        if requireComplete { throw error }
        return nil
      }
    }.sorted { $0.date > $1.date }
  }
  func remove(_ album: SavedAlbum, scope: UUID) throws {
    indexed[scope] = nil
    try FileManager.default.removeItem(at: folder(scope).appending(path: album.id.uuidString))
  }

  func prune(inaccessible ids: Set<Int>, scope: UUID) throws {
    guard !ids.isEmpty else { return }
    let fm = FileManager.default
    var changed = false
    for album in try storedAlbums(scope, requireComplete: true) {
      let removed = album.entries.filter { ids.contains($0.id) }
      guard !removed.isEmpty else { continue }
      changed = true
      let kept = album.entries.filter { !ids.contains($0.id) }
      if kept.isEmpty {
        try fm.removeItem(at: album.directory)
      } else {
        for entry in removed {
          let entryDir = album.directory.appending(path: String(entry.id))
          if fm.fileExists(atPath: entryDir.path) { try fm.removeItem(at: entryDir) }
        }
        let keptBytes = kept.reduce(Int64(0)) { sum, entry in
          if let size = entry.size, size > 0 { return sum + size }
          let dir = album.directory.appending(path: String(entry.id))
          let names = [entry.original, entry.motion, "thumb"].compactMap { $0 }
          let actual = names.reduce(Int64(0)) { acc, name in
            acc + Int64((try? dir.appending(path: name).resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
          }
          return sum + actual
        }
        let updated = SavedAlbum(
          id: album.id, title: album.title, date: album.date, source: album.source,
          bytes: keptBytes, entries: kept, directory: album.directory
        )
        try JSONEncoder().encode(updated).write(
          to: album.directory.appending(path: "album.json"),
          options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
        )
      }
    }
    if changed { indexed[scope] = nil }
  }
  // Saved album manifests and original files stay immutable. An acknowledgement
  // belongs only to the downloaded version and expires when it is re-downloaded.
  private struct FavoriteNote: Codable {
    let mark: FavoriteChange
    let savedAt: Date
  }
  private func notes(_ scope: UUID) throws -> [Int: FavoriteNote] {
    let url = folder(scope).appending(path: ".favorites.json")
    guard FileManager.default.fileExists(atPath: url.path) else { return [:] }
    return try JSONDecoder().decode([Int: FavoriteNote].self, from: Data(contentsOf: url))
  }

  func markFavorites(_ changes: [Int: FavoriteChange], scope: UUID) throws {
    guard !invalidated.contains(scope), let rows = indexed[scope], !rows.isEmpty else { return }
    var next = try notes(scope).filter { rows[$0.key]?.2 == $0.value.savedAt }
    var changed = false
    for (id, edit) in changes {
      guard let (entry, _, savedAt) = rows[id], let photo = entry.photo, edit.matches(photo) else { continue }
      next[id] = photo.isFavorite == edit.value ? nil : FavoriteNote(mark: edit, savedAt: savedAt)
      changed = true
    }
    if changed {
      let url = folder(scope).appending(path: ".favorites.json")
      try JSONEncoder().encode(next).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
  }
  func catalog(_ scope: UUID) throws -> [Int: RemotePhoto] {
    guard !locked.contains(scope), !invalidated.contains(scope) else { return [:] }
    var result = [Int: RemotePhoto]()
    var paths = [Int: (SavedAlbum.Entry, URL, Date)]()
    let marks = (try? notes(scope)) ?? [:]
    for album in try list(scope) {
      for entry in album.entries where paths[entry.id] == nil {
        guard let photo = entry.photo else { continue }
        let directory = album.directory.appending(path: String(entry.id))
        let files = [entry.original, entry.motion].compactMap { $0 }
        guard files.count == (photo.hasLivePhoto ? 2 : 1),
              files.allSatisfy({ FileManager.default.fileExists(atPath: directory.appending(path: $0).path) })
        else { continue }
        var current = photo
        if let note = marks[entry.id], note.savedAt == album.date, note.mark.matches(photo) {
          current.isFavorite = note.mark.value
        }
        result[entry.id] = current
        paths[entry.id] = (entry, directory, album.date)
      }
    }
    indexed[scope] = paths
    return result
  }

  func file(_ photo: RemotePhoto, session: GallerySession, motion: Bool = false, thumbnail: Bool = false) -> URL? {
    guard !session.isLocked, !locked.contains(session.scope), !invalidated.contains(session.scope),
      Self.privacyReview(session.scope) == nil,
      let (entry, directory, _) = indexed[session.scope]?[photo.id], entry.matches(photo)
    else { return nil }
    let name = thumbnail ? "thumb" : motion ? entry.motion : entry.original
    guard let name, name == (name as NSString).lastPathComponent else { return nil }
    let url = directory.appending(path: name)
    return FileManager.default.fileExists(atPath: url.path) ? url : nil
  }

  // Use the exact album selected by catalog(), even when the same photo belongs to several.
  func shareInfo(_ photos: [RemotePhoto], session: GallerySession) -> OfflineShareInfo? {
    guard !photos.isEmpty else { return nil }
    var first = Date.distantFuture, last = Date.distantPast
    for photo in photos {
      guard !Task.isCancelled, let date = indexed[session.scope]?[photo.id]?.2,
            file(photo, session: session) != nil,
            !photo.hasLivePhoto || file(photo, session: session, motion: true) != nil
      else { return .unavailable }
      first = min(first, date)
      last = max(last, date)
    }
    return .saved(count: photos.count, earliest: first, latest: last)
  }

  // An online export must not silently substitute an older offline copy. Check the actual
  // server bytes if the list lacks a digest or we intend to use an indexed local copy.
  func exportVersion(_ photo: RemotePhoto, api: any OfflineService, offline: Bool) async throws -> RemotePhoto {
    try check(api.session)
    if offline {
      guard photo.identity != nil, file(photo, session: api.session) != nil else { throw GalleryError.mismatch }
      return photo
    }
    if photo.identity != nil && file(photo, session: api.session) == nil { return photo }
    guard let fresh = try await api.verifyIdentity(photo), photo.acceptsVerification(fresh) else { throw GalleryError.mismatch }
    try check(api.session)
    return fresh
  }

  // Streaming falls back to the network when no matching file exists. Before playing
  // a saved original online, make sure the NAS still has the version the user selected.
  func playbackFile(_ photo: RemotePhoto, api: any OfflineService, offline: Bool, motion: Bool) async throws -> URL? {
    try check(api.session)
    guard file(photo, session: api.session, motion: motion) != nil else { return nil }
    let verified = try await exportVersion(photo, api: api, offline: offline)
    return try validatedFile(verified, session: api.session, motion: motion)
  }

  func validatedFile(_ photo: RemotePhoto, session: GallerySession, motion: Bool = false) throws -> URL? {
    try check(session)
    guard let source = file(photo, session: session, motion: motion) else { return nil }
    try GalleryAPI.validate(source, photo: photo, motion: motion)
    try check(session)
    return source
  }

  // Never hand an album's own file to a share extension or move it out of the album.
  func export(_ photo: RemotePhoto, session: GallerySession, motion: Bool, directory: URL) throws -> URL? {
    try check(session)
    guard let asset = indexed[session.scope]?[photo.id]?.0.photo,
          let source = file(photo, session: session, motion: motion) else { return nil }
    let copy = directory.appending(path: source.lastPathComponent)
    try FileManager.default.copyItem(at: source, to: copy)
    do {
      try GalleryAPI.validate(copy, photo: asset, motion: motion)
      try check(session)
      return copy
    } catch {
      try? FileManager.default.removeItem(at: copy)
      throw error
    }
  }

  func discard(_ id: UUID, scope: UUID) throws {
    let stage = folder(scope).appending(path: "." + id.uuidString)
    if FileManager.default.fileExists(atPath: stage.path) { try FileManager.default.removeItem(at: stage) }
  }

  func reusable(_ entry: SavedAlbum.Entry, photo: RemotePhoto, at dir: URL) -> Bool {
    guard photo.identity != nil, entry.matches(photo), let source = entry.photo, entry.size != nil,
          [entry.original, entry.motion].compactMap({ $0 }).allSatisfy({ !$0.isEmpty && $0 == ($0 as NSString).lastPathComponent && $0 != "." && $0 != ".." })
    else { return false }
    do {
      try GalleryAPI.validate(dir.appending(path: entry.original), photo: source, motion: false)
      if photo.hasLivePhoto {
        guard let motion = entry.motion else { return false }
        try GalleryAPI.validate(dir.appending(path: motion), photo: source, motion: true)
      }
      return true
    } catch { return false }
  }

  func check(_ session: GallerySession) throws {
    try Task.checkCancellation()
    guard Self.privacyReview(session.scope) == nil else { throw GalleryError.access }
    guard !session.isLocked, !locked.contains(session.scope), !invalidated.contains(session.scope) else { throw GalleryError.expired }
  }

  func verified(_ photo: RemotePhoto, api: any OfflineService) async throws -> RemotePhoto {
    if photo.identity != nil { return photo }
    guard let verified = try await api.verifyIdentity(photo), photo.acceptsVerification(verified)
    else { throw GalleryError.mismatch }
    return verified
  }

  private func retrieve(_ asset: RemotePhoto, api: any OfflineService, dir: URL, transfer: @escaping ResourceProgress.Handler)
    async throws -> SavedAlbum.Entry
  {
    try check(api.session)
    let original = try await api.original(asset, motion: false, directory: dir, progress: transfer)
    try check(api.session)
    let primary = asset.fileSize
    var motion: URL?
    if asset.hasLivePhoto {
      motion = try await api.original(asset, motion: true, directory: dir) { bytes, total in
        transfer(bytes + primary, total + primary)
      }
    }
    try check(api.session)
    var size: Int64 = 0
    for file in [original, motion].compactMap({ $0 }) {
      try FileManager.default.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: file.path)
      size += Int64(try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0)
    }
    if let data = try? await api.thumbnail(asset, large: false) {
      try check(api.session)
      try data.write(to: dir.appending(path: "thumb"), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
    return SavedAlbum.Entry(id: asset.id, video: asset.mediaType == "video", original: original.lastPathComponent,
                            motion: motion?.lastPathComponent, photo: asset, size: size)
  }

  private func approvedItems(_ page: GalleryPage, number: Int, approval: TravelApproval,
                             api: any OfflineService) async throws -> [RemotePhoto] {
    let rows = try await api.items(page)
    try check(api.session)
    let mapped = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
    guard rows.count == page.next.count, mapped.count == rows.count,
          approval.versions.indices.contains(number) else { throw TravelFailure.changed }
    var photos = [RemotePhoto]()
    for id in page.next {
      guard let item = mapped[id], item.isMissing != true else { throw TravelFailure.changed }
      let asset = try await verified(item, api: api)
      try check(api.session)
      photos.append(asset)
    }
    guard try TravelApproval.page(photos) == approval.versions[number] else { throw TravelFailure.changed }
    return photos
  }

  func save(_ link: AlbumLink, api: any OfflineService, taskID: UUID, approval: TravelApproval? = nil,
            single: RemotePhoto? = nil,
            report: @escaping @Sendable (DownloadStats) -> Void) async throws {
    let scope = api.session.scope
    try check(api.session)
    guard active.insert(scope).inserted else { throw GalleryError.access }
    defer { active.remove(scope) }
    // Never pass an empty selection filter to the NAS for a single-item job.
    // A missing or inconsistent journal entry must not expand to the entire library.
    let selected: RemotePhoto?
    if let single {
      guard single.id > 0, link.id == single.offlineSource, link.count == 1, approval == nil,
            let fresh = try await api.verifyIdentity(single), single.acceptsVerification(fresh),
            fresh.deletedAt == nil else { throw GalleryError.mismatch }
      selected = fresh
    } else {
      guard !link.isSingleDownload else { throw GalleryError.invalid }
      selected = nil
    }
    if let approval {
      guard approval.scope == scope, link.id == approval.source, link.filter == approval.filter else { throw TravelFailure.changed }
      // Validate the entire repair plan before downloading even the first page, also on resume.
      let checked = try await travel(link, api: api, cache: nil, offline: false)
      guard checked.approval == approval else { throw TravelFailure.changed }
    }
    var page: GalleryPage
    if let selected { page = GalleryPage(ids: [selected.id], filter: [:]) }
    else { page = try await api.selection(link.filter) }
    try check(api.session)
    let allSaved = try list(scope)
    let old = allSaved.filter { $0.source == link.id }
    if let approval, !approval.matches(link, scope: scope, ids: page.ids, previous: old) { throw TravelFailure.changed }
    guard !page.ids.isEmpty else { throw GalleryError.emptyCollection }
    guard Set(page.ids).count == page.ids.count else { throw GalleryError.mismatch }
    let uid = UUID(), fm = FileManager.default, base = folder(scope)
    var temp = base.appending(path: "." + taskID.uuidString)
    let target = base.appending(path: uid.uuidString)
    try fm.createDirectory(at: temp, withIntermediateDirectories: true,
                           attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
    var value = URLResourceValues()
    value.isExcludedFromBackup = true
    try temp.setResourceValues(value)
    // Prefer the prior copy of this same album first, then hard-link any verified copy
    // from another saved album in the same scope to avoid duplicating multi-GB originals on disk.
    var existingByID = [Int: (SavedAlbum.Entry, URL)]()
    for album in old + allSaved.filter({ $0.source != link.id }) {
      for item in album.entries where existingByID[item.id] == nil {
        existingByID[item.id] = (item, album.directory.appending(path: String(item.id)))
      }
    }
    var entries = [SavedAlbum.Entry]()
    var stats = DownloadStats(total: page.ids.count)
    var bytes: Int64 = 0
    let ids = Set(page.ids)
    for path in try fm.contentsOfDirectory(at: temp, includingPropertiesForKeys: nil) {
      if let id = Int(path.lastPathComponent), !ids.contains(id) { try fm.removeItem(at: path) }
    }
    var pageNumber = 0
    while page.remaining > 0 {
      let batch: [RemotePhoto]
      if let selected { batch = [selected] }
      else if let approval { batch = try await approvedItems(page, number: pageNumber, approval: approval, api: api) }
      else { batch = try await api.items(page) }
      pageNumber += 1
      try check(api.session)
      guard batch.count == page.next.count, Set(batch.map(\.id)) == Set(page.next) else { throw GalleryError.mismatch }
      stats.known += batch.reduce(0) { $0 + max(0, $1.fileSize) }
      stats.measured += batch.count
      for candidate in batch {
        try check(api.session)
        guard candidate.isMissing != true, candidate.id > 0 else { throw GalleryError.mismatch }
        // Size and mtime alone cannot authorize reuse of a previously downloaded original.
        let photo = try await verified(candidate, api: api)
        try check(api.session)
        let dir = temp.appending(path: String(photo.id))
        let metadata = dir.appending(path: "entry.json")
        var entry: SavedAlbum.Entry?
        if let data = try? Data(contentsOf: metadata),
           let staged = try? JSONDecoder().decode(SavedAlbum.Entry.self, from: data),
           reusable(staged, photo: photo, at: dir) {
          entry = staged
        } else {
          if fm.fileExists(atPath: dir.path) { try fm.removeItem(at: dir) }
          try fm.createDirectory(at: dir, withIntermediateDirectories: false, attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
          if let (previous, origin) = existingByID[photo.id] {
            if reusable(previous, photo: photo, at: origin) {
              for name in [previous.original, previous.motion, "thumb"].compactMap({ $0 }) {
                let file = origin.appending(path: name)
                if name == "thumb" && !fm.fileExists(atPath: file.path) { continue }
                let dest = dir.appending(path: name)
                do { try fm.linkItem(at: file, to: dest) }
                catch { try fm.copyItem(at: file, to: dest) }
              }
              entry = previous
            }
          }
        }
        try check(api.session)
        if entry == nil {
          if let available = try temp.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage,
             available - 256 * 1024 * 1024 < photo.fileSize {
            throw CocoaError(.fileWriteOutOfSpace)
          }
          report(stats)
          entry = try await retrieve(photo, api: api, dir: dir) { [stats] received, _ in
            var live = stats
            live.network += received
            live.current = received
            report(live)
          }
          stats.network += entry?.size ?? 0
        } else {
          stats.reused += 1
        }
        try check(api.session)
        guard var entry else { throw GalleryError.mismatch }
        entry.photo = photo
        try JSONEncoder().encode(entry).write(to: metadata, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        bytes += entry.size ?? 0
        stats.known += max(0, (entry.size ?? 0) - photo.fileSize)
        stats.completedBytes = bytes
        entries.append(entry)
        stats.done = entries.count
        report(stats)
      }
      page.cursor += page.next.count
    }
    if let approval {
      var latest = try await api.selection(link.filter)
      guard approval.matches(link, scope: scope, ids: latest.ids, previous: old) else { throw TravelFailure.changed }
      var index = 0
      while latest.remaining > 0 {
        _ = try await approvedItems(latest, number: index, approval: approval, api: api)
        latest.cursor += latest.next.count
        index += 1
      }
      let current = try list(scope).filter { $0.source == link.id }
      guard index == approval.versions.count,
            approval.matches(link, scope: scope, ids: latest.ids, previous: current) else { throw TravelFailure.changed }
    }
    let record = SavedAlbum(id: uid, title: link.title, date: Date(), source: link.id, bytes: bytes,
                            entries: entries, directory: target)
    try JSONEncoder().encode(record).write(to: temp.appending(path: "album.json"), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    try check(api.session)
    try fm.moveItem(at: temp, to: target)
    indexed[scope] = nil
    for album in old {
      do { try remove(album, scope: scope) }
      catch CocoaError.fileNoSuchFile { continue }
    }
  }
}
