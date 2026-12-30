import SwiftUI

struct BackupSampleView: View {
    struct Outcome: Identifiable {
        let id: String
        let label: String
        let passed: Bool
        let detail: String
    }

    let receipts: [Receipt]
    var loadRecovery: (@MainActor (TransferStore.RecoveryCursor?) async throws -> TransferStore.RecoveryPage)? = nil
    var forgetRecovery: (@MainActor (Set<String>) async throws -> Void)? = nil
    let restore: @Sendable (Receipt) async throws -> String
    @Environment(\.scenePhase) private var phase
    @Environment(\.dismiss) private var dismiss
    @State private var selected: Set<String> = []
    @State private var query = ""
    @State private var limit = 40
    @State private var batch: [Receipt] = []
    @State private var outcomes: [Outcome] = []
    @State private var job: Task<Void, Never>?
    @State private var stopping = false
    @State private var started: Date?
    @State private var recoveryRows: [Receipt] = []
    @State private var cursor: TransferStore.RecoveryCursor?
    @State private var loading = false
    @State private var loadError: String?
    @State private var invalid = 0
    @State private var request = 0
    @State private var confirmForget = false
    @State private var forgetTask: Task<Void, Never>?
    @State private var forgetError: String?

    private var available: [Receipt] { loadRecovery == nil ? receipts : recoveryRows }
    private var chosen: [Receipt] { available.filter { selected.contains($0.id) } }
    private var filtered: [Receipt] {
        query.isEmpty ? available : available.filter {
            $0.label.localizedCaseInsensitiveContains(query) || BackupSample.kind($0).contains(query)
        }
    }
    private var resultTitle: String {
        let count = outcomes.filter(\.passed).count
        return "通过 \(count) 项 · 失败 \(outcomes.count - count) 项 · 未完成 \(batch.count - outcomes.count) 项"
    }
    private var incomplete: [String] {
        batch.dropFirst(outcomes.count).map { row in
            "未完成 · " + (row.syntheticOnly ? "测试 · " : "") + row.label + " · 已停止抽样"
        }
    }
    private var report: String {
        let header = ["Lumina · 抽样恢复", started?.formatted() ?? "", resultTitle,
                      "仅核对所选备份副本和主媒体的解码结果，不授予清理资格。"]
        let results = outcomes.map { ($0.passed ? "通过 " : "失败 ") + $0.label + " · " + $0.detail }
        return (header + results + incomplete).joined(separator: "\n")
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                samples
                actions
            }
            .navigationTitle(loadRecovery == nil ? String(localized: "抽样恢复备份") : String(localized: "抽样检查释放前的备份"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("完成") { dismiss() }.disabled(job != nil || forgetTask != nil)
                }
            }
            .interactiveDismissDisabled(job != nil || forgetTask != nil)
        }
        .onDisappear { stop(); forgetTask?.cancel() }
        .onChange(of: phase) {
            if phase == .background {
                stop()
                if loadRecovery != nil { dismiss() }
            }
        }
        .task(id: request) {
            guard let loadRecovery else { return }
            loading = true
            loadError = nil
            defer { loading = false }
            do {
                let page = try await loadRecovery(cursor)
                try Task.checkCancellation()
                recoveryRows.append(contentsOf: page.receipts)
                cursor = page.cursor
                invalid += page.invalid
            } catch {
                if !Task.isCancelled { loadError = TransferRules.connectionError(error) }
            }
        }
    }

    // Keep the action bar outside the scrollable hit area. At accessibility
    // sizes a receipt can otherwise appear tappable underneath the button.
    private var samples: some View {
        List {
            if started != nil {
                Section {
                    Text(resultTitle).font(.headline).accessibilityIdentifier("sample.summary")
                    if job != nil {
                        ProgressView(value: Double(outcomes.count), total: Double(batch.count))
                        if outcomes.count < batch.count {
                            Text(stopping ? "正在停止…" : "正在核对 " + batch[outcomes.count].label)
                        }
                    }
                    ForEach(outcomes) { item in
                        Label {
                            VStack(alignment: .leading, spacing: 5) {
                                Text(item.label)
                                Text((item.passed ? "通过 · " : "失败 · ") + item.detail).font(.footnote).foregroundStyle(.secondary)
                            }
                        } icon: {
                            Image(systemName: item.passed ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                                .foregroundStyle(item.passed ? .green : .orange)
                        }
                    }
                    if job == nil {
                        ForEach(Array(incomplete.enumerated()), id: \.offset) { _, reason in
                            Text(reason).font(.footnote).foregroundStyle(.secondary)
                        }
                        ShareLink(item: report) { Label("分享报告（含文件名）", systemImage: "square.and.arrow.up") }
                    }
                } header: { Text("本次抽样报告") }
            }
            if job == nil {
                Section {
                    if loadRecovery != nil {
                        Text("这里只显示当前目标在系统确认释放前保存的回执，包括随后取消的操作。清除增量缓存会保留这些记录。")
                    }
                    Text("每次最多选 \(BackupSample.limit) 项。只从独立副本读回到临时目录，检查资源摘要、照片解码、视频播放与实况配对。检查后移除临时文件。")
                    Text("不写入照片图库，不改变回执和清理资格。旧回执可能需要原设备上的接收器主令牌。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                choices.disabled(forgetTask != nil)
            }
        }
        // A new run replaces the selection list with its report, starting at the top.
        .id(started)
        .scrollDismissesKeyboard(.immediately)
    }

    private var actions: some View {
        VStack(spacing: 8) {
            if job != nil {
                Button("停止抽样", role: .cancel) { stop() }.disabled(stopping).buttonStyle(.bordered)
            } else {
                let bytes = chosen.flatMap(\.parts).reduce(Int64(0)) { $0 + Int64($1.bytes) }
                Text("已选 \(selected.count) / \(BackupSample.limit) 项 · 预计下载 \(formatByteSize(bytes))")
                    .font(.footnote).foregroundStyle(.secondary)
                    .accessibilityIdentifier("sample.chosen")
                Button {
                    start()
                } label: {
                    Label("开始抽样恢复", systemImage: "arrow.down.doc").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent).disabled(chosen.isEmpty || loading || forgetTask != nil)
                .accessibilityIdentifier("sample.start")
                if forgetRecovery != nil, !chosen.isEmpty {
                    if let forgetError { Text(forgetError).font(.footnote).foregroundStyle(.orange) }
                    Button("移除所选恢复回执", role: .destructive) { confirmForget = true }
                        .disabled(loading || forgetTask != nil)
                        .confirmationDialog("移除所选恢复回执？", isPresented: $confirmForget, titleVisibility: .visible) {
                            Button("仅移除本机回执", role: .destructive) { forgetSelection() }
                        } message: {
                            let labels = chosen.map(\.label).joined(separator: "\n")
                            Text(String(localized: "NAS 原件和独立备份不受影响。移除后将无法使用这些回执抽样检查，操作无法撤销。") + "\n" + labels)
                        }
                }
            }
        }
        .padding().frame(maxWidth: .infinity).background(.regularMaterial)
    }

    private var choices: some View {
        Section("从当前回执中选择") {
            TextField("搜索文件名、照片、视频或实况", text: $query)
                .autocorrectionDisabled().onChange(of: query) { limit = 40 }
            let rows = filtered
            if rows.isEmpty && !loading && loadError == nil {
                if loadRecovery == nil {
                    Text("没有匹配的回执。可返回读取更多历史回执。").foregroundStyle(.secondary)
                } else {
                    Text("已读取的恢复回执中没有匹配项。").foregroundStyle(.secondary)
                }
            }
            ForEach(rows.prefix(limit)) { row in
                let enabled = BackupSample.eligible(row)
                let checked = selected.contains(row.id)
                Button {
                    if checked { selected.remove(row.id) } else { selected.insert(row.id) }
                } label: {
                    HStack {
                        Image(systemName: checked ? "checkmark.circle.fill" : "circle")
                        VStack(alignment: .leading, spacing: 4) {
                            Text(row.label).foregroundStyle(.primary)
                            Text(enabled ? "\(BackupSample.kind(row)) · \(formatByteSize(Int64(row.totalBytes)))" : "清单不完整，需重新备份")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                        if row.syntheticOnly { Text("测试").font(.caption) }
                    }
                }
                .accessibilityAddTraits(checked ? .isSelected : [])
                .disabled(!enabled || (!checked && selected.count >= BackupSample.limit))
                .accessibilityIdentifier("sample.row." + row.id)
            }
            if rows.count > limit { Button("显示更多回执") { limit += 40 } }
            if invalid > 0 { Text("已跳过 \(invalid) 条损坏的恢复回执。").foregroundStyle(.orange) }
            if loading {
                ProgressView("正在读取恢复回执…")
            } else if let loadError {
                Text(loadError).foregroundStyle(.orange)
                Button("重试读取恢复回执") { request += 1 }
            } else if cursor != nil {
                Button("读取更多恢复回执") { request += 1 }
            }
        }
    }

    private func stop() {
        guard let job else { return }
        stopping = true
        job.cancel()
    }

    private func forgetSelection() {
        guard let forgetRecovery, !loading, job == nil, forgetTask == nil, !selected.isEmpty else { return }
        let handles = selected
        forgetError = nil
        forgetTask = Task {
            defer { forgetTask = nil }
            do {
                try await forgetRecovery(handles)
                recoveryRows.removeAll { handles.contains($0.id) }
                selected.removeAll()
                started = nil
                batch = []
                outcomes = []
            } catch {
                forgetError = TransferRules.connectionError(error, fallback: String(localized: "无法移除所选回执，请重新打开后重试。"))
            }
        }
    }

    private func start() {
        guard job == nil, !loading, forgetTask == nil, !chosen.isEmpty, chosen.count <= BackupSample.limit else { return }
        batch = chosen
        outcomes = []
        started = Date()
        stopping = false
        let date = started ?? Date()
        BackupSampleSummary(date: date, selected: batch.count, completed: 0, passed: 0).save(for: batch)
        job = Task {
            defer { stopping = false; job = nil }
            for receipt in batch {
                if Task.isCancelled { break }
                let label = (receipt.syntheticOnly ? "测试 · " : "") + receipt.label
                do {
                    let detail = try await restore(receipt)
                    try Task.checkCancellation()
                    outcomes.append(.init(id: receipt.id, label: label, passed: true, detail: detail))
                } catch {
                    if Task.isCancelled { break }
                    let detail = error is BackupSample.Issue || error is TransferError
                        ? error.localizedDescription
                        : TransferRules.connectionError(error, fallback: String(localized: "无法完成读回，请检查网络、临时空间和备份卷。"))
                    outcomes.append(.init(id: receipt.id, label: label, passed: false, detail: detail))
                }
                BackupSampleSummary(date: date, selected: batch.count, completed: outcomes.count,
                                    passed: outcomes.filter(\.passed).count).save(for: batch)
            }
        }
    }
}
