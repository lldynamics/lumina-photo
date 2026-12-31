import Photos
import SwiftUI

struct StarRatingControl: View {
    let rating: Int
    var disabled = false
    let onChange: (Int) -> Void

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 4) { stars; clear }
            VStack(alignment: .leading, spacing: 0) { stars; clear }
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .sensoryFeedback(.selection, trigger: rating)
    }

    private var stars: some View {
        HStack(spacing: 0) {
            ForEach(1...5, id: \.self) { star in
                Button {
                    onChange(rating == star ? 0 : star)
                } label: {
                    Image(systemName: star <= rating ? "star.fill" : "star")
                        .font(.title3)
                        .foregroundStyle(star <= rating ? .yellow : .secondary)
                        .minimumScaleFactor(0.5)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("\(star) 星")
                .accessibilityAddTraits(star <= rating ? .isSelected : [])
            }
        }
    }

    @ViewBuilder private var clear: some View {
        if rating > 0 {
            Button { onChange(0) } label: {
                Text("清除").font(.caption).foregroundStyle(.secondary)
                    .fixedSize()
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }.accessibilityLabel("清除评分")
        }
    }
}

struct PhotoNotesSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State var text: String
    let saving: Bool
    let onSave: (String) async -> String?
    @State private var issue: String?
    @State private var busy = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextEditor(text: $text)
                        .frame(minHeight: 130)
                } header: { Text("备注") } footer: {
                    Text("备注保存在 NAS 图库，并参与全文检索。清空后保存可删除备注。")
                }
                if let issue { Text(issue).foregroundStyle(.red).font(.footnote) }
                if busy || saving { ProgressView("正在保存…") }
            }
            .navigationTitle("编辑备注").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        busy = true
                        issue = nil
                        Task {
                            defer { busy = false }
                            if let err = await onSave(text.trimmingCharacters(in: .whitespacesAndNewlines)) {
                                issue = err
                            } else {
                                dismiss()
                            }
                        }
                    }.disabled(busy || saving)
                }
            }
        }
    }
}

enum EstimateSeason: String, CaseIterable, Identifiable {
    case none = ""
    case spring = "spring"
    case summer = "summer"
    case autumn = "autumn"
    case winter = "winter"
    var id: String { rawValue }
    var title: String {
        switch self {
        case .none: "不指定"
        case .spring: "春季"
        case .summer: "夏季"
        case .autumn: "秋季"
        case .winter: "冬季"
        }
    }
}

struct SingleDateEditorSheet: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicType
    let item: GalleryItem
    let initialEstimate: CaptureEstimate?
    let initialBasis: String?
    let onSaved: () -> Void

    @State private var mode = 0 // 0 = exact, 1 = historical estimate (NAS only)
    @State private var date: Date
    @State private var startYearText = ""
    @State private var endYearText = ""
    @State private var season: EstimateSeason = .none
    @State private var basis = ""
    @State private var clearEstimate = false
    @State private var busy = false
    @State private var issue: String?

    @State private var openingAccess: GalleryEditorAccess?
    private var actionAccess: GalleryAPI? {
        openingAccess?.forNewAction(store.api, relockID: store.relockID)
    }
    private var canNAS: Bool {
        item.remote != nil && !store.offline && store.api?.session.isReadOnly == false && store.api?.session.isLocked == false
    }
    private var canLocal: Bool { item.local != nil && store.canRead }

    init(item: GalleryItem, initialEstimate: CaptureEstimate?, initialBasis: String?, onSaved: @escaping () -> Void) {
        self.item = item
        self.initialEstimate = initialEstimate
        self.initialBasis = initialBasis
        self.onSaved = onSaved
        let base = item.date == .distantPast ? Date() : item.date
        _date = State(initialValue: base)
        if let est = initialEstimate {
            _mode = State(initialValue: 1)
            _startYearText = State(initialValue: est.startYear.map(String.init) ?? "")
            _endYearText = State(initialValue: est.endYear.map(String.init) ?? "")
            _season = State(initialValue: EstimateSeason(rawValue: est.season ?? "") ?? .none)
            _basis = State(initialValue: initialBasis ?? "")
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                if canNAS {
                    Picker("日期模式", selection: $mode) {
                        Text("精确拍摄时间").tag(0)
                        Text("老照片大致年代").tag(1)
                    }.pickerStyle(.segmented)
                }
                if mode == 0 || !canNAS {
                    Section {
                        DatePicker("拍摄时间", selection: $date, displayedComponents: [.date, .hourAndMinute])
                    } footer: {
                        if canLocal && canNAS {
                            Text("将同时更新系统相册与 NAS 图库的拍摄时间。")
                        } else if canLocal {
                            Text("将更新系统相册中该照片的拍摄时间。")
                        } else {
                            Text("将更新 NAS 图库中记录的拍摄时间。")
                        }
                    }
                } else {
                    Section {
                        Toggle("清除大致年代", isOn: $clearEstimate)
                        if !clearEstimate {
                            if dynamicType.isAccessibilitySize {
                                VStack(alignment: .leading, spacing: 8) {
                                    TextField("起始年份（如 1996）", text: $startYearText).keyboardType(.numberPad)
                                    TextField("结束年份（可选）", text: $endYearText).keyboardType(.numberPad)
                                }
                            } else {
                                HStack {
                                    TextField("起始年份（如 1996）", text: $startYearText).keyboardType(.numberPad)
                                    Text("–").foregroundStyle(.secondary)
                                    TextField("结束年份（可选）", text: $endYearText).keyboardType(.numberPad)
                                }
                            }
                            Picker("季节", selection: $season) {
                                ForEach(EstimateSeason.allCases) { Text($0.title).tag($0) }
                            }
                            TextField("判断依据（如相片背面字迹）", text: $basis)
                        }
                    } header: { Text("大致拍摄年代（NAS）") } footer: {
                        Text("可只填起始年份表示约某年，或填起止年份范围，也可仅选季节。")
                    }
                }
                if let issue { Text(issue).foregroundStyle(.red).font(.footnote) }
                if busy { ProgressView("正在更新拍摄时间…") }
            }
            .disabled(busy)
            .onAppear {
                if openingAccess == nil {
                    openingAccess = GalleryEditorAccess(api: store.api, relockID: store.relockID)
                }
            }
            .navigationTitle("调整拍摄时间").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        Task { [api = actionAccess] in await save(api: api) }
                    }.disabled(busy || (!canLocal && !canNAS))
                }
            }
            .interactiveDismissDisabled(busy)
        }
    }

    private func buildEstimate() throws -> HistoricalEstimatePayload? {
        if clearEstimate { return nil }
        return try HistoricalEstimatePayload.validated(
            startText: startYearText,
            endText: endYearText,
            season: season == .none ? nil : season.rawValue,
            basis: basis
        )
    }

    private func save(api: GalleryAPI?) async {
        guard !busy else { return }
        busy = true
        issue = nil
        defer { busy = false }
        let writeNAS = canNAS
        let writeLocal = canLocal && (!writeNAS || mode == 0)
        let chosen = date
        var nasSaved = false
        var localSaved = false
        func checkAccess() throws {
            try Task.checkCancellation()
            guard item.remote == nil || (api?.matchesAccess(store.api) == true && api?.session.isLocked == false
                                         && writeNAS == canNAS) else { throw GalleryError.expired }
        }
        func writableAsset(_ local: LocalPhoto) throws -> PHAsset {
            guard store.canRead, let asset = PHAsset.fetchAssets(withLocalIdentifiers: [local.id], options: nil).firstObject,
                  asset.canPerform(.properties) else { throw TransferError.permission }
            guard asset.modificationDate?.timeIntervalSince1970 == local.modified else { throw GalleryError.mismatch }
            return asset
        }
        do {
            try checkAccess()
            guard writeNAS || writeLocal else { throw GalleryError.access }
            if writeNAS, let remote = item.remote, let api {
                if writeLocal, let local = item.local { _ = try writableAsset(local) }
                let patch = mode == 0
                    ? MediaMetadataPatch(takenAt: chosen.ISO8601Format(), expectedSourceVersion: remote.sourceVersion)
                    : MediaMetadataPatch(estimatedDate: .some(try buildEstimate()), expectedSourceVersion: remote.sourceVersion)
                try await api.updateMetadata(remote.id, patch: patch)
                nasSaved = true
                try checkAccess()
            }
            if writeLocal, let local = item.local {
                let asset = try writableAsset(local)
                try await PHPhotoLibrary.shared().performChanges {
                    PHAssetChangeRequest(for: asset).creationDate = chosen
                }
                localSaved = true
                store.scheduleRefresh(work: TransferAutomation.shared.work)
                try checkAccess()
            }
            if nasSaved {
                await store.refreshRemote()
                try checkAccess()
            }
            onSaved()
            dismiss()
        } catch {
            if let api, api.matchesAccess(store.api) {
                if nasSaved { await store.refreshRemote() }
                else if writeNAS { await store.handle(error, scope: api.session.scope) }
            }
            issue = nasSaved && writeLocal && !localSaved
                ? String(localized: "NAS 拍摄时间已更新，系统相册未更新。") + " " + error.localizedDescription
                : error.localizedDescription
        }
    }
}

struct TagPickerSheet: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let targets: [RemotePhoto]
    let assigned: [MediaTag]?
    let onChanged: () -> Void

    @State private var selectedIDs = Set<Int>()
    @State private var session: TagSession?
    private var allTags: [MediaTag] {
        guard let catalog = session?.catalog else { return [] }
        guard targets.count == 1 else { return catalog.tags }
        let active = (assigned ?? []).filter { selectedIDs.contains($0.id) }
        return catalog.tags + catalog.detailRemovals(active)
    }
    @State private var filterText = ""
    @State private var loading = true
    @State private var busy = false
    @State private var issue: String?

    private var visibleTags: [MediaTag] {
        let query = filterText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return allTags }
        return allTags.filter { $0.path.localizedStandardContains(query) }
    }

    var body: some View {
        NavigationStack {
            List {
                if let session {
                    Section("新建并添加标签") {
                        NewTagFields(spaces: session.catalog.supportsSpaces, prompt: "支持多级路径，如 旅行/日本", action: "添加") { path, space in
                            await apply(path, space: space)
                        }
                    }
                }
                if let issue {
                    Text(issue).foregroundStyle(.red).font(.footnote)
                }
                Section("现有标签") {
                    if loading {
                        ProgressView("正在载入标签…")
                    } else if session == nil {
                        Button("重试") { Task { await reload() } }
                    } else if allTags.isEmpty {
                        Text("暂无标签，可在上方新建。").foregroundStyle(.secondary)
                    } else if visibleTags.isEmpty {
                        Text("没有匹配的标签。").foregroundStyle(.secondary)
                    } else {
                        ForEach(visibleTags) { tag in
                            let active = selectedIDs.contains(tag.id)
                            Button {
                                Task { _ = await apply(tag.path, space: tag.visibility, selected: tag) }
                            } label: {
                                HStack {
                                    Label(tag.displayName, systemImage: "tag")
                                        .foregroundStyle(.primary)
                                    Spacer()
                                    if let count = tag.itemCount {
                                        Text("\(count)").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                                    }
                                    Image(systemName: active ? "checkmark.circle.fill" : "circle")
                                        .foregroundStyle(active ? Color.accentColor : .secondary)
                                }
                            }.disabled(busy)
                        }
                    }
                }
            }
            .disabled(busy || store.offline || store.api?.session.isReadOnly == true)
            .interactiveDismissDisabled(busy)
            .onChange(of: store.api?.unlockEpoch) { _, _ in dismiss() }
            .onChange(of: store.api?.connectionID) { _, _ in dismiss() }
            .onChange(of: assigned, initial: true) { _, tags in
                // A path-only add can resolve to one of several protected IDs.
                if let tags { selectedIDs = Set(tags.map(\.id)) }
            }
            .navigationTitle("管理标签").navigationBarTitleDisplayMode(.inline)
            .searchable(text: $filterText, placement: .navigationBarDrawer(displayMode: .automatic), prompt: "筛选标签")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() }.disabled(busy) }
            }
            .task { await reload() }
        }
    }

    private func reload() async {
        session = nil
        guard let api = store.api, !store.offline else { loading = false; issue = "未连接到 NAS。"; return }
        loading = true
        defer { loading = false }
        do {
            let fresh = try await api.fetchTags()
            guard api.matchesAccess(store.api) else { return }
            session = TagSession(api: api, catalog: fresh)
            issue = nil
        } catch {
            issue = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }

    private func apply(_ path: String, space: MediaTag.Space, selected: MediaTag? = nil) async -> Bool {
        guard !busy, let session else { return false }
        let remove = selected.map { selectedIDs.contains($0.id) } ?? false
        busy = true
        issue = nil
        defer { busy = false }
        do {
            if let id = try await session.apply(to: targets, path: path, space: space, selected: selected,
                                                remove: remove, assigned: assigned ?? [], store: store) {
                if remove { selectedIDs.remove(id) } else { selectedIDs.insert(id) }
            }
            onChanged()
            await reload()
            return true
        } catch {
            self.session = nil
            issue = error.localizedDescription
            await store.handle(error, scope: session.api.session.scope)
            return false
        }
    }
}
