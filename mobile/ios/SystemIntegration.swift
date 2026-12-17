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

    static func sync(localAlbums: [AlbumLink], nasAlbums: [AlbumLink], people: [AlbumLink], scope: UUID?) {
        let localEntries = localAlbums.prefix(80).map { album in
            Entry(id: "local|\(album.id)", title: album.title,
                  description: "Lumina 本机相册 · \(album.count) 项",
                  keywords: ["相册", "Lumina", album.title])
        }
        let localDom = localDomain
        Task.detached(priority: .background) {
            let index = CSSearchableIndex.default()
            try? await index.deleteSearchableItems(withDomainIdentifiers: [localDom])
            guard !localEntries.isEmpty else { return }
            let items = localEntries.map { entry -> CSSearchableItem in
                let attr = CSSearchableItemAttributeSet(contentType: .content)
                attr.title = entry.title
                attr.contentDescription = entry.description
                attr.keywords = entry.keywords
                return CSSearchableItem(uniqueIdentifier: entry.id, domainIdentifier: localDom, attributeSet: attr)
            }
            try? await index.indexSearchableItems(items)
        }
        guard let scope else {
            clearNAS()
            return
        }
        let scopePrefix = scope.uuidString
        let nasEntries: [Entry] = nasAlbums.prefix(80).map { album in
            Entry(id: "nas|\(scopePrefix)|album|\(album.id)", title: album.title,
                  description: "Lumina NAS 相册 · \(album.count) 项",
                  keywords: ["NAS", "相册", "Lumina", album.title])
        } + people.prefix(80).map { person in
            Entry(id: "nas|\(scopePrefix)|person|\(person.id)", title: person.title,
                  description: "Lumina 人物 · \(person.count) 项",
                  keywords: ["人物", "Lumina", person.title])
        }
        let nasDom = nasDomain
        Task.detached(priority: .background) {
            let index = CSSearchableIndex.default()
            try? await index.deleteSearchableItems(withDomainIdentifiers: [nasDom])
            guard !nasEntries.isEmpty else { return }
            let items = nasEntries.map { entry -> CSSearchableItem in
                let attr = CSSearchableItemAttributeSet(contentType: .content)
                attr.title = entry.title
                attr.contentDescription = entry.description
                attr.keywords = entry.keywords
                return CSSearchableItem(uniqueIdentifier: entry.id, domainIdentifier: nasDom, attributeSet: attr)
            }
            try? await index.indexSearchableItems(items)
        }
    }

    static func clearNAS() {
        let nasDom = nasDomain
        Task.detached(priority: .background) {
            let index = CSSearchableIndex.default()
            try? await index.deleteSearchableItems(withDomainIdentifiers: [nasDom])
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
        GalleryStore.shared.tab = .discover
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
        GalleryStore.shared.tab = .discover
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
