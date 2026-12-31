import AVFoundation
import ImageIO
import SwiftUI
import UIKit
import UniformTypeIdentifiers

private struct StagedPreviewItem: Identifiable {
    let id: String
    let name: String
    let isVideo: Bool
    let bytes: Int64
    let thumbnail: UIImage?
}

@MainActor @Observable
private final class ShareStageModel {
    enum Phase { case idle, staging, finished, cancelled, failed }

    @ObservationIgnored var stagingChanged: ((Bool) -> Void)?
    var phase: Phase = .idle {
        didSet { stagingChanged?(phase == .staging) }
    }
    var total = 0
    var processed = 0
    var imported = 0
    var skipped = 0
    var photoCount = 0
    var videoCount = 0
    var totalBytes: Int64 = 0
    var previews: [StagedPreviewItem] = []
    var currentName = ""
    var errorMessage: String?

    var fraction: Double {
        total > 0 ? min(1, Double(processed) / Double(total)) : 0
    }

    private var task: Task<Void, Never>?

    func start(providers: [NSItemProvider]) {
        guard phase == .idle else { return }
        total = providers.count
        guard total > 0 else {
            phase = .failed
            errorMessage = String(localized: "未检测到可暂存的照片或视频。")
            return
        }
        guard let inbox = TransferSnapshot.inbox else {
            phase = .failed
            errorMessage = String(localized: "请检查共享容器（App Group）配置。")
            return
        }
        phase = .staging
        task = Task { [weak self] in
            await self?.run(providers: providers, inbox: inbox)
        }
    }

    func cancel() {
        task?.cancel()
        currentLoad?.cancel()
        if let currentStaging { try? FileManager.default.removeItem(at: currentStaging) }
        task = nil
        if phase == .staging {
            phase = .cancelled
        }
    }

    private func run(providers: [NSItemProvider], inbox: URL) async {
        let scan = Task.detached(priority: .utility) { Self.existingInboxBytes(inbox) }
        let existingBytes = await withTaskCancellationHandler {
            await scan.value
        } onCancel: { scan.cancel() }
        for provider in providers {
            if Task.isCancelled {
                phase = .cancelled
                return
            }
            let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
            guard let type = types.first(where: { $0.conforms(to: .image) || $0.conforms(to: .movie) }) else {
                skipped += 1
                processed += 1
                continue
            }
            let isVideo = type.conforms(to: .movie) && !type.conforms(to: .image)
            let captureThumb = previews.count < 16
            let remaining = TransferSnapshot.remainingInboxCapacity(existing: existingBytes, staged: totalBytes)
            let id = UUID().uuidString
            let staging = inbox.appending(path: "." + id)
            currentStaging = staging
            defer { currentStaging = nil }
            let outcome = await stageSingle(provider: provider, type: type, isVideo: isVideo, id: id,
                                            inbox: inbox, captureThumb: captureThumb, remaining: remaining)
            if Task.isCancelled {
                try? FileManager.default.removeItem(at: staging)
                phase = .cancelled
                return
            }
            processed += 1
            if let item = outcome {
                // Publish and count in the same actor turn. The staging
                // directory is on the same volume and hidden from the app.
                do {
                    try FileManager.default.moveItem(at: staging, to: inbox.appending(path: id))
                } catch {
                    try? FileManager.default.removeItem(at: staging)
                    skipped += 1
                    continue
                }
                imported += 1
                if item.isVideo { videoCount += 1 } else { photoCount += 1 }
                totalBytes += item.bytes
                currentName = item.name
                if captureThumb {
                    previews.append(item)
                }
            } else {
                skipped += 1
            }
        }
        phase = imported > 0 ? .finished : .failed
        if imported == 0 && errorMessage == nil {
            errorMessage = String(localized: "未能暂存所选项目，请确认格式受支持后重试。")
        }
    }

    @ObservationIgnored private var currentLoad: Progress?
    @ObservationIgnored private var currentStaging: URL?

    private func stageSingle(
        provider: NSItemProvider,
        type: UTType,
        isVideo: Bool,
        id: String,
        inbox: URL,
        captureThumb: Bool,
        remaining: Int64
    ) async -> StagedPreviewItem? {
        guard remaining > 0 else { return nil }
        let typeID = type.identifier
        let preferredExt = type.preferredFilenameExtension
        let cancellation = Progress(totalUnitCount: 1)
        currentLoad = cancellation
        defer { currentLoad = nil }
        return await withCheckedContinuation { continuation in
            let load = provider.loadFileRepresentation(forTypeIdentifier: typeID) { source, _ in
                guard let source, !cancellation.isCancelled else { continuation.resume(returning: nil); return }
                let fm = FileManager.default
                var staging = inbox.appending(path: "." + id)
                do {
                    try fm.createDirectory(at: staging, withIntermediateDirectories: true, attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
                    var flags = URLResourceValues()
                    flags.isExcludedFromBackup = true
                    try staging.setResourceValues(flags)
                    let info = try source.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
                    let free = try staging.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
                    guard info.isRegularFile == true, info.isSymbolicLink != true,
                          let bytes = info.fileSize, bytes > 0, Int64(bytes) <= remaining,
                          let capacity = free.volumeAvailableCapacityForImportantUsage,
                          Int64(bytes) <= capacity - 256 * 1024 * 1024 else { throw CocoaError(.fileWriteOutOfSpace) }
                    let invalid = CharacterSet.controlCharacters.union(CharacterSet(charactersIn: "/:\\"))
                    var name = source.lastPathComponent.components(separatedBy: invalid).joined(separator: "_")
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    if name.isEmpty || name.hasPrefix(".") || name.utf8.count > 230 {
                        name = id + "." + (preferredExt ?? "bin")
                    }
                    let existingType = UTType(filenameExtension: (name as NSString).pathExtension)
                    if existingType?.conforms(to: isVideo ? .movie : .image) != true, let ext = preferredExt {
                        name += "." + ext
                    }
                    guard let content = UTType(filenameExtension: (name as NSString).pathExtension),
                          content.conforms(to: isVideo ? .movie : .image) else { throw CocoaError(.fileReadCorruptFile) }
                    let stagedFile = staging.appending(component: name)
                    try fm.copyItem(at: source, to: stagedFile)
                    try fm.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: stagedFile.path)
                    let size = Int64((try? stagedFile.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
                    guard size == Int64(bytes), size <= remaining else { throw CocoaError(.fileReadCorruptFile) }
                    guard !cancellation.isCancelled else { throw CancellationError() }
                    let thumbLimit = isVideo ? 24 * 1024 * 1024 : 48 * 1024 * 1024
                    let thumb: UIImage? = captureThumb && bytes <= thumbLimit ? Self.makeThumbnail(url: stagedFile, isVideo: isVideo) : nil
                    guard !cancellation.isCancelled else { throw CancellationError() }
                    continuation.resume(returning: StagedPreviewItem(
                        id: id, name: name, isVideo: isVideo, bytes: size, thumbnail: thumb
                    ))
                } catch {
                    try? fm.removeItem(at: staging)
                    continuation.resume(returning: nil)
                }
            }
            cancellation.addChild(load, withPendingUnitCount: 1)
        }
    }

    private nonisolated static func existingInboxBytes(_ inbox: URL) -> Int64 {
        let fm = FileManager.default
        guard let enumerator = fm.enumerator(
            at: inbox,
            includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey],
            options: [.skipsPackageDescendants]
        ) else { return 0 }
        var total: Int64 = 0
        for case let fileURL as URL in enumerator {
            if Task.isCancelled { break }
            guard let vals = try? fileURL.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                  vals.isRegularFile == true else { continue }
            total += Int64(vals.fileSize ?? 0)
        }
        return total
    }

    private nonisolated static func makeThumbnail(url: URL, isVideo: Bool) -> UIImage? {
        if isVideo {
            let asset = AVURLAsset(url: url)
            let generator = AVAssetImageGenerator(asset: asset)
            generator.appliesPreferredTrackTransform = true
            generator.maximumSize = CGSize(width: 140, height: 140)
            if let cg = try? generator.copyCGImage(at: CMTime(seconds: 0.1, preferredTimescale: 600), actualTime: nil) {
                return UIImage(cgImage: cg)
            }
            return nil
        }
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 140,
            kCGImageSourceShouldCache: false,
            kCGImageSourceShouldCacheImmediately: true
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: cg)
    }
}

private struct ShareStageView: View {
    let model: ShareStageModel
    let onFinish: () -> Void
    let onCancel: () -> Void

    private var accentColor: Color { Color(red: 0.02, green: 0.43, blue: 0.44) }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 18) {
                    headerCard
                    if !model.previews.isEmpty {
                        previewStrip
                    }
                    detailCard
                }
                .padding(18)
            }
            .background(Color(uiColor: .systemGroupedBackground))
            .navigationTitle("加入 Lumina 上传")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if model.phase == .staging {
                        Button("取消") { onCancel() }
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("完成") { onFinish() }
                        .disabled(model.phase == .staging)
                }
            }
        }
        .tint(accentColor)
    }

    private var headerCard: some View {
        VStack(spacing: 12) {
            ZStack {
                Circle()
                    .fill(statusColor.opacity(0.14))
                    .frame(width: 58, height: 58)
                Image(systemName: statusIcon)
                    .font(.system(size: 26, weight: .semibold))
                    .foregroundStyle(statusColor)
            }
            Text(statusTitle)
                .font(.title3.bold())
                .multilineTextAlignment(.center)
            Text(statusSubtitle)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            if model.phase == .staging {
                VStack(spacing: 6) {
                    ProgressView(value: model.fraction)
                        .tint(accentColor)
                    HStack {
                        Text("\(model.processed) / \(model.total)")
                            .monospacedDigit()
                        Spacer()
                        if model.totalBytes > 0 {
                            Text(ByteCountFormatter.string(fromByteCount: model.totalBytes, countStyle: .file))
                                .monospacedDigit()
                        }
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    if !model.currentName.isEmpty {
                        Text(model.currentName)
                            .font(.caption2)
                            .foregroundStyle(.tertiary)
                            .lineLimit(1)
                    }
                }
                .padding(.top, 4)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(18)
        .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    private var previewStrip: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("已暂存预览").font(.subheadline.weight(.semibold))
                Spacer()
                if model.imported > model.previews.count {
                    Text("显示前 \(model.previews.count) 项，共 \(model.imported) 项")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(model.previews) { item in
                        ZStack(alignment: .bottomTrailing) {
                            Group {
                                if let thumb = item.thumbnail {
                                    Image(uiImage: thumb).resizable().scaledToFill()
                                } else {
                                    Color.secondary.opacity(0.16)
                                        .overlay {
                                            Image(systemName: item.isVideo ? "video.fill" : "photo")
                                                .foregroundStyle(.secondary)
                                        }
                                }
                            }
                            .frame(width: 68, height: 68)
                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))

                            if item.isVideo {
                                Image(systemName: "play.circle.fill")
                                    .font(.caption)
                                    .foregroundStyle(.white)
                                    .shadow(radius: 2)
                                    .padding(4)
                            }
                        }
                    }
                }
            }
        }
        .padding(14)
        .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    private var detailCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            if model.imported > 0 {
                HStack(spacing: 12) {
                    if model.photoCount > 0 {
                        Label("\(model.photoCount) 张照片", systemImage: "photo")
                    }
                    if model.videoCount > 0 {
                        Label("\(model.videoCount) 个视频", systemImage: "video")
                    }
                    Spacer()
                    Text(ByteCountFormatter.string(fromByteCount: model.totalBytes, countStyle: .file))
                        .monospacedDigit()
                }
                .font(.footnote.weight(.medium))
                Divider()
            }
            if model.skipped > 0 {
                Label("已跳过 \(model.skipped) 项不受支持或读取失败的文件", systemImage: "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(.orange)
            }
            if let error = model.errorMessage {
                Text(error).font(.caption).foregroundStyle(.red)
            }
            Label("打开「Lumina 相册 → 我的 → 照片备份」即可核对并上传。系统分享仅暂存副本，保留系统原件且不会用于释放空间清理。", systemImage: "shield.lefthalf.filled")
                .font(.caption)
                .foregroundStyle(.secondary)

            if model.phase != .staging {
                Button {
                    onFinish()
                } label: {
                    Text(model.phase == .finished ? "完成并返回" : "关闭")
                        .font(.headline)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 4)
                }
                .buttonStyle(.borderedProminent)
                .padding(.top, 4)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(14)
        .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    private var statusColor: Color {
        switch model.phase {
        case .idle, .staging: accentColor
        case .finished: .green
        case .cancelled: .orange
        case .failed: .red
        }
    }

    private var statusIcon: String {
        switch model.phase {
        case .idle, .staging: "icloud.and.arrow.up"
        case .finished: "checkmark.circle.fill"
        case .cancelled: "xmark.circle.fill"
        case .failed: "exclamationmark.triangle.fill"
        }
    }

    private var statusTitle: String {
        switch model.phase {
        case .idle, .staging: String(localized: "正在暂存分享项目…")
        case .finished: String(localized: "已暂存 \(model.imported) 项")
        case .cancelled: model.imported > 0 ? String(localized: "已取消，保留已暂存的 \(model.imported) 项") : String(localized: "已取消暂存")
        case .failed: String(localized: "暂存未完成")
        }
    }

    private var statusSubtitle: String {
        switch model.phase {
        case .idle, .staging: String(localized: "正复制到共享收件箱，请稍候")
        case .finished: String(localized: "前往 Lumina 备份页确认后即可上传至 NAS")
        case .cancelled: String(localized: "未完成的临时文件已自动清理")
        case .failed: model.errorMessage ?? String(localized: "请重试")
        }
    }
}

@MainActor
final class ShareViewController: UIViewController {
    private let model = ShareStageModel()
    private var started = false

    override func viewDidLoad() {
        super.viewDidLoad()
        let host = UIHostingController(rootView: ShareStageView(
            model: model,
            onFinish: { [weak self] in
                self?.extensionContext?.completeRequest(returningItems: nil)
            },
            onCancel: { [weak self] in
                self?.model.cancel()
            }
        ))
        addChild(host)
        host.view.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.topAnchor.constraint(equalTo: view.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            host.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
        host.didMove(toParent: self)
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        guard !started else { return }
        started = true
        model.stagingChanged = { [weak self] in self?.isModalInPresentation = $0 }
        let items = extensionContext?.inputItems as? [NSExtensionItem] ?? []
        let providers = items.flatMap { $0.attachments ?? [] }
        model.start(providers: providers)
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if model.phase == .staging { model.cancel() }
    }
}
