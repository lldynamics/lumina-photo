import Foundation
import Network

struct BackupPlanSettings: Codable, Equatable, Sendable {
    var identity: String?
    var omitLive: Bool?
    var endpoint = ""
    var scope = ""
    var albumIDs: [String] = []
    var allLibrary = false
    var kind = ""
    var range = ""
    var iCloud = false
    var omitScreenshots = false
    var omitRecordings = false
    var omitHidden = true
    var enabled: Bool { !endpoint.isEmpty && !scope.isEmpty && (allLibrary || !albumIDs.isEmpty) }
}

struct ReceiverDraft: Equatable, Sendable {
    var primary = "" { didSet { if primary != oldValue { alternate = "" } } }
    var token = "" { didSet { if token != oldValue { alternate = "" } } }
    var web = ""
    var alternate = ""
}

struct VerifiedAlternate: Codable, Equatable, Sendable {
    let endpoint: String
    let scope: String
}

struct TransferRules: Codable, Equatable, Sendable {
    static let settingsKey = "lumina.backup.rules.v1"
    var suspended: Bool?
    var useMobile: Bool?
    var night: Bool?
    var automatic = BackupPlanSettings()
    var onlyCharging = true
    var pauseOnLowPower = true
    var ssid = ""
    var notifications = false
    var live = true
    var maxParallel = 2
    var webLinks: [String: String] = [:]
    var endpoints: [String] = []
    // Older builds could carry a previous receiver's address across pairing.
    // Never probe these unverified entries with a saved token.
    var alternateEndpoints: [String: String] = [:]
    var verifiedAlternates: [String: VerifiedAlternate] = [:]

    func receiverDraft(primary: String, token: String) -> ReceiverDraft {
        ReceiverDraft(primary: primary, token: token, web: webLinks[primary] ?? "",
                      alternate: verifiedAlternates[primary]?.endpoint ?? "")
    }

    init() {}

    private enum CodingKeys: String, CodingKey {
        case suspended, useMobile, night, automatic, onlyCharging, pauseOnLowPower, ssid,
             notifications, live, maxParallel, webLinks, endpoints, alternateEndpoints, verifiedAlternates
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        suspended = try c.decodeIfPresent(Bool.self, forKey: .suspended)
        useMobile = try c.decodeIfPresent(Bool.self, forKey: .useMobile)
        night = try c.decodeIfPresent(Bool.self, forKey: .night)
        automatic = try c.decodeIfPresent(BackupPlanSettings.self, forKey: .automatic) ?? BackupPlanSettings()
        onlyCharging = try c.decodeIfPresent(Bool.self, forKey: .onlyCharging) ?? true
        pauseOnLowPower = try c.decodeIfPresent(Bool.self, forKey: .pauseOnLowPower) ?? true
        ssid = try c.decodeIfPresent(String.self, forKey: .ssid) ?? ""
        notifications = try c.decodeIfPresent(Bool.self, forKey: .notifications) ?? false
        live = try c.decodeIfPresent(Bool.self, forKey: .live) ?? true
        maxParallel = try c.decodeIfPresent(Int.self, forKey: .maxParallel) ?? 2
        webLinks = try c.decodeIfPresent([String: String].self, forKey: .webLinks) ?? [:]
        endpoints = try c.decodeIfPresent([String].self, forKey: .endpoints) ?? []
        alternateEndpoints = try c.decodeIfPresent([String: String].self, forKey: .alternateEndpoints) ?? [:]
        verifiedAlternates = try c.decodeIfPresent([String: VerifiedAlternate].self, forKey: .verifiedAlternates) ?? [:]
    }

    /// Returns candidate receiver endpoints ordered to prefer local LAN HTTPS when available, falling back to WAN.
    static func preferredEndpoints(primary: String, alternate: String?) -> [String] {
        let cleanPrimary = primary.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanPrimary.isEmpty else { return [] }
        guard let rawAlt = alternate?.trimmingCharacters(in: .whitespacesAndNewlines),
              !rawAlt.isEmpty, rawAlt != cleanPrimary,
              let primaryURL = URL(string: cleanPrimary),
              let altURL = URL(string: rawAlt),
              altURL.scheme == "https", altURL.host != nil, altURL.user == nil, altURL.password == nil,
              altURL.query == nil, altURL.fragment == nil else {
            return [cleanPrimary]
        }
        let primaryLocal = isLocalDestination(primaryURL)
        let altLocal = isLocalDestination(altURL)
        if altLocal && !primaryLocal { return [rawAlt, cleanPrimary] }
        return [cleanPrimary, rawAlt]
    }

    static func permissionHint(status: NWPath.Status, reason: NWPath.UnsatisfiedReason) -> String? {
        guard status == .unsatisfied else { return nil }
        switch reason {
        case .wifiDenied: return String(localized: "系统未允许此 App 使用 Wi-Fi。请在系统设置中允许无线局域网后重试。")
        case .localNetworkDenied: return String(localized: "请在系统设置的「隐私与安全性 → 本地网络」中允许此 App 访问 NAS。")
        default: return nil
        }
    }

    static func isPermissionHint(_ text: String) -> Bool {
        [NWPath.UnsatisfiedReason.wifiDenied, .localNetworkDenied].contains {
            permissionHint(status: .unsatisfied, reason: $0) == text
        }
    }

    static func connectionError(_ error: Error) -> String {
        guard let urlError = error as? URLError else { return error.localizedDescription }
        switch urlError.code {
        case .cannotFindHost, .dnsLookupFailed:
            return String(localized: "无法解析 NAS 域名，请检查当前网络或 DNS 设置。")
        case .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateNotYetValid,
             .serverCertificateHasUnknownRoot:
            return String(localized: "HTTPS 证书验证失败，请检查 NAS 证书、域名和有效期。")
        case .secureConnectionFailed:
            return String(localized: "无法建立 HTTPS 连接，请检查 NAS 证书和服务配置。")
        default: return error.localizedDescription
        }
    }

    static func isLocalDestination(_ url: URL) -> Bool {
        guard url.scheme == "https", url.user == nil, url.password == nil,
              let host = url.host(percentEncoded: false)?.lowercased() else { return false }
        if host.hasSuffix(".local") || host.hasSuffix(".local.") { return true }
        if let address = IPv4Address(host) {
            let bytes = Array(address.rawValue)
            return bytes[0] == 10 || (bytes[0] == 172 && (16...31).contains(bytes[1])) ||
                (bytes[0] == 192 && bytes[1] == 168) || address.isLinkLocal
        }
        if let address = IPv6Address(host) {
            return address.isLinkLocal || (address.rawValue.first.map { ($0 & 0xfe) == 0xfc } == true)
        }
        return false
    }

    // A satisfied default path can coexist with a denied path to a specific NAS.
    // Only diagnose a failed local request. Never replay login or enrollment.
    static func connectionHint(for error: Error, url: URL, general: String?) async -> String? {
        guard let failure = error as? URLError,
              [.notConnectedToInternet, .timedOut, .cannotConnectToHost, .cannotFindHost].contains(failure.code),
              !Task.isCancelled else { return nil }
        if let general { return general }
        guard isLocalDestination(url), let host = url.host(percentEncoded: false),
              let rawPort = UInt16(exactly: url.port ?? 443), rawPort > 0,
              let port = NWEndpoint.Port(rawValue: rawPort) else { return nil }
        let connection = NWConnection(host: NWEndpoint.Host(host), port: port, using: .tcp)
        let (events, result) = AsyncStream<String>.makeStream()
        connection.stateUpdateHandler = { [weak connection] state in
            switch state {
            case .waiting, .failed, .ready:
                if let path = connection?.currentPath,
                   let hint = permissionHint(status: path.status, reason: path.unsatisfiedReason) {
                    result.yield(hint)
                }
                result.finish()
            case .cancelled: result.finish()
            default: break
            }
        }
        let timeout = Task {
            try? await Task.sleep(for: .seconds(1))
            result.finish()
        }
        defer {
            timeout.cancel()
            connection.cancel()
        }
        connection.start(queue: .global(qos: .utility))
        for await hint in events { return hint }
        return nil
    }

    func blocked(wifi: Bool, connectedSSID: String?, charging: Bool, lowPower: Bool,
                 cellular: Bool = false, hour: Int = Calendar.current.component(.hour, from: Date())) -> String? {
        let wantedSSID = ssid.trimmingCharacters(in: .whitespacesAndNewlines)
        if suspended == true { return String(localized: "自动备份已暂停") }
        if !wifi && !(cellular && useMobile == true && wantedSSID.isEmpty) { return String(localized: "等待 Wi-Fi 连接") }
        if !wantedSSID.isEmpty && wantedSSID != connectedSSID { return String(localized: "等待指定的 Wi-Fi，无法识别网络时将暂停") }
        if night == true && (7..<22).contains(hour) { return String(localized: "等待夜间充电时段") }
        if (onlyCharging || night == true) && !charging { return String(localized: "等待连接电源") }
        if pauseOnLowPower && lowPower { return String(localized: "低电量，已暂停自动备份") }
        return nil
    }

    static func webURL(_ raw: String) -> URL? {
        guard let url = URL(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              url.scheme == "https", url.host != nil, url.user == nil, url.password == nil else { return nil }
        return url
    }
}

enum BackupPhase: String {
    case unpaired = "连接备份设备", off = "自动备份未开启", ready = "等待新增照片"
    case checking = "正在检查备份", sending = "正在备份", waiting = "等待备份条件"
    case paused = "备份已暂停", attention = "备份需要处理", verifying = "等待独立备份核验"
    case verified = "本批独立备份已核验"

    var displayTitle: String { String(localized: String.LocalizationValue(rawValue)) }

    static func resolve(paired: Bool, enabled: Bool, uploading: Bool, checking: Bool,
                        failed: Bool, paused: Bool, waiting: Bool, pending: Bool,
                        total: Int, verified: Int) -> Self {
        if !paired { return .unpaired }
        if uploading { return .sending }
        if checking { return .checking }
        if failed { return .attention }
        if paused { return .paused }
        if enabled && waiting { return .waiting }
        if pending { return .paused }
        if total > 0 { return verified == total ? .verified : .verifying }
        return enabled ? .ready : .off
    }
}
