import SwiftUI

struct ConnectionSummary: View {
    @Environment(GalleryStore.self) private var store
    @AppStorage(CredentialStore.endpointKey) private var receiver = ""
    /// 「我的」 shows the receiver in its own backup section right above.
    var showsReceiver = true
    static func destination(_ endpoint: String) -> String {
        guard let url = URL(string: endpoint), let name = url.host, !name.isEmpty else { return "尚未配对" }
        return name + (url.port.map { ":\($0)" } ?? "")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label {
                if let session = store.api?.session {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("正在浏览 · \(session.displayName)").font(.headline)
                        Text(Self.destination(session.origin.absoluteString)).font(.subheadline).foregroundStyle(.secondary)
                    }
                } else {
                    Text("正在浏览 · 本机图库").font(.headline)
                }
            } icon: { Image(systemName: "photo.stack").foregroundStyle(.tint) }
            .accessibilityElement(children: .combine)
            if showsReceiver {
                Label("备份接收端 · \(Self.destination(receiver))", systemImage: "externaldrive.badge.icloud")
                    .font(.subheadline).foregroundStyle(.secondary)
            }
        }.padding(.vertical, 4)
    }
}

struct ExpiryNotice: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.colorScheme) private var theme
    let session: GallerySession
    @State private var drafts: Int?
    @State private var draftIssue = false
    @State private var footprint: OfflineFootprint?
    @State private var renewing = false
    @State private var problem = false

    private var impact: String {
        guard let footprint else { return problem ? "暂时无法统计离线内容" : "正在统计离线内容…" }
        guard footprint.albums > 0 else { return "此账号暂无离线相册" }
        let size = ByteCountFormatter.string(fromByteCount: footprint.bytes, countStyle: .file)
        return "\(footprint.albums) 本离线相册 · \(footprint.count) 项 · \(size)"
    }

    var body: some View {
        Group {
            let soon = session.expires.timeIntervalSince(store.retentionDate) <= 24 * 3600
            if session.isLocked {
                VStack(alignment: .leading, spacing: 8) {
                    Label("已锁定，需重新验证身份", systemImage: "lock.fill")
                    Text("离线相册和草稿已保留。退出账号将清除这些资料。").font(.footnote)
                    Button("重新验证", systemImage: "person.badge.key") { renewing = true }
                        .buttonStyle(.bordered).disabled(store.signingIn)
                }
            } else {
                VStack(alignment: .leading, spacing: 5) {
                    let date = session.expires.formatted(date: .abbreviated, time: .shortened)
                    Label((soon ? "登录即将到期 · " : "登录有效至 ") + date,
                          systemImage: soon ? "exclamationmark.triangle" : "clock")
                        .foregroundStyle(soon ? (theme == .dark ? Color.orange : Color(red: 0.65, green: 0.29, blue: 0.03)) : Color.secondary)
                    Text(impact).fontWeight(.medium)
                    if let drafts, drafts > 0 {
                        Text("有 \(drafts) 份账号草稿。").fontWeight(.medium)
                    }
                    if draftIssue { Text("部分草稿无法读取，请在「探索」核对可用的编辑方案。").foregroundStyle(.orange) }
                    Text("到期后锁定，重新验证即可继续使用。退出账号会清除其离线资料。").foregroundStyle(.secondary)
                    Button("提前续期", systemImage: "arrow.clockwise.circle") { renewing = true }
                        .font(.subheadline.weight(.semibold)).buttonStyle(.bordered)
                        .disabled(store.signingIn || store.retentionDate >= session.expires)
                }.font(.footnote).fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .task(id: "\(session.scope)-\(store.offlineGeneration)-\(store.studioGeneration)") {
                    drafts = nil
                    problem = false
                    draftIssue = false
                    if let list = try? await StudioArchive.shared.movieList(session.scope), !Task.isCancelled {
                        drafts = list.items.filter { !$0.deviceOnly }.count
                        draftIssue = list.partial
                    } else if !Task.isCancelled { draftIssue = true }
                    do {
                        let summary = try await OfflineFiles.shared.footprint(session.scope)
                        if !Task.isCancelled { footprint = summary }
                    } catch { if !Task.isCancelled { footprint = nil; problem = true } }
                }
            }
        }
        .sheet(isPresented: $renewing) { RenewLogin(session: session, impact: impact) }
    }
}

private struct RenewLogin: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let session: GallerySession
    let impact: String
    @State private var password = ""
    @State private var issue: String?
    @State private var running = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    LabeledContent("账号", value: session.username ?? session.displayName)
                    LabeledContent("图库", value: ConnectionSummary.destination(session.origin.absoluteString))
                    LabeledContent("当前有效至", value: session.expires.formatted(date: .abbreviated, time: .shortened))
                    if !session.isLocked { Text(impact) }
                } footer: {
                    Text("请验证同一账号。续期成功后保留离线相册、下载任务和回忆草稿，不会切换备份接收端。")
                }
                Section {
                    SecureField("当前账号的访问口令", text: $password).textContentType(.password)
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .submitLabel(.go).onSubmit { verify() }
                    if let issue { Text(issue).foregroundStyle(.red).font(.callout) }
                    Button(action: verify) {
                        if running { ProgressView("正在验证账号和离线内容…") }
                        else { Text("验证并续期") }
                    }.disabled(password.isEmpty || running)
                }.disabled(running)
            }
            .navigationTitle(session.isLocked ? "重新验证" : "提前续期").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(running) } }
        }.interactiveDismissDisabled(running)
    }

    private func verify() {
        guard !password.isEmpty, !running else { return }
        let entered = password
        password = ""
        issue = nil
        running = true
        Task {
            defer { running = false }
            do { try await store.renew(session, passcode: entered); dismiss() }
            catch { issue = TransferRules.connectionError(error) }
        }
    }
}
