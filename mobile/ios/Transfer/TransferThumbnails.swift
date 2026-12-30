import SwiftUI
import PhotosUI
import Photos
import CryptoKit
import ImageIO
import UniformTypeIdentifiers
import UIKit
import Security
@preconcurrency import AVFoundation

struct ShareCopyThumbnail: View {
    let url: URL
    @State private var image: UIImage?

    private var isVideo: Bool {
        UTType(filenameExtension: url.pathExtension)?.conforms(to: .movie) == true
    }

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            Group {
                if let image {
                    Image(uiImage: image).resizable().scaledToFill()
                } else {
                    Color.secondary.opacity(0.14)
                        .overlay {
                            Image(systemName: isVideo ? "video.fill" : "photo")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                }
            }
            .frame(width: 46, height: 46)
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            if isVideo {
                Image(systemName: "play.circle.fill")
                    .font(.caption2)
                    .foregroundStyle(.white)
                    .shadow(radius: 1.5)
                    .padding(3)
            }
        }
        .task(id: url) {
            let fileURL = url
            let video = isVideo
            let thumb = await Task.detached(priority: .utility) { () -> UIImage? in
                if video {
                    let generator = AVAssetImageGenerator(asset: AVURLAsset(url: fileURL))
                    generator.appliesPreferredTrackTransform = true
                    generator.maximumSize = CGSize(width: 120, height: 120)
                    guard let cg = try? generator.copyCGImage(at: CMTime(seconds: 0.1, preferredTimescale: 600), actualTime: nil) else { return nil }
                    return UIImage(cgImage: cg)
                }
                guard let source = CGImageSourceCreateWithURL(fileURL as CFURL, nil) else { return nil }
                let options: [CFString: Any] = [
                    kCGImageSourceCreateThumbnailFromImageAlways: true,
                    kCGImageSourceCreateThumbnailWithTransform: true,
                    kCGImageSourceThumbnailMaxPixelSize: 120
                ]
                guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
                return UIImage(cgImage: cg)
            }.value
            if !Task.isCancelled { image = thumb }
        }
    }
}

struct AssetThumbnailView: View {
    let assetID: String
    @Environment(\.scenePhase) private var phase
    @State private var image: UIImage?

    private struct Request: Equatable {
        let id: String
        let generation: Int
        let active: Bool
    }

    private var request: Request {
        Request(id: assetID, generation: GalleryStore.shared.localGeneration, active: phase == .active)
    }

    private func canReadLibrary() -> Bool {
        let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        return status == .authorized || status == .limited
    }

    var body: some View {
        Group {
            if let image, phase == .active {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
            } else {
                ZStack {
                    Color.secondary.opacity(0.14)
                    Image(systemName: "photo")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .frame(width: 44, height: 44)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .task(id: request) {
            image = nil
            // A history row is not an authorization request. Do not reuse a receipt
            // thumbnail across changes to the user's permitted selection.
            guard request.active, canReadLibrary(), !Task.isCancelled else { return }
            guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [assetID], options: nil).firstObject,
                  !asset.isHidden else { return }
            guard let value = await PhoneMedia.image(id: assetID, large: false, cover: false, smallSize: 96, asset: asset),
                  !Task.isCancelled, phase == .active, canReadLibrary()
            else { return }
            image = value
        }
    }
}
