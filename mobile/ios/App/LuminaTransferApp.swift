import SwiftUI

@main
struct LuminaTransferApp: App {
    @UIApplicationDelegateAdaptor(TransferAppDelegate.self) private var delegate
    var body: some Scene {
        WindowGroup { GalleryRoot() }
            .commands {
                CommandMenu("图库") {
                    Button("照片") { GalleryStore.shared.selectTab(.photos) }
                        .keyboardShortcut("1", modifiers: .command)
                    Button("相册") { GalleryStore.shared.selectTab(.albums) }
                        .keyboardShortcut("2", modifiers: .command)
                    Button("探索") { GalleryStore.shared.selectTab(.discover) }
                        .keyboardShortcut("3", modifiers: .command)
                    Button("我的") { GalleryStore.shared.selectTab(.account) }
                        .keyboardShortcut("4", modifiers: .command)
                    Divider()
                    Button("搜索照片") { GalleryStore.shared.openSearch() }
                        .keyboardShortcut("f", modifiers: .command)
                    Button("照片备份") { GalleryStore.shared.backupPage = .home }
                        .keyboardShortcut("b", modifiers: .command)
                    Button("滑卡快速整理") {
                        GalleryStore.shared.selectTab(.photos)
                        GalleryStore.shared.commandTriageTick += 1
                    }
                    .keyboardShortcut("t", modifiers: [.command, .shift])
                    Divider()
                    Button("刷新图库") { GalleryStore.shared.commandRefreshTick += 1 }
                        .keyboardShortcut("r", modifiers: .command)
                }
            }
        WindowGroup("照片", id: "photo-window", for: UUID.self) { $identifier in
            PhotoWindowContent(id: identifier).id(identifier)
        }
    }
}
