import SwiftUI

struct TriageSyncSheet: View {
    private enum Action: String, Identifiable {
        case upload = "将本机进度写入 NAS", resume = "从 NAS 接续", remove = "清除 NAS 进度"
        var id: String { rawValue }
    }

    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let api: GalleryAPI
    let deck: TriageDeck
    let position: TriagePosition?
    let resume: (ResumedTriage, Int) -> Void
    @AppStorage private var enabled: Bool
    @State private var exchange: TriageExchange?
    @State private var working = false
    @State private var reading: Task<Void, Never>?
    @State private var message: String?
    @State private var progress = ""
    @State private var confirm: Action?

    init(api: GalleryAPI, deck: TriageDeck, position: TriagePosition?,
         resume: @escaping (ResumedTriage, Int) -> Void) {
        self.api = api
        self.deck = deck
        self.position = position
        self.resume = resume
        _enabled = AppStorage(wrappedValue: false, "sync.picks." + api.session.scope.uuidString)
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Toggle("同步挑片草稿", isOn: $enabled).accessibilityIdentifier("triage.sync")
                } footer: {
                    Text("开启后可手动读写此账号的一份进度。只同步 NAS 原件的编号、版本和挑片标记，不上传本机照片、相册名称或搜索词。关闭后已有 NAS 进度仍保留。")
                }
                if let message { Text(message).font(.footnote) }
                if enabled {
                    if working { ProgressView(progress) }
                    if let exchange {
                        remote(exchange)
                        if let position {
                            let count = deck.items.lazy.filter { $0.remote != nil }.count
                            Section {
                                LabeledContent("本机进度", value: "\(position.marks.count) / \(position.count)")
                                Button("将本机进度写入 NAS") { confirm = .upload }.disabled(count == 0 || count > 100_000)
                            } footer: { Text("范围内含 \(count) 项 NAS 原件，最多同步 10 万项。本机独有项目保留在本机。") }
                        }
                    }
                    Button("重新读取 NAS 进度") { read(nil) }
                }
            }
            .disabled(working)
            .navigationTitle("跨设备接续").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if let reading {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("停止读取") { reading.cancel() }.accessibilityIdentifier("triage.stopRead")
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { dismiss() }.disabled(working)
                }
            }
            .confirmationDialog(confirm?.rawValue ?? "", isPresented: Binding(
                get: { confirm != nil }, set: { if !$0 { confirm = nil } }
            ), titleVisibility: .visible, presenting: confirm) { action in
                Button(action == .resume ? "确认接续" : action.rawValue, role: action == .remove ? .destructive : nil) {
                    if action == .resume { read(action) }
                    else { Task { await perform(action) } }
                }
            } message: { action in
                switch action {
                case .upload: Text("这会替换此账号在 NAS 上的挑片草稿，不会执行收藏或删除。")
                case .resume: Text("将用 NAS 进度替换本机这一份草稿，包括仅在本机的挑片标记。原件不会改变。")
                case .remove: Text("只清除 NAS 上的挑片草稿。其他设备已保存的进度不受影响。")
                }
            }
        }
        .interactiveDismissDisabled(working)
        .task(id: enabled) {
            exchange = nil
            message = nil
            if enabled { read(nil) }
        }
        .onDisappear { reading?.cancel() }
        .onChange(of: store.visibleScope) { dismiss() }
    }

    @ViewBuilder private func remote(_ state: TriageExchange) -> some View {
        Section("NAS 进度") {
            if state.summary != nil || state.draft != nil {
                if let summary = state.summary {
                    LabeledContent("上次同步时已浏览", value: "\(summary.viewed) / \(summary.count)")
                } else if let draft = state.draft {
                    LabeledContent("已浏览", value: "\(draft.marks.count) / \(draft.ids.count)")
                }
                if let saved = state.savedAt {
                    LabeledContent("上次更新", value: Date(timeIntervalSince1970: saved / 1000).formatted())
                }
                Button("从 NAS 接续") { confirm = .resume }.accessibilityIdentifier("triage.pull")
            } else { Text("暂无可接续的项目").foregroundStyle(.secondary) }
            if state.removed > 0 { Text("已排除 \(state.removed) 项已变更或不可见的原件。").font(.footnote) }
            if state.revision != nil { Button("清除 NAS 进度", role: .destructive) { confirm = .remove } }
        }
    }

    // Only reads are cancellable. Writes must return the new revision
    // before another client can safely replace or remove the draft.
    private func read(_ action: Action?) {
        guard reading == nil, !working else { return }
        reading = Task {
            defer { reading = nil }
            await perform(action)
        }
    }

    private func perform(_ action: Action?) async {
        guard enabled, api.session.scope == store.visibleScope, !working else { return }
        working = true
        defer { working = false }
        message = nil
        progress = "正在核对 NAS 进度…"
        do {
            switch action {
            case nil:
                let summary = try await api.readTriage(summaryOnly: true)
                try Task.checkCancellation()
                exchange = summary
            case .resume:
                guard let revision = exchange?.revision else { return }
                let latest = try await api.readTriage()
                try Task.checkCancellation()
                guard latest.revision == revision else {
                    exchange = latest
                    message = "NAS 进度已变化，请重新确认要接续的版本。"
                    return
                }
                guard let draft = latest.draft else {
                    exchange = latest
                    message = "之前的原件均已失效或不可访问，本机进度已保留。"
                    return
                }
                let current = try await api.draftItems(draft.ids) { done, total in
                    progress = "复查原件 · \(done) / \(total)"
                }
                let session = try draft.restore(current)
                try Task.checkCancellation()
                guard api.session.scope == store.visibleScope, !session.deck.items.isEmpty else { throw GalleryError.mismatch }
                resume(session, latest.removed)
                dismiss()
            case .upload:
                guard let position, let exchange else { return }
                let snapshot = try TriageSnapshot(deck: deck, position: position)
                self.exchange = try await api.saveTriage(snapshot, replacing: exchange.revision)
                message = "已同步 \(snapshot.ids.count) 项的挑片进度。"
            case .remove:
                guard let revision = exchange?.revision else { return }
                exchange = try await api.saveTriage(nil, replacing: revision)
                message = "已清除 NAS 进度。"
            }
        } catch let error where error.luminaStatusCode == 404 {
            message = "请先更新 NAS 相册服务，再使用跨设备接续。"
        } catch {
            if Task.isCancelled {
                message = "已停止读取，保留本机进度。"
                return
            }
            message = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }
}
