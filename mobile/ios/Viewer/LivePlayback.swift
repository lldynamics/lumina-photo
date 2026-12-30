import SwiftUI
import Photos
import PhotosUI

struct LivePlayback: View {
    let id: String
    var onFinished: () -> Void = {}
    @State private var photo: PHLivePhoto?
    @State private var failed = false
    @State private var allowCloud = false
    @State private var cloudProgress: Double?
    var body: some View {
        Group {
            if let photo { LiveView(photo: photo, onFinished: onFinished) }
            else if failed {
                ContentUnavailableView {
                    Label("实况资源不在本机", systemImage: "livephoto.slash")
                } description: {
                    Text("实况视频可能仅保存在 iCloud。")
                } actions: {
                    if !allowCloud {
                        Button("从 iCloud 下载实况", systemImage: "icloud.and.arrow.down") {
                            failed = false
                            allowCloud = true
                        }.buttonStyle(.borderedProminent)
                    }
                }
            } else if let cloudProgress {
                ProgressView("正在下载实况 · \(Int(cloudProgress * 100))%", value: cloudProgress).frame(maxWidth: 220)
            } else { ProgressView() }
        }
        .task(id: "\(id)-\(allowCloud)") {
            guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [id], options: nil).firstObject else { failed = true; return }
            let options = PHLivePhotoRequestOptions()
            options.deliveryMode = .highQualityFormat
            options.isNetworkAccessAllowed = allowCloud
            if allowCloud {
                options.progressHandler = { value, _, _, _ in
                    Task { @MainActor in cloudProgress = value }
                }
            }
            let stream = AsyncStream<PHLivePhoto> { continuation in
                let request = PhoneMedia.manager.requestLivePhoto(for: asset, targetSize: CGSize(width: 1920, height: 1920),
                                                                  contentMode: .aspectFit, options: options) { value, info in
                    if (info?[PHImageResultIsDegradedKey] as? Bool) == true { return }
                    if let value { continuation.yield(value) }
                    continuation.finish()
                }
                continuation.onTermination = { @Sendable reason in
                    if case .cancelled = reason { Task { @MainActor in PhoneMedia.manager.cancelImageRequest(request) } }
                }
            }
            for await result in stream { cloudProgress = nil; photo = result; return }
            cloudProgress = nil
            failed = true
        }
    }

    private struct LiveView: UIViewRepresentable {
        let photo: PHLivePhoto
        let onFinished: () -> Void
        final class Coordinator: NSObject, PHLivePhotoViewDelegate {
            var onFinished: () -> Void
            init(onFinished: @escaping () -> Void) { self.onFinished = onFinished }
            func livePhotoView(_ livePhotoView: PHLivePhotoView, didEndPlaybackWith playbackStyle: PHLivePhotoViewPlaybackStyle) {
                onFinished()
            }
        }
        func makeCoordinator() -> Coordinator { Coordinator(onFinished: onFinished) }
        func makeUIView(context: Context) -> PHLivePhotoView {
            let view = PHLivePhotoView()
            view.contentMode = .scaleAspectFit
            view.delegate = context.coordinator
            view.livePhoto = photo
            view.startPlayback(with: .full)
            return view
        }
        func updateUIView(_ view: PHLivePhotoView, context: Context) {
            context.coordinator.onFinished = onFinished
        }
        static func dismantleUIView(_ view: PHLivePhotoView, coordinator: Coordinator) {
            view.delegate = nil
            view.stopPlayback()
        }
    }
}
