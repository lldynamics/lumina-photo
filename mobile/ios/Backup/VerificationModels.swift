import Foundation

struct Verdict: Codable, Sendable {
    struct Item: Codable, Sendable {
        var sha256: String
        var role: String
        var present: Bool
        var backed: Bool
    }
    var items: [Item]
    var complete: Bool
    var backupVerified: Bool
    var syntheticOnly: Bool
    var cleanupEligible: Bool
    var catalogVerified: Bool?

    // Older receivers may only report that the backup disks are healthy.
    // When auto-import is configured the catalog must attest to this exact copy.
    func confirmsCatalog(exportEnabled: Bool?) -> Bool {
        exportEnabled == false || (exportEnabled == true && catalogVerified == true)
    }
}

struct PrecheckVerdict: Codable, Sendable {
    struct Item: Codable, Sendable {
        var sha256: String
        var role: String
        var present: Bool
        var backed: Bool
    }
    var items: [Item]
    var complete: Bool
    var backupPresent: Bool
    var syntheticOnly: Bool
    var cleanupRoleEligible: Bool
}

struct ServerStatus: Codable, Sendable {
    var ok: Bool
    var syntheticOnly: Bool
    var backupMounted: Bool
    var primaryFreeBytes: Int64?
    var backupFreeBytes: Int64?
    var minFreeBytes: Int64?
    var chunkedUploadSupported: Bool?
    var chunkSizeBytes: Int?
    var catalogConnected: Bool?
    var exportEnabled: Bool?
    var exportFreeBytes: Int64?
    var maxResourceBytes: Int64?
    var serverId: String?
    var targetId: String?
    var boundWritesSupported: Bool?
    var verifyBatchSupported: Bool?
    var precheckSupported: Bool?
    var receiptBatchSupported: Bool?
    var chunkHashSupported: Bool?
    var devicesSupported: Bool?
    var restoreSampleSupported: Bool?
    var targetBound: Bool?
    var exportReady: Bool?
    var primaryReady: Bool?
    var independentFilesystem: Bool?
    var sealedUploadKey: String?
    var pairingExpiresAt: Int64?

    var readyForRelease: Bool {
        ok && !syntheticOnly && backupMounted && boundWritesSupported == true &&
            (exportEnabled == false || (exportEnabled == true && exportReady == true && targetBound == true))
    }

    var ingestDescription: String {
        guard let exportEnabled else { return String(localized: "接收端未报告") }
        if !exportEnabled { return String(localized: "仅接收") }
        if exportReady == false { return String(localized: "收件箱不可用") }
        if targetBound == false { return String(localized: "缺少目标绑定") }
        return targetBound == true ? String(localized: "已配置，需核对样本") : String(localized: "待核对入库目标")
    }
}
