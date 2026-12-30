import SwiftUI
import Observation

// A drag, tap or range sheet can end the keyboard selection. Retain the
// anchor and any outstanding rating update if the grid changes its layout.
@MainActor @Observable
final class WallKeyState {
    fileprivate var ratingBusy = false
    fileprivate(set) var ratingRevision = 0
    fileprivate var anchor: String?
    fileprivate var base = Set<String>()

    func resetRange() {
        anchor = nil
        base = []
    }
}

struct WallKeyboard: ViewModifier {
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    @Binding var selecting: Bool
    @Binding var chosen: Set<String>
    @Binding var focusID: String?
    let keys: WallKeyState
    let grid: GridSnapshot
    let count: Int
    let grouped: Bool
    let actions: GalleryActions
    let commands: WallPhotoCommands
    let canNavigate: () -> Bool
    let moveFocus: (String) -> Void
    let selectAll: () -> Void
    let finishSelection: () -> Void

    private var rows: [GalleryItem] { grid.items }

    func body(content: Content) -> some View {
        content
            .onKeyPress(keys: [.leftArrow, .rightArrow, .upArrow, .downArrow]) { press in
                let delta = press.key == .leftArrow ? -1 : press.key == .rightArrow ? 1 : press.key == .upArrow ? -count : count
                return step(delta, extend: press.modifiers.contains(.shift))
            }
            .onKeyPress(characters: CharacterSet(charactersIn: "fF012345"), phases: .down) { press in
                guard press.modifiers.isEmpty else { return .ignored }
                return organizeKey(press.characters.lowercased())
            }
            .onKeyPress("a", phases: .down) { press in
                guard press.modifiers == .command else { return .ignored }
                selectAll()
                keys.resetRange()
                return .handled
            }
            .onKeyPress(.space) { activateFocus() }
            .onKeyPress(.return) { activateFocus() }
            .onKeyPress(.escape) { finishSelection(); return .handled }
    }

    private func step(_ distance: Int, extend: Bool) -> KeyPress.Result {
        guard !rows.isEmpty, canNavigate() else { return .ignored }
        let index = focusID.flatMap { grid.index[$0] } ?? 0
        let target = grouped
            ? TimelineDay.step(from: index, by: distance, in: grid.timeline, total: rows.count)
            : min(rows.count - 1, max(0, index + distance))
        let next = rows[target]
        if extend {
            selecting = true
            if keys.anchor == nil { keys.anchor = rows[index].id; keys.base = chosen }
            let anchor = keys.anchor.flatMap { grid.index[$0] } ?? index
            chosen = keys.base.union(rows[min(anchor, target)...max(anchor, target)].map(\.id))
        } else { keys.resetRange() }
        moveFocus(next.id)
        return .handled
    }

    private func organizeKey(_ key: String) -> KeyPress.Result {
        guard !actions.busy, !selecting, canNavigate(), !store.changingPhotos,
              let focusID, let index = grid.index[focusID] else { return .ignored }
        let item = rows[index]
        if key == "f" {
            let favorite = store.favoriteState(for: item)
            actions.favorite([item], value: !favorite.liked, store: store, work: work, both: favorite.paired)
            return .handled
        }
        guard let rating = Int(key), (0...5).contains(rating) else { return .ignored }
        guard let remote = item.remote, let api = store.api, !store.offline else {
            actions.toast = GalleryToast("评分需要连接已入库的 NAS 项目", .info)
            return .handled
        }
        guard !keys.ratingBusy else { return .handled }
        keys.ratingBusy = true
        Task {
            defer { keys.ratingBusy = false }
            do {
                try await api.updateMetadata(remote.id, patch: MediaMetadataPatch(rating: rating, expectedSourceVersion: remote.sourceVersion))
                guard store.api?.session == api.session else { return }
                actions.toast = GalleryToast(rating == 0 ? "已清除评分" : "已评 \(rating) 星")
                keys.ratingRevision += 1
            } catch {
                if store.api?.session == api.session { actions.message = error.localizedDescription }
                await store.handle(error, scope: api.session.scope)
            }
        }
        return .handled
    }

    private func activateFocus() -> KeyPress.Result {
        guard let focusID, let i = grid.index[focusID], canNavigate() else { return .ignored }
        if selecting { commands.tap(rows[i]) } else { commands.open(rows[i]) }
        return .handled
    }
}
