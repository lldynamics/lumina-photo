import SwiftUI
import MapKit
import Photos
import PhotosUI
import ImageIO
import AVKit
import os

struct ViewerSelection: Identifiable {
    let id: String
    let items: [GalleryItem]
    let index: Int
}

@MainActor
struct ViewerPaging {
    let snapshot: () -> GridSnapshot
    let available: (_ newer: Bool) -> Bool
    let load: (_ newer: Bool) async -> Void
}

struct GalleryViewer: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(GalleryStore.self) var store
    @State var items: [GalleryItem]
    @State private var pageJob: Task<Void, Never>?
    @State private var pageIssue = false
    @State private var pageRequest = UUID()
    @State private var screenOwner = UUID()
    @State private var confirmScreen = false
    @State private var neighborCache = WallPreheater(large: true)
    @State private var lastDirection = 1
    @State private var priorID: String
    @State private var pageOrigin = 0
    private let paging: ViewerPaging?
    @State var index: Int
    @State var restoring = false
    @State private var removal: RemovalPlan?
    @State private var confirm = false
    @State var notice: String?
    @State var queued: GalleryToast?
    @EnvironmentObject var work: UploadModel
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var chrome = true
    @State private var zoomed = false
    @State private var fullIndex: Int?
    @State private var showInfo = false
    @State private var editing = false
    @State private var original = false
    @State private var similar = false
    @Environment(\.verticalSizeClass) private var vertical
    @State private var motion = false
    @State var actions = GalleryActions()
    var current: GalleryItem { items[index] }

    @State private var addToAlbum = false
    @State private var chooseCover = false
    @State private var showStatus = false
    @State private var shareLinkTarget: ShareTarget?
    @State private var showVaultImport = false
    @State var copying = false
    @State private var swipe = ViewerSwipe()
    @GestureState private var trackingSwipe = false
    private var dragOffset: CGSize { swipe.offset }
    private var pullUpAmount: CGFloat { swipe.pullUp }
    @GestureState private var heldItem: String?
    private var holdingLive: Bool { heldItem == current.id }
    private var playingLive: Bool { motion || holdingLive }
    @State var scrubOrigin: Int?
    @GestureState var scrubbing = false
    private let album: AlbumLink?
    private let moved: (String)->Void
    private let closeWindow: (() -> Void)?
    private let nativeZoomDismiss: Bool
    private let previewOnly: Bool

    init(selection: ViewerSelection, album: AlbumLink? = nil, paging: ViewerPaging? = nil, closeWindow: (() -> Void)? = nil,
         nativeZoomDismiss: Bool = false, previewOnly: Bool = false, moved: @escaping (String)->Void) {
        self.previewOnly = previewOnly
        self.closeWindow = closeWindow
        self.album = album
        self.nativeZoomDismiss = nativeZoomDismiss
        self.moved = moved
        self.paging = paging
        _items = State(initialValue: selection.items)
        _priorID = State(initialValue: selection.id)
        _index = State(initialValue: selection.index)
    }

    private func adopt(_ snapshot: GridSnapshot) {
        let anchor = current
        guard let next = snapshot.index[anchor.id] ?? anchor.remote.flatMap({ photo in
            snapshot.items.firstIndex { $0.remote?.id == photo.id }
        }) else { return }
        let shift = next - index
        if let origin = scrubOrigin { scrubOrigin = origin + shift }
        if fullIndex == index { fullIndex = next }
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) {
            items = snapshot.items
            // A page fetched before the HDR lookup may still have an unknown flag.
            // Keep the result only for a matching scan or a verified identical original.
            if let prior = anchor.remote, let known = prior.isHDR,
               let fresh = items[next].remote, fresh.isHDR == nil, fresh.isMissing != true, fresh.deletedAt == nil,
               prior.sourceVersion == fresh.sourceVersion, prior.sameMetadata(as: fresh),
               prior.sourceVersion != nil || prior.canRepresent(fresh) {
                items[next].remote?.isHDR = known
            }
            // Preserve the current scroll target across prepends and window eviction.
            pageOrigin -= shift
            index = next
        }
        moved(snapshot.items[next].id)
    }

    private func requestPage() {
        guard let paging, pageJob == nil else { return }
        let grid = paging.snapshot()
        let direction = ViewerEdge.direction(index: index, count: items.count,
            first: grid.firstNAS, last: grid.lastNAS, forward: lastDirection >= 0,
            hasNewer: paging.available(true), hasOlder: paging.available(false))
        pageIssue = false
        guard let newer = direction else { return }
        let request = UUID()
        let requestedID = current.id
        pageRequest = request
        pageJob = Task {
            await paging.load(newer)
            guard !Task.isCancelled, request == pageRequest else { return }
            pageJob = nil
            let fresh = paging.snapshot()
            if fresh.revision != grid.revision { adopt(fresh) }
            else if paging.available(newer) { pageIssue = true }
            // A fast swipe or scrub may have crossed to the opposite edge
            // while this request was still in flight. Recheck the current page.
            if current.id != requestedID { requestPage() }
        }
    }

    private struct Page {
        let index: Int
        let item: GalleryItem
        var id: String { item.id }
    }

    // Keep stable page numbers for the whole loaded range. LazyHStack creates
    // pages on demand and only the five nearest pages may load media.
    private var photoPages: some View {
        let photos = items, origin = pageOrigin
        let selection = Binding<Int?>(get: { pageOrigin + index }, set: { next in
            guard let next else { return }
            let target = next - pageOrigin
            if target != index && items.indices.contains(target) { index = target }
        })
        // Keep the whole swipe, including the side margins, in one scroll view.
        // Inset the media inside each full-width page so the last page stays aligned.
        return GeometryReader { frame in
            let width = frame.size.width + frame.safeAreaInsets.leading + frame.safeAreaInsets.trailing
            ScrollView(.horizontal) {
                LazyHStack(spacing: 0) {
                    ForEach(origin..<(origin + photos.count), id: \.self) { number in
                        let offset = number - origin
                        let page = Page(index: offset, item: photos[offset])
                        viewerPage(page)
                            .id(page.id)
                            .padding(.leading, frame.safeAreaInsets.leading)
                            .padding(.trailing, frame.safeAreaInsets.trailing)
                            .frame(width: width, height: frame.size.height)
                            .clipped()
                            .id(number)
                    }
                }
                .scrollTargetLayout()
            }
            .scrollIndicators(.hidden)
            .contentMargins(.horizontal, 0, for: .scrollContent)
            .scrollTargetBehavior(.paging)
            .scrollPosition(id: selection, anchor: .center)
            .ignoresSafeArea(.container, edges: .horizontal)
        }
    }

    @ViewBuilder private func viewerPage(_ page: Page) -> some View {
        let active = current.id == page.id
        if abs(page.index - index) > 2 {
            Color.black
        } else if active && page.item.video {
            MoviePage(item: page.item, immersive: !chrome) { withAnimation(transition) { chrome.toggle() } }
        } else if active && playingLive {
            if let local = page.item.local {
                LivePlayback(id: local.id) { if !holdingLive { motion = false } }
            } else {
                MoviePage(item: page.item, motion: true, onMotionFinished: { if !holdingLive { motion = false } })
            }
        } else {
            GalleryImage(item: page.item, large: true, tapped: {
                if current.id == page.id { withAnimation(transition) { chrome.toggle() } }
            }, zoomChanged: { zoom in
                guard current.id == page.id else { return }
                if zoom { swipe.interrupt() }
                zoomed = zoom
            }, active: active, qualityChanged: { loaded in
                if loaded && current.id == page.id { fullIndex = index }
                else if fullIndex == page.index { fullIndex = nil }
            })
        }
    }

    private func closeViewer() {
        if let closeWindow { closeWindow() } else { dismiss() }
    }
    private var locked: Bool { restoring || actions.busy || copying }
    private var dismissProgress: CGFloat {
        dragOffset.height > 0 ? min(1, dragOffset.height / 240) : 0
    }
    private var draggingDown: Bool { dragOffset.height > 4 }
    private var visible: Bool { (chrome || locked) && !draggingDown }
    var transition: Animation? { reduced ? nil : .easeInOut(duration: 0.22) }

    private var swipeBlocked: Bool { zoomed || locked || playingLive || scrubbing }

    private func resetSwipe() {
        withAnimation(reduced ? nil : .spring(response: 0.28, dampingFraction: 0.85)) {
            swipe = ViewerSwipe()
        }
    }

    private var verticalSwipeGesture: some Gesture {
        DragGesture(minimumDistance: 16, coordinateSpace: .global)
            .updating($trackingSwipe) { _, tracking, _ in tracking = true }
            .onChanged { value in
                swipe.update(value.translation, item: current.id, blocked: swipeBlocked,
                             nativeDismiss: nativeZoomDismiss, previewOnly: previewOnly)
            }
            .onEnded { value in
                let action = swipe.finish(value.translation, predicted: value.predictedEndTranslation,
                                          item: current.id, blocked: swipeBlocked)
                resetSwipe()
                switch action {
                case .dismiss: closeViewer()
                case .details: showInfo = true
                case nil: break
                }
            }
    }

    // The photo itself belongs to VisionKit for text selection and subject lift.
    // Only this control can start a press-and-hold preview. GestureState also
    // resets on cancellation, including interruption and page changes.
    private var liveControl: some View {
        let hold = LongPressGesture(minimumDuration: 0.32)
            .sequenced(before: DragGesture(minimumDistance: 0))
        return Label(playingLive ? "停止实况" : "实况", systemImage: playingLive ? "stop.circle" : "livephoto")
            .font(.caption.weight(.semibold)).foregroundStyle(.white)
            .padding(.horizontal, 12).padding(.vertical, 7)
            .background(.black.opacity(0.65), in: Capsule())
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
            .onTapGesture { motion.toggle() }
            .simultaneousGesture(hold.updating($heldItem) { phase, value, _ in
                if case .second(true, _) = phase { value = current.id }
            })
            .onChange(of: holdingLive) { _, holding in
                if holding { motion = false }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel(playingLive ? "停止实况" : "播放实况")
            .accessibilityHint("轻点切换播放，或按住播放、松开停止。长按照片可选择文字或主体。")
            .accessibilityAction { motion.toggle() }
            .accessibilityIdentifier("viewer.live")
            .sensoryFeedback(.impact(weight: .medium), trigger: playingLive)
            .id(current.id)
    }

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.opacity(max(0.06, 1 - Double(dismissProgress) * 0.88)).ignoresSafeArea()
                photoPages
                .simultaneousGesture(verticalSwipeGesture)
                .onChange(of: trackingSwipe) { _, tracking in
                    // SwiftUI can cancel a drag without calling onEnded.
                    if !tracking { resetSwipe() }
                }
                .onChange(of: swipeBlocked) { _, blocked in
                    if blocked { swipe.interrupt() }
                }
                .offset(dragOffset)
                .scaleEffect(reduced ? 1 : max(0.76, 1 - dismissProgress * 0.22))
                .overlay(alignment: .topLeading) {
                    if current.live && !current.video && !locked && (visible || playingLive) {
                        liveControl.padding(.leading, 12).padding(.top, 4)
                    }
                }
                .overlay(alignment: .bottom) {
                    if pullUpAmount > 10 && !showInfo {
                        Label(swipe.readyForDetails ? "松手查看照片信息" : "上滑查看照片信息", systemImage: "chevron.up")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 14).padding(.vertical, 7)
                            .background(.ultraThinMaterial, in: Capsule())
                            .padding(.bottom, 14)
                            .allowsHitTesting(false)
                            .transition(.opacity)
                    }
                }
                .sensoryFeedback(.selection, trigger: swipe.readyForDetails)
            }
            .ignoresSafeArea(.container, edges: visible ? [] : .all)
            .persistentSystemOverlays(visible ? .automatic : .hidden)
            .toolbarBackground(.ultraThinMaterial, for: .navigationBar)
            .onKeyPress(.escape) { guard !locked else { return .ignored }; closeViewer(); return .handled }
            .onChange(of:vertical,initial:true) { _, next in chrome = next != .compact }
            .focusable()
            .focusEffectDisabled()
            .onKeyPress(.leftArrow) {
                guard !locked, index > 0 else { return .ignored }
                index -= 1; return .handled
            }
            .onKeyPress(.rightArrow) {
                guard !locked, index+1 < items.count else { return .ignored }
                index += 1; return .handled
            }
            .onKeyPress(.space) {
                guard !locked, current.live, !current.video else { return .ignored }
                motion.toggle()
                return .handled
            }
            .onKeyPress(.delete) {
                guard !previewOnly, !locked, !store.changingPhotos else { return .ignored }
                motion = false
                removal = RemovalPlan([current], session: store.api?.session, queue: work.libraryQueue)
                return .handled
            }
            .onKeyPress(characters: CharacterSet(charactersIn: "fieFIE012345"), phases: .down) { press in
                guard !previewOnly, !locked, press.modifiers.isEmpty else { return .ignored }
                let ch = press.characters.lowercased()
                switch ch {
                case "f":
                    let favorite = store.favoriteState(for: current)
                    actions.favorite([current], value: !favorite.liked, store: store, work: work, both: favorite.paired)
                    return .handled
                case "i":
                    showInfo.toggle()
                    return .handled
                case "e":
                    guard !current.video else { return .ignored }
                    editing = true
                    return .handled
                case "0", "1", "2", "3", "4", "5":
                    guard let value = Int(ch), let remote = current.remote, store.api != nil, !store.offline else {
                        return .ignored
                    }
                    Task { await quickRate(remote.id, value: value) }
                    return .handled
                default:
                    return .ignored
                }
            }
            .allowsHitTesting(!locked)
            .accessibilityAction(.escape) { if !locked { closeViewer() } }
            .onChange(of: index) { old, next in
                if items.indices.contains(old) && items[old].id == priorID { lastDirection = next - old }
                priorID = current.id
            }
            .onChange(of: current.id) { _, _ in
                swipe.interrupt()
                zoomed = false; motion = false
                moved(current.id)
            }
            .onChange(of: playingLive) { _, playing in
                // Playback replaces the zoomable image with a movie.
                if playing { zoomed = false }
            }
            .onChange(of: scrubbing) { _, active in
                if !active { scrubOrigin = nil }
            }
            .onChange(of: paging?.snapshot().revision) { _, _ in
                if let paging, pageJob == nil { adopt(paging.snapshot()) }
            }
            .onDisappear { pageRequest = UUID(); pageJob?.cancel(); pageJob = nil; neighborCache.stop() }
            .modifier(DisplayControls(owner: screenOwner, current: current, confirm: $confirmScreen, notice: $notice))
            .task(id: current.remote?.isHDR == nil ? current.revision : nil) { await resolveHDR() }
            .task(id: current.revision) {
                guard !ProcessInfo.processInfo.isLowPowerModeEnabled else { neighborCache.stop(); return }
                do { try await Task.sleep(for: .milliseconds(120)) } catch { return }
                let order = lastDirection < 0 ? [index - 1, index + 1] : [index + 1, index - 1]
                let nearby = order.filter { items.indices.contains($0) }.map { items[$0] }
                await neighborCache.warm(nearby[...], store: store)
            }
            .overlay(alignment: .top) {
                if pageIssue {
                    Button("重试加载相邻照片", systemImage: "arrow.clockwise") { requestPage() }
                        .font(.caption).buttonStyle(.borderedProminent).padding(.top, 8)
                } else if pageJob != nil && (index == 0 || index == items.count - 1) {
                    ProgressView("加载相邻照片…").tint(.white).foregroundStyle(.white)
                }
            }
            .task(id: current.id) {
                requestPage()
                let photo = current, scope = store.visibleScope
                do { try await Task.sleep(for: .milliseconds(280)) } catch { return }
                if scope == store.visibleScope && !Task.isCancelled && current.id == photo.id {
                    if !previewOnly { store.remember([photo]) }
                }
            }
            .navigationTitle(current.date == .distantPast ? "日期未知" : current.date.formatted(date: .abbreviated, time: .shortened))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(visible ? .visible : .hidden, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("完成") { closeViewer() }.disabled(locked)
                }
                if locked {
                    ToolbarItem(placement: .topBarTrailing) { ProgressView() }
                }
                if current.video || current.live {
                    ToolbarItem(placement: .topBarTrailing) {
                        AirPlayButton().frame(width: 44, height: 44).accessibilityLabel("隔空播放")
                    }
                }
            }
            .removalSheet($removal, onChange: closeViewer)
            .onChange(of: store.changeGeneration) { _, _ in
                guard removal == nil else { return }
                if let id = current.remote?.id, store.trashedIDs.contains(id) { closeViewer() }
                else if let id = current.local?.id {
                    let missing = store.localOffsets.map { $0[id] == nil } ?? !store.local.contains(where: { $0.id == id })
                    if missing { closeViewer() }
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if visible && previewOnly {
                    VStack(spacing: 8) {
                        if items.count > 1 && vertical != .compact { filmstrip }
                        Label("只读预览 · 返回清单后核验并移除", systemImage: "eye")
                            .font(.footnote).padding(.bottom, 8)
                            .accessibilityIdentifier("backup.previewOnly")
                    }
                } else if visible { bottom.transition(.opacity) }
            }
            .sheet(isPresented: $addToAlbum) { AlbumStudio(items: [current]) }
            .sheet(isPresented: $chooseCover) { CoverPicker(item: current) { queued = GalleryToast($0, .info) } }
            .sheet(isPresented: $showStatus) {
                StatusSheet(item: current, verified: { fresh in
                    guard items.indices.contains(index), let prior = current.remote,
                          case .available(let updated) = OriginalCheck.resolve(prior, found: fresh) else { return }
                    items[index].remote = updated
                })
            }
            .sheet(item: $shareLinkTarget) { CreateShareLinkSheet(target: $0) }
            .sheet(isPresented: $showVaultImport) {
                QuickVaultImportSheet(items: [current]) { queued = GalleryToast($0, .info) }
            }
            .fullScreenCover(isPresented:$editing) { PhotoStudio(item:current) }
            .fullScreenCover(isPresented:$original) { PhotoStudio(item:current,original:true) }
            .sheet(isPresented:$similar) { SimilarBrowser(reference:current) }
            .sheet(isPresented: $showInfo) {
                PhotoDetails(item: current).presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
            }
            .alert("保存原件到系统相册？", isPresented: $confirm) {
                Button("取消", role: .cancel) {}
                Button("保存") {
                    if let remote = current.remote { Task { await restore(remote) } }
                }
            } message: {
                Text(current.remote?.systemSaveNotice ?? "")
            }
            .galleryToast($queued)
            .alert("保存到相册", isPresented: Binding(get: { notice != nil }, set: { if !$0 { notice = nil } })) {
                Button("好") { notice = nil }
            } message: { Text(notice ?? "") }
        }
        .preferredColorScheme(.dark).tint(Color(red:0.29,green:0.85,blue:0.8))
        .interactiveDismissDisabled(locked)
        #if targetEnvironment(simulator)
        .task {
            guard !previewOnly else { return }
            if let tab = ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"], ["editor", "wipe"].contains(tab) {
                try? await Task.sleep(for:.milliseconds(800))
                editing = true
            }
            if ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"] == "info" {
                try? await Task.sleep(for: .milliseconds(950))
                if !Task.isCancelled { showInfo = true }
            }
        }
        #endif
        .statusBarHidden(!visible)
        .galleryPresentation(actions)
    }

    private var bottom: some View {
        let compactLandscape = vertical == .compact
        return VStack(spacing: compactLandscape ? 4 : 8) {
            if !compactLandscape {
                statusPill
            }
            if items.count > 1 && !compactLandscape {
                filmstrip
            }

            ViewerGlassContainer {
                HStack(spacing: compactLandscape ? 10 : 0) {
                    if compactLandscape {
                        statusPill
                        Spacer(minLength: 8)
                    }
                    // Share stands alone on the leading edge, like the system Photos viewer.
                    Button("分享", systemImage: "square.and.arrow.up") { actions.share([current], store: store) }
                        .viewerGroup(compact: compactLandscape)
                    if !compactLandscape { Spacer(minLength: 8) }
                    HStack(spacing: 0) {
                        favoriteControl
                        Button("信息", systemImage: "info.circle") { showInfo = true }
                        if !current.video {
                            Button("编辑", systemImage: "slider.horizontal.3") { editing = true }
                        }
                        if let remote = current.remote, current.local == nil {
                            Button("存到系统相册", systemImage: "square.and.arrow.down") { confirm = true }
                                .disabled(store.offline || remote.isMissing == true)
                        }
                    }.viewerGroup(compact: compactLandscape)
                    if !compactLandscape { Spacer(minLength: 8) }
                    HStack(spacing: 0) {
                        toolsMenu
                        Button {
                            motion = false
                            removal = RemovalPlan([current], session: store.api?.session, queue: work.libraryQueue)
                        } label: {
                            Label("删除", systemImage: "trash").foregroundStyle(Color(red: 1.0, green: 0.45, blue: 0.45))
                        }
                        .disabled(store.changingPhotos)
                    }.viewerGroup(compact: compactLandscape)
                }
            }.buttonStyle(ViewerActionStyle(compact: compactLandscape)).labelStyle(.iconOnly)
                .frame(maxWidth: compactLandscape ? .infinity : 460)
                .padding(.horizontal, compactLandscape ? 14 : 18)
        }
        .padding(.top, compactLandscape ? 6 : 14).padding(.bottom, compactLandscape ? 4 : 6)
        .disabled(locked)
        .background {
            LinearGradient(
                stops: [
                    .init(color: .clear, location: 0),
                    .init(color: .black.opacity(0.62), location: 0.35),
                    .init(color: .black.opacity(0.9), location: 1)
                ],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea(edges: .bottom)
        }
    }

    private func resolveHDR() async {
        guard !previewOnly, !current.video, !current.isHDR, let remote = current.remote,
              remote.isMissing != true, remote.deletedAt == nil, remote.isHDR == nil,
              let api = store.api else { return }
        // Older servers and offline catalogs may not have indexed this field.
        // Never download an original just to draw the badge.
        do {
            try await Task.sleep(for: .milliseconds(400))
            guard api.matchesAccess(store.api), remote.revision == current.remote?.revision else { return }
            var hasHDR: Bool?
            if let file = await OfflineFiles.shared.file(remote, session: api.session) {
                let gainMap = await Task.detached(priority: .utility) {
                    CaptureInfo(CGImageSourceCreateWithURL(file as CFURL, nil)).hasGainMap
                }.value
                if gainMap { hasHDR = true }
            }
            if hasHDR == nil && !store.offline {
                try Task.checkCancellation()
                let fresh: RemotePhoto = try await api.get("media/\(remote.id)/hdr")
                guard fresh.sameMetadata(as: remote), fresh.isMissing != true, fresh.deletedAt == nil,
                      remote.sourceVersion == nil || fresh.sourceVersion == remote.sourceVersion else { return }
                hasHDR = fresh.isHDR
            }
            guard !Task.isCancelled, api.matchesAccess(store.api), remote.revision == current.remote?.revision,
                  current.remote?.isHDR == nil, let hasHDR else { return }
            items[index].remote?.isHDR = hasHDR
        } catch {
            if !Task.isCancelled { await store.handle(error, scope: api.session.scope) }
        }
    }

    private var statusPill: some View {
        let signal = store.signal(current, work: work)
        // Reduced preview quality is worth a word; full detail stays one tap away in the status sheet.
        let preview = !current.video && !playingLive && fullIndex != index
            && current.local == nil && !store.hasOfflineCopy(current.remote)
        return HStack(spacing: 6) {
            Button { showStatus = true } label: {
                HStack(spacing: 6) {
                    StatusGlyph(state: signal)
                    if signal == .failed || signal == .missing { Text(signal.rawValue) }
                    if preview { Text("NAS 预览") }
                    Text("\(index + 1)/\(items.count)").monospacedDigit().foregroundStyle(.white.opacity(0.75))
                }
                .contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityLabel("照片状态，\(signal.rawValue)").accessibilityHint("查看原件位置与备份状态")
            if let badge = current.rawBadge, !current.video {
                Button { original = true } label: {
                    Text(badge).font(.caption2.bold())
                        .padding(.horizontal, 5).padding(.vertical, 1)
                        .background(.white.opacity(0.22), in: Capsule())
                }.buttonStyle(.plain).accessibilityLabel("查看 \(badge) 原图")
            }
            if current.isHDR && !current.video {
                Text("HDR").font(.caption2.bold())
                    .padding(.horizontal, 5).padding(.vertical, 1)
                    .background(.yellow.opacity(0.24), in: Capsule())
            }
        }
        .font(.caption.weight(.medium))
        .lineLimit(1)
        .minimumScaleFactor(0.85)
        .foregroundStyle(.white.opacity(0.88))
        .padding(.horizontal, 12).padding(.vertical, 5)
        .background(.ultraThinMaterial, in: Capsule())
    }

    private var toolsMenu: some View {
        Menu {
            if !current.video {
                Button("编辑照片",systemImage:"slider.horizontal.3") { editing = true }
                Button("查看原图",systemImage:"photo") { original = true }
                if UIDevice.current.userInterfaceIdiom == .pad {
                    let display = PhotoPresentation.shared
                    if display.lease != nil {
                        Button("停止外接屏展示", systemImage: "display") { display.stop() }
                    } else {
                        Button("在外接屏展示", systemImage: "display") {
                            if display.connected { confirmScreen = true }
                            else { notice = "请连接一个独立外接屏，再开始展示。镜像模式下请先关闭镜像。" }
                        }.keyboardShortcut("p", modifiers: [.command, .shift])
                    }
                }
                WidgetExclusion(item: current)
                Button("查找相似照片",systemImage:"rectangle.stack") { similar = true }
                Button("复制图片", systemImage: "doc.on.doc") { copyPicture() }.keyboardShortcut("c")
            }
            Button("加入相册", systemImage: "rectangle.stack.badge.plus") { addToAlbum = true }
            Button("加入私密相册", systemImage: "lock.fill") { showVaultImport = true }
                .disabled(current.local == nil && (store.offline || current.remote?.isMissing == true))
            if let remote = current.remote, store.api != nil, !store.offline {
                Button("生成分享外链", systemImage: "link") {
                    shareLinkTarget = .selection([remote.id], title: remote.filename)
                }
            }
            Button("设为相册封面", systemImage: "photo.on.rectangle") {
                if let album, !album.locked, album.members == nil,
                   let lid = album.filter["libraryId"].flatMap(Int.init),
                   let remote = current.remote,
                   let api = store.api, !store.offline {
                    AlbumPreferences.cover(current, for: album, scope: store.visibleScope)
                    let path = album.filter["folderPath"] ?? ""
                    Task {
                        do {
                            try await api.setFolderCover(libraryId: lid, folderPath: path, coverMediaId: remote.id)
                            await store.refreshRemote()
                            queued = GalleryToast("已同步设为「\(album.title)」的服务端封面")
                        } catch {
                            queued = GalleryToast("已设为本机封面（服务端同步失败：\(error.localizedDescription)）", .warning)
                        }
                    }
                } else if let album, !album.locked, album.members == nil,
                          album.localID != nil || album.subset != nil || album.filter["albumId"] != nil {
                    AlbumPreferences.cover(current, for: album, scope: store.visibleScope)
                    queued = GalleryToast("已设为「\(album.title)」的封面")
                } else { chooseCover = true }
            }.disabled(current.video && current.local == nil && store.offline)
        } label: { Label("照片工具", systemImage: "ellipsis.circle") }
    }

}

/// Icon buttons inside a viewer action group. The group, not each button, draws the backdrop.
private struct ViewerActionStyle: ButtonStyle {
    var compact = false
    func makeBody(configuration: Configuration) -> some View {
        let side: CGFloat = compact ? 38 : 44
        configuration.label.font(compact ? .callout : .title3).frame(width: side, height: side)
            .contentShape(Rectangle())
            .opacity(configuration.isPressed ? 0.6 : 1)
    }
}

private struct ViewerGroupChrome: ViewModifier {
    let compact: Bool
    func body(content: Content) -> some View {
        let padded = content.padding(.horizontal, compact ? 2 : 4)
        if #available(iOS 26, *) {
            padded.glassEffect(.regular.interactive(), in: Capsule())
        } else {
            padded.background(.ultraThinMaterial, in: Capsule())
        }
    }
}

private extension View {
    func viewerGroup(compact: Bool) -> some View { modifier(ViewerGroupChrome(compact: compact)) }
}

/// Lets neighbouring Liquid Glass groups blend and morph together on iOS 26.
private struct ViewerGlassContainer<Content: View>: View {
    @ViewBuilder let content: () -> Content
    var body: some View {
        if #available(iOS 26, *) { GlassEffectContainer(spacing: 12) { content() } }
        else { content() }
    }
}
