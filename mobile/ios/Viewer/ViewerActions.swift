import SwiftUI
import MapKit
import Photos
import PhotosUI
import ImageIO
import AVKit
import os

extension GalleryViewer {
    var filmstrip: some View {
        let low = max(0, index - 60)
        let high = min(items.count, index + 61)
        return GeometryReader { geo in
            ScrollViewReader { proxy in
                ScrollView(.horizontal) {
                    LazyHStack(spacing: 4) {
                        ForEach(low..<high, id: \.self) { i in
                            let selected = index == i
                            Button { index = i } label: {
                                GalleryImage(item: items[i])
                                    .frame(width: selected ? 50 : 44, height: 44)
                                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                    .overlay {
                                        if selected {
                                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                                .strokeBorder(.white, lineWidth: 2)
                                        }
                                    }
                                    .opacity(selected ? 1 : 0.65)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("第 \(i+1) 项").accessibilityAddTraits(selected ? .isSelected : [])
                            .id(i)
                        }
                    }
                    .padding(.horizontal, 16)
                    .frame(minWidth: geo.size.width)
                }
                .scrollIndicators(.hidden)
                .simultaneousGesture(
                    DragGesture(minimumDistance: 10)
                        .updating($scrubbing) { _, active, _ in active = true }
                        .onChanged { value in
                            guard abs(value.translation.width) > abs(value.translation.height) * 1.4 else { return }
                            if scrubOrigin == nil { scrubOrigin = index }
                            let step = Int((-value.translation.width / 18).rounded())
                            let target = max(0, min(items.count - 1, (scrubOrigin ?? index) + step))
                            if target != index { index = target }
                        }
                        .onEnded { _ in scrubOrigin = nil }
                )
                .sensoryFeedback(.selection, trigger: scrubOrigin != nil ? index : -1)
                .onChange(of: index, initial: true) { _, next in
                    withAnimation(scrubOrigin == nil ? transition : nil) {
                        proxy.scrollTo(next, anchor: .center)
                    }
                }
            }
        }
        .frame(height: 44)
    }

    @ViewBuilder var favoriteControl: some View {
        let favorite = store.favoriteState(for: current)
        let local = favorite.phone == true, nas = favorite.nas == true
        let hasBoth = favorite.paired, liked = favorite.liked
        Button(liked ? "取消收藏" : "收藏", systemImage: favorite.symbol) {
            actions.favorite([current], value: !liked, store: store, work: work, both: hasBoth)
        }
        .accessibilityValue(favorite.description)
        .disabled(current.local == nil && store.api?.session.isReadOnly != false)
        .foregroundStyle(liked ? Color.pink : .white)
        .symbolEffect(.bounce, value: liked)
        .sensoryFeedback(.impact(weight: .light), trigger: liked)
        .contextMenu {
            if hasBoth {
                Button(liked ? "两端取消收藏" : "两端都收藏", systemImage: "arrow.triangle.2.circlepath") {
                    actions.favorite([current], value: !liked, store: store, work: work, both: true)
                }
                Button(local ? "仅取消本机收藏" : "仅本机收藏", systemImage: "iphone") {
                    actions.favorite([current], value: !local, store: store, work: work)
                }
                Button(nas ? "仅取消 NAS 收藏" : "仅 NAS 收藏", systemImage: "externaldrive") {
                    actions.favorite([current], value: !nas, store: store, work: work, nas: true)
                }
            }
        }
    }

    func copyPicture() {
        guard !copying else { return }
        if current.remote != nil && store.hasUnlockedFolders {
            notice = String(localized: "请先锁定隐私文件夹，再复制图片。")
            return
        }
        copying = true
        let item = current, scope = store.visibleScope, access = store.api
        Task {
            defer { copying = false }
            do {
                let input = try await PictureSource.read(item, store: store, original: false, preferHDR: false)
                let edit = Adjustments.read(Adjustments.key(item, scope))
                let output = try await PictureRenderer.shared.render(input, edit: edit)
                guard store.visibleScope == scope, access?.matchesAccess(store.api) != false, item.id == current.id,
                      item.remote == nil || (access?.session.isLocked == false && access?.unlockCookie == nil) else { return }
                UIPasteboard.general.image = output
                queued = GalleryToast("已复制当前图片")
            } catch { notice = error.localizedDescription }
        }
    }

    func quickRate(_ mediaID: Int, value: Int) async {
        guard let api = store.api, !store.offline else { return }
        do {
            guard let remote = current.remote, remote.id == mediaID else { return }
            try await api.updateMetadata(mediaID, patch: MediaMetadataPatch(rating: value, expectedSourceVersion: remote.sourceVersion))
            guard api.matchesAccess(store.api) else { return }
            queued = GalleryToast(value == 0 ? "已清除评分" : "已评 \(value) 星")
        } catch {
            notice = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }

    func restore(_ photo: RemotePhoto) async {
        guard let api = store.api, !restoring else { return }
        restoring = true
        defer { restoring = false }
        do {
            try await store.downloads.saveToSystemPhotos([photo])
            queued = GalleryToast("已加入下载任务，可在相册页查看", .info)
        } catch {
            notice = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }
}
