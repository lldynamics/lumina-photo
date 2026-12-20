import Photos
import SwiftUI
import UIKit

@MainActor
final class PhotoDisplaySceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene, session.role == .windowExternalDisplayNonInteractive else { return }
        let window = UIWindow(windowScene: scene)
        window.backgroundColor = .black
        window.rootViewController = UIHostingController(
            rootView: DisplaySurface(screen: session.persistentIdentifier).environment(GalleryStore.shared)
        )
        window.rootViewController?.view.backgroundColor = .black
        self.window = window
        window.isHidden = false
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        guard window != nil else { return }
        PhotoPresentation.shared.connect(scene.session.persistentIdentifier)
    }
    func sceneWillResignActive(_ scene: UIScene) {
        PhotoPresentation.shared.disconnect(scene.session.persistentIdentifier)
    }
    func sceneDidDisconnect(_ scene: UIScene) {
        PhotoPresentation.shared.disconnect(scene.session.persistentIdentifier)
        window?.isHidden = true
        window = nil
    }
}

@Observable @MainActor
final class PhotoPresentation {
    static let shared = PhotoPresentation()
    private var screens = Set<String>()
    private(set) var lease: DisplayLease?
    private var item: GalleryItem?
    var connected: Bool { screens.count == 1 }

    func connect(_ id: String) {
        if screens.insert(id).inserted { stop() }
    }
    func disconnect(_ id: String) {
        if screens.remove(id) != nil { stop() }
    }
    func stop(owner: UUID? = nil) {
        guard owner == nil || lease?.owner == owner else { return }
        item = nil
        lease = nil
    }
    func start(_ photo: GalleryItem, owner: UUID, store: GalleryStore) -> Bool {
        guard connected, let screen = screens.first, lease == nil else { return false }
        lease = DisplayLease(owner: owner, scope: store.visibleScope, screen: screen)
        advance(photo, owner: owner, store: store)
        return lease != nil
    }
    func advance(_ photo: GalleryItem, owner: UUID, store: GalleryStore) {
        guard let lease, lease.owner == owner else { return }
        item = photo
        if current(on: lease.screen, store: store) == nil { stop() }
    }
    func current(on screen: String, store: GalleryStore) -> GalleryItem? {
        guard let item, let lease, screens.contains(screen),
              lease.allows(item, on: screen, current: store.visibleScope, expires: store.api?.session.expires,
                           canRead: store.canRead, unlocked: store.hasUnlockedFolders) else { return nil }
        return item
    }
}

private struct DisplaySurface: View {
    @Environment(GalleryStore.self) private var store
    let screen: String
    private let output = PhotoPresentation.shared

    var body: some View {
        ZStack {
            Color.black
            if let photo = output.current(on: screen, store: store) {
                GalleryImage(item: photo, large: true, presentationOnly: true)
                    .id(photo.revision)
            }
        }
        .ignoresSafeArea()
        .allowsHitTesting(false)
        .accessibilityHidden(true)
        .task(id: store.api?.session.expires) {
            guard let expiry = store.api?.session.expires else { return }
            while expiry > Date() {
                do { try await Task.sleep(for: .seconds(min(expiry.timeIntervalSinceNow, 300))) }
                catch { return }
            }
            if !Task.isCancelled, expiry == store.api?.session.expires { output.stop() }
        }
    }
}

struct DisplayControls: ViewModifier {
    @Environment(GalleryStore.self) private var store
    @Environment(\.scenePhase) private var phase
    let owner: UUID
    let current: GalleryItem
    @Binding var confirm: Bool
    @Binding var notice: String?
    private let output = PhotoPresentation.shared

    func body(content: Content) -> some View {
        content
            .confirmationDialog("在外接屏展示照片？", isPresented: $confirm, titleVisibility: .visible) {
                Button("开始展示") {
                    guard phase == .active, output.start(current, owner: owner, store: store) else {
                        notice = "无法展示。请检查外接屏连接、相册权限，并先锁定已解锁的文件夹。"
                        return
                    }
                }
                Button("取消", role: .cancel) {}
            } message: {
                Text("仅展示照片，翻页时同步切换。遇到视频、退出大图或切到后台时自动停止。")
            }
            .overlay(alignment: .topTrailing) {
                if output.lease?.owner == owner {
                    Button("停止展示", systemImage: "display.trianglebadge.exclamationmark") { output.stop(owner: owner) }
                        .buttonStyle(.borderedProminent).padding()
                        .keyboardShortcut("p", modifiers: [.command, .shift])
                }
            }
            .onChange(of: current.revision) { _, _ in output.advance(current, owner: owner, store: store) }
            .onChange(of: store.visibleScope) { _, _ in output.stop(owner: owner) }
            .onChange(of: store.hasUnlockedFolders) { _, _ in output.stop(owner: owner) }
            .onChange(of: store.localGeneration) { _, _ in if current.local != nil { output.stop(owner: owner) } }
            .onChange(of: store.changeGeneration) { _, _ in if current.remote != nil { output.stop(owner: owner) } }
            .onChange(of: store.status) { _, _ in output.stop(owner: owner) }
            .onChange(of: phase) { _, next in if next != .active { output.stop(owner: owner) } }
            .onDisappear { output.stop(owner: owner) }
    }
}
