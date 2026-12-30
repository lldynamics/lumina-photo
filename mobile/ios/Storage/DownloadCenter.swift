import ActivityKit
import BackgroundTasks
import Network
import Photos
import SwiftUI

enum DownloadConflict: LocalizedError {
    case duplicate, preparing
    var errorDescription: String? {
        switch self {
        case .duplicate: "项目已保存或已有未完成的同类任务，请在「下载与离线」中查看。"
        case .preparing: "正在准备存到系统相册，请稍后再试。"
        }
    }
}

// Store only task metadata and selected media. Authentication always comes from the current session.
private enum DownloadJournal {
    static func root(_ scope: UUID) -> URL {
        URL.applicationSupportDirectory.appending(path: "PhotoDownloads").appending(path: scope.uuidString)
    }
    static func file(_ scope: UUID, _ name: String) -> URL { root(scope).appending(path: name + ".json") }
    static func restore(_ scope: UUID) throws -> [DownloadJob] {
        let dir = root(scope)
        let path = file(scope, "queue")
        guard FileManager.default.fileExists(atPath: path.path) else { return [] }
        let jobs = try JSONDecoder().decode([DownloadJob].self, from: Data(contentsOf: path)).map(\.recovered)
        // Upgrade older .complete files when unlocked so background tasks can resume them.
        let protection: [FileAttributeKey: Any] = [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
        try? FileManager.default.setAttributes(protection, ofItemAtPath: dir.path)
        try? FileManager.default.setAttributes(protection, ofItemAtPath: path.path)
        return jobs
    }
    static func checkSystemJobs(_ jobs: [DownloadJob], scope: UUID, ids: Set<Int>) throws {
        for job in jobs where !job.isAlbum && job.phase != .finished {
            let url = file(scope, job.id.uuidString)
            let photos = try JSONDecoder().decode([RemotePhoto].self, from: Data(contentsOf: url))
            guard photos.count == job.total, (0...photos.count).contains(job.completed) else { throw GalleryError.invalid }
            guard !photos.dropFirst(job.completed).contains(where: { ids.contains($0.id) }) else {
                throw DownloadConflict.duplicate
            }
        }
    }
    static func store<T: Encodable>(_ value: T, scope: UUID, name: String) throws {
        var directory = root(scope)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        var info = URLResourceValues()
        info.isExcludedFromBackup = true
        try directory.setResourceValues(info)
        try JSONEncoder().encode(value).write(to: file(scope, name),
                                              options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
    static func remove(_ scope: UUID, _ id: UUID? = nil) throws {
        let path = id.map { file(scope, $0.uuidString) } ?? root(scope)
        if FileManager.default.fileExists(atPath: path.path) { try FileManager.default.removeItem(at: path) }
    }
}

@MainActor @Observable final class DownloadCenter {
    static let identifier = "com.lumina.photo.download"
    private weak var owner: GalleryStore?
    private var scope: UUID?
    private var monitor: NWPathMonitor?
    private var online = false
    private var wireless = false
    private var runner: Task<Void, Never>?
    private var activityUpdate: Task<Void, Never>?
    private var current: UUID?
    private var token = UUID()
    private var preparingSystemSave: UUID?
    private var background: UIBackgroundTaskIdentifier = .invalid
    private var suspended = false
    private var started = Date()
    private var lastUpdate = Date.distantPast
    private var lastLiveActivity = Date.distantPast
    private(set) var jobs = [DownloadJob]()
    private(set) var stats = DownloadStats(total: 0)
    private(set) var speed: Double = 0
    var issue: String?
    var toast: String?
    var wifiOnly = UserDefaults.standard.bool(forKey: "gallery.download.wifi") {
        didSet {
            UserDefaults.standard.set(wifiOnly, forKey: "gallery.download.wifi")
            reconcile()
        }
    }

    var blocked: String? {
        if !online { return "正在等待网络连接" }
        if wifiOnly && !wireless { return "正在等待 Wi-Fi" }
        if suspended { return "等待系统分配后台时间，回到前台后继续" }
        return nil
    }
    var outstanding: Int { jobs.lazy.filter { $0.phase != .finished }.count }
    var active: DownloadJob? { jobs.first { $0.phase == .running } }

    func attach(_ store: GalleryStore) {
        guard let next = store.visibleScope else { return }
        if next == scope { owner = store; reconcile(); return }
        if scope != nil { reset() }
        issue = nil
        do { jobs = try DownloadJournal.restore(next) }
        catch is DecodingError {
            let queue = DownloadJournal.file(next, "queue")
            do {
                try FileManager.default.moveItem(at: queue, to: DownloadJournal.file(next, "damaged-" + UUID().uuidString))
                jobs = []
                issue = "原下载队列无法解码，已隔离保留。可重新添加任务。"
            } catch { issue = "无法保留损坏的下载队列，请检查存储。"; return }
        } catch { issue = "无法读取下载任务，请检查设备存储。"; return }
        owner = store
        scope = next
        let network = NWPathMonitor()
        network.pathUpdateHandler = { [weak self] path in
            let ready = path.status == .satisfied
            let wifi = path.usesInterfaceType(.wifi) || path.usesInterfaceType(.wiredEthernet)
            Task { @MainActor in
                guard let self, self.scope == next else { return }
                self.online = ready
                self.wireless = wifi
                self.reconcile()
            }
        }
        monitor = network
        network.start(queue: DispatchQueue(label: "Lumina.gallery.download"))
        reconcile()
    }

    static func erase(_ scope: UUID) throws { try DownloadJournal.remove(scope) }

    func reset() {
        monitor?.cancel()
        monitor = nil
        runner?.cancel()
        token = UUID()
        preparingSystemSave = nil
        runner = nil
        jobs = []
        stats = DownloadStats(total: 0)
        speed = 0
        suspended = false
        wireless = false
        online = false
        current = nil
        owner = nil
        scope = nil
        issue = nil
        toast = nil
        endBackground()
        syncLiveActivity(active: nil)
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.identifier)
    }

    private func syncLiveActivity(active job: DownloadJob?) {
        let state: DownloadSnapshot
        let running: Bool
        if let job, job.phase == .running {
            let speedText = speed > 0 ? "\(formatByteSize(Int64(speed)))/s" : ""
            state = DownloadSnapshot(title: job.title, done: stats.done, total: max(job.total, stats.total), speed: speedText, running: true)
            running = true
        } else {
            state = DownloadSnapshot(title: String(localized: "离线下载"), done: 0, total: 0, speed: "", running: false)
            running = false
        }
        let foreground = UIApplication.shared.applicationState == .active
        let previous = activityUpdate
        previous?.cancel()
        activityUpdate = Task {
            await previous?.value
            guard !Task.isCancelled else { return }
            let content = ActivityContent(state: state, staleDate: Date(timeIntervalSinceNow: 300))
            if !running {
                for activity in Activity<DownloadActivity>.activities {
                    await activity.end(content, dismissalPolicy: .immediate)
                }
            } else if let activity = Activity<DownloadActivity>.activities.first {
                await activity.update(content)
            } else if foreground && ActivityAuthorizationInfo().areActivitiesEnabled {
                _ = try? Activity<DownloadActivity>.request(attributes: DownloadActivity(), content: content, pushType: nil)
            }
        }
    }

    private func persist() throws {
        guard let scope, owner?.visibleScope == scope else { throw GalleryError.expired }
        try DownloadJournal.store(jobs, scope: scope, name: "queue")
    }

    private func snapshot() {
        do { try persist() }
        catch { issue = "任务进度未保存，\(error.localizedDescription)" }
    }

    func hasAlbum(_ id: String) -> Bool { jobs.contains { $0.source == id && $0.phase != .finished } }

    @discardableResult func saveOffline(_ photo: RemotePhoto) throws -> UUID {
        guard let scope, let owner, let api = owner.api, scope == api.session.scope,
              !api.session.isLocked, api.unlockCookie == nil else { throw GalleryError.access }
        guard photo.id > 0, photo.isMissing != true, photo.deletedAt == nil else { throw GalleryError.mismatch }
        guard !owner.hasOfflineCopy(photo), !hasAlbum(photo.offlineSource) else { throw DownloadConflict.duplicate }
        let id = UUID()
        jobs.append(DownloadJob(id: id, title: photo.filename, source: photo.offlineSource, filter: [:],
                                total: 1, bytes: photo.fileSize, offlinePhoto: photo))
        do { try persist() }
        catch { jobs.removeLast(); throw error }
        reconcile()
        return id
    }

    func add(_ link: AlbumLink) {
        guard owner?.hasUnlockedFolders == false else { issue = "请先锁定隐私文件夹再创建离线任务。"; return }
        guard !link.locked, !hasAlbum(link.id), scope != nil else { return }
        jobs.append(DownloadJob(id: UUID(), title: link.title, source: link.id, filter: link.filter, total: link.count, bytes: 0))
        snapshot()
        reconcile()
    }

    func add(_ pack: TravelPack) throws {
        let link = pack.link
        guard owner?.hasUnlockedFolders == false, pack.canRepair, !link.locked, let approval = pack.approval, approval.scope == scope,
              approval.filter == link.filter, approval.source == link.id, !hasAlbum(link.id) else { throw TravelFailure.changed }
        let job = DownloadJob(id: UUID(), title: link.title, source: link.id, filter: link.filter,
                              total: pack.count, bytes: pack.bytes, approval: approval)
        jobs.append(job)
        do { try persist() }
        catch { jobs.removeAll { $0.id == job.id }; throw error }
        reconcile()
    }

    func saveToSystemPhotos(_ photos: [RemotePhoto]) async throws {
        guard let scope, let access = owner?.api, access.session.scope == scope, !access.session.isLocked,
              access.unlockCookie == nil, !photos.isEmpty else { throw GalleryError.access }
        guard preparingSystemSave == nil else { throw DownloadConflict.preparing }
        let reservation = UUID()
        preparingSystemSave = reservation
        defer { if preparingSystemSave == reservation { preparingSystemSave = nil } }
        let pending = jobs.filter { !$0.isAlbum && $0.phase != .finished }
        try await Task.detached {
            guard photos.allSatisfy({ $0.id > 0 && $0.isMissing != true && $0.deletedAt == nil }) else {
                throw GalleryError.mismatch
            }
            let ids = Set(photos.map(\.id))
            guard ids.count == photos.count else { throw DownloadConflict.duplicate }
            try DownloadJournal.checkSystemJobs(pending, scope: scope, ids: ids)
        }.value
        try Task.checkCancellation()
        guard self.scope == scope, !access.session.isLocked, access.matchesAccess(owner?.api) else { throw GalleryError.expired }
        let permission = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        try Task.checkCancellation()
        guard permission == .authorized || permission == .limited else { throw TransferError.permission }
        guard self.scope == scope, !access.session.isLocked, access.matchesAccess(owner?.api) else { throw GalleryError.expired }
        let id = UUID()
        let size = try await Task.detached {
            try DownloadJournal.store(photos, scope: scope, name: id.uuidString)
            return photos.reduce(Int64(0)) { $0 + max(0, $1.fileSize) }
        }.value
        guard !Task.isCancelled, self.scope == scope, !access.session.isLocked, access.matchesAccess(owner?.api) else {
            try? DownloadJournal.remove(scope, id)
            try Task.checkCancellation()
            throw GalleryError.expired
        }
        let title = photos.count == 1 ? "存到系统相册 · \(photos[0].filename)" : "存到系统相册 · \(photos.count) 项"
        jobs.append(DownloadJob(id: id, title: title, source: nil, filter: [:], total: photos.count, bytes: size,
                                systemSaveConfirmed: true))
        do { try persist() }
        catch {
            jobs.removeAll { $0.id == id }
            try? DownloadJournal.remove(scope, id)
            throw error
        }
        reconcile()
    }

    func set(_ id: UUID, phase: DownloadJob.Phase, confirmSystemSave: Bool = false) {
        guard let index = jobs.firstIndex(where: { $0.id == id }), !jobs[index].committing else { return }
        if jobs[index].needsConfirmation {
            guard confirmSystemSave && phase == .waiting else { return }
            jobs[index].systemSaveConfirmed = true
        }
        jobs[index].phase = phase
        jobs[index].error = nil
        if id == current { runner?.cancel() }
        snapshot()
        reconcile()
    }

    func pauseAll() {
        var changed = false
        for i in jobs.indices where !jobs[i].committing && (jobs[i].phase == .running || jobs[i].phase == .waiting) {
            jobs[i].phase = .paused
            jobs[i].error = nil
            changed = true
        }
        guard changed else { return }
        runner?.cancel()
        snapshot()
        reconcile()
    }

    func resumeAll() {
        var changed = false
        for i in jobs.indices where !jobs[i].committing && !jobs[i].needsConfirmation && (jobs[i].phase == .paused || jobs[i].phase == .failed) {
            jobs[i].phase = .waiting
            jobs[i].error = nil
            changed = true
        }
        guard changed else { return }
        snapshot()
        reconcile()
    }

    func clearFinished() {
        let finishedIDs = jobs.filter { $0.phase == .finished }.map(\.id)
        for id in finishedIDs { cancel(id) }
    }

    func cancel(_ id: UUID) {
        guard let scope, let item = jobs.first(where: { $0.id == id }), !item.committing || item.phase == .failed else { return }
        if id == current { runner?.cancel() }
        jobs.removeAll { $0.id == id }
        snapshot()
        do { try DownloadJournal.remove(scope, id) } catch { issue = error.localizedDescription }
        Task {
            do { try await OfflineFiles.shared.discard(id, scope: scope) }
            catch { if self.scope == scope { issue = error.localizedDescription } }
        }
    }

    func foreground() {
        suspended = false
        endBackground()
        reconcile()
    }

    func enterBackground() {
        guard outstanding > 0 else { return }
        schedule()
        if runner != nil && background == .invalid {
            background = UIApplication.shared.beginBackgroundTask(withName: "相册下载") { [weak self] in
                Task { @MainActor in self?.suspend() }
            }
        }
    }

    private func endBackground() {
        if background != .invalid {
            UIApplication.shared.endBackgroundTask(background)
            background = .invalid
        }
    }

    func suspend() {
        guard UIApplication.shared.applicationState == .background else { endBackground(); return }
        suspended = true
        runner?.cancel()
        endBackground()
        schedule()
    }

    private func schedule() {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.identifier)
        guard jobs.contains(where: { $0.phase == .running || $0.phase == .waiting }) else { return }
        let request = BGProcessingTaskRequest(identifier: Self.identifier)
        request.requiresNetworkConnectivity = true
        do { try BGTaskScheduler.shared.submit(request) }
        catch { issue = "系统暂未允许后台下载，可回到前台继续。" }
    }

    func runScheduled(store: GalleryStore) async -> Bool {
        guard let api = store.api, api.session.expires > Date() else { return false }
        suspended = false
        attach(store)
        schedule()
        for _ in 0..<10 where !online && !Task.isCancelled { try? await Task.sleep(for: .milliseconds(250)) }
        reconcile()
        while let runner, !Task.isCancelled { await runner.value }
        schedule()
        return !Task.isCancelled && jobs.allSatisfy { $0.phase == .finished || $0.phase == .paused }
    }

    private func reconcile() {
        if blocked != nil {
            runner?.cancel()
            if runner == nil { endBackground() }
            return
        }
        guard runner == nil, let store = owner, var api = store.api, scope == api.session.scope else { return }
        guard let index = jobs.firstIndex(where: { $0.phase == .waiting && !$0.needsConfirmation }) else {
            endBackground()
            syncLiveActivity(active: nil)
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.identifier)
            return
        }
        jobs[index].phase = .running
        api.unlockCookie = nil
        api.wifiOnly = wifiOnly
        let job = jobs[index]
        let stamp = UUID()
        token = stamp
        current = job.id
        stats = DownloadStats(total: job.total)
        speed = 0
        started = Date()
        lastUpdate = .distantPast
        snapshot()
        syncLiveActivity(active: job)
        runner = Task { [self, api] in
            defer {
                if token == stamp {
                    current = nil
                    runner = nil
                    snapshot()
                    reconcile()
                }
            }
            let report: @Sendable (DownloadStats) -> Void = { progress in
                Task { @MainActor in self.receive(progress, stamp: stamp) }
            }
            do {
                if let source = job.source {
                    let link = AlbumLink(id: source, title: job.title, count: job.total, symbol: "photo.stack", filter: job.filter)
                    try await OfflineFiles.shared.save(link, api: api, taskID: job.id, approval: job.approval,
                                                       single: job.offlinePhoto, report: report)
                    guard stamp == token, store.visibleScope == api.session.scope else { return }
                    await store.reloadOffline()
                    if let selected = job.offlinePhoto, selected.identity == nil,
                       let verified = store.savedOriginals[selected.id], selected.acceptsVerification(verified) {
                        await store.applyVerifiedOriginal(verified, for: selected, api: api)
                    }
                } else {
                    guard job.offlinePhoto == nil else { throw GalleryError.invalid }
                    try await save(job, store: store, api: api, stamp: stamp, report: report)
                }
                guard stamp == token, let i = jobs.firstIndex(where: { $0.id == job.id }) else { return }
                jobs[i].phase = .finished
                jobs[i].completed = jobs[i].total
                jobs[i].committing = false
                toast = "已完成「\(job.title)」"
                if let scope { try? DownloadJournal.remove(scope, job.id) }
            } catch {
                guard stamp == token, let i = jobs.firstIndex(where: { $0.id == job.id }) else { return }
                let superseded = api.session.invalidated(by: error) && store.api?.session.scope == api.session.scope &&
                    store.api?.session.expires != api.session.expires
                if Task.isCancelled || superseded && !jobs[i].committing {
                    if jobs[i].phase == .running { jobs[i].phase = .waiting }
                } else {
                    jobs[i].phase = .failed
                    jobs[i].error = TransferRules.connectionError(error)
                    await store.handle(error, scope: api.session.scope)
                }
            }
        }
    }

    private func receive(_ progress: DownloadStats, stamp: UUID) {
        guard token == stamp, let current, let i = jobs.firstIndex(where: { $0.id == current }),
              progress.done >= stats.done, progress.network >= stats.network else { return }
        let now = Date()
        if progress.done != progress.total && now.timeIntervalSince(lastUpdate) < 0.22 { return }
        lastUpdate = now
        stats = progress
        speed = Double(progress.network) / max(0.25, now.timeIntervalSince(started))
        jobs[i].total = progress.total
        jobs[i].reused = progress.reused
        jobs[i].bytes = progress.estimate
        if jobs[i].isAlbum { jobs[i].completed = progress.done }
        let isTerminal = progress.done == progress.total
        if isTerminal || now.timeIntervalSince(lastLiveActivity) >= 2.0 {
            lastLiveActivity = now
            syncLiveActivity(active: jobs[i])
        }
    }

    private func save(_ job: DownloadJob, store: GalleryStore, api: GalleryAPI, stamp: UUID,
                      report: @escaping @Sendable (DownloadStats) -> Void) async throws {
        let path = DownloadJournal.file(api.session.scope, job.id.uuidString)
        let photos = try await Task.detached {
            try JSONDecoder().decode([RemotePhoto].self, from: Data(contentsOf: path))
        }.value
        guard photos.count == job.total, (0...photos.count).contains(job.completed) else { throw GalleryError.invalid }
        var progress = DownloadStats(total: photos.count, done: job.completed, known: job.bytes, measured: photos.count)
        progress.completedBytes = photos.prefix(job.completed).reduce(0) { $0 + $1.fileSize }
        report(progress)
        for photo in photos.dropFirst(job.completed) {
            try Task.checkCancellation()
            guard stamp == token, store.visibleScope == api.session.scope else { throw GalleryError.expired }
            do {
                let size = try await store.saveOriginal(photo, api: api) { [progress] received, _ in
                    var update = progress
                    update.current = received
                    update.network += received
                    report(update)
                } willCommit: {
                    try Task.checkCancellation()
                    guard self.token == stamp, let i = self.jobs.firstIndex(where: { $0.id == job.id }) else { throw CancellationError() }
                    self.jobs[i].committing = true
                    try self.persist()
                }
                guard token == stamp, let i = jobs.firstIndex(where: { $0.id == job.id }) else { throw CancellationError() }
                progress.done += 1
                progress.network += size
                progress.completedBytes += size
                progress.known += max(0, size - photo.fileSize)
                jobs[i].completed = progress.done
                jobs[i].committing = false
                try persist()
                report(progress)
            } catch {
                if token == stamp, let i = jobs.firstIndex(where: { $0.id == job.id }) { jobs[i].committing = false }
                throw error
            }
        }
    }
}

struct DownloadRow: View {
    let job: DownloadJob
    let center: DownloadCenter
    @State private var confirm = false
    @State private var confirmSystemSave = false
    private var running: Bool { job.phase == .running }
    private var fraction: Double {
        job.total > 0 ? min(1, Double(min(job.completed, job.total)) / Double(job.total)) : 0
    }
    private var phaseColor: Color {
        switch job.phase {
        case .running: .teal
        case .waiting: .secondary
        case .paused: .orange
        case .failed: .red
        case .finished: .green
        }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 8) {
                Label(job.offlinePhoto == nil ? job.title : "App 离线 · \(job.title)",
                      systemImage: job.isAlbum ? "rectangle.stack" : "photo.on.rectangle")
                    .font(.headline).lineLimit(1)
                Spacer(minLength: 4)
                Text(job.phase.rawValue)
                    .font(.caption2.weight(.semibold))
                    .padding(.horizontal, 7).padding(.vertical, 2)
                    .foregroundStyle(phaseColor)
                    .background(phaseColor.opacity(0.14), in: Capsule())
            }
            if job.total > 0 {
                ProgressView(value: Double(min(job.completed, job.total)), total: Double(job.total))
                    .tint(phaseColor)
            } else if running { ProgressView() }
            HStack {
                Text("\(job.completed)/\(job.total)" + (job.reused > 0 ? " · 复用 \(job.reused) 项" : ""))
                    .font(.subheadline.monospacedDigit())
                Spacer()
                if job.total > 0 {
                    Text(fraction, format: .percent.precision(.fractionLength(0)))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
            }
            if job.bytes > 0 {
                Text("预计占用约 \(formatByteSize(job.bytes))" + (job.isAlbum ? "，含复用的原件" : "，实况视频另计"))
            }
            if running && center.speed > 0 {
                let seconds = center.stats.remaining(at: center.speed)
                Text("\(formatByteSize(Int64(center.speed)))/秒" + (seconds.map { " · 约剩 \($0 / 60) 分 \($0 % 60) 秒" } ?? " · 正在核验"))
                    .monospacedDigit()
            }
            if let error = job.error { Text(error).foregroundStyle(.red) }
            HStack {
                if job.phase == .finished { Button("移除记录") { center.cancel(job.id) } }
                else if job.committing && running { Text("正在写入系统相册，请稍候") }
                else {
                    if !job.committing {
                        if job.needsConfirmation {
                            Button("确认存到系统相册") { confirmSystemSave = true }
                        } else if running || job.phase == .waiting {
                            Button("暂停") { center.set(job.id, phase: .paused) }
                        } else {
                            Button(job.phase == .failed ? "重试" : "继续") { center.set(job.id, phase: .waiting) }
                        }
                    }
                    Button("取消任务", role: .destructive) { confirm = true }
                }
            }.buttonStyle(.bordered)
        }.font(.footnote).padding(.vertical, 5)
            .alert("保存原件到系统相册？", isPresented: $confirmSystemSave) {
                Button("取消", role: .cancel) {}
                Button("保存") { center.set(job.id, phase: .waiting, confirmSystemSave: true) }
            } message: {
                Text("「\(job.title)」可能产生重复项目。退出账号不会清除系统相册中的原件。")
            }
            .confirmationDialog("取消尚未完成的下载？已存入系统相册的照片和原有离线相册会保留。", isPresented: $confirm, titleVisibility: .visible) {
                Button("取消任务", role: .destructive) { center.cancel(job.id) }
                Button("保留任务", role: .cancel) {}
            }
    }
}
