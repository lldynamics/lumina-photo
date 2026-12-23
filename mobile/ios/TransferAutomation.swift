import UIKit
import Photos
import Network
import NetworkExtension
import CoreLocation
import BackgroundTasks
import WidgetKit
import ActivityKit
import UserNotifications
import Combine
import CryptoKit

@MainActor
final class TransferAutomation: NSObject, ObservableObject, PHPhotoLibraryChangeObserver {
    static let shared = TransferAutomation()
    static let taskID = "com.lumina.photo.backup"
    let work = UploadModel()
    private static let settingsKey = TransferRules.settingsKey
    @Published var rules: TransferRules {
        didSet {
            if let data = try? JSONEncoder().encode(rules) { UserDefaults.standard.set(data, forKey: Self.settingsKey) }
            if oldValue.automatic != rules.automatic || oldValue.onlyCharging != rules.onlyCharging ||
                oldValue.night != rules.night || oldValue.suspended != rules.suspended {
                schedule()
            }
            if oldValue.automatic != rules.automatic || oldValue.suspended != rules.suspended {
                deferred?.cancel()
                retryAttempt = 0
                problem = nil
                interrupted = false
                if autoRunning { work.pause() }
            }
            if oldValue.automatic != rules.automatic || oldValue.suspended != rules.suspended ||
                oldValue.useMobile != rules.useMobile || oldValue.night != rules.night ||
                oldValue.onlyCharging != rules.onlyCharging || oldValue.ssid != rules.ssid ||
                oldValue.pauseOnLowPower != rules.pauseOnLowPower { conditionsChanged() }
        }
    }
    @Published var connection = "正在检测 Wi-Fi…"
    @Published private(set) var holdReason: String?
    @Published private(set) var problem: String?
    private var retryAttempt = 0
    private var nightTimer: Task<Void, Never>?

    var phase: BackupPhase {
        .resolve(paired: !CredentialStore.loadEndpoint().isEmpty, enabled: rules.automatic.enabled,
                 uploading: work.running && work.activeTask != nil && work.wifiAvailable,
                 checking: (work.running && work.activeTask == nil) || work.preparingQueue || (autoRunning && !work.running),
                 failed: problem != nil || work.restoreFailed || work.statusError != nil ||
                    !work.failures.isEmpty || !work.failedReceiptIDs.isEmpty,
                 paused: rules.automatic.enabled && rules.suspended == true,
                 waiting: holdReason != nil, pending: !work.queue.isEmpty,
                 total: work.results.count, verified: work.confirmedCount)
    }

    func setSuspended(_ paused: Bool) {
        rules.suspended = paused
        if paused { work.pause() }
        else { checkNow() }
    }

    func checkNow() {
        retryAttempt = 0
        problem = nil
        enqueueAutomatic(delay: 0)
    }

    // Only the first short retry may inherit an existing foreground grant.
    // Never renew a grant from the background or hold it across longer backoff.
    private var automaticActivity: ChunkUploadActivity?

    private func retryLater() {
        guard !Task.isCancelled, rules.suspended != true else { return }
        let delays = [15, 60, 300]
        guard retryAttempt < delays.count else {
            problem = "连接仍未恢复，请检查 NAS 后重试"
            return
        }
        let delay = delays[retryAttempt]
        retryAttempt += 1
        holdReason = "连接中断，\(delay) 秒后重试"
        let carry = retryAttempt == 1 ? automaticActivity : nil
        if carry != nil { automaticActivity = nil }
        enqueueAutomatic(delay: delay, carrying: carry)
    }

    @Published var diagnostics = ""
    @Published var pendingShares = [URL]()
    @Published var shareBusy = false { didSet { resumeWhenIdle() } }
    @Published var autoRunning = false { didSet { resumeWhenIdle() } }
    @Published var userPreparing = false { didSet { resumeWhenIdle() } }
    private var waitingForIdle = false

    private func resumeWhenIdle() {
        guard waitingForIdle, !autoRunning, !work.running, !work.preparingQueue, !work.preflighting,
              !userPreparing, !shareBusy else { return }
        waitingForIdle = false
        enqueueAutomatic(delay: 1)
    }
    private var policyTimer: Task<Void, Never>?
    private var latestRunStart: Date?
    func estimate() -> String? {
        guard work.running, work.activeTask != nil, let latestRunStart, work.progressDone >= 3,
              work.progressDone < work.progressTotal else { return nil }
        let seconds = Date().timeIntervalSince(latestRunStart) *
            Double(work.progressTotal - work.progressDone) / Double(work.progressDone)
        return seconds >= 60 ? "按已处理项估算，约剩余 " + String(Int(ceil(seconds / 60))) + " 分钟" : "按已处理项估算，约剩余 1 分钟内"
    }
    private let path = NWPathMonitor()
    private let location = CLLocationManager()
    private var subscription = Set<AnyCancellable>()
    private var deferred: Task<Void, Never>?
    private var observed = false
    private var lastActivity = Date.distantPast
    private var activityUpdate: Task<Void, Never>?
    private var lastWidget = Date.distantPast
    private var interrupted = false
    private var updating = false
    private var started = false
    private var lastHistoryID: String?

    private override init() {
        rules = UserDefaults.standard.data(forKey: Self.settingsKey)
            .flatMap { try? JSONDecoder().decode(TransferRules.self, from: $0) } ?? TransferRules()
        super.init()
    }

    func activate() {
        guard !started else { return }
        started = true
        BackgroundUploadRunner.shared.reconcile()
        Task.detached(priority: .utility) {
            let fm = FileManager.default
            let dirs = (try? fm.contentsOfDirectory(at: fm.temporaryDirectory, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
            for dir in dirs where dir.lastPathComponent.hasPrefix("lumina-stage-") {
                guard UUID(uuidString: String(dir.lastPathComponent.dropFirst("lumina-stage-".count))) != nil,
                      let info = try? dir.resourceValues(forKeys: [.contentModificationDateKey, .isDirectoryKey, .isSymbolicLinkKey]),
                      info.isDirectory == true, info.isSymbolicLink == false,
                      let modified = info.contentModificationDate, modified.timeIntervalSinceNow < -86400 else { continue }
                try? fm.removeItem(at: dir)
            }
        }
        if rules.automatic.enabled && rules.automatic.identity == nil { rules.automatic.identity = UUID().uuidString }
        UIDevice.current.isBatteryMonitoringEnabled = true
        path.pathUpdateHandler = { [weak self] _ in
            Task { @MainActor in self?.conditionsChanged() }
        }
        path.start(queue: DispatchQueue(label: "Lumina.network"))
        for event in [UIDevice.batteryStateDidChangeNotification, UIDevice.batteryLevelDidChangeNotification,
                      Notification.Name.NSProcessInfoPowerStateDidChange] {
            NotificationCenter.default.publisher(for: event).sink { [weak self] _ in
                Task { @MainActor in self?.conditionsChanged() }
            }.store(in: &subscription)
        }
        work.objectWillChange.sink { [weak self] _ in
            guard self?.waitingForIdle == true else { return }
            Task { @MainActor in self?.resumeWhenIdle() }
        }.store(in: &subscription)
        work.objectWillChange.merge(with: work.meter.speedSampled).sink { [weak self] _ in
            guard let self, Date().timeIntervalSince(self.lastActivity) > 3 else { return }
            self.lastActivity = Date()
            Task { @MainActor in self.publish() }
        }.store(in: &subscription)
        work.$running.dropFirst().sink { [weak self] running in
            Task { @MainActor in
                guard let self else { return }
                if running { self.latestRunStart = Date() }
                self.publish(force: true)
                guard !running, let run = self.work.history.first, run.id != self.lastHistoryID,
                      Date().timeIntervalSince(run.date) < 60 else { return }
                self.lastHistoryID = run.id
                if self.rules.notifications && (run.uploaded > 0 || run.failed > 0 || !run.completed) {
                    let msg = UNMutableNotificationContent()
                    msg.title = run.failed > 0 ? "上传有异常项" : run.completed ? "本次上传完成" : "本次上传已暂停"
                    msg.body = "新传 \(run.uploaded) 项，跳过 \(run.skipped) 项，失败 \(run.failed) 项。请在任务中查看入库和备份状态。"
                    try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: run.id, content: msg, trigger: nil))
                }
            }
        }.store(in: &subscription)
        schedule()
        foreground()
    }

    func foreground() {
        refreshShares()
        if !observed && [.authorized, .limited].contains(PHPhotoLibrary.authorizationStatus(for: .readWrite)) {
            observed = true
            PHPhotoLibrary.shared().register(self)
        }
        conditionsChanged()
    }

    nonisolated func photoLibraryDidChange(_ changeInstance: PHChange) {
        Task { @MainActor in self.enqueueAutomatic(delay: 8) }
    }

    func schedule() {
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.taskID)
        guard rules.automatic.enabled, rules.suspended != true else { return }
        let request = BGProcessingTaskRequest(identifier: Self.taskID)
        request.requiresNetworkConnectivity = true
        request.requiresExternalPower = rules.onlyCharging || rules.night == true
        request.earliestBeginDate = Date(timeIntervalSinceNow: 1800)
        do { try BGTaskScheduler.shared.submit(request) }
        catch { connection = "系统暂未安排后台任务，打开应用时会继续检查" }
    }

    func requestSSIDAccess() { location.requestWhenInUseAuthorization() }

    func enableNotifications() async {
        rules.notifications = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])) == true
        if !rules.notifications { diagnostics = "未开启通知，可在系统设置中调整。" }
    }

    var networkPermissionHint: String? {
        let current = path.currentPath
        return TransferRules.permissionHint(status: current.status, reason: current.unsatisfiedReason)
    }

    func checkNetwork(automatic: Bool) async -> String? {
        let current = path.currentPath
        var policy = rules
        if !automatic {
            policy.suspended = false
            policy.night = false
            if !policy.ssid.isEmpty { policy.useMobile = false }
            policy.ssid = ""
            policy.onlyCharging = false
            policy.pauseOnLowPower = false
        }
        if policy.suspended != true,
           let hint = TransferRules.permissionHint(status: current.status, reason: current.unsatisfiedReason) {
            return hint
        }
        let ssid = policy.ssid.isEmpty ? nil : await NEHotspotNetwork.fetchCurrent()?.ssid
        let battery = UIDevice.current.batteryLevel
        let charging = [.full, .charging].contains(UIDevice.current.batteryState)
        return policy.blocked(wifi: current.status == .satisfied && current.usesInterfaceType(.wifi),
                              connectedSSID: ssid, charging: charging,
                              lowPower: ProcessInfo.processInfo.isLowPowerModeEnabled || (!charging && battery >= 0 && battery < 0.2),
                              cellular: current.status == .satisfied && current.usesInterfaceType(.cellular))
    }

    private var conditionRevision = 0

    private func conditionsChanged() {
        conditionRevision &+= 1
        let revision = conditionRevision
        let current = path.currentPath
        work.isOnWiFi = current.status == .satisfied && current.usesInterfaceType(.wifi)
        let cellular = current.status == .satisfied && current.usesInterfaceType(.cellular)
        work.updateWiFi(work.isOnWiFi || (cellular && rules.useMobile == true && rules.ssid.isEmpty))
        nightTimer?.cancel()
        if rules.automatic.enabled && rules.night == true && rules.suspended != true {
            nightTimer = Task {
                let now = Date()
                let hour = Calendar.current.component(.hour, from: now)
                let next = Calendar.current.nextDate(after: now, matching: DateComponents(hour: (7..<22).contains(hour) ? 22 : 7), matchingPolicy: .nextTime)
                guard let next else { return }
                do { try await Task.sleep(for: .seconds(next.timeIntervalSince(now) + 1)) } catch { return }
                conditionsChanged()
            }
        }
        Task {
            let snapshot = rules
            let reason = await checkNetwork(automatic: rules.automatic.enabled)
            // An SSID lookup can return after a more recent Wi-Fi permission change.
            guard revision == conditionRevision, snapshot == rules else { return }
            holdReason = reason
            connection = reason ?? (work.isOnWiFi ? "Wi-Fi 已连接" : "蜂窝网络已连接")
            if autoRunning, reason != nil {
                interrupted = true
                work.pause()
            }
            if reason == nil && !autoRunning && (problem == nil || work.queue.isEmpty) { enqueueAutomatic(delay: 3) }
        }
    }

    func enqueueAutomatic(delay: Int, carrying activity: ChunkUploadActivity? = nil) {
        guard rules.automatic.enabled, rules.suspended != true else { activity?.end(); return }
        deferred?.cancel()
        deferred = Task {
            var pending = activity
            defer { pending?.end() }
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            guard !Task.isCancelled else { return }
            deferred = nil
            waitingForIdle = autoRunning || work.running || work.preparingQueue || work.preflighting || userPreparing || shareBusy
            if waitingForIdle { return }
            automaticActivity = pending ?? ChunkUploadActivity(name: "自动备份")
            pending = nil
            defer {
                automaticActivity?.end()
                automaticActivity = nil
            }
            _ = await runAutomatic()
        }
    }

    func runAutomatic() async -> Bool {
        let plan = rules.automatic
        guard !userPreparing, plan.enabled, rules.suspended != true, plan.identity != nil, plan.endpoint == CredentialStore.loadEndpoint(), !work.running, !work.preflighting,
              !autoRunning, !shareBusy, !work.preparingQueue, !Task.isCancelled else { return false }
        guard [.authorized, .limited].contains(PHPhotoLibrary.authorizationStatus(for: .readWrite)) else {
            problem = "自动备份需要照片访问权限"
            return false
        }
        autoRunning = true
        defer {
            policyTimer?.cancel()
            policyTimer = nil
            autoRunning = false
            if interrupted { interrupted = false; conditionsChanged() }
        }
        if let reason = await checkNetwork(automatic: true) { holdReason = reason; return false }
        problem = nil
        holdReason = nil
        do {
            let client = try NASClient(endpoint: plan.endpoint, token: CredentialStore.loadToken())
            let status = try await client.fetchStatus()
            let scope = TransferScope(endpoint: client.base.absoluteString, serverId: status.serverId, targetId: status.targetId)
            guard scope.stable && scope.key == plan.scope else {
                problem = "NAS 或目标已变化，请重新设置自动备份"
                return false
            }
            guard !work.running, !work.preflighting, !Task.isCancelled, rules.automatic == plan else { return false }
            work.serverStatus = status
            work.statusError = nil
            guard !work.restoreFailed, work.queue.allSatisfy({
                $0.belongsToAutomaticPlan(plan.identity, scope: plan.scope) && $0.state != .active
            }) else {
                problem = "尚未检查新增照片，请先处理手动任务或其他计划的队列"
                return false
            }
            let kind = MediaKindFilter(rawValue: plan.kind) ?? .all
            let range = DateRangeFilter(rawValue: plan.range) ?? .all
            let generation = work.libraryGeneration
            let previous = work.queue
            let resuming = previous.contains { $0.state == .waiting }
            let targets = await Task.detached(priority: .utility) {
                let existing = Set(previous.map(\.id))
                let assets = plan.allLibrary
                    ? UploadModel.fetchAllLibraryAssetIDs(kind: kind, dateRange: range, includeHidden: !plan.omitHidden).map { AssetUploadTarget(id: $0, albumName: nil) }
                    : UploadModel.fetchAssetTargets(forAlbumIDs: plan.albumIDs, kind: kind, dateRange: range, includeHidden: !plan.omitHidden)
                return Self.filtered(assets.filter { !existing.contains($0.id) }, plan: plan)
            }.value
            guard !Task.isCancelled, !work.running, !work.preflighting,
                  plan == rules.automatic, plan.endpoint == CredentialStore.loadEndpoint(),
                  await checkNetwork(automatic: true) == nil, rules.automatic == plan,
                  rules.suspended != true, !work.running, !work.preparingQueue, !userPreparing,
                  !work.preflighting, !shareBusy, generation == work.libraryGeneration,
                  !Task.isCancelled else { return false }
            guard [.authorized, .limited].contains(PHPhotoLibrary.authorizationStatus(for: .readWrite)) else {
                problem = "照片权限已变化，未能完成新增检查。"
                return false
            }
            if !resuming && targets.isEmpty {
                if !work.queue.isEmpty { problem = "已检查新增照片，另有 \(work.queue.count) 项失败或暂停，请单独处理。" }
                return work.queue.isEmpty
            }
            let prior = (work.incrementalOnly, work.allowICloudDownload, work.keepScreenAwake)
            defer { (work.incrementalOnly, work.allowICloudDownload, work.keepScreenAwake) = prior }
            work.incrementalOnly = true
            work.allowICloudDownload = plan.iCloud
            work.keepScreenAwake = rules.night == true
            work.transferConcurrency = rules.maxParallel
            interrupted = false
            connection = "正在自动备份"
            policyTimer = Task { [weak self] in
                while !Task.isCancelled {
                    do { try await Task.sleep(for: .seconds(10)) } catch { return }
                    guard let self, autoRunning else { return }
                    if let reason = await checkNetwork(automatic: true), !Task.isCancelled {
                        holdReason = reason
                        interrupted = true
                        work.pause()
                        return
                    }
                }
            }
            await work.run(targets: targets, client: client, plan: plan, resume: resuming)
            guard plan == rules.automatic, rules.suspended != true, !Task.isCancelled else { return false }
            if interrupted { return false }
            if work.transientFailure { retryLater(); return false }
            retryAttempt = 0
            guard !work.restoreFailed, work.queue.allSatisfy({ $0.state == .paused || $0.state == .failed }) else {
                problem = work.message
                return false
            }
            // Bound background work. Oldest checks first so large libraries rotate across passes.
            let snapshot = work.results
            let candidates = await Task.detached(priority: .utility) {
                snapshot.filter { !$0.independentlyBacked && !$0.syntheticOnly }
                    .sorted { ($0.lastVerified ?? .distantPast) < ($1.lastVerified ?? .distantPast) }
                    .prefix(64).map(\.id)
            }.value
            guard plan == rules.automatic, rules.suspended != true, !Task.isCancelled,
                  await checkNetwork(automatic: true) == nil else { return false }
            if !candidates.isEmpty {
                await work.refreshReceipts(client: client, limitedTo: Set(candidates))
            }
            if !work.queue.isEmpty {
                problem = "已检查新增照片，另有 \(work.queue.count) 项失败或暂停，请单独处理。"
            }
            return work.queue.isEmpty && work.statusError == nil && !Task.isCancelled
        } catch {
            guard plan == rules.automatic, !Task.isCancelled else { return false }
            if UploadModel.isTemporary(error) { retryLater() }
            else { problem = error.localizedDescription }
            return false
        }
    }

    nonisolated static func filtered(_ targets: [AssetUploadTarget], plan: BackupPlanSettings) -> [AssetUploadTarget] {
        review(targets, plan: plan, manual: false).targets
    }

    nonisolated static func review(_ targets: [AssetUploadTarget], plan: BackupPlanSettings,
                                   manual: Bool, missingIdentifiers: Int = 0) -> SelectionReview {
        var result = SelectionReview(unreadable: missingIdentifiers)
        var seen = Set<String>()
        for start in stride(from: 0, to: targets.count, by: 500) {
            let batch = targets[start..<min(start + 500, targets.count)]
            let options = PHFetchOptions()
            // For explicit picker IDs only, distinguish readable but deliberately
            // excluded photos from IDs outside the current authorization.
            options.includeHiddenAssets = manual || !plan.omitHidden
            options.includeAllBurstAssets = true
            let assets = PHAsset.fetchAssets(withLocalIdentifiers: batch.map(\.id), options: options)
            var readable = Set<String>()
            var excluded = Set<String>()
            assets.enumerateObjects { asset, _, _ in
                readable.insert(asset.localIdentifier)
                if (plan.omitLive == true && asset.mediaSubtypes.contains(.photoLive)) ||
                    (plan.omitScreenshots && asset.mediaSubtypes.contains(.photoScreenshot)) ||
                    (plan.omitRecordings && asset.mediaSubtypes.contains(.videoScreenRecording)) ||
                    (plan.omitHidden && asset.isHidden) {
                    excluded.insert(asset.localIdentifier)
                }
            }
            for var target in batch {
                guard readable.contains(target.id) else { result.unreadable += 1; continue }
                if excluded.contains(target.id) || (manual && !seen.insert(target.id).inserted) {
                    result.excluded += 1
                    continue
                }
                target.omitHidden = plan.omitHidden
                result.targets.append(target)
            }
        }
        return result
    }

    enum SingleBackupIssue: LocalizedError {
        case busy, queued, excluded
        var errorDescription: String? {
            switch self {
            case .busy: "有任务正在处理，请稍后再试。"
            case .queued: "已有未完成的备份任务，请先到任务页处理。"
            case .excluded: "此项目已被备份条件排除。可在上传页检查排除条件。"
            }
        }
    }

    // Share the picker’s visibility checks and the normal manual queue, without
    // changing the picker, album selection or the user's scheduled backup plan.
    func startSingleBackup(id: String, modified: TimeInterval?, endpoint: String) async throws {
        func checkQueue() throws {
            try Task.checkCancellation()
            guard !autoRunning, !shareBusy, !work.running, !work.preparingQueue,
                  !work.checkingStatus, !work.preflighting else { throw SingleBackupIssue.busy }
            guard !work.restoreFailed else { throw QueueStorageError.unavailable }
            guard work.queue.isEmpty else { throw SingleBackupIssue.queued }
            guard !endpoint.isEmpty, endpoint == work.queueEndpoint, endpoint == CredentialStore.loadEndpoint() else {
                throw TransferError.changedTarget
            }
        }
        try checkQueue()
        guard !userPreparing else { throw SingleBackupIssue.busy }
        guard !id.isEmpty else { throw TransferError.inaccessibleAsset }
        let token = try CredentialStore.readToken()
        let client = try NASClient(endpoint: endpoint, token: token)
        let generation = work.queueGeneration
        let changes = work.libraryGeneration
        let plan = rules.automatic
        guard !plan.enabled || plan.endpoint == endpoint else { throw TransferError.changedTarget }
        let destination = work.serverStatus.map { client.scope(for: $0) }
        let knownScope = destination?.stable == true ? destination?.key : nil
        if plan.enabled, let knownScope, knownScope != plan.scope { throw TransferError.changedTarget }

        userPreparing = true
        defer { userPreparing = false }
        let target = try await Task.detached(priority: .userInitiated) {
            var filters = plan.enabled ? plan : BackupPlanSettings()
            filters.omitHidden = true
            let review = Self.review([AssetUploadTarget(id: id, albumName: nil)], plan: filters, manual: true)
            guard review.unreadable == 0 else { throw TransferError.inaccessibleAsset }
            guard var target = review.targets.first else { throw SingleBackupIssue.excluded }
            target.selection = .init(modified: modified, scope: plan.enabled ? plan.scope : knownScope)
            _ = try UploadModel.asset(id, selection: target.selection)
            return target
        }.value
        try checkQueue()
        guard generation == work.queueGeneration, changes == work.libraryGeneration,
              plan == rules.automatic, try CredentialStore.readToken() == token else {
            throw TransferError.changedTarget
        }
        work.transferConcurrency = rules.maxParallel
        work.start(targets: [target], client: client)
    }

    func publish(force: Bool = false) {
        let state = TransferSnapshot(done: work.progressDone, total: work.progressTotal, errors: work.failures.count,
                                     pending: work.queue.count + pendingShares.count,
                                     speed: work.bytesPerSecond > 0 ? "\(formatByteSize(Int64(work.bytesPerSecond)))/s" : "",
                                     running: work.running && !work.queue.isEmpty, lastSuccess: work.lastSuccess)
        TransferSnapshot.defaults?.set(try? JSONEncoder().encode(state), forKey: TransferSnapshot.key)
        if force || Date().timeIntervalSince(lastWidget) > 300 {
            lastWidget = Date()
            WidgetCenter.shared.reloadTimelines(ofKind: "LuminaProgress")
        }
        let show = rules.live && state.running
        let foreground = UIApplication.shared.applicationState == .active
        let previous = activityUpdate
        previous?.cancel()
        activityUpdate = Task {
            await previous?.value
            guard !Task.isCancelled else { return }
            let content = ActivityContent(state: state, staleDate: Date(timeIntervalSinceNow: 300))
            if !show {
                for activity in Activity<UploadActivity>.activities {
                    await activity.end(content, dismissalPolicy: .immediate)
                }
            } else if let activity = Activity<UploadActivity>.activities.first {
                await activity.update(content)
            } else if foreground && ActivityAuthorizationInfo().areActivitiesEnabled {
                _ = try? Activity<UploadActivity>.request(attributes: UploadActivity(), content: content, pushType: nil)
            }
        }
    }

    func speedTest(client: NASClient) async {
        guard !updating else { return }
        updating = true
        defer { updating = false }
        diagnostics = "正在测试 1 MiB 上传…"
        do {
            var request = URLRequest(url: client.base.appending(path: "v1/diagnostics/speed"), timeoutInterval: 30)
            request.allowsCellularAccess = false
            request.httpMethod = "POST"
            request.setValue("Bearer " + client.token, forHTTPHeaderField: "Authorization")
            request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
            let sample = Data(repeating: 1, count: 1_048_576)
            let start = Date()
            let (data, response) = try await GalleryTransport.shared.upload(for: request, from: sample)
            struct Report: Decodable { var bytes: Int }
            guard (response as? HTTPURLResponse)?.statusCode == 200,
                  try JSONDecoder().decode(Report.self, from: data).bytes == sample.count else { throw TransferError.wrongReceipt }
            diagnostics = String(format: "上传样本 %.2f MiB/s（含请求耗时）", 1 / max(0.001, Date().timeIntervalSince(start)))
        } catch { diagnostics = "测速失败 · \(error.localizedDescription)" }
    }
}

final class TransferAppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: TransferAutomation.taskID, using: .main) { task in
            MainActor.assumeIsolated {
                let manager = TransferAutomation.shared
                manager.schedule()
                let job = Task { @MainActor in
                    let ok = await manager.runAutomatic()
                    task.setTaskCompleted(success: ok)
                }
                task.expirationHandler = {
                    job.cancel()
                    Task { @MainActor in if manager.autoRunning { manager.work.pause() } }
                }
            }
        }
        BGTaskScheduler.shared.register(forTaskWithIdentifier: DownloadCenter.identifier, using: .main) { task in
            MainActor.assumeIsolated {
                let store = GalleryStore.shared
                let job = Task { @MainActor in
                    let ok = await store.downloads.runScheduled(store: store)
                    task.setTaskCompleted(success: ok)
                }
                task.expirationHandler = {
                    job.cancel()
                    Task { @MainActor in store.downloads.suspend() }
                }
            }
        }
        TransferAutomation.shared.activate()
        return true
    }

    func application(_ application: UIApplication, handleEventsForBackgroundURLSession identifier: String,
                     completionHandler: @escaping () -> Void) {
        guard identifier == BackgroundUploadRunner.identifier else { completionHandler(); return }
        let callback: @MainActor @Sendable () -> Void = { completionHandler() }
        BackgroundUploadRunner.shared.reconnect { Task { @MainActor in callback() } }
    }
}
