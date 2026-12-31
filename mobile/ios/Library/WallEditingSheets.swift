import SwiftUI

/// Drop targets and undo receipts belong to the sheet that validates them.
/// Resolve the selected items when a sheet is presented, not on every scroll.
struct WallEditingSheets: ViewModifier {
    @Environment(GalleryStore.self) private var store
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Bindable var sheets: WallSheets
    @Binding var dropShelf: Bool
    let grid: GridSnapshot
    let album: AlbumLink?
    let actions: GalleryActions
    let selection: () -> [GalleryItem]
    let selectedRows: (Set<String>) -> [GalleryItem]
    let finishSelection: () -> Void
    @State private var dropTarget: AlbumLink?
    @State private var dropped: [GalleryItem] = []
    @State private var batchReceipt: BatchAdjustments?
    @State private var undoBatch = false

    private var selectedItems: [GalleryItem] { selection() }
    private var available: PhotoSelection {
        PhotoSelection(selectedItems, online: store.api != nil && !store.offline, saved: store.savedOriginals)
    }

    func body(content: Content) -> some View {
        content
            .safeAreaInset(edge:.top) {
                if dropShelf && sizeClass == .regular {
                    ScrollView(.horizontal) {
                        HStack {
                            Button { dropShelf = false } label: {
                                Image(systemName: "xmark").frame(width: 44, height: 44).contentShape(Rectangle())
                            }.accessibilityLabel("关闭相册拖放栏")
                            let online = store.api != nil && !store.offline
                            let targets = (store.localAlbums + store.albums + store.folders).filter { $0.acceptsDrop(online: online) }
                            Text(targets.isEmpty ? "暂无可拖入的位置" : "拖到相册或文件夹").font(.caption)
                            ForEach(targets) { album in
                                Label(album.title,systemImage: album.folderDestination ? "folder" : album.localID == nil ? "externaldrive" : "rectangle.stack")
                                    .padding(10).background(.teal.opacity(0.1),in:.capsule)
                                    .modifier(AlbumDropZone(album: album))
                            }
                        }.padding(.horizontal)
                    }.padding(.vertical,6).background(.thinMaterial)
                }
            }
            .onChange(of: store.albumDrop?.id) { _, _ in acceptDrop() }
            .sheet(item: $dropTarget, onDismiss: { dropped = [] }) { target in
                if target.folderDestination {
                    MoveToFolderSheet(items: dropped, onDone: { text in
                        actions.toast = GalleryToast(text, .info); finishSelection()
                    }, initialFolder: target)
                } else {
                    AlbumStudio(items: dropped, destination: target)
                }
            }
            .fullScreenCover(isPresented: $sheets.batchEditing, onDismiss: { undoBatch = batchReceipt != nil }) {
                BatchStudio(photos: available.stills) { batchReceipt = $0 }
            }
            .alert("已调整 \(batchReceipt?.count ?? 0) 张照片", isPresented: $undoBatch) {
                Button("完成", role: .cancel) { batchReceipt = nil }
                if let receipt = batchReceipt, receipt.count > 0 {
                    Button("撤销批量调整") {
                        do { try receipt.undo(); store.sync.track(available.stills, access: store.api); store.editGeneration += 1 }
                        catch { actions.message = error.localizedDescription }
                        batchReceipt = nil
                    }
                }
            }
            .sheet(isPresented: $sheets.compose) { CustomStory(items: available.stills, title: album?.title ?? "我的回忆") }
            .sheet(isPresented:$sheets.showAdd) { AlbumStudio(items:selectedItems) }
            .sheet(isPresented: $sheets.batchDateOpen) {
                BatchDateSheet(items: selectedItems) { message in
                    actions.toast = GalleryToast(message, .info)
                    finishSelection()
                }
            }
            .sheet(isPresented: $sheets.batchLocationOpen) {
                BatchLocationSheet(items: selectedItems) { message in
                    actions.toast = GalleryToast(message, .info)
                    finishSelection()
                }
            }
            .sheet(isPresented: $sheets.batchTagsOpen) {
                BatchTagAndRateSheet(items: selectedItems) { message in
                    actions.toast = GalleryToast(message, .info)
                }
            }
            .sheet(item: $sheets.shareLinkTarget) { CreateShareLinkSheet(target: $0) }
            .sheet(isPresented: $sheets.moveToFolderOpen) {
                MoveToFolderSheet(items: selectedItems) { message in
                    actions.toast = GalleryToast(message, .info)
                    finishSelection()
                }
            }
    }

    private func acceptDrop() {
        guard let drop = store.albumDrop, drop.payloads.first?.grid == grid.revision else { return }
        store.albumDrop = nil
        guard !actions.busy, drop.payloads.allSatisfy({ $0.grid == grid.revision }) else { return }
        let destinations = store.localAlbums + store.albums + store.folders
        guard let target = destinations.first(where: { $0.id == drop.target.id }),
              target.filter == drop.target.filter, target.acceptsDrop(online: store.api != nil && !store.offline) else {
            actions.message = "拖放目标已变化，请刷新后再试。"; return
        }
        let ids = Set(drop.payloads.flatMap(\.ids))
        let matches = selectedRows(ids)
        guard !matches.isEmpty, matches.count == ids.count else { return }
        let local = drop.target.localID != nil
        guard local || (store.api != nil && !store.offline) else {
            actions.message = "连接 NAS 后再加入相册。"; return
        }
        guard matches.allSatisfy({ local ? $0.local != nil : $0.remote != nil && $0.remote?.isMissing != true }) else {
            actions.message = local ? "仅能拖入本机已有的项目。请先下载未匹配的 NAS 照片。" :
                "请先把所选项目上传到当前 NAS，或按来源分别选择。"
            return
        }
        dropped = matches
        dropTarget = target
    }
}
