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
}

struct UploadTimeline: TimelineProvider {
    func placeholder(in context: Context) -> SnapshotEntry {
        SnapshotEntry(progress: TransferSnapshot(done: 12, total: 45, pending: 33))
    }
    func getSnapshot(in context: Context, completion: @escaping (SnapshotEntry) -> Void) {
        completion(context.isPreview ? placeholder(in: context) : SnapshotEntry(progress: .read()))
    }
    func getTimeline(in context: Context, completion: @escaping (Timeline<SnapshotEntry>) -> Void) {
        completion(Timeline(entries: [SnapshotEntry(progress: .read())], policy: .after(Date(timeIntervalSinceNow: 900))))
    }
}

struct UploadMeter: View {
    let value: TransferSnapshot
    var showRefresh = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Label("Lumina 备份", systemImage: "photo.stack").font(.headline).lineLimit(1)
                Spacer(minLength: 4)
                if showRefresh {
                    Button(intent: RefreshUploadWidgetIntent()) {
                        Image(systemName: "arrow.clockwise")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("刷新备份进度")
                }
            }
            HStack {
                Text("\(value.done) / \(value.total)").monospacedDigit().font(.subheadline.weight(.semibold))
                Spacer()
                if value.running && !value.speed.isEmpty {
                    Text(value.speed).font(.caption).foregroundStyle(.teal)
                } else if value.total > 0 && value.pending == 0 && value.errors == 0 {
                    Image(systemName: "checkmark.circle.fill").font(.caption).foregroundStyle(.green)
                }
            }
            ProgressView(value: value.fraction).tint(.teal)
            Text("待处理 \(value.pending) · 异常 \(value.errors)")
                .font(.caption).foregroundStyle(value.errors > 0 ? .orange : .secondary)
        }
    }
}

private struct UploadWidgetEntryView: View {
    @Environment(\.widgetFamily) private var family
    let entry: SnapshotEntry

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
        default:
            VStack(alignment: .leading, spacing: 5) {
                UploadMeter(value: entry.progress, showRefresh: true)
                if let last = entry.progress.lastSuccess {
                    Text("上次成功 \(last.formatted(date: .numeric, time: .shortened))")
                        .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            .widgetURL(URL(string: "luminagallery://backup"))
            .containerBackground(.background, for: .widget)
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
            UploadMeter(value: context.state).padding()
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.center) { UploadMeter(value: context.state).padding(.horizontal) }
            } compactLeading: {
                Image(systemName: "arrow.up.circle.fill").foregroundStyle(.teal)
            } compactTrailing: {
                Text(context.state.fraction, format: .percent.precision(.fractionLength(0))).monospacedDigit()
            } minimal: {
                ProgressView(value: context.state.fraction).progressViewStyle(.circular)
            }
        }
    }
}

struct DownloadMeter: View {
    let value: DownloadSnapshot
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(value.title, systemImage: "arrow.down.circle.fill").font(.headline).lineLimit(1)
            HStack {
                Text("\(value.done) / \(value.total)").monospacedDigit()
                Spacer()
                if value.running && !value.speed.isEmpty { Text(value.speed).font(.caption) }
            }
            ProgressView(value: value.fraction).tint(.teal)
        }
    }
}

struct DownloadLiveWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: DownloadActivity.self) { context in
            DownloadMeter(value: context.state).padding()
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.center) { DownloadMeter(value: context.state).padding(.horizontal) }
            } compactLeading: {
                Image(systemName: "arrow.down.circle.fill").foregroundStyle(.teal)
            } compactTrailing: {
                Text(context.state.fraction, format: .percent.precision(.fractionLength(0))).monospacedDigit()
            } minimal: {
                ProgressView(value: context.state.fraction).progressViewStyle(.circular)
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
        let card = context.isPreview ? nil : PhotoCard.read(history, at: now)
        let cycle = context.isPreview ? false : PhotoCard.availableCount(history, at: now) > 1
        completion(CardEntry(date: now, card: card, history: history, canCycle: cycle))
    }
    func getTimeline(in context: Context, completion: @escaping (Timeline<CardEntry>) -> Void) {
        let now = Date()
        let card = PhotoCard.read(history, at: now)
        let cycle = PhotoCard.availableCount(history, at: now) > 1
        let schedule = CardSchedule(now: now, expires: card?.expires)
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
                Label(entry.history ? "往年今日" : "Lumina 精选",
                      systemImage: entry.history ? "clock.arrow.circlepath" : "sparkles")
                    .font(.caption.bold())
                    .lineLimit(1)
                Text(entry.card?.title ?? "打开 Lumina 重温照片")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
            .widgetURL(entry.card?.url ?? URL(string: "luminagallery://memories"))
            .privacySensitive()
            .containerBackground(.background, for: .widget)
        } else {
            ZStack(alignment: .bottomLeading) {
                if let card = entry.card, let photo = UIImage(data: card.data) {
                    Color.clear.overlay { Image(uiImage: photo).resizable().scaledToFill() }.clipped()
                    LinearGradient(colors: [.clear, .black.opacity(0.68)], startPoint: .center, endPoint: .bottom)
                    HStack(alignment: .bottom, spacing: 8) {
                        Text(card.title)
                            .font(.headline)
                            .foregroundStyle(.white)
                            .lineLimit(2)
                        Spacer(minLength: 4)
                        if entry.canCycle && family != .systemSmall {
                            Button(intent: CycleMemoryWidgetIntent(history: entry.history)) {
                                Image(systemName: "arrow.right.circle.fill")
                                    .font(.title3)
                                    .symbolRenderingMode(.hierarchical)
                                    .foregroundStyle(.white)
                                    .padding(4)
                                    .background(.black.opacity(0.32), in: Circle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("切换下一张")
                        }
                    }
                    .padding(14)
                } else {
                    VStack(alignment: .leading, spacing: 8) {
                        Label(entry.history ? "往年今日" : "随机精选",
                              systemImage: entry.history ? "clock.arrow.circlepath" : "photo.stack")
                            .font(.headline)
                        Text("打开 Lumina，在「我的」启用或更新照片。").font(.caption)
                    }.padding()
                }
            }
            .widgetURL(entry.card?.url)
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
