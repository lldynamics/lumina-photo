import SwiftUI

enum PhotoCommand { case compare, adjust, download, share, album, favorite, unmark, movie, copies, delete, batchDate, batchLocation, batchTags, removeFromAlbum, shareLink, moveToFolder, vault }

struct SelectionTools: View {
    let selection: PhotoSelection
    var canRemoveFromAlbum = false
    var nasReadOnly = false
    let perform: (PhotoCommand) -> Void

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { commands }.fixedSize(horizontal: true, vertical: false)
            ScrollView(.horizontal) {
                HStack(spacing: 8) { commands }
            }.scrollIndicators(.hidden)
        }.buttonStyle(.plain).foregroundStyle(.tint).disabled(selection.items.isEmpty)
    }

    @ViewBuilder private var commands: some View {
        let hasLocal = selection.items.contains { $0.local != nil }
        let hasWritableNAS = !nasReadOnly && selection.items.contains { $0.remote != nil }
        if selection.canCompare { button("对比", "rectangle.split.2x1", .compare) }
        else if selection.stills.count >= 2 { button("批量调整", "slider.horizontal.3", .adjust) }
        if !selection.downloads.isEmpty {
            button("下载", "square.and.arrow.down", .download)
                .accessibilityHint("仅下载 \(selection.downloads.count) 个未匹配本机的 NAS 项目")
        }
        button("分享", "square.and.arrow.up", .share).disabled(selection.unavailable > 0)
        button("加入相册", "rectangle.stack.badge.plus", .album).disabled(!selection.canAdd || (nasReadOnly && !hasLocal))
        Menu {
            if selection.stills.count >= 2 && selection.canCompare {
                Button("批量调整照片", systemImage: "slider.horizontal.3") { perform(.adjust) }
            }
            Button("制作回忆视频", systemImage: "film.stack") { perform(.movie) }
                .disabled(selection.stills.isEmpty)
            Button("加入收藏", systemImage: "heart") { perform(.favorite) }
                .disabled(!hasLocal && !hasWritableNAS)
            Button("取消收藏", systemImage: "heart.slash") { perform(.unmark) }
                .disabled(!hasLocal && !hasWritableNAS)
            Button("调整拍摄时间", systemImage: "calendar.badge.clock") { perform(.batchDate) }
                .disabled(!hasLocal && !hasWritableNAS)
            Button("批量编辑地点", systemImage: "mappin.and.ellipse") { perform(.batchLocation) }
                .disabled(!hasLocal && !hasWritableNAS)
            if !nasReadOnly {
                Button("标签与星级评分", systemImage: "tag") { perform(.batchTags) }
                    .disabled(selection.items.allSatisfy { $0.remote == nil })
                Button("生成分享外链", systemImage: "link") { perform(.shareLink) }
                    .disabled(selection.items.allSatisfy { $0.remote == nil })
                Button("整理到 NAS 文件夹", systemImage: "folder") { perform(.moveToFolder) }
                    .disabled(selection.items.allSatisfy { $0.remote == nil })
            }
            Button("加入私密相册", systemImage: "lock.fill") { perform(.vault) }
                .disabled(selection.unavailable > 0)
            if canRemoveFromAlbum && (!nasReadOnly || hasLocal) {
                Divider()
                Button("从本相册移出", systemImage: "rectangle.stack.badge.minus", role: .destructive) {
                    perform(.removeFromAlbum)
                }
            }
            if UIDevice.current.userInterfaceIdiom == .pad {
                Button("批量拖出副本", systemImage: "hand.draw") { perform(.copies) }
                    .keyboardShortcut("e", modifiers: [.command, .shift]).disabled(selection.unavailable > 0)
            }
        } label: { mark("更多", "ellipsis.circle") }
        Divider().frame(height: 24)
        Button(role: .destructive) { perform(.delete) } label: {
            mark("删除", "trash").foregroundStyle(.red)
        }.disabled(!hasLocal && !hasWritableNAS)
    }

    private func button(_ title: String, _ symbol: String, _ command: PhotoCommand) -> some View {
        Button { perform(command) } label: { mark(title, symbol) }
    }

    private func mark(_ title: String, _ symbol: String) -> some View {
        VStack(spacing: 4) {
            Image(systemName: symbol).font(.body.weight(.medium)).accessibilityHidden(true)
            Text(title).font(.caption.weight(.medium)).fixedSize()
        }.frame(minWidth: 48, minHeight: 48).contentShape(Rectangle())
    }
}
