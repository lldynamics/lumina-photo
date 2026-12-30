import AppIntents
import CoreSpotlight
import SwiftUI
import UniformTypeIdentifiers

@MainActor
enum LibrarySpotlight {
    static let localDomain = "com.jinfang.lumina.spotlight.local"
    static let nasDomain = "com.jinfang.lumina.spotlight.nas"

    private struct Entry: Sendable {
        let id: String
        let title: String
        let description: String
        let keywords: [String]
    }

    private static var localTask: Task<Void, Never>?
    private static var localGeneration = 0
    private static var nasTask: Task<Void, Never>?
    private static var nasGeneration = 0

    private nonisolated static func replace(domain: String, entries: [Entry]) async {
        let index = CSSearchableIndex.default()
        try? await index.deleteSearchableItems(withDomainIdentifiers: [domain])
        guard !entries.isEmpty else { return }
        let items = entries.map { entry -> CSSearchableItem in
            let attr = CSSearchableItemAttributeSet(contentType: .content)
            attr.title = entry.title
            attr.contentDescription = entry.description
            attr.keywords = entry.keywords
            return CSSearchableItem(uniqueIdentifier: entry.id, domainIdentifier: domain, attributeSet: attr)
        }
        try? await index.indexSearchableItems(items)
    }

    static func sync(localAlbums: [AlbumLink], nasAlbums: [AlbumLink], people: [AlbumLink], scope: UUID?) {
        let localEntries = localAlbums.prefix(80).map { album in
            Entry(id: "local|\(album.id)", title: album.title,
                  description: String(localized: "Lumina 本机相册 · \(album.count) 项"),
                  keywords: [String(localized: "相册"), "Lumina", album.title])
        }
        localGeneration &+= 1
        let localGen = localGeneration
        let previousLocal = localTask
        let localDom = localDomain
        localTask = Task.detached(priority: .background) {
            await previousLocal?.value
            guard await MainActor.run(body: { localGeneration == localGen }) else { return }
            await replace(domain: localDom, entries: localEntries)
        }
        guard let scope else {
            clearNAS()
            return
        }
        let scopePrefix = scope.uuidString
        let nasEntries: [Entry] = nasAlbums.prefix(80).map { album in
            Entry(id: "nas|\(scopePrefix)|album|\(album.id)", title: album.title,
                  description: String(localized: "Lumina NAS 相册 · \(album.count) 项"),
                  keywords: ["NAS", String(localized: "相册"), "Lumina", album.title])
        } + people.prefix(80).map { person in
            Entry(id: "nas|\(scopePrefix)|person|\(person.id)", title: person.title,
                  description: String(localized: "Lumina 人物 · \(person.count) 项"),
                  keywords: [String(localized: "人物"), "Lumina", person.title])
        }
        nasGeneration &+= 1
        let nasGen = nasGeneration
        let previousNAS = nasTask
        let nasDom = nasDomain
        nasTask = Task.detached(priority: .background) {
            await previousNAS?.value
            guard await MainActor.run(body: { nasGeneration == nasGen }) else { return }
            await replace(domain: nasDom, entries: nasEntries)
        }
    }

    static func clearNAS() {
        nasGeneration &+= 1
        let nasGen = nasGeneration
        let previousNAS = nasTask
        let nasDom = nasDomain
        nasTask = Task.detached(priority: .background) {
            await previousNAS?.value
            guard await MainActor.run(body: { nasGeneration == nasGen }) else { return }
            await replace(domain: nasDom, entries: [])
        }
    }

    static func resolveAlbum(identifier: String, store: GalleryStore) -> AlbumLink? {
        let parts = identifier.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
        guard parts.count >= 2 else { return nil }
        if parts[0] == "local" {
            let id = parts.dropFirst().joined(separator: "|")
            return store.localAlbums.first { $0.id == id }
        }
        if parts[0] == "nas", parts.count >= 4, parts[1] == store.visibleScope?.uuidString {
            let kind = parts[2]
            let id = parts.dropFirst(3).joined(separator: "|")
            if kind == "album" { return store.albums.first { $0.id == id } }
            if kind == "person" { return store.discovery.people.first { $0.id == id } }
        }
        return nil
    }
}

struct OpenLuminaMemoriesIntent: AppIntent {
    static let title: LocalizedStringResource = "打开今日回忆"
    static let description = IntentDescription("在 Lumina 相册中打开探索与往年今日回忆。")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        GalleryStore.shared.openMemories()
        return .result()
    }
}

struct OpenLuminaBackupIntent: AppIntent {
    static let title: LocalizedStringResource = "打开照片备份"
    static let description = IntentDescription("快速打开 Lumina 照片备份页面，查看进度或开始同步。")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        GalleryStore.shared.backupPage = .home
        return .result()
    }
}

struct OpenLuminaSearchIntent: AppIntent {
    static let title: LocalizedStringResource = "搜索照片"
    static let description = IntentDescription("在 Lumina 相册中快速搜索本机与 NAS 照片。")
    static let openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        GalleryStore.shared.openSearch()
        return .result()
    }
}

struct LuminaAppShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: OpenLuminaMemoriesIntent(),
            phrases: [
                "在 \(.applicationName) 查看今日回忆",
                "打开 \(.applicationName) 往年今日"
            ],
            shortTitle: "今日回忆",
            systemImageName: "sparkles"
        )
        AppShortcut(
            intent: OpenLuminaBackupIntent(),
            phrases: [
                "用 \(.applicationName) 备份照片",
                "打开 \(.applicationName) 备份"
            ],
            shortTitle: "照片备份",
            systemImageName: "icloud.and.arrow.up"
        )
        AppShortcut(
            intent: OpenLuminaSearchIntent(),
            phrases: [
                "在 \(.applicationName) 搜索照片"
            ],
            shortTitle: "搜索照片",
            systemImageName: "magnifyingglass"
        )
    }
}
