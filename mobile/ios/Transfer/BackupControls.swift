import SwiftUI
import PhotosUI
import Photos
import CryptoKit
import ImageIO
import UniformTypeIdentifiers
import UIKit
import Security
@preconcurrency import AVFoundation

struct PreflightSummary: View {
    let report: PreflightReport
    let status: ServerStatus?
    var body: some View {
        Section(report.accurate ? "完整预检" : "快速估算 · 基于本机缓存") {
            LabeledContent("选中 / 实况", value: "\(report.total) / \(report.live)")
            if report.withEditAttachment > 0 {
                LabeledContent("含编辑附件（仅备份）", value: "\(report.withEditAttachment)")
            }
            LabeledContent(report.accurate ? "NAS 已有" : "缓存命中", value: "\(report.existing)")
            LabeledContent("待传或待核验", value: "\(report.newCount)")
            LabeledContent("已知待传容量", value: formatByteSize(report.bytes))
            if report.unknownSize > 0 { LabeledContent("大小待确认", value: "\(report.unknownSize)") }
            if report.accurate {
                LabeledContent("需从 iCloud 下载", value: "\(report.cloud)")
            }
            if report.unsupported > 0 {
                DisclosureGroup {
                    ForEach(report.unsupportedReasons.keys.sorted(), id: \.self) { reason in
                        LabeledContent {
                            Text("\(report.unsupportedReasons[reason, default: 0])").monospacedDigit()
                        } label: {
                            Text(reason).fixedSize(horizontal: false, vertical: true)
                        }
                        .font(.subheadline)
                    }
                } label: {
                    LabeledContent("异常或不支持", value: "\(report.unsupported)")
                }
            } else if report.accurate {
                LabeledContent("异常或不支持", value: "0")
            }
            if report.withEditAttachment > 0 {
                Text("含编辑附件的照片会一起备份原片、编辑后照片、编辑参数和附件，始终保留本机原件。")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            if let export = status?.exportFreeBytes { LabeledContent("收件箱可用", value: formatByteSize(export)) }
            if let maximum = status?.maxResourceBytes { LabeledContent("单个原件上限", value: formatByteSize(maximum)) }
            if let free = status?.primaryFreeBytes, free >= 0 {
                LabeledContent("NAS 主盘可用", value: formatByteSize(free))
                if report.bytes > free - max(0, status?.minFreeBytes ?? 0) { Text("空间可能不足，请先释放 NAS 空间。").foregroundStyle(.orange) }
            }
        }
    }
}

struct AlbumPickerSheet: View {
    @Environment(\.dismiss) private var dismiss
    @ObservedObject var work: UploadModel

    private var userAlbums: [AlbumChoice] { work.albums.filter { !$0.isSmartAlbum } }
    private var smartAlbums: [AlbumChoice] { work.albums.filter(\.isSmartAlbum) }
    private var allSelected: Bool { !work.albums.isEmpty && work.selectedAlbumIDs.count == work.albums.count }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    HStack {
                        Button(allSelected ? "取消全选" : "全选所有相册（\(work.albums.count)）") {
                            if allSelected { work.clearAlbumSelection() }
                            else { work.selectAllAlbums() }
                        }.disabled(work.albums.isEmpty || work.refreshingCounts)
                        Spacer()
                        if work.refreshingCounts || work.countingAlbums {
                            ProgressView()
                        } else {
                            Text("去重后 \(work.selectedAlbumsAssetCount) 项")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                if work.refreshingCounts {
                    HStack {
                        ProgressView()
                        Text("正在读取相册列表...").foregroundStyle(.secondary)
                    }
                } else if work.albums.isEmpty {
                    Text(work.authStatus == .authorized || work.authStatus == .limited
                         ? "当前筛选条件下没有非空相册。"
                         : "请先授予照片图库访问权限。").foregroundStyle(.secondary)
                } else {
                    if !userAlbums.isEmpty {
                        Section("我的相簿") {
                            ForEach(userAlbums) { album in albumRow(album) }
                        }
                    }
                    if !smartAlbums.isEmpty {
                        Section("系统与智能相簿") {
                            ForEach(smartAlbums) { album in albumRow(album) }
                        }
                    }
                }
            }
            .navigationTitle("选择相册")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("刷新") {
                        Task { await work.refreshLibrary(requestAccess: true) }
                    }.disabled(work.loadingLibrary)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("完成") { dismiss() }
                }
            }
        }
    }

    @ViewBuilder
    private func albumRow(_ album: AlbumChoice) -> some View {
        let checked = work.selectedAlbumIDs.contains(album.id)
        Button {
            work.toggleAlbum(album.id)
        } label: {
            HStack {
                Image(systemName: checked ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(checked ? Color.accentColor : Color.secondary)
                Text(album.title).foregroundStyle(.primary)
                Spacer()
                Text("\(album.count)").foregroundStyle(.secondary)
            }
        }
    }
}


struct PairingDeadline: View {
    enum Subject { case current, device, legacy }
    let milliseconds: Int64
    let subject: Subject
    var warningsOnly = false

    var body: some View {
        // Update a visible reminder even if no new connection check is needed.
        TimelineView(.periodic(from: .now, by: 3600)) { context in
            if let expiry = PairingExpiry(unixMilliseconds: milliseconds, now: context.date),
               !warningsOnly || expiry.warningDays != nil {
                VStack(alignment: .leading, spacing: 4) {
                    let deadline = expiry.date.formatted(date: .abbreviated, time: .shortened)
                    if subject == .legacy {
                        Text("旧版配对迁移截止时间为 \(deadline)。")
                    } else {
                        Text("配对到期时间为 \(deadline)。")
                    }
                    if let days = expiry.warningDays {
                        if days == 0 {
                            Label("按本机时间已到期，请核对 NAS 授权。", systemImage: "exclamationmark.triangle")
                                .foregroundStyle(.red)
                        } else {
                            Label("将在 \(days) 天内到期。", systemImage: "clock.badge.exclamationmark")
                                .foregroundStyle(days <= 7 ? Color.red : .orange)
                        }
                        if subject == .current {
                            Text("如有未完成的上传，请保留原件和当前配对，联系管理员核对分片。重新配对无法接续旧任务。")
                        }
                    }
                }
                .font(.footnote)
                .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

struct BackupConnection: View {
    @ObservedObject var work: UploadModel
    let fallback: String

    var body: some View {
        if work.checkingStatus {
            ProgressView("正在验证接收端连接…")
        } else if let error = work.statusError {
            Label(work.serverStatus == nil ? "连接验证失败 · " + error : error, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
        } else if let status = work.serverStatus {
            if status.syntheticOnly {
                Label("已连接 · 测试模式，禁止清理", systemImage: "testtube.2")
            } else if status.primaryReady == false {
                Label("主存储不可用，请检查挂载", systemImage: "externaldrive.badge.exclamationmark").foregroundStyle(.orange)
            } else if status.exportEnabled == true && (status.exportReady == false || status.targetBound == false) {
                Label(status.ingestDescription, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
            } else if status.backupMounted {
                Label("已连接 · 独立备份卷在线", systemImage: "checkmark.circle").foregroundStyle(.teal)
            } else {
                Label("已连接 · 等待独立备份卷", systemImage: "externaldrive.badge.exclamationmark").foregroundStyle(.orange)
            }
            if let deadline = status.pairingExpiresAt {
                PairingDeadline(milliseconds: deadline, subject: .current, warningsOnly: true)
            }
        } else {
            Label(fallback, systemImage: "externaldrive").foregroundStyle(.secondary)
        }
    }
}

struct BackupRing: View {
    @ObservedObject private var manager = TransferAutomation.shared
    @ObservedObject private var work = TransferAutomation.shared.work
    @Environment(\.accessibilityReduceMotion) private var reduced
    var size: CGFloat = 32
    var idleSymbol: String = "person.fill"
    private var color: Color {
        switch manager.phase {
        case .verified: .green
        case .attention: .orange
        case .unpaired, .paused, .off: .secondary
        default: .accentColor
        }
    }
    var body: some View {
        let progress = Double(work.progressDone) / Double(max(1, work.progressTotal))
        ZStack {
            Circle().stroke(color.opacity(0.18), lineWidth: 2.5)
            Circle().trim(from: 0, to: manager.phase == .sending ? min(1, max(0, progress)) : 1)
                .stroke(color, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                .rotationEffect(.degrees(-90))
                .animation(reduced ? nil : .easeOut(duration: 0.25), value: progress)
            Image(systemName: manager.phase == .attention ? "exclamationmark" :
                    manager.phase == .verified ? "checkmark.shield.fill" : idleSymbol)
                .font(.system(size: size * 0.44, weight: .medium)).foregroundStyle(color)
        }.frame(width: size, height: size).accessibilityHidden(true)
    }
}

/// iOS 26.1 shows backup progress in the tab bar accessory, like a now-playing bar,
/// instead of a strip inside the photo wall.
struct BackupAccessory: ViewModifier {
    @ObservedObject private var manager = TransferAutomation.shared
    @ObservedObject private var work = TransferAutomation.shared.work
    let open: () -> Void

    static var supported: Bool {
        if #available(iOS 26.1, *) { true } else { false }
    }
    @MainActor static func visible(work: UploadModel, manager: TransferAutomation) -> Bool {
        #if targetEnvironment(simulator)
        if ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"] == "accessory" { return true }
        #endif
        return work.running || manager.phase == .attention || manager.phase == .paused
    }

    func body(content: Content) -> some View {
        if #available(iOS 26.1, *) {
            content.tabViewBottomAccessory(isEnabled: Self.visible(work: work, manager: manager)) {
                BackupAccessoryBar(open: open)
            }
        } else { content }
    }
}

@available(iOS 26, *)
private struct BackupAccessoryBar: View {
    @ObservedObject private var manager = TransferAutomation.shared
    @ObservedObject private var work = TransferAutomation.shared.work
    @Environment(\.tabViewBottomAccessoryPlacement) private var placement
    let open: () -> Void

    var body: some View {
        let counting = work.running && work.progressTotal > 0
        Button(action: open) {
            HStack(spacing: 10) {
                BackupRing(size: 24, idleSymbol: "icloud.and.arrow.up")
                VStack(alignment: .leading, spacing: 1) {
                    Text(manager.phase.displayTitle).font(.subheadline.weight(.semibold)).lineLimit(1)
                    if counting && placement != .inline {
                        Text("\(work.progressDone) / \(work.progressTotal)").font(.caption).monospacedDigit()
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 4)
                if counting && placement == .inline {
                    Text("\(work.progressDone)/\(work.progressTotal)").font(.caption).monospacedDigit()
                } else if !work.failures.isEmpty {
                    Text("\(work.failures.count) 项失败").font(.caption.weight(.medium)).foregroundStyle(.orange)
                }
                Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 14)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("照片备份")
        .accessibilityValue(manager.phase.displayTitle + (counting ? " \(work.progressDone) / \(work.progressTotal)" : ""))
        .accessibilityIdentifier("gallery.backup.accessory")
    }
}

struct BackupStrip: View {
    @ObservedObject private var manager = TransferAutomation.shared
    @ObservedObject private var work = TransferAutomation.shared.work
    /// The tab bar accessory already shows progress; skip the inline strip there.
    var suppressed = false
    let open: () -> Void
    var body: some View {
        if !suppressed && BackupAccessory.visible(work: work, manager: manager) {
            Button(action: open) {
                VStack(spacing: 6) {
                    HStack {
                        Text(manager.phase.displayTitle)
                        Spacer()
                        if work.running && work.progressTotal > 0 { Text("\(work.progressDone) / \(work.progressTotal)").monospacedDigit() }
                        Image(systemName: "chevron.right")
                    }
                    if work.running && work.progressTotal > 0 {
                        ProgressView(value: Double(work.progressDone), total: Double(work.progressTotal))
                    }
                }.font(.footnote).padding(.horizontal).frame(minHeight: 44)
            }.accessibilityIdentifier("gallery.backup.progress")
        }
    }
}
