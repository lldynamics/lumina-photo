import Foundation
import Combine
import Observation
#if os(iOS)
import Photos
import PhotosUI
import UIKit
#endif

// MARK: - Upload Model

// SwiftUI only tracks the fields a progress view reads. Chunk callbacks must
// not invalidate the whole gallery through UploadModel.objectWillChange.
@MainActor @Observable
final class TransferMeter {
    var done = 0
    var total = 0
    var cloud: Double?
    var bytes: Int64 = 0
    var rate: Double = 0
    let speedSampled = PassthroughSubject<Void, Never>()
}

@MainActor
final class UploadModel: ObservableObject {
    @Published var running = false
    @Published var message = ""
    let meter = TransferMeter()
    var progressDone: Int {
        get { meter.done }
        set { meter.done = newValue }
    }
    var progressTotal: Int {
        get { meter.total }
        set { meter.total = newValue }
    }
    var iCloudDownloadProgress: Double? {
        get { meter.cloud }
        set { meter.cloud = newValue }
    }
    var uploadedBytes: Int64 {
        get { meter.bytes }
        set { meter.bytes = newValue }
    }
    var bytesPerSecond: Double {
        get { meter.rate }
        set { meter.rate = newValue; meter.speedSampled.send() }
    }

    #if os(iOS)
    // Mutation of @Published arrays can copy the whole library for every receipt.
    // Notify explicitly and yield mutable storage for O(1) appends.
    private(set) var receiptRevision = 0
    private var received: [Receipt] = []
    private var failed: [FailedItem] = []
    private var jobs = IndexedUploadQueue()
    var results: [Receipt] {
        get { received }
        _modify { objectWillChange.send(); receiptRevision &+= 1; yield &received }
    }
    var failures: [FailedItem] {
        get { failed }
        _modify { objectWillChange.send(); receiptRevision &+= 1; yield &failed }
    }
    @Published var uploadedItemCount = 0
    @Published var skippedRemoteCount = 0
    @Published var skippedCacheCount = 0
    @Published var authStatus: PHAuthorizationStatus = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    @Published var uploadExclusions = BackupPlanSettings()
    var libraryRequest = UUID()
    var libraryCountTask: Task<(totalCount: Int, albums: [AlbumChoice]), Never>?
    var albumCountTask: Task<Int, Never>?
    @Published var loadingLibrary = false
    @Published var countingAlbums = false
    @Published var countedFilter: UploadCountFilter?
    @Published var allLibraryCount = 0
    @Published var albums: [AlbumChoice] = []
    @Published var selectedAlbumIDs: Set<String> = []
    @Published var selectedAlbumsAssetCount = 0

    // Connection status & preferences
    @Published var serverStatus: ServerStatus? = nil
    @Published var checkingStatus = false
    @Published var statusError: String? = nil
    @Published var incrementalOnly = UserDefaults.standard.object(forKey: "lumina.upload.incrementalOnly") as? Bool ?? true {
        didSet { UserDefaults.standard.set(incrementalOnly, forKey: "lumina.upload.incrementalOnly") }
    }
    @Published var allowICloudDownload = UserDefaults.standard.bool(forKey: "lumina.upload.allowICloudDownload") {
        didSet { UserDefaults.standard.set(allowICloudDownload, forKey: "lumina.upload.allowICloudDownload") }
    }
    @Published var keepScreenAwake = UserDefaults.standard.object(forKey: "lumina.upload.keepScreenAwake") as? Bool ?? true {
        didSet { UserDefaults.standard.set(keepScreenAwake, forKey: "lumina.upload.keepScreenAwake") }
    }
    // Legacy consent was global and allowed cleartext request bodies. It must
    // never grant permission to a new receiver or opt into sealed transfers.
    private static let backgroundScopesKey = SealedUpload.consentKey
    private static let legacyBackgroundKey = "lumina.upload.useBackgroundSession"
    @Published private(set) var confirmedBackgroundScopes: Set<String>
    var needsBackgroundConfirmation: Bool {
        UserDefaults.standard.bool(forKey: Self.legacyBackgroundKey)
    }
    var useBackgroundSession: Bool {
        guard !queueEndpoint.isEmpty, let scope = transferRules.expectedScope(for: queueEndpoint),
              confirmedBackgroundScopes.contains(scope),
              let key = try? CredentialStore.readBackgroundPin(scope: scope) else { return false }
        return !key.isEmpty
    }
    func disableBackgroundSession(scope: String) {
        guard confirmedBackgroundScopes.remove(scope) != nil else { return }
        UserDefaults.standard.set(confirmedBackgroundScopes.sorted(), forKey: Self.backgroundScopesKey)
    }
    func confirmBackgroundSession(scope: String, key: String, previous: String?) throws {
        guard UIApplication.shared.applicationState == .active, !queueEndpoint.isEmpty,
              queueEndpoint == CredentialStore.loadEndpoint(), transferRules.expectedScope(for: queueEndpoint) == scope,
              try CredentialStore.readBackgroundPin(scope: scope) == previous else { throw TransferError.changedTarget }
        _ = try SealedUpload.fingerprint(serverKey: key)
        guard CredentialStore.saveBackgroundPin(key, scope: scope),
              try CredentialStore.readBackgroundPin(scope: scope) == key else {
            throw NSError(domain: "LuminaBackup", code: 1, userInfo: [
                NSLocalizedDescriptionKey: String(localized: "无法保存 NAS 公钥，请解锁设备后重试。")
            ])
        }
        UserDefaults.standard.removeObject(forKey: Self.legacyBackgroundKey)
        confirmedBackgroundScopes.insert(scope)
        UserDefaults.standard.set(confirmedBackgroundScopes.sorted(), forKey: Self.backgroundScopesKey)
    }
    @Published var mediaKindFilter: MediaKindFilter = .all
    @Published var dateRangeFilter: DateRangeFilter = .all
    @Published var cachedCount = 0
    @Published var historyCursor: TransferStore.HistoryCursor?
    var hasMoreHistory: Bool { cachedCount > 0 && historyCursor?.hasMore != false }

    var queue: IndexedUploadQueue {
        get { jobs }
        _modify { objectWillChange.send(); yield &jobs }
    }
    @Published var history: [TransferHistory] = []
    @Published var lastSuccess: Date?
    @Published var paused = false
    @Published var preflight: PreflightReport?
    @Published var preflighting = false
    @Published var activeEndpoint: String?
    @Published var transferConcurrency = 2

    let store = TransferStore()
    var transferRules: TransferRules {
        get { TransferAutomation.shared.rules }
        set { TransferAutomation.shared.rules = newValue }
    }
    var queueEndpoint = ""
    @Published var queueGeneration = UUID()
    @Published var preparingQueue = false
    var activeTask: Task<Void, Never>?
    var inspectionTask: Task<Void, Never>?
    var libraryQueue: [String: QueueState] { jobs.states }
    var receiptCounts = ReceiptCounts()
    var backupCounts: BackupCounts { BackupCounts(queue: jobs, counts: receiptCounts) }
    var libraryGeneration = 0
    var galleryChanges = TransferGalleryChanges()
    @Published var galleryRevision = 0

    var workers: [String: Task<Void, Never>] = [:]
    var activeBatchIDs = Set<String>()
    var speedSample = (time: Date(), bytes: Int64(0))
    var resultIndexes: [String: Int] = [:]
    var isOnWiFi = false
    var transientFailure = false
    var confirmedCount: Int { receiptCounts.stages[.verified, default: 0] }
    var failedReceiptIDs = Set<String>()
    var runID = UUID()
    var videoWorker: String?
    var waitingVideos = 0
    var iCloudProgressByAsset: [String: Double] = [:]
    var wifiAvailable = false
    var networkGeneration = 0
    @Published var restoreIssue: QueueStorageError?
    var restoreFailed: Bool { restoreIssue != nil }

    init() {
        confirmedBackgroundScopes = Set(UserDefaults.standard.stringArray(forKey: Self.backgroundScopesKey) ?? [])
        restore(endpoint: CredentialStore.loadEndpoint())
    }
    #endif
}
