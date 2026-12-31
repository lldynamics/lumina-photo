import SwiftUI
import Observation

/// Modal requests outlive lazy grid cells. The wall owns this instance so a
/// changing viewport cannot replace the pending selection or confirmation.
@MainActor @Observable
final class WallSheets {
    var rangeStart: String?
    var showAdd = false
    var compare = false
    var confirmDownload = false
    var chooseDay = false
    var rangeRequest: RangeRequest?
    var confirmFavorites = false
    var markFavorite = true
    var compose = false
    var batchEditing = false
    var batchDateOpen = false
    var batchLocationOpen = false
    var batchTagsOpen = false
    var shareLinkTarget: ShareTarget?
    var moveToFolderOpen = false
    var albumRemoval: AlbumMembershipActions.Removal?
    var triageOpen = false
    var inspectorEditing: GalleryItem?
    var vaultItems: [GalleryItem] = []
    var vaultOpen = false
}

struct WallSelectionSheets: ViewModifier {
    @Environment(GalleryStore.self) private var store
    @Bindable var sheets: WallSheets
    @Binding var selecting: Bool
    @Binding var chosen: Set<String>
    @Binding var acrossPages: WallSelectionSnapshot
    let grid: GridSnapshot
    let album: AlbumLink?
    let bulk: SelectionSource?
    let home: Bool
    let mayTriage: () -> Bool
    let actions: GalleryActions
    let selection: () -> [GalleryItem]
    let finishSelection: () -> Void
    let resetKeyboardRange: () -> Void

    private var rows: [GalleryItem] { grid.items }
    private var selectedItems: [GalleryItem] { selection() }
    private var available: PhotoSelection {
        PhotoSelection(selectedItems, online: store.api != nil && !store.offline, saved: store.savedOriginals)
    }

    private var rangeSource: SelectionSource {
        bulk ?? SelectionSource(title: "当前照片 · 拍摄时间") { [rows] span, _ in
            try await Task.detached { try span.filter(rows) }.value
        }
    }

    func body(content: Content) -> some View {
        content
            .fullScreenCover(isPresented: $sheets.triageOpen) {
                let selection = selecting && !chosen.isEmpty
                let scope = album?.title ?? bulk?.title ?? (home ? store.source.title : "当前筛选")
                PhotoTriageSheet(items: selection ? selectedItems : rows, title: album?.title ?? "快速滑卡整理",
                                 rangeTitle: scope + (selection ? " · 已选项目" : " · 已载入项目"))
            }
            .fullScreenCover(item: $sheets.inspectorEditing) { PhotoStudio(item: $0) }
            .onChange(of: store.commandTriageTick) { _, _ in
                if home && mayTriage() { sheets.triageOpen = true }
            }
            .sheet(isPresented: $sheets.vaultOpen, onDismiss: { sheets.vaultItems = [] }) {
                QuickVaultImportSheet(items: sheets.vaultItems) { message in
                    actions.toast = GalleryToast(message, .info)
                    finishSelection()
                }
            }
            .confirmationDialog("从「\(album?.title ?? "此相册")」移出 \(sheets.albumRemoval?.count ?? 0) 项？",
                                isPresented: Binding(get: { sheets.albumRemoval != nil }, set: { if !$0 { sheets.albumRemoval = nil } }),
                                titleVisibility: .visible, presenting: sheets.albumRemoval) { removal in
                Button("移出相册（保留原件）", role: .destructive) {
                    guard !actions.busy else { return }
                    actions.busy = true
                    Task {
                        defer { actions.busy = false }
                        do {
                            try await removal.apply(to: store)
                            actions.toast = GalleryToast(removal.summary)
                            finishSelection()
                        } catch { actions.message = error.localizedDescription }
                    }
                }
                Button("取消", role: .cancel) {}
            } message: { removal in
                if case .nas = removal {
                    Text("仅移出直接加入此相册的项目，跳过 \(removal.skipped) 个非直接成员。保留原件和子相册关联，子相册中的照片仍会显示。")
                } else {
                    Text("仅从当前相册移除关联，不会删除手机或 NAS 中的照片原件。")
                }
            }
            .fullScreenCover(isPresented:$sheets.compare) { PhotoCompare(photos:selectedItems) }
            .sheet(item: $sheets.rangeRequest) { request in
                RangeSelectionSheet(source: rangeSource, request: request) { result in
                    guard grid.revision == request.revision else { return }
                    do {
                        let snapshot = try WallSelectionSnapshot(result, visible: rows)
                        resetKeyboardRange()
                        acrossPages = snapshot
                        chosen = Set(snapshot.keys)
                        selecting = true
                    } catch { actions.message = error.localizedDescription }
                }
            }
            .sheet(isPresented:$sheets.chooseDay,onDismiss:{ sheets.rangeStart = nil }) {
                if home {
                    WallDayPicker(days:grid.timeline,choose:{ range in
                        selecting = true; chosen.formUnion(rows[range].map(\.id))
                    },start:sheets.rangeStart)
                } else {
                    NavigationStack {
                        List(Period.make(rows, scale:.day)) { day in
                            Button("\(day.date.wallLabel(.day)) · \(day.range.count) 项") {
                                chosen.formUnion(rows[day.range].map(\.id)); sheets.chooseDay = false
                            }
                        }.navigationTitle("按日选择已加载的照片")
                        .toolbar { Button("取消") { sheets.chooseDay = false } }
                    }
                }
            }
            .confirmationDialog("保存到系统相册？", isPresented: $sheets.confirmDownload, titleVisibility: .visible) {
                Button("下载 \(available.downloads.count) 项并保存") { actions.download(available.downloads, store: store) }
                    .disabled(available.downloads.isEmpty)
            } message: {
                let skipped = max(0, chosen.count - available.downloads.count)
                Text((skipped > 0 ? "仅下载未匹配本机的 NAS 项目，跳过其他 \(skipped) 项。" : "") +
                     "若系统相册已有相同原件，保存后可能产生重复项。")
            }
    }
}

struct WallFavoritePrompt: ViewModifier {
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    @Bindable var sheets: WallSheets
    let actions: GalleryActions
    let selection: () -> [GalleryItem]

    func body(content: Content) -> some View {
        content
            .confirmationDialog(sheets.markFavorite ? "加入收藏" : "取消收藏", isPresented: $sheets.confirmFavorites, titleVisibility: .visible) {
                if sheets.confirmFavorites {
                    let selectedItems = selection()
                    let local = selectedItems.filter { $0.local != nil }
                    let nas = selectedItems.filter { store.api?.session.isReadOnly == false && $0.remote != nil && $0.remote?.isMissing != true }
                    if !local.isEmpty && !nas.isEmpty {
                        Button("两端 · 本机 \(local.count) 项、NAS \(nas.count) 项") {
                            actions.favorite(selection(), value: sheets.markFavorite, store: store, work: work, both: true)
                        }
                    }
                    if !local.isEmpty {
                        Button("仅本机 · \(local.count) 项") {
                            actions.favorite(local, value: sheets.markFavorite, store: store, work: work)
                        }
                    }
                    if !nas.isEmpty {
                        Button("仅 NAS · \(nas.count) 项") {
                            actions.favorite(nas, value: sheets.markFavorite, store: store, work: work, nas: true)
                        }
                    }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("仅更新所选位置已有的照片。NAS 离线时将在重新连接后核对原件并同步。")
            }
    }
}
