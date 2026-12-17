import SwiftUI

struct VaultHealth: View {
    @Environment(\.scenePhase) private var phase
    @Environment(\.dismiss) private var dismiss
    let saved: String
    @State private var code = ""
    @State private var choosing = false
    @State private var report: VaultArchive.Audit?
    @State private var issue: String?
    @State private var job: Task<Void, Never>?

    var body: some View {
        NavigationStack {
            Form {
                Section("当前私密相册") { Text(saved) }
                Section {
                    SecureField("输入或粘贴恢复码", text: $code)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .disabled(job != nil).accessibilityIdentifier("vault.check.code")
                    Button("选择加密备份并体检", systemImage: "doc.badge.magnifyingglass") {
                        report = nil
                        issue = nil
                        choosing = true
                    }
                    .disabled(code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || job != nil)
                    .accessibilityIdentifier("vault.check.file")
                } footer: {
                    Text("选择与恢复码配套的 .lumina 文件。体检只在本机读取和验证，不导入、不替换相册，也不保存恢复码。")
                }
                if job != nil { ProgressView("逐块验证加密内容…") }
                if let issue {
                    Section("体检未通过") { Label(issue, systemImage: "exclamationmark.triangle") }
                }
                if let report {
                    Section {
                        Label("恢复码匹配，备份完整", systemImage: "checkmark.shield.fill").foregroundStyle(.tint)
                            .accessibilityIdentifier("vault.check.passed")
                        LabeledContent("备份相册", value: report.title)
                        LabeledContent("照片", value: "\(report.photos) 张")
                        LabeledContent("视频", value: "\(report.movies) 个")
                        LabeledContent("内容大小", value: formatByteSize(report.bytes))
                    } header: { Text("可恢复性检查") } footer: {
                        Text("已验证全部内容和结束标记。未写入设备或测试媒体播放，实际恢复还需要可用空间。")
                    }
                }
            }
            .navigationTitle("私密备份体检").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(job == nil ? "关闭" : "取消检查") { clear(); dismiss() }
                }
            }
            .onChange(of: code) { if !code.isEmpty { report = nil; issue = nil } }
            .fileImporter(isPresented: $choosing, allowedContentTypes: [.data]) { result in
                do { verify(try result.get()) }
                catch { if (error as? CocoaError)?.code != .userCancelled { issue = "无法打开文件，请重新选择。" } }
            }
            .privacySensitive()
            .overlay { if phase != .active { Color(uiColor: .systemBackground).ignoresSafeArea() } }
            .onChange(of: phase) { _, new in if new == .background { clear(); dismiss() } }
            .onDisappear { clear() }
        }
    }

    private func clear() {
        job?.cancel()
        code = ""
        report = nil
        issue = nil
    }

    private func verify(_ url: URL) {
        guard job == nil else { return }
        let recovery = code
        code = ""
        report = nil
        issue = nil
        job = Task {
            defer { job = nil }
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            do {
                let task = Task.detached(priority: .userInitiated) { try VaultArchive.verify(url, code: recovery) }
                let audit = try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
                try Task.checkCancellation()
                report = audit
            } catch {
                guard !Task.isCancelled else { return }
                if case VaultFailure.code = error { issue = VaultFailure.code.localizedDescription }
                else if error is CocoaError { issue = "读取失败，请先确认文件已下载且可以访问。" }
                else { issue = "恢复码不匹配或文件不完整。请核对恢复码和备份文件后重试。未导入任何内容。" }
            }
        }
    }
}
