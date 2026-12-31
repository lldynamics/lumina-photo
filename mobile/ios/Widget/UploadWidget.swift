import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

// MARK: - Interactive Widget Intents

struct CycleMemoryWidgetIntent: AppIntent {
    static let title: LocalizedStringResource = "切换下一张小组件照片"
    static let description = IntentDescription("无需打开应用，直接切换桌面小组件显示的下一张照片。")

    @Parameter(title: "往年今日")
    var history: Bool

    init() { self.history = false }
    init(history: Bool) { self.history = history }

    func perform() async throws -> some IntentResult {
        PhotoCard.advanceCycle(history)
        WidgetCenter.shared.reloadTimelines(ofKind: history ? "LuminaHistory" : "LuminaChoice")
        return .result()
    }
}

struct RefreshUploadWidgetIntent: AppIntent {
    static let title: LocalizedStringResource = "刷新备份进度"
    static let description = IntentDescription("立即刷新 Lumina 备份进度小组件。")

    func perform() async throws -> some IntentResult {
        WidgetCenter.shared.reloadTimelines(ofKind: "LuminaProgress")
        return .result()
    }
}

// MARK: - Upload Progress Widget & Lock Screen Accessories

struct SnapshotEntry: TimelineEntry {
    var date = Date()
    let progress: TransferSnapshot
    var stale: Bool { progress.isStale(at: date) || progress.isStale }
}

struct UploadTimeline: TimelineProvider {
    func placeholder(in context: Context) -> SnapshotEntry {
        SnapshotEntry(progress: TransferSnapshot(done: 12, total: 45, pending: 33))
    }
    func getSnapshot(in context: Context, completion: @escaping (SnapshotEntry) -> Void) {
        completion(context.isPreview ? placeholder(in: context) : SnapshotEntry(progress: .read()))
    }
    func getTimeline(in context: Context, completion: @escaping (Timeline<SnapshotEntry>) -> Void) {
        let current = TransferSnapshot.read()
        // Only schedule periodic refreshes while an active upload is running; idle updates are pushed by the app.
        let now = Date()
        var entries = [SnapshotEntry(date: now, progress: current)]
        if let stale = current.staleDate, stale > now, !current.isStale(at: now) {
            entries.append(SnapshotEntry(date: stale, progress: current))
            completion(Timeline(entries: entries, policy: .after(now.addingTimeInterval(900))))
        } else {
            completion(Timeline(entries: entries, policy: .never))
        }
    }
}

// MARK: - Shared Widget Visual Tokens

private enum WidgetPalette {
    static let brandTeal = Color(red: 0.05, green: 0.55, blue: 0.56)
    static let brightTeal = Color(red: 0.22, green: 0.82, blue: 0.78)
    static let warmAmber = Color(red: 0.96, green: 0.65, blue: 0.14)
    static let twilightTop = Color(red: 0.04, green: 0.09, blue: 0.16)
    static let twilightBottom = Color(red: 0.08, green: 0.34, blue: 0.38)
    static let progressGradient = LinearGradient(
        colors: [brandTeal, brightTeal],
        startPoint: .leading,
        endPoint: .trailing
    )
}

private struct CircularProgressRing: View {
    let fraction: Double
    let isComplete: Bool
    let hasError: Bool
    let isStale: Bool

    private var clamped: Double { min(1, max(0, fraction)) }

    var body: some View {
        ZStack {
            Circle()
                .stroke(Color.secondary.opacity(0.18), lineWidth: 7)
            Circle()
                .trim(from: 0, to: clamped)
                .stroke(
                    hasError ? AnyShapeStyle(Color.orange)
                        : isComplete ? AnyShapeStyle(Color.green)
                        : isStale ? AnyShapeStyle(Color.secondary)
                        : AnyShapeStyle(WidgetPalette.progressGradient),
                    style: StrokeStyle(lineWidth: 7, lineCap: .round)
                )
                .rotationEffect(.degrees(-90))
                .widgetAccentable()

            VStack(spacing: 1) {
                if isComplete {
                    Image(systemName: "checkmark")
                        .font(.title3.weight(.bold))
                        .foregroundStyle(.green)
                        .widgetAccentable()
                } else {
                    Text(clamped, format: .percent.precision(.fractionLength(0)))
                        .font(.system(.callout, design: .rounded, weight: .bold))
                        .monospacedDigit()
                        .foregroundStyle(.primary)
                }
            }
        }
        .frame(width: 66, height: 66)
    }
}

private struct StatusPill: View {
    let value: TransferSnapshot
    let stale: Bool

    var body: some View {
        let complete = value.total > 0 && value.pending == 0 && value.errors == 0
        if stale || value.isStale {
            Label("已暂停", systemImage: "pause.fill")
                .font(.caption2.weight(.medium))
                .foregroundStyle(.secondary)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(.secondary.opacity(0.14), in: Capsule())
        } else if value.running && !value.speed.isEmpty {
            Text(value.speed)
                .font(.caption2.weight(.semibold))
                .monospacedDigit()
                .foregroundStyle(WidgetPalette.brandTeal)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(WidgetPalette.brandTeal.opacity(0.14), in: Capsule())
                .widgetAccentable()
        } else if complete {
            Label("已完成", systemImage: "checkmark.circle.fill")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.green)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(Color.green.opacity(0.14), in: Capsule())
        } else if value.errors > 0 {
            Label("异常 \(value.errors)", systemImage: "exclamationmark.triangle.fill")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.orange)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(Color.orange.opacity(0.15), in: Capsule())
        }
    }
}

struct UploadMeter: View {
    let value: TransferSnapshot
    var showRefresh = false
    var stale = false
    var darkSurface = false

    private var isComplete: Bool { value.total > 0 && value.pending == 0 && value.errors == 0 }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                Image(systemName: "photo.stack")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(darkSurface ? WidgetPalette.brightTeal : WidgetPalette.brandTeal)
                    .frame(width: 24, height: 24)
                    .background(
                        (darkSurface ? WidgetPalette.brightTeal : WidgetPalette.brandTeal).opacity(0.16),
                        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                    )
                    .widgetAccentable()
                Text("Lumina 备份")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(darkSurface ? .white : .primary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if showRefresh {
                    Button(intent: RefreshUploadWidgetIntent()) {
                        Image(systemName: "arrow.clockwise")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .frame(width: 24, height: 24)
                            .background(.secondary.opacity(0.12), in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("刷新备份进度")
                }
            }
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("\(value.done) / \(value.total)")
                    .font(.system(.title3, design: .rounded, weight: .bold))
                    .monospacedDigit()
                    .foregroundStyle(darkSurface ? .white : .primary)
                Spacer(minLength: 4)
                StatusPill(value: value, stale: stale)
            }
            ProgressView(value: value.fraction)
                .tint(isComplete ? .green : WidgetPalette.brandTeal)
                .widgetAccentable()
            HStack(spacing: 4) {
                Text("待处理 \(value.pending) · 异常 \(value.errors)")
                    .font(.caption2)
                    .monospacedDigit()
                    .foregroundStyle(value.errors > 0 ? .orange : (darkSurface ? .white.opacity(0.72) : .secondary))
            }
        }
    }
}

private struct UploadWidgetEntryView: View {
    @Environment(\.widgetFamily) private var family
    let entry: SnapshotEntry

    private var ambientBackground: some View {
        ZStack {
            Color(uiColor: .systemBackground)
            RadialGradient(
                colors: [WidgetPalette.brandTeal.opacity(0.13), .clear],
                center: .topLeading,
                startRadius: 4,
                endRadius: 150
            )
            RadialGradient(
                colors: [WidgetPalette.warmAmber.opacity(0.08), .clear],
                center: .bottomTrailing,
                startRadius: 2,
                endRadius: 120
            )
        }
    }

    var body: some View {
        switch family {
        case .accessoryCircular:
            Gauge(value: entry.progress.fraction) {
                Image(systemName: "icloud.and.arrow.up")
            } currentValueLabel: {
                Text(entry.progress.fraction, format: .percent.precision(.fractionLength(0)))
                    .font(.caption2.monospacedDigit())
            }
            .gaugeStyle(.accessoryCircular)
            .widgetURL(URL(string: "luminagallery://backup"))
            .containerBackground(.background, for: .widget)
        case .accessoryRectangular:
            VStack(alignment: .leading, spacing: 3) {
                Label("Lumina 备份", systemImage: "icloud.and.arrow.up")
                    .font(.caption.bold())
                    .lineLimit(1)
                ProgressView(value: entry.progress.fraction)
                Text("\(entry.progress.done)/\(entry.progress.total) · 待传 \(entry.progress.pending)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            .widgetURL(URL(string: "luminagallery://backup"))
            .containerBackground(.background, for: .widget)
        case .accessoryInline:
            Label("Lumina \(entry.progress.done)/\(entry.progress.total)", systemImage: "icloud.and.arrow.up")
                .widgetURL(URL(string: "luminagallery://backup"))
                .containerBackground(.background, for: .widget)
        case .systemMedium:
            let p = entry.progress
            let isComplete = p.total > 0 && p.pending == 0 && p.errors == 0
            HStack(spacing: 16) {
                CircularProgressRing(
                    fraction: p.fraction,
                    isComplete: isComplete,
                    hasError: p.errors > 0,
                    isStale: entry.stale
                )
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        Label("Lumina 备份", systemImage: "photo.stack")
                            .font(.subheadline.weight(.semibold))
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        StatusPill(value: p, stale: entry.stale)
                        Button(intent: RefreshUploadWidgetIntent()) {
                            Image(systemName: "arrow.clockwise")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(.secondary)
                                .frame(width: 24, height: 24)
                                .background(.secondary.opacity(0.12), in: Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("刷新备份进度")
                    }
                    Text("\(p.done) / \(p.total) 项已处理")
                        .font(.system(.headline, design: .rounded, weight: .bold))
                        .monospacedDigit()
                    HStack(spacing: 10) {
                        Label("待处理 \(p.pending)", systemImage: "clock")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                        Label("异常 \(p.errors)", systemImage: p.errors > 0 ? "exclamationmark.triangle.fill" : "checkmark.shield")
                            .font(.caption2)
                            .foregroundStyle(p.errors > 0 ? .orange : .secondary)
                    }
                    .monospacedDigit()
                    if let last = p.lastSuccess {
                        Text("上次成功 \(last.formatted(date: .numeric, time: .shortened))")
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                            .lineLimit(1)
                    }
                }
            }
            .widgetURL(URL(string: "luminagallery://backup"))
            .containerBackground(for: .widget) { ambientBackground }
        default:
            VStack(alignment: .leading, spacing: 5) {
                UploadMeter(value: entry.progress, showRefresh: true, stale: entry.stale)
                if let last = entry.progress.lastSuccess {
                    Text("上次成功 \(last.formatted(date: .numeric, time: .shortened))")
                        .font(.caption2).foregroundStyle(.tertiary).lineLimit(1)
                }
            }
            .widgetURL(URL(string: "luminagallery://backup"))
            .containerBackground(for: .widget) { ambientBackground }
        }
    }
}

struct UploadWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "LuminaProgress", provider: UploadTimeline()) { entry in
            UploadWidgetEntryView(entry: entry)
        }
        .configurationDisplayName("备份进度")
        .description("在主屏幕或锁屏查看最近上传进度、待处理和异常数量。")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular, .accessoryRectangular, .accessoryInline])
    }
}

// MARK: - Live Activities

struct TransferLiveWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: UploadActivity.self) { context in
            UploadMeter(value: context.state, stale: context.isStale, darkSurface: true)
                .padding()
                .activityBackgroundTint(WidgetPalette.twilightTop.opacity(0.92))
                .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Label("Lumina 备份", systemImage: "photo.stack")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(WidgetPalette.brightTeal)
                        .lineLimit(1)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if context.isStale || context.state.isStale {
                        Text("已暂停").font(.caption).foregroundStyle(.secondary)
                    } else if context.state.running && !context.state.speed.isEmpty {
                        Text(context.state.speed).font(.caption.monospacedDigit()).foregroundStyle(WidgetPalette.brightTeal)
                    } else {
                        Text("\(context.state.done)/\(context.state.total)").font(.caption.monospacedDigit())
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 5) {
                        ProgressView(value: context.state.fraction).tint(WidgetPalette.brightTeal)
                        HStack {
                            Text("\(context.state.done) / \(context.state.total)").monospacedDigit()
                            Spacer()
                            Text("待处理 \(context.state.pending) · 异常 \(context.state.errors)")
                                .foregroundStyle(context.state.errors > 0 ? .orange : .secondary)
                        }
                        .font(.caption2)
                    }
                    .padding(.horizontal, 4)
                }
            } compactLeading: {
                Image(systemName: "arrow.up.circle.fill").foregroundStyle(WidgetPalette.brightTeal)
            } compactTrailing: {
                Text(context.state.fraction, format: .percent.precision(.fractionLength(0))).monospacedDigit()
            } minimal: {
                ProgressView(value: context.state.fraction).progressViewStyle(.circular).tint(WidgetPalette.brightTeal)
            }
        }
    }
}

struct DownloadMeter: View {
    let value: DownloadSnapshot
    var darkSurface = false
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 7) {
                Image(systemName: "arrow.down.circle.fill")
                    .font(.subheadline)
                    .foregroundStyle(darkSurface ? WidgetPalette.brightTeal : WidgetPalette.brandTeal)
                Text(value.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(darkSurface ? .white : .primary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if value.running && !value.speed.isEmpty {
                    Text(value.speed)
                        .font(.caption2.weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(darkSurface ? WidgetPalette.brightTeal : WidgetPalette.brandTeal)
                }
            }
            HStack {
                Text("\(value.done) / \(value.total)")
                    .font(.system(.callout, design: .rounded, weight: .bold))
                    .monospacedDigit()
                    .foregroundStyle(darkSurface ? .white : .primary)
                Spacer()
                Text(value.fraction, format: .percent.precision(.fractionLength(0)))
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(darkSurface ? .white.opacity(0.75) : .secondary)
            }
            ProgressView(value: value.fraction)
                .tint(darkSurface ? WidgetPalette.brightTeal : WidgetPalette.brandTeal)
        }
    }
}

struct DownloadLiveWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: DownloadActivity.self) { context in
            DownloadMeter(value: context.state.display(stale: context.isStale), darkSurface: true)
                .privacySensitive()
                .padding()
                .activityBackgroundTint(WidgetPalette.twilightTop.opacity(0.92))
                .activitySystemActionForegroundColor(.white)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Label(context.state.display(stale: context.isStale).title, systemImage: "arrow.down.circle.fill")
                        .privacySensitive()
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(WidgetPalette.brightTeal)
                        .lineLimit(1)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    if !context.isStale && context.state.running && !context.state.speed.isEmpty {
                        Text(context.state.speed).font(.caption.monospacedDigit()).foregroundStyle(WidgetPalette.brightTeal)
                    } else {
                        Text("\(context.state.done)/\(context.state.total)").font(.caption.monospacedDigit())
                    }
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 4) {
                        ProgressView(value: context.state.fraction).tint(WidgetPalette.brightTeal)
                        HStack {
                            Text("\(context.state.done) / \(context.state.total)").monospacedDigit()
                            Spacer()
                            Text(context.state.fraction, format: .percent.precision(.fractionLength(0))).monospacedDigit()
                        }
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 4)
                }
            } compactLeading: {
                Image(systemName: "arrow.down.circle.fill").foregroundStyle(WidgetPalette.brightTeal)
            } compactTrailing: {
                Text(context.state.fraction, format: .percent.precision(.fractionLength(0))).monospacedDigit()
            } minimal: {
                ProgressView(value: context.state.fraction).progressViewStyle(.circular).tint(WidgetPalette.brightTeal)
            }
        }
    }
}

// MARK: - Interactive Memory Photo Widgets

struct CardEntry: TimelineEntry {
    let date: Date
    let card: PhotoCard?
    let history: Bool
    let canCycle: Bool
}

struct CardTimeline: TimelineProvider {
    let history: Bool
    func placeholder(in context: Context) -> CardEntry {
        CardEntry(date: Date(), card: nil, history: history, canCycle: false)
    }
    func getSnapshot(in context: Context, completion: @escaping (CardEntry) -> Void) {
        let now = Date()
        let result = context.isPreview ? (nil, false) : PhotoCard.readEntry(history, at: now)
        completion(CardEntry(date: now, card: result.0, history: history, canCycle: result.1))
    }
    func getTimeline(in context: Context, completion: @escaping (Timeline<CardEntry>) -> Void) {
        let now = Date()
        let result = PhotoCard.readEntry(history, at: now)
        let card = result.0
        let cycle = result.1
        let schedule = CardSchedule(now: now, expires: card?.routeExpiry)
        var entries = [CardEntry(date: now, card: schedule.visible ? card : nil, history: history, canCycle: schedule.visible && cycle)]
        if let expiry = schedule.hide {
            entries.append(CardEntry(date: expiry, card: nil, history: history, canCycle: false))
        }
        completion(Timeline(entries: entries, policy: .after(schedule.refresh)))
    }
}

private struct MemoryWidgetEntryView: View {
    @Environment(\.widgetFamily) private var family
    let entry: CardEntry

    var body: some View {
        if family == .accessoryRectangular {
            VStack(alignment: .leading, spacing: 3) {
                Label(entry.history ? String(localized: "往年今日") : String(localized: "Lumina 精选"),
                      systemImage: entry.history ? "clock.arrow.circlepath" : "sparkles")
                    .font(.caption.bold())
                    .lineLimit(1)
                Text(entry.card?.title ?? String(localized: "打开 Lumina 重温照片"))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            .widgetURL(entry.card?.url ?? URL(string: "luminagallery://memories"))
            .privacySensitive()
            .containerBackground(.background, for: .widget)
        } else {
            let photo = entry.card.flatMap { UIImage(data: $0.resolvedImageData) }
            ZStack(alignment: .bottomLeading) {
                if let card = entry.card, let photo {
                    Color.clear.overlay { Image(uiImage: photo).resizable().scaledToFill() }.clipped()

                    // Soft dual-edge vignette preserves readability over bright skies & highlights
                    LinearGradient(
                        stops: [
                            .init(color: .black.opacity(0.32), location: 0),
                            .init(color: .clear, location: 0.28),
                            .init(color: .black.opacity(0.22), location: 0.62),
                            .init(color: .black.opacity(0.78), location: 1)
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    )

                    VStack(alignment: .leading, spacing: 0) {
                        if family != .systemSmall {
                            HStack(spacing: 5) {
                                Image(systemName: entry.history ? "sparkles" : "photo.on.rectangle.angled")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(entry.history ? WidgetPalette.warmAmber : WidgetPalette.brightTeal)
                                Text(entry.history ? String(localized: "往年今日") : String(localized: "Lumina 精选"))
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(.white.opacity(0.95))
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(.ultraThinMaterial, in: Capsule())
                            .overlay { Capsule().strokeBorder(.white.opacity(0.18), lineWidth: 0.5) }
                        }

                        Spacer(minLength: 6)

                        HStack(alignment: .bottom, spacing: 8) {
                            Text(card.title)
                                .font(family == .systemLarge ? .title3.bold() : .headline)
                                .foregroundStyle(.white)
                                .shadow(color: .black.opacity(0.45), radius: 4, y: 1)
                                .lineLimit(2)
                            Spacer(minLength: 4)
                            if entry.canCycle && family != .systemSmall {
                                Button(intent: CycleMemoryWidgetIntent(history: entry.history)) {
                                    Image(systemName: "arrow.right")
                                        .font(.caption.weight(.bold))
                                        .foregroundStyle(.white)
                                        .frame(width: 30, height: 30)
                                        .background(.ultraThinMaterial, in: Circle())
                                        .overlay { Circle().strokeBorder(.white.opacity(0.22), lineWidth: 0.5) }
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("切换下一张")
                            }
                        }
                    }
                    .padding(14)
                } else {
                    ZStack {
                        LinearGradient(
                            colors: [WidgetPalette.twilightTop, WidgetPalette.twilightBottom],
                            startPoint: .topLeading,
                            endPoint: .bottomTrailing
                        )
                        RadialGradient(
                            colors: [WidgetPalette.warmAmber.opacity(0.32), .clear],
                            center: .bottomTrailing,
                            startRadius: 8,
                            endRadius: 140
                        )
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        Image(systemName: entry.history ? "clock.arrow.circlepath" : "sparkles")
                            .font(.title3.weight(.semibold))
                            .foregroundStyle(entry.history ? WidgetPalette.warmAmber : WidgetPalette.brightTeal)
                            .frame(width: 36, height: 36)
                            .background(.white.opacity(0.12), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                            .overlay {
                                RoundedRectangle(cornerRadius: 11, style: .continuous)
                                    .strokeBorder(.white.opacity(0.18), lineWidth: 0.5)
                            }
                            .widgetAccentable()
                        Spacer(minLength: 4)
                        Text(entry.history ? String(localized: "往年今日") : String(localized: "随机精选"))
                            .font(.headline)
                            .foregroundStyle(.white)
                        Text("打开 Lumina，在「我的」启用或更新照片。")
                            .font(.caption2)
                            .foregroundStyle(.white.opacity(0.76))
                            .lineLimit(2)
                    }
                    .padding(14)
                }
            }
            .widgetURL(photo == nil ? PhotoCard.settingsURL : entry.card?.url)
            .privacySensitive()
            .containerBackground(.background, for: .widget)
        }
    }
}

struct MemoryWidget: Widget {
    init() { history = true }
    init(history: Bool) { self.history = history }
    let history: Bool
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: history ? "LuminaHistory" : "LuminaChoice", provider: CardTimeline(history: history)) { entry in
            MemoryWidgetEntryView(entry: entry)
        }
        .contentMarginsDisabled()
        .configurationDisplayName(history ? "往年今日" : "随机精选")
        .description(history ? "重温过去同一天的照片，支持桌面切换下一张。" : "展示每日精选照片，中/大号组件支持直接切图。")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge, .accessoryRectangular])
    }
}

// MARK: - iOS 18+ Control Center Shortcuts

@available(iOS 18.0, *)
struct LuminaBackupControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "LuminaBackupControl") {
            ControlWidgetButton(action: OpenURLIntent(URL(string: "luminagallery://backup")!)) {
                Label("照片备份", systemImage: "icloud.and.arrow.up")
            }
        }
        .displayName("Lumina 照片备份")
        .description("从控制中心快速打开 Lumina 备份页。")
    }
}

@available(iOS 18.0, *)
struct LuminaSearchControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "LuminaSearchControl") {
            ControlWidgetButton(action: OpenURLIntent(URL(string: "luminagallery://search")!)) {
                Label("搜索照片", systemImage: "sparkle.magnifyingglass")
            }
        }
        .displayName("Lumina 搜索照片")
        .description("从控制中心快速进入 Lumina 探索与搜索。")
    }
}

@available(iOS 18.0, *)
struct LuminaMemoriesControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "LuminaMemoriesControl") {
            ControlWidgetButton(action: OpenURLIntent(URL(string: "luminagallery://memories")!)) {
                Label("今日回忆", systemImage: "sparkles")
            }
        }
        .displayName("Lumina 今日回忆")
        .description("从控制中心一键重温往年今日回忆。")
    }
}

// MARK: - Widget Bundle

@main
struct LuminaWidgetBundle: WidgetBundle {
    var body: some Widget {
        UploadWidget()
        MemoryWidget(history: true)
        MemoryWidget(history: false)
        TransferLiveWidget()
        DownloadLiveWidget()
        if #available(iOS 18.0, *) {
            LuminaBackupControl()
            LuminaSearchControl()
            LuminaMemoriesControl()
        }
    }
}
