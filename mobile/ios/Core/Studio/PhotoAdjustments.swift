import CoreImage
import Foundation

/// Canonical, locale-independent photo filter identifiers with backward-compatible legacy Chinese decoding.
enum AdjustmentFilter: String, CaseIterable, Codable, Sendable {
    case original = "original"
    case mono = "mono"
    case vivid = "vivid"
    case vintage = "vintage"
    case cool = "cool"

    init?(anyValue: String) {
        if let direct = Self(rawValue: anyValue) {
            self = direct
            return
        }
        switch anyValue {
        case "原色": self = .original
        case "黑白": self = .mono
        case "鲜明": self = .vivid
        case "怀旧": self = .vintage
        case "冷调": self = .cool
        default: return nil
        }
    }

    var legacyValue: String {
        switch self {
        case .original: "原色"
        case .mono: "黑白"
        case .vivid: "鲜明"
        case .vintage: "怀旧"
        case .cool: "冷调"
        }
    }

    var displayTitle: String {
        switch self {
        case .original: String(localized: "原色")
        case .mono: String(localized: "黑白")
        case .vivid: String(localized: "鲜明")
        case .vintage: String(localized: "怀旧")
        case .cool: String(localized: "冷调")
        }
    }

    var ciFilterName: String? {
        switch self {
        case .original: nil
        case .mono: "CIPhotoEffectMono"
        case .vivid: "CIPhotoEffectChrome"
        case .vintage: "CIPhotoEffectInstant"
        case .cool: "CIPhotoEffectProcess"
        }
    }
}

/// Canonical, locale-independent crop aspect ratio identifiers with backward-compatible legacy Chinese decoding.
enum AdjustmentCropRatio: String, CaseIterable, Codable, Sendable {
    case original = "original"
    case free = "free"
    case square = "square"
    case landscape = "landscape"
    case portrait = "portrait"

    init?(anyValue: String) {
        if let direct = Self(rawValue: anyValue) {
            self = direct
            return
        }
        switch anyValue {
        case "原比例": self = .original
        case "自由": self = .free
        case "方形": self = .square
        case "横幅": self = .landscape
        case "竖幅": self = .portrait
        default: return nil
        }
    }

    var legacyValue: String {
        switch self {
        case .original: "原比例"
        case .free: "自由"
        case .square: "方形"
        case .landscape: "横幅"
        case .portrait: "竖幅"
        }
    }

    var displayTitle: String {
        switch self {
        case .original: String(localized: "原比例")
        case .free: String(localized: "自由")
        case .square: String(localized: "方形")
        case .landscape: String(localized: "横幅")
        case .portrait: String(localized: "竖幅")
        }
    }

    var aspectRatio: CGFloat? {
        switch self {
        case .original, .free: nil
        case .square: 1
        case .landscape: 16 / 9
        case .portrait: 3 / 4
        }
    }
}

struct Adjustments: Codable, Equatable, Sendable {
    var turn = 0
    var exposure = 0.0
    var crop = 1.0
    var cropHeight: Double?
    var x = 0.5
    var y = 0.5
    var ratio = AdjustmentCropRatio.original.legacyValue
    var filter = AdjustmentFilter.original.legacyValue

    var cropRatio: AdjustmentCropRatio {
        get { AdjustmentCropRatio(anyValue: ratio) ?? .original }
        set { ratio = newValue.legacyValue }
    }

    var filterPreset: AdjustmentFilter {
        get { AdjustmentFilter(anyValue: filter) ?? .original }
        set { filter = newValue.legacyValue }
    }

    var brightness = 0.0
    var contrast = 1.0
    var saturation = 1.0
    var warmth = 0.0
    var vertical = 0.0
    var horizontal = 0.0

    var flipH = false
    var flipV = false
    var angle = 0.0
    var highlights = 0.0
    var shadows = 0.0
    var sharpness = 0.0
    var vignette = 0.0

    init() {}

    // Old presets only contain the crop, filter, rotation and exposure.
    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        turn = try values.decode(Int.self, forKey: .turn)
        exposure = try values.decode(Double.self, forKey: .exposure)
        crop = try values.decode(Double.self, forKey: .crop)
        cropHeight = try values.decodeIfPresent(Double.self, forKey: .cropHeight)
        x = try values.decode(Double.self, forKey: .x)
        y = try values.decode(Double.self, forKey: .y)
        ratio = try values.decode(String.self, forKey: .ratio)
        filter = try values.decode(String.self, forKey: .filter)
        brightness = try values.decodeIfPresent(Double.self, forKey: .brightness) ?? 0
        contrast = try values.decodeIfPresent(Double.self, forKey: .contrast) ?? 1
        saturation = try values.decodeIfPresent(Double.self, forKey: .saturation) ?? 1
        warmth = try values.decodeIfPresent(Double.self, forKey: .warmth) ?? 0
        vertical = try values.decodeIfPresent(Double.self, forKey: .vertical) ?? 0
        horizontal = try values.decodeIfPresent(Double.self, forKey: .horizontal) ?? 0
        flipH = try values.decodeIfPresent(Bool.self, forKey: .flipH) ?? false
        flipV = try values.decodeIfPresent(Bool.self, forKey: .flipV) ?? false
        angle = try values.decodeIfPresent(Double.self, forKey: .angle) ?? 0
        highlights = try values.decodeIfPresent(Double.self, forKey: .highlights) ?? 0
        shadows = try values.decodeIfPresent(Double.self, forKey: .shadows) ?? 0
        sharpness = try values.decodeIfPresent(Double.self, forKey: .sharpness) ?? 0
        vignette = try values.decodeIfPresent(Double.self, forKey: .vignette) ?? 0
        guard let parsedFilter = AdjustmentFilter(anyValue: filter),
              let parsedRatio = AdjustmentCropRatio(anyValue: ratio),
              (0...3).contains(turn), (-2...2).contains(exposure), (0.25...1).contains(crop),
              (0...1).contains(x), (0...1).contains(y), (0...2).contains(contrast), (0...2).contains(saturation),
              (-45...45).contains(angle), (0...1).contains(sharpness), (0...1).contains(vignette),
              [brightness, warmth, horizontal, vertical, highlights, shadows].allSatisfy({ (-1...1).contains($0) }),
              (0.25...1).contains(cropHeight ?? crop) else { throw GalleryError.invalid }
        filter = parsedFilter.legacyValue
        ratio = parsedRatio.legacyValue
    }

    func colors(from source: Self) -> Self {
        var result = self
        result.exposure = source.exposure
        result.filter = source.filter
        result.brightness = source.brightness
        result.contrast = source.contrast
        result.saturation = source.saturation
        result.warmth = source.warmth
        result.highlights = source.highlights
        result.shadows = source.shadows
        result.sharpness = source.sharpness
        result.vignette = source.vignette
        return result
    }

    func normalizedCropBox(imageWidth: CGFloat, imageHeight: CGFloat) -> CGRect {
        guard imageWidth > 0, imageHeight > 0 else { return CGRect(x: 0, y: 0, width: 1, height: 1) }
        var w = imageWidth * crop
        var h = imageHeight * crop
        switch cropRatio {
        case .free:
            h = imageHeight * (cropHeight ?? crop)
        case .original:
            break
        case .square, .landscape, .portrait:
            if let targetRatio = cropRatio.aspectRatio {
                w = min(w, h * targetRatio)
                h = w / targetRatio
            }
        }
        let nw = min(1, max(0.01, w / imageWidth))
        let nh = min(1, max(0.01, h / imageHeight))
        let nx = (1 - nw) * x
        let ny = (1 - nh) * y
        return CGRect(x: nx, y: ny, width: nw, height: nh)
    }

    func resizeCorner(in size: CGSize, translation: CGSize, left: Bool, top: Bool) -> Self {
        guard size.width > 0, size.height > 0 else { return self }
        let rect = normalizedCropBox(imageWidth: size.width, imageHeight: size.height)
        let ax = left ? rect.maxX : rect.minX, ay = top ? rect.maxY : rect.minY
        let maxW = left ? ax : 1 - ax, maxH = top ? ay : 1 - ay
        let dx = (left ? -1 : 1) * translation.width / size.width
        let dy = (top ? -1 : 1) * translation.height / size.height
        var next = self
        if ratio == "自由" {
            next.crop = max(0.25, min(maxW, rect.width + dx))
            next.cropHeight = max(0.25, min(maxH, rect.height + dy))
        } else {
            let limit = min(maxW / rect.width, maxH / rect.height)
            let factor = 1 + (dx / rect.width + dy / rect.height) / 2
            next.crop = min(1, max(0.25, crop * min(limit, factor)))
        }
        let resized = next.normalizedCropBox(imageWidth: size.width, imageHeight: size.height)
        func offset(_ origin: CGFloat, _ length: CGFloat) -> Double {
            length >= 1 ? 0.5 : min(1, max(0, origin / (1 - length)))
        }
        next.x = offset(left ? ax - resized.width : ax, resized.width)
        next.y = offset(top ? ay - resized.height : ay, resized.height)
        return next
    }

    func store(_ key: String, defaults: UserDefaults = .standard, origin: EditVersion.Origin = .manual) throws {
        try EditHistory.commit(self, key: key, origin: origin, defaults: defaults)
    }

    static func keys(_ item: GalleryItem, _ scope: UUID?) -> [String] {
        let origin = item.local != nil ? "local" : scope?.uuidString ?? "offline"
        let revisions = item.local.map { [$0.id] } ?? item.remote?.preferenceRevisions ?? [item.id]
        return revisions.map { "adjust." + ReplicaState.digest(origin + $0) }
    }

    static func key(_ item: GalleryItem, _ scope: UUID?, defaults: UserDefaults = .standard,
                    includeHistory: Bool = false) -> String {
        EditHistory.resolve(keys(item, scope), defaults: defaults, includeHistory: includeHistory,
                            account: item.local == nil ? scope : nil)
    }

    static func lookupKeys(_ item: GalleryItem, _ scope: UUID?) -> [String] {
        let legacy = keys(item, scope)
        guard item.local == nil, let scope else { return legacy }
        return EditHistory.scopedKeys(legacy, account: scope) + legacy
    }

    /// Fast read for scrolling grid tiles: avoids SHA-256 hashing and UserDefaults lookups
    /// whenever no edits exist in UserDefaults.standard or none of the candidate keys are stored.
    static func fastRead(_ item: GalleryItem, _ scope: UUID?, defaults: UserDefaults = .standard) -> Self? {
        if defaults === UserDefaults.standard {
            guard EditHistory.hasAnyStandardEdits() else { return nil }
            let candidates = lookupKeys(item, scope)
            guard EditHistory.standardContainsAny(candidates) else { return nil }
            let resolved = key(item, scope, defaults: defaults)
            guard let edit = stored(resolved, defaults: defaults), edit != Adjustments() else { return nil }
            return edit
        }
        let edit = read(key(item, scope, defaults: defaults), defaults: defaults)
        return edit == Adjustments() ? nil : edit
    }

    static func stored(_ key: String, defaults: UserDefaults = .standard) -> Self? {
        guard let data = defaults.data(forKey: key) else { return nil }
        return try? JSONDecoder().decode(Self.self, from: data)
    }

    static func read(_ key: String, defaults: UserDefaults = .standard) -> Self {
        stored(key, defaults: defaults) ?? Self()
    }
}

extension Adjustments {
    func orientAndStraighten(_ image: CIImage) -> CIImage {
        var frame = image
        for _ in 0..<turn { frame = frame.oriented(.right) }
        if flipH { frame = frame.oriented(.upMirrored) }
        if flipV { frame = frame.oriented(.downMirrored) }
        if abs(angle) > 0.05 {
            let extent = frame.extent
            let rad = -CGFloat(angle) * .pi / 180
            let absCos = abs(cos(rad))
            let absSin = abs(sin(rad))
            // Auto-zoom to largest inscribed rectangle with the same aspect ratio so corners never clip blank.
            let scaleW = (extent.width * absCos + extent.height * absSin) / max(1, extent.width)
            let scaleH = (extent.width * absSin + extent.height * absCos) / max(1, extent.height)
            let zoom = max(scaleW, scaleH)
            let cx = extent.midX, cy = extent.midY
            let transform = CGAffineTransform(translationX: cx, y: cy)
                .scaledBy(x: zoom, y: zoom)
                .rotated(by: rad)
                .translatedBy(x: -cx, y: -cy)
            frame = frame.transformed(by: transform).cropped(to: extent)
        }
        return straighten(frame)
    }

    // Rectify a bounded trapezoid inside the image, then restore the original
    // canvas. The crop is applied afterwards and never includes transparent corners.
    func straighten(_ image: CIImage) -> CIImage {
        guard vertical != 0 || horizontal != 0 else { return image }
        let r = image.extent
        let top = max(0, vertical) * r.width * 0.24, bottom = max(0, -vertical) * r.width * 0.24
        let left = max(0, horizontal) * r.height * 0.24, right = max(0, -horizontal) * r.height * 0.24
        let corrected = image.applyingFilter("CIPerspectiveCorrection", parameters: [
            "inputTopLeft": CIVector(x: r.minX + top, y: r.maxY - left),
            "inputTopRight": CIVector(x: r.maxX - top, y: r.maxY - right),
            "inputBottomLeft": CIVector(x: r.minX + bottom, y: r.minY + left),
            "inputBottomRight": CIVector(x: r.maxX - bottom, y: r.minY + right),
        ])
        let size = corrected.extent
        guard size.width > 0, size.height > 0, size.isFiniteRect else { return image }
        return corrected.transformed(by: CGAffineTransform(translationX: -size.minX, y: -size.minY))
            .clampedToExtent().transformed(by: CGAffineTransform(scaleX: r.width / size.width, y: r.height / size.height))
            .transformed(by: CGAffineTransform(translationX: r.minX, y: r.minY)).cropped(to: r)
    }

    func tone(_ image: CIImage) -> CIImage {
        var frame = image
        if exposure != 0 { frame = frame.applyingFilter("CIExposureAdjust", parameters: ["inputEV": exposure]) }
        if highlights != 0 || shadows != 0 {
            frame = frame.applyingFilter("CIHighlightShadowAdjust", parameters: [
                "inputHighlightAmount": max(0.3, min(1.0, 1.0 - highlights * 0.6)),
                "inputShadowAmount": shadows * 0.75,
            ])
        }
        if warmth != 0 {
            frame = frame.applyingFilter("CITemperatureAndTint", parameters: [
                "inputNeutral": CIVector(x: 6500, y: 0), "inputTargetNeutral": CIVector(x: 6500 - warmth * 3000, y: 0)
            ])
        }
        if brightness != 0 || contrast != 1 || saturation != 1 {
            frame = frame.applyingFilter("CIColorControls", parameters: [
                kCIInputBrightnessKey: brightness * 0.4, kCIInputContrastKey: contrast, kCIInputSaturationKey: saturation,
            ])
        }
        if sharpness > 0 {
            frame = frame.applyingFilter("CISharpenLuminance", parameters: [
                kCIInputSharpnessKey: sharpness * 1.2,
            ])
        }
        if vignette > 0 {
            frame = frame.applyingFilter("CIVignette", parameters: [
                kCIInputIntensityKey: vignette * 1.4,
                kCIInputRadiusKey: 1.8,
            ])
        }
        if let name = filterPreset.ciFilterName { frame = frame.applyingFilter(name) }
        return frame
    }
}

private extension CGRect {
    var isFiniteRect: Bool { !isInfinite && !isNull && width.isFinite && height.isFinite }
}

struct BatchAdjustments: Sendable, Identifiable {
    let id = UUID()
    private var previous = [String: Adjustments]()
    private var applied = [String: Adjustments]()
    var count: Int { applied.count }

    static func apply(_ edit: Adjustments, to items: [GalleryItem], scope: UUID?, framing: Bool,
                      defaults: UserDefaults = .standard) throws -> Self {
        var changes = Self()
        do {
            for item in items where !item.video {
                let key = Adjustments.key(item, scope, defaults: defaults, includeHistory: true)
                let old = Adjustments.read(key, defaults: defaults)
                let value = framing ? edit : old.colors(from: edit)
                guard old != value else { continue }
                changes.previous[key] = old
                try value.store(key, defaults: defaults, origin: .batch)
                changes.applied[key] = value
            }
            return changes
        } catch {
            try changes.undo(defaults: defaults)
            throw error
        }
    }

    // Preserve any newer individual changes made in another iPad window.
    func undo(defaults: UserDefaults = .standard) throws {
        for (key, old) in previous where Adjustments.read(key, defaults: defaults) == applied[key] {
            try old.store(key, defaults: defaults, origin: .undo)
        }
    }
}

// Keep the in-progress edit separate from persistent saved versions.
struct AdjustmentHistory {
    private(set) var past = [Adjustments]()
    private(set) var future = [Adjustments]()
    private var start: Adjustments?

    mutating func gesture(_ active: Bool, current: Adjustments) {
        if active { start = start ?? current }
        else if let initial = start {
            start = nil
            record(initial, current)
        }
    }
    mutating func record(_ old: Adjustments, _ new: Adjustments) {
        guard start == nil, old != new else { return }
        if past.count >= 80 { past.removeFirst() }
        past.append(old)
        future.removeAll()
    }
    mutating func step(_ current: Adjustments, forward: Bool) -> Adjustments {
        gesture(false, current: current)
        if forward {
            guard let next = future.popLast() else { return current }
            past.append(current)
            return next
        }
        guard let previous = past.popLast() else { return current }
        future.append(current)
        return previous
    }
}
