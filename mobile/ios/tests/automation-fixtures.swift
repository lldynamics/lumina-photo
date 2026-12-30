import Foundation
import Network

@main
struct AutomationFixtures {
    static func main() async throws {
        let local = URL(string: "https://192.168.5.10:443")!
        precondition(TransferRules.connectionError(URLError(.serverCertificateUntrusted)).contains("证书验证失败"))
        precondition(TransferRules.connectionError(URLError(.timedOut)) == URLError(.timedOut).localizedDescription)
        let denied = TransferRules.permissionHint(status: .unsatisfied, reason: .localNetworkDenied)!
        precondition(TransferRules.isPermissionHint(denied))
        precondition(!TransferRules.isPermissionHint("等待 Wi-Fi 连接"))
        for address in ["https://album.local", "https://10.0.0.1", "https://172.31.0.1", "https://192.168.5.10"] {
            precondition(TransferRules.isLocalDestination(URL(string: address)!))
        }
        for address in ["https://example.org", "https://172.32.0.1", "http://10.0.0.1", "https://127.0.0.1"] {
            precondition(!TransferRules.isLocalDestination(URL(string: address)!))
        }
        let known = await TransferRules.connectionHint(for: URLError(.cannotConnectToHost), url: local, general: denied)
        precondition(known == denied)
        for code in [URLError.Code.cancelled, .serverCertificateUntrusted, .userAuthenticationRequired] {
            let hint = await TransferRules.connectionHint(for: URLError(code), url: local, general: denied)
            precondition(hint == nil)
        }
        precondition(TransferRules.permissionHint(status: .unsatisfied, reason: .wifiDenied)?.contains("无线局域网") == true)
        precondition(TransferRules.permissionHint(status: .unsatisfied, reason: .localNetworkDenied)?.contains("本地网络") == true)
        precondition(TransferRules.permissionHint(status: .satisfied, reason: .wifiDenied) == nil)
        precondition(TransferRules.permissionHint(status: .unsatisfied, reason: .notAvailable) == nil)
        var rules = TransferRules()
        precondition(!rules.automatic.enabled)
        rules.automatic.endpoint = "https://nas.test:18370"
        rules.automatic.scope = "test"
        precondition(!rules.automatic.enabled)
        rules.automatic.albumIDs = ["album1"]
        precondition(rules.automatic.enabled)
        rules.automatic.albumIDs = []
        rules.automatic.allLibrary = true
        precondition(rules.automatic.enabled)
        rules.automatic.scope = ""
        precondition(!rules.automatic.enabled)
        precondition(rules.blocked(wifi: false, connectedSSID: nil, charging: true, lowPower: false) != nil)
        precondition(rules.blocked(wifi: true, connectedSSID: nil, charging: false, lowPower: false) != nil)
        precondition(rules.blocked(wifi: true, connectedSSID: nil, charging: true, lowPower: true) != nil)
        precondition(rules.blocked(wifi: true, connectedSSID: nil, charging: true, lowPower: false) == nil)
        rules.ssid = "home"
        precondition(rules.blocked(wifi: true, connectedSSID: nil, charging: true, lowPower: false) != nil)
        precondition(rules.blocked(wifi: true, connectedSSID: "work", charging: true, lowPower: false) != nil)
        precondition(rules.blocked(wifi: true, connectedSSID: "home", charging: true, lowPower: false) == nil)
        rules.onlyCharging = false
        rules.pauseOnLowPower = false
        precondition(rules.blocked(wifi: true, connectedSSID: "home", charging: false, lowPower: true) == nil)
        precondition(TransferRules.webURL("http://nas.test") == nil)
        precondition(TransferRules.webURL("https://gallery.test/?section=inbox")?.query == "section=inbox")
        let decoded = try JSONDecoder().decode(TransferRules.self, from: JSONEncoder().encode(rules))
        precondition(decoded == rules)
        precondition(decoded.suspended == nil && decoded.useMobile == nil && decoded.night == nil)
        rules.useMobile = true
        precondition(rules.blocked(wifi: false, connectedSSID: nil, charging: true, lowPower: false, cellular: true) != nil)
        rules.ssid = ""
        precondition(rules.blocked(wifi: false, connectedSSID: nil, charging: true, lowPower: false, cellular: true) == nil)
        precondition(rules.blocked(wifi: false, connectedSSID: nil, charging: true, lowPower: false) != nil)
        rules.night = true
        for hour in 0..<24 {
            for charging in [false,true] {
                let allowed = rules.blocked(wifi: true, connectedSSID: nil, charging: charging, lowPower: false, hour: hour) == nil
                precondition(allowed == (charging && (hour >= 22 || hour < 7)))
            }
        }
        rules.suspended = true
        precondition(rules.blocked(wifi: true, connectedSSID: nil, charging: true, lowPower: false, hour: 23) != nil)
        let persisted = try JSONDecoder().decode(TransferRules.self, from: JSONEncoder().encode(rules))
        precondition(persisted == rules)
        // Backward-compatible decode when legacy JSON lacks alternateEndpoints.
        let legacyJSON = #"{"onlyCharging":true,"pauseOnLowPower":true,"ssid":"","notifications":false,"live":true,"maxParallel":2,"webLinks":{},"endpoints":["https://wan.example.com:18370"],"automatic":{"endpoint":"","scope":"","albumIDs":[],"allLibrary":false,"kind":"","range":"","iCloud":false,"omitScreenshots":false,"omitRecordings":false,"omitHidden":true}}"#
        let legacyRules = try JSONDecoder().decode(TransferRules.self, from: Data(legacyJSON.utf8))
        precondition(legacyRules.alternateEndpoints.isEmpty && legacyRules.endpoints == ["https://wan.example.com:18370"])
        precondition(legacyRules.receiverScopes.isEmpty && legacyRules.expectedScope(for: legacyRules.endpoints[0]) == nil)
        // LAN/WAN preference ordering: local HTTPS endpoint always wins over WAN primary.
        let wanPrimary = "https://nas.example.com:18370"
        let lanAlt = "https://192.168.1.88:18370"
        rules.alternateEndpoints[wanPrimary] = lanAlt
        let old = try JSONDecoder().decode(TransferRules.self, from: JSONEncoder().encode(rules))
        precondition(old.receiverDraft(primary: wanPrimary, token: "A").alternate.isEmpty)
        rules.verifiedAlternates[wanPrimary] = VerifiedAlternate(endpoint: lanAlt, scope: "A")
        let verified = try JSONDecoder().decode(TransferRules.self, from: JSONEncoder().encode(rules))
        precondition(verified.expectedScope(for: wanPrimary) == "A")
        var pinned = verified
        pinned.receiverScopes[wanPrimary] = "A"
        pinned.verifiedAlternates.removeAll()
        pinned.automatic = BackupPlanSettings()
        let restoredPairing = try JSONDecoder().decode(TransferRules.self, from: JSONEncoder().encode(pinned))
        precondition(restoredPairing.expectedScope(for: wanPrimary) == "A")
        precondition(restoredPairing.expectedScope(for: lanAlt) == nil)
        pinned.receiverScopes[wanPrimary] = nil
        precondition(pinned.expectedScope(for: wanPrimary) == nil)
        var draft = verified.receiverDraft(primary: wanPrimary, token: "A")
        precondition(draft.alternate == lanAlt)
        draft.primary = "https://second.example.com"
        precondition(draft.alternate.isEmpty)
        draft.alternate = lanAlt
        draft.token = "B"
        precondition(draft.alternate.isEmpty)
        draft.alternate = lanAlt
        draft = ReceiverDraft(primary: wanPrimary, token: "new-token")
        precondition(draft.alternate.isEmpty && draft.web.isEmpty)
        precondition(TransferRules.preferredEndpoints(primary: wanPrimary, alternate: lanAlt) == [lanAlt, wanPrimary])
        precondition(TransferRules.preferredEndpoints(primary: lanAlt, alternate: wanPrimary) == [lanAlt, wanPrimary])
        precondition(TransferRules.preferredEndpoints(primary: wanPrimary, alternate: "http://192.168.1.88:18370") == [wanPrimary])
        precondition(TransferRules.preferredEndpoints(primary: wanPrimary, alternate: wanPrimary) == [wanPrimary])
        for pending in [false,true] {
            for count in 0...5 {
                let phase = BackupPhase.resolve(paired: true, enabled: true, uploading: false, checking: false,
                                                failed: false, paused: false, waiting: false, pending: pending,
                                                total: 5, verified: count)
                precondition((phase == .verified) == (!pending && count == 5))
            }
        }
        print("Automatic backup conditions, opt-in, scope and settings persistence passed")
    }
}
