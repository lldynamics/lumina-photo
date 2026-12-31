import Foundation
import XCTest
@testable import LuminaCore

final class TagSpaceTests: XCTestCase {
    private let shared = MediaTag(id: 3, path: "Trip", space: .shared)
    private let personal = MediaTag(id: 4, path: "Trip", space: .personal)
    private let protected = MediaTag(id: 5, path: "Trip", space: .protected)

    private func payload(_ edit: MediaTagEdit?, remove: Bool = false) throws -> [String: Any] {
        let body = try GalleryAPI.MetadataBatch.tag(XCTUnwrap(edit), mediaIds: [11, 12],
                                                    remove: remove, pages: ["checked"])
        let object = try JSONSerialization.jsonObject(with: JSONEncoder().encode(body))
        let json = try XCTUnwrap(object as? [String: Any])
        XCTAssertEqual(json["action"] as? String, remove ? "removeTag" : "addTag")
        XCTAssertEqual(json["expectedEditPages"] as? [String], ["checked"])
        XCTAssertEqual(json["requireAll"] as? Bool, true)
        return json
    }

    func testLegacyCatalogKeepsPathOnlyAndRejectsPrivateWrites() throws {
        let data = Data(#"{"tags":[{"id":3,"path":"Trip"}]}"#.utf8)
        let catalog = try JSONDecoder().decode(MediaTagCatalog.self, from: data).checked()
        let tag = try XCTUnwrap(catalog.tags.first)
        XCTAssertEqual(tag.visibility, .shared)
        XCTAssertFalse(catalog.supportsSpaces)
        XCTAssertEqual(catalog.endpoint, "tags")
        XCTAssertNil(try catalog.createSpace(.shared))
        XCTAssertThrowsError(try catalog.createSpace(.personal))
        XCTAssertThrowsError(try catalog.edit(path: "Trip", space: .personal, selected: nil))
        XCTAssertThrowsError(try catalog.edit(path: "Trip", space: .personal, selected: personal))
        XCTAssertEqual(tag.album(spaces: false).filter, ["tagPath": "Trip"])
        let body = try payload(catalog.edit(path: "Trip", space: .shared, selected: tag))
        XCTAssertEqual(body["tagPath"] as? String, "Trip")
        XCTAssertNil(body["tagId"])
        XCTAssertNil(body["expectedTagPath"])
    }

    func testSamePathSelectionAndRemovalBindIdentityWithoutLegacyFallback() throws {
        let tags = [shared, personal, protected]
        let catalog = try MediaTagCatalog(tags: tags, tagSpacesSupported: true).checked()
        XCTAssertEqual(catalog.endpoint, "tags/spaces")
        XCTAssertEqual(Set(tags.map(\.displayName)).count, 3)
        for tag in tags {
            XCTAssertEqual(tag.album(spaces: true).filter, ["tagId": String(tag.id), "matchNone": "1", "requireTagId": "1"])
            let edit = try catalog.edit(path: tag.path, space: tag.visibility, selected: tag)
            for remove in [true, false] {
                let body = try payload(edit, remove: remove)
                XCTAssertEqual(body["tagId"] as? Int, tag.id)
                XCTAssertEqual(body["expectedTagPath"] as? String, "Trip")
                XCTAssertNil(body["tagPath"])
            }
        }
        XCTAssertThrowsError(try catalog.edit(path: "Trip", space: .personal, selected: shared))
        XCTAssertThrowsError(try catalog.edit(path: "Renamed", space: .personal, selected: personal))
        XCTAssertThrowsError(try catalog.edit(path: "Trip", space: .protected, selected: nil))
        XCTAssertThrowsError(try MediaTagCatalog(tags: [personal]).checked())
        XCTAssertThrowsError(try MediaTagCatalog(tags: [personal, personal], tagSpacesSupported: true).checked())
    }

    func testDuplicateSharedNamesAreIdentifiableButNeverGuessed() throws {
        let another = MediaTag(id: 6, path: shared.path, space: .shared)
        let catalog = try MediaTagCatalog(tags: [shared, personal, another], tagSpacesSupported: true).checked()
        XCTAssertEqual(Set(catalog.tags.map(\.displayName)).count, 3)
        XCTAssertTrue(catalog.tags[0].displayName.hasSuffix("#3"))
        XCTAssertFalse(catalog.tags[1].displayName.hasSuffix("#4"))
        XCTAssertTrue(catalog.tags[2].displayName.hasSuffix("#6"))
        XCTAssertThrowsError(try catalog.edit(path: "Trip", space: .shared, selected: nil))
        let edit = try catalog.edit(path: "Trip", space: .shared, selected: catalog.tags[2])
        XCTAssertEqual(try payload(edit)["tagId"] as? Int, 6)
    }

    func testExcludedPhotoTagNeverBecomesAReusableCatalogEntry() throws {
        let catalog = MediaTagCatalog(tags: [shared], tagSpacesSupported: true)
        XCTAssertEqual(catalog.detailRemovals([shared, protected]), [protected])
        XCTAssertEqual(catalog.detailRemovals([]), [])
        XCTAssertThrowsError(try catalog.edit(path: protected.path, space: .protected, selected: protected))
        XCTAssertThrowsError(try catalog.validate(protected))
        let removal = try payload(.identified(protected), remove: true)
        XCTAssertEqual(removal["tagId"] as? Int, protected.id)
        XCTAssertNil(removal["tagPath"])
        XCTAssertEqual(MediaTagCatalog(tags: []).detailRemovals([protected]), [])
    }

    func testTagIdRequiresFailClosedLegacyFilterOnEachPage() {
        let filter = personal.album(spaces: true).filter
        let page = GalleryPage(ids: [11, 12], filter: filter)
        XCTAssertEqual(page.filter["matchNone"], "1")
        XCTAssertEqual(page.filter["requireTagId"], "1")
        XCTAssertEqual(page.filter["tagId"], String(personal.id))
        XCTAssertEqual(page.newer.filter, filter)
        XCTAssertNil(page.filter["tagPath"])
        XCTAssertEqual(MediaTag(id: 0, path: "Trip").query(spaces: true), ["matchNone": "1"])
    }

    func testTypedPersonalRequiresMatchingCreationBeforeBatch() throws {
        let catalog = MediaTagCatalog(tags: [shared], tagSpacesSupported: true)
        XCTAssertEqual(try catalog.createSpace(.personal), .personal)
        XCTAssertNil(try catalog.edit(path: "Trip", space: .personal, selected: nil))
        XCTAssertThrowsError(try catalog.created(path: "Trip", space: .personal))
        var fresh = MediaTagCatalog(tags: [shared, personal], tagSpacesSupported: true, id: shared.id)
        XCTAssertThrowsError(try fresh.created(path: "Trip", space: .personal))
        fresh.id = personal.id
        XCTAssertEqual(try fresh.created(path: "Trip", space: .personal), personal)
        let body = try payload(fresh.edit(path: "Trip", space: .personal, selected: nil))
        XCTAssertEqual(body["tagId"] as? Int, personal.id)
        XCTAssertNil(body["tagPath"])
        let newShared = try payload(fresh.edit(path: "Beach", space: .shared, selected: nil))
        XCTAssertEqual(newShared["tagPath"] as? String, "Beach")
        XCTAssertNil(newShared["tagId"])
    }

    func testPrivateTagsNeverBecomeWallTitlesOrPersistentSmartRules() {
        for tag in [personal, protected] {
            XCTAssertNil(tag.album(spaces: true).wallAlbum)
            XCTAssertEqual(tag.query(spaces: false), ["matchNone": "1"])
            let remote = RemoteRules.Album(id: 9, name: "Filter", itemCount: 0, filter: ["tagId": .integer(tag.id)])
            XCTAssertEqual(remote.query, ["matchNone": "1"])
        }
        XCTAssertNotNil(shared.album(spaces: true).wallAlbum)
    }

    func testScopedDeletionKeepsVersionOnSeparateRoute() throws {
        let session = GallerySession(origin: try XCTUnwrap(URL(string: "https://nas.example.com")), displayName: "Demo",
                                     cookie: "test=1", proof: "test", expires: .distantFuture, scope: UUID(), role: "member")
        let target = NASCollectionDeletion(kind: .tag, id: personal.id, title: personal.path,
                                           api: GalleryAPI(session: session), tagSpace: .personal)
        let preview = NASCollectionDeletion.Preview(id: personal.id, title: personal.path, childCount: 0,
                                                    mediaCount: 1, shareCount: 0, version: String(repeating: "a1", count: 32))
        let request = try target.checkedRequest(preview)
        XCTAssertEqual(request.url?.path, "/api/tags/spaces/4")
        XCTAssertEqual(request.url?.query, "expectedVersion=\(preview.version)")
    }
}
