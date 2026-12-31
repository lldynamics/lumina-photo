import Photos
import SwiftUI
import Vision
import os

private actor PhotoReader {
  let file = URL.cachesDirectory.appending(path: "LibraryInsights-1.json")
  func save(_ records: [String: PhotoInsight]) throws {
    if records.isEmpty {
      if FileManager.default.fileExists(atPath: file.path) {
        try FileManager.default.removeItem(at: file)
      }
    } else {
      try JSONEncoder().encode(records).write(
        to: file, options: [.atomic, .completeFileProtection])
    }
  }
  func read() throws -> [String: PhotoInsight] {
    guard FileManager.default.fileExists(atPath: file.path) else { return [:] }
    return try JSONDecoder().decode([String: PhotoInsight].self, from: Data(contentsOf: file))
  }
  private func narrow(_ eye: VNFaceLandmarkRegion2D?, _ face: CGRect) -> Bool {
    guard let points = eye?.normalizedPoints, points.count >= 4 else { return false }
    let x = points.map(\.x)
    let y = points.map(\.y)
    let width = (x.max()! - x.min()!) * face.width
    return width > 0.012 && (y.max()! - y.min()!) * face.height < width * 0.17
  }
  private func analyze(_ asset: PHAsset, _ result: inout PhotoInsight, sceneLabels: Bool) throws {
    let options = PHImageRequestOptions()
    options.isNetworkAccessAllowed = false
    options.deliveryMode = .highQualityFormat
    options.resizeMode = .fast
    options.isSynchronous = true
    let box = OSAllocatedUnfairLock<UIImage?>(initialState: nil)
    PHImageManager.default().requestImage(
      for: asset, targetSize: CGSize(width: 1800, height: 1800), contentMode: .aspectFit,
      options: options
    ) { @Sendable image, _ in box.withLock { $0 = image } }
    guard let image = box.withLock({ $0 }), let cg = image.cgImage else {
      throw TransferError.unavailable
    }
    let angle = PhotoOrientation.pairs.first { $0.0 == image.imageOrientation }?.1 ?? .up
    let normalized = CIImage(cgImage: cg).oriented(angle)
    guard let pixels = context.createCGImage(normalized, from: normalized.extent) else {
      throw GalleryError.invalid
    }
    var gray = [UInt8](repeating: 0, count: 128 * 128)
    try gray.withUnsafeMutableBytes { buffer in
      guard
        let bitmap = CGContext(
          data: buffer.baseAddress, width: 128, height: 128, bitsPerComponent: 8, bytesPerRow: 128,
          space: CGColorSpaceCreateDeviceGray(), bitmapInfo: 0)
      else { throw GalleryError.invalid }
      bitmap.interpolationQuality = .high
      bitmap.draw(pixels, in: CGRect(x: 0, y: 0, width: 128, height: 128))
    }
    result.light = Double(gray.reduce(0) { $0 + Int($1) }) / (16384 * 255)
    var edges = 0
    var hash: UInt64 = 0
    for i in 129..<(gray.count - 129) where i % 128 != 0 && i % 128 != 127 {
      let sides = Int(gray[i - 1]) + Int(gray[i + 1]) + Int(gray[i - 128]) + Int(gray[i + 128])
      edges += abs(4 * Int(gray[i]) - sides)
    }
    result.sharpness = Double(edges) / 15876
    for row in 0..<8 {
      var prior = 0
      for column in 0...8 {
        var sum = 0
        for y in (row * 16)..<(row * 16 + 16) {
          for x in (column * 14)..<(column * 14 + 14) { sum += Int(gray[y * 128 + x]) }
        }
        if column > 0 { hash = (hash << 1) | (prior > sum ? 1 : 0) }
        prior = sum
      }
    }
    result.signature = hash
    let words = VNRecognizeTextRequest()
    words.recognitionLevel = .accurate
    words.recognitionLanguages = ["zh-Hans", "en-US"]
    words.usesLanguageCorrection = true
    let faces = VNDetectFaceLandmarksRequest()
    let scenes = VNClassifyImageRequest()
    let handler = VNImageRequestHandler(cgImage: cg, orientation: angle)
    try Task.checkCancellation()
    if (try? handler.perform([words])) != nil {
      result.text = String(
        (words.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(
          separator: " "
        ).prefix(16000))
      result.ocrReady = true
    }
    if (try? handler.perform([faces])) != nil {
      result.closed = (faces.results ?? []).contains { f in
        f.confidence > 0.65 && narrow(f.landmarks?.leftEye, f.boundingBox)
          && narrow(f.landmarks?.rightEye, f.boundingBox)
      }
      result.faceCount = (faces.results ?? []).filter { $0.confidence > 0.65 }.count
      result.faceReady = true
    }
    if sceneLabels && (try? handler.perform([scenes])) != nil {
      let labels = (scenes.results ?? []).filter { $0.confidence >= 0.18 }
      result.scenes = SceneTopic.classify(labels.map { ($0.identifier, $0.confidence) })
      let terms = [
        "sunset": "日落", "sunrise": "日出", "beach": "海边", "ocean": "海边", "cat": "猫", "dog": "狗",
        "receipt": "票据", "document": "文件", "snow": "雪", "mountain": "山",
      ]
      result.labels = labels.compactMap { terms[$0.identifier] }
      if result.labels.contains("日落") { result.labels.append("晚霞") }
    }
  }
  private let context = CIContext(options: [.cacheIntermediates: false])
  func inspect(_ photo: LocalPhoto, sceneLabels: Bool) async throws -> PhotoInsight {
    guard
      let asset = PHAsset.fetchAssets(withLocalIdentifiers: [photo.id], options: nil).firstObject,
      !asset.isHidden, asset.modificationDate?.timeIntervalSince1970 == photo.modified
    else { throw TransferError.changedAsset }
    var result = PhotoInsight(modified: photo.modified)
    if !photo.video { try autoreleasepool { try analyze(asset, &result, sceneLabels: sceneLabels) } }
    try Task.checkCancellation()
    if let staged = try? await UploadModel.stage(
      asset, allowNetwork: false, requireExactCleanupPolicy: false, hashOnly: true)
    {
      defer { try? FileManager.default.removeItem(at: staged.dir) }
      result.digest = PhotoIdentity.key(
        video: photo.video, live: photo.live, parts: staged.items.map(\.part))
      result.bytes = staged.items.reduce(0) { $0 + Int64($1.part.bytes) }
      result.filename = staged.items.first?.part.filename
    } else if photo.video {
      throw TransferError.unavailable
    }
    return result
  }
}

@Observable @MainActor final class InsightIndex {
  private let reader = PhotoReader()
  var records = [String: PhotoInsight]()
  var skipped = 0
  var failed = 0
  var totals = IndexTotals()
  var revision = 0
  var groups = [ReviewSet]()
  var problem: String?
  var progress = 0
  var running = false
  var restored = false
  var ocrCount = 0
  var eligibleCount = 0
  private var generation = 0
  func refresh(_ photos: [LocalPhoto]) async {
    generation += 1
    let token = generation
    running = false
    do {
      let saved: [String: PhotoInsight]
      if restored { saved = records } else { saved = try await reader.read() }
      let filtered = await Task.detached {
        var live = [String: PhotoInsight]()
        for p in photos {
          if let r = saved[p.id], r.modified == p.modified, p.modified != nil { live[p.id] = r }
        }
        return live
      }.value
      guard generation == token else { return }
      let counts = await Task.detached {
        (filtered.values.lazy.filter(\.ocrReady).count, photos.lazy.filter { !$0.video }.count)
      }.value
      guard generation == token else { return }
      ocrCount = counts.0
      eligibleCount = counts.1
      records = filtered
      restored = true
      if saved.count != filtered.count { try await reader.save(filtered) }
      await regroup(photos, token)
    } catch {
      guard generation==token else {return}
      problem="读取本机索引失败，可清除后重新分析。"
    }
  }
  private func regroup(_ photos: [LocalPhoto], _ token: Int) async {
    let output = await Task.detached { [records] in
      (ReviewSet.groups(photos, records), IndexTotals(records: records, photos: photos))
    }.value
    if generation == token {
      groups = output.0
      totals = output.1
      revision += 1
    }
  }
  func clear() async {
    generation += 1
    running = false
    records = [:]
    ocrCount = 0
    totals = IndexTotals()
    revision += 1
    skipped = 0
    failed = 0
    groups = []
    restored = true
    progress = 0
    problem = nil
    do { try await reader.save([:]) } catch { problem = error.localizedDescription }
  }
  func run(_ photos: [LocalPhoto], again: Bool = false, sceneLabels: Bool = true) async -> Bool {
    guard !running else { return false }
    generation += 1
    let token = generation
    running = true
    problem = nil
    progress = 0
    skipped = 0
    failed = 0
    var changed = 0
    var checkpoint = 8
    var publishAt = Date().addingTimeInterval(1.5)
    defer { if generation == token { running = false } }
    do {
      for (i, photo) in photos.enumerated() {
        if token != generation { return false }
        if Task.isCancelled { break }
        progress = i + 1
        if !again, let old = records[photo.id], old.modified == photo.modified, old.bytes > 0,
          photo.video || (old.ocrReady && old.faceReady && old.faceCount != nil)
        {
          continue
        }
        do {
          let value = try await reader.inspect(photo, sceneLabels: sceneLabels)
          guard generation == token else { return false }
          if records[photo.id]?.ocrReady == true { ocrCount -= 1 }
          if value.ocrReady { ocrCount += 1 }
          records[photo.id] = value
          changed += 1
          if !photo.video && (!value.ocrReady || !value.faceReady) { failed += 1 }
          else if value.bytes == 0 { skipped += 1 }
        } catch {
          guard generation == token, !Task.isCancelled else { break }
          if case TransferError.unavailable = error { skipped += 1 } else { failed += 1 }
        }
        if changed >= checkpoint && Date() >= publishAt {
          await regroup(photos, token)
          guard generation == token else { return false }
          checkpoint = min(2048, checkpoint * 2)
          changed = 0
          publishAt = Date().addingTimeInterval(4)
        }
        // Grow checkpoint spacing as the index grows to avoid repeated full-library writes.
        if (i + 1).isMultiple(of: min(5000, 250 << min(5, i / 2000))) { try await reader.save(records) }
      }
      guard generation == token else { return false }
      try await reader.save(records)
      await regroup(photos, token)
      if (skipped > 0 || failed > 0) && generation == token { problem = "跳过 \(skipped) 项，失败 \(failed) 项。可先在系统相册下载原件再重试。" }
      return generation == token && !Task.isCancelled
    } catch {
      if generation == token { problem = error.localizedDescription }
      return false
    }
  }
}

struct InsightPanel: View {
  @Environment(GalleryStore.self) var store
  @State private var choice = "完全重复"
  @State private var query = ""
  @State private var matched = Set<String>()
  private var index: InsightIndex { store.insights }
  private let modes = ["完全重复", "相似", "连拍"]
  var body: some View {
    List {
      AnalysisPanel()
      Section {
        NavigationLink("待复核列表 · \(store.review.choices.pending.count) 项") { PendingReview() }
        if !store.review.choices.hidden.isEmpty {
          Button("恢复已忽略的照片组 · \(store.review.choices.hidden.count) 组") {
            store.review.edit { $0.hidden.removeAll() }
          }
        }
        if let issue = store.review.issue { Text(issue).foregroundStyle(.red) }
      }
      if !index.records.isEmpty {
        Section("文字识别") {
          TextField("查找票据、截图和照片中的文字", text: $query)
          Text("\(index.ocrCount) 项已完成文字识别").font(.caption).foregroundStyle(.secondary)
          if !query.isEmpty { results("文字匹配", matched) }
        }
        Section {
          ForEach(["模糊", "过暗", "闭眼"], id: \.self) { label in
            results("疑似" + label, index.totals.issues[label] ?? [])
          }
        } header: {
          Text("质量检查")
        } footer: {
          Text("清晰度、亮度和眼部轮廓仅供参考。已检查 \(index.totals.face) 张照片的面部。")
        }
        Section {
          Picker("组别", selection: $choice) { ForEach(modes, id: \.self) { Text($0) } }.pickerStyle(
            .segmented)
          let groups = index.groups.filter { $0.kind == choice && !store.review.choices.hidden.contains($0.id) }
          if groups.isEmpty { Text("暂未发现该类照片").foregroundStyle(.secondary) }
          ForEach(groups) { group in
            NavigationLink { ReviewStudio(group: group) } label: { ReviewRow(group: group) }
          }
        } header: {
          Text("保留建议")
        } footer: {
          Text("带标记的是建议保留项。完全重复按原件摘要比对，实况要求两部分都一致。相似组可能有误。")
        }
      }
      if store.api != nil {
        Section("NAS 整理") {
          NavigationLink("重复照片") { OrganizeBrowser(kind: .duplicates) }
          NavigationLink("相似照片") { OrganizeBrowser(kind: .similar) }
        }
      }
    }.navigationTitle("智能整理")
      .task(id: "\(query)-\(index.revision)") {
        let text = query
        guard !text.isEmpty else { matched = []; return }
        do { try await Task.sleep(for: .milliseconds(220)) } catch { return }
        let result = await Task.detached { [records = index.records] in
          Set(records.compactMap { key, value in
            value.text.localizedStandardContains(text) ? "p:" + key : nil
          })
        }.value
        if !Task.isCancelled { matched = result }
      }
  }
  private func results(_ name: String, _ ids: Set<String>) -> some View {
    NavigationLink {
      AlbumPhotos(
        link: AlbumLink(id: name, title: name, count: ids.count, symbol: "photo", members: ids))
    } label: {
      LabeledContent(name, value: "\(ids.count) 项")
    }.disabled(ids.isEmpty)
  }
}

private struct SpaceReleaseEntry: View {
  @Environment(GalleryStore.self) private var store
  @ObservedObject private var manager = TransferAutomation.shared
  @ObservedObject private var work = TransferAutomation.shared.work

  var body: some View {
    let endpoint = CredentialStore.loadEndpoint()
    let token = CredentialStore.loadToken()
    Section {
      if !endpoint.isEmpty && !token.isEmpty {
        NavigationLink {
          PhotoSpaceView(work: work, endpoint: endpoint, token: token)
        } label: {
          Label("空间释放中心", systemImage: "checkmark.shield")
        }
        .disabled(work.running || work.preflighting || work.preparingQueue || manager.autoRunning || manager.shareBusy)
        .accessibilityIdentifier("space.release")
      } else {
        Button("配置照片备份", systemImage: "icloud.and.arrow.up") { store.backupPage = .home }
          .accessibilityIdentifier("space.configure")
      }
    } footer: {
      Text("空间释放中心只处理已核验的备份，移除本机原件前可逐项复核。")
    }
  }
}

struct SpacePanel: View {
  @Environment(GalleryStore.self) var store
  struct Sizes: Decodable { var totalBytes, photoBytes, videoBytes, trashBytes: Int64 }
  @State private var remote: Sizes?
  @State private var local: LibraryReport?
  @State private var issue: String?
  private func size(_ n: Int64) -> String {
    ByteCountFormatter.string(fromByteCount: n, countStyle: .file)
  }
  var body: some View {
    let index = store.insights
    let volume = try? URL.documentsDirectory.resourceValues(forKeys: [
      .volumeTotalCapacityKey, .volumeAvailableCapacityForImportantUsageKey, .volumeAvailableCapacityKey,
    ])
    let sum = local?.months.reduce(Int64(0)) { $0 + $1.bytes } ?? index.totals.bytes
    let reclaim = index.groups.filter { $0.kind == "完全重复" }.reduce(Int64(0)) { result, group in
      result + group.estimate(keeping: store.review.choices.keeper(group)?.id ?? "", records: index.records).bytes
    }
    List {
      SpaceReleaseEntry()
      Section("本机") {
        if let total = volume?.volumeTotalCapacity.map(Int64.init),
           let free = volume?.volumeAvailableCapacityForImportantUsage
            ?? volume?.volumeAvailableCapacity.map(Int64.init) {
          let used = max(Int64(0), total - free)
          ProgressView(value: Double(used), total: Double(max(Int64(1), total))).tint(.teal)
          LabeledContent("设备已用", value: size(used))
          LabeledContent("设备可用", value: size(free))
        }
        LabeledContent("原件大小合计", value: sum > 0 ? size(sum) : "待分析")
        LabeledContent("重复原件预计可节省", value: index.totals.bytes > 0 ? size(reclaim) : "待分析")
        NavigationLink {
          SpaceRecommendations()
        } label: {
          Label("空间清理建议", systemImage: "sparkles.rectangle.stack")
        }.accessibilityIdentifier("space.recommendations")
        NavigationLink("按月和类型查看 · 超大视频") { StorageLedger(nas: false) }
        NavigationLink("前往整理工作台") { OrganizationCenter() }
        Text(
          "已测量 \(local?.measured ?? index.records.values.filter{$0.bytes>0}.count) 项。只计算完全重复组保留一份后的原件大小，系统优化存储和磁盘共享可能让实际释放量更小。"
        ).font(.footnote).foregroundStyle(.secondary)
      }
      Section("NAS 图库") {
        if let remote {
          LabeledContent("图库占用", value: size(remote.totalBytes))
          LabeledContent("照片", value: size(remote.photoBytes))
          LabeledContent("视频", value: size(remote.videoBytes))
          LabeledContent("回收站预计可释放", value: size(remote.trashBytes))
          NavigationLink("按月和类型查看 · 超大视频") { StorageLedger(nas: true) }
          NavigationLink("检查大文件") { OrganizeBrowser(kind: .large) }
        } else if let issue {
          Text(issue)
        } else if store.api == nil {
          ConnectPrompt()
        } else {
          ProgressView()
        }
      }
      if store.api != nil { PreviewStorage() }
    }.navigationTitle("空间与释放")
    .task(id: "\(store.localGeneration)-\(store.insights.revision)-\(store.canRead)") {
      guard store.canRead else { local = nil; return }
      let value = try? await OriginalStorage.shared.report(store.local, index: store.insights.records)
      if !Task.isCancelled { local = value }
    }
    .task(id: store.visibleScope) {
      do {
        remote = try await store.api?.get("timeline/storage", ["skipRetained": "1", "limit": "1"])
      } catch { issue = error.localizedDescription }
    }
  }
}
