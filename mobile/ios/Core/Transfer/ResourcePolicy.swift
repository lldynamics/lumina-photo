import Foundation
import Photos
import UniformTypeIdentifiers

// MARK: - Pure Resource & Pairing Policies (Directly Verified by ios/tests/run-resource-policy.sh)

// Only complete, explicitly supported resource sets may reach the cleanup flow.
func resourcePlan(media:PHAssetMediaType, live:Bool,
                  resources:[(type:PHAssetResourceType, content:UTType)]) -> [(Int,String)]? {
    if live && media != .image {return nil}
    let expected:[(PHAssetResourceType,String)]
    switch (media,live) {
    case (.image,true): expected=[(.photo,"live-photo"),(.pairedVideo,"live-video")]
    case (.image,false): expected=[(.photo,"photo")]
    case (.video,false): expected=[(.video,"video")]
    default: return nil
    }
    guard resources.count==expected.count else {return nil}
    var plan:[(Int,String)]=[]
    for (type,role) in expected {
        guard let index=resources.firstIndex(where:{$0.type==type}) else {return nil}
        let content=resources[index].content
        if type == .photo {
            guard [.heic,.heif,.jpeg,.png].contains(content) else {return nil}
        } else {
            guard [.quickTimeMovie,.mpeg4Movie].contains(content) else {return nil}
        }
        plan.append((index,role))
    }
    return plan
}

struct PlannedResource: Equatable, Sendable {
    var index: Int
    var role: String
}

struct BackupPlan: Equatable, Sendable {
    var entries: [PlannedResource]
    var cleanupAllowed: Bool
}

// PhotoKit exposes the envelope alongside (not in place of) adjustmentData.
// It has no named case in the SDK. Keep the bytes opaque and the wire role
// distinct, and recognize only the complete still-image layout we can archive.
enum AdjustmentEnvelope {
    static let identifier = "com.apple.photos.apple-adjustment-envelope"
    static let role = "sidecar"

    static func archiveFilename(_ original: String) -> String {
        // v1 manifests carry a filename but no UTI. Keep the exported sidecar
        // out of media scanners even if PhotoKit reports the photo's filename.
        let suffix = ".\(identifier).bin"
        return (original.utf16.count + suffix.utf16.count <= 255 ? original : "attachment") + suffix
    }
}

// Only classify the structure reported by PhotoKit. Never retain the asset,
// its identifier, the resource name, or any photo data in a diagnostic.
enum BackupResourceIssue: Error, Equatable, Sendable {
    case empty, tooMany, invalidMedia
    case missing(PHAssetResourceType)
    case incompatible(PHAssetResourceType, String)
    case unexpected(PHAssetResourceType)
    case duplicate(PHAssetResourceType)
    case unrecognized(type: Int, format: String, media: PHAssetMediaType, subtypes: PHAssetMediaSubtype, inventory: [Int])

    var reason: String {
        switch self {
        case .empty: return String(localized: "照片图库没有返回任何资源")
        case .tooMany: return String(localized: "单个项目的资源超过 8 个")
        case .invalidMedia: return String(localized: "媒体类型与实况标记不匹配或暂不支持")
        case .missing(.photo): return String(localized: "缺少照片原件")
        case .missing(.pairedVideo): return String(localized: "实况照片缺少配对视频")
        case .missing: return String(localized: "缺少视频原件")
        case .incompatible(.photo, let format): return String(localized: "照片原件格式不受支持（\(format)）")
        case .incompatible(.pairedVideo, let format): return String(localized: "实况配对视频格式不受支持（\(format)）")
        case .incompatible(_, let format): return String(localized: "视频原件格式不受支持（\(format)）")
        case .unexpected(.pairedVideo): return String(localized: "未标记为实况，但包含配对视频")
        case .unexpected(.fullSizePairedVideo): return String(localized: "未标记为实况，但包含编辑后的配对视频")
        case .unexpected(.adjustmentBasePairedVideo): return String(localized: "未标记为实况，但包含编辑前的配对视频")
        case .unexpected(.photoProxy): return String(localized: "包含延迟处理的照片代理资源")
        case .unexpected(let type): return String(localized: "资源与媒体类型不匹配（PhotoKit 类型 \(type.rawValue)）")
        case .duplicate(let type): return String(localized: "同一资源角色重复（PhotoKit 类型 \(type.rawValue)）")
        case let .unrecognized(type, format, media, subtypes, inventory):
            var kind = media == .video ? String(localized: "视频") : String(localized: "照片")
            if subtypes.contains(.photoLive) { kind = String(localized: "实况照片") }
            if subtypes.contains(.photoDepthEffect) { kind += String(localized: "（景深）") }
            if subtypes.contains(.spatialMedia) { kind += String(localized: "（空间媒体）") }
            let layout = inventory.sorted().map(String.init).joined(separator: " + ")
            return String(localized: "\(kind)含暂不支持的附加资源（PhotoKit 类型 \(type)，\(format)）")
                + "\n" + String(localized: "资源组合 \(layout)")
        }
    }
}

// Decouples backup eligibility from cleanup eligibility:
// - Exact unedited sets (resourcePlan != nil) return cleanupAllowed = true.
// - Edited photos/videos, ProRAW/RAW+JPG, GIF/TIFF/WebP return cleanupAllowed = false (backup-only, NEVER eligible for deletion).
func backupResourcePlan(media: PHAssetMediaType, live: Bool,
                        resources: [(type: PHAssetResourceType, content: UTType)]) -> BackupPlan? {
    try? checkedBackupResourcePlan(media: media, live: live, resources: resources)
}

func checkedBackupResourcePlan(media: PHAssetMediaType, live: Bool,
                               resources: [(type: PHAssetResourceType, content: UTType)],
                               subtypes: PHAssetMediaSubtype = []) throws(BackupResourceIssue) -> BackupPlan {
    if let exact = resourcePlan(media: media, live: live, resources: resources) {
        return BackupPlan(entries: exact.map { PlannedResource(index: $0.0, role: $0.1) }, cleanupAllowed: true)
    }
    // One primary, an optional Live pair and up to six distinct auxiliaries.
    // Refuse the entire asset if any resource cannot be represented by the receiver.
    guard !resources.isEmpty else { throw .empty }
    guard resources.count <= 8 else { throw .tooMany }
    guard media == .image || (media == .video && !live) else { throw .invalidMedia }
    var entries: [PlannedResource] = []
    if media == .image {
        guard let still = resources.firstIndex(where: {
            $0.type == .photo && ($0.content.conforms(to: .image) || $0.content.conforms(to: .rawImage))
        }) else {
            guard let original = resources.first(where: { $0.type == .photo }) else { throw .missing(.photo) }
            throw .incompatible(.photo, original.content.identifier)
        }
        entries.append(PlannedResource(index: still, role: live ? "live-photo" : "photo"))
        if !live, resources.count == 4,
           let edited = resources.firstIndex(where: { $0.type == .fullSizePhoto && $0.content.conforms(to: .image) }),
           let parameters = resources.firstIndex(where: { $0.type == .adjustmentData }),
           let envelope = resources.firstIndex(where: { $0.type.rawValue == 16 && $0.content.identifier == AdjustmentEnvelope.identifier }) {
            entries.append(PlannedResource(index: edited, role: "adjusted-photo"))
            entries.append(PlannedResource(index: parameters, role: "adjustment-data"))
            entries.append(PlannedResource(index: envelope, role: AdjustmentEnvelope.role))
            return BackupPlan(entries: entries, cleanupAllowed: false)
        }
    }
    if live || media == .video {
        let type: PHAssetResourceType = live ? .pairedVideo : .video
        guard let motion = resources.firstIndex(where: {
            $0.type == type &&
                ($0.content.conforms(to: .movie) || [.quickTimeMovie, .mpeg4Movie].contains($0.content))
        }) else {
            guard let original = resources.first(where: { $0.type == type }) else { throw .missing(type) }
            throw .incompatible(type, original.content.identifier)
        }
        entries.append(PlannedResource(index: motion, role: live ? "live-video" : "video"))
    }
    let primary = Set(entries.map(\.index))
    var roles = Set<String>()
    for (index, resource) in resources.enumerated() where !primary.contains(index) {
        let role: String
        switch resource.type {
        case .fullSizePhoto where media == .image: role = "adjusted-photo"
        case .alternatePhoto where media == .image: role = "raw-photo"
        case .fullSizePairedVideo where live, .fullSizeVideo where media == .video: role = "adjusted-video"
        case .adjustmentBasePhoto where media == .image: role = "adjustment-base-photo"
        case .adjustmentBasePairedVideo where live: role = "adjustment-base-paired-video"
        case .adjustmentBaseVideo where media == .video: role = "adjustment-base-video"
        case .adjustmentData: role = "adjustment-data"
        case .photo where media == .image, .pairedVideo where live, .video where media == .video:
            throw .duplicate(resource.type)
        case .photo, .video, .audio, .alternatePhoto, .fullSizePhoto, .fullSizeVideo, .adjustmentBasePhoto,
             .pairedVideo, .fullSizePairedVideo, .adjustmentBasePairedVideo, .adjustmentBaseVideo, .photoProxy:
            throw .unexpected(resource.type)
        @unknown default:
            // Some OS versions also return resources outside the public enum.
            // A known main image does not make it safe to silently drop those parts.
            throw .unrecognized(type: resource.type.rawValue, format: resource.content.identifier, media: media,
                                subtypes: live ? subtypes.union(.photoLive) : subtypes, inventory: resources.map { $0.type.rawValue })
        }
        guard roles.insert(role).inserted else { throw .duplicate(resource.type) }
        entries.append(PlannedResource(index: index, role: role))
    }
    return BackupPlan(entries: entries, cleanupAllowed: false)
}

struct PairingPayload: Equatable, Sendable {
    var endpoint: String
    var token: String
    var gallery: String? = nil

    // A QR code authorizes only the address it contains.
    var receiverDraft: ReceiverDraft {
        ReceiverDraft(primary: endpoint, token: token, web: gallery ?? "")
    }
}

func parsePairingString(_ raw: String) -> PairingPayload? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    func validated(_ endpoint: String?, _ token: String?, _ gallery: String?) -> PairingPayload? {
        guard let e = endpoint?.trimmingCharacters(in: .whitespacesAndNewlines),
              let t = token?.trimmingCharacters(in: .whitespacesAndNewlines),
              let url = URL(string: e), url.scheme == "https", url.host != nil,
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
              t.count >= 32 else { return nil }
        return PairingPayload(endpoint: e, token: t, gallery: gallery)
    }
    if trimmed.hasPrefix("{") {
        if let data = trimmed.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let endpoint = (obj["endpoint"] as? String) ?? (obj["url"] as? String)
            let token = obj["token"] as? String
            return validated(endpoint, token, obj["gallery"] as? String)
        }
        return nil
    }
    if let comps = URLComponents(string: trimmed), let items = comps.queryItems {
        let endpoint = items.first(where: { $0.name == "endpoint" || $0.name == "url" })?.value
        let token = items.first(where: { $0.name == "token" })?.value
        return validated(endpoint, token, items.first(where: { $0.name == "gallery" })?.value)
    }
    return nil
}
