import Photos
import UniformTypeIdentifiers

let plain = [(PHAssetResourceType.photo,UTType.heic)]
precondition(resourcePlan(media:.image,live:false,resources:plain)?.first?.1=="photo")
precondition(resourcePlan(media:.image,live:false,resources:plain + [(.fullSizePhoto,.jpeg),(.adjustmentData,.data)]) == nil)
precondition(resourcePlan(media:.image,live:false,resources:plain + [(.alternatePhoto,.rawImage)]) == nil)
precondition(resourcePlan(media:.image,live:false,resources:[(.photo,.rawImage)]) == nil)
precondition(resourcePlan(media:.image,live:false,resources:[(.photo,.gif)]) == nil)
let live = [(PHAssetResourceType.pairedVideo,UTType.quickTimeMovie),(.photo,.heic)]
precondition(resourcePlan(media:.image,live:true,resources:live)?.map(\.0)==[1,0])
precondition(resourcePlan(media:.image,live:true,resources:plain)==nil)
precondition(resourcePlan(media:.image,live:true,resources:live + [(.adjustmentData,.data)])==nil)
precondition(resourcePlan(media:.video,live:false,resources:[(.video,.mpeg4Movie)])?.first?.1=="video")
precondition(resourcePlan(media:.video,live:false,resources:[(.video,.mpeg4Movie),(.fullSizeVideo,.mpeg4Movie)])==nil)
// Extended backupResourcePlan: unedited exact sets allow cleanup; edited/RAW/GIF allow backup ONLY (cleanupAllowed == false)
let exactPhoto = backupResourcePlan(media:.image,live:false,resources:plain)
precondition(exactPhoto?.cleanupAllowed == true && exactPhoto?.entries.map(\.role) == ["photo"])
let editedPhoto = backupResourcePlan(media:.image,live:false,resources:plain + [(.fullSizePhoto,.jpeg),(.adjustmentData,.data)])
precondition(editedPhoto?.cleanupAllowed == false && editedPhoto?.entries.map(\.role) == ["photo","adjusted-photo","adjustment-data"])
// An adjustment envelope may coexist with ordinary adjustment data. Never drop
// the extra resource or treat it as a second copy of the same backup role.
do {
    typealias Resource = (type: PHAssetResourceType, content: UTType)
    let identifier = "com.apple.photos.apple-adjustment-envelope"
    guard let kind = PHAssetResourceType(rawValue: 16) else { preconditionFailure("Cannot represent the additional resource") }
    let envelope: Resource = (kind, UTType(identifier) ?? UTType(importedAs: identifier, conformingTo: .data))
    let originals: [Resource] = [(.photo, .heic), (.fullSizePhoto, .jpeg), (.adjustmentData, .data)]
    var reasons = Set<String>()
    var accepted = 0
    for flags: PHAssetMediaSubtype in [[], .photoDepthEffect] {
        for first in originals.indices {
            let others = originals.indices.filter { $0 != first }
            for order in [others, Array(others.reversed())] {
                let edited = [originals[first]] + order.map { originals[$0] }
                let plan = try checkedBackupResourcePlan(media: .image, live: false, resources: edited, subtypes: flags)
                precondition(!plan.cleanupAllowed && Set(plan.entries.map(\.role)) == ["photo", "adjusted-photo", "adjustment-data"])
                for position in 0...edited.count {
                    var resources = edited
                    resources.insert(envelope, at: position)
                    precondition(resourcePlan(media: .image, live: false, resources: resources) == nil)
                    let complete = try checkedBackupResourcePlan(media: .image, live: false, resources: resources, subtypes: flags)
                    precondition(complete == backupResourcePlan(media: .image, live: false, resources: resources))
                    precondition(!complete.cleanupAllowed && complete.entries.map(\.role) == ["photo","adjusted-photo","adjustment-data","sidecar"])
                    precondition(complete.entries.map { resources[$0.index].type.rawValue } == [1, 5, 7, 16])
                    accepted += 1
                    // Keep the same rejection coverage for a different format with the same raw type.
                    resources[position] = (kind, .data)
                    precondition(backupResourcePlan(media: .image, live: false, resources: resources) == nil)
                    do {
                        _ = try checkedBackupResourcePlan(media: .image, live: false, resources: resources, subtypes: flags)
                        preconditionFailure("An unrepresented resource must block the whole asset")
                    } catch {
                        precondition(error == .unrecognized(type: 16, format: UTType.data.identifier, media: .image,
                                                          subtypes: flags, inventory: resources.map(\.type.rawValue)))
                        precondition(error.reason.contains(UTType.data.identifier) && error.reason.contains("1 + 5 + 7 + 16"))
                        reasons.insert(error.reason)
                    }
                }
            }
        }
    }
    precondition(accepted == 48 && reasons.count == 2)
    guard let unknown = PHAssetResourceType(rawValue: 17) else { preconditionFailure() }
    let invalid: [[Resource]] = [
        [originals[0], envelope], [originals[0], originals[1], envelope], [originals[0], originals[2], envelope],
        [originals[1], originals[2], envelope], originals + [envelope, envelope], originals + [(unknown, envelope.content)],
        originals + [envelope, (.audio, .audio)], originals + [envelope, originals[2]]
    ]
    for resources in invalid {
        precondition(backupResourcePlan(media: .image, live: false, resources: resources) == nil)
        precondition(resourcePlan(media: .image, live: false, resources: resources) == nil)
    }
    precondition(backupResourcePlan(media: .video, live: false, resources: [(.video, .movie), envelope]) == nil)
    precondition(backupResourcePlan(media: .image, live: true, resources: originals + [(.pairedVideo, .movie), envelope]) == nil)
    print("Adjustment envelope: 48 four-part plans, 12 controls, 48 wrong formats and 10 invalid sets passed")
}
let rawPlusJpg = backupResourcePlan(media:.image,live:false,resources:plain + [(.alternatePhoto,.rawImage)])
precondition(rawPlusJpg?.cleanupAllowed == false && rawPlusJpg?.entries.map(\.role) == ["photo","raw-photo"])
let pureRaw = backupResourcePlan(media:.image,live:false,resources:[(.photo,.rawImage)])
precondition(pureRaw?.cleanupAllowed == false && pureRaw?.entries.map(\.role) == ["photo"])
let gifPhoto = backupResourcePlan(media:.image,live:false,resources:[(.photo,.gif)])
precondition(gifPhoto?.cleanupAllowed == false && gifPhoto?.entries.map(\.role) == ["photo"])
let editedLive = backupResourcePlan(media:.image,live:true,resources:live + [(.fullSizePhoto,.heic),(.fullSizePairedVideo,.quickTimeMovie),(.adjustmentData,.data)])
precondition(editedLive?.cleanupAllowed == false && editedLive?.entries.count == 5)
let brokenLive = backupResourcePlan(media:.image,live:true,resources:plain)
precondition(brokenLive == nil)
let editedVideo = backupResourcePlan(media:.video,live:false,resources:[(.video,.mpeg4Movie),(.fullSizeVideo,.mpeg4Movie),(.adjustmentData,.data)])
precondition(editedVideo?.cleanupAllowed == false && editedVideo?.entries.map(\.role) == ["video","adjusted-video","adjustment-data"])
let allLive = live + [(.fullSizePhoto, .heic), (.fullSizePairedVideo, .quickTimeMovie), (.adjustmentData, .data),
                      (.adjustmentBasePhoto, .jpeg), (.adjustmentBasePairedVideo, .quickTimeMovie)]
let completeLive = backupResourcePlan(media: .image, live: true, resources: allLive)
precondition(completeLive?.cleanupAllowed == false && completeLive?.entries.map(\.index).sorted() == Array(0..<7))
precondition(completeLive?.entries.suffix(2).map(\.role) == ["adjustment-base-photo", "adjustment-base-paired-video"])
let allStill = plain + [(.fullSizePhoto, .jpeg), (.adjustmentData, .data), (.adjustmentBasePhoto, .jpeg)]
let allMovie = [(PHAssetResourceType.video, UTType.mpeg4Movie), (.fullSizeVideo, .quickTimeMovie),
                (.adjustmentData, .data), (.adjustmentBaseVideo, .quickTimeMovie)]
for (type, items, base) in [(PHAssetMediaType.video, allMovie, "adjustment-base-video"), (.image, allStill, "adjustment-base-photo")] {
    let complete = backupResourcePlan(media: type, live: false, resources: items)
    precondition(complete?.entries.count == 4 && complete?.entries.last?.role == base && complete?.cleanupAllowed == false)
}
precondition(backupResourcePlan(media: .image, live: true, resources: allLive + [(.alternatePhoto, .rawImage)])?.entries.count == 8)
precondition(backupResourcePlan(media: .image, live: false, resources: plain + [(.audio, .audio)]) == nil)
precondition(backupResourcePlan(media: .image, live: false, resources: allStill + [(.adjustmentData, .data)]) == nil)
precondition(backupResourcePlan(media: .image, live: true, resources: allLive + [(.alternatePhoto, .rawImage), (.audio, .audio)]) == nil)
print("Complete resource inventory: edited photo 4/4, movie 4/4, Live 7/7, Live+RAW 8/8, unsupported sets blocked")
// Pairing string parser checks
let parsedUrl = parsePairingString("lumina://transfer?endpoint=https%3A%2F%2Fnas.local%3A18370&token=0123456789abcdef0123456789abcdef")
precondition(parsedUrl?.endpoint == "https://nas.local:18370" && parsedUrl?.token.count == 32)
let parsedJson = parsePairingString("{\"endpoint\":\"https://nas.home\",\"token\":\"0123456789abcdef0123456789abcdef\"}")
precondition(parsedJson?.endpoint == "https://nas.home")
precondition(parsePairingString("lumina://transfer?endpoint=http://insecure.local&token=0123456789abcdef0123456789abcdef") == nil)
print("21 synthetic PhotoKit resource-policy & pairing cases passed")
let galleryLink = "https://photos.test/?section=folderAlbum&libraryId=7&folderPath=Summer"
let galleryToken = String(repeating: "A", count: 48)
let transferPair = "lumina://transfer?endpoint=https%3A%2F%2Fnas.test&token=\(galleryToken)&gallery=https%3A%2F%2Fphotos.test%2F%3Fsection%3DfolderAlbum%26libraryId%3D7%26folderPath%3DSummer"
precondition(parsePairingString(transferPair)?.gallery == galleryLink)
precondition(parsePairingString("{\"endpoint\":\"https://nas.test\",\"token\":\"\(galleryToken)\",\"gallery\":\"\(galleryLink)\"}")?.gallery == galleryLink)
print("2 gallery pairing checks passed")
var receiver = ReceiverDraft(primary: "https://old.test", token: "old", web: "https://old.test/gallery",
                             alternate: "https://old.local")
receiver = parsePairingString(transferPair)!.receiverDraft
precondition(receiver.primary == "https://nas.test" && receiver.token == galleryToken && receiver.web == galleryLink)
precondition(TransferRules.preferredEndpoints(primary: receiver.primary, alternate: receiver.alternate) == ["https://nas.test"])
receiver.alternate = "https://nas.local"
receiver = parsedJson!.receiverDraft
precondition(receiver.primary == "https://nas.home" && receiver.alternate.isEmpty && receiver.web.isEmpty)
print("URL and JSON pairing replace the old receiver without probing its secondary address")
