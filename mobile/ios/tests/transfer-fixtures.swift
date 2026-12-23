import Foundation

// Only the plan, queue, status check, scheduler, and dispatch are under test.
// All external effects and the body of the transfer worker are replaced by fakes.
enum MediaKindFilter:String {case all}
enum DateRangeFilter:String {case all}
enum TransferError:Error { case changedTarget, permission, inaccessibleAsset, changedAsset }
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
    var active = [Int: () -> Void]()
    func beginBackgroundTask(withName: String, expirationHandler: @escaping () -> Void) -> UIBackgroundTaskIdentifier {
        grants += 1
        active[grants] = expirationHandler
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
}
struct NASClient:Sendable {
    static func isRetryable(_ error:Error)->Bool {false}
    var base:URL
    init(endpoint:String,token:String)throws {base=URL(string:endpoint)!}
    @MainActor static var answers:[String]=[]
    @MainActor func fetchStatus() async throws-> ServerStatus {
        guard let first=Self.answers.first else {throw TransferError.changedTarget}
        Self.answers.removeFirst()
        if first == "offline" { throw URLError(.networkConnectionLost) }
        return ServerStatus(targetId:first)
    }
    func scope(for status: ServerStatus) -> TransferScope {
        TransferScope(endpoint: base.absoluteString, serverId: status.serverId, targetId: status.targetId)
    }
}
struct VerificationHub: Sendable {let client:NASClient; let enabled:Bool}

@MainActor final class UploadModel {
    var wifiAvailable=true,networkGeneration=0,confirmedCount=0,transientFailure=false
    func refreshReceipts(client:NASClient,limitedTo:Set<String>) async {}
    var message="",queueEndpoint=CredentialStore.loadEndpoint()
    var running=false,preflighting=false,preparingQueue=false,paused=false,restoreFailed=false
    var queueGeneration=UUID(), checkingStatus=false
    var activeTask:Task<Void,Never>?
    var workers=[String:Task<Void,Never>]()
    var queue=ArraySlice<QueueEntry>()
    var history=[TransferHistory]()
    var failures=[String]()
    var results=[Receipt]()
    var failedReceiptIDs=Set<String>()
    var resultIndexes=[String:Int]()
    var runID=UUID()
    var progressDone=0,progressTotal=0,skippedRemoteCount=0,skippedCacheCount=0,uploadedItemCount=0
    var loadedHistoryOffset=0,cachedCount=0,libraryGeneration=0,transferConcurrency=1,width=1
    var uploadedBytes:Int64=0,bytesPerSecond:Double=0
    var speedSample:(Date,Int64)=(Date(),0)
    var keepScreenAwake=false,incrementalOnly=false,allowICloudDownload=false
    var iCloudDownloadProgress:Double?
    var serverStatus:ServerStatus?
    var statusError:String?
    var authStatus=Auth.authorized
    var libraryQueue=[String:QueueState]()
    var lastSuccess:Date?
    var workerTargets=[String]()
    var mode="normal"
    let store=TransferStore(url:URL(fileURLWithPath: CommandLine.arguments[1]).appending(path:"review-queue-"+UUID().uuidString+".sqlite"))
    func restore(endpoint:String){preconditionFailure("unexpected endpoint")}
    func updateFailures(){failures=queue.filter{$0.state == .failed}.map(\.id)}
    nonisolated static func includingAlbums(_ items:[AssetUploadTarget])->[AssetUploadTarget]{items}
    nonisolated static func fetchAllLibraryAssetIDs(kind:MediaKindFilter,dateRange:DateRangeFilter,includeHidden:Bool)->[String]{PHAsset.visible.keys.sorted()}
    nonisolated static func fetchAssetTargets(forAlbumIDs:[String],kind:MediaKindFilter,dateRange:DateRangeFilter,includeHidden:Bool)->[AssetUploadTarget]{[]}
    func process(_ item:QueueEntry,client:NASClient,hub:VerificationHub,scope:TransferScope,status:ServerStatus)async {
        precondition(item.scope == scope.key && status.targetId == "A")
        workerTargets.append(item.id)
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
            queue.removeAll(where:{$0.id==item.id})
        }
        progressDone+=1
    }
}
@MainActor final class TransferAutomation {
    let work=UploadModel()
    var rules=TransferRules()
    var userPreparing=false,autoRunning=false,shareBusy=false,interrupted=false
    var connection=""
    var holdReason:String?,problem:String?
    var retryAttempt=0
    var waitingForIdle = false
    var automaticActivity: ChunkUploadActivity?
    var deferred: Task<Void,Never>?
    var networkBlock: String?
    func conditionsChanged(){}
    var policyTimer:Task<Void,Never>?
    func checkNetwork(automatic:Bool)async->String?{networkBlock}
}
final class PHFetchOptions { var includeHiddenAssets = false; var includeAllBurstAssets = false }
enum MediaSubtype:Hashable { case photoLive,photoScreenshot,videoScreenRecording }
struct FetchResult {
    let values:[PHAsset]
    var firstObject:PHAsset? {values.first}
    func enumerateObjects(_ apply:(PHAsset,Int,Int) -> Void) {
        for (i,v) in values.enumerated() {apply(v,i,0)}
    }
}
struct PHAsset:Sendable {
    nonisolated(unsafe) static var visible:[String:PHAsset] = [:]
    let localIdentifier:String
    var modificationDate: Date?
    var isHidden=false
    var mediaSubtypes=Set<MediaSubtype>()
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

    @MainActor static func main() async throws {
        try await singleBackup()
        try selection()
        let endpoint = CredentialStore.loadEndpoint()
        let scope = TransferScope(endpoint: endpoint, serverId: "S", targetId: "A").key
        let plan = BackupPlanSettings(identity: "test-plan", endpoint: endpoint, scope: scope, allLibrary: true)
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
