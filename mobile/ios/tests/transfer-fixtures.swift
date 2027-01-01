import Foundation
import struct Photos.PHAssetMediaSubtype
import SQLite3

// Only the plan, queue, status check, scheduler, and dispatch are under test.
// All external effects and the body of the transfer worker are replaced by fakes.
enum MediaKindFilter:String {case all}
enum DateRangeFilter:String {case all}
enum TransferError:Error {
    case unavailable, changedTarget, permission, inaccessibleAsset, changedAsset
    case pairingRequired, expiredUploadTicket, rejected(Int)
}
enum Access {case readWrite}
enum Auth {case authorized,limited}
enum PHPhotoLibrary {
    static func authorizationStatus(for:Access)->Auth { .authorized }
    static func requestAuthorization(for:Access) async ->Auth { .authorized }
}
enum UIBackgroundTaskIdentifier: Equatable { case invalid, grant(Int) }
@MainActor final class UIApplication {
    enum State { case active, background }
    var applicationState = State.active
    var grants = 0
    var expireImmediately = false
    var active = [Int: () -> Void]()
    func beginBackgroundTask(withName: String, expirationHandler: @escaping () -> Void) -> UIBackgroundTaskIdentifier {
        grants += 1
        active[grants] = expirationHandler
        if expireImmediately { expirationHandler() }
        return .grant(grants)
    }
    func endBackgroundTask(_ id: UIBackgroundTaskIdentifier) {
        guard case let .grant(key) = id, active.removeValue(forKey: key) != nil else {
            preconditionFailure("duplicate end")
        }
    }
    static let shared=UIApplication()
    var isIdleTimerDisabled=false
}
enum CredentialStore {
    static func loadEndpoint()->String {"https://upload.invalid"}
    static func loadToken()->String {"fake"}
    static func readToken() throws -> String { loadToken() }
}
struct ServerStatus: Sendable {
    var serverId:String? = "S"
    var targetId:String?
    var verifyBatchSupported:Bool?
    var writeSupported = true
}
struct NASClient:Sendable {
    static func isRetryable(_ error:Error)->Bool {false}
    var base:URL
    let token:String
    var canonicalEndpoint:String
    var boundScope: String?
    init(endpoint:String,token:String,canonicalEndpoint:String? = nil)throws {
        self.token = token
        base=URL(string:endpoint)!
        self.canonicalEndpoint = canonicalEndpoint ?? base.absoluteString
    }
    @MainActor static var answers:[String]=[]
    @MainActor static var probes: [String] = []
    @MainActor static var duringProbe: (@MainActor () -> Void)?
    @MainActor func fetchStatus(timeout: TimeInterval = 15) async throws-> ServerStatus {
        Self.probes.append(base.absoluteString)
        Self.duringProbe?()
        guard let first=Self.answers.first else {throw TransferError.changedTarget}
        Self.answers.removeFirst()
        if first == "offline" { throw URLError(.networkConnectionLost) }
        if first == "unauthorized" { throw TransferError.rejected(401) }
        if first == "forbidden" { throw TransferError.rejected(403) }
        if first == "dns" { throw URLError(.cannotFindHost) }
        if first == "cancelled" { throw URLError(.cancelled) }
        if first == "different-server" { return ServerStatus(serverId: "S2", targetId: "A") }
        if first == "unstable" { return ServerStatus(serverId: nil, targetId: "A") }
        if first == "legacy-write" { return ServerStatus(targetId: "A", writeSupported: false) }
        return ServerStatus(targetId:first)
    }
    func scope(for status: ServerStatus) -> TransferScope {
        TransferScope(endpoint: canonicalEndpoint, serverId: status.serverId, targetId: status.targetId)
    }
    func boundForWriting(_ status: ServerStatus) throws -> NASClient {
        guard status.writeSupported else { throw TransferError.changedTarget }
        var copy = self
        copy.boundScope = scope(for: status).key
        return copy
    }
}
struct VerificationHub: Sendable {let client:NASClient; let enabled:Bool}

@MainActor final class UploadModel {
    var transferRules = TransferRules()
    var wifiAvailable=true,networkGeneration=0,transientFailure=false
    func refreshReceipts(client:NASClient,limitedTo:Set<String>) async {}
    var message="",queueEndpoint=CredentialStore.loadEndpoint()
    var running=false,preflighting=false,preparingQueue=false,paused=false,restoreFailed=false
    var queueGeneration=UUID(), checkingStatus=false
    var activeTask:Task<Void,Never>?
    var workers=[String:Task<Void,Never>]()
    var activeBatchIDs = Set<String>()
    var queue = IndexedUploadQueue()
    var receiptCounts = ReceiptCounts()
    var history=[TransferHistory]()
    var failures=[String]()
    var results=[Receipt]()
    var failedReceiptIDs=Set<String>()
    var resultIndexes=[String:Int]()
    var runID=UUID()
    var progressDone=0,progressTotal=0,skippedRemoteCount=0,skippedCacheCount=0,uploadedItemCount=0
    var historyCursor: TransferStore.HistoryCursor?
    var cachedCount=0,libraryGeneration=0,transferConcurrency=1
    var width: Int {
        if mode == "thermalDispatch" || (mode == "thermalWorker" && queue.count(.active) > 0) { return 0 }
        return 1
    }
    var galleryChanges = TransferGalleryChanges()
    var galleryRevision = 0
    var uploadedBytes:Int64=0,bytesPerSecond:Double=0
    var speedSample:(Date,Int64)=(Date(),0)
    var keepScreenAwake=false,incrementalOnly=false,allowICloudDownload=false
    var iCloudDownloadProgress:Double?
    var serverStatus:ServerStatus?
    var statusError:String?
    var activeEndpoint:String?
    var authStatus=Auth.authorized
    var lastSuccess:Date?
    var workerTargets=[String]()
    var useBackgroundSession = true
    var sessionChoices = [Bool]()
    var mode="normal"
    let storeURL = URL(fileURLWithPath: CommandLine.arguments[1]).appending(path: "review-queue-" + UUID().uuidString + ".sqlite")
    let store: TransferStore
    init() { store = TransferStore(url: storeURL) }
    func restore(endpoint:String){preconditionFailure("unexpected endpoint")}
    func updateFailures(){failures=queue.filter{$0.state == .failed}.map(\.id)}
    nonisolated static func includingAlbums(_ items:[AssetUploadTarget])->[AssetUploadTarget]{items}
    nonisolated static func fetchAllLibraryAssetIDs(kind:MediaKindFilter,dateRange:DateRangeFilter,includeHidden:Bool)->[String]{PHAsset.visible.keys.sorted()}
    nonisolated static func fetchAssetTargets(forAlbumIDs:[String],kind:MediaKindFilter,dateRange:DateRangeFilter,includeHidden:Bool)->[AssetUploadTarget]{
        PHAsset.visible.values.filter { !$0.albums.isDisjoint(with: forAlbumIDs) }
            .map { AssetUploadTarget(id: $0.localIdentifier, albumName: nil) }.sorted { $0.id < $1.id }
    }
    func process(_ item:QueueEntry,client:NASClient,hub:VerificationHub,scope:TransferScope,status:ServerStatus,useBackground:Bool)async {
        sessionChoices.append(useBackground)
        precondition(item.scope == scope.key && status.targetId == "A")
        precondition(client.boundScope == scope.key && hub.client.boundScope == scope.key)
        workerTargets.append(item.id)
        if mode == "discardWaiting", item.id == "one" { discard("two") }
        if mode == "reconnect" && workerTargets.count == 1 {
            PHAsset.visible["two"]?.albums = []
            networkGeneration += 1
        }
        if mode == "pauseReconnect" && item.id == "one" {
            networkGeneration += 1
            togglePause("two")
            precondition(queue.states["two"] == .paused)
            PHAsset.visible["two"]?.albums = []
        }
        if mode == "pauseReconnect" && item.id == "three" {
            let paused = queue[queue.position(of: "two")!]
            precondition(paused.state == .paused && paused.reason != nil && !canTogglePause(paused))
            togglePause("two")
            precondition(queue.states["two"] == .paused)
        }
        if mode == "legacyReconnect" && item.id == "one" { networkGeneration += 1 }
        if mode == "failing" || mode == "paused" {
            if let i = queue.firstIndex(where: { $0.id == item.id }) {
                queue[i].state = mode == "failing" ? .failed : .paused
                try! store.update(queue[i], endpoint: queueEndpoint)
            }
        } else if mode=="interrupted" {
            if let i=queue.firstIndex(where:{$0.id==item.id}){queue[i].state = .waiting}
            pause()
            return
        } else {
            try! store.finish(item.id, endpoint: queueEndpoint, record: nil)
            if let i = queue.position(of: item.id) { queue.complete(at: i) }
        }
        progressDone+=1
    }
}
@MainActor final class TransferAutomation {
    let work=UploadModel()
    var rules: TransferRules {
        get { work.transferRules }
        set { work.transferRules = newValue }
    }
    var userPreparing=false,autoRunning=false,shareBusy=false,interrupted=false
    var connection=""
    var holdReason:String?,problem:String?
    var retryAttempt=0
    var waitingForIdle = false
    var automaticActivity: ChunkUploadActivity?
    var automaticJob: Task<Bool, Never>?
    var deferred: Task<Void,Never>?
    var networkBlock: String?
    func conditionsChanged(){}
    var policyTimer:Task<Void,Never>?
    func checkNetwork(automatic:Bool)async->String?{networkBlock}
}
final class PHFetchOptions { var includeHiddenAssets = false; var includeAllBurstAssets = false }
struct FetchResult {
    let values:[PHAsset]
    var firstObject:PHAsset? {values.first}
    func enumerateObjects(_ apply:(PHAsset,Int,Int) -> Void) {
        for (i,v) in values.enumerated() {apply(v,i,0)}
    }
}
struct PHAsset:Sendable {
    var albums = Set<String>()
    nonisolated(unsafe) static var visible:[String:PHAsset] = [:]
    let localIdentifier:String
    var modificationDate: Date?
    var isHidden=false
    var mediaSubtypes: PHAssetMediaSubtype = []
    static func fetchAssets(withLocalIdentifiers ids:[String],options:PHFetchOptions) -> FetchResult {
        FetchResult(values:ids.compactMap{visible[$0]}.filter{options.includeHiddenAssets || !$0.isHidden})
    }
}

@main
struct TransferFixtures {
    static func selection() throws {
        let plan = BackupPlanSettings()
        let items = ["one","two"].map { AssetUploadTarget(id: $0, albumName: nil) }
        let both = Dictionary(uniqueKeysWithValues: items.map { ($0.id, PHAsset(localIdentifier: $0.id)) })
        PHAsset.visible = both
        let approved = TransferAutomation.filtered(items, plan: plan)
        precondition(approved.count == 2 && approved.allSatisfy { $0.omitHidden == true })
        let check = AssetReadCheck(id: "two", omitHidden: approved[1].excludesHidden, modified: nil)
        try check.check()
        PHAsset.visible["two"]?.isHidden = true
        do { try check.check(); preconditionFailure("hidden after selection") }
        catch TransferError.inaccessibleAsset {}
        let excluded = TransferAutomation.review(items, plan: plan, manual: true)
        precondition(excluded.unreadable == 0 && excluded.excluded == 1 && excluded.targets.map(\.id) == ["one"])
        precondition(excluded.needsConfirmation(approved: nil) && !excluded.needsConfirmation(approved: ["one"]))
        PHAsset.visible["one"]?.isHidden = true
        PHAsset.visible["two"]?.isHidden = false
        let swapped = TransferAutomation.review(items, plan: plan, manual: true)
        precondition(swapped.needsConfirmation(approved: ["one"]))
        let includeHidden = BackupPlanSettings(omitHidden: false)
        let allowed = TransferAutomation.filtered(items, plan: includeHidden)
        precondition(allowed.count == 2 && allowed.allSatisfy { $0.omitHidden == false })
        let explicit = try UploadModel.asset("one", omitHidden: allowed[0].excludesHidden)
        precondition(explicit.isHidden)
        PHAsset.visible = both
        PHAsset.visible["two"]?.modificationDate = Date()
        do { try check.check(); preconditionFailure("changed while staging") }
        catch TransferError.changedAsset {}
        PHAsset.visible.removeValue(forKey: "two")
        for settings in [plan, includeHidden] {
            let partial = TransferAutomation.review(items, plan: settings, manual: true)
            precondition(!partial.eligible && partial.selected == 2 && partial.unreadable == 1 && partial.excluded == 0)
            precondition(!partial.needsConfirmation(approved: ["one"]))
        }
        let noID = TransferAutomation.review([items[0]], plan: plan, manual: true, missingIdentifiers: 1)
        precondition(noID.unreadable == 1 && !noID.eligible && noID.selected == 2)
        PHAsset.visible = [:]
        precondition(TransferAutomation.filtered(items, plan: includeHidden).isEmpty)
        do { try check.check(); preconditionFailure("permission revoked") }
        catch TransferError.inaccessibleAsset {}
        PHAsset.visible = ["one": PHAsset(localIdentifier: "one", mediaSubtypes: [.photoScreenshot])]
        let mixed = TransferAutomation.review(items, plan: BackupPlanSettings(omitScreenshots: true), manual: true)
        precondition(mixed.unreadable == 1 && mixed.excluded == 1 && !mixed.eligible)
        PHAsset.visible["keep"] = PHAsset(localIdentifier: "keep")
        PHAsset.visible["live"] = PHAsset(localIdentifier: "live", mediaSubtypes: [.photoLive, .photoHDR])
        PHAsset.visible["screen"] = PHAsset(localIdentifier: "screen", mediaSubtypes: [.videoScreenRecording])
        PHAsset.visible["hidden"] = PHAsset(localIdentifier: "hidden", isHidden: true)
        let omit = BackupPlanSettings(omitLive: true, omitScreenshots: true, omitRecordings: true)
        let picker = ["keep", "one", "live", "screen", "hidden"]
        let review = TransferAutomation.reviewPicker(picker, plan: omit)
        let planned = TransferAutomation.filtered(picker.map { AssetUploadTarget(id: $0, albumName: nil) }, plan: omit)
        precondition(review.targets.map(\.id) == ["keep"] && planned.map(\.id) == ["keep"])
        precondition(review.selected == 5 && review.excluded == 4 && review.needsConfirmation(approved: nil))
        let unavailable = TransferAutomation.reviewPicker(["keep", "keep", nil, ""], plan: omit)
        precondition(!unavailable.eligible && unavailable.unreadable == 2 && unavailable.excluded == 1 && unavailable.selected == 4)
        precondition(TransferAutomation.reviewPicker(picker, plan: includeHidden).targets.count == 5)
        print("Manual counts, lost access, missing ID, same-count change, hidden policy, edits and explicit inclusion passed")
    }

    @MainActor
    static func singleBackup() async throws {
        let endpoint = CredentialStore.loadEndpoint()
        let scope = TransferScope(endpoint: endpoint, serverId: "S", targetId: "A").key
        let plan = BackupPlanSettings(identity: "untouched", endpoint: endpoint, scope: scope,
                                      allLibrary: true, omitScreenshots: true)
        for mode in ["single", "live", "noPlan", "absent", "hidden", "excluded", "busy", "queued", "restoring",
                     "wrongEndpoint", "changedTarget", "changedWithoutPlan", "modified", "cancelled", "checking"] {
            let manager = TransferAutomation()
            let work = manager.work
            let automatic = ["noPlan", "changedWithoutPlan"].contains(mode) ? BackupPlanSettings() : plan
            manager.rules.automatic = automatic
            if mode == "changedWithoutPlan" { work.serverStatus = ServerStatus(targetId: "A") }
            PHAsset.visible = ["other": PHAsset(localIdentifier: "other")]
            if mode != "absent" {
                PHAsset.visible["selected"] = PHAsset(localIdentifier: "selected", modificationDate: Date(timeIntervalSince1970: 231),
                    isHidden: mode == "hidden", mediaSubtypes: mode == "excluded" ? [.photoScreenshot] : mode == "live" ? [.photoLive] : [])
            }
            if mode == "queued" {
                work.queue.append(QueueEntry(target: AssetUploadTarget(id: "other", albumName: nil), label: "other", state: .paused))
            }
            manager.autoRunning = mode == "busy"
            work.preparingQueue = mode == "restoring"
            work.checkingStatus = mode == "checking"
            let changed = ["changedTarget", "changedWithoutPlan"].contains(mode)
            let shouldStart = changed || ["single", "live", "noPlan"].contains(mode)
            NASClient.answers = [changed ? "B" : "A"]
            let task = Task { @MainActor in
                try await manager.startSingleBackup(id: "selected", modified: mode == "modified" ? 230 : 231,
                    endpoint: mode == "wrongEndpoint" ? "https://other.invalid" : endpoint)
            }
            if mode == "cancelled" { task.cancel() }
            do {
                try await task.value
                precondition(shouldStart, mode)
                await work.activeTask?.value
                if changed {
                    precondition(work.workerTargets.isEmpty && work.queue.first?.scope == scope)
                    let saved = try work.store.loadQueue(endpoint: endpoint)
                    precondition(saved.count == 1 && saved[0].id == "selected" && saved[0].automaticID == nil)
                    let target = saved[0].target
                    precondition(target.excludesHidden && target.selection?.modified == 231 && target.selection?.scope == scope)
                    PHAsset.visible["selected"]?.modificationDate = Date(timeIntervalSince1970: 232)
                    do {
                        _ = try UploadModel.asset(target.id, selection: target.selection)
                        preconditionFailure("a stale persisted selection must not be uploaded")
                    } catch TransferError.changedAsset {}
                } else {
                    precondition(work.workerTargets == ["selected"] && work.queue.isEmpty)
                }
            } catch {
                precondition(!shouldStart, "\(mode) \(error)")
                precondition(work.workerTargets.isEmpty && work.activeTask == nil)
                precondition(work.queue.map(\.id) == (mode == "queued" ? ["other"] : []))
                precondition(NASClient.answers.count == 1)
            }
            precondition(!manager.userPreparing && manager.rules.automatic == automatic)
        }
        print("Single backup: 15 cases including Live, no plan, permissions, exclusions, busy queue, cancellation, persisted versions and changed target passed")
    }

    @MainActor static func galleryUpdates() {
        let model = UploadModel()
        model.uploadedItemCount = 99
        model.running = true
        model.running = false
        model.reconcileCachedCount(0)
        model.publishGalleryChanges()
        precondition(model.galleryRevision == 0 && model.galleryChanges.isEmpty)

        model.galleryChanges.record("one", scope: "A")
        model.galleryChanges.record("one", scope: "A")
        model.publishGalleryChanges()
        let changed = model.galleryChanges.take()
        precondition(model.galleryRevision == 1 && changed.receiptIDs == ["one"] && !changed.remoteChanged)
        model.publishGalleryChanges()
        precondition(model.galleryRevision == 1 && model.galleryChanges.isEmpty)
        model.galleryChanges.remoteChanged = true
        model.publishGalleryChanges()
        let remote = model.galleryChanges.take()
        precondition(model.galleryRevision == 2 && remote.remoteChanged && !remote.hasReceipts)
        model.reconcileCachedCount(5)
        precondition(model.galleryRevision == 3 && model.galleryChanges.take().reloadReceipts)
        print("Gallery updates: read-only, repeated IDs, NAS-only and external count changes passed")
    }

    @MainActor static func receiverStatusTransitions() async throws {
        let model = UploadModel()
        let primary = model.queueEndpoint
        let client = try NASClient(endpoint: primary, token: CredentialStore.loadToken())
        let alternate = try NASClient(endpoint: "https://nas.local", token: client.token, canonicalEndpoint: primary)
        let generation = model.queueGeneration
        NASClient.probes = []
        NASClient.answers = ["A", "dns", "A", "cancelled", "A"]
        _ = try await model.fetchReceiverStatus(alternate)
        precondition(model.activeEndpoint == alternate.base.absoluteString && model.serverStatus?.targetId == "A")
        do {
            _ = try await model.fetchReceiverStatus(alternate)
            preconditionFailure("A DNS failure must not leave the previous success on screen")
        } catch let failure as URLError { precondition(failure.code == .cannotFindHost) }
        precondition(model.activeEndpoint == nil && model.serverStatus == nil && !model.checkingStatus)
        precondition(model.statusError?.contains("DNS") == true)

        _ = try await model.fetchReceiverStatus(client)
        precondition(model.statusError == nil && model.activeEndpoint == primary && model.serverStatus?.targetId == "A")
        do {
            _ = try await model.fetchReceiverStatus(client)
            preconditionFailure("Expected a cancelled connection attempt")
        } catch let failure as URLError { precondition(failure.code == .cancelled) }
        model.receiverFailed(CancellationError(), endpoint: primary, generation: generation)
        model.receiverFailed(URLError(.dnsLookupFailed), endpoint: "https://other.invalid", generation: generation)
        precondition(!model.checkingStatus && model.serverStatus != nil && model.statusError == nil)

        // A failing verify batch comes after a successful status check.
        model.receiverFailed(URLError(.dnsLookupFailed), endpoint: primary, generation: generation)
        precondition(model.activeEndpoint == nil && model.serverStatus == nil && model.statusError?.contains("DNS") == true)
        model.queueGeneration = UUID()
        model.receiverConnected(alternate, status: ServerStatus(targetId: "old"), generation: generation)
        precondition(model.serverStatus == nil && model.statusError != nil)
        _ = try await model.fetchReceiverStatus(client)
        model.receiverFailed(URLError(.cannotFindHost), endpoint: primary, generation: generation)
        precondition(model.activeEndpoint == primary && model.serverStatus?.targetId == "A" && model.statusError == nil)
        let other = try NASClient(endpoint: "https://other.invalid", token: client.token)
        do {
            _ = try await model.fetchReceiverStatus(other)
            preconditionFailure("A different pairing must be rejected before any probe")
        } catch TransferError.changedTarget {}
        precondition(NASClient.probes.count == 5 && !model.checkingStatus && model.statusError == nil)
        print("Receiver DNS failure, cancellation, recovery, verify failure and stale pairing checks passed")
    }

    @MainActor static func receiverFailover(_ plan: BackupPlanSettings) async throws {
        let primary = plan.endpoint, lan = "https://nas.local"
        let client = try NASClient(endpoint: primary, token: CredentialStore.loadToken())
        let automation = TransferAutomation()
        automation.rules.alternateEndpoints[primary] = lan
        NASClient.probes = []
        NASClient.answers = ["A"]
        _ = try await NASClient.resolve(primary: primary, alternate: automation.rules.verifiedAlternates[primary], token: client.token)
        precondition(NASClient.probes == [primary])
        for other in ["B", "different-server", "unstable"] {
            NASClient.answers = ["A", other]
            do {
                _ = try await client.verifyAlternate(lan)
                preconditionFailure("An unverified secondary must not be saved")
            } catch TransferError.changedTarget {}
        }
        NASClient.probes = []
        NASClient.answers = ["unstable"]
        do {
            _ = try await client.verifyAlternate(lan)
            preconditionFailure("The primary must identify the server and target first")
        } catch TransferError.changedTarget {}
        precondition(NASClient.probes == [primary])
        NASClient.probes = []
        NASClient.answers = ["A", "A"]
        let route = try await client.verifyAlternate(lan)
        precondition(NASClient.probes == [primary, lan] && route.scope == plan.scope)
        NASClient.probes = []
        NASClient.answers = ["A"]
        let stale = VerifiedAlternate(endpoint: lan, scope: "previous-target")
        _ = try await NASClient.resolve(primary: primary, alternate: stale, token: client.token, expectedScope: plan.scope)
        precondition(NASClient.probes == [primary])
        for (rejection, code) in [("unauthorized", 401), ("forbidden", 403)] {
            NASClient.answers = [rejection, "offline"]
            do {
                _ = try await NASClient.resolve(primary: primary, alternate: route, token: client.token)
                preconditionFailure("Offline fallback hid a rejected credential")
            } catch TransferError.rejected(let actual) { precondition(actual == code) }
        }
        for wrong in ["B", "different-server", "offline", "unauthorized", "forbidden"] {
            NASClient.probes = []
            NASClient.answers = [wrong, "A"]
            let fallback = try await NASClient.resolve(primary: primary, alternate: route, token: client.token)
            precondition(NASClient.probes == [lan, primary] && fallback.client.base.absoluteString == primary)
        }
        automation.rules.automatic = plan
        automation.rules.verifiedAlternates[primary] = route
        let model = automation.work
        model.mode = "paused"
        PHAsset.visible = ["photo": PHAsset(localIdentifier: "photo")]
        NASClient.answers = ["A", "A"]
        _ = await automation.runAutomatic(useBackgroundSession: false)
        precondition(model.useBackgroundSession && model.sessionChoices == [false])
        precondition(model.activeEndpoint == lan && model.queueEndpoint == primary && model.workerTargets == ["photo"])
        let queue = try model.store.loadQueue(endpoint: primary)
        let history = try model.store.history(endpoint: primary)
        let otherQueue = try model.store.loadQueue(endpoint: lan)
        let otherHistory = try model.store.history(endpoint: lan)
        precondition(queue.count == 1 && queue.first?.scope == plan.scope && history.count == 1)
        precondition(otherQueue.isEmpty && otherHistory.isEmpty)
        print("Receiver identity, rejected stale routes and canonical SQLite queue/history passed")
    }

    @MainActor static func main() async throws {
        precondition(UploadModel.isTemporary(TransferError.expiredUploadTicket))
        precondition(!UploadModel.isTemporary(TransferError.rejected(401)))
        galleryUpdates()
        try await receiverStatusTransitions()
        try await singleBackup()
        try selection()
        let endpoint = CredentialStore.loadEndpoint()
        let scope = TransferScope(endpoint: endpoint, serverId: "S", targetId: "A").key
        let plan = BackupPlanSettings(identity: "test-plan", endpoint: endpoint, scope: scope, allLibrary: true)
        try await cancellationAndProgress(plan)
        try await manualBinding(plan)
        try await resumedAlbum(plan)
        try await interruptedDispatch(plan)
        try await receiverFailover(plan)
        try await verifiedOperations(plan)
        let app = UIApplication.shared
        for mode in ["cancel","expire","longBackoff","recover"] {
            let automation = TransferAutomation()
            automation.rules.automatic = plan
            PHAsset.visible = ["photo": PHAsset(localIdentifier: "photo")]
            NASClient.answers = ["offline","A","A"]
            if mode == "longBackoff" { automation.retryAttempt = 1 }
            app.applicationState = .active
            let before = app.grants
            automation.enqueueAutomatic(delay: 0)
            await automation.deferred?.value
            precondition(app.active.count == (mode == "longBackoff" ? 0 : 1))
            precondition(automation.retryAttempt == (mode == "longBackoff" ? 2 : 1))
            app.applicationState = .background
            if mode == "expire" {
                app.active.values.first?()
                precondition(app.active.isEmpty)
            }
            if mode != "recover" { automation.deferred?.cancel() }
            await automation.deferred?.value
            precondition(app.active.isEmpty && app.grants == before + 1)
            precondition(automation.work.workerTargets == (mode == "recover" ? ["photo"] : []))
        }
        let blocked = TransferAutomation()
        blocked.rules.automatic = plan
        blocked.networkBlock = "wifiDenied"
        NASClient.answers = ["A","A"]
        let before = app.grants
        blocked.enqueueAutomatic(delay: 0)
        await blocked.deferred?.value
        precondition(NASClient.answers.count == 2 && blocked.holdReason == "wifiDenied")
        blocked.networkBlock = nil
        blocked.enqueueAutomatic(delay: 0)
        await blocked.deferred?.value
        precondition(blocked.work.workerTargets == ["photo"] && app.grants == before && app.active.isEmpty)
        app.applicationState = .active
        print("Wi-Fi denial and recovery, background retry, cancellation, expiry and long backoff passed")
        for mode in ["normal","failing","interrupted","paused","wrongTarget","targetChanged","manual","suspended"] {
            let automation = TransferAutomation()
            let work = automation.work
            automation.rules.automatic = plan
            PHAsset.visible = ["photo": PHAsset(localIdentifier: "photo")]
            NASClient.answers = mode == "wrongTarget" ? ["B"] : mode == "targetChanged" ? ["A","B"] : ["A","A"]
            if mode == "manual" {
                work.queue.append(QueueEntry(target: AssetUploadTarget(id: "manual", albumName: nil), label: "manual", state: .paused))
            }
            if mode == "suspended" { automation.rules.suspended = true }
            work.mode = mode
            let success = await automation.runAutomatic()
            if ["wrongTarget","targetChanged","manual","suspended"].contains(mode) {
                precondition(!success && work.workerTargets.isEmpty)
                continue
            }
            precondition(work.workerTargets == ["photo"] && success == (mode == "normal"))
            precondition(work.sessionChoices == [true])
            if mode == "normal" { continue }
            precondition(work.queue.first?.automaticID == plan.identity && work.queue.first?.target.omitHidden == true)
            work.mode = "normal"
            PHAsset.visible["new"] = PHAsset(localIdentifier: "new")
            NASClient.answers = ["A","A"]
            let done = await automation.runAutomatic()
            if mode == "interrupted" {
                precondition(done && work.workerTargets == ["photo","photo","new"] && work.queue.isEmpty)
            } else {
                let state: QueueState = mode == "paused" ? .paused : .failed
                precondition(!done && work.workerTargets == ["photo","new"])
                precondition(work.queue.count == 1 && work.queue.first?.state == state && work.queue.first?.id == "photo")
                let restored = try work.store.loadQueue(endpoint: endpoint)
                precondition(restored.count == 1 && restored.first?.state == state && restored.first?.automaticID == plan.identity)
                precondition(automation.problem?.contains("已检查新增照片") == true)
            }
        }
        print("Plan binding, waiting recovery, failed/paused retention, new photos, user suspension and manual queue isolation passed")
    }
}

extension TransferFixtures {
    @MainActor static func cancellationAndProgress(_ plan: BackupPlanSettings) async throws {
        let app = UIApplication.shared
        app.applicationState = .background
        var expired = 0
        var activity: ChunkUploadActivity?
        activity = ChunkUploadActivity(name: "manual", allowBackground: true) {
            precondition(app.active.isEmpty)
            expired += 1
            activity = nil
        }
        precondition(activity != nil && app.active.count == 1)
        app.active.values.first?()
        precondition(activity == nil && expired == 1 && app.active.isEmpty)
        app.expireImmediately = true
        let immediate = ChunkUploadActivity(name: "instant", allowBackground: true) { expired += 1 }
        immediate.end()
        precondition(expired == 2 && app.active.isEmpty)
        app.expireImmediately = false
        app.applicationState = .active

        let auto = TransferAutomation()
        auto.rules.automatic = plan
        PHAsset.visible = ["photo": PHAsset(localIdentifier: "photo")]
        NASClient.answers = ["A", "A"]
        NASClient.duringProbe = { app.active.values.first?() }
        auto.enqueueAutomatic(delay: 0)
        await auto.deferred?.value
        NASClient.duringProbe = nil
        precondition(app.active.isEmpty && auto.work.workerTargets.isEmpty && auto.work.queue.isEmpty)
        precondition(!auto.autoRunning && auto.automaticJob == nil)

        let work = UploadModel()
        work.mode = "discardWaiting"
        work.transferRules.receiverScopes[plan.endpoint] = plan.scope
        let client = try NASClient(endpoint: plan.endpoint, token: CredentialStore.loadToken())
        let selected = ["one", "two"].map { AssetUploadTarget(id: $0, albumName: nil) }
        NASClient.answers = ["A"]
        await work.run(targets: selected, client: client)
        precondition(work.workerTargets == ["one"] && work.queue.isEmpty)
        precondition(work.progressDone == 1 && work.progressTotal == 1 && work.history.first?.completed == true)
        precondition(work.activeBatchIDs.isEmpty)

        let store = work.store
        let row = QueueEntry(target: selected[0], label: "untouched")
        try store.saveQueue([row], endpoint: plan.endpoint)
        let (started, markStarted) = AsyncStream<Void>.makeStream()
        let proceed = DispatchSemaphore(value: 0)
        let attempt = Task {
            try await TransferPreparation.perform {
                markStarted.yield()
                precondition(proceed.wait(timeout: .now() + 5) == .success)
                try store.saveQueue([], endpoint: plan.endpoint)
            }
        }
        for await _ in started { break }
        attempt.cancel()
        proceed.signal()
        do { try await attempt.value; preconditionFailure("cancelled enqueue was committed") }
        catch is CancellationError {}
        let saved = try store.loadQueue(endpoint: plan.endpoint)
        precondition(saved.map(\.id) == ["one"])
        print("Background expiry, mid-run discard and cancelled queue replacement passed")
    }

    // loadQueue deliberately converts active to waiting on restart. Inspect
    // the saved state before that recovery step can hide a stranded worker.
    static func persistedWaitingCount(_ url: URL) -> Int {
        var db: OpaquePointer?
        precondition(sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK)
        defer { sqlite3_close(db) }
        var query: OpaquePointer?
        let sql = "SELECT count(*) FROM queue WHERE json_extract(payload, '$.state') = 'waiting'"
        precondition(sqlite3_prepare_v2(db, sql, -1, &query, nil) == SQLITE_OK)
        defer { sqlite3_finalize(query) }
        precondition(sqlite3_step(query) == SQLITE_ROW)
        return Int(sqlite3_column_int(query, 0))
    }

    @MainActor static func interruptedDispatch(_ original: BackupPlanSettings) async throws {
        var plan = original
        plan.allLibrary = false
        plan.albumIDs = ["family"]
        let client = try NASClient(endpoint: plan.endpoint, token: CredentialStore.loadToken())
        for mode in ["thermalDispatch", "thermalWorker", "pauseReconnect", "legacyWrite", "legacyReconnect"] {
            let automation = TransferAutomation()
            automation.rules.automatic = plan
            let work = automation.work
            work.mode = mode
            let ids = ["one", "two", "three"]
            PHAsset.visible = Dictionary(uniqueKeysWithValues: ids.map {
                ($0, PHAsset(albums: ["family"], localIdentifier: $0))
            })
            let rows = ids.map { QueueEntry(target: AssetUploadTarget(id: $0, albumName: nil), label: $0,
                                            scope: plan.scope, automaticID: plan.identity) }
            try work.store.saveQueue(rows, endpoint: plan.endpoint)
            work.queue = IndexedUploadQueue(rows)
            NASClient.answers = ["A", mode == "legacyWrite" ? "legacy-write" : "A",
                                 mode == "legacyReconnect" ? "legacy-write" : "A"]
            let completed = await automation.runAutomatic()
            precondition(!completed && work.paused && !work.running && work.workers.isEmpty, mode)
            precondition(work.queue.count(.active) == 0 && work.queue.count(.failed) == 0, mode)
            precondition(persistedWaitingCount(work.storeURL) == work.queue.count(.waiting), mode)
            let stored = try work.store.loadQueue(endpoint: plan.endpoint)
            precondition(stored.map(\.id) == work.queue.map(\.id), mode)
            if mode == "pauseReconnect" {
                precondition(work.workerTargets == ["one", "three"] && stored.count == 1)
                precondition(stored[0].state == .paused && stored[0].reason != nil && work.canTogglePause(stored[0]))
                work.togglePause("two")
                NASClient.answers = ["A"]
                await work.run(targets: [], client: client, resume: true)
                precondition(work.queue.states["two"] == .paused && work.workerTargets == ["one", "three"])
                PHAsset.visible["two"]?.albums = ["family"]
                work.togglePause("two")
            } else {
                precondition(work.workerTargets == (mode == "legacyReconnect" ? ["one"] : []), mode)
                precondition(work.queue.count(.waiting) == ids.count - work.workerTargets.count, mode)
                precondition(stored.allSatisfy { $0.state == .waiting && $0.scope == plan.scope }, mode)
                if mode == "thermalWorker" {
                    precondition(work.queue.first?.forceReverify == true && stored.first?.forceReverify == true)
                }
            }
            work.mode = "normal"
            NASClient.answers = ["A", "A"]
            if mode == "thermalDispatch" || mode == "legacyWrite" {
                await work.run(targets: [], client: client, resume: true)
            } else {
                // Completed assets are already in the receipt cache in production.
                // Keep only pending assets visible to this synthetic scan.
                PHAsset.visible = PHAsset.visible.filter { work.queue.position(of: $0.key) != nil }
                let resumed = await automation.runAutomatic()
                precondition(resumed, mode)
            }
            precondition(work.workerTargets.sorted() == ids.sorted() && work.queue.isEmpty, mode)
        }
        print("Thermal admission, active recovery, paused album removal and write binding on reconnect passed")
    }

    @MainActor static func manualBinding(_ plan: BackupPlanSettings) async throws {
        let client = try NASClient(endpoint: plan.endpoint, token: CredentialStore.loadToken())
        let selected = [AssetUploadTarget(id: "one", albumName: nil)]
        for source in ["paired", "plan", "secondary", "preflight", "legacy"] {
            let work = UploadModel()
            work.transferRules.endpoints = [plan.endpoint]
            switch source {
            case "paired": work.transferRules.receiverScopes[plan.endpoint] = plan.scope
            case "plan": work.transferRules.automatic = plan
            case "secondary":
                work.transferRules.verifiedAlternates[plan.endpoint] = VerifiedAlternate(endpoint: "https://nas.local", scope: plan.scope)
            case "preflight":
                // A first successful preflight pins its identity even if an intervening
                // connection failure subsequently clears serverStatus.
                work.transferRules.endpoints = []
                NASClient.answers = ["A", "dns"]
                _ = try await work.fetchReceiverStatus(client)
                do { _ = try await work.fetchReceiverStatus(client); preconditionFailure("expected DNS error") }
                catch let error as URLError { precondition(error.code == .cannotFindHost) }
                precondition(work.serverStatus == nil && work.transferRules.receiverScopes[plan.endpoint] == plan.scope)
            default: break
            }
            NASClient.answers = ["B"]
            await work.run(targets: selected, client: client)
            precondition(work.workerTargets.isEmpty && work.serverStatus == nil, source)
            if source == "legacy" {
                precondition(work.queue.isEmpty && NASClient.answers == ["B"])
                work.transferRules.receiverScopes[plan.endpoint] = plan.scope
                NASClient.answers = ["A"]
                await work.run(targets: selected, client: client)
            } else {
                let stored = try work.store.loadQueue(endpoint: plan.endpoint)
                precondition(stored.count == 1 && stored.first?.scope == plan.scope && stored.first?.state == .waiting)
                for changed in ["different-server", "unstable"] {
                    NASClient.answers = [changed]
                    await work.run(targets: [], client: client, resume: true)
                    precondition(work.workerTargets.isEmpty && work.queue.first?.scope == plan.scope)
                }
                NASClient.answers = ["A"]
                await work.run(targets: [], client: client, resume: true)
            }
            precondition(work.workerTargets == ["one"] && work.queue.isEmpty, source)
        }
        let unbound = UploadModel()
        unbound.transferRules.receiverScopes[plan.endpoint] = plan.scope
        let old = QueueEntry(target: selected[0], label: "legacy")
        unbound.queue.append(old)
        try unbound.store.saveQueue([old], endpoint: plan.endpoint)
        NASClient.answers = ["A"]
        await unbound.run(targets: [], client: client, resume: true)
        let retained = try unbound.store.loadQueue(endpoint: plan.endpoint)
        precondition(unbound.workerTargets.isEmpty && NASClient.answers == ["A"])
        precondition(retained.count == 1 && retained[0].scope == nil && retained[0].state == .waiting)
        print("Manual upload rejects changed receiver, target and missing identity across preflight, reconnect and queue restore")
    }

    @MainActor static func resumedAlbum(_ original: BackupPlanSettings) async throws {
        var plan = original
        plan.allLibrary = false
        plan.albumIDs = ["family"]
        plan.omitScreenshots = true
        let client = try NASClient(endpoint: plan.endpoint, token: CredentialStore.loadToken())
        for mode in ["resume", "retry", "automatic", "reconnect", "disabled"] {
            let automation = TransferAutomation()
            let work = automation.work
            automation.rules.automatic = plan
            automation.rules.receiverScopes[plan.endpoint] = plan.scope
            work.mode = mode
            PHAsset.visible = [
                "one": PHAsset(albums: ["family"], localIdentifier: "one"),
                "two": PHAsset(albums: mode == "reconnect" ? ["family"] : ["private"], localIdentifier: "two"),
                "screen": PHAsset(albums: ["family"], localIdentifier: "screen", mediaSubtypes: [.photoScreenshot])
            ]
            let ids = mode == "reconnect" ? ["one", "two"] : ["one", "two", "screen"]
            let rows = ids.map { QueueEntry(target: AssetUploadTarget(id: $0, albumName: nil), label: $0,
                                            state: mode == "retry" ? .failed : .waiting, scope: plan.scope,
                                            automaticID: plan.identity) }
            try work.store.saveQueue(rows, endpoint: plan.endpoint)
            work.queue = IndexedUploadQueue(try work.store.loadQueue(endpoint: plan.endpoint))
            NASClient.answers = ["A", "A", "A"]
            if mode == "automatic" || mode == "reconnect" {
                if mode == "automatic" { PHAsset.visible["three"] = PHAsset(albums: ["family"], localIdentifier: "three") }
                let done = await automation.runAutomatic()
                precondition(!done)
            } else if mode == "retry" {
                work.retryFailed(client: client)
                await work.activeTask?.value
            } else {
                if mode == "disabled" { automation.rules.automatic = BackupPlanSettings() }
                work.resume(client: client)
                await work.activeTask?.value
            }
            let expected: [String] = mode == "disabled" ? [] : mode == "automatic" ? ["one", "three"] : ["one"]
            precondition(work.workerTargets == expected, mode)
            let stored = try work.store.loadQueue(endpoint: plan.endpoint)
            precondition(stored.map(\.id) == ids.filter { !expected.contains($0) }, mode)
            precondition(stored.allSatisfy { $0.state == .paused && $0.automaticID == plan.identity && $0.reason != nil }, mode)
        }
        print("Automatic album membership and exclusions rechecked on retry, manual/automatic resume and reconnect")
    }
}

extension TransferFixtures {
    @MainActor static func verifiedOperations(_ plan: BackupPlanSettings) async throws {
        let automation = TransferAutomation()
        let primary = plan.endpoint, alternate = "https://secondary.invalid", token = CredentialStore.loadToken()
        NASClient.probes = []
        do {
            _ = try await automation.resolveReceiver(endpoint: primary, token: token)
            preconditionFailure("Missing pairing must block the probe")
        } catch TransferError.pairingRequired {}
        automation.rules.receiverScopes[primary] = plan.scope
        automation.rules.verifiedAlternates[primary] = VerifiedAlternate(endpoint: alternate, scope: plan.scope)
        for (credential, scope) in [("stale", plan.scope), (token, "other")] {
            do {
                _ = try await automation.resolveReceiver(endpoint: primary, token: credential, scope: scope)
                preconditionFailure("Changed scope or credentials must block the probe")
            } catch TransferError.changedTarget {}
        }
        precondition(NASClient.probes.isEmpty)
        NASClient.answers = ["offline", "A"]
        let fallback = try await automation.resolveReceiver(endpoint: primary, token: token, scope: plan.scope)
        precondition(NASClient.probes == [primary, alternate])
        precondition(fallback.client.base.absoluteString == alternate && fallback.client.canonicalEndpoint == primary)
        precondition(fallback.client.scope(for: fallback.status).key == plan.scope)
        precondition(automation.work.activeEndpoint == alternate)
        NASClient.answers = ["A"]
        let home = try await automation.resolveReceiver(endpoint: primary, token: token, scope: plan.scope)
        precondition(home.client.base.absoluteString == primary && automation.work.activeEndpoint == primary)
        for target in ["B", "different-server", "unstable"] {
            NASClient.answers = ["offline", target]
            do {
                _ = try await automation.resolveReceiver(endpoint: primary, token: token, scope: plan.scope)
                preconditionFailure("An alternate cannot replace the paired receiver or target")
            } catch TransferError.changedTarget {}
        }
        NASClient.answers = ["A"]
        NASClient.duringProbe = { automation.work.queueGeneration = UUID() }
        defer { NASClient.duringProbe = nil }
        do {
            _ = try await automation.resolveReceiver(endpoint: primary, token: token, scope: plan.scope)
            preconditionFailure("A re-pair during a probe must invalidate the result")
        } catch TransferError.changedTarget {}
        print("Paired backup operations: offline fallback, primary recovery, stale credentials and receiver changes passed")
    }
}
