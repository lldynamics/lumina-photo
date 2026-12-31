import SwiftUI
import MapKit
import Photos
import PhotosUI
import ImageIO
import AVKit
import os

struct PhotoDetails: View {
    struct Detail: Decodable {
        var width: Int?
        var height: Int?
        var cameraModel: String?
        var lensModel: String?
        var focalLength: String?
        var shutterSpeed: String?
        var aperture: String?
        var iso: Int?
        var notes: String?
        var rating: Int?
        var tags: [MediaTag]?
        var estimatedDate: CaptureEstimate?
        var estimateBasis: String?
        var hasOriginalBackup: Bool?
        var colorSpace: String?
        var bitDepth: Int?
        var hasGainMap: Bool?
        var isHDR: Bool?
        var formatLabel: String?
        mutating func update(_ info: CaptureInfo) {
            cameraModel = info.camera ?? cameraModel
            lensModel = info.lens ?? lensModel
            focalLength = info.focalLength ?? focalLength
            shutterSpeed = info.shutter ?? shutterSpeed
            aperture = info.aperture ?? aperture
            iso = info.iso ?? iso
            colorSpace = info.colorSpace ?? colorSpace
            bitDepth = info.bitDepth ?? bitDepth
            if info.hasGainMap { hasGainMap = true }
            formatLabel = info.formatLabel ?? formatLabel
        }
        var gpsLat: Double?
        var gpsLng: Double?
    }
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    let item: GalleryItem
    @State private var detail = Detail()
    @State private var name: String?
    @State private var bytes: Int64?
    @State private var sizeHint = "计算中"
    @State private var showingStatus = false
    @State private var editingNotes = false
    @State private var editingTags = false
    @State private var editingDate = false
    @State private var savingMeta = false
    @State private var metaRefresh = 0
    @State private var metaNotice: String?
    @State private var histogram: HistogramData?
    private var status: LibrarySignal { store.signal(item, work: work) }
    private var canEditNAS: Bool { item.remote != nil && store.api != nil && !store.offline && store.api?.session.isReadOnly != true }
    private var canEditDate: Bool { canEditNAS || (item.local != nil && store.canRead) }

    private var statusValue: some View {
        HStack(spacing: 5) {
            StatusGlyph(state: status)
            Text(status.rawValue).multilineTextAlignment(.leading)
            Image(systemName: "chevron.forward").font(.caption)
        }.foregroundStyle(.secondary)
    }

    var body: some View {
        List {
            Section {
                if let name = name ?? item.remote?.filename {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(name)
                            .font(.headline)
                            .lineLimit(2)
                            .truncationMode(.middle)
                            .textSelection(.enabled)
                        if (item.rawBadge ?? detail.formatLabel) != nil || item.isHDR || detail.isHDR == true || detail.hasGainMap == true {
                            HStack(spacing: 6) {
                                if let badge = item.rawBadge ?? detail.formatLabel {
                                    Text(badge).font(.caption2.bold())
                                        .padding(.horizontal, 6).padding(.vertical, 2)
                                        .background(.secondary.opacity(0.16), in: Capsule())
                                }
                                if item.isHDR || detail.isHDR == true || detail.hasGainMap == true {
                                    Text("HDR").font(.caption2.bold())
                                        .padding(.horizontal, 6).padding(.vertical, 2)
                                        .background(.yellow.opacity(0.22), in: Capsule())
                                }
                            }
                        }
                        if let exifSummary {
                            Text(exifSummary)
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                        }
                    }
                    .padding(.vertical, 2)
                }
            }
            if let lat = item.local?.latitude ?? detail.gpsLat, let lng = item.local?.longitude ?? detail.gpsLng {
                Section("拍摄地点") {
                    PlacePreview(lat:lat,lng:lng,title:item.remote?.locationName)
                }
            }
            Section("收藏状态") {
                if let local = item.local {
                    let state = store.favoriteState(for: item).phone ?? local.favorite
                    LabeledContent("本机", value: state ? "已收藏" : "未收藏")
                }
                if let remote = item.remote {
                    let pending = store.favorites.changes.desired(remote) != nil
                    let value = store.favorites.value(remote, sync: store.sync)
                    LabeledContent("NAS", value: (value ? "已收藏" : "未收藏") + (pending ? " · 待同步" : ""))
                    if pending {
                        Button("重试同步收藏") { Task { await store.favorites.flush(store) } }
                            .disabled(store.offline || store.favorites.sending)
                    }
                }
            }
            if canEditNAS {
                Section("评分、备注与标签") {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("评分")
                        StarRatingControl(rating: detail.rating ?? 0, disabled: savingMeta) { next in
                            Task { await saveRating(next) }
                        }
                    }
                    Button { editingNotes = true } label: {
                        HStack(alignment: .top) {
                            Text("备注").foregroundStyle(.primary)
                            Spacer(minLength: 12)
                            Text((detail.notes ?? "").isEmpty ? "添加备注…" : (detail.notes ?? ""))
                                .foregroundStyle((detail.notes ?? "").isEmpty ? .tertiary : .secondary)
                                .multilineTextAlignment(.trailing)
                                .lineLimit(3)
                        }
                    }
                    Button { editingTags = true } label: {
                        let tagList = detail.tags ?? []
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Text("标签").foregroundStyle(.primary)
                                Spacer(minLength: 12)
                                if tagList.isEmpty {
                                    Text("添加标签…").foregroundStyle(.tertiary)
                                } else {
                                    Text("\(tagList.count) 个")
                                        .font(.caption.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                }
                            }
                            if !tagList.isEmpty {
                                ScrollView(.horizontal) {
                                    HStack(spacing: 6) {
                                        ForEach(tagList) { tag in
                                            Text(tag.displayName)
                                                .font(.caption.weight(.medium))
                                                .foregroundStyle(.primary)
                                                .padding(.horizontal, 9).padding(.vertical, 4)
                                                .background(.secondary.opacity(0.14), in: Capsule())
                                        }
                                    }
                                }.scrollIndicators(.hidden)
                            }
                        }
                    }
                    if let metaNotice {
                        Text(metaNotice).font(.footnote).foregroundStyle(.orange)
                    }
                }
            }
            if let histogram, !item.video {
                Section("色彩直方图") {
                    RGBHistogramView(data: histogram)
                        .listRowInsets(EdgeInsets(top: 10, leading: 12, bottom: 10, trailing: 12))
                }
            }
            Section("详细信息") {
                HStack(alignment: .center, spacing: 8) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("拍摄时间")
                        Text(item.date == .distantPast ? "未知" : item.date.formatted(date: .numeric, time: .shortened))
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .monospacedDigit()
                        if let est = detail.estimatedDate ?? item.remote?.estimatedDate {
                            Text("估算年代：" + WallDate.title(est.key) + (detail.estimateBasis.map { " · " + $0 } ?? ""))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    Spacer(minLength: 4)
                    if canEditDate {
                        Button("修改") { editingDate = true }
                            .font(.caption.weight(.medium))
                            .buttonStyle(.bordered)
                    }
                }
                if let w = detail.width, let h = detail.height { LabeledContent("尺寸", value: "\(w) × \(h)") }
                if let spec = formatSpec { LabeledContent("格式与色域", value: spec) }
                if let camera = detail.cameraModel { LabeledContent("设备", value: camera) }
                if let lens = detail.lensModel { LabeledContent("镜头", value: lens) }
                if let focal = detail.focalLength { LabeledContent("焦距", value: focal) }
                if let aperture = detail.aperture { LabeledContent("光圈", value: aperture) }
                if let shutter = detail.shutterSpeed { LabeledContent("快门", value: shutter) }
                if let iso = detail.iso { LabeledContent("ISO", value: String(iso)) }
                if let location = item.remote?.locationName { LabeledContent("地点", value: location) }
                else if let lat = detail.gpsLat, let lng = detail.gpsLng {
                    LabeledContent("位置", value: String(format: "%.4f, %.4f", lat, lng))
                }
                LabeledContent(item.live ? "静态原件" : "文件大小", value: (bytes ?? item.remote?.fileSize).map(formatByteSize) ?? sizeHint)
                Button { showingStatus = true } label: {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 8) {
                            Text("照片状态").fixedSize()
                            Spacer(minLength: 4)
                            statusValue.fixedSize()
                        }
                        VStack(alignment: .leading, spacing: 6) {
                            Text("照片状态")
                            statusValue
                        }
                    }.accessibilityElement(children: .ignore)
                        .accessibilityLabel("照片状态").accessibilityValue(status.rawValue)
                }.sheet(isPresented: $showingStatus) { StatusSheet(item: item) }
            }
        }
        .sheet(isPresented: $editingNotes) {
            PhotoNotesSheet(text: detail.notes ?? "", saving: savingMeta) { value in
                await saveNotes(value)
            }
        }
        .sheet(isPresented: $editingTags) {
            if let remote = item.remote {
                TagPickerSheet(targets: [remote], assigned: detail.tags) {
                    metaRefresh += 1
                }
            }
        }
        .sheet(isPresented: $editingDate) {
            SingleDateEditorSheet(
                item: item,
                initialEstimate: detail.estimatedDate ?? item.remote?.estimatedDate,
                initialBasis: detail.estimateBasis
            ) {
                metaRefresh += 1
            }
        }
        .task(id: "\(item.id)-\(metaRefresh)-\(store.api?.unlockEpoch.uuidString ?? "")-\(store.api?.connectionID.uuidString ?? "")") {
            detail = Detail()
            name = nil
            bytes = nil
            let access = store.api
            @MainActor func stillCurrent() -> Bool {
                guard !Task.isCancelled else { return false }
                guard item.remote != nil else { return true }
                guard let access, !access.session.isLocked else { return false }
                return access.matchesAccess(store.api)
            }
            if let remote = item.remote, let api = store.api, !store.offline {
                do {
                    var fresh: Detail = try await api.get("media/\(remote.id)", ["spaces": "1"])
                    guard !Task.isCancelled, api.matchesAccess(store.api), !api.session.isLocked else { return }
                    fresh.tags = fresh.tags.map(MediaTag.disambiguated)
                    detail = fresh
                } catch {
                    guard !Task.isCancelled, api.matchesAccess(store.api) else { return }
                    await store.handle(error, scope: api.session.scope)
                    guard api.matchesAccess(store.api) else { return }
                }
            }
            if let remote = item.remote, !item.video, let api = store.api,
               let file = await OfflineFiles.shared.file(remote, session: api.session) {
                let metadata = await Task.detached { CaptureInfo(CGImageSourceCreateWithURL(file as CFURL, nil)) }.value
                guard !Task.isCancelled, api.matchesAccess(store.api), !api.session.isLocked else { return }
                detail.update(metadata)
            }
            guard let local = item.local else { sizeHint = "未知"; return }
            let authorization = PHPhotoLibrary.authorizationStatus(for: .readWrite)
            guard authorization == .authorized || authorization == .limited,
                  let asset = PHAsset.fetchAssets(withLocalIdentifiers: [local.id], options: nil).firstObject else {
                sizeHint = "暂无权限"
                return
            }
            detail.width = asset.pixelWidth
            detail.height = asset.pixelHeight
            if let coordinates = asset.location?.coordinate, CLLocationCoordinate2DIsValid(coordinates) {
                detail.gpsLat = coordinates.latitude
                detail.gpsLng = coordinates.longitude
            }
            guard let resource = PHAssetResource.assetResources(for: asset).first(where: { $0.type == (local.video ? .video : .photo) }) else {
                sizeHint = "未知"; return
            }
            name = UploadModel.resourceFilename(resource)
            if !local.video {
                if let fileSize = (resource.value(forKey: "fileSize") as? NSNumber)?.int64Value, fileSize > 0 {
                    bytes = fileSize
                }
                // Prefer lightweight file-URL header reading so 50-75 MB ProRAW DNGs are not loaded into RAM just for EXIF.
                let editOpts = PHContentEditingInputRequestOptions()
                editOpts.isNetworkAccessAllowed = false
                let urlMeta = await withCheckedContinuation { (continuation: CheckedContinuation<(Int64?, CaptureInfo)?, Never>) in
                    asset.requestContentEditingInput(with: editOpts) { input, _ in
                        if let url = input?.fullSizeImageURL {
                            let fileBytes = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize).map(Int64.init)
                            let source = CGImageSourceCreateWithURL(url as CFURL, nil)
                            continuation.resume(returning: (fileBytes, CaptureInfo(source)))
                        } else {
                            continuation.resume(returning: nil)
                        }
                    }
                }
                guard stillCurrent() else { return }
                if let (fileBytes, capture) = urlMeta {
                    if bytes == nil, let fileBytes, fileBytes > 0 { bytes = fileBytes }
                    detail.update(capture)
                } else {
                    let opts = PHImageRequestOptions()
                    opts.isNetworkAccessAllowed = false
                    opts.version = .original
                    let stream = AsyncStream<(Int, CaptureInfo)> { continuation in
                        let request = PhoneMedia.manager.requestImageDataAndOrientation(for: asset, options: opts) { data, _, _, _ in
                            if let data {
                                let source = CGImageSourceCreateWithData(data as CFData, nil)
                                continuation.yield((data.count, CaptureInfo(source)))
                            }
                            continuation.finish()
                        }
                        continuation.onTermination = { @Sendable reason in
                            if case .cancelled = reason { Task { @MainActor in PhoneMedia.manager.cancelImageRequest(request) } }
                        }
                    }
                    for await metadata in stream {
                        guard stillCurrent() else { return }
                        bytes = Int64(metadata.0)
                        detail.update(metadata.1)
                        break
                    }
                }
            } else if item.remote == nil {
                let options = PHVideoRequestOptions()
                options.version = .original
                options.isNetworkAccessAllowed = false
                let stream = AsyncStream<Int64> { continuation in
                    let request = PhoneMedia.manager.requestAVAsset(forVideo: asset, options: options) { asset, _, _ in
                        if let size = (asset as? AVURLAsset).flatMap({ try? $0.url.resourceValues(forKeys: [.fileSizeKey]).fileSize }) {
                            continuation.yield(Int64(size))
                        }
                        continuation.finish()
                    }
                    continuation.onTermination = { @Sendable reason in
                        if case .cancelled = reason { Task { @MainActor in PhoneMedia.manager.cancelImageRequest(request) } }
                    }
                }
                for await size in stream { bytes = size; break }
            }
            sizeHint = "本机原件不可用"
        }
        .task(id: item.revision) {
            guard !item.video else { histogram = nil; return }
            let scope = store.visibleScope
            var sample: UIImage?
            let smallKey = ThumbnailMemoryCache.shared.key(item: item, scope: scope, large: false, cover: false)
            let coverKey = ThumbnailMemoryCache.shared.key(item: item, scope: scope, large: false, cover: true)
            sample = ThumbnailMemoryCache.shared.image(for: coverKey) ?? ThumbnailMemoryCache.shared.image(for: smallKey)
            if sample == nil, let local = item.local {
                sample = await PhoneMedia.image(id: local.id, large: false, cover: false)
            }
            if sample == nil, let remote = item.remote, let api = store.api {
                sample = LargePreviewPool.shared.cached(remote, api: api)
            }
            if sample == nil, let remote = item.remote, let cache = store.cache,
               let cachedData = await cache.read(remote.revision) {
                sample = await ThumbnailMemoryCache.decode(cachedData)
            }
            guard let sample, !Task.isCancelled else { return }
            let computed = await Task.detached(priority: .utility) {
                HistogramData.compute(image: sample, maxEdge: 192)
            }.value
            if !Task.isCancelled { histogram = computed }
        }
    }

    private var exifSummary: String? {
        var parts = [String]()
        if let focal = detail.focalLength { parts.append(focal) }
        if let aperture = detail.aperture { parts.append(aperture) }
        if let shutter = detail.shutterSpeed { parts.append(shutter) }
        if let iso = detail.iso { parts.append("ISO \(iso)") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private var formatSpec: String? {
        var parts = [String]()
        if let badge = item.rawBadge ?? detail.formatLabel { parts.append(badge) }
        if let cs = detail.colorSpace { parts.append(cs) }
        if let depth = detail.bitDepth { parts.append("\(depth)-bit") }
        if detail.hasGainMap == true { parts.append("HDR Gain Map") }
        else if item.isHDR || detail.isHDR == true { parts.append("HDR") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private func saveRating(_ value: Int) async {
        guard let remote = item.remote, let api = store.api, !store.offline else { return }
        savingMeta = true
        metaNotice = nil
        defer { savingMeta = false }
        do {
            try await api.updateMetadata(remote.id, patch: MediaMetadataPatch(rating: value, expectedSourceVersion: remote.sourceVersion))
            guard api.matchesAccess(store.api) else { return }
            detail.rating = value
        } catch {
            metaNotice = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }

    private func saveNotes(_ value: String) async -> String? {
        guard let remote = item.remote, let api = store.api, !store.offline else { return "当前未连接 NAS。" }
        savingMeta = true
        defer { savingMeta = false }
        do {
            let trimmed = value.isEmpty ? nil : value
            try await api.updateMetadata(remote.id, patch: MediaMetadataPatch(notes: .some(trimmed), expectedSourceVersion: remote.sourceVersion))
            guard api.matchesAccess(store.api) else { return "相册会话已变化。" }
            detail.notes = trimmed
            return nil
        } catch {
            await store.handle(error, scope: api.session.scope)
            return error.localizedDescription
        }
    }
}

extension GalleryStore {
    func saveOriginal(_ photo: RemotePhoto, api: GalleryAPI,
                      progress: @escaping ResourceProgress.Handler,
                      willCommit: @MainActor () throws -> Void) async throws -> Int64 {
            let directory = try mediaDirectory()
            defer { try? FileManager.default.removeItem(at: directory) }
            let needed = max(Int64(0), photo.fileSize) * 2 + 128 * 1024 * 1024
            if let free = try directory.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage,
               free < needed {
                throw CocoaError(.fileWriteOutOfSpace)
            }
            var asset = photo
            if photo.identity == nil {
                guard let checked = try await api.verifyIdentity(photo),
                      checked.mediaType == photo.mediaType && checked.hasLivePhoto == photo.hasLivePhoto
                else { throw GalleryError.mismatch }
                asset = checked
            }
            let primary = try await api.original(asset, motion: false, directory: directory, progress: progress)
            let pair = photo.hasLivePhoto ? try await api.original(asset, motion: true, directory: directory) { received, total in
                progress(photo.fileSize + received, photo.fileSize + total)
            } : nil
            guard self.api?.session.scope == api.session.scope, api.session.expires > Date() else { throw GalleryError.expired }
            let bytes = photo.fileSize + Int64((try pair?.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
            try Task.checkCancellation()
            try willCommit()
            let identifier = OSAllocatedUnfairLock<String?>(initialState: nil)
            try await PHPhotoLibrary.shared().performChanges {
                let request = PHAssetCreationRequest.forAsset()
                let createdID = request.placeholderForCreatedAsset?.localIdentifier
                identifier.withLock { $0 = createdID }
                request.creationDate = photo.date
                let options = PHAssetResourceCreationOptions()
                options.originalFilename = (photo.filename as NSString).lastPathComponent
                request.addResource(with: photo.mediaType == "video" ? .video : .photo, fileURL: primary, options: options)
                if let pair { request.addResource(with: .pairedVideo, fileURL: pair, options: nil) }
            }
            if let id = identifier.withLock({ $0 }) {
                await indexRestored(id, expected: asset)
            }
            return bytes
    }
}
