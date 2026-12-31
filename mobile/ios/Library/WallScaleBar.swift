import SwiftUI

struct WallScaleBar: View {
    @Binding var scale: LibraryScale
    let animation: Animation?
    @Namespace private var scalePill

    var body: some View {
        HStack(spacing: 2) {
            ForEach(LibraryScale.allCases, id: \.self) { option in
                let active = scale == option
                Button {
                    withAnimation(animation) { scale = option }
                } label: {
                    Text(option.displayTitle)
                        .font(.subheadline.weight(active ? .semibold : .regular))
                        .foregroundStyle(active ? .white : .primary)
                        .padding(.horizontal, 14).padding(.vertical, 7)
                        .frame(minHeight: 44)
                        .background {
                            if active {
                                Capsule()
                                    .fill(GalleryPalette.actionFill)
                                    .matchedGeometryEffect(id: "scale.active", in: scalePill)
                            }
                        }
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(active ? .isSelected : [])
            }
        }
        .padding(4)
        .galleryFloatingGlass(in: Capsule())
        .sensoryFeedback(.selection, trigger: scale)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("时间视图")
    }
}

struct WallPeriodSummaries: View {
    let periods: [Period]
    let rows: [GalleryItem]
    let scale: LibraryScale
    let jump: (String) -> Void

    var body: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: scale == .day ? 148 : 285), spacing: 12)], spacing: 12) {
            ForEach(periods) { period in
                if rows.indices.contains(period.range.lowerBound) {
                    Button {
                        jump(rows[period.range.lowerBound].id)
                    } label: {
                        CoverArt(item: rows[period.range.lowerBound], title: period.date.wallLabel(scale),
                                 subtitle: "\(period.range.count) 项", symbol: "calendar", ratio: 1.55)
                    }.buttonStyle(.plain)
                }
            }
        }.padding(.horizontal)
    }
}

struct WallPeriodCards: View {
    let cards: [WallPeriod]
    let grid: GridSnapshot
    let scale: LibraryScale
    let mixed: Bool
    let navigate: (WallPeriod) -> Void
    let shiftScale: (Int, String) -> Void

    var body: some View {
        LazyVGrid(columns:[GridItem(.adaptive(minimum:scale == .day ? 148 : 285),spacing:12)],spacing:12) {
            ForEach(cards) { period in
                Button { navigate(period) } label: {
                    PeriodArt(period:period,grid:grid,scale:scale,mixed:mixed)
                }.buttonStyle(.plain)
                    .simultaneousGesture(MagnifyGesture().onEnded { value in
                        if value.magnification < 0.85 { shiftScale(-1, period.stamp) }
                        else if value.magnification > 1.16 { shiftScale(1, period.stamp) }
                    })
            }
        }.padding(.horizontal)
    }
}

struct WallDateRangeHeader: View {
    let date: Date
    let bounds: ClosedRange<Date>

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack { rangeTitle }.fixedSize(horizontal: true, vertical: false)
            VStack(alignment: .leading, spacing: 3) { rangeTitle }
        }.padding(.horizontal, GalleryStyle.inset).padding(.vertical, 9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.ultraThinMaterial)
            .overlay(alignment: .bottom) { Divider().opacity(0.28) }
            .accessibilityElement(children: .combine).accessibilityAddTraits(.isHeader)
    }

    @ViewBuilder private var rangeTitle: some View {
        Text(date.wallLabel(.day)).font(.subheadline.bold())
        if !Calendar.current.isDate(bounds.lowerBound, inSameDayAs: bounds.upperBound) {
            Text("跨日 · " + bounds.lowerBound.wallLabel(.day) + " – " + bounds.upperBound.wallLabel(.day))
                .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
    }
}
