import AVFoundation
import Network
import SwiftUI

@MainActor @Observable
final class LANPhotoBrowser {
    struct DiscoveredServer: Identifiable, Equatable {
        let id: String
        let name: String
        let address: String
    }

    private(set) var servers = [DiscoveredServer]()
    private(set) var scanning = false
    private var browser: NWBrowser?
    private var resolvers = [String: NetService]()
    private var delegates = [String: ResolverDelegate]()

    // Only immutable value snapshots cross to the browser's main actor, never the NetService.
    private final class ResolverDelegate: NSObject, NetServiceDelegate, Sendable {
        let onResolve: @Sendable (String, String, Int) -> Void
        init(onResolve: @escaping @Sendable (String, String, Int) -> Void) { self.onResolve = onResolve }
        func netServiceDidResolveAddress(_ sender: NetService) {
            guard let host = sender.hostName?.trimmingCharacters(in: CharacterSet(charactersIn: ".")),
                  !host.isEmpty, sender.port > 0 else { return }
            onResolve(sender.name, host, sender.port)
        }
    }

    func start() {
        stop()
        scanning = true
        let params = NWParameters()
        params.includePeerToPeer = false
        let bonjour = NWBrowser(for: .bonjourWithTXTRecord(type: "_https._tcp", domain: "local."), using: params)
        bonjour.browseResultsChangedHandler = { [weak self] results, _ in
            var matches = [(name: String, type: String, domain: String)]()
            for result in results {
                guard case .service(let name, let type, let domain, _) = result.endpoint else { continue }
                var isLumina = name.localizedCaseInsensitiveContains("lumina") || name.contains("相册")
                if case .bonjour(let record) = result.metadata,
                   let entry = record.getEntry(for: "app"),
                   case .string(let val) = entry, val == "lumina-photo" {
                    isLumina = true
                }
                if isLumina { matches.append((name, type, domain)) }
            }
            Task { @MainActor [weak self] in
                self?.resolve(matches)
            }
        }
        bonjour.stateUpdateHandler = { [weak self] state in
            if case .failed = state {
                Task { @MainActor [weak self] in self?.scanning = false }
            }
        }
        browser = bonjour
        bonjour.start(queue: DispatchQueue(label: "Lumina.lan.discovery"))
    }

    func stop() {
        browser?.cancel()
        browser = nil
        for service in resolvers.values { service.stop() }
        resolvers.removeAll()
        delegates.removeAll()
        scanning = false
    }

    private func resolve(_ matches: [(name: String, type: String, domain: String)]) {
        let keys = Set(matches.map { "\($0.name)|\($0.domain)" })
        servers.removeAll { !keys.contains($0.id) }
        for (key, service) in resolvers where !keys.contains(key) {
            service.stop()
            resolvers.removeValue(forKey: key)
            delegates.removeValue(forKey: key)
        }
        for match in matches {
            let key = "\(match.name)|\(match.domain)"
            guard resolvers[key] == nil else { continue }
            let service = NetService(domain: match.domain, type: match.type, name: match.name)
            let delegate = ResolverDelegate { [weak self] name, host, port in
                let suffix = port == 443 ? "" : ":\(port)"
                let origin = "https://\(host)\(suffix)"
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    let item = DiscoveredServer(id: key, name: name, address: origin)
                    if let idx = self.servers.firstIndex(where: { $0.id == key }) {
                        self.servers[idx] = item
                    } else {
                        self.servers.append(item)
                    }
                }
            }
            service.delegate = delegate
            resolvers[key] = service
            delegates[key] = delegate
            service.resolve(withTimeout: 6)
        }
    }
}

struct HTTPSHelp: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("连接需要 HTTPS", systemImage: "lock.shield").font(.headline)
            Text("1. 让手机和 NAS 加入同一 Tailscale 网络，为相册或接收端配置 HTTPS。")
            Text("2. 若使用自建证书，先向管理员核对根证书指纹。安装后在「设置 → 通用 → 关于本机 → 证书信任设置」中仅信任已核实的根证书。")
            Text("3. 用 Safari 打开与证书匹配的 HTTPS 域名，确认没有证书警告后重新扫码或输入地址。")
        }.font(.footnote).fixedSize(horizontal: false, vertical: true)
    }
}

struct NetworkSettingsButton: View {
    @Environment(\.openURL) private var openURL
    var body: some View {
        Button("打开本应用设置", systemImage: "gearshape") {
            if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
        }.buttonStyle(.borderless)
    }
}

struct NASManager: View {
    var suggestedAddress = ""
    private struct Receiver: Identifiable {
        let id = UUID()
        let payload: PairingPayload
    }
    @State private var receiverToPair: Receiver?
    @State private var scanned: PairingPayload?
    @Environment(GalleryStore.self) private var store
    @State private var address = ""
    @State private var username = ""
    @State private var passcode = ""
    @State private var forgetting: GallerySession?
    @State private var changing: GallerySession?
    @State private var scanningQR = false
    @State private var openControlCenter = false
    @State private var discovery = LANPhotoBrowser()
    @AppStorage(CredentialStore.endpointKey) private var receiver = ""
    @AppStorage("gallery.address") private var currentAddress = ""

    var body: some View {
        ScrollViewReader { proxy in
            devices.onChange(of: store.visibleScope) { _, _ in
                if let api = store.api { currentAddress = api.session.origin.absoluteString }
                proxy.scrollTo("nas.summary", anchor: .top)
            }
            .sheet(isPresented: $scanningQR, onDismiss: {
                if let scanned { receiverToPair = Receiver(payload: scanned); self.scanned = nil }
            }) {
                QRPairingSheet(onGallery: { address = $0; passcode = "" }, onPaired: { scanned = $0 })
            }
            .sheet(item: $receiverToPair) { receiver in
                TransferView(startAt: .home, confirmedPair: receiver.payload)
            }
            .navigationDestination(isPresented: $openControlCenter) {
                NASControlCenterView()
            }
            .onAppear { discovery.start() }
            .onDisappear { discovery.stop() }
        }
    }

    private var devices: some View {
        List {
            Section { ConnectionSummary().id("nas.summary") }
            if !store.profiles.sessions.isEmpty {
                Section {
                    ForEach(store.profiles.sessions, id: \.scope) { session in
                        NASDevice(
                            session: session,
                            forget: { forgetting = session },
                            change: { changing = session },
                            openControl: { openControlCenter = true }
                        )
                    }
                } header: { Text("已登录的设备") } footer: {
                    Text("切换时保留各自的下载队列和离线相册。退出会移除该账号的离线内容、最近记录和账号草稿，纯本机草稿保留。")
                }
            }
            if !discovery.servers.isEmpty {
                Section("局域网发现的 Lumina 相册") {
                    ForEach(discovery.servers) { item in
                        Button {
                            address = item.address
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(item.name).font(.headline).foregroundStyle(.primary)
                                    Text(item.address).font(.caption).foregroundStyle(.secondary)
                                }
                                Spacer()
                                Text("填入").font(.subheadline.weight(.medium))
                            }
                        }
                    }
                }
            }
            Section {
                HStack(spacing: 8) {
                    TextField("https://photos.example.com", text: $address)
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                    Button { scanningQR = true } label: {
                        Image(systemName: "qrcode.viewfinder").font(.title3)
                    }.buttonStyle(.borderless).accessibilityLabel("扫码连接相册或备份接收端")
                }
                if address.isEmpty, let receiverOrigin = GallerySession.parseScannedOrigin(receiver) {
                    Button("使用已配对主机：\(receiverOrigin)", systemImage: "arrow.turn.down.right") {
                        address = receiverOrigin
                    }.font(.footnote)
                }
                if address.trimmingCharacters(in: .whitespaces).lowercased().hasPrefix("http:") { HTTPSHelp() }
                TextField("相册账号", text: $username)
                    .textInputAutocapitalization(.never).autocorrectionDisabled().textContentType(.username)
                SecureField("相册密码", text: $passcode).textContentType(.password)
                Button {
                    let password = passcode
                    passcode = ""
                    Task {
                        await store.login(address: address, username: username, passcode: password)
                        if store.message == nil { address = ""; username = "" }
                    }
                } label: {
                    if store.signingIn { ProgressView() } else { Label("登录并切换", systemImage: "plus.circle") }
                }.disabled(address.isEmpty || passcode.isEmpty || store.signingIn)
                if let message = store.message {
                    Text(message).font(.footnote).foregroundStyle(.secondary)
                    if TransferRules.isPermissionHint(message) { NetworkSettingsButton() }
                }
            } header: { Text(store.api == nil ? "登录 NAS 相册" : "添加 NAS") } footer: {
                Text("支持手动输入 HTTPS 地址、扫描网页端二维码，或从上方局域网自动发现列表点选。切换相册不会变更「备份」中配对的接收端。")
            }
        }
        .navigationTitle("连接 NAS")
        .onAppear { if address.isEmpty { address = suggestedAddress.isEmpty && store.api == nil ? currentAddress : suggestedAddress } }
        .alert("切换浏览的图库？",
            isPresented: Binding(get: { changing != nil }, set: { if !$0 { changing = nil } }),
            presenting: changing) { session in
            Button("浏览 \(session.displayName)") { Task { await store.selectProfile(session) } }
            Button("取消", role: .cancel) {}
        } message: { session in
            Text("切换到 \(session.origin.absoluteString)，备份接收端保持不变（\(ConnectionSummary.destination(receiver))）。")
        }
        .confirmationDialog("退出并移除该账号的离线内容、最近记录和账号草稿？纯本机草稿保留。",
            isPresented: Binding(get: { forgetting != nil }, set: { if !$0 { forgetting = nil } }),
            titleVisibility: .visible, presenting: forgetting) { session in
            Button("退出 \(session.displayName)", role: .destructive) { Task { await store.forget(session) } }
        } message: { session in Text(session.origin.absoluteString) }
    }
}

private struct NASDevice: View {
    private struct Info: Decodable {
        struct Stats: Decodable { let totalMedia: Int, totalBytes: Int64 }
        let version: String, diskLevel: String, stats: Stats
    }
    private struct Capacity: Decodable { let total: Int64?, free: Int64? }
    @Environment(GalleryStore.self) private var store
    @Environment(\.colorScheme) private var scheme
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.dynamicTypeSize) private var typeSize
    let session: GallerySession
    let forget: () -> Void
    let change: () -> Void
    let openControl: () -> Void
    @State private var info: Info?
    @State private var capacity: Capacity?
    @State private var diagnostic: String?
    @State private var checking = false
    @State private var editingAlternate = false
    @State private var alternateDraft = ""
    @State private var alternateError: String?
    @State private var savingAlternate = false
    private var current: Bool { store.visibleScope == session.scope }
    private var last: Date? {
        store.lastLibraryUpdate[session.scope] ?? UserDefaults.standard.object(forKey: "library.update." + session.scope.uuidString) as? Date
    }
    private func size(_ n: Int64) -> String { ByteCountFormatter.string(fromByteCount: n, countStyle: .file) }
    private var activeRouteLabel: String? {
        guard session.alternateOrigin != nil else { return nil }
        return GallerySession.isLocalOrigin(session.effectiveOrigin) ? "局域网直连" : "外网回落"
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Image(systemName: "externaldrive.fill").foregroundStyle(.tint)
                Text(session.displayName).font(.headline)
                if let route = activeRouteLabel, current {
                    let isLocal = GallerySession.isLocalOrigin(session.effectiveOrigin)
                    let routeColor: Color = isLocal ? .green : GalleryPalette.accent(scheme, contrast: contrast)
                    Text(route)
                        .font(.caption2.weight(.semibold))
                        .padding(.horizontal, 6).padding(.vertical, 2)
                        .background(routeColor.opacity(0.15), in: Capsule())
                        .foregroundStyle(routeColor)
                }
                Spacer()
                if current { Label("当前", systemImage: "checkmark.circle.fill").foregroundStyle(.tint) }
            }
            Text(session.origin.absoluteString).font(.subheadline).foregroundStyle(.secondary)
            if let alt = session.alternateOrigin {
                LabeledContent("备用地址", value: alt.absoluteString).font(.footnote)
                if session.isUsingAlternateOrigin {
                    LabeledContent("当前线路", value: session.effectiveOrigin.absoluteString).font(.footnote)
                }
            }
            LabeledContent("最近刷新图库", value: last?.formatted(date: .abbreviated, time: .shortened) ?? "尚未刷新")
            let sync = UserDefaults.standard.object(forKey: "sync.last." + session.scope.uuidString) as? Date
            LabeledContent("最近跨设备同步", value: sync?.formatted(date: .abbreviated, time: .shortened) ?? "尚未同步")
            if !session.isLocked, let info {
                LabeledContent("图库 · \(info.stats.totalMedia) 项", value: size(info.stats.totalBytes))
                if let total = capacity?.total, let free = capacity?.free, total > 0 {
                    ProgressView(value: Double(max(0, total - free)), total: Double(total)).tint(.teal)
                    LabeledContent("NAS 数据卷可用", value: "\(size(free)) / \(size(total))")
                } else { Text("当前服务未返回数据卷容量。").foregroundStyle(.secondary) }
                if ["blocked","warning"].contains(info.diskLevel) {
                    Label(info.diskLevel == "blocked" ? "空间不足，写入已暂停" : "存储空间偏低", systemImage: "exclamationmark.triangle")
                        .foregroundStyle(.orange)
                }
            }
            ExpiryNotice(session: session)
            if let diagnostic { Text(diagnostic).font(.footnote).foregroundStyle(.secondary) }
            if checking { ProgressView("检查 HTTPS 连接与账号…") }
            let actions = typeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10)) : AnyLayout(HStackLayout())
            actions {
                if !current && !session.isLocked { Button("切换", action: change) }
                if current {
                    Button("控制台", action: openControl)
                }
                if !session.isLocked {
                    Button(session.alternateOrigin == nil ? "备用地址" : "内/外网地址") {
                        alternateDraft = session.alternateOrigin?.absoluteString ?? ""
                        alternateError = nil
                        editingAlternate = true
                    }
                }
                if !session.isLocked { Button("连接诊断") { Task { await check() } } }
                if !typeSize.isAccessibilitySize { Spacer() }
                Button("退出", role: .destructive, action: forget).tint(.red)
            }.buttonStyle(.bordered).disabled(store.signingIn || checking)
        }
        .font(.subheadline).padding(.vertical, 5)
        .task(id: current ? session.expires : nil) { if current { await check() } }
        .sheet(isPresented: $editingAlternate) {
            NavigationStack {
                Form {
                    Section {
                        LabeledContent("主地址", value: session.origin.absoluteString)
                        TextField("https://nas.local 或外网 HTTPS 地址", text: $alternateDraft)
                            .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                        if alternateDraft.trimmingCharacters(in: .whitespaces).lowercased().hasPrefix("http:") {
                            HTTPSHelp()
                        }
                    } header: {
                        Text("内网 / 外网双地址自动切换")
                    } footer: {
                        Text("配置同一台 NAS 的备用 HTTPS 地址后，回家自动优先走局域网直连，外出自动切换外网；离线相册、缓存与草稿保持同一账号范围不分裂。留空保存即可清除备用地址。")
                    }
                    if let alternateError {
                        Text(alternateError).font(.footnote).foregroundStyle(.red)
                    }
                }
                .navigationTitle("备用地址")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("取消") { editingAlternate = false }.disabled(savingAlternate)
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("保存") {
                            savingAlternate = true
                            alternateError = nil
                            let value = alternateDraft
                            Task {
                                defer { savingAlternate = false }
                                do {
                                    try await store.updateAlternateOrigin(value, for: session)
                                    editingAlternate = false
                                } catch {
                                    alternateError = error.localizedDescription
                                }
                            }
                        }.disabled(savingAlternate)
                    }
                }
            }
        }
    }

    private func check() async {
        guard !checking else { return }
        checking = true
        info = nil
        capacity = nil
        diagnostic = nil
        defer { checking = false }
        let api = GalleryAPI(session: session)
        let start = ProcessInfo.processInfo.systemUptime
        do {
            let status: Info = try await api.get("system/info")
            try Task.checkCancellation()
            let elapsed = Int((ProcessInfo.processInfo.systemUptime - start) * 1000)
            info = status
            diagnostic = "连接正常 · \(elapsed) 毫秒 · Lumina \(status.version)"
            capacity = try? await api.get("mobile/capacity")
        } catch let error where session.invalidated(by: error) {
            diagnostic = "此登录已过期，请重新登录。"
            await store.forget(session, expired: true)
        } catch let error as URLError {
            switch error.code {
            case .cannotFindHost, .dnsLookupFailed: diagnostic = "无法解析地址，请核对主机名或 DNS。"
            case .serverCertificateUntrusted, .serverCertificateHasBadDate, .secureConnectionFailed:
                diagnostic = "HTTPS 证书验证失败，请检查 NAS 证书与域名。"
            case .notConnectedToInternet: diagnostic = "当前设备没有网络连接。"
            default: diagnostic = "请检查网络和 NAS 服务。\(error.localizedDescription)"
            }
        } catch { if !Task.isCancelled { diagnostic = error.localizedDescription } }
    }
}
