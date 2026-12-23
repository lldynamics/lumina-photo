import SwiftUI

// MARK: - NAS 服务端管理控制台（图库扫描、AI 索引监控、隐私规则总览与诊断清缓存）

struct NASControlCenterView: View {
    @Environment(GalleryStore.self) private var store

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

    private var isAdmin: Bool { store.api?.session.isGlobalAdmin == true }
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
        .task(id: store.api?.session.scope) {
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
                            if lib.isReadonly {
                                Text("只读")
                                    .font(.caption2)
                                    .padding(.horizontal, 6).padding(.vertical, 2)
                                    .background(Color(uiColor: .tertiarySystemFill), in: Capsule())
                            }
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
                            Button("扫描") {
                                Task { await triggerLibraryScan(lib, verify: false) }
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                            .disabled(busyAction != nil || lib.isOnline == false)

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
        guard let api = store.api, !store.offline else { return }
        loading = true
        defer { loading = false }

        async let infoTask: NASSystemInfoSnapshot? = try? api.fetchSystemInfo()
        async let libsTask: [NASLibraryInfo]? = try? api.fetchLibraries()
        async let aiTask: NASAiStatus? = try? api.fetchAiStatus()

        let (info, libs, ai) = await (infoTask, libsTask, aiTask)
        guard api.matchesAccess(store.api), !Task.isCancelled else { return }
        systemInfo = info
        if let libs { libraries = libs }
        aiStatus = ai
        do {
            let result = try await api.fetchDiagnostics(refresh: refreshTools)
            guard api.matchesAccess(store.api) else { return }
            diagnostics = result
            diagnosticsRestricted = false
        } catch {
            guard api.matchesAccess(store.api) else { return }
            if case GalleryError.access = error { diagnosticsRestricted = true; diagnostics = nil }
            else { await store.handle(error, scope: api.session.scope) }
        }
        guard api.matchesAccess(store.api) else { return }
        do {
            let rules = try await api.fetchFolderPrivacyRules()
            guard api.matchesAccess(store.api) else { return }
            privacyRules = rules
            privacyRestricted = false
        } catch {
            guard api.matchesAccess(store.api) else { return }
            privacyRestricted = true
            privacyRules = []
            if case GalleryError.access = error { return }
            await store.handle(error, scope: api.session.scope)
        }
    }

    private func pollLiveProgress() async {
        guard let api = store.api, !store.offline else { return }
        if let info = try? await api.fetchSystemInfo() { systemInfo = info }
        if let ai = try? await api.fetchAiStatus() { aiStatus = ai }
        if let libs = try? await api.fetchLibraries() { libraries = libs }
    }

    private func triggerLibraryScan(_ lib: NASLibraryInfo, verify: Bool) async {
        guard let api = store.api else { return }
        busyAction = "scan-\(lib.id)"
        defer { busyAction = nil }
        do {
            try await api.scanLibrary(id: lib.id, verifyIndex: verify)
            toast = verify ? "已启动「\(lib.name)」索引核验扫描" : "已启动「\(lib.name)」增量扫描"
            await pollLiveProgress()
        } catch {
            errorMsg = error.localizedDescription
        }
    }

    private func triggerScanAll() async {
        guard let api = store.api else { return }
        busyAction = "scan-all"
        defer { busyAction = nil }
        do {
            try await api.scanAllLibraries()
            toast = "已启动全部图库扫描"
            await pollLiveProgress()
        } catch {
            errorMsg = error.localizedDescription
        }
    }

    private func runAiAction(start: Bool, task: NASAiTaskKey) async {
        guard let api = store.api else { return }
        busyAction = "ai-\(task.rawValue)"
        defer { busyAction = nil }
        do {
            aiStatus = start ? try await api.startAiTask(task) : try await api.stopAiTask(task)
            toast = start ? "已启动 \(task.title)" : "已停止 \(task.title)"
        } catch {
            errorMsg = error.localizedDescription
        }
    }

    private func runClearCache() async {
        guard let api = store.api else { return }
        var targets = [NASClearCacheTarget]()
        if clearThumbsLg { targets.append(.thumbsLg) }
        if clearVideoPreviews { targets.append(.videoPreviews) }
        guard !targets.isEmpty else { return }
        busyAction = "clear-cache"
        defer { busyAction = nil }
        do {
            let result = try await api.clearServerCache(targets: targets)
            toast = "已清理 \(result.removedFiles) 个缓存文件，释放 \(formatByteSize(result.freedBytes))"
            await reloadAll(refreshTools: false)
        } catch {
            errorMsg = error.localizedDescription
        }
    }
}

// MARK: - 移动 NAS 文件夹（支持跨目录与跨图库，自动同步轮换后的解锁 Cookie）

struct FolderMoveSheet: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let folder: AlbumLink
    var onSuccess: (String) -> Void

    @State private var selectedID: String = ""
    @State private var busy = false
    @State private var errorMsg: String?

    private var sourceLibraryId: Int { folder.filter["libraryId"].flatMap(Int.init) ?? 0 }
    private var sourcePath: String { folder.filter["folderPath"] ?? "" }

    private var destinations: [AlbumLink] {
        store.folders.filter { candidate in
            guard !candidate.locked, let targetLib = candidate.filter["libraryId"].flatMap(Int.init) else { return false }
            let targetPath = candidate.filter["folderPath"] ?? ""
            return NASFolderPathRules.canMoveFolder(
                sourceLibraryId: sourceLibraryId,
                sourcePath: sourcePath,
                targetLibraryId: targetLib,
                targetParentPath: targetPath
            )
        }
    }

    var body: some View {
        NavigationStack {
            List {
                Section("源文件夹") {
                    Label(sourcePath.isEmpty ? folder.title : sourcePath, systemImage: "folder.fill")
                }
                Section("选择目标父目录") {
                    if destinations.isEmpty {
                        Text("暂无可移动的目标目录（不能移动到自身、子目录或当前父目录）。")
                            .font(.footnote).foregroundStyle(.secondary)
                    } else {
                        ForEach(destinations) { target in
                            let path = target.filter["folderPath"] ?? ""
                            Button {
                                selectedID = target.id
                            } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: path.isEmpty ? "externaldrive" : "folder")
                                        .foregroundStyle(selectedID == target.id ? Color.accentColor : .secondary)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(target.title).foregroundStyle(.primary)
                                        Text(path.isEmpty ? "图库根目录" : path)
                                            .font(.caption).foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    if selectedID == target.id {
                                        Image(systemName: "checkmark.circle.fill").foregroundStyle(.tint)
                                    }
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                if let errorMsg {
                    Section {
                        Text(errorMsg).font(.footnote).foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("移动文件夹")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("移动") { Task { await apply() } }
                        .disabled(busy || selectedID.isEmpty)
                }
            }
            .onAppear {
                if selectedID.isEmpty, let first = destinations.first { selectedID = first.id }
            }
        }
    }

    private func apply() async {
        guard let api = store.api,
              let target = destinations.first(where: { $0.id == selectedID }),
              let targetLib = target.filter["libraryId"].flatMap(Int.init) else { return }
        let targetParent = target.filter["folderPath"] ?? ""
        busy = true; errorMsg = nil
        defer { busy = false }
        do {
            if let rotated = try await api.moveFolder(
                libraryId: sourceLibraryId,
                folderPath: sourcePath,
                targetLibraryId: targetLib,
                targetParentPath: targetParent
            ) {
                guard store.applyFolderUnlockCookie(rotated.isEmpty ? nil : rotated, from: api) else { return }
            } else if !api.matchesAccess(store.api) { return }
            await store.refreshRemote()
            onSuccess("已将「\(folder.title)」移动到「\(target.title)」")
            dismiss()
        } catch {
            errorMsg = error.localizedDescription
        }
    }
}

// MARK: - 删除 NAS 文件夹（空目录安全删除 / 连同内容移入回收站后删除）

struct FolderDeleteSheet: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let folder: AlbumLink
    var onSuccess: (String) -> Void

    @State private var trashContents = false
    @State private var confirmDelete = false
    @State private var busy = false
    @State private var errorMsg: String?

    private var libraryId: Int { folder.filter["libraryId"].flatMap(Int.init) ?? 0 }
    private var folderPath: String { folder.filter["folderPath"] ?? "" }

    var body: some View {
        NavigationStack {
            Form {
                Section("目标文件夹") {
                    LabeledContent("目录名称", value: folder.title)
                    if !folderPath.isEmpty {
                        LabeledContent("目录路径", value: folderPath)
                    }
                    LabeledContent("包含项目", value: "\(folder.count) 项")
                }

                Section {
                    Picker("删除方式", selection: $trashContents) {
                        Text("仅删除空文件夹").tag(false)
                        Text("移入回收站并删除目录").tag(true)
                    }
                    .pickerStyle(.inline)
                } header: {
                    Text("删除模式")
                } footer: {
                    Text(trashContents
                         ? "该目录及其子目录内的照片和视频会先移入 NAS 回收站（可恢复），随后移除目录。"
                         : "仅当目录完全为空时才执行删除；如果里面仍有照片、视频或非空子目录，服务端会安全拒绝。")
                }

                if let errorMsg {
                    Section {
                        Text(errorMsg).font(.footnote).foregroundStyle(.red)
                    }
                }

                Section {
                    Button(role: .destructive) {
                        confirmDelete = true
                    } label: {
                        HStack {
                            Spacer()
                            if busy { ProgressView() } else { Text("删除此文件夹") }
                            Spacer()
                        }
                    }
                    .disabled(busy || folderPath.isEmpty)
                }
            }
            .navigationTitle("删除文件夹")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.disabled(busy)
                }
            }
            .alert("确认删除「\(folder.title)」？", isPresented: $confirmDelete) {
                Button("取消", role: .cancel) {}
                Button("确认删除", role: .destructive) { Task { await apply() } }
            } message: {
                Text(trashContents
                     ? "目录内的 \(folder.count) 个项目将移入 NAS 回收站，原目录会被删除。"
                     : "仅在该目录完全为空时删除。")
            }
            .onAppear {
                trashContents = folder.count > 0
            }
        }
    }

    private func apply() async {
        guard let api = store.api, !folderPath.isEmpty else { return }
        busy = true; errorMsg = nil
        defer { busy = false }
        do {
            let res = try await api.deleteFolder(libraryId: libraryId, folderPath: folderPath, trashContents: trashContents)
            await store.refreshRemote()
            if let trashed = res.trashedCount, trashed > 0 {
                onSuccess("已删除目录「\(folder.title)」，\(trashed) 项已移入回收站")
            } else {
                onSuccess("已删除空目录「\(folder.title)」")
            }
            dismiss()
        } catch {
            errorMsg = error.localizedDescription
        }
    }
}

// MARK: - 管理员配置相册访问锁与显示范围（PUT /api/folder-privacy/rule）

struct FolderPrivacyRuleSheet: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let libraryId: Int
    let folderPath: String
    let title: String
    let existingRule: NASFolderPrivacyRule?
    var onSaved: (String, [NASFolderPrivacyRule]) -> Void

    private enum LockChoice: String, CaseIterable, Identifiable {
        case keep = "保持现状"
        case set = "启用访问锁"
        case change = "修改密码"
        case remove = "移除访问锁"
        var id: String { rawValue }
    }

    @State private var loadedRule: NASFolderPrivacyRule?
    @State private var exclusionScope: NASFolderExclusionScope = .none
    @State private var lockChoice: LockChoice = .keep
    @State private var currentPasscode = ""
    @State private var newPasscode = ""
    @State private var confirmPasscode = ""
    @State private var forceAdminReset = false
    @State private var loadingRule = true
    @State private var loadedAccess: GalleryAPI?
    @State private var loadFailed = false
    @State private var busy = false
    @State private var errorMsg: String?

    private var activeRule: NASFolderPrivacyRule? { loadedAccess == nil ? existingRule : loadedRule }
    private var currentlyLocked: Bool { activeRule?.isLocked == true }

    private var availableLockChoices: [LockChoice] {
        currentlyLocked ? [.keep, .change, .remove] : [.keep, .set]
    }

    private var canSubmit: Bool {
        if busy || loadingRule || loadedAccess?.matchesAccess(store.api) != true { return false }
        switch lockChoice {
        case .keep:
            return exclusionScope != (activeRule?.exclusionScope ?? .none)
        case .set:
            let pw = newPasscode.trimmingCharacters(in: .whitespacesAndNewlines)
            return pw.count >= 4 && pw == confirmPasscode.trimmingCharacters(in: .whitespacesAndNewlines)
        case .change:
            let pw = newPasscode.trimmingCharacters(in: .whitespacesAndNewlines)
            let needCurrent = !forceAdminReset
            return pw.count >= 4
                && pw == confirmPasscode.trimmingCharacters(in: .whitespacesAndNewlines)
                && (!needCurrent || !currentPasscode.isEmpty)
        case .remove:
            return forceAdminReset || !currentPasscode.isEmpty
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("目标文件夹") {
                    LabeledContent("目录", value: title)
                    if loadingRule {
                        ProgressView("正在读取当前隐私规则…")
                    } else if loadFailed {
                        Button("重新读取隐私规则") { Task { await loadRule() } }
                    } else {
                        LabeledContent("相册访问锁", value: currentlyLocked ? (activeRule?.isUnlocked == true ? "当前会话已解锁" : "已上锁") : "未启用")
                    }
                }

                Section {
                    Picker("显示范围", selection: $exclusionScope) {
                        ForEach(NASFolderExclusionScope.allCases) { scope in
                            Text(scope.title).tag(scope)
                        }
                    }
                    .pickerStyle(.inline)
                } header: {
                    Text("照片墙与全站可见性")
                } footer: {
                    Text(exclusionScope.detail)
                }

                Section {
                    Picker("密码操作", selection: $lockChoice) {
                        ForEach(availableLockChoices) { choice in
                            Text(choice.rawValue).tag(choice)
                        }
                    }
                    .pickerStyle(.segmented)

                    if lockChoice == .change || lockChoice == .remove {
                        Toggle("管理员免原密码强制重置", isOn: $forceAdminReset)
                        if !forceAdminReset {
                            SecureField("输入原文件夹密码", text: $currentPasscode)
                                .textContentType(.password)
                        }
                    }
                    if lockChoice == .set || lockChoice == .change {
                        SecureField("设置新密码（至少 4 位）", text: $newPasscode)
                            .textContentType(.newPassword)
                        SecureField("再次输入新密码", text: $confirmPasscode)
                            .textContentType(.newPassword)
                        if !confirmPasscode.isEmpty && newPasscode.trimmingCharacters(in: .whitespacesAndNewlines) != confirmPasscode.trimmingCharacters(in: .whitespacesAndNewlines) {
                            Text("两次输入的新密码不一致").font(.caption).foregroundStyle(.red)
                        }
                    }
                } header: {
                    Text("文件夹访问密码")
                } footer: {
                    Text("启用后，在相册内打开此目录需输入口令。NAS 磁盘原文件保持原样，不会被加密。修改或移除访问锁会立即重置解锁状态。")
                }

                if let errorMsg {
                    Section {
                        Text(errorMsg).font(.footnote).foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("隐私与隐藏设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await save() } }
                        .disabled(!canSubmit)
                }
            }
            .task(id: store.api?.unlockEpoch) { if !busy { await loadRule() } }
        }
    }

    private func loadRule() async {
        guard let api = store.api else { return }
        loadedAccess = nil
        loadingRule = true
        loadFailed = false
        errorMsg = nil
        defer { if api.matchesAccess(store.api) { loadingRule = false } }
        do {
            let rules = try await api.fetchFolderPrivacyRules()
            guard api.matchesAccess(store.api), !Task.isCancelled else { return }
            loadedRule = rules.first { $0.libraryId == libraryId && $0.folderPath == folderPath }
            exclusionScope = loadedRule?.exclusionScope ?? .none
            lockChoice = .keep
            currentPasscode = ""; newPasscode = ""; confirmPasscode = ""
            forceAdminReset = false
            loadedAccess = api
        } catch {
            guard api.matchesAccess(store.api), !Task.isCancelled else { return }
            loadFailed = true
            errorMsg = "无法读取隐私规则，请重试。"
        }
    }

    private func save() async {
        guard canSubmit, let api = store.api else { return }
        busy = true; errorMsg = nil
        defer { busy = false }

        let action: NASFolderLockAction? = switch lockChoice {
        case .keep: nil
        case .set: .set
        case .change: .change
        case .remove: .remove
        }

        let patch = NASFolderPrivacyPatch(
            libraryId: libraryId,
            folderPath: folderPath,
            exclusionScope: exclusionScope == (activeRule?.exclusionScope ?? .none) ? nil : exclusionScope,
            lockAction: action,
            currentPasscode: (action == .change || action == .remove) && !forceAdminReset ? currentPasscode : nil,
            newPasscode: (action == .set || action == .change) ? newPasscode.trimmingCharacters(in: .whitespacesAndNewlines) : nil,
            forceAdminReset: (action == .change || action == .remove) && forceAdminReset ? true : nil
        )

        do {
            let result = try await api.updateFolderPrivacyRule(patch)
            guard store.applyFolderUnlockCookie(result.unlockCookie, from: api) else { return }
            let applied = store.api
            await store.refreshRemote()
            guard applied?.matchesAccess(store.api) == true else { return }
            let summary: String = switch lockChoice {
            case .set: "已为「\(title)」启用密码保护"
            case .change: "已更新「\(title)」的文件夹密码"
            case .remove: "已解除「\(title)」的密码保护"
            case .keep: "已更新「\(title)」的显示范围设置"
            }
            onSaved(summary, result.rules)
            dismiss()
        } catch {
            errorMsg = error.localizedDescription
        }
    }
}
