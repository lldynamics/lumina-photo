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

// Decouples backup eligibility from cleanup eligibility:
// - Exact unedited sets (resourcePlan != nil) return cleanupAllowed = true.
// - Edited photos/videos, ProRAW/RAW+JPG, GIF/TIFF/WebP return cleanupAllowed = false (backup-only, NEVER eligible for deletion).
func backupResourcePlan(media: PHAssetMediaType, live: Bool,
                        resources: [(type: PHAssetResourceType, content: UTType)]) -> BackupPlan? {
    if let exact = resourcePlan(media: media, live: live, resources: resources) {
        return BackupPlan(entries: exact.map { PlannedResource(index: $0.0, role: $0.1) }, cleanupAllowed: true)
    }
    // One primary, an optional Live pair and up to six distinct auxiliaries.
    // Refuse the entire asset if any resource cannot be represented by the receiver.
    guard !resources.isEmpty, resources.count <= 8, !live || media == .image else { return nil }
    var entries: [PlannedResource] = []
    if media == .image {
        guard let still = resources.firstIndex(where: {
            $0.type == .photo && ($0.content.conforms(to: .image) || $0.content.conforms(to: .rawImage))
        }) else { return nil }
        entries.append(PlannedResource(index: still, role: live ? "live-photo" : "photo"))
    }
    if live || media == .video {
        guard let motion = resources.firstIndex(where: {
            $0.type == (live ? .pairedVideo : .video) &&
                ($0.content.conforms(to: .movie) || [.quickTimeMovie, .mpeg4Movie].contains($0.content))
        }) else { return nil }
        entries.append(PlannedResource(index: motion, role: live ? "live-video" : "video"))
    }
    guard !entries.isEmpty else { return nil }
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
        default: return nil
        }
        guard roles.insert(role).inserted else { return nil }
        entries.append(PlannedResource(index: index, role: role))
    }
    return BackupPlan(entries: entries, cleanupAllowed: false)
}

struct PairingPayload: Equatable, Sendable {
    var endpoint: String
    var token: String
    var gallery: String? = nil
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
