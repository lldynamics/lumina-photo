import SwiftUI

struct WallSelectionBar: View {
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(GalleryStore.self) private var store
    @Binding var dropShelf: Bool
    @Binding var boxMode: Bool
    let chosen: Set<String>
    let revision: UUID
    let actions: GalleryActions
    let sheets: WallSheets
    let album: AlbumLink?
    let selection: PhotoSelection
    let requestRemoval: ([GalleryItem]) -> Void
    let beginRange: (SelectionSpan.Unit) -> Void
    let showTriage: () -> Void
    let chooseDates: () -> Void
    let selectLoaded: (_ invert: Bool) -> Void
    let finishSelection: () -> Void

    var body: some View {
        VStack(spacing: 4) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) { selectionMenu; Spacer(minLength: 0); tools }
                    .fixedSize(horizontal: true, vertical: false)
                VStack(spacing: 2) { selectionMenu; tools }
            }
            if let note = selection.note {
                Text(note).font(.caption).foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading).fixedSize(horizontal: false, vertical: true)
            }
        }.disabled(actions.busy).padding(.horizontal, GalleryStyle.inset).padding(.vertical, 6)
            .modifier(SelectionBarChrome())
    }

    private var selectionMenu: some View {
        HStack(spacing: 8) {
            Menu {
                Button("跨页选择日期或范围", systemImage: "calendar") { beginRange(.day) }
                Button("选择全部结果", systemImage: "checkmark.rectangle.stack") { beginRange(.all) }.keyboardShortcut("a")
                    .accessibilityIdentifier("bulk.all")
                if !chosen.isEmpty {
                    Button("从所选项目开始挑片", systemImage: "rectangle.portrait.on.rectangle.portrait.angled") {
                        showTriage()
                    }.accessibilityIdentifier("bulk.triage")
                }
                Button("全选已加载项目") { selectLoaded(false) }
                Button("按已加载日期选择") { chooseDates() }
                if sizeClass == .regular { Toggle("显示相册拖放栏", isOn: $dropShelf) }
                Button("反选已加载项目") { selectLoaded(true) }
                Toggle("框选模式",isOn:$boxMode)
                Button("取消选择") { finishSelection() }.keyboardShortcut(.cancelAction)
            } label: {
                Label("已选 \(chosen.count)", systemImage: boxMode ? "rectangle.dashed" : "chevron.down")
                    .font(.subheadline.weight(.semibold)).frame(minHeight: 44)
            }.accessibilityIdentifier("gallery.selectionMenu")
            if sizeClass == .regular && !chosen.isEmpty {
                Label("拖动所选", systemImage: "hand.draw").font(.footnote.weight(.medium))
                    .padding(.horizontal, 10).padding(.vertical, 6)
                    .background(.secondary.opacity(0.12), in: Capsule())
                    .frame(minHeight: 44).contentShape(.interaction, Rectangle())
                    .contentShape(.dragPreview, Capsule())
                    .draggable(AlbumDrag(grid: revision, ids: Array(chosen))) {
                        Label("已选 \(chosen.count) 项", systemImage: "photo.stack.fill")
                            .font(.headline).padding(12).background(.regularMaterial, in: Capsule())
                    }
                    .accessibilityHint("拖到侧栏相册或文件夹，确认后应用")
            }
            if actions.busy { ProgressView() }
        }.fixedSize(horizontal: true, vertical: false)
    }

    private var tools: SelectionTools {
        SelectionTools(
            selection: selection,
            canRemoveFromAlbum: album?.allowsMemberRemoval(writableNAS: !store.offline && store.api?.session.isReadOnly == false) == true,
            nasReadOnly: store.api?.session.isReadOnly == true
        ) { command in
            switch command {
            case .share: actions.share(selection.items, store: store)
            case .album: sheets.showAdd = true
            case .favorite, .unmark:
                sheets.markFavorite = command == .favorite
                sheets.confirmFavorites = true
            case .download: sheets.confirmDownload = true
            case .copies: actions.dragCopies(selection.items, store: store)
            case .adjust: sheets.batchEditing = true
            case .movie: sheets.compose = true
            case .compare: sheets.compare = true
            case .delete: requestRemoval(selection.items)
            case .batchDate: sheets.batchDateOpen = true
            case .batchLocation: sheets.batchLocationOpen = true
            case .batchTags: sheets.batchTagsOpen = true
            case .removeFromAlbum:
                guard let album, !actions.busy else { return }
                actions.busy = true
                Task {
                    defer { actions.busy = false }
                    do {
                        sheets.albumRemoval = try await AlbumMembershipActions.prepareRemoval(selection.items, from: album, store: store)
                    } catch { actions.message = error.localizedDescription }
                }
            case .shareLink:
                let ids = selection.items.compactMap { $0.remote?.id }
                if !ids.isEmpty { sheets.shareLinkTarget = .selection(ids, title: album?.title ?? "精选照片") }
            case .moveToFolder: sheets.moveToFolderOpen = true
            case .vault:
                sheets.vaultItems = selection.items
                sheets.vaultOpen = !sheets.vaultItems.isEmpty
            }
        }
    }
}

private struct SelectionBarChrome: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26, *) {
            // The tab bar hides while selecting, so float the actions where it was.
            content
                .frame(maxWidth: .infinity)
                .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 30, style: .continuous))
                .padding(.horizontal, 12).padding(.bottom, 4)
        } else {
            content
                .frame(maxWidth: .infinity).background(.regularMaterial)
                .overlay(alignment: .top) { Divider() }
        }
    }
}
