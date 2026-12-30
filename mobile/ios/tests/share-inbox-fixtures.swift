import Foundation
import UniformTypeIdentifiers
@MainActor final class TransferAutomation {
    var pendingShares:[URL]=[]
    var shareBusy=false,autoRunning=false
    var work=UploadModel()
    func publish(force:Bool){}
}
enum TransferError: Error {case unsupported,wrongReceipt,changedAsset,changedTarget}
enum TransferSnapshot {
    static let inbox:URL?=URL.temporaryDirectory.appending(path:"synthetic-only-" + UUID().uuidString)
    static func insert(_ name:String) throws{
        let folder=inbox!.appending(path:UUID().uuidString)
        try FileManager.default.createDirectory(at:folder,withIntermediateDirectories:true)
        try Data("synthetic bytes".utf8).write(to:folder.appending(path:name))
    }
}
struct UploadModel {
    struct GalleryChanges { var remoteChanged = false }
    var running=false,preflighting=false,preparingQueue=false
    var useBackgroundSession = false
    var message=""
    var galleryChanges = GalleryChanges()
    var publishedCount = 0
    mutating func publishGalleryChanges() {
        if galleryChanges.remoteChanged {
            publishedCount += 1
            galleryChanges.remoteChanged = false
        }
    }
    static func hash(_ file:URL,role:String,filename:String)throws->String {filename}
}
struct State {let exportEnabled:Bool?=true;let chunkedUploadSupported:Bool?=false;let maxResourceBytes:Int64?=nil;let chunkSizeBytes:Int?=nil}
struct Verdict {let complete=true}
struct Reply {let ingestStatus="imported"}
@MainActor final class NASClient {
    let didStart:()throws->Void
    var items=[String]()
    var target = "target"
    var failure = false
    func scope(for status: State) -> (stable: Bool, key: String) { (true, target) }
    init(_ f:@escaping ()throws->Void){didStart=f}
    func fetchStatus() async throws->State {try didStart();return State()}
    func verify(_ parts:[String])async throws->Verdict{Verdict()}
    func uploadSmart(_ part:String,file:URL,stageDir:URL,useBackground:Bool,supportsChunked:Bool,preferredChunkSize:Int?=nil)async throws {throw TransferError.unsupported}
    func commitItem(filename:String,albumName:String,mtimeMs:Int64?,parts:[String])async throws->Reply{
        if failure { throw TransferError.unsupported }
        items.append(filename)
        return Reply()
    }
}
@main struct ShareInboxFixtures {
    @MainActor static func main() async throws {
        let model = TransferAutomation()
        defer { try? FileManager.default.removeItem(at: TransferSnapshot.inbox!) }
        for n in 1...6 { try TransferSnapshot.insert("photo\(n).jpg") }
        model.refreshShares()
        let approved = model.pendingShares
        var inserted = false
        let client = NASClient {
            if !inserted {
                inserted = true
                try TransferSnapshot.insert("later.jpg")
                model.refreshShares()
            }
        }
        let frozen = try await model.prepareShares(approved, client: client)
        precondition(model.pendingShares.count == 7 && frozen.copies.count == 6)
        var progressLog = [(Int, Int, String)]()
        await model.sendShares(frozen) { done, total, name in
            progressLog.append((done, total, name))
        }
        precondition(progressLog.count == 7 && progressLog.first?.0 == 0 && progressLog.first?.1 == 6 && progressLog.last?.0 == 6)
        precondition(client.items == approved.map(\.lastPathComponent))
        precondition(model.work.publishedCount == 1)
        precondition(model.pendingShares.map(\.lastPathComponent) == ["later.jpg"])
        try TransferSnapshot.insert("skipped.jpg")
        model.refreshShares()
        let selection = try await model.prepareShares([model.pendingShares[0]], client: client)
        client.target = "other"
        await model.sendShares(selection)
        precondition(client.items.count == 6 && model.pendingShares.count == 2)
        client.target = "target"
        client.failure = true
        await model.sendShares(selection)
        precondition(client.items.count == 6 && model.pendingShares.count == 2)
        client.failure = false
        await model.sendShares(selection)
        precondition(client.items.last == "later.jpg" && model.pendingShares.map(\.lastPathComponent) == ["skipped.jpg"])
        let remaining = try ShareCopy(model.pendingShares[0])
        try Data("different".utf8).write(to: remaining.id, options: .atomic)
        model.discardShare(remaining)
        precondition(model.pendingShares.count == 1)
        let unrelated = TransferSnapshot.inbox!.deletingLastPathComponent().appending(path: UUID().uuidString)
        try Data([7]).write(to: unrelated)
        defer { try? FileManager.default.removeItem(at: unrelated) }
        precondition((try? ShareCopy(unrelated)) == nil)
        try TransferSnapshot.insert("extra-a.jpg")
        try TransferSnapshot.insert("extra-b.jpg")
        model.refreshShares()
        let batchCopies = try model.pendingShares.map(ShareCopy.init)
        precondition(batchCopies.count == 3)
        let removedCount = model.discardShares(batchCopies)
        precondition(removedCount == 3 && model.pendingShares.isEmpty && FileManager.default.fileExists(atPath: unrelated.path))
        print("Share inbox: frozen six of seven, progress, target changes, retry and batch copy-only discard passed")
    }
}
