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
    @State private var removal: RemovalPlan?
    @State private var actions = GalleryActions()
    @State private var reviewMode = false
    @State private var favoritesApplied = false
    @State private var feedbackCount = 0
    @State private var confirmClose = false

    init(items: [GalleryItem], title: String = "快速整理") {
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
        case nil: .clear
        }
    }

    private var hasPendingChanges: Bool {
        !deck.finished && !reviewMode && (!deck.trashItems.isEmpty || !deck.favoriteItems.isEmpty)
    }

    var body: some View {
        NavigationStack {
            Group {
                if deck.items.isEmpty {
                    ContentUnavailableView("暂无可整理的照片", systemImage: "rectangle.stack",
                        description: Text("请先载入照片后再使用滑卡整理。"))
                } else if reviewMode || deck.finished {
                    summaryView
                } else {
                    cardStage
                }
            }
            .navigationTitle(title).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") {
                        if hasPendingChanges { confirmClose = true }
                        else { dismiss() }
                    }
                }
                if hasPendingChanges {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("结算 (\(deck.trashItems.count + deck.favoriteItems.count))") {
                            reviewMode = true
                        }
                    }
                }
            }
            .confirmationDialog("尚未应用本轮整理结果", isPresented: $confirmClose, titleVisibility: .visible) {
                Button("去结算（\(deck.trashItems.count + deck.favoriteItems.count) 项）") {
                    reviewMode = true
                }
                Button("放弃并关闭", role: .destructive) { dismiss() }
                Button("继续整理", role: .cancel) {}
            } message: {
                Text("已标记 \(deck.favoriteItems.count) 项收藏、\(deck.trashItems.count) 项待删。直接关闭将不会保存本轮标记。")
            }
            .sheet(item: $addToAlbumItem) { AlbumStudio(items: [$0]) }
            .removalSheet($removal, onChange: {
                if deck.favoriteItems.isEmpty || favoritesApplied { dismiss() }
            })
            .galleryPresentation(actions)
            .sensoryFeedback(.impact(weight: .light), trigger: feedbackCount)
            .sensoryFeedback(.selection, trigger: crossedCommitThreshold)
        }
    }

    private var cardStage: some View {
        VStack(spacing: 14) {
            VStack(spacing: 6) {
                ProgressView(value: Double(deck.cursor), total: Double(max(1, deck.items.count)))
                    .tint(GalleryPalette.actionFill)
                HStack {
                    Text("\(deck.cursor + 1) / \(deck.items.count)").monospacedDigit()
                    Spacer()
                    Text("保留 \(deck.keptCount) · 收藏 \(deck.favoriteItems.count) · 待删 \(deck.trashItems.count)")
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

            if deck.cursor < 2 {
                Text("左滑待删 · 上滑收藏 · 右滑保留")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .transition(.opacity)
            }

            if let current = deck.current {
                Text(current.date == .distantPast ? "日期未知" : current.date.formatted(date: .abbreviated, time: .shortened))
                    .font(.footnote).foregroundStyle(.secondary)
            }

            HStack(spacing: 8) {
                triageButton("撤销", symbol: "arrow.uturn.backward", color: .secondary, highlighted: false) {
                    withAnimation(reduced ? nil : .snappy(duration: 0.2)) {
                        _ = deck.undo()
                        feedbackCount += 1
                    }
                }.disabled(!deck.canUndo)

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
        let height = max(240, size.height - 8)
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

    private func commit(_ decision: TriageDeck.Decision) {
        feedbackCount += 1
        withAnimation(reduced ? nil : .easeOut(duration: 0.16)) {
            drag = .zero
            deck.decide(decision)
        }
    }

    private var summaryView: some View {
        List {
            Section("本轮整理结果") {
                LabeledContent("已浏览", value: "\(deck.cursor) / \(deck.items.count) 项")
                LabeledContent("保留", value: "\(deck.keptCount) 项")
                LabeledContent("标记收藏", value: "\(deck.favoriteItems.count) 项")
                LabeledContent("标记待删", value: "\(deck.trashItems.count) 项")
            }
            if !deck.favoriteItems.isEmpty {
                Section {
                    Button(favoritesApplied ? "已完成收藏" : "应用 \(deck.favoriteItems.count) 项收藏",
                           systemImage: favoritesApplied ? "checkmark.circle.fill" : "heart.fill") {
                        actions.favorite(deck.favoriteItems, value: true, store: store, work: work, both: true)
                        favoritesApplied = true
                    }
                    .disabled(favoritesApplied || actions.busy)
                }
            }
            if !deck.trashItems.isEmpty {
                Section {
                    Button("复核并删除 \(deck.trashItems.count) 项待删照片", systemImage: "trash", role: .destructive) {
                        removal = RemovalPlan(deck.trashItems, session: store.api?.session, queue: work.libraryQueue)
                    }
                    .disabled(store.changingPhotos || actions.busy)
                } footer: {
                    Text("将进入安全删除复核页，确认原件位置、独立备份与删除范围后才会执行。")
                }
            }
            if !deck.finished {
                Section {
                    Button("继续整理剩余 \(deck.remaining) 项") { reviewMode = false }
                }
            }
        }
        .galleryOLEDBackground()
    }
}
