import SwiftUI

struct PhotoTriageSheet: View {
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduced

    let title: String
    @State private var deck: TriageDeck
    @State private var drag = CGSize.zero
    @State private var addToAlbumItem: GalleryItem?
    @State private var moving: GalleryItem?
    @State private var ratingBusy = false
    @State private var nasResult: String?
    @State private var removal: RemovalPlan?
    @State private var removedHere = Set<String>()
    @State private var actions = GalleryActions()
    @State private var reviewMode = false
    @State private var excluded = Set<GalleryItem.ID>()
    @State private var feedbackCount = 0
    @State private var confirmClose = false

    @State private var rangeTitle: String
    @State private var preferred: Int?
    @State private var batchSize = 20
    @State private var batchStart = 0
    @State private var draftID = UUID()
    @State private var previous: TriagePosition?
    @State private var replacing: UUID?
    @State private var scope: UUID?
    @State private var checking = true
    @State private var loaded = false
    @State private var openedRelockID: UUID?
    private var canSave: Bool {
        loaded && openedRelockID == store.relockID && scope == store.visibleScope &&
            store.api?.unlockCookie == nil && store.api?.session.isLocked != true
    }
    @State private var progress = "正在读取挑片进度…"
    @State private var problem: String?
    @State private var saving: Task<Void, Never>?
    @State private var resuming: Task<Void, Never>?
    @State private var started = false
    @State private var cloudOpen = false
    @State private var confirmDiscard = false
    @State private var confirmReplace = false

    init(items: [GalleryItem], title: String = "快速整理", rangeTitle: String? = nil) {
        _rangeTitle = State(initialValue: rangeTitle ?? title)
        self.title = title
        _deck = State(initialValue: TriageDeck(items: items))
    }

    private var dragPreviewDirection: TriageDeck.Decision? {
        if drag.width < -36 && abs(drag.width) > abs(drag.height) { return .trash }
        if drag.width > 36 && abs(drag.width) > abs(drag.height) { return .keep }
        if drag.height < -42 && abs(drag.height) > abs(drag.width) { return .favorite }
        return nil
    }

    private var dragProgress: Double {
        min(1, max(abs(drag.width), max(0, -drag.height)) / 95)
    }

    private var crossedCommitThreshold: Bool {
        (abs(drag.width) >= 95 && abs(drag.width) > abs(drag.height)) ||
            (-drag.height >= 95 && abs(drag.height) > abs(drag.width))
    }

    private var thresholdColor: Color {
        switch dragPreviewDirection {
        case .keep: .green
        case .trash: .red
        case .favorite: .pink
        case .skip, nil: .clear
        }
    }

    private var pendingTrash: [GalleryItem] { deck.trashItems.filter { !excluded.contains($0.id) } }
    private var pendingCount: Int { deck.trashItems.count - excluded.count + deck.favoriteItems.count }
    private var hasPendingChanges: Bool { pendingCount > 0 }

    private func undo() {
        withAnimation(reduced ? nil : .snappy(duration: 0.2)) {
            if deck.undo() == .trash, let item = deck.current { excluded.remove(item.id) }
            reviewMode = false
            feedbackCount += 1
        }
        checkpoint()
    }

    private var batchReached: Bool { batchSize > 0 && deck.cursor - batchStart >= batchSize }
    private var position: TriagePosition {
        TriagePosition(id: draftID, title: rangeTitle, deck: deck, excluded: excluded, preferred: preferred,
                       batchSize: batchSize, batchStart: batchStart, review: reviewMode || batchReached || deck.finished)
    }

    private func checkpoint() {
        guard canSave, previous == nil, !deck.items.isEmpty else { return }
        started = true
        let current = position, items = deck.items, before = saving, account = scope, old = replacing
        let access = store.api
        saving = Task {
            await before?.value
            guard canSave, store.visibleScope == account, access?.matchesAccess(store.api) != false, !Task.isCancelled else { return }
            do {
                try await PickShelf.shared.savePosition(current, items: items, scope: account, replacing: old)
                problem = nil
            } catch { problem = "未能保存进度。\(error.localizedDescription)" }
        }
    }

    private func leave(discard: Bool = false, saveCurrent: Bool = false) {
        guard !checking else { return }
        if !discard && (started || saveCurrent) { checkpoint() }
        checking = true
        progress = "正在更新草稿…"
        let discardID = previous?.id ?? draftID
        Task {
            await saving?.value
            do {
                if discard && canSave { try await PickShelf.shared.discardPosition(scope, id: discardID) }
                else if started && problem != nil { checking = false; return }
                dismiss()
            } catch {
                problem = error.localizedDescription
                checking = false
            }
        }
    }

    private func resume(_ old: TriagePosition) {
        checking = true
        progress = "正在核对之前的挑片范围…"
        problem = nil
        resuming = Task {
            defer { checking = false; resuming = nil }
            do {
                let refs = try await PickShelf.shared.selection(old, scope: scope)
                try Task.checkCancellation()
                guard scope == store.visibleScope else { throw GalleryError.differentAccount }
                let rows = try await store.resolveDraft(refs, work: work) { done, total in
                    progress = "正在核对原件 · \(done) / \(total)"
                }
                let state = try old.restore(rows)
                try Task.checkCancellation()
                guard !state.deck.items.isEmpty else {
                    problem = "之前的项目均已失效或无法访问。可稍后重试或清除这份草稿。"
                    return
                }
                adopt(state, title: old.title)
            } catch {
                guard !Task.isCancelled else { return }
                problem = error.localizedDescription
                if let scope { await store.handle(error, scope: scope) }
            }
        }
    }

    private func adopt(_ state: ResumedTriage, title: String, removed: Int = 0) {
        guard scope == store.visibleScope else { return }
        replacing = previous?.id ?? (started ? draftID : replacing)
        previous = nil
        draftID = UUID()
        rangeTitle = title
        deck = state.deck
        removedHere.removeAll()
        excluded = state.excluded
        preferred = state.preferred
        batchSize = state.batchSize
        batchStart = state.batchStart
        reviewMode = state.review
        drag = .zero
        checkpoint()
        let skipped = state.removed + removed
        actions.toast = GalleryToast(skipped > 0 ? "已排除 \(skipped) 项失效、已更改或无权访问的原件" : "已回到上次挑片位置", skipped > 0 ? .warning : .info)
    }

    private func beginCurrent() {
        replacing = previous?.id
        previous = nil
        problem = nil
        checkpoint()
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if loaded && !canSave {
                    Text("隐私文件夹解锁期间不保存或同步挑片进度。").font(.footnote).foregroundStyle(.secondary)
                }
                if let problem {
                    Text(problem).font(.footnote).foregroundStyle(.orange).padding(.horizontal)
                }
                if checking {
                    VStack(spacing: 20) {
                        ProgressView(progress)
                        if let resuming {
                            Button("停止核对") { resuming.cancel() }.accessibilityIdentifier("triage.stopResume")
                        }
                    }.frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let previous { resumeOptions(previous) }
                else if deck.items.isEmpty {
                    ContentUnavailableView {
                        Label("当前范围没有照片", systemImage: "rectangle.stack")
                    } description: {
                        Text("可以返回照片墙调整筛选范围。")
                    } actions: {
                        if canSave && store.api != nil && store.api?.session.role != "viewer" && !store.offline {
                            Button("跨设备接续") { cloudOpen = true }.buttonStyle(.borderedProminent)
                        }
                    }
                } else if reviewMode || batchReached || deck.finished {
                    summaryView
                } else {
                    cardStage.disabled(ratingBusy)
                }
            }
            .navigationTitle(previous == nil ? title : "继续上次挑片").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") {
                        if hasPendingChanges { confirmClose = true }
                        else { leave() }
                    }
                    .disabled(actions.busy || checking)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    options.disabled(checking || actions.busy)
                }
                if hasPendingChanges && !reviewMode && !batchReached && !deck.finished {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("复核 (\(pendingCount))") {
                            reviewMode = true
                            checkpoint()
                        }
                    }
                }
            }
            .confirmationDialog("尚未应用本轮整理结果", isPresented: $confirmClose, titleVisibility: .visible) {
                Button("复核结果（\(pendingCount) 项）") {
                    reviewMode = true
                }
                if canSave { Button("保存进度并关闭") { leave() } }
                Button("放弃并关闭", role: .destructive) { leave(discard: true) }
                Button("继续整理", role: .cancel) {}
            } message: {
                Text("已标记 \(deck.favoriteItems.count) 项收藏、\(deck.trashItems.count - excluded.count) 项待删。放弃会清除本机挑片进度和未应用的标记，原件不受影响。")
            }
            .confirmationDialog("清除本机挑片草稿？", isPresented: $confirmDiscard, titleVisibility: .visible) {
                Button("清除草稿并关闭", role: .destructive) { leave(discard: true) }
            } message: { Text("仅清除进度和未应用的标记，不会更改原件或 NAS 进度。") }
            .confirmationDialog("从当前范围重新开始？", isPresented: $confirmReplace, titleVisibility: .visible) {
                Button("替换本机草稿", role: .destructive) { beginCurrent() }
            } message: { Text("本机会改为记录这 \(deck.items.count) 项。上次的进度和未应用的标记将被替换。") }
            .sheet(isPresented: $cloudOpen) {
                if canSave, let api = store.api {
                    TriageSyncSheet(api: api, deck: deck, position: previous == nil && !deck.items.isEmpty ? position : nil) { state, removed in
                        adopt(state, title: "从 NAS 接续", removed: removed)
                    }
                }
            }
            .sheet(item: $moving) { item in
                MoveToFolderSheet(items: [item], organizeMove: true) { result in
                    nasResult = result
                }
            }
            .alert("NAS 整理", isPresented: Binding(get: { nasResult != nil }, set: { if !$0 { nasResult = nil } })) {
                Button("好") { nasResult = nil }
            } message: { Text(nasResult ?? "") }
            .sheet(item: $addToAlbumItem) { AlbumStudio(items: [$0]) }
            .removalSheet($removal, onRemoved: { removedHere.formUnion($0) }, onChange: {
                deck.finishTrashReview()
                excluded.removeAll()
                checkpoint()
                if deck.favoriteItems.isEmpty && deck.finished { leave() }
            })
            .galleryPresentation(actions)
            .interactiveDismissDisabled(hasPendingChanges || actions.busy || checking)
            .task {
                guard !loaded else { return }
                loaded = true
                scope = store.visibleScope
                if store.api?.unlockCookie == nil { openedRelockID = store.relockID }
                guard canSave else { checking = false; return }
                do {
                    let saved = try await PickShelf.shared.position(scope)
                    if canSave { previous = saved }
                }
                catch { problem = error.localizedDescription }
                checking = false
            }
            .onDisappear { resuming?.cancel() }
            .onChange(of: store.visibleScope) { dismiss() }
            .onChange(of: store.api?.unlockCookie) { resuming?.cancel(); saving?.cancel(); dismiss() }
            .onChange(of: store.relockID) { resuming?.cancel(); saving?.cancel(); dismiss() }
            .onChange(of: store.status) { if deck.items.contains(where: { $0.local != nil }) { dismiss() } }
            .onChange(of: store.localGeneration) { checkRemainingAccess() }
            .onChange(of: removal?.id) { _, id in if id == nil { checkRemainingAccess() } }
            .sensoryFeedback(.impact(weight: .light), trigger: feedbackCount)
            .sensoryFeedback(.selection, trigger: crossedCommitThreshold)
        }
    }

    private func checkRemainingAccess() {
        guard !checking, previous == nil else { return }
        // PhotoKit notifies observers before removePhotos returns the result.
        // Recheck the proposed IDs on dismissal, excluding only confirmed removals.
        let excluded = removedHere.union(removal?.device.map(\.id) ?? [])
        if PickReference.lostAccess(to: deck.items, in: store.local, excluding: excluded) { dismiss() }
    }

    private func continuePicking() {
        if batchReached { batchStart = deck.cursor }
        reviewMode = false
        checkpoint()
    }

    private var options: some View {
        Menu {
            if previous == nil && !deck.items.isEmpty {
                Section("每批浏览") {
                    Picker("每批浏览", selection: Binding(get: { batchSize }, set: { value in
                        batchSize = value
                        batchStart = deck.cursor
                        checkpoint()
                    })) {
                        Text("20 张").tag(20)
                        Text("连续浏览").tag(0)
                    }.pickerStyle(.inline)
                }
                Button("查看结果") { reviewMode = true; checkpoint() }
                if canSave { Button("保存进度并关闭") { leave(saveCurrent: true) } }
            }
            if canSave && store.api != nil && store.api?.session.role != "viewer" {
                Button("跨设备接续", systemImage: "arrow.triangle.2.circlepath") { cloudOpen = true }
                    .disabled(store.offline)
            }
            if previous != nil || started {
                Button("清除本机草稿", systemImage: "trash", role: .destructive) { confirmDiscard = true }
            }
        } label: { Label("挑片选项", systemImage: "ellipsis.circle") }
        .accessibilityIdentifier("triage.options")
    }

    private func resumeOptions(_ draft: TriagePosition) -> some View {
        List {
            Section {
                Label(draft.title, systemImage: "rectangle.stack")
                LabeledContent("已浏览", value: "\(draft.marks.count) / \(draft.count)")
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("已浏览 \(draft.marks.count) / \(draft.count)")
                    .accessibilityIdentifier("triage.resumeProgress")
                LabeledContent("上次挑片", value: draft.changed.formatted())
                let pending = draft.marks.filter { $0 == "f" || $0 == "t" }.count - draft.excluded.count
                if pending > 0 { LabeledContent("待复核", value: "\(pending) 项") }
                Button("继续上次挑片") { resume(draft) }.accessibilityIdentifier("triage.resume")
            } footer: {
                Text("按上次筛选出的顺序接续，自动排除失效或无法访问的原件。待复核标记不会自动应用。")
            }
            if !deck.items.isEmpty {
                Section {
                    Button("从当前范围开始（\(deck.items.count) 项）") { confirmReplace = true }
                }
            }
        }
    }

    private var cardStage: some View {
        VStack(spacing: 14) {
            VStack(spacing: 6) {
                ProgressView(value: Double(deck.cursor), total: Double(max(1, deck.items.count)))
                    .tint(GalleryPalette.actionFill)
                HStack {
                    Text("\(deck.cursor + 1) / \(deck.items.count)").monospacedDigit()
                        .accessibilityIdentifier("triage.counter")
                    Spacer()
                    Text("已跳过 \(deck.skippedCount) · 待收藏 \(deck.favoriteItems.count) · 待删 \(deck.trashItems.count - excluded.count)")
                        .monospacedDigit()
                }
                .font(.caption).foregroundStyle(.secondary)
            }.padding(.horizontal)

            GeometryReader { geo in
                ZStack {
                    if deck.items.indices.contains(deck.cursor + 1) {
                        card(deck.items[deck.cursor + 1], size: geo.size)
                            .scaleEffect(0.95)
                            .opacity(0.65)
                            .allowsHitTesting(false)
                    }
                    if let current = deck.current {
                        card(current, size: geo.size)
                            .overlay {
                                if crossedCommitThreshold, dragPreviewDirection != nil {
                                    RoundedRectangle(cornerRadius: 22, style: .continuous)
                                        .strokeBorder(thresholdColor, lineWidth: 3)
                                }
                            }
                            .overlay(alignment: .topLeading) {
                                if dragPreviewDirection == .keep {
                                    stamp(crossedCommitThreshold ? "松手保留" : "保留", color: .green, icon: "checkmark.circle.fill")
                                        .opacity(max(0.35, dragProgress))
                                } else if dragPreviewDirection == .favorite {
                                    stamp(crossedCommitThreshold ? "松手收藏" : "收藏", color: .pink, icon: "heart.fill")
                                        .opacity(max(0.35, dragProgress))
                                }
                            }
                            .overlay(alignment: .topTrailing) {
                                if dragPreviewDirection == .trash {
                                    stamp(crossedCommitThreshold ? "松手待删" : "待删", color: .red, icon: "trash.fill")
                                        .opacity(max(0.35, dragProgress))
                                }
                            }
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel("第 \(deck.cursor + 1) 项，\(current.wallMediaLabel)")
                            .accessibilityIdentifier("triage.card")
                            .accessibilityHint("待删项目仅加入复核列表，结束整理后再确认。")
                            .accessibilityAction(named: "保留") { commit(.keep) }
                            .accessibilityAction(named: "收藏") { commit(.favorite) }
                            .accessibilityAction(named: "加入待删") { commit(.trash) }
                            .accessibilityAction(named: "跳过") { commit(.skip) }
                            .accessibilityAction(named: "添加到相册") { addToAlbumItem = current }
                            .accessibilityActions {
                                if deck.canUndo { Button("撤销上一步") { undo() } }
                            }
                            // A missing thumbnail can leave just a small icon and the bottom gradient.
                            // Keep the full visible card interactive while the image is unavailable.
                            .contentShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
                            .offset(drag)
                            .rotationEffect(.degrees(Double(drag.width / 22)))
                            .gesture(
                                DragGesture(minimumDistance: 8)
                                    .onChanged { value in drag = value.translation }
                                    .onEnded { value in
                                        let dx = value.translation.width
                                        let dy = value.translation.height
                                        if dx < -95 && abs(dx) > abs(dy) {
                                            commit(.trash)
                                        } else if dx > 95 && abs(dx) > abs(dy) {
                                            commit(.keep)
                                        } else if dy < -95 && abs(dy) > abs(dx) {
                                            commit(.favorite)
                                        } else {
                                            withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.8)) {
                                                drag = .zero
                                            }
                                        }
                                    }
                            )
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .padding(.horizontal, 14)

            HStack(spacing: 6) {
                VStack(alignment: .leading, spacing: 4) {
                    if deck.cursor < 2 {
                        Text("左滑待删 · 上滑收藏 · 右滑保留")
                            .font(.caption).foregroundStyle(.secondary).transition(.opacity)
                    }
                    if let current = deck.current {
                        Text(current.date == .distantPast ? "日期未知" : current.date.formatted(date: .abbreviated, time: .shortened))
                            .font(.footnote).foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 0)
                if let current = deck.current, let remote = current.remote,
                   let api = store.api, api.session.role != "viewer", !store.offline {
                    Menu {
                        Button("移动到文件夹…", systemImage: "folder") { moving = current }
                        Section("立即写入 NAS，不随滑卡撤销") {
                            ForEach(0...5, id: \.self) { stars in
                                Button(stars == 0 ? "清除评分" : "评 \(stars) 星") {
                                    rate(remote, stars: stars, api: api)
                                }
                            }
                        }
                    } label: {
                        Image(systemName: "folder.badge.gearshape").frame(width: 44, height: 44)
                    }.accessibilityLabel("NAS 移目录与评星")
                }
                Button {
                    preferred = preferred == deck.cursor ? nil : deck.cursor
                    checkpoint()
                } label: {
                    Image(systemName: preferred == deck.cursor ? "star.fill" : "star")
                        .frame(width: 44, height: 44)
                }
                .accessibilityLabel(preferred == deck.cursor ? "取消首选" : "选为首选")
                .accessibilityIdentifier("triage.preferred")
                Button("跳过", systemImage: "forward.end") { commit(.skip) }
                    .font(.subheadline).frame(minHeight: 44)
                    .accessibilityHint("不作标记，查看下一项")
            }
            .padding(.horizontal)

            HStack(spacing: 8) {
                triageButton("撤销", symbol: "arrow.uturn.backward", color: .secondary, highlighted: false, action: undo)
                    .disabled(!deck.canUndo)

                triageButton("待删", symbol: "trash.fill", color: .red, highlighted: dragPreviewDirection == .trash) { commit(.trash) }

                triageButton("相册", symbol: "rectangle.stack.badge.plus", color: .teal, highlighted: false) {
                    if let current = deck.current { addToAlbumItem = current }
                }

                triageButton("收藏", symbol: "heart.fill", color: .pink, highlighted: dragPreviewDirection == .favorite) { commit(.favorite) }

                triageButton("保留", symbol: "checkmark", color: .green, highlighted: dragPreviewDirection == .keep) { commit(.keep) }
            }
            .padding(.horizontal, 12).padding(.bottom, 10)
        }
        .padding(.top, 8)
    }

    private func card(_ item: GalleryItem, size: CGSize) -> some View {
        let width = max(200, min(size.width, 460))
        let height = max(1, size.height - 8)
        return ZStack(alignment: .bottomLeading) {
            GalleryImage(item: item, cover: true)
                .frame(width: width, height: height)
                .clipped()
            LinearGradient(colors: [.clear, .black.opacity(0.68)], startPoint: .center, endPoint: .bottom)
                .frame(height: 96)
            HStack(spacing: 8) {
                if item.video { Label(item.wallDuration, systemImage: "video.fill") }
                else if item.live { Label("实况", systemImage: "livephoto") }
                if let name = item.remote?.locationName { Label(name, systemImage: "mappin.and.ellipse").lineLimit(1) }
                Spacer()
                if item.favorite { Image(systemName: "heart.fill").foregroundStyle(.pink) }
            }
            .font(.caption.weight(.medium)).foregroundStyle(.white)
            .padding(14)
        }
        .frame(width: width, height: height)
        .background(Color(uiColor: .secondarySystemBackground))
        .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
        .shadow(color: .black.opacity(0.18), radius: 12, y: 6)
    }

    private func stamp(_ text: String, color: Color, icon: String) -> some View {
        Label(text, systemImage: icon)
            .font(.headline.bold())
            .foregroundStyle(.white)
            .padding(.horizontal, 14).padding(.vertical, 8)
            .background(color.opacity(0.9), in: Capsule())
            .padding(18)
    }

    private func triageButton(_ title: String, symbol: String, color: Color, highlighted: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 4) {
                Image(systemName: symbol)
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(highlighted ? .white : color)
                    .frame(width: 50, height: 50)
                    .background(highlighted ? color : color.opacity(0.13), in: Circle())
                    .scaleEffect(highlighted && !reduced ? 1.12 : 1)
                Text(title).font(.caption2).foregroundStyle(highlighted ? color : .secondary)
            }
            .frame(maxWidth: .infinity)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .animation(reduced ? nil : .snappy(duration: 0.16), value: highlighted)
    }

    private func rate(_ photo: RemotePhoto, stars: Int, api: GalleryAPI) {
        guard !ratingBusy, api.matchesAccess(store.api), deck.current?.remote?.id == photo.id else { return }
        ratingBusy = true
        Task {
            defer { ratingBusy = false }
            do {
                let patch = MediaMetadataPatch(rating: stars, expectedSourceVersion: photo.sourceVersion)
                try await api.updateMetadata(photo.id, patch: patch)
                guard api.matchesAccess(store.api) else { return }
                nasResult = stars == 0 ? "已清除评分" : "已评 \(stars) 星"
                await store.refreshRemote()
            } catch {
                if api.matchesAccess(store.api) { nasResult = error.localizedDescription }
                await store.handle(error, scope: api.session.scope)
            }
        }
    }

    private func commit(_ decision: TriageDeck.Decision) {
        feedbackCount += 1
        withAnimation(reduced ? nil : .easeOut(duration: 0.16)) {
            drag = .zero
            if decision == .trash && preferred == deck.cursor { preferred = nil }
            deck.decide(decision)
        }
        checkpoint()
    }

    private var summaryView: some View {
        let selected = pendingTrash
        return List {
            if batchReached && !deck.finished {
                Section {
                    Label("这一批已看完", systemImage: "checkmark.circle.fill").foregroundStyle(.teal)
                    Button("继续下一批（\(min(batchSize, deck.remaining)) 项）") { continuePicking() }
                        .accessibilityIdentifier("triage.nextBatch")
                    Button("保存进度并关闭") { leave() }
                }
            }
            if let preferred, deck.items.indices.contains(preferred) {
                let item = deck.items[preferred]
                Section("首选") {
                    HStack {
                        GalleryImage(item: item, cover: true).frame(width: 60, height: 60).clipShape(.rect(cornerRadius: 8))
                        Text(item.remote?.filename ?? item.date.formatted()).lineLimit(2)
                        Spacer()
                        Button("取消首选") { self.preferred = nil; checkpoint() }.buttonStyle(.borderless)
                    }
                }
            }
            Section("本轮整理结果") {
                LabeledContent("已浏览", value: "\(deck.cursor) / \(deck.items.count) 项")
                LabeledContent("保留（含收藏）", value: "\(deck.keptCount) 项")
                LabeledContent("跳过", value: "\(deck.skippedCount) 项")
                if deck.canUndo {
                    Button("撤销上一步", systemImage: "arrow.uturn.backward", action: undo)
                        .disabled(actions.busy)
                }
                if !deck.finished && !batchReached {
                    Button("继续整理剩余 \(deck.remaining) 项") { continuePicking() }
                        .disabled(actions.busy)
                }
            }
            if !deck.favoriteItems.isEmpty {
                Section {
                    Button("应用 \(deck.favoriteItems.count) 项收藏", systemImage: "heart.fill") {
                        actions.favorite(deck.favoriteItems, value: true, store: store, work: work, both: true) {
                            deck.finishFavorites()
                            checkpoint()
                        }
                    }
                    .disabled(actions.busy)
                }
            }
            if deck.finished && !hasPendingChanges {
                Section {
                    Button("完成并清除本机进度") { confirmDiscard = true }
                } footer: {
                    Text("关闭会保留这份进度，方便回来查看首选。")
                }
            }
            if !deck.trashItems.isEmpty {
                Section {
                    ForEach(deck.trashItems) { item in
                        let checked = !excluded.contains(item.id)
                        Button {
                            if checked { excluded.insert(item.id) } else { excluded.remove(item.id) }
                            checkpoint()
                        } label: {
                            HStack {
                                GalleryImage(item: item, cover: true)
                                    .frame(width: 54, height: 54).clipped().clipShape(.rect(cornerRadius: 7))
                                    .accessibilityHidden(true)
                                Text(item.remote?.filename ?? (item.date == .distantPast ? item.wallMediaLabel : item.date.formatted()))
                                    .lineLimit(2).foregroundStyle(.primary)
                                Spacer()
                                Image(systemName: checked ? "checkmark.circle.fill" : "circle")
                                    .imageScale(.large)
                            }
                        }
                        .accessibilityValue(checked ? "已选待删" : "保留")
                        .accessibilityIdentifier("triage.review.\(item.id)")
                        .disabled(actions.busy)
                    }
                    Button("复核删除范围（\(selected.count) 项）", systemImage: "trash", role: .destructive) {
                        removal = RemovalPlan(selected, session: store.api?.session, queue: work.libraryQueue)
                    }
                    .accessibilityIdentifier("triage.reviewScope")
                    .disabled(selected.isEmpty || store.changingPhotos || actions.busy)
                } header: {
                    Text("待删 · 已选 \(selected.count) / \(deck.trashItems.count) 项")
                } footer: {
                    Text("可取消勾选要保留的照片。下一步核对原件位置和独立备份，确认删除范围后才会执行。")
                }
            }
        }
        .galleryOLEDBackground()
    }
}
