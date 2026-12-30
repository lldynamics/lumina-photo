import SwiftUI

/// A masonry wall has multiple independent lazy stacks, so there is no single scroll-target layout.
struct WallPosition: ViewModifier {
    let masonry: Bool
    @Binding var top: String?
    @Binding var scrolling: Bool
    let grouped: GridSnapshot?

    @ViewBuilder func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            tracked(content).onScrollPhaseChange { _, phase in scrolling = phase.isScrolling }
        } else {
            tracked(content)
        }
    }

    @ViewBuilder private func tracked(_ content: Content) -> some View {
        if masonry { content }
        else if #available(iOS 18.0, *), let grouped {
            // Observe the visible photos without driving a second scroll during pinned-header jumps.
            content.onScrollTargetVisibilityChange(idType: String.self, threshold: 0.35) { ids in
                if let first = ids.compactMap({ grouped.index[$0] }).min() {
                    top = grouped.items[first].id
                }
            }
        } else { content.scrollPosition(id: $top, anchor: .top) }
    }
}

enum WallEdge { case start }

struct WallHeaderFrames: PreferenceKey {
    static let defaultValue = [String: CGRect]()
    static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
        value.merge(nextValue(), uniquingKeysWith: { _, new in new })
    }
}

/// Written from preference callbacks and read from gestures, all on the main thread.
@MainActor
final class WallGeometry {
    var tiles = [String: CGRect]()
    var headers = [String: CGRect]()
}
