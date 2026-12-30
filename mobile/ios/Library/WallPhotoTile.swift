import SwiftUI

// Cells report user intent to the wall, which owns selection and presentation.
struct WallPhotoCommands {
    let tap: (GalleryItem) -> Void
    let open: (GalleryItem) -> Void
    let separate: (GalleryItem) -> Void
    let selectOnly: (GalleryItem) -> Void
    let showStatus: (GalleryItem) -> Void
    let requestRemoval: ([GalleryItem]) -> Void
}

struct WallPhotoTile: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.supportsMultipleWindows) private var multiwindow
    private let uploadSummary = UploadRootSummary.shared

    let item: GalleryItem
    let grid: GridSnapshot
    let album: AlbumLink?
    let home: Bool
    let count: Int
    let masonry: Bool
    let cornerStyle: TileCornerStyle
    let zoom: Namespace.ID
    let marker: MarkerStyle
    let highlight: OCRHit?
    let availability: OfflineAvailability?
    let selecting: Bool
    let selected: Bool
    let focused: Bool
    let measure: Bool
    let actions: GalleryActions
    let commands: WallPhotoCommands

    private func thumbnail(favorite: PhotoFavoriteState) -> some View {
        let selection: Bool? = selecting ? selected : nil
        return Color.clear.aspectRatio(masonry ? item.aspect : 1, contentMode: .fit)
            .overlay { Tile(item: item, selected: selection, dense: count >= 5, cornerRadius: cornerStyle.radius, precomputedFavorite: favorite) }
            .clipShape(RoundedRectangle(cornerRadius: cornerStyle.radius, style: .continuous))
            .overlay(alignment: .bottom) { caption(item) }
            .contentShape([.interaction, .accessibility], Rectangle())
            .galleryZoomSource(item.id, namespace: zoom, radius: cornerStyle.radius)
    }

    private func photoButton(signal: LibrarySignal, favorite: PhotoFavoriteState) -> some View {
        Button { commands.tap(item) } label: { thumbnail(favorite: favorite) }
        .buttonStyle(.plain)
        .modifier(TabletClick(enabled: UIDevice.current.userInterfaceIdiom == .pad && !selecting,
                              single: { commands.tap(item) }, double: { commands.separate(item) }))
        .overlay {
            if focused {
                Rectangle().strokeBorder(Color.accentColor, lineWidth: 3).allowsHitTesting(false)
            }
        }
        .overlay(alignment: .topTrailing) {
            tileStatus(signal, count: count)
        }
        .background {
            if measure {
                GeometryReader { geo in
                    Color.clear.preference(key: TileFrames.self, value: [item.id: geo.frame(in: .named("photoWall"))])
                }
            }
        }
        .modifier(PhotoDrag(active: sizeClass == .regular && !selecting, item: item,
                            payload: AlbumDrag(grid: grid.revision, ids: [item.id])))
        .disabled(actions.busy)
    }

    var body: some View {
        let signal = store.signal(item, queueStates: uploadSummary.queueStates)
        let favorite = store.favoriteState(for: item)
        let date = WallTileDateFormat.string(for: item.date)
        photoButton(signal: signal, favorite: favorite)
            .accessibilityIdentifier("gallery.tile")
            .accessibilityLabel(item.wallMediaLabel + " " + date)
            .accessibilityValue(accessibleState(signal: signal, favorite: favorite))
            .accessibilityAction(named: "查看照片状态") { commands.showStatus(item) }
            .accessibilityAction(named: "删除") { commands.requestRemoval([item]) }
            .accessibilityAddTraits(selected ? .isSelected : [])
            .contextMenu {
                tileMenu(item)
            } preview: {
                tilePreview(item)
            }
    }

    @ViewBuilder private func tileMenu(_ item: GalleryItem) -> some View {
        if !selecting {
            Button("打开照片", systemImage: "rectangle.expand.vertical") { commands.open(item) }
            if multiwindow {
                Button("在新窗口打开", systemImage: "macwindow.badge.plus") { commands.separate(item) }
            }
            Button("分享", systemImage: "square.and.arrow.up") { actions.share([item], store: store) }
            Button("照片状态", systemImage: "info.circle") { commands.showStatus(item) }
            if home, let i = grid.index[item.id], let day = grid.day(at:i) {
                Menu("设为时间线封面",systemImage:"photo") {
                    let keys = [String(day.id.prefix(4)),WallDate.month(day.id),day.id]
                    ForEach(Array(LibraryScale.allCases.prefix(3).enumerated()),id:\.offset) { offset, level in
                        Button(level.rawValue + "封面") {
                            UserDefaults.standard.set(item.id,forKey:PeriodArt.preference(grid,keys[offset]))
                            actions.toast = GalleryToast("已设为" + level.rawValue + "封面")
                        }
                    }
                }
            }
            Button("选择", systemImage: "checkmark.circle") { commands.selectOnly(item) }
            if let album, !album.locked, album.members == nil {
                Button("设为相册封面", systemImage: "photo") {
                    AlbumPreferences.cover(item, for: album, scope: store.visibleScope)
                    if let lid = album.filter["libraryId"].flatMap(Int.init),
                       let remote = item.remote,
                       let api = store.api, !store.offline {
                        let path = album.filter["folderPath"] ?? ""
                        Task {
                            do {
                                try await api.setFolderCover(libraryId: lid, folderPath: path, coverMediaId: remote.id)
                                await store.refreshRemote()
                                actions.toast = GalleryToast("已同步设为「\(album.title)」的服务端封面")
                            } catch {
                                actions.toast = GalleryToast("已设为本机封面（服务端同步失败：\(error.localizedDescription)）", .warning)
                            }
                        }
                    } else {
                        actions.toast = GalleryToast("已设为「\(album.title)」的封面")
                    }
                }
            }
            if let album, AlbumMembershipActions.canRemoveFrom(album) {
                Button("从本相册移出", systemImage: "rectangle.stack.badge.minus") {
                    guard !actions.busy else { return }
                    actions.busy = true
                    Task {
                        defer { actions.busy = false }
                        do {
                            let removal = try await AlbumMembershipActions.prepareRemoval([item], from: album, store: store)
                            try await removal.apply(to: store)
                            actions.toast = GalleryToast(String(localized: "已从「\(album.title)」移出"))
                        } catch { actions.message = error.localizedDescription }
                    }
                }.disabled(actions.busy || (album.filter["albumId"] != nil && (store.offline || store.api?.session.isReadOnly != false)))
            }
            Divider()
            Button("删除", systemImage: "trash", role: .destructive) { commands.requestRemoval([item]) }
                .disabled(store.changingPhotos || actions.busy)
        }
    }

    @ViewBuilder private func tileStatus(_ state: LibrarySignal, count: Int) -> some View {
        if !selecting && marker.shows(state) {
            let glyph = StatusGlyph(state: state).font(.caption.bold()).dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                .frame(width: 23, height: 23)
                .background(.regularMaterial, in: Circle()).padding(4)
            if count >= 4 {
                glyph.allowsHitTesting(false).accessibilityHidden(true)
            } else {
                Button { commands.showStatus(item) } label: {
                    glyph.frame(width: 44, height: 44, alignment: .topTrailing).contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityLabel(String(localized: "查看照片状态，") + state.displayTitle)
            }
        }
    }

    @ViewBuilder private func caption(_ item: GalleryItem) -> some View {
        if let label = availability {
            Text(label.displayTitle).font(.caption2.weight(.semibold)).lineLimit(1)
                .foregroundStyle(.white).padding(.horizontal, 5).padding(.vertical, 2)
                .background(.black.opacity(0.7), in: Capsule()).padding(3)
        } else if let hit = highlight {
            OCRCaption(hit: hit)
        }
    }

    private func accessibleState(signal: LibrarySignal, favorite: PhotoFavoriteState) -> String {
        let text = availability?.displayTitle ?? signal.displayTitle
        let desc = favorite.description
        return desc.isEmpty ? text : text + "，" + desc
    }

    private func tilePreview(_ item: GalleryItem) -> some View {
        // UIKit presents previews in a separate hosting hierarchy.
        let ratio = max(0.1, min(10, item.aspect))
        let width: CGFloat = sizeClass == .regular ? 344 : 292
        let height: CGFloat = sizeClass == .regular ? 414 : 334
        return Group {
            if item.video {
                VideoHoverPreview(item: item)
            } else {
                GalleryImage(item: item, cover: true)
            }
        }
        .environment(store)
        .frame(width: min(width, height * ratio), height: min(height, width / ratio))
        .clipped().accessibilityHidden(true)
    }
}

private extension View {
    @ViewBuilder func galleryZoomSource(_ id: String, namespace: Namespace.ID, radius: CGFloat = 0) -> some View {
        if #available(iOS 18, *) {
            matchedTransitionSource(id: id, in: namespace) { config in
                config.clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
            }
        } else { self }
    }
}

struct WallDayTiles<Cell: View>: View {
    let grid: GridSnapshot
    let day: TimelineDay
    let zoom: Namespace.ID
    let cornerStyle: TileCornerStyle
    let showAll: Bool
    let expand: () -> Void
    @ViewBuilder let tile: (GalleryItem) -> Cell

    var body: some View {
        if showAll || day.stacks.isEmpty {
            ForEach(grid.items[day.range]) { item in tile(item) }
        } else {
            let (stackStarts, hiddenOffsets) = stackLookup
            ForEach(grid.items[day.range]) { item in
                let offset = (grid.index[item.id] ?? 0) - day.range.lowerBound
                if let stackCount = stackStarts[offset] {
                    Button { expand() } label: {
                        Color.clear.aspectRatio(1,contentMode:.fit)
                            .overlay { Tile(item:item,selected:nil,cornerRadius: cornerStyle.radius) }
                            .clipShape(RoundedRectangle(cornerRadius: cornerStyle.radius, style: .continuous))
                            .overlay(alignment:.bottomLeading) {
                                Label("\(stackCount)",systemImage:"square.stack.fill").font(.caption.bold())
                                    .padding(6).foregroundStyle(.white).background(.black.opacity(0.66),in:Capsule()).padding(4)
                            }
                            .galleryZoomSource(item.id, namespace: zoom, radius: cornerStyle.radius)
                    }.buttonStyle(.plain).accessibilityLabel("展开连拍或相似照片，\(stackCount) 项")
                } else if !hiddenOffsets.contains(offset) {
                    tile(item)
                }
            }
        }
    }

    private var stackLookup: ([Int: Int], Set<Int>) {
        var starts = [Int: Int]()
        var hidden = Set<Int>()
        for range in day.stacks {
            starts[range.lowerBound] = range.count
            for idx in (range.lowerBound + 1)..<range.upperBound { hidden.insert(idx) }
        }
        return (starts, hidden)
    }
}
