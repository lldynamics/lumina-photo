import AVFoundation
import CoreImage
import CoreLocation
import CryptoKit
import Photos
import SwiftUI

enum PhotoOrientation {
    static let pairs: [(UIImage.Orientation, CGImagePropertyOrientation)] = [
        (.up, .up), (.right, .right), (.left, .left), (.down, .down),
        (.upMirrored, .upMirrored), (.downMirrored, .downMirrored),
        (.leftMirrored, .leftMirrored), (.rightMirrored, .rightMirrored),
    ]
}

actor PictureRenderer {
    static let shared = PictureRenderer()
    #if targetEnvironment(simulator)
        private let context = CIContext(options: [.cacheIntermediates: false, .useSoftwareRenderer: true])
    #else
        private let context = CIContext(options: [.cacheIntermediates: false])
    #endif

    func render(_ source: UIImage, edit: Adjustments, small: Bool = false, applyCrop: Bool = true) throws -> UIImage {
        try Task.checkCancellation()
        guard let pixels = source.cgImage else { throw GalleryError.invalid }
        let orientation = PhotoOrientation.pairs.first { $0.0 == source.imageOrientation }?.1 ?? .up
        var frame = CIImage(cgImage: pixels).oriented(orientation)
        frame = edit.orientAndStraighten(frame)
        let size = frame.extent
        let activeBox: CGRect
        if applyCrop {
            let norm = edit.normalizedCropBox(imageWidth: size.width, imageHeight: size.height)
            let width = size.width * norm.width
            let height = size.height * norm.height
            activeBox = CGRect(
                x: size.minX + size.width * norm.minX,
                y: size.minY + size.height * (1 - norm.maxY),
                width: width,
                height: height
            ).integral.intersection(size)
            frame = frame.cropped(to: activeBox)
        } else {
            activeBox = size
        }
        frame = edit.tone(frame)
        if small {
            let scale = min(1, 1920 / max(activeBox.width, activeBox.height))
            frame = frame.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        }
        let wantsP3 = pixels.colorSpace?.isWideGamutRGB == true || pixels.bitsPerComponent > 8
        let rendered: CGImage?
        if wantsP3, let p3 = CGColorSpace(name: CGColorSpace.displayP3) {
            rendered = context.createCGImage(frame, from: frame.extent, format: .RGBA8, colorSpace: p3)
        } else {
            rendered = context.createCGImage(frame, from: frame.extent)
        }
        guard let output = rendered else { throw GalleryError.invalid }
        return UIImage(cgImage: output)
    }

    func jpeg(_ image: UIImage, edit: Adjustments, compact: Bool, url: URL) throws {
        let output = try render(image, edit: edit, small: compact)
        guard let data = output.jpegData(compressionQuality: compact ? 0.76 : 0.96) else { throw GalleryError.invalid }
        try data.write(to: url, options: [.atomic, .completeFileProtection])
    }
}

enum ShareStyle { case original, current, compact }

@MainActor
enum PictureSource {
    private nonisolated static func decodeHDR(data: Data, fallbackOrientation: CGImagePropertyOrientation? = nil) -> UIImage? {
        var config = UIImageReader.Configuration()
        config.prefersHighDynamicRange = true
        if let decoded = UIImageReader(configuration: config).image(data: data),
           decoded.size.width > 0 && decoded.size.height > 0 {
            return decoded
        }
        guard let pixels = UIImage(data: data)?.cgImage else { return nil }
        let orientation = fallbackOrientation.flatMap { angle in
            PhotoOrientation.pairs.first { $0.1 == angle }?.0
        } ?? .up
        return UIImage(cgImage: pixels, scale: 1, orientation: orientation)
    }

    private nonisolated static func decodeHDR(file: URL) -> UIImage? {
        var config = UIImageReader.Configuration()
        config.prefersHighDynamicRange = true
        if let decoded = UIImageReader(configuration: config).image(contentsOf: file),
           decoded.size.width > 0 && decoded.size.height > 0 {
            return decoded
        }
        return UIImage(contentsOfFile: file.path)
    }

    static func read(_ item: GalleryItem, store: GalleryStore, original: Bool,
                     allowCloud: Bool = false,
                     progress: ResourceProgress.Handler? = nil) async throws -> UIImage {
        if let id = item.local?.id, let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject {
            let options = PHImageRequestOptions()
            options.version = original ? .original : .current
            options.isNetworkAccessAllowed = allowCloud
            options.deliveryMode = .highQualityFormat
            if allowCloud, let progress {
                options.progressHandler = { value, _, _, _ in
                    progress(Int64(value * 1000), 1000)
                }
            }
            let stream = AsyncStream<(Data, CGImagePropertyOrientation)> { continuation in
                let request = PHImageManager.default().requestImageDataAndOrientation(for: asset, options: options) { data, _, angle, _ in
                    if let data { continuation.yield((data, angle)) }
                    continuation.finish()
                }
                continuation.onTermination = { @Sendable reason in
                    if case .cancelled = reason {
                        Task { @MainActor in PHImageManager.default().cancelImageRequest(request) }
                    }
                }
            }
            var result: (Data, CGImagePropertyOrientation)?
            for await value in stream { result = value; break }
            try Task.checkCancellation()
            if let (bytes, angle) = result,
               let decoded = await Task.detached(priority: .userInitiated, operation: { Self.decodeHDR(data: bytes, fallbackOrientation: angle) }).value {
                return decoded
            }
            if !original { throw TransferError.unavailable }
        }
        guard let api = store.api, let selected = item.remote else { throw TransferError.unavailable }
        let remote = try await OfflineFiles.shared.exportVersion(selected, api: api, offline: store.offline)
        if let file = try await OfflineFiles.shared.validatedFile(remote, session: api.session),
           let image = await Task.detached(priority: .userInitiated, operation: { Self.decodeHDR(file: file) }).value,
           store.visibleScope == api.session.scope { return image }
        guard !store.offline else { throw TransferError.unavailable }
        let directory = try mediaDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = try await api.original(remote, motion: false, directory: directory, progress: progress)
        guard store.visibleScope == api.session.scope,
              let image = await Task.detached(priority: .userInitiated, operation: { Self.decodeHDR(file: file) }).value else {
            throw TransferError.unavailable
        }
        return image
    }

    static func movie(_ item: GalleryItem, store: GalleryStore, compact: Bool, url: URL) async throws {
        let source: AVAsset
        let folder = try mediaDirectory()
        defer { try? FileManager.default.removeItem(at: folder) }
        if let id = item.local?.id, let local = await PhoneMedia.player(id: id) {
            source = local.asset
        } else if let selected = item.remote, let api = store.api {
            let remote = try await OfflineFiles.shared.exportVersion(selected, api: api, offline: store.offline)
            if let file = try await OfflineFiles.shared.validatedFile(remote, session: api.session) {
                source = AVURLAsset(url: file)
            } else {
                guard !store.offline else { throw TransferError.unavailable }
                source = AVURLAsset(url: try await api.original(remote, motion: false, directory: folder))
            }
        } else {
            throw TransferError.unavailable
        }
        guard
            let export = AVAssetExportSession(
                asset: source, presetName: compact ? AVAssetExportPresetMediumQuality : AVAssetExportPresetHighestQuality)
        else { throw TransferError.unsupported }
        export.metadata = []
        export.metadataItemFilter = .forSharing()
        if #available(iOS 18, *) {
            try await export.export(to: url, as: .mp4)
        } else {
            export.outputURL = url
            export.outputFileType = .mp4
            await export.export()
            guard export.status == .completed else { throw export.error ?? TransferError.unavailable }
        }
        let movie = AVURLAsset(url: url)
        let tags = try await movie.load(.metadata)
        guard
            !tags.contains(where: {
                $0.commonKey == .commonKeyLocation || $0.identifier?.rawValue.lowercased().contains("location") == true
            })
        else { throw TransferError.unsupported }
    }
}
