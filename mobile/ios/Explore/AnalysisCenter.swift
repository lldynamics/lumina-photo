import Photos
import SwiftUI

struct IndexTotals: Sendable {
    var quality = 0
    var face = 0
    var digest = 0
    var bytes: Int64 = 0
    var issues = [String: Set<String>]()
    init(records: [String: PhotoInsight] = [:], photos: [LocalPhoto] = []) {
        for photo in photos {
            guard let record = records[photo.id], record.modified == photo.modified else { continue }
            bytes += record.bytes
            if record.digest != nil { digest += 1 }
            if photo.video { continue }
            if record.faceReady { face += 1 }
            quality += 1
            for name in record.problems { issues[name, default: []].insert("p:" + photo.id) }
        }
    }
}

@MainActor @Observable final class AnalysisController {
    enum Request: String { case idle, local, combined, match }
    var request = Request.idle
    var ready = -1
    var paused = false
    var generation = 0
    var fresh = false
    var scenesRequested = false
    // Multiple restored iPad windows share a single analysis pipeline.
    private var foregroundWindows = [UUID]()
    var active: Bool { !foregroundWindows.isEmpty }
    func ownsAnalysis(_ window: UUID) -> Bool { foregroundWindows.first == window }
    func updateWindow(_ window: UUID, active: Bool) {
        if active {
            if !foregroundWindows.contains(window) { foregroundWindows.append(window) }
        } else {
            foregroundWindows.removeAll { $0 == window }
        }
    }
    var charging = false
    var lowPower = false
    var onlyCharging = UserDefaults.standard.bool(forKey: "analysis.charging") {
        didSet { UserDefaults.standard.set(onlyCharging, forKey: "analysis.charging") }
    }
    var pauseOnLowPower = UserDefaults.standard.object(forKey: "analysis.power") as? Bool ?? true {
        didSet { UserDefaults.standard.set(pauseOnLowPower, forKey: "analysis.power") }
    }
    var blocked: String? {
        if !active { return "回到前台后继续" }
        if paused { return "已暂停" }
        if pauseOnLowPower && lowPower { return "低电量模式，已暂停" }
        if onlyCharging && !charging { return "等待连接电源" }
        return nil
    }

    func updatePower() {
        charging = [.charging, .full].contains(UIDevice.current.batteryState)
        lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
    }
    func start(_ mode: Request, again: Bool = false) {
        paused = false
        fresh = again
        generation += 1
        request = mode
        if mode != .match { scenesRequested = true }
        updatePower()
    }
    func stop(pause: Bool = true) {
        if pause { paused = true }
        fresh = false
        generation += 1
        request = .idle
    }
    func perform(_ store: GalleryStore, sceneLabels: Bool) async {
        guard request != .idle, blocked == nil, ready == store.localGeneration,
              store.canRead, !store.loadingLocal else { return }
        let token = generation
        if request == .local || request == .combined {
            while store.insights.running {
                do { try await Task.sleep(for: .milliseconds(120)) } catch { return }
            }
            guard !Task.isCancelled, generation == token else { return }
            let completed = await store.insights.run(store.local, again: fresh, sceneLabels: sceneLabels)
            guard !Task.isCancelled, generation == token, blocked == nil else { return }
            guard completed else {
                if store.insights.problem != nil { paused = true }
                return
            }
            fresh = false
        }
        guard !Task.isCancelled, token == generation, blocked == nil else { return }
        if request == .combined || request == .match {
            await store.matchForAnalysis()
        }
        if token == generation && !Task.isCancelled { request = .idle }
    }
}

struct AnalysisLifecycle: ViewModifier {
    @Environment(\.scenePhase) private var scene
    let store: GalleryStore
    @State private var window = UUID()
    @AppStorage("gallery.topicScan") private var topicScan = true
    private var model: AnalysisController { store.analysis }
    private var sceneKey: String {
        let index = store.intelligence
        let generation = index.includeNAS ? store.revision : store.localGeneration
        return "\(model.ownsAnalysis(window))-\(generation)-\(index.retry)-\(topicScan)-\(index.includeNAS)-\(model.scenesRequested)-\(model.blocked ?? "")-\(store.loadingLocal)-\(store.visibleScope?.uuidString ?? "")"
    }
    private var localKey: String {
        "\(model.ownsAnalysis(window))-\(model.generation)-\(model.ready)-\(model.request.rawValue)-\(model.blocked ?? "")-\(store.loadingLocal)-\(topicScan)"
    }
    func body(content: Content) -> some View {
        content
            .onChange(of: scene, initial: true) { _, phase in
                model.updateWindow(window, active: phase == .active)
                model.updatePower()
            }
            .onDisappear { model.updateWindow(window, active: false) }
            .onChange(of: store.tab, initial: true) { _, tab in
                if tab == .discover { model.scenesRequested = true }
            }
            .onReceive(NotificationCenter.default.powerChanges(for: UIDevice.batteryStateDidChangeNotification)) { _ in model.updatePower() }
            .onReceive(NotificationCenter.default.powerChanges(for: .NSProcessInfoPowerStateDidChange)) { _ in model.updatePower() }
            .task(id: sceneKey) {
                guard model.ownsAnalysis(window), store.localReady, !store.loadingLocal else { return }
                let enabled = topicScan && model.scenesRequested && model.blocked == nil
                await store.intelligence.rebuild(store: store, enabled: enabled)
            }
            .task(id: localKey) {
                guard model.ownsAnalysis(window) else { return }
                await model.perform(store, sceneLabels: topicScan)
            }
    }
}

struct AnalysisPanel: View {
    @Environment(GalleryStore.self) private var store
    @AppStorage("gallery.topicScan") private var scenes = true
    @State private var confirm = false
    @State private var match = false
    @State private var confirmMatching = false
    @EnvironmentObject private var work: UploadModel
    var body: some View {
        @Bindable var model = store.analysis
        @Bindable var vision = store.intelligence
        let index = store.insights
        Section("图库分析") {
            meter("画面与场景", "sparkles", max(0, vision.completed - vision.skipped), vision.total,
                  scenes ? (vision.running ? "识别中" : nil) : "已关闭")
            meter("文字识别", "text.viewfinder", index.ocrCount, index.eligibleCount)
            meter("画质检查", "viewfinder", index.totals.quality, index.eligibleCount)
            meter("重复原件指纹", "square.on.square", index.totals.digest, store.local.count)
            meter("本机与 NAS 匹配", "externaldrive", store.matchProgress, store.matchTotal,
                  store.matching ?? (store.matchResult == nil ? "按需运行" : nil))
            if let result = store.matchResult { Text(result).font(.footnote).foregroundStyle(.secondary) }
            if index.running {
                ProgressView("本轮已处理 \(index.progress)/\(store.local.count)", value: Double(index.progress),
                             total: Double(max(1, store.local.count)))
            }
            if let reason = model.blocked { Label(reason, systemImage: "pause.circle").foregroundStyle(.secondary) }
            let skipped = max(0, vision.skipped - vision.failed) + index.skipped + store.matchSkipped
            let failed = vision.failed + index.failed + store.matchFailed
            Text("跳过 \(skipped) 项 · 失败 \(failed) 项").font(.footnote).foregroundStyle(.secondary)
            if let problem = store.fingerprintIssue ?? index.problem ?? vision.issue { Text(problem).font(.footnote) }
            if model.request != .idle || vision.running || model.paused {
                Button(model.paused ? "继续分析" : "暂停分析") { model.paused.toggle() }
                if model.request != .idle { Button("停止本轮") { model.stop() } }
            }
            if model.request == .idle {
                Button(index.records.isEmpty ? "开始本机分析" : "继续增量分析并重试未完成项") {
                    if match { confirmMatching = true }
                    else { model.start(.local); vision.retry += 1 }
                }.disabled(!store.canRead || store.local.isEmpty || !index.restored || work.running)
                if scenes && (vision.skipped > 0 || vision.completed < vision.total) {
                    Button("继续场景识别") {
                        model.paused = false; model.scenesRequested = true; vision.retry += 1
                    }
                }
            }
        }
        Section {
            Toggle("仅在充电时分析", isOn: $model.onlyCharging)
            Toggle("低电量模式暂停", isOn: $model.pauseOnLowPower)
            Toggle("识别画面与场景", isOn: $scenes)
            if store.api != nil {
                if scenes { Toggle("场景识别包含已加载的 NAS 缩略图", isOn: $vision.includeNAS) }
                Toggle("本轮同时匹配 NAS 原件", isOn: $match).disabled(model.request != .idle || store.offline)
            }
            if !index.records.isEmpty || index.problem != nil || store.hasFingerprints {
                Menu("管理本机索引") {
                    Button("重新分析本机照片") { model.start(.local, again: true) }
                    Button("清除文字、画质与指纹索引", role: .destructive) { confirm = true }
                }.disabled(index.running || model.request != .idle)
            }
        } footer: {
            Text("只读取已授权且在本机可用的原件。切换页面会继续，进入后台暂停。仅主动开启 NAS 选项时才读取相应内容。")
        }
        .confirmationDialog("清除本机分析结果和识别文字？", isPresented: $confirm, titleVisibility: .visible) {
            Button("清除索引", role: .destructive) { Task { await store.clearAnalysis() } }
        } message: {
            Text("清除本机文字、画质、重复检测和原件匹配指纹缓存。保留照片、备份回执和上传任务，回执仍可用于识别已备份的照片。")
        }
        .confirmationDialog("分析后匹配原件？NAS 将按需读取大小相符的候选原件以核对摘要。", isPresented: $confirmMatching, titleVisibility: .visible) {
            Button("开始分析与匹配") { model.start(.combined); vision.retry += 1 }
        }
    }

    private func meter(_ title: String, _ icon: String, _ count: Int, _ total: Int, _ status: String? = nil) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            LabeledContent {
                Text(total == 0 ? "—" : "\(count)/\(total)").monospacedDigit()
            } label: { Label(title, systemImage: icon) }
            if total > 0 { ProgressView(value: Double(min(count, total)), total: Double(total)) }
            if let status { Text(status).font(.caption).foregroundStyle(.secondary) }
        }.accessibilityElement(children: .combine)
    }
}
