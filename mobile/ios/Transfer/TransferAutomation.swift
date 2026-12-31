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
final class TransferAutomation: NSObject, ObservableObject, PHPhotoLibraryChangeObserver, CLLocationManagerDelegate {
    static let shared = TransferAutomation()
    static let taskID = "com.lumina.photo.backup"
    let work = UploadModel()
    private static let settingsKey = TransferRules.settingsKey
    private static let allowCellularKey = "lumina.backup.allowCellular.v1"
    private func syncCellularCache() {
        let allowed = rules.useMobile == true && rules.ssid.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        UserDefaults.standard.set(allowed, forKey: Self.allowCellularKey)
    }
    @Published var rules: TransferRules {
        didSet {
            if let data = try? JSONEncoder().encode(rules) { UserDefaults.standard.set(data, forKey: Self.settingsKey) }
            syncCellularCache()
            if oldValue.automatic != rules.automatic || oldValue.onlyCharging != rules.onlyCharging ||
                oldValue.night != rules.night || oldValue.suspended != rules.suspended || oldValue.ssid != rules.ssid {
                schedule()
            }
            if oldValue.automatic != rules.automatic || oldValue.suspended != rules.suspended {
                deferred?.cancel()
                retryAttempt = 0
                problem = nil
                interrupted = false
                if autoRunning {
                    automaticJob?.cancel()
                    work.pause()
                }
            }
            if oldValue.automatic != rules.automatic || oldValue.suspended != rules.suspended ||
                oldValue.useMobile != rules.useMobile || oldValue.night != rules.night ||
                oldValue.onlyCharging != rules.onlyCharging || oldValue.ssid != rules.ssid ||
                oldValue.pauseOnLowPower != rules.pauseOnLowPower { conditionsChanged() }
        }
    }
    @Published var connection = "正在检测 Wi-Fi…"
    @Published var holdReason: String?
    @Published var problem: String?
    var retryAttempt = 0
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
    var automaticActivity: ChunkUploadActivity?
    var automaticJob: Task<Bool, Never>?

    @Published var diagnostics = ""
    @Published var pendingShares = [URL]()
    @Published var shareBusy = false { didSet { resumeWhenIdle() } }
    @Published var autoRunning = false { didSet { resumeWhenIdle() } }
    @Published var userPreparing = false { didSet { resumeWhenIdle() } }
    var waitingForIdle = false

    private func resumeWhenIdle() {
        guard waitingForIdle, !autoRunning, !work.running, !work.preparingQueue, !work.preflighting,
              !userPreparing, !shareBusy else { return }
        waitingForIdle = false
        enqueueAutomatic(delay: 1)
    }
    var policyTimer: Task<Void, Never>?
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
    var deferred: Task<Void, Never>?
    private var observed = false
    private var lastActivity = Date.distantPast
    private var activityUpdate: Task<Void, Never>?
    private var lastWidget = Date.distantPast
    var interrupted = false
    private var updating = false
    private var started = false
    private var lastHistoryID: String?
    private var manualActivity: ChunkUploadActivity?

    private override init() {
        var saved = UserDefaults.standard.data(forKey: Self.settingsKey)
            .flatMap { try? JSONDecoder().decode(TransferRules.self, from: $0) } ?? TransferRules()
        // An active URL may predate multi-receiver settings. Treat it as a
        // saved pairing, never as a fresh address eligible for first contact.
        let current = CredentialStore.loadEndpoint()
        if !current.isEmpty, !saved.endpoints.contains(current) { saved.endpoints.append(current) }
        rules = saved
        super.init()
        syncCellularCache()
    }

    func enterBackground() {
        if work.running && !autoRunning && manualActivity == nil {
            manualActivity = ChunkUploadActivity(name: "手动照片上传", allowBackground: true) { [weak self] in
                self?.work.pause()
                self?.manualActivity = nil
            }
        }
        schedule()
    }

    func leaveBackground() {
        manualActivity?.end()
        manualActivity = nil
    }

    func activate() {
        guard !started else { return }
        started = true
        BackupSample.prepareForUse()
        location.delegate = self
        BackgroundUploadRunner.shared.reconcile()
        if !work.running {
            Task {
                for existing in Activity<UploadActivity>.activities {
                    await existing.end(nil, dismissalPolicy: .immediate)
                }
            }
            Task.detached(priority: .utility) {
                let fm = FileManager.default
                let dirs = (try? fm.contentsOfDirectory(at: fm.temporaryDirectory, includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey])) ?? []
                for dir in dirs where dir.lastPathComponent.hasPrefix("lumina-stage-") {
                    guard UUID(uuidString: String(dir.lastPathComponent.dropFirst("lumina-stage-".count))) != nil,
                          let info = try? dir.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
                          info.isDirectory == true, info.isSymbolicLink == false else { continue }
                    try? fm.removeItem(at: dir)
                }
            }
        }
        if rules.automatic.enabled && rules.automatic.identity == nil { rules.automatic.identity = UUID().uuidString }
        UIDevice.current.isBatteryMonitoringEnabled = true
        path.pathUpdateHandler = { [weak self] _ in
            Task { @MainActor in self?.conditionsChanged() }
        }
        path.start(queue: DispatchQueue(label: "Lumina.network"))
        for event in [UIDevice.batteryStateDidChangeNotification, UIDevice.batteryLevelDidChangeNotification,
                      Notification.Name.NSProcessInfoPowerStateDidChange,
                      ProcessInfo.thermalStateDidChangeNotification] {
            NotificationCenter.default.powerChanges(for: event).sink { [weak self] _ in
                self?.conditionsChanged()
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
        // With WhenInUse location permission, NEHotspotNetwork.fetchCurrent() always returns nil in background.
        // Avoid scheduling futile 30-minute background wakes that always fail checkNetwork.
        let wantedSSID = rules.ssid.trimmingCharacters(in: .whitespacesAndNewlines)
        if !wantedSSID.isEmpty && location.authorizationStatus != .authorizedAlways { return }
        let request = BGProcessingTaskRequest(identifier: Self.taskID)
        request.requiresNetworkConnectivity = true
        request.requiresExternalPower = rules.onlyCharging || rules.night == true
        request.earliestBeginDate = Date(timeIntervalSinceNow: 1800)
        do { try BGTaskScheduler.shared.submit(request) }
        catch { connection = "系统暂未安排后台任务，打开应用时会继续检查" }
    }

    var ssidLocationHint: String? {
        guard !rules.ssid.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        switch location.authorizationStatus {
        case .denied, .restricted:
            return "定位权限已关闭，无法读取当前 Wi-Fi 名称。请在系统设置中允许定位并开启精确位置。"
        case .authorizedWhenInUse, .authorizedAlways:
            if location.accuracyAuthorization != .fullAccuracy {
                return "当前为大致位置，iOS 不会返回 Wi-Fi 名称。请在系统设置中开启「精确位置」。"
            }
            return nil
        default:
            return nil
        }
    }

    func requestSSIDAccess() {
        location.requestWhenInUseAuthorization()
    }

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Task { @MainActor in
            self.schedule()
            self.conditionsChanged()
        }
    }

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
        if ProcessInfo.processInfo.thermalState == .critical {
            return "设备温度过高，已暂停自动备份"
        }
        let wantedSSID = policy.ssid.trimmingCharacters(in: .whitespacesAndNewlines)
        let ssid = wantedSSID.isEmpty ? nil : await NEHotspotNetwork.fetchCurrent()?.ssid
        let battery = UIDevice.current.batteryLevel
        let charging = [.full, .charging].contains(UIDevice.current.batteryState)
        let localNetwork = current.status == .satisfied &&
            (current.usesInterfaceType(.wifi) || current.usesInterfaceType(.wiredEthernet))
        return policy.blocked(wifi: localNetwork,
                              connectedSSID: ssid, charging: charging,
                              lowPower: ProcessInfo.processInfo.isLowPowerModeEnabled || (!charging && battery >= 0 && battery < 0.2),
                              cellular: current.status == .satisfied && current.usesInterfaceType(.cellular))
    }

    private var conditionRevision = 0

    func conditionsChanged() {
        conditionRevision &+= 1
        let revision = conditionRevision
        let current = path.currentPath
        let ethernet = current.status == .satisfied && current.usesInterfaceType(.wiredEthernet)
        work.isOnWiFi = current.status == .satisfied && (current.usesInterfaceType(.wifi) || ethernet)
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
            connection = reason ?? (ethernet ? "以太网已连接" : work.isOnWiFi ? "Wi-Fi 已连接" : "蜂窝网络已连接")
            if autoRunning, reason != nil {
                interrupted = true
                automaticJob?.cancel()
                work.pause()
            }
            if reason == nil && !autoRunning && (problem == nil || work.queue.isEmpty) { enqueueAutomatic(delay: 3) }
        }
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

    // On a cold background launch, UploadModel.init() restores the SQLite queue
    // asynchronously and NWPathMonitor has not yet delivered its first path.
    func prepareForBackgroundTask() async {
        for _ in 0..<200 where work.preparingQueue && !Task.isCancelled {
            try? await Task.sleep(for: .milliseconds(50))
        }
        for _ in 0..<10 where path.currentPath.status != .satisfied && !Task.isCancelled {
            try? await Task.sleep(for: .milliseconds(250))
        }
        guard !Task.isCancelled else { return }
        conditionsChanged()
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
        } catch { diagnostics = String(localized: "测速失败 · \(TransferRules.connectionError(error))") }
    }
}

final class TransferAppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: TransferAutomation.taskID, using: .main) { task in
            MainActor.assumeIsolated {
                let manager = TransferAutomation.shared
                manager.schedule()
                let job = Task { @MainActor in
                    await manager.prepareForBackgroundTask()
                    // Tasks created on a background URLSession while in the background are forced
                    // discretionary by nsurlsessiond; use the ephemeral session inside BGProcessingTask.
                    let ok = await manager.runAutomatic(useBackgroundSession: false)
                    task.setTaskCompleted(success: ok)
                }
                task.expirationHandler = {
                    job.cancel()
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
        guard BackgroundUploadRunner.identifiers.contains(identifier) else { completionHandler(); return }
        let callback: @MainActor @Sendable () -> Void = { completionHandler() }
        BackgroundUploadRunner.shared.reconnect(identifier: identifier) { Task { @MainActor in callback() } }
    }
}
