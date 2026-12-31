import SwiftUI

// MARK: - NAS 服务端管理控制台（图库扫描、AI 索引监控、隐私规则总览与诊断清缓存）

struct NASControlCenterView: View {
    @Environment(GalleryStore.self) private var store

    private struct AccessKey: Hashable {
        let scope: UUID?
        let epoch: UUID?
        let endpoint: URL?
        let offline: Bool
    }

    var body: some View {
        let api = store.api
        // Discard the entire view state, including dialogs and rule drafts,
        // before rendering another account or a different set of grants.
        NASControlSession(source: api)
            .id(AccessKey(scope: api?.session.scope, epoch: api?.unlockEpoch,
                          endpoint: api?.session.effectiveOrigin, offline: store.offline))
    }
}

private struct NASControlSession: View {
    @Environment(GalleryStore.self) private var store
    let source: GalleryAPI?

    @State private var systemInfo: NASSystemInfoSnapshot?
    @State private var libraries = [NASLibraryInfo]()
    @State private var aiStatus: NASAiStatus?
    @State private var diagnostics: NASSystemDiagnostics?
    @State private var privacyRules = [NASFolderPrivacyRule]()
    @State private var diagnosticsRestricted = false
    @State private var privacyRestricted = false

    @State private var loading = false
    @State private var busyAction: String?
    @State private var errorMsg: String?
    @State private var toast: String?

    @State private var clearThumbsLg = true
    @State private var clearVideoPreviews = true
    @State private var confirmClearCache = false
    @State private var editingRuleTarget: PrivacyRuleTarget?

    private struct PrivacyRuleTarget: Identifiable {
        let libraryId: Int
        let libraryName: String
        let folderPath: String
        let existing: NASFolderPrivacyRule?
        var id: String { "\(libraryId)::\(folderPath)" }
    }

    private var isAdmin: Bool { source?.session.isGlobalAdmin == true }
    private var current: GalleryAPI? {
        guard let source, source.matchesAccess(store.api), !store.offline, !Task.isCancelled else { return nil }
        return source
    }
    private var shouldPoll: Bool {
        (systemInfo?.scan.isActive == true) || (aiStatus?.anyRunning == true)
    }

    var body: some View {
        List {
            if store.api == nil {
                Section {
                    ContentUnavailableView(
                        "尚未连接 NAS",
                        systemImage: "server.rack",
                        description: Text("请先连接 Lumina NAS 相册后再使用服务端控制台。")
                    )
                }
            } else if store.offline {
                Section {
                    Label("当前处于离线模式，无法控制 NAS 服务。", systemImage: "wifi.slash")
                        .foregroundStyle(.orange)
                }
            } else {
                overviewSection
                librariesSection
                aiSection
                privacyRulesSection
                diagnosticsSection
            }
        }
        .navigationTitle("NAS 服务端控制台")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if store.api != nil && !store.offline {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        Task { await reloadAll(refreshTools: true) }
                    } label: {
                        if loading { ProgressView() } else { Image(systemName: "arrow.clockwise") }
                    }
                    .disabled(loading || busyAction != nil)
                    .accessibilityLabel("刷新状态")
                }
            }
        }
        .refreshable { await reloadAll(refreshTools: false) }
        .task {
            await reloadAll(refreshTools: false)
        }
        .task(id: shouldPoll) {
            guard shouldPoll else { return }
            while !Task.isCancelled && shouldPoll {
                try? await Task.sleep(for: .seconds(2.5))
                guard !Task.isCancelled else { break }
                await pollLiveProgress()
            }
        }
        .sheet(item: $editingRuleTarget) { target in
            FolderPrivacyRuleSheet(
                libraryId: target.libraryId,
                folderPath: target.folderPath,
                title: target.folderPath.isEmpty ? "\(target.libraryName)（根目录）" : target.folderPath,
                existingRule: target.existing
            ) { msg, updated in
                guard current != nil else { return }
                privacyRules = updated
                toast = msg
            }
        }
        .confirmationDialog("清理 NAS 可重建缓存？", isPresented: $confirmClearCache, titleVisibility: .visible) {
            Button("确认清理", role: .destructive) {
                Task { await runClearCache() }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("仅移除所选可重建缓存，不会影响原始照片、视频或小缩略图索引，后续访问时自动重新生成。")
        }
        .alert("操作失败", isPresented: Binding(get: { errorMsg != nil }, set: { if !$0 { errorMsg = nil } })) {
            Button("好") { errorMsg = nil }
        } message: { Text(errorMsg ?? "") }
        .galleryToast($toast)
    }

    // MARK: Sections

    @ViewBuilder private var overviewSection: some View {
        Section {
            if let info = systemInfo {
                HStack(spacing: 12) {
                    Image(systemName: "server.rack")
                        .font(.title2)
                        .foregroundStyle(.tint)
                        .frame(width: 36, height: 36)
                        .background(Color.accentColor.opacity(0.12), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(info.hostname?.isEmpty == false ? info.hostname! : (store.api?.session.origin.host ?? "Lumina NAS"))
                                .font(.headline)
                            Text("v\(info.version)")
                                .font(.caption2.monospacedDigit())
                                .padding(.horizontal, 6).padding(.vertical, 2)
                                .background(Color(uiColor: .tertiarySystemFill), in: Capsule())
                        }
                        Text("\(info.platform)/\(info.arch) · \(info.stats.totalMedia) 项（\(formatByteSize(info.stats.totalBytes))）")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    diskBadge(info.diskLevel)
                }
                .padding(.vertical, 2)

                if info.scan.isActive {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Label(
                                info.scan.status == "thumbnails" ? "正在生成缩略图" : "正在扫描图库",
                                systemImage: "arrow.triangle.2.circlepath"
                            )
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.tint)
                            Spacer()
                            if let name = info.scan.libraryName {
                                Text(name).font(.caption).foregroundStyle(.secondary)
                            }
                        }
                        if info.scan.thumbnailsTotal > 0 {
                            ProgressView(
                                value: Double(min(info.scan.thumbnailsDone, info.scan.thumbnailsTotal)),
                                total: Double(info.scan.thumbnailsTotal)
                            )
                            Text("缩略图 \(info.scan.thumbnailsDone) / \(info.scan.thumbnailsTotal) · 已扫 \(info.scan.scannedFiles) 项（新增 \(info.scan.newFiles)）")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                        } else {
                            ProgressView()
                            Text("已扫 \(info.scan.scannedFiles) 项 · 新增 \(info.scan.newFiles) · 更新 \(info.scan.updatedFiles)")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                        if let file = info.scan.currentFile, !file.isEmpty {
                            Text(file).font(.caption2).foregroundStyle(.tertiary).lineLimit(1).truncationMode(.middle)
                        }
                    }
                    .padding(.vertical, 4)
                }

                if info.stats.trashCount > 0 {
                    NavigationLink {
                        TrashView()
                    } label: {
                        LabeledContent {
                            Text("\(info.stats.trashCount) 项 · \(formatByteSize(info.stats.trashBytes))")
                                .foregroundStyle(.orange)
                                .monospacedDigit()
                        } label: {
                            Label("NAS 回收站待清理", systemImage: "trash")
                        }
                    }
                }
            } else if loading {
                ProgressView("正在读取服务端状态…")
            }
        } header: {
            Text("服务概览")
        }
    }

    @ViewBuilder private var librariesSection: some View {
        Section {
            if libraries.isEmpty && !loading {
                Text("当前账号下暂无可访问的图库。").foregroundStyle(.secondary)
            } else {
                ForEach(libraries) { lib in
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 8) {
                            Circle()
                                .fill(lib.isOnline == false ? Color.red : Color.green)
                                .frame(width: 8, height: 8)
                            Text(lib.name).font(.subheadline.weight(.semibold))
                            Spacer()
                            Text("\(lib.itemCount) 项 · \(formatByteSize(lib.totalBytes))")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                        if !lib.rootPath.isEmpty {
                            Text(lib.rootPath)
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                                .lineLimit(1).truncationMode(.middle)
                        }
                        HStack(spacing: 10) {
                            if let missing = lib.missingCount, missing > 0 {
                                Label("缺失 \(missing) 项", systemImage: "exclamationmark.triangle")
                                    .font(.caption)
                                    .foregroundStyle(.orange)
                            }
                            if let last = lib.lastScanAt {
                                Text("上次扫描：\(shortTime(last))")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            if store.api?.session.isReadOnly != true {
                                Button("扫描") {
                                    Task { await triggerLibraryScan(lib, verify: false) }
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .disabled(busyAction != nil || lib.isOnline == false)
                            }

                            if isAdmin {
                                Button("核验") {
                                    Task { await triggerLibraryScan(lib, verify: true) }
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .disabled(busyAction != nil || lib.isOnline == false)
                            }
                        }
                    }
                    .padding(.vertical, 4)
                }

                if store.api?.session.isReadOnly != true {
                    Button {
                        Task { await triggerScanAll() }
                    } label: {
                        Label(
                            busyAction == "scan-all" ? "正在启动全库扫描…" : "立即扫描全部图库",
                            systemImage: "arrow.triangle.2.circlepath.circle"
                        )
                    }
                    .disabled(busyAction != nil || libraries.isEmpty)
                }
            }
        } header: {
            Text("图库与扫描（\(libraries.count)）")
        } footer: {
            Text("增量扫描会发现新入库照片与变动文件；「核验」还会重新检查已有索引完整性（管理员可用）。")
        }
    }

    @ViewBuilder private var aiSection: some View {
        Section {
            if let ai = aiStatus {
                HStack {
                    Label("CLIP 语义模型", systemImage: "sparkles")
                    Spacer()
                    if ai.clipModel.downloading {
                        Text("下载中 \(Int((ai.clipModel.downloadProgress ?? 0) * 100))%")
                            .font(.caption.monospacedDigit()).foregroundStyle(.tint)
                    } else if ai.clipModel.cached {
                        Text("已就绪 · \(formatByteSize(ai.clipModel.sizeBytes))")
                            .font(.caption.monospacedDigit()).foregroundStyle(.green)
                    } else {
                        Text("未缓存")
                            .font(.caption).foregroundStyle(.secondary)
                    }
                }
                aiTaskRow(key: .clip, status: ai.tasks.clip, subtitle: "已索引 \(ai.tasks.clip.processed) / \(ai.tasks.clip.total)")
                aiTaskRow(key: .face, status: ai.tasks.face, subtitle: "已聚类 \(ai.peopleCount) 位人物 · \(ai.facesCount) 张人脸")
                aiTaskRow(key: .ocr, status: ai.tasks.ocr, subtitle: "含文字照片 \(ai.ocrWithTextCount) 张")

                if isAdmin {
                    HStack(spacing: 12) {
                        Button {
                            Task { await runAiAction(start: true, task: .all) }
                        } label: {
                            Label("全部启动", systemImage: "play.fill")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(busyAction != nil)

                        Button(role: .destructive) {
                            Task { await runAiAction(start: false, task: .all) }
                        } label: {
                            Label("全部停止", systemImage: "stop.fill")
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(busyAction != nil || !ai.anyRunning)
                    }
                    .padding(.top, 2)
                }
            } else if !loading {
                Text("未获取到服务端 AI 状态。").foregroundStyle(.secondary)
            }
        } header: {
            Text("服务端 AI 索引引擎")
        } footer: {
            Text(isAdmin
                 ? "启动或停止的是 NAS 服务端全库 AI 计算任务，运行期间本页面会自动轮询进度。"
                 : "仅全局管理员可启停服务端 AI 任务；当前为只读状态预览。")
        }
    }

    @ViewBuilder private func aiTaskRow(key: NASAiTaskKey, status: NASAiTaskStatus, subtitle: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(key.title).font(.subheadline.weight(.medium))
                    Text(subtitle).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if isAdmin {
                    if status.running {
                        Button("停止") {
                            Task { await runAiAction(start: false, task: key) }
                        }
                        .buttonStyle(.bordered)
                        .tint(.orange)
                        .controlSize(.small)
                        .disabled(busyAction != nil)
                    } else {
                        Button("启动") {
                            Task { await runAiAction(start: true, task: key) }
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(busyAction != nil)
                    }
                } else {
                    Text(status.running ? "运行中" : status.pending == 0 && status.total > 0 ? "已完成" : "空闲")
                        .font(.caption)
                        .foregroundStyle(status.running ? .green : .secondary)
                }
            }
            if status.total > 0 {
                ProgressView(value: status.fraction)
                    .tint(status.running ? .accentColor : (status.pending == 0 ? .green : .secondary))
                HStack {
                    Text("\(status.processed) / \(status.total)（待处理 \(status.pending)）")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                    Spacer()
                    if status.running, let file = status.currentFile, !file.isEmpty {
                        Text(file).font(.caption2).foregroundStyle(.tertiary).lineLimit(1).truncationMode(.middle)
                    }
                }
            }
            if let err = status.lastError, !err.isEmpty {
                Label(err, systemImage: "exclamationmark.triangle")
                    .font(.caption2)
                    .foregroundStyle(.orange)
                    .lineLimit(2)
            }
        }
        .padding(.vertical, 3)
    }

    @ViewBuilder private var privacyRulesSection: some View {
        Section {
            if privacyRestricted {
                Label("仅全局管理员可管理隐私与隐藏文件夹规则。", systemImage: "lock.shield")
                    .font(.subheadline).foregroundStyle(.secondary)
            } else if privacyRules.isEmpty {
                Text("当前尚未设置相册访问锁或隐藏目录。在「相册 → NAS 文件夹」长按任意目录即可添加。")
                    .font(.footnote).foregroundStyle(.secondary)
            } else {
                ForEach(privacyRules) { rule in
                    Button {
                        editingRuleTarget = PrivacyRuleTarget(
                            libraryId: rule.libraryId,
                            libraryName: rule.libraryName,
                            folderPath: rule.folderPath,
                            existing: rule
                        )
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: rule.isLocked ? (rule.isUnlocked ? "lock.open.fill" : "lock.fill") : "eye.slash")
                                .foregroundStyle(rule.isLocked ? (rule.isUnlocked ? .orange : .red) : .secondary)
                                .frame(width: 24)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(rule.displayName).foregroundStyle(.primary).lineLimit(1)
                                HStack(spacing: 6) {
                                    Text(rule.libraryName).font(.caption2).foregroundStyle(.secondary)
                                    if rule.exclusionScope != .none {
                                        Text(rule.exclusionScope.title)
                                            .font(.caption2)
                                            .padding(.horizontal, 5).padding(.vertical, 1)
                                            .background(Color.secondary.opacity(0.16), in: Capsule())
                                    }
                                    if rule.isLocked {
                                        Text(rule.isUnlocked ? "已解锁" : "已上锁")
                                            .font(.caption2)
                                            .foregroundStyle(rule.isUnlocked ? .orange : .red)
                                    }
                                }
                            }
                            Spacer()
                            Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.tertiary)
                        }
                    }
                    .buttonStyle(.plain)
                }
            }
        } header: {
            Text("隐私与隐藏文件夹规则（\(privacyRules.count)）")
        }
    }

    @ViewBuilder private var diagnosticsSection: some View {
        Section {
            if diagnosticsRestricted {
                Label("仅全局管理员可查看运行诊断与清理服务端缓存。", systemImage: "wrench.and.screwdriver")
                    .font(.subheadline).foregroundStyle(.secondary)
            } else if let diag = diagnostics {
                LabeledContent("运行环境", value: "Node \(diag.nodeVersion)\(diag.inContainer ? " · 容器" : "")")
                LabeledContent("运行时长", value: formatUptime(diag.uptimeSec))
                LabeledContent("内存占用（RSS）", value: "\(diag.memoryRssMb) MB")
                LabeledContent("回收站清理方式", value: diag.trashMode == "custom-dir" ? "自定义回收目录" : "系统废纸篓")

                VStack(alignment: .leading, spacing: 6) {
                    Text("媒体工具链").font(.caption).foregroundStyle(.secondary)
                    ScrollView(.horizontal) {
                        HStack(spacing: 6) {
                            toolBadge("FFmpeg", ok: diag.mediaTools.ffmpeg)
                            toolBadge("FFprobe", ok: diag.mediaTools.ffprobe)
                            toolBadge("HEIF", ok: diag.mediaTools.heifConvert || diag.mediaTools.sips)
                            toolBadge("RAW", ok: diag.mediaTools.dcrawEmu)
                            if let hw = diag.mediaTools.hwEncoder, !hw.isEmpty {
                                toolBadge("硬编 \(hw)", ok: true)
                            }
                        }
                    }
                    .scrollIndicators(.hidden)
                }
                .padding(.vertical, 2)

                LabeledContent("小缩略图缓存（保留）", value: formatByteSize(diag.cacheBytes.thumbsSm))
                Toggle(isOn: $clearThumbsLg) {
                    LabeledContent("大图缓存（thumbsLg）", value: formatByteSize(diag.cacheBytes.thumbsLg))
                }
                Toggle(isOn: $clearVideoPreviews) {
                    LabeledContent("视频预览缓存", value: formatByteSize(diag.cacheBytes.videoPreviews))
                }

                Button(role: .destructive) {
                    confirmClearCache = true
                } label: {
                    Label(
                        busyAction == "clear-cache" ? "正在清理缓存…" : "清理所选可重建缓存",
                        systemImage: "sparkles.rectangle.stack"
                    )
                }
                .disabled(busyAction != nil || (!clearThumbsLg && !clearVideoPreviews))
            }
        } header: {
            Text("运行诊断与缓存维护")
        }
    }

    // MARK: Helpers & Actions

    @ViewBuilder private func diskBadge(_ level: String) -> some View {
        let (text, color): (String, Color) = switch level {
        case "blocked": ("空间告急", .red)
        case "warning": ("空间偏低", .orange)
        case "ok": ("磁盘正常", .green)
        default: ("状态未知", .secondary)
        }
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 8).padding(.vertical, 4)
            .background(color.opacity(0.14), in: Capsule())
    }

    @ViewBuilder private func toolBadge(_ title: String, ok: Bool) -> some View {
        HStack(spacing: 4) {
            Image(systemName: ok ? "checkmark.circle.fill" : "xmark.circle")
                .foregroundStyle(ok ? .green : .secondary)
            Text(title)
        }
        .font(.caption2)
        .padding(.horizontal, 8).padding(.vertical, 4)
        .background(Color(uiColor: .tertiarySystemFill), in: Capsule())
    }

    private func shortTime(_ iso: String) -> String {
        let date = (try? Date(iso, strategy: .iso8601.time(includingFractionalSeconds: true)))
            ?? (try? Date(iso, strategy: .iso8601))
        return date?.formatted(date: .abbreviated, time: .shortened) ?? iso
    }

    private func formatUptime(_ seconds: Int) -> String {
        let days = seconds / 86400
        let hours = (seconds % 86400) / 3600
        let mins = (seconds % 3600) / 60
        if days > 0 { return "\(days) 天 \(hours) 小时" }
        if hours > 0 { return "\(hours) 小时 \(mins) 分钟" }
        return "\(max(1, mins)) 分钟"
    }

    private func reloadAll(refreshTools: Bool) async {
        guard let api = current, !loading else { return }
        loading = true
        defer { loading = false }
        await pollLiveProgress()
        guard current != nil else { return }
        guard isAdmin else {
            diagnosticsRestricted = true
            privacyRestricted = true
            return
        }
        do {
            let result = try await api.fetchDiagnostics(refresh: refreshTools)
            guard current != nil else { return }
            diagnostics = result
            diagnosticsRestricted = false
        } catch {
            guard current != nil else { return }
            if case GalleryError.access = error { diagnosticsRestricted = true; diagnostics = nil }
            else { await store.handle(error, scope: api.session.scope) }
        }
        guard current != nil else { return }
        do {
            let rules = try await api.fetchFolderPrivacyRules()
            guard current != nil else { return }
            privacyRules = rules
            privacyRestricted = false
        } catch {
            guard current != nil else { return }
            privacyRestricted = true
            privacyRules = []
            if case GalleryError.access = error { return }
            await store.handle(error, scope: api.session.scope)
        }
    }

    private func pollLiveProgress() async {
        guard let api = current else { return }
        async let info = api.fetchSystemInfo()
        async let ai = api.fetchAiStatus()
        async let libs = api.fetchLibraries()
        do {
            let value = try await info
            guard current != nil else { return }
            systemInfo = value
        } catch { await handle(error, polling: true) }
        do {
            let value = try await ai
            guard current != nil else { return }
            aiStatus = value
        } catch { await handle(error, polling: true) }
        do {
            let value = try await libs
            guard current != nil else { return }
            libraries = value
        } catch { await handle(error, polling: true) }
    }

    private func handle(_ error: Error, polling: Bool = false) async {
        guard let api = current else { return }
        if !polling { errorMsg = error.localizedDescription }
        await store.handle(error, scope: api.session.scope)
    }

    private func triggerLibraryScan(_ lib: NASLibraryInfo, verify: Bool) async {
        guard let api = current, !api.session.isReadOnly, !verify || isAdmin, busyAction == nil else { return }
        busyAction = "scan-\(lib.id)"
        defer { busyAction = nil }
        do {
            try await api.scanLibrary(id: lib.id, verifyIndex: verify)
            guard current != nil else { return }
            toast = verify ? "已启动「\(lib.name)」索引核验扫描" : "已启动「\(lib.name)」增量扫描"
            await pollLiveProgress()
        } catch {
            await handle(error)
        }
    }

    private func triggerScanAll() async {
        guard let api = current, !api.session.isReadOnly, busyAction == nil else { return }
        busyAction = "scan-all"
        defer { busyAction = nil }
        do {
            try await api.scanAllLibraries()
            guard current != nil else { return }
            toast = "已启动全部图库扫描"
            await pollLiveProgress()
        } catch {
            await handle(error)
        }
    }

    private func runAiAction(start: Bool, task: NASAiTaskKey) async {
        guard let api = current, isAdmin, busyAction == nil else { return }
        busyAction = "ai-\(task.rawValue)"
        defer { busyAction = nil }
        do {
            let status = start ? try await api.startAiTask(task) : try await api.stopAiTask(task)
            guard current != nil else { return }
            aiStatus = status
            toast = start ? "已启动 \(task.title)" : "已停止 \(task.title)"
        } catch {
            await handle(error)
        }
    }

    private func runClearCache() async {
        guard let api = current, isAdmin, busyAction == nil else { return }
        var targets = [NASClearCacheTarget]()
        if clearThumbsLg { targets.append(.thumbsLg) }
        if clearVideoPreviews { targets.append(.videoPreviews) }
        guard !targets.isEmpty else { return }
        busyAction = "clear-cache"
        defer { busyAction = nil }
        do {
            let result = try await api.clearServerCache(targets: targets)
            guard current != nil else { return }
            toast = "已清理 \(result.removedFiles) 个缓存文件，释放 \(formatByteSize(result.freedBytes))"
            await reloadAll(refreshTools: false)
        } catch {
            await handle(error)
        }
    }
}
