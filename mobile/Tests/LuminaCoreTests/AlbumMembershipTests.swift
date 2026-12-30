import Foundation
import XCTest
@testable import LuminaCore

final class AlbumMembershipTests: XCTestCase {
    private func item(_ id: Int) -> GalleryItem {
        let photo = RemotePhoto(id: id, filename: "sample-\(id).jpg", mediaType: "photo", takenAtTs: 0,
                                fileSize: 123, mtimeMs: nil, hasLivePhoto: false, isFavorite: false,
                                durationMs: nil, locationName: nil, contentKey: nil, isMissing: false)
        return GalleryItem(local: nil, remote: photo)
    }

    private let direct = GalleryPage(ids: [1, 2, 3], filter: ["albumId": "11", "includeSubAlbums": "0"])

    func testParentRemovalSkipsChildOnlyItemsAndKeepsEditOrder() throws {
        let mixed = try DirectAlbumMembers(selected: [item(3), item(8), item(1)], direct: direct)
        XCTAssertEqual(mixed.photos.map(\.id), [3, 1])
        XCTAssertEqual(mixed.skipped, 1)
        let inherited = try DirectAlbumMembers(selected: [item(8)], direct: direct)
        XCTAssertTrue(inherited.photos.isEmpty)
        XCTAssertEqual(inherited.skipped, 1)
    }

    func testNoRemovalFromRecursiveOrAmbiguousSelections() {
        let recursive = GalleryPage(ids: [1, 8], filter: ["albumId": "11"])
        XCTAssertThrowsError(try DirectAlbumMembers(selected: [item(8)], direct: recursive))
        XCTAssertThrowsError(try DirectAlbumMembers(selected: [item(1), item(1)], direct: direct))
        XCTAssertThrowsError(try DirectAlbumMembers(selected: [GalleryItem(local: nil, remote: nil)], direct: direct))
    }

    private let version = String(repeating: "a1", count: 32)
    private func request(_ kind: NASCollectionDeletion.Kind, role: String = "member") throws -> NASCollectionDeletion {
        let session = GallerySession(origin: try XCTUnwrap(URL(string: "https://nas.example.com")), displayName: "Demo",
                                     cookie: "test=1", proof: "test", expires: .distantFuture, scope: UUID(), role: role)
        return NASCollectionDeletion(kind: kind, id: 11, title: "Trip", api: GalleryAPI(session: session))
    }

    func testCheckedCascadeRequestUsesExactServerVersion() throws {
        for kind in [NASCollectionDeletion.Kind.album, .tag] {
            let target = try request(kind)
            let scope = NASCollectionDeletion.Preview(id: 11, title: "Trip", childCount: 4,
                                                      mediaCount: 8, shareCount: kind == .album ? 2 : 0, version: version)
            let deletion = try target.checkedRequest(scope)
            XCTAssertEqual(deletion.httpMethod, "DELETE")
            XCTAssertEqual(deletion.url?.path, "/api/\(kind.rawValue)/11")
            XCTAssertEqual(deletion.url?.query, "expectedVersion=\(version)")
            XCTAssertThrowsError(try request(kind, role: "viewer").checkedRequest(scope))
        }
    }

    func testCheckedCascadeRejectsChangedOrInvalidPreviews() throws {
        let tag = try request(.tag)
        typealias Preview = NASCollectionDeletion.Preview
        for preview in [
            Preview(id: 12, title: "Trip", childCount: 0, mediaCount: 0, shareCount: 0, version: version),
            Preview(id: 11, title: "New", childCount: 0, mediaCount: 0, shareCount: 0, version: version),
            Preview(id: 11, title: "Trip", childCount: -1, mediaCount: 0, shareCount: 0, version: version),
            Preview(id: 11, title: "Trip", childCount: 0, mediaCount: 0, shareCount: 1, version: version),
            Preview(id: 11, title: "Trip", childCount: 0, mediaCount: 0, shareCount: 0, version: "")
        ] {
            XCTAssertThrowsError(try tag.checkedRequest(preview))
        }
    }
}
