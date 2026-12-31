@preconcurrency import AVFoundation
import AVKit
import CoreImage
import CoreText
import UniformTypeIdentifiers
import SwiftUI

enum StoryMovie {
  // iOS 17's export API doesn't propagate task cancellation. Only the
  // cancellation method may be called from the task's cancellation handler.
  private final class LegacyCancellation: @unchecked Sendable {
    private let session: AVAssetExportSession
    init(_ session: AVAssetExportSession) { self.session = session }
    func cancel() { session.cancelExport() }
  }

  private static func caption(_ text: String, canvas: CGRect) throws -> CIImage {
    guard let context = CGContext(data: nil, width: Int(canvas.width), height: Int(canvas.height),
        bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { throw GalleryError.invalid }
    let label = String(text.prefix(60))
    func line(_ size: CGFloat) -> CTLine {
      let font = CTFontCreateWithName("PingFangSC-Semibold" as CFString, size, nil)
      return CTLineCreateWithAttributedString(NSAttributedString(string: label, attributes: [
        NSAttributedString.Key(kCTFontAttributeName as String): font,
        NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(gray: 1, alpha: 1)
      ]))
    }
    let base = min(canvas.width,canvas.height) * 0.063
    let scale = min(1, canvas.width * 0.84 / max(1, CTLineGetTypographicBounds(line(base),nil,nil,nil)))
    let title = line(base * scale)
    let width = CTLineGetTypographicBounds(title,nil,nil,nil)
    let y = canvas.height * 0.12
    context.setFillColor(CGColor(gray: 0, alpha: 0.5))
    let box = CGRect(x: (canvas.width - width)/2 - base * 0.5, y: y - base * 0.5, width: width + base, height: base * (scale + 1))
    context.addPath(CGPath(roundedRect: box, cornerWidth: base * 0.34, cornerHeight: base * 0.34, transform: nil))
    context.fillPath()
    context.textPosition = CGPoint(x: (canvas.width - width) / 2, y: y + base * scale * 0.1)
    CTLineDraw(title,context)
    guard let output = context.makeImage() else { throw GalleryError.invalid }
    return CIImage(cgImage: output)
  }

  private static func music(_ file: URL, duration: Int, bright: Bool) throws {
    let rate = 44100
    guard let format = AVAudioFormat(standardFormatWithSampleRate: Double(rate), channels: 1),
      let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(rate))
    else { throw GalleryError.invalid }
    let output = try AVAudioFile(forWriting: file, settings: format.settings)
    let notes =
      bright
      ? [60, 64, 67, 74, 69, 67, 64, 62, 57, 60, 64, 69, 65, 64, 62, 55]
      : [53, 60, 64, 69, 48, 55, 60, 67, 50, 57, 60, 65, 55, 62, 65, 69]
    buffer.frameLength = AVAudioFrameCount(rate)
    guard let samples = buffer.floatChannelData?[0] else { throw GalleryError.invalid }
    let beat = bright ? 0.375 : 0.75
    for second in 0..<duration {
      try Task.checkCancellation()
      for i in 0..<rate {
        let t = Double(second) + Double(i) / Double(rate)
        let current = Int(t / beat)
        var sample = 0.0
        for j in max(0, current - 3)...current {
          let offset = t - Double(j) * beat
          let pitch = notes[j % notes.count]
          let f = 440 * pow(2, Double(pitch - 69) / 12)
          let angle = 2 * Double.pi * f * offset
          let amp = exp(-2.6 * offset) * min(1, offset * 65)
          sample += amp * (sin(angle) + 0.22 * sin(2 * angle) + 0.08 * sin(3 * angle))
          if j % 4 == 0 { sample += 0.45 * sin(angle / 2) * amp }
        }
        samples[i] = Float(0.19 * sample * min(1, Double(duration) - t))
      }
      try output.write(from: buffer)
    }
  }
  static func create(
    _ files: [URL], in dir: URL, sound: String, fade: Bool,
    frameSize: CGSize = CGSize(width: 1280, height: 720), hold: Int = 3, title: String = "", track: URL? = nil,
    update: @MainActor @Sendable (String) -> Void
  ) async throws -> URL {
    let width = Int(frameSize.width), height = Int(frameSize.height)
    guard !files.isEmpty, (2...8).contains(hold), [[1280,720],[1920,1080],[720,1280],[1080,1920]].contains([width,height])
    else { throw GalleryError.invalid }
    let url = dir.appending(path: "slides.mp4")
    let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
    let input = AVAssetWriterInput(
      mediaType: .video,
      outputSettings: [
        AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: width, AVVideoHeightKey: height,
      ])
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(
      assetWriterInput: input,
      sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
        kCVPixelBufferWidthKey as String: width, kCVPixelBufferHeightKey as String: height,
      ])
    guard writer.canAdd(input) else { throw TransferError.unsupported }
    writer.add(input)
    guard writer.startWriting() else { throw writer.error ?? TransferError.unavailable }
    writer.startSession(atSourceTime: .zero)
    defer { if writer.status == .writing { writer.cancelWriting() } }
    let ctx = CIContext(options: [.cacheIntermediates: false])
    let canvas = CGRect(origin: .zero, size: frameSize)
    var previous: CIImage?
    for (i, file) in files.enumerated() {
      try Task.checkCancellation()
      await update("制作视频 \(i+1) / \(files.count)")
      guard let photo = CIImage(contentsOf: file, options: [.applyOrientationProperty: true]) else {
        throw TransferError.unsupported
      }
      let size = photo.extent
      guard size.width > 0, size.height > 0, !size.isInfinite else { throw TransferError.unsupported }
      let factor = min(canvas.width / size.width, canvas.height / size.height)
      let tx = canvas.midX - size.midX * factor
      let ty = canvas.midY - size.midY * factor
      let posed = photo.transformed(
        by: CGAffineTransform(a: factor, b: 0, c: 0, d: factor, tx: tx, ty: ty))
      var current = posed.composited(over: CIImage(color: .black).cropped(to: canvas)).cropped(
        to: canvas)
      if i == 0, !title.isEmpty {
        current = try caption(title, canvas: canvas).composited(over: current).cropped(to: canvas)
      }
      // Sparse hold frames keep the still portion inexpensive.
      for step in 0...(fade && i > 0 ? 12 : 0) {
        try Task.checkCancellation()
        let deadline = Date().addingTimeInterval(30)
        while !input.isReadyForMoreMediaData {
          guard writer.status == .writing, Date() < deadline else {
            throw writer.error ?? TransferError.unavailable
          }
          try await Task.sleep(for: .milliseconds(10))
        }
        try autoreleasepool {
          guard let pool = adaptor.pixelBufferPool else { throw TransferError.unavailable }
          var pixel: CVPixelBuffer?
          guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &pixel) == kCVReturnSuccess, let pixel
          else { throw TransferError.unavailable }
          var frame = current
          if let previous, fade, step < 12 {
            frame = previous.applyingFilter(
              "CIDissolveTransition",
              parameters: [kCIInputTargetImageKey: current, kCIInputTimeKey: Double(step) / 12])
          }
          ctx.render(frame, to: pixel, bounds: canvas, colorSpace: CGColorSpaceCreateDeviceRGB())
          guard
            adaptor.append(
              pixel, withPresentationTime: CMTime(value: Int64(i * hold * 24 + step), timescale: 24))
          else { throw writer.error ?? TransferError.unavailable }
        }
      }
      previous = current
    }
    let seconds = CMTime(value: Int64(files.count * hold), timescale: 1)
    writer.endSession(atSourceTime: seconds)
    input.markAsFinished()
    await writer.finishWriting()
    try Task.checkCancellation()
    guard writer.status == .completed else { throw writer.error ?? TransferError.unavailable }
    let resolvedSound = StorySound(anyValue: sound) ?? .calm
    if resolvedSound == .none { return url }
    await update("合成配乐…")
    let audio = track ?? dir.appending(path: "tune.caf")
    if track == nil { try music(audio, duration: files.count * hold, bright: resolvedSound == .bright) }
    let composition = AVMutableComposition()
    let range = CMTimeRange(start: .zero, duration: seconds)
    for (file, type) in [(url, AVMediaType.video), (audio, AVMediaType.audio)] {
      let source = AVURLAsset(url: file)
      guard let track = try await source.loadTracks(withMediaType: type).first,
        let dest = composition.addMutableTrack(
          withMediaType: type, preferredTrackID: kCMPersistentTrackID_Invalid)
      else { throw TransferError.unavailable }
      if type == .audio {
        let sourceRange = try await track.load(.timeRange)
        guard sourceRange.duration.seconds.isFinite, sourceRange.duration.seconds >= 0.25 else { throw TransferError.unsupported }
        var cursor = CMTime.zero
        while cursor < seconds {
          try Task.checkCancellation()
          let length = CMTimeMinimum(sourceRange.duration, seconds - cursor)
          guard length > .zero else { throw TransferError.unsupported }
          try dest.insertTimeRange(CMTimeRange(start: sourceRange.start, duration: length), of: track, at: cursor)
          cursor = cursor + length
        }
      } else {
        try dest.insertTimeRange(range, of: track, at: .zero)
      }
    }
    let output = dir.appending(path: "Lumina.mp4")
    // Prefer passthrough muxing when audio is already MP4-compatible to avoid a second H.264 encode.
    var canPassthrough = false
    if track?.pathExtension.lowercased() == "m4a" {
      canPassthrough = await AVAssetExportSession.compatibility(
        ofExportPreset: AVAssetExportPresetPassthrough, with: composition, outputFileType: .mp4
      )
    }
    let preset = canPassthrough ? AVAssetExportPresetPassthrough : AVAssetExportPresetHighestQuality
    guard let export = AVAssetExportSession(asset: composition, presetName: preset) else {
      throw TransferError.unsupported
    }
    if #available(iOS 18, *) {
      try await export.export(to: output, as: .mp4)
    } else {
      export.outputURL = output
      export.outputFileType = .mp4
      let cancellation = LegacyCancellation(export)
      try await withTaskCancellationHandler {
        try Task.checkCancellation()
        await export.export()
      } onCancel: { cancellation.cancel() }
      try Task.checkCancellation()
      guard export.status == .completed else { throw export.error ?? TransferError.unavailable }
    }
    try Task.checkCancellation()
    return output
  }
}

struct StoryExportPage: View {
  @Environment(\.dynamicTypeSize) private var typeSize
  @Environment(GalleryStore.self) var store
  @Environment(\.dismiss) var dismiss
  let story: SmartStory
  @Binding var draft: StoryDraft
  @Binding var musicFile: ShareBatch?
  @Environment(\.scenePhase) private var phase
  @State private var saved: MovieRecord.Settings?
  @State private var draftIssue: String?
  @State private var saving = false
  @State private var ending = false
  @State private var discard = false
  @State private var saveJob: Task<Void, Never>?
  @State private var saveID = UUID()
  @State private var privateDraft = false
  @State private var deviceOnly = false
  private var settings: MovieRecord.Settings { MovieRecord.Settings(draft) }
  private var needsAudio: Bool { draft.sound == "自选音频" && musicFile == nil }
  @State private var exportFailed = false
  @State private var importing = false
  @State private var choosing = false
  @State private var sorting = false
  @State private var progress: String?
  @State private var issue: String?
  @State private var batch: ShareBatch?
  @State private var player: AVPlayer?
  @State private var sharing = false
  @State private var job: Task<Void, Never>?
  private var slides: [GalleryItem] { draft.slides }
  private var frozen: Bool { batch != nil || progress != nil }
  private var hasNASItems: Bool {
    story.items.contains { $0.remote != nil } || slides.contains { $0.remote != nil }
  }
  private var draftAccess: String {
    "\(store.visibleScope?.uuidString ?? "")-\(store.relockID)-\(store.hasUnlockedFolders)"
  }

  var body: some View {
    NavigationStack {
      Form {
        if let player {
          VideoPlayer(player: player)
            .aspectRatio(draft.portrait ? 9.0 / 16 : 16.0 / 9, contentMode: .fit)
            .frame(maxWidth: .infinity, maxHeight: 440).listRowInsets(EdgeInsets())
        } else {
          Section {
            if let first = slides.first {
              CoverArt(item: first, title: draft.title, subtitle: "\(slides.count) 张 · \(draft.duration) 秒",
                       symbol: "film.stack", ratio: 2.05)
                .listRowInsets(EdgeInsets())
            }
            TextField("片头标题", text: $draft.title).onChange(of: draft.title) { _, value in
              if value.count > 60 { draft.title = String(value.prefix(60)) }
            }
            let controls = typeSize.isAccessibilitySize
              ? AnyLayout(VStackLayout(alignment: .leading, spacing: 14)) : AnyLayout(HStackLayout())
            controls {
              Button("选照片", systemImage: "photo.on.rectangle") { choosing = true }
              if !typeSize.isAccessibilitySize { Spacer() }
              Button("排序与封面", systemImage: "arrow.up.arrow.down") { sorting = true }.disabled(slides.isEmpty)
            }.buttonStyle(.borderless)
            ScrollView(.horizontal) {
              LazyHStack(spacing: 5) {
                ForEach(slides) { p in
                  Button { draft.cover(p.id) } label: {
                    GalleryImage(item: p).frame(width: 65, height: 65).clipped().clipShape(.rect(cornerRadius: 8))
                      .overlay(alignment: .bottomLeading) {
                        if p.id == slides.first?.id {
                          Text("封面").font(.caption2.bold()).foregroundStyle(.white).padding(4)
                            .background(.black.opacity(0.55), in: Capsule()).padding(3)
                        }
                      }
                  }.buttonStyle(.plain).accessibilityLabel("移到片头并设为封面")
                }
              }
            }.scrollIndicators(.hidden)
          } footer: { Text("点照片可移到片头作为封面。播放和导出均使用这里的顺序。") }
          .disabled(frozen)
          Section {
            Picker("画幅", selection: $draft.portrait) {
              Text("横屏 16∶9").tag(false)
              Text("竖屏 9∶16").tag(true)
            }.pickerStyle(.segmented)
            Picker("画质", selection: $draft.hd) {
              Text("720p").tag(false)
              Text("1080p").tag(true)
            }
            Stepper("每张 \(draft.seconds) 秒", value: $draft.seconds, in: 2...8)
            Toggle("叠化转场", isOn: $draft.fade)
            Picker("配乐", selection: $draft.sound) {
              ForEach([StorySound.calm, .bright, .none], id: \.self) { mode in
                Text(mode.displayTitle).tag(mode.legacyValue)
              }
              if musicFile != nil || needsAudio {
                Text(StorySound.custom.displayTitle).tag(StorySound.custom.legacyValue)
              }
            }
            Button("从文件选择配乐", systemImage: "music.note") { importing = true }
            if needsAudio { Text("配乐不可用，请重新选择文件或更换配乐。").foregroundStyle(.red) }
          } footer: {
            Text("请选用有权使用的音频，短音轨会循环播放。生成的视频不附带原图位置。")
          }.disabled(frozen)
        }
        if privateDraft {
          Text("此回忆含临时解锁期间选择的 NAS 照片，不能保存草稿或导出。")
            .font(.footnote).foregroundStyle(.secondary)
        } else if let draftIssue {
          Section {
            Text(draftIssue).foregroundStyle(.red)
            Button("重新保存草稿") { scheduleSave(immediate: true) }
            Button("放弃未保存的修改并关闭", role: .destructive) { discard = true }
          }
        } else if !frozen {
          Label(saving || saved != settings ? "正在保存草稿…" : (deviceOnly ? "本机草稿已保存，退出账号仍可继续" : "账号草稿已保存"),
                systemImage: saving || saved != settings ? "clock" : "checkmark.circle")
            .font(.footnote).foregroundStyle(.secondary)
        }
        if let issue { Text(issue).foregroundStyle(.secondary) }
        if let progress {
          ProgressView(progress)
          Button("取消制作") { job?.cancel() }
        } else if batch != nil {
          Button("保存或分享视频") { player?.pause(); sharing = true }
          Button("继续编辑") { player?.pause(); player = nil; batch = nil }
        }
      }
      .safeAreaInset(edge: .bottom) {
        if !frozen {
          Button { make() } label: {
            Label((exportFailed ? "重试生成" : "预览并生成") + " · \(draft.duration) 秒",
                  systemImage: exportFailed ? "arrow.clockwise" : "play.fill").frame(maxWidth: .infinity)
          }.galleryPrimaryAction().controlSize(.large)
            .foregroundStyle(.white)
            .disabled(slides.isEmpty || needsAudio || ending || privateDraft).padding().background(.bar)
        }
      }
      .navigationTitle("回忆视频").navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("完成") {
            if privateDraft || (saved == settings && !saving) { dismiss() }
            else { scheduleSave(immediate: true, close: true) }
          }.disabled(ending)
        }
      }
      .interactiveDismissDisabled(!privateDraft && (saved != settings || saving))
      .confirmationDialog("放弃本次尚未保存的修改？", isPresented: $discard, titleVisibility: .visible) {
        Button("关闭", role: .destructive) { saveJob?.cancel(); dismiss() }
      }
      .onChange(of: settings, initial: true) { _, _ in scheduleSave() }
      .onChange(of: draftAccess) { _, _ in
        if hasNASItems {
          privateDraft = true
          saveJob?.cancel()
          job?.cancel()
          player?.pause()
          dismiss()
        }
      }
      .onChange(of: phase) { _, state in
        if state != .active && !ending && saved != settings { scheduleSave(immediate: true) }
      }
      .sheet(isPresented: $sharing) { if let batch { SharePanel(batch: batch) } }
      .sheet(isPresented: $choosing) { StoryPicker(story: story, draft: $draft) }
      .sheet(isPresented: $sorting) { StoryOrder(draft: $draft) }
      .fileImporter(isPresented: $importing, allowedContentTypes: [.audio]) { result in
        do { chooseAudio(try result.get()) }
        catch { if (error as? CocoaError)?.code != .userCancelled { issue = error.localizedDescription } }
      }
      .task {
        #if targetEnvironment(simulator)
        if ProcessInfo.processInfo.environment["LUMINA_PREVIEW_TAB"] == "movie", !slides.isEmpty, !frozen { make() }
        #endif
      }
      .onDisappear { job?.cancel(); player?.pause() }
    }
  }

  private func scheduleSave(immediate: Bool = false, close: Bool = false) {
    saveJob?.cancel()
    let stamp = UUID()
    saveID = stamp
    let scope = store.visibleScope
    let access = store.api
    let snapshot = draft, candidates = story.items, music = musicFile
    if privateDraft || (access?.unlockCookie != nil && hasNASItems) {
      privateDraft = true
      saving = false
      ending = false
      return
    }
    if needsAudio {
      draftIssue = "重新选择配乐后才能保存，原草稿会保留。"
      saving = false
      ending = false
      return
    }
    ending = close
    draftIssue = nil
    saving = true
    saveJob = Task {
      defer { if stamp == saveID { saving = false; ending = false } }
      // Retain the imported audio until the archive owns its own protected copy.
      defer { withExtendedLifetime(music) {} }
      do {
        if !immediate { try await Task.sleep(for: .milliseconds(360)) }
        guard stamp == saveID, scope == store.visibleScope else { return }
        let track = music?.files.first
        let record = await Task.detached(priority: .utility) { MovieRecord(snapshot, options: candidates) }.value
        try Task.checkCancellation()
        guard stamp == saveID, scope == store.visibleScope, !privateDraft,
              access?.matchesAccess(store.api) != false, access?.session.isLocked != true else { return }
        let onDevice = try await StudioArchive.shared.saveForEditing(record, audio: track, account: scope)
        guard stamp == saveID, scope == store.visibleScope, access?.matchesAccess(store.api) != false else { return }
        store.studioGeneration += 1
        deviceOnly = onDevice
        saved = record.settings
        if close && settings == record.settings { dismiss() }
      } catch {
        if !Task.isCancelled && stamp == saveID { draftIssue = "草稿保存失败。\(error.localizedDescription)" }
      }
    }
  }

  private func chooseAudio(_ file: URL) {
    guard !frozen else { return }
    progress = "正在读取配乐…"
    issue = nil
    job = Task {
      defer { progress = nil }
      do {
        let source = try ShareBatch()
        let local = source.directory.appending(path: "music").appendingPathExtension(file.pathExtension)
        let copy = Task.detached(priority: .userInitiated) {
          let access = file.startAccessingSecurityScopedResource()
          defer { if access { file.stopAccessingSecurityScopedResource() } }
          try Task.checkCancellation()
          let info = try file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
          guard info.isRegularFile == true, let bytes = info.fileSize, bytes > 0, bytes <= 100 * 1024 * 1024 else { throw TransferError.unsupported }
          try FileManager.default.copyItem(at: file, to: local)
          try Task.checkCancellation()
          guard let track = try await AVURLAsset(url: local).loadTracks(withMediaType: .audio).first else {
            throw TransferError.unsupported
          }
          let duration = try await track.load(.timeRange).duration.seconds
          guard duration.isFinite, duration >= 0.25 else { throw TransferError.unsupported }
        }
        try await withTaskCancellationHandler { try await copy.value } onCancel: { copy.cancel() }
        try Task.checkCancellation()
        source.files = [local]
        musicFile = source
        draft.trackID = UUID()
        draft.soundMode = .custom
      } catch { if !Task.isCancelled { issue = "配乐不可用，请选择本机可播放的音频文件。" } }
    }
  }

  func make() {
    guard !frozen, !slides.isEmpty, !needsAudio, !privateDraft,
          store.api?.unlockCookie == nil || !hasNASItems else { return }
    exportFailed = false
    let cut = draft
    let scope = store.visibleScope, access = store.api
    let soundtrack = cut.soundMode == .custom ? musicFile : nil
    progress = "准备照片…"
    issue = nil
    job = Task {
      defer { progress = nil }
      defer { withExtendedLifetime(soundtrack) {} }
      do {
        let output = try ShareBatch()
        let scratch = try mediaDirectory()
        defer { try? FileManager.default.removeItem(at: scratch) }
        var inputs = [URL]()
        for (i, p) in cut.slides.enumerated() {
          guard scope == store.visibleScope, access?.matchesAccess(store.api) != false else { throw GalleryError.expired }
          try Task.checkCancellation()
          progress = "准备照片 \(i+1) / \(slides.count)"
          var image: UIImage?
          if store.canRead, let id = p.local?.id {
            image = await PhoneMedia.image(id: id, large: true, cover: false)
          }
          if image == nil, let selected = p.remote, let api = store.api {
            let remote = try await OfflineFiles.shared.exportVersion(selected, api: api, offline: store.offline)
            if let url = try await OfflineFiles.shared.validatedFile(remote, session: api.session) {
              image = await Task.detached(priority: .userInitiated) {
                UIImage(contentsOfFile: url.path)
              }.value
            }
            if image == nil && !store.offline {
              let (data, persistAllowed) = try await api.thumbnailData(remote, large: true)
              guard persistAllowed else { throw GalleryError.access }
              image = await ThumbnailMemoryCache.decode(data)
            }
            guard api.unlockCookie == nil, api.matchesAccess(store.api) else { throw GalleryError.access }
          }
          guard let image else { throw TransferError.unavailable }
          let path = scratch.appending(path: "slide-\(i).jpg")
          let edit = Adjustments.read(Adjustments.key(p, store.visibleScope))
          try await PictureRenderer.shared.jpeg(image, edit: edit, compact: true, url: path)
          inputs.append(path)
        }
        let movie = try await StoryMovie.create(
          inputs, in: scratch, sound: cut.sound, fade: cut.fade,
          frameSize: cut.size, hold: cut.seconds, title: cut.title.trimmingCharacters(in: .whitespacesAndNewlines),
          track: soundtrack?.files.first
        ) { progress = $0 }
        try Task.checkCancellation()
        guard scope == store.visibleScope, access?.matchesAccess(store.api) != false else { throw GalleryError.expired }
        let url = output.directory.appending(path: movie.lastPathComponent)
        try FileManager.default.moveItem(at: movie, to: url)
        output.files = [url]
        batch = output
        player = AVPlayer(url: url)
      } catch { if !Task.isCancelled { exportFailed = true; issue = error.localizedDescription } }
    }
  }
}

private struct StoryOrder: View {
  @Environment(\.dismiss) private var dismiss
  @Binding var draft: StoryDraft
  var body: some View {
    NavigationStack {
      List {
        ForEach(draft.slides) { item in
          HStack {
            GalleryImage(item: item).frame(width: 60, height: 60).clipped().clipShape(.rect(cornerRadius: 10))
            Text(item.date.wallLabel(.day)).font(.subheadline)
            Spacer()
            Button { draft.cover(item.id) } label: {
              Image(systemName: item.id == draft.slides.first?.id ? "star.fill" : "star")
            }.buttonStyle(.borderless).accessibilityLabel("移到片头并设为封面")
          }
        }.onMove { draft.slides.move(fromOffsets: $0, toOffset: $1) }
      }.environment(\.editMode, .constant(.active))
        .navigationTitle("拖动排序").navigationBarTitleDisplayMode(.inline)
        .toolbar { Button("完成") { dismiss() } }
    }
  }
}

private struct StoryPicker: View {
  @Environment(\.dismiss) private var dismiss
  let story: SmartStory
  @Binding var draft: StoryDraft
  @State private var picked = [GalleryItem]()
  @State private var positions = [String: Int]()
  private func update(_ items: [GalleryItem]) {
    picked = items
    positions = Dictionary(uniqueKeysWithValues: items.enumerated().map { ($0.element.id, $0.offset + 1) })
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 100), spacing: 3)], spacing: 3) {
          ForEach(story.items) { item in
            if !item.video {
              Button {
                if positions[item.id] == nil { update(picked + [item]) }
                else { update(picked.filter { $0.id != item.id }) }
              } label: {
                Color.clear.aspectRatio(1, contentMode: .fit)
                  .overlay { GalleryImage(item: item) }.clipped()
                  .overlay(alignment: .bottomTrailing) {
                    if let position = positions[item.id] {
                      Text("\(position)").font(.caption.bold()).foregroundStyle(.white)
                        .monospacedDigit().lineLimit(1).minimumScaleFactor(0.65)
                        .padding(.horizontal, 6).padding(.vertical, 3).frame(minWidth: 30, minHeight: 30)
                        .background(GalleryPalette.actionFill, in: Capsule())
                        .overlay { Capsule().strokeBorder(.white, lineWidth: 1.5) }.padding(5)
                    }
                  }
              }.accessibilityLabel(item.date.wallLabel(.day))
                .accessibilityAddTraits(positions[item.id] != nil ? .isSelected : [])
                .accessibilityValue(positions[item.id].map { "第 \($0) 张" } ?? "未选")
            }
          }
        }
      }.navigationTitle("自选照片").navigationBarTitleDisplayMode(.inline)
        .onAppear { update(draft.slides) }
        .toolbar {
          ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
          ToolbarItem(placement: .confirmationAction) {
            Button("完成 \(picked.count)") { draft.choose(picked); dismiss() }.disabled(picked.isEmpty)
          }
          ToolbarItem(placement: .bottomBar) { Button("清空选择") { update([]) } }
        }
    }
  }
}

struct CustomStory: View {
  let story: SmartStory
  @State private var draft: StoryDraft
  @State private var musicFile: ShareBatch?
  init(items: [GalleryItem], title: String) {
    let photos = items.filter { !$0.video }
    story = SmartStory(id: UUID().uuidString, title: title, subtitle: "自选照片", items: photos)
    _draft = State(initialValue: StoryDraft(title: title, slides: photos))
  }
  var body: some View { StoryExportPage(story: story, draft: $draft, musicFile: $musicFile) }
}
