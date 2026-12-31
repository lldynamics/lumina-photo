import SwiftUI

struct WallInspectorPane: View {
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    @Environment(\.dynamicTypeSize) private var type
    @Environment(\.supportsMultipleWindows) private var multiwindow

    let focused: GalleryItem
    let actions: GalleryActions
    let commands: WallPhotoCommands
    let selectedCount: Int?
    let isSelected: Bool
    let ratingRevision: Int
    let isOLED: Bool
    let close: () -> Void
    let edit: () -> Void
    let share: (ShareTarget) -> Void
    let toggleSelection: () -> Void
    let addToAlbum: () -> Void

    var body: some View {
        let favorite = store.favoriteState(for: focused)
        let writableNAS = store.api?.session.isReadOnly == false
        let canEdit = focused.local != nil || writableNAS
        let isLiked = favorite.liked
        VStack(spacing: 0) {
            HStack {
                if let selectedCount { Text("已选 \(selectedCount) 项").font(.headline) }
                else { Text("照片信息").font(.headline) }
                Spacer()
                Button("关闭信息栏", systemImage: "xmark.circle.fill") {
                    close()
                }.labelStyle(.iconOnly).foregroundStyle(.secondary).frame(width: 44, height: 44)
            }.padding(.leading, 12)
            Button { commands.open(focused) } label: {
                GalleryImage(item: focused, cover: true).frame(height: 164).clipped()
            }.accessibilityLabel("打开照片").buttonStyle(.plain)
            HStack(spacing: 6) {
                Button {
                    actions.favorite([focused], value: !isLiked, store: store, work: work,
                                     both: favorite.paired)
                } label: {
                    Image(systemName: favorite.symbol)
                        .foregroundStyle(isLiked ? Color.pink : Color.primary)
                        .frame(maxWidth: .infinity, minHeight: 44)
                }
                .tint(isLiked ? .pink : nil)
                .disabled(!canEdit)
                .accessibilityLabel(isLiked ? "取消收藏" : "收藏")
                if !focused.video {
                    Button { edit() } label: {
                        Image(systemName: "slider.horizontal.3").frame(maxWidth: .infinity, minHeight: 44)
                    }.accessibilityLabel("编辑照片")
                }
                if multiwindow {
                    Button { commands.separate(focused) } label: {
                        Image(systemName: "macwindow.badge.plus").frame(maxWidth: .infinity, minHeight: 44)
                    }.accessibilityLabel("在新窗口打开")
                }
                if let remote = focused.remote, writableNAS, !store.offline {
                    Button {
                        share(.selection([remote.id], title: remote.filename))
                    } label: {
                        Image(systemName: "link").frame(maxWidth: .infinity, minHeight: 44)
                    }.accessibilityLabel("生成分享外链")
                }
                Button(role: .destructive) { commands.requestRemoval([focused]) } label: {
                    Image(systemName: "trash").frame(maxWidth: .infinity, minHeight: 44)
                }
                .tint(.red)
                .disabled(!canEdit || store.changingPhotos || actions.busy)
                .accessibilityLabel("删除")
            }
            .buttonStyle(.bordered)
            .padding(.horizontal, 10).padding(.top, 8)
            let layout = type.isAccessibilitySize
                ? AnyLayout(VStackLayout(spacing: 6)) : AnyLayout(HStackLayout(spacing: 6))
            layout {
                Button(isSelected ? "取消选中" : "选中", systemImage: "checkmark.circle") {
                    toggleSelection()
                }
                Button("加入相册", systemImage: "rectangle.stack.badge.plus") {
                    addToAlbum()
                }.disabled(!canEdit)
            }.font(.subheadline).buttonStyle(.bordered).padding(.vertical, 6)
            Text("方向键切换 · F 收藏 · 0–5 评星").font(.caption2).foregroundStyle(.secondary)
            PhotoDetails(item: focused).id(focused.id + String(ratingRevision))
        }.background(isOLED ? Color.black : Color(uiColor: .secondarySystemBackground))
    }
}
