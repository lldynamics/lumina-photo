import SwiftUI
import UIKit

// MARK: - Background Grace & Pause Control

// lock protects both pause flags and the background task ID. Expiry and manual completion
// each take the ID under lock, so only one of them ends the task on the main actor.
private final class VerifySessionControl: @unchecked Sendable {
    private let lock = NSLock()
    private var pauseRequested = false
    private var pausedByBackground = false
    private var bgTask: UIBackgroundTaskIdentifier = .invalid

    func reset() {
        lock.withLock {
            pauseRequested = false
            pausedByBackground = false
        }
    }

    func requestStop() {
        lock.withLock { pauseRequested = true }
    }

    func state() -> (pause: Bool, background: Bool) {
        lock.withLock { (pauseRequested, pausedByBackground) }
    }

    @MainActor
    func startBackgroundGrace() {
        endBackgroundGrace()
        guard UIApplication.shared.applicationState != .background else { return }
        let id = UIApplication.shared.beginBackgroundTask(withName: "空间释放核验") { [weak self] in
            guard let self else { return }
            let active: UIBackgroundTaskIdentifier = self.lock.withLock {
                self.pauseRequested = true
                self.pausedByBackground = true
                let current = self.bgTask
                self.bgTask = .invalid
                return current
            }
            if active != .invalid {
                Task { @MainActor in UIApplication.shared.endBackgroundTask(active) }
            }
        }
        lock.withLock { bgTask = id }
    }

    @MainActor
    func endBackgroundGrace() {
        let active: UIBackgroundTaskIdentifier = lock.withLock {
            let current = bgTask
            bgTask = .invalid
            return current
        }
        if active != .invalid {
            UIApplication.shared.endBackgroundTask(active)
        }
    }
}

// MARK: - Unified Space Release Center View

struct PhotoSpaceView: View {
    @ObservedObject var work: UploadModel
    let endpoint: String
    let token: String
    let initialFilter: SpaceReleaseFilter?
    let presetTitle: String?

    @Environment(\.scenePhase) private var phase
    @State private var filter: SpaceReleaseFilter
    @State private var scan: SpaceReleaseScanResult?
    @State private var selection = SpaceReleaseSelection()
    private var selectedIDs: Set<String> { selection.selected }
    @State private var finishedSummary: PhotoSpaceSummary?
    @State private var outcome: String?
    @State private var guideExpanded = false

    @State private var scanJob: Task<Void, Never>?
    @State private var scanToken = UUID()
    @State private var scanProgress = SpaceReleaseScanProgress.connecting

    @State private var verifyJob: Task<Void, Never>?
    @State private var verifyToken = UUID()
    @State private var verifyProgress: SpaceReleaseVerifyProgress?
    @State private var stoppingVerification = false
    @State private var pendingVerifyResult: SpaceReleaseVerifyResult?
    @State private var showVerifySummarySheet = false
    @State private var verifySheetActionTaken = false
    @State private var confirmStartVerify = false
    @State private var commitProgress: SpaceReleaseCommitProgress?
    @State private var commitJob: Task<Void, Never>?
    private var committing: Bool { commitProgress != nil }
    @State private var sessionControl = VerifySessionControl()
    private var holdsTransferLock: Bool { verifyJob != nil || committing || showVerifySummarySheet || pendingVerifyResult != nil }

    init(
        work: UploadModel,
        endpoint: String,
        token: String,
        initialFilter: SpaceReleaseFilter? = nil,
        presetTitle: String? = nil
    ) {
        self.work = work
        self.endpoint = endpoint
        self.token = token
        self.initialFilter = initialFilter
        self.presetTitle = presetTitle
        _filter = State(initialValue: SpaceReleasePreferences.loadDefaultFilter(preset: initialFilter))
    }

    private var isBusy: Bool { scanJob != nil || verifyJob != nil || committing }

    private var selectedBytes: Int64 { selection.totals.bytes }

    private var previewSummary: PhotoSpaceSummary? {
        guard let scan else { return nil }
        return PhotoSpaceSummary(scan: scan, totals: selection.totals)
    }

    private var filterScanKey: String {
        "\(filter.retention.rawValue)-\(filter.keepFavorites)-\(filter.media.rawValue)-\(filter.minBytes.rawValue)-\(filter.year ?? -1)"
    }

    var body: some View {
        ScrollViewReader { proxy in
            centerList.onChange(of: isBusy) { _, busy in
                // A rescan or verification can start below the fold.
                if busy { proxy.scrollTo("space.progress", anchor: .top) }
            }
        }
    }

    private var centerList: some View {
        List {
            Section {
                if let commitProgress {
                    SpaceReleaseProgressView(phase: .commit(commitProgress))
                        .id("space.progress")
                } else if verifyJob != nil {
                    SpaceReleaseProgressView(phase: .verify(verifyProgress))
                        .id("space.progress")
                    if stoppingVerification {
                        Text("正在停止核验，当前批次结束后会保留已核验结果。").font(.footnote)
                    } else {
                        Button("停止核验", role: .cancel) {
                            sessionControl.requestStop()
                            stoppingVerification = true
                        }
                    }
                } else if scanJob != nil {
                    SpaceReleaseProgressView(phase: .scan(scanProgress))
                        .id("space.progress")
                    Button("取消扫描", role: .cancel) { scanJob?.cancel() }
                } else if let finishedSummary {
                    PhotoSpaceCapacity(summary: finishedSummary)
                    if !finishedSummary.skipBuckets.isEmpty {
                        SpaceReleaseSkipBreakdownView(buckets: finishedSummary.skipBuckets)
                    }
                    Button("返回重新扫描剩余项目") {
                        self.finishedSummary = nil
                        runScan()
                    }
                } else if let summary = previewSummary, let scan {
                    PhotoSpaceCapacity(summary: summary)
                    if !scan.candidates.isEmpty {
                        NavigationLink {
                            SpaceReleaseListView(
                                selection: selection,
                                sort: $filter.sort,
                                work: work
                            )
                        } label: {
                            HStack {
                                Label("查看并调整待释放清单", systemImage: "checklist")
                                Spacer()
                                Text("已选 \(selectedIDs.count) / \(scan.candidates.count)")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .accessibilityIdentifier("backup.spaceList")
                    }
                    if !scan.skipBuckets.isEmpty {
                        SpaceReleaseSkipBreakdownView(buckets: scan.skipBuckets)
                    }
                } else if let outcome {
                    Text(outcome).accessibilityIdentifier("backup.spaceResult")
                }
            } header: {
                Text("释放概览")
            } footer: {
                if let host = URL(string: endpoint)?.host {
                    Text("备份目标  \(host)")
                }
            }

            if let outcome, previewSummary != nil || finishedSummary != nil {
                Section {
                    Label(outcome, systemImage: "exclamationmark.triangle")
                        .font(.footnote)
                        .foregroundStyle(.orange)
                }
            }

            Section {
                Picker("保护最近", selection: $filter.retention) {
                    ForEach(SpaceReleaseRetention.allCases) { item in
                        Text(item.title).tag(item)
                    }
                }
                .disabled(isBusy)

                Toggle(isOn: $filter.keepFavorites) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("保留收藏项目")
                        Text("默认开启；关闭后收藏的照片与视频也可纳入释放。").font(.caption).foregroundStyle(.secondary)
                    }
                }
                .disabled(isBusy)

                Picker("媒体类型", selection: $filter.media) {
                    ForEach(SpaceReleaseMediaFilter.allCases) { item in
                        Text(LocalizedStringKey(item.rawValue)).tag(item)
                    }
                }
                .pickerStyle(.segmented)
                .disabled(isBusy)

                Picker("最小体积", selection: $filter.minBytes) {
                    ForEach(SpaceReleaseSizeFilter.allCases) { item in
                        Text(item.title).tag(item)
                    }
                }
                .disabled(isBusy)

                if let years = scan?.availableYears, !years.isEmpty {
                    Picker("拍摄年份", selection: $filter.year) {
                        Text("全部年份").tag(Optional<Int>.none)
                        ForEach(years, id: \.self) { year in
                            Text("\(String(year)) 年").tag(Optional(year))
                        }
                    }
                    .disabled(isBusy)
                }

                if filter.media != .videos || filter.minBytes != .mb100 {
                    Button {
                        filter.media = .videos
                        filter.minBytes = .mb100
                        filter.year = nil
                    } label: {
                        Label("快速筛选超大视频（≥ 100 MB）", systemImage: "film.stack")
                    }
                    .disabled(isBusy)
                }
            } header: {
                Text("保护与筛选规则")
            } footer: {
                Text(filter.retention == .unlimited
                     ? String(localized: "已关闭保留期保护（仅本次生效，下次进入将恢复已保存的安全保留期）。")
                     : String(localized: "开启保留期时会自动保护拍摄日期不明的原件。已编辑、RAW、连拍、隐藏与仅存于 iCloud 的项目始终跳过。"))
            }

            RecentlyDeletedGuide(expanded: $guideExpanded)

            Section {
                DisclosureGroup("核验安全说明") {
                    Text("仅纳入未编辑普通照片、完整实况照片与未编辑视频（MOV/MP4）。已编辑、RAW 组合、连拍、隐藏及仅存于 iCloud 的原件永不自动移除。")
                    Text("释放前必须满足：本机实时 SHA-256 与回执一致、NAS 主存储与独立挂载备份盘双盘 SHA-256 核验通过、且已配置的网页入库已完成。测试接收器与单盘永不授予清理资格。")
                }
                .font(.subheadline)
                if !isBusy {
                    Button("重新扫描") {
                        finishedSummary = nil
                        runScan()
                    }
                    .disabled(work.running)
                }
            }
        }
        .galleryOLEDBackground()
        .navigationTitle(presetTitle ?? String(localized: "空间释放中心"))
        .safeAreaInset(edge: .bottom) {
            if !isBusy, scan != nil, finishedSummary == nil, !selectedIDs.isEmpty {
                Button(role: .destructive) {
                    confirmStartVerify = true
                } label: {
                    Text("核验并移除 \(selectedIDs.count) 项（约 \(formatByteSize(selectedBytes))）")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent).tint(.red).controlSize(.large)
                .padding().background(.bar)
                .disabled(work.running)
                .accessibilityIdentifier("backup.releasePhotos")
            }
        }
        .alert("开始完整核验并移除 \(selectedIDs.count) 项原件？", isPresented: $confirmStartVerify) {
            Button("取消", role: .cancel) {}
            Button("核验并移除", role: .destructive) {
                startVerification(resuming: nil)
            }
        } message: {
            Text("预计释放约 \(formatByteSize(selectedBytes))。将核验本机原件、NAS 主存储和独立备份。仅在 iCloud 或已变化的项目会跳过。系统会请你确认删除通过核验的原件。NAS 原件保留。启用 iCloud 照片后，删除会同步到其他设备。")
        }
        .sheet(isPresented: $showVerifySummarySheet, onDismiss: {
            if !verifySheetActionTaken && pendingVerifyResult != nil {
                pendingVerifyResult = nil
                outcome = String(localized: "已取消本次清理，未移除原件。")
            }
        }) {
            if let result = pendingVerifyResult {
                SpaceReleaseVerifySummarySheet(
                    result: result,
                    onContinue: {
                        verifySheetActionTaken = true
                        showVerifySummarySheet = false
                        startVerification(resuming: result)
                    },
                    onCommitPassed: {
                        verifySheetActionTaken = true
                        showVerifySummarySheet = false
                        commitResult(result)
                    },
                    onCancel: {
                        verifySheetActionTaken = true
                        showVerifySummarySheet = false
                        pendingVerifyResult = nil
                        outcome = String(localized: "已取消本次清理，未移除原件。")
                    }
                )
            }
        }
        .onAppear {
            TransferAutomation.shared.userPreparing = holdsTransferLock
            if scanJob == nil && verifyJob == nil && scan == nil && finishedSummary == nil && outcome == nil {
                runScan()
            }
        }
        .onChange(of: holdsTransferLock) { _, locked in
            TransferAutomation.shared.userPreparing = locked
        }
        .onDisappear {
            scanJob?.cancel()
            verifyJob?.cancel()
            commitJob?.cancel()
            commitJob = nil
            sessionControl.endBackgroundGrace()
            TransferAutomation.shared.userPreparing = false
        }
        .navigationBarBackButtonHidden(committing)
        .onChange(of: filterScanKey) { _, _ in
            SpaceReleasePreferences.record(filter)
            guard verifyJob == nil && !committing else { return }
            finishedSummary = nil
            runScan()
        }
        .onChange(of: filter.sort) { _, _ in
            SpaceReleasePreferences.record(filter)
        }
        .onChange(of: phase) { _, newPhase in
            if newPhase == .background {
                // Stage 1 scan is fast and stateless: cancel immediately in background.
                scanJob?.cancel()
                // Stage 2 verify stays alive briefly under beginBackgroundTask grace;
                // expiration handler sets pauseRequested cleanly without dropping progress.
            } else if newPhase == .active {
                if pendingVerifyResult != nil && !showVerifySummarySheet && verifyJob == nil && !committing {
                    verifySheetActionTaken = false
                    showVerifySummarySheet = true
                }
            }
        }
    }

    private func runScan() {
        let previous = scanJob
        previous?.cancel()
        // A cancelled rescan must never expose the previous filter's release action.
        scan = nil
        pendingVerifyResult = nil
        selection.refresh([])
        let token = UUID()
        scanToken = token
        outcome = nil
        scanProgress = .connecting
        let currentFilter = filter
        scanJob = Task { @MainActor in
            defer { if scanToken == token { scanJob = nil } }
            await previous?.value
            do {
                guard scanToken == token else { return }
                try Task.checkCancellation()
                let (client, status) = try await TransferAutomation.shared.resolveReceiver(endpoint: endpoint, token: self.token)
                let result = try await work.scanSpaceRelease(client: client, filter: currentFilter,
                                                             expectedScope: client.scope(for: status).key) { update in
                    guard !Task.isCancelled, scanToken == token else { return }
                    scanProgress = update
                }
                guard scanToken == token else { return }
                try Task.checkCancellation()
                await selection.load(result)
                guard scanToken == token else { return }
                try Task.checkCancellation()
                scan = result
            } catch {
                guard scanToken == token else { return }
                scan = nil
                // A cancelled URL request can also finish with URLError.
                outcome = Task.isCancelled || error is CancellationError ? String(localized: "扫描已取消。") : TransferRules.connectionError(error)
            }
        }
    }

    private func startVerification(resuming prior: SpaceReleaseVerifyResult?) {
        guard let scan, !isBusy, !selectedIDs.isEmpty else { return }
        let token = UUID()
        verifyToken = token
        outcome = nil
        pendingVerifyResult = nil
        stoppingVerification = false
        sessionControl.reset()
        sessionControl.startBackgroundGrace()
        let control = sessionControl
        let idsToVerify = selectedIDs
        let activeSort = filter.sort
        verifyJob = Task { @MainActor in
            defer {
                if verifyToken == token {
                    verifyJob = nil
                    verifyProgress = nil
                }
                control.endBackgroundGrace()
            }
            do {
                let (client, _) = try await TransferAutomation.shared.resolveReceiver(
                    endpoint: endpoint, token: self.token, scope: scan.scope
                )
                let result = try await work.verifySpaceRelease(
                    client: client,
                    scan: scan,
                    selectedIDs: idsToVerify,
                    resuming: prior,
                    sort: activeSort,
                    shouldPause: { control.state() },
                    progress: { p in
                        guard verifyToken == token else { return }
                        verifyProgress = p
                    }
                )
                guard !Task.isCancelled, verifyToken == token else { return }
                if result.allPassed && phase == .active {
                    // 100% passed in foreground -> proceed directly to system deletion confirmation.
                    commitResult(result)
                } else if result.stoppedEarly && result.passed.isEmpty && !result.pausedByBackground {
                    outcome = String(localized: "核验已停止，未移除任何原件。")
                } else {
                    pendingVerifyResult = result
                    if phase == .active {
                        verifySheetActionTaken = false
                        showVerifySummarySheet = true
                    }
                }
            } catch is CancellationError {
                if verifyToken == token { outcome = String(localized: "核验已取消，未移除任何原件。") }
            } catch {
                if verifyToken == token { outcome = TransferRules.connectionError(error) }
            }
        }
    }

    private func commitResult(_ result: SpaceReleaseVerifyResult) {
        guard !committing else { return }
        pendingVerifyResult = nil
        guard let scan, scan.generation == result.generation, scan.scope == result.scope,
              scan.reviewID == result.reviewID, result.requestedIDs == selectedIDs,
              result.passed.allSatisfy({ selectedIDs.contains($0.id) }) else {
            outcome = String(localized: "待释放清单已变化，请重新核验。")
            return
        }
        commitProgress = .checkingTarget
        outcome = nil
        commitJob?.cancel()
        commitJob = Task { @MainActor in
            defer {
                commitProgress = nil
                commitJob = nil
            }
            do {
                let (client, _) = try await TransferAutomation.shared.resolveReceiver(
                    endpoint: endpoint, token: token, scope: result.scope
                )
                let plan = try await work.commitSpaceRelease(client: client, result: result) { update in
                    commitProgress = update
                }
                guard !Task.isCancelled else { return }
                let summary = PhotoSpaceSummary(
                    plan,
                    stage: .finished,
                    precheckUsed: scan.precheckUsed,
                    stoppedEarly: result.stoppedEarly
                )
                finishedSummary = summary
                selection.refresh([])
                if summary.moved { guideExpanded = true }
            } catch is CancellationError {
                outcome = String(localized: "系统删除已取消，未移除任何原件。")
            } catch {
                outcome = TransferRules.connectionError(error)
            }
        }
    }
}
