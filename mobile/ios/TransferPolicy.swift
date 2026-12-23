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

    static func permissionHint(status: NWPath.Status, reason: NWPath.UnsatisfiedReason) -> String? {
        guard status == .unsatisfied else { return nil }
        switch reason {
        case .wifiDenied: return "系统未允许此 App 使用 Wi-Fi。请在系统设置中允许无线局域网后重试。"
        case .localNetworkDenied: return "请在系统设置的「隐私与安全性 → 本地网络」中允许此 App 访问 NAS。"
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
        case .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateNotYetValid,
             .serverCertificateHasUnknownRoot:
            return "HTTPS 证书验证失败，请检查 NAS 证书、域名和有效期。"
        case .secureConnectionFailed:
            return "无法建立 HTTPS 连接，请检查 NAS 证书和服务配置。"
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
        if suspended == true { return "自动备份已暂停" }
        if !wifi && !(cellular && useMobile == true && ssid.isEmpty) { return "等待 Wi-Fi 连接" }
        if !ssid.isEmpty && ssid != connectedSSID { return "等待指定的 Wi-Fi，无法识别网络时将暂停" }
        if night == true && (7..<22).contains(hour) { return "等待夜间充电时段" }
        if (onlyCharging || night == true) && !charging { return "等待连接电源" }
        if pauseOnLowPower && lowPower { return "低电量，已暂停自动备份" }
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
