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
    var verifyBatchSupported: Bool?
    var precheckSupported: Bool?
    var receiptBatchSupported: Bool?
    var chunkHashSupported: Bool?
    var devicesSupported: Bool?
    var restoreSampleSupported: Bool?
}
