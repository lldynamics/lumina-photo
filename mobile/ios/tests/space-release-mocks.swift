import Foundation
import SQLite3
import Photos

// No photo library, account or network access. Only the final device removal is a spy.
enum TransferError: Error {
    case permission, wrongReceipt, ingestFailed, rejected(Int)
    case unavailable, unsupported, inaccessibleAsset, changedAsset
    case rateLimited, insufficientStorage, changedTarget, invalidServer
}
enum Authorization { case authorized, limited, denied }
enum Access { case readWrite }
@MainActor enum PHPhotoLibrary {
    static var access = Authorization.authorized
    static func authorizationStatus(for: Access) -> Authorization { access }
}
@MainActor final class UIApplication {
    enum State { case active, background }
    static let shared = UIApplication()
    var applicationState = State.active
    var isIdleTimerDisabled = false
}
enum CredentialStore {
    static func loadEndpoint() -> String { "https://synthetic.invalid" }
    @MainActor static var testToken = "test-device-credential"
    @MainActor static func loadToken() -> String { testToken }
}
struct PHAsset {
    enum Source { case typeUserLibrary, shared }
    enum Media { case image, video }
    enum Subtype { case photoLive }
    enum Operation { case delete }
    var mediaType = Media.image, sourceType = Source.typeUserLibrary
    var isHidden = false, isFavorite = false, readable = true, exact = true, deletable = true
    var readFailed = false
    var burstIdentifier: String?
    var creationDate: Date? = Date(timeIntervalSince1970: 10)
    var modificationDate: Date? = Date(timeIntervalSince1970: 123)
    var mediaSubtypes = Set<Subtype>()
    var duration = 0.0
    var parts: [AssetPart]
    func canPerform(_ operation: Operation) -> Bool { deletable }
}
struct LocalPhoto {
    let id: String, date: Date, modified: TimeInterval?, video: Bool, live: Bool, duration: Double, favorite: Bool
}
@MainActor enum SystemPhotoRemoval {
    static var calls = [[String]]()
    static var lastBatch = [LocalPhoto]()
    static var cancel = false
    static func delete(_ local: [LocalPhoto]) async throws {
        precondition(!local.isEmpty)
        if cancel { throw CancellationError() }
        calls.append(local.map(\.id))
        lastBatch = local
    }
}
@MainActor final class NASClient {
    static let deviceId = "test-device"
    var canonicalEndpoint = CredentialStore.loadEndpoint()
    var base = URL(string: CredentialStore.loadEndpoint())!
    let token = CredentialStore.loadToken()
    var snapshot = ServerStatus(
        ok: true, syntheticOnly: false, backupMounted: true, exportEnabled: true,
        serverId: "server", targetId: "target",
        boundWritesSupported: true, verifyBatchSupported: true, precheckSupported: true, receiptBatchSupported: true,
        targetBound: true, exportReady: true
    )
    var ingestStatus = "imported"
    var receiptStatusByID = [String: String]()
    var missing: String?
    var missingPrimaryHashes = Set<String>()
    var missingBackupHashes = Set<String>()
    var eligible = true, synthetic = false, offline = false, truncated = false
    var onVerify: (() -> Void)?
    var verified = 0
    var precheckCalls = 0
    var verifyBatchCalls = 0
    var receiptBatchCalls = 0
    var catalogVerified: Bool? = true
    var bindingCalls = 0
    func boundForWriting(_ status: ServerStatus) throws -> NASClient {
        guard status.boundWritesSupported == true, status.serverId == snapshot.serverId,
              status.targetId == snapshot.targetId else { throw TransferError.changedTarget }
        bindingCalls += 1
        return self
    }

    func scope(for status: ServerStatus) -> TransferScope {
        TransferScope(endpoint: canonicalEndpoint, serverId: status.serverId, targetId: status.targetId)
    }
    func fetchStatus() async throws -> ServerStatus { snapshot }
    func fetchReceipt(_ id: String) async throws -> NASClient { self }

    typealias BatchProgress = @MainActor @Sendable (Int, Int) -> Void

    func fetchReceiptStatuses(_ ids: [String], supported: Bool,
                              progress: BatchProgress? = nil) async throws -> [String: String] {
        if offline { throw URLError(.networkConnectionLost) }
        receiptBatchCalls += 1
        let unique = Set(ids)
        progress?(0, unique.count)
        var out = [String: String]()
        for id in unique {
            if let custom = receiptStatusByID[id] {
                if !custom.isEmpty { out[id] = custom }
            } else {
                out[id] = ingestStatus
            }
        }
        progress?(unique.count, unique.count)
        return out
    }

    func precheckBatch(_ groups: [[AssetPart]], supported: Bool,
                       progress: BatchProgress? = nil) async throws -> [PrecheckVerdict]? {
        guard supported else { return nil }
        if offline { throw URLError(.networkConnectionLost) }
        precheckCalls += 1
        progress?(0, groups.count)
        let verdicts = groups.map { parts in
            let items = parts.map { part in
                let present = !missingPrimaryHashes.contains(part.sha256)
                let backed = present && part.role != missing && !missingBackupHashes.contains(part.sha256)
                return PrecheckVerdict.Item(sha256: part.sha256, role: part.role, present: present, backed: backed)
            }
            let complete = items.allSatisfy(\.present)
            let backupPresent = complete && items.allSatisfy(\.backed)
            return PrecheckVerdict(
                items: items, complete: complete, backupPresent: backupPresent,
                syntheticOnly: synthetic, cleanupRoleEligible: eligible && !synthetic
            )
        }
        progress?(verdicts.count, groups.count)
        return verdicts
    }

    func verify(_ parts: [AssetPart]) async throws -> Verdict {
        if offline { throw URLError(.networkConnectionLost) }
        verified += 1
        onVerify?()
        let items: [Verdict.Item] = truncated ? [] : parts.map { part in
            let present = !missingPrimaryHashes.contains(part.sha256)
            let backed = present && part.role != missing && !missingBackupHashes.contains(part.sha256)
            return Verdict.Item(sha256: part.sha256, role: part.role, present: present, backed: backed)
        }
        let complete = !items.isEmpty && items.allSatisfy(\.present)
        let backupVerified = complete && items.allSatisfy(\.backed)
        return Verdict(items: items, complete: complete, backupVerified: backupVerified,
                       syntheticOnly: synthetic, cleanupEligible: eligible, catalogVerified: catalogVerified)
    }

    func verifyBatch(_ groups: [[AssetPart]], supported: Bool) async throws -> [Verdict] {
        verifyBatchCalls += 1
        var out = [Verdict]()
        for group in groups {
            out.append(try await verify(group))
        }
        return out
    }
}
@MainActor final class UploadModel {
    var keepScreenAwake = true
    var running = false, preparingQueue = false, preflighting = false, restoreFailed = false
    var galleryChanges = TransferGalleryChanges()
    let store: TransferStore
    var queueGeneration = UUID(), queueEndpoint = CredentialStore.loadEndpoint()
    var results = [Receipt](), message = ""
    var cachedCount = 0
    var libraryQueue = [String: QueueState](), workers = [String: Bool]()
    static var assets = [String: PHAsset]()
    init(store: TransferStore) { self.store = store }
    static func asset(_ id: String) throws -> PHAsset {
        guard let asset = assets[id] else { throw TransferError.inaccessibleAsset }
        return asset
    }
    static func fetchAssets(ids: [String]) -> [String: PHAsset] {
        var out = [String: PHAsset]()
        for id in ids { if let asset = assets[id] { out[id] = asset } }
        return out
    }
    static func supportedResources(_ asset: PHAsset, requireExactCleanupPolicy: Bool) throws -> Bool {
        guard requireExactCleanupPolicy && asset.exact else { throw TransferError.unsupported }
        return true
    }
    struct Item { let part: AssetPart }
    static func stage(_ asset: PHAsset, allowNetwork: Bool, requireExactCleanupPolicy: Bool, hashOnly: Bool)
        async throws -> (dir: URL, cleanupAllowed: Bool, items: [Item]) {
        precondition(!allowNetwork && requireExactCleanupPolicy && hashOnly)
        if asset.readFailed { throw CocoaError(.fileReadCorruptFile) }
        guard asset.readable else {
            throw NSError(domain: PHPhotosErrorDomain, code: PHPhotosError.Code.networkAccessRequired.rawValue)
        }
        let dir = URL(fileURLWithPath: CommandLine.arguments[1]).appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false)
        return (dir, asset.exact, asset.parts.map(Item.init))
    }
    func refreshLibrary(requestAccess: Bool) async { precondition(!requestAccess) }
    func rebuildIndexes() {}
    func publishGalleryChanges() {}
}
