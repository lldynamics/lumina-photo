import AVKit
import ImageIO
import SwiftUI
import VisionKit

struct CaptureInfo: Sendable {
    var camera: String?
    var lens: String?
    var aperture: String?
    var shutter: String?
    var focalLength: String?
    var iso: Int?
    var colorSpace: String?
    var bitDepth: Int?
    var hasGainMap = false
    var formatLabel: String?

    init(_ source: CGImageSource?) {
        guard let source else { return }
        if let uti = CGImageSourceGetType(source) as String? {
            let lower = uti.lowercased()
            if lower.contains("dng") || lower.contains("raw") { formatLabel = "RAW" }
            else if lower.contains("heic") || lower.contains("heif") { formatLabel = "HEIF" }
            else if lower.contains("jpeg") || lower.contains("jpg") { formatLabel = "JPEG" }
            else if lower.contains("png") { formatLabel = "PNG" }
            else if lower.contains("webp") { formatLabel = "WebP" }
            else if lower.contains("tiff") { formatLabel = "TIFF" }
        }
        if CGImageSourceCopyAuxiliaryDataInfoAtIndex(source, 0, kCGImageAuxiliaryDataTypeHDRGainMap) != nil {
            hasGainMap = true
        } else if #available(iOS 18, macOS 15, *),
                  CGImageSourceCopyAuxiliaryDataInfoAtIndex(source, 0, kCGImageAuxiliaryDataTypeISOGainMap) != nil {
            hasGainMap = true
        }
        guard let info = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [String: Any] else { return }
        if let depth = info[kCGImagePropertyDepth as String] as? Int, depth > 0 {
            bitDepth = depth
        }
        if let profile = info[kCGImagePropertyProfileName as String] as? String, !profile.isEmpty {
            colorSpace = profile
        } else if let model = info[kCGImagePropertyColorModel as String] as? String, !model.isEmpty {
            colorSpace = model
        }
        let tiff = info[kCGImagePropertyTIFFDictionary as String] as? [String: Any]
        camera = tiff?[kCGImagePropertyTIFFModel as String] as? String
        guard let exif = info[kCGImagePropertyExifDictionary as String] as? [String: Any] else { return }
        lens = exif[kCGImagePropertyExifLensModel as String] as? String
        iso = (exif[kCGImagePropertyExifISOSpeedRatings as String] as? [NSNumber])?.first?.intValue
        if let value = exif[kCGImagePropertyExifFNumber as String] as? Double, value > 0 {
            aperture = String(format: "ƒ/%.2g", value)
        }
        if let seconds = exif[kCGImagePropertyExifExposureTime as String] as? Double, seconds > 0 {
            shutter = seconds >= 1 ? String(format: "%.3g s", seconds) : String(format: "1/%.0f s", 1 / seconds)
        }
        if let mm = exif[kCGImagePropertyExifFocalLength as String] as? Double, mm > 0 {
            focalLength = String(format: "%.4g mm", mm)
        }
    }
}

struct EditWipe: View {
    let before: UIImage
    let after: UIImage
    var matchingCrop = false
    var leftTitle: String?
    var rightTitle: String?
    private var leadingTitle: String { leftTitle ?? (matchingCrop ? "调色前" : "调整前") }
    private var trailingTitle: String { rightTitle ?? "调整后" }
    @AppStorage("gallery.hdrDisplay") private var hdrDisplay = true
    @State private var split: CGFloat = 0.5
    var body: some View {
        GeometryReader { geo in
            let size = geo.size
            ZStack {
                image(after, size)
                image(before, size).mask(alignment: .leading) { Rectangle().frame(width: size.width * split) }
                VStack {
                    HStack {
                        Text(leadingTitle)
                        Spacer()
                        Text(trailingTitle)
                    }.font(.caption.bold()).padding(8).background(.black.opacity(0.5))
                    Spacer()
                }
                Rectangle().fill(.white).frame(width: 2)
                    .overlay { Image(systemName: "arrow.left.and.right").padding(9).background(.regularMaterial, in: Circle()) }
                    .position(x: size.width * split, y: size.height * 0.5)
            }.clipped().contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 0).onChanged { value in
                    split = min(1, max(0, value.location.x / max(1, size.width)))
                })
                .accessibilityElement(children: .ignore).accessibilityLabel(leadingTitle + "与" + trailingTitle + "对比")
                .accessibilityValue(leadingTitle + "占 \(Int(split * 100))%")
                .accessibilityAdjustableAction { direction in
                    split = min(1, max(0, split + (direction == .increment ? 0.1 : -0.1)))
                }
        }
    }
    private func image(_ image: UIImage, _ size: CGSize) -> some View {
        Image(uiImage: image).resizable().allowedDynamicRange(hdrDisplay ? .high : .standard)
            .scaledToFit().frame(width: size.width, height: size.height).background(.black)
    }
}

// A normalized focal point keeps unequal crops in sync without coupling their absolute scroll offsets.
@MainActor final class ZoomGroup {
    private let views = NSHashTable<ZoomImage.Canvas>.weakObjects()
    private var updating = false
    private var last: (CGFloat, CGPoint)?
    func connect(_ view: ZoomImage.Canvas) {
        guard !views.contains(view) else { return }
        views.add(view)
        if let last { view.align(scale: last.0, center: last.1) }
    }
    func disconnect(_ view: ZoomImage.Canvas) { views.remove(view) }
    func changed(_ view: ZoomImage.Canvas) {
        guard !updating, view.bounds.width > 0, view.bounds.height > 0 else { return }
        updating = true
        defer { updating = false }
        let center = view.focusPoint
        last = (view.zoomScale, center)
        for other in views.allObjects where other !== view {
            other.align(scale: view.zoomScale, center: center)
        }
    }
    func reset() {
        last = nil
        for view in views.allObjects { view.align(scale: 1, center: CGPoint(x: 0.5, y: 0.5)) }
    }
}

struct ZoomImage: UIViewRepresentable {
    let image: UIImage
    let tapped: () -> Void
    let zoomChanged: (Bool) -> Void
    var group: ZoomGroup?
    var requestPixels: (() -> Void)?
    var fullResolution = true
    var enableLiveText = false
    var isActive = true
    var hdrDisplay = true

    // Measure the touch itself, excluding the wait for a possible double tap.
    // A press on the picture belongs to Live Text or subject selection.
    private final class ImageTap: UITapGestureRecognizer {
        private var beganAt: TimeInterval?

        override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
            beganAt = touches.first?.timestamp
            super.touchesBegan(touches, with: event)
        }

        override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
            if let beganAt, let end = touches.first?.timestamp, end - beganAt >= 0.32 {
                state = .failed
                return
            }
            super.touchesEnded(touches, with: event)
        }
    }

    final class Canvas: UIScrollView, UIScrollViewDelegate, UIGestureRecognizerDelegate {
        let picture = UIImageView()
        var tapped: () -> Void = {}
        var zoomChanged: (Bool) -> Void = { _ in }
        var requestPixels: (() -> Void)?
        var fullResolution = true
        var enableLiveText = false {
            didSet {
                if oldValue != enableLiveText { updateLiveText() }
            }
        }
        var hdrDisplay = true {
            didSet {
                picture.preferredImageDynamicRange = hdrDisplay ? .high : .standard
            }
        }
        weak var group: ZoomGroup?
        private var previous = CGSize.zero
        private var adjusting = false
        private var pending: CGPoint?
        private var fitted = CGSize.zero
        private var singleTapRecognizer: UITapGestureRecognizer?
        private var liveTextInteraction: ImageAnalysisInteraction?
        private var liveTextTask: Task<Void, Never>?
        private var analyzedImageID: ObjectIdentifier?

        init() {
            super.init(frame: .zero)
            delegate = self
            minimumZoomScale = 1
            maximumZoomScale = 8
            showsHorizontalScrollIndicator = false
            showsVerticalScrollIndicator = false
            contentInsetAdjustmentBehavior = .never
            picture.contentMode = .scaleAspectFit
            picture.preferredImageDynamicRange = .high
            picture.isUserInteractionEnabled = true
            addSubview(picture)
            let tap = UITapGestureRecognizer(target: self, action: #selector(toggleZoom))
            tap.numberOfTapsRequired = 2
            addGestureRecognizer(tap)
            let single = ImageTap(target: self, action: #selector(singleTap))
            single.require(toFail: tap)
            single.delegate = self
            singleTapRecognizer = single
            addGestureRecognizer(single)
        }
        required init?(coder: NSCoder) { nil }
        @objc private func singleTap() { tapped() }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard gestureRecognizer === singleTapRecognizer else { return true }
            if let interaction = liveTextInteraction {
                if interaction.hasActiveTextSelection { return false }
                let pt = touch.location(in: picture)
                if interaction.isSupplementaryInterfaceHidden == false,
                   interaction.hasInteractiveItem(at: pt) { return false }
            }
            if let view = touch.view, view !== self, view !== picture {
                // VisionKit also covers blank image pixels with a transparent view.
                // Leave its buttons alone, but let an ordinary tap toggle the tools.
                guard view.isDescendant(of: picture) else { return false }
                var hit: UIView? = view
                while let node = hit, node !== picture {
                    if node is UIControl || node.accessibilityTraits.contains(.button) { return false }
                    hit = node.superview
                }
            }
            return true
        }

        private static let sharedAnalyzer = ImageAnalyzer()

        private func updateLiveText() {
            liveTextTask?.cancel()
            liveTextTask = nil
            guard enableLiveText, ImageAnalyzer.isSupported, let image = picture.image else {
                liveTextInteraction?.analysis = nil
                analyzedImageID = nil
                return
            }
            let imageID = ObjectIdentifier(image)
            guard analyzedImageID != imageID else { return }
            let interaction: ImageAnalysisInteraction
            if let existing = liveTextInteraction {
                interaction = existing
            } else {
                let created = ImageAnalysisInteraction()
                created.preferredInteractionTypes = .automatic
                created.allowLongPressForDataDetectorsInTextMode = true
                picture.addInteraction(created)
                liveTextInteraction = created
                interaction = created
            }
            interaction.analysis = nil
            liveTextTask = Task { @MainActor [weak self] in
                do {
                    try await Task.sleep(for: .milliseconds(220))
                    let config = ImageAnalyzer.Configuration([.text, .machineReadableCode, .visualLookUp])
                    let analysis = try await Self.sharedAnalyzer.analyze(image, configuration: config)
                    guard !Task.isCancelled, let self, self.enableLiveText, self.picture.image === image else { return }
                    self.liveTextInteraction?.analysis = analysis
                    self.analyzedImageID = imageID
                } catch {
                    return
                }
            }
        }

        func teardownLiveText() {
            liveTextTask?.cancel()
            liveTextTask = nil
            liveTextInteraction?.analysis = nil
            analyzedImageID = nil
        }

        var focusPoint: CGPoint {
            let location = convert(CGPoint(x: bounds.midX, y: bounds.midY), to: picture)
            return CGPoint(x: location.x / max(1, fitted.width), y: location.y / max(1, fitted.height))
        }

        private var actualScale: CGFloat {
            guard let image = picture.image else { return 1 }
            let ratio = image.size.width * image.scale / max(1, fitted.width * traitCollection.displayScale)
            return min(64, max(0.04, ratio))
        }

        func show(_ image: UIImage) {
            guard image !== picture.image else { return }
            picture.image = image
            previous = .zero
            setNeedsLayout()
            updateLiveText()
        }

        override func layoutSubviews() {
            super.layoutSubviews()
            guard !adjusting, bounds.size != previous, let image = picture.image,
                  bounds.width > 0 && bounds.height > 0 else { return }
            adjusting = true
            let center = fitted == .zero ? CGPoint(x: 0.5, y: 0.5) : focusPoint
            let previousScale = zoomScale
            previous = bounds.size
            setZoomScale(1, animated: false)
            fitted = AVMakeRect(aspectRatio: image.size, insideRect: CGRect(origin: .zero, size: bounds.size)).size
            picture.frame = CGRect(origin: .zero, size: fitted)
            contentSize = fitted
            minimumZoomScale = 1
            maximumZoomScale = max(8, actualScale)
            adjusting = false
            if let pending, fullResolution {
                self.pending = nil
                align(scale: actualScale, center: pending)
                group?.changed(self)
                zoomChanged(abs(zoomScale - 1) > 0.01)
            } else {
                align(scale: previousScale, center: center)
            }
            group?.connect(self)
        }

        private func centerImage() {
            let insetX = max(0, (bounds.width - contentSize.width) / 2)
            let insetY = max(0, (bounds.height - contentSize.height) / 2)
            let inset = UIEdgeInsets(top: insetY, left: insetX, bottom: insetY, right: insetX)
            if contentInset != inset { contentInset = inset }
        }
        func align(scale: CGFloat, center: CGPoint) {
            guard !adjusting, fitted != .zero else { return }
            adjusting = true
            defer { adjusting = false }
            setZoomScale(min(maximumZoomScale, max(minimumZoomScale, scale)), animated: false)
            centerImage()
            let x = min(contentSize.width - bounds.width + contentInset.right, center.x * contentSize.width - bounds.width / 2)
            let y = min(contentSize.height - bounds.height + contentInset.bottom, center.y * contentSize.height - bounds.height / 2)
            contentOffset = CGPoint(x: max(-contentInset.left, x), y: max(-contentInset.top, y))
        }
        func viewForZooming(in scrollView: UIScrollView) -> UIView? { picture }
        func scrollViewWillBeginZooming(_ scrollView: UIScrollView, with view: UIView?) {
            if !adjusting { zoomChanged(true) }
        }
        func scrollViewDidZoom(_ scrollView: UIScrollView) {
            guard !adjusting else { return }
            centerImage()
            zoomChanged(isZooming || abs(zoomScale - 1) > 0.01)
            group?.changed(self)
        }
        func scrollViewDidEndZooming(_ scrollView: UIScrollView, with view: UIView?, atScale scale: CGFloat) {
            guard !adjusting else { return }
            zoomChanged(abs(scale - 1) > 0.01)
            if scale > 1.35 && !fullResolution, let requestPixels {
                requestPixels()
            }
        }
        func scrollViewDidScroll(_ scrollView: UIScrollView) {
            if !adjusting && (isDragging || isDecelerating || isZooming) { group?.changed(self) }
        }
        func updateActive(_ active: Bool) {
            guard !active else { return }
            pending = nil
            if abs(zoomScale - 1) > 0.01 {
                setZoomScale(1, animated: false)
                centerImage()
            }
        }

        @objc private func toggleZoom(_ tap: UITapGestureRecognizer) {
            let animated = !UIAccessibility.isReduceMotionEnabled
            if abs(zoomScale - 1) > 0.01 || pending != nil {
                pending = nil
                setZoomScale(1, animated: animated)
                return
            }
            let point = tap.location(in: picture)
            if !fullResolution, let requestPixels {
                pending = CGPoint(x: point.x / max(1, fitted.width), y: point.y / max(1, fitted.height))
                requestPixels()
            }
            let scale = fullResolution ? actualScale : max(2, actualScale)
            let w = bounds.width / scale, h = bounds.height / scale
            zoom(to: CGRect(x: point.x - w / 2, y: point.y - h / 2, width: w, height: h), animated: animated)
        }
    }

    func makeUIView(context: Context) -> Canvas { Canvas() }
    func updateUIView(_ view: Canvas, context: Context) {
        if view.group !== group {
            view.group?.disconnect(view)
            view.group = group
            if view.bounds.width > 0 { group?.connect(view) }
        }
        view.fullResolution = fullResolution
        view.requestPixels = requestPixels
        view.enableLiveText = enableLiveText
        view.updateActive(isActive)
        view.hdrDisplay = hdrDisplay
        view.show(image)
        view.tapped = tapped
        view.zoomChanged = zoomChanged
    }
    static func dismantleUIView(_ view: Canvas, coordinator: ()) {
        view.teardownLiveText()
    }
}

struct AirPlayButton: UIViewRepresentable {
    var tint: UIColor = .white
    func makeUIView(context: Context) -> AVRoutePickerView {
        let picker = AVRoutePickerView()
        picker.tintColor = tint
        picker.activeTintColor = UIColor(red: 0.29, green: 0.85, blue: 0.8, alpha: 1)
        picker.prioritizesVideoDevices = true
        return picker
    }
    func updateUIView(_ uiView: AVRoutePickerView, context: Context) {
        uiView.tintColor = tint
    }
}

@MainActor
final class PiPRegistry: NSObject, @preconcurrency AVPlayerViewControllerDelegate {
    static let shared = PiPRegistry()
    private var activeController: AVPlayerViewController?
    private var activePlayer: AVPlayer?
    private var cleanupHandler: (@MainActor () -> Void)?
    private var expiryTask: Task<Void, Never>?
    private let expirations = NSMapTable<AVPlayer, NSDate>.weakToStrongObjects()

    func bind(_ player: AVPlayer, expires: Date?) {
        expirations.setObject(expires as NSDate?, forKey: player)
    }

    func stopAll() {
        let controller = activeController
        let player = activePlayer
        finishPlayback()
        player?.pause()
        if let queue = player as? AVQueuePlayer { queue.removeAllItems() }
        else { player?.replaceCurrentItem(with: nil) }
        controller?.player = nil
    }

    func isActive(for player: AVPlayer?) -> Bool {
        guard let player, let activePlayer else { return false }
        return player === activePlayer
    }

    func registerCleanup(for player: AVPlayer, cleanup: @escaping @MainActor () -> Void) {
        if activePlayer === player { cleanupHandler = cleanup }
    }

    func playerViewControllerWillStartPictureInPicture(_ playerViewController: AVPlayerViewController) {
        guard playerViewController.allowsPictureInPicturePlayback, let player = playerViewController.player else { return }
        if activeController !== playerViewController || activePlayer !== playerViewController.player {
            finishPlayback()
        }
        activeController = playerViewController
        activePlayer = player
        expiryTask?.cancel()
        if let expires = expirations.object(forKey: player) as Date? {
            guard expires > Date() else { stopAll(); return }
            expiryTask = Task { [weak self, weak player] in
                do { try await Task.sleep(for: .seconds(max(0, expires.timeIntervalSinceNow))) }
                catch { return }
                if let self, self.isActive(for: player) { self.stopAll() }
            }
        }
    }

    func playerViewControllerDidStopPictureInPicture(_ playerViewController: AVPlayerViewController) {
        if activeController === playerViewController { finishPlayback() }
    }

    // A dismissed page can hand its player to PiP before startup finishes.
    // Run its cleanup exactly once even if activation fails or is superseded.
    private func finishPlayback() {
        expiryTask?.cancel()
        expiryTask = nil
        let cleanup = cleanupHandler
        activeController = nil
        activePlayer = nil
        cleanupHandler = nil
        cleanup?()
    }

    func playerViewController(_ playerViewController: AVPlayerViewController, failedToStartPictureInPictureWithError error: Error) {
        if activeController === playerViewController { finishPlayback() }
    }

    func playerViewController(
        _ playerViewController: AVPlayerViewController,
        restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void
    ) {
        completionHandler(true)
    }
}

struct SystemMovie: UIViewControllerRepresentable {
    let player: AVPlayer
    var allowPiP = true
    var expires: Date?
    func makeUIViewController(context: Context) -> AVPlayerViewController {
        let controller = AVPlayerViewController()
        PiPRegistry.shared.bind(player, expires: expires)
        controller.player = player
        controller.showsPlaybackControls = true
        controller.allowsPictureInPicturePlayback = allowPiP
        controller.canStartPictureInPictureAutomaticallyFromInline = false
        controller.videoGravity = .resizeAspect
        controller.delegate = PiPRegistry.shared
        return controller
    }
    func updateUIViewController(_ view: AVPlayerViewController, context: Context) {
        PiPRegistry.shared.bind(player, expires: expires)
        view.allowsPictureInPicturePlayback = allowPiP
        if view.player !== player { view.player = player }
    }
}

@Observable @MainActor final class ImageProgress {
    var fraction: Double?
    private(set) var bytes: Int64 = 0
    private var last = Date.distantPast
    func update(_ bytes: Int64, total: Int64) {
        self.bytes = bytes
        fraction = total > 0 ? min(1, max(0, Double(bytes) / Double(total))) : nil
    }
    var report: ResourceProgress.Handler {
        { [weak self] bytes, total in
            Task { @MainActor in
                guard let self, Date().timeIntervalSince(self.last) > 0.12 || bytes == total else { return }
                self.last = Date()
                self.update(bytes, total: total)
            }
        }
    }
    var label: String {
        fraction.map { "读取原图 · \(Int($0 * 100))%" } ?? "正在读取原图…"
    }
}
