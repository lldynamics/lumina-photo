import XCTest

extension GalleryUITests {
    @MainActor func testDiagonalPagingAndVerticalDismiss() throws {
        try run("-SwipeViewer") { app in
            let page = app.staticTexts["fixture.swipe"]
            expect(page, label: "n:1")
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.86, dy: 0.32))
            // A horizontal page turn with enough downward drift to cross the old 105 pt threshold.
            let end = start.withOffset(CGVector(dx: -app.frame.width * 0.70, dy: 128))
            start.press(forDuration: 0.06, thenDragTo: end)
            XCTAssertFalse(app.staticTexts["已关闭灯箱"].exists)
            expect(page, label: "n:2")
            app.swipeDown()
            XCTAssertTrue(app.staticTexts["已关闭灯箱"].waitForExistence(timeout: 5))
        }
    }

    @MainActor private func turnPagesBackAndForth(_ app: XCUIApplication, _ page: XCUIElement) {
        for (forward, next) in [(true, 2), (true, 3), (false, 2), (false, 1)] {
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: forward ? 0.86 : 0.14, dy: 0.32))
            let end = start.withOffset(CGVector(dx: app.frame.width * (forward ? -0.70 : 0.70), dy: 128))
            start.press(forDuration: 0.06, thenDragTo: end)
            XCTAssertFalse(app.staticTexts["已关闭灯箱"].exists)
            expect(page, label: "n:\(next)")
        }
    }

    @MainActor func testDiagonalPagingBothDirections() throws {
        try run("-SwipeViewer") { app in
            let page = app.staticTexts["fixture.swipe"]
            expect(page, label: "n:1")
            captureFixture("swipe-layout", in: app)
            turnPagesBackAndForth(app, page)
        }
    }

    @MainActor func testDiagonalPagingInsidePhoto() throws {
        try run("-SwipeViewer") { app in
            let page = app.staticTexts["fixture.swipe"]
            expect(page, label: "n:1")
            // Stay inside the fitted photo, away from the side margins.
            for (forward, next) in [(true, 2), (false, 1)] {
                let start = app.coordinate(withNormalizedOffset: CGVector(dx: forward ? 0.72 : 0.10, dy: 0.40))
                let end = start.withOffset(CGVector(dx: app.frame.width * (forward ? -0.62 : 0.62), dy: 128))
                start.press(forDuration: 0.06, thenDragTo: end)
                XCTAssertFalse(app.staticTexts["已关闭灯箱"].exists)
                expect(page, label: "n:\(next)")
            }
        }
    }

    @MainActor func testDiagonalPagingWithHiddenTools() throws {
        try run("-SwipeViewer") { app in
            let page = app.staticTexts["fixture.swipe"]
            expect(page, label: "n:1")
            let thumbnail = app.buttons["第 2 项"].firstMatch
            XCTAssertTrue(thumbnail.waitForExistence(timeout: 5))
            // Leave the recognized digit and the Live Text control untouched.
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.11, dy: 0.40)).tap()
            let hidden = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: thumbnail)
            XCTAssertEqual(XCTWaiter.wait(for: [hidden], timeout: 5), .completed)
            turnPagesBackAndForth(app, page)
            XCTAssertFalse(thumbnail.exists)
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.11, dy: 0.40)).tap()
            XCTAssertTrue(thumbnail.waitForExistence(timeout: 5))
        }
    }

    @MainActor func testHeldPageTurnMovesOnce() throws {
        try run("-SwipeViewer") { app in
            let page = app.staticTexts["fixture.swipe"]
            expect(page, label: "n:1")
            for (forward, next) in [(true, 2), (false, 1)] {
                let start = app.coordinate(withNormalizedOffset: CGVector(dx: forward ? 0.74 : 0.08, dy: 0.4))
                let end = start.withOffset(CGVector(dx: app.frame.width * (forward ? -0.66 : 0.66), dy: 110))
                start.press(forDuration: 0.06, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.5)
                XCTAssertFalse(app.staticTexts["已关闭灯箱"].exists)
                expect(page, label: "n:\(next)")
            }
        }
    }

    @MainActor func testSwipeUpOpensPhotoDetails() throws {
        try run("-SwipeViewer") { app in
            expect(app.staticTexts["fixture.swipe"], label: "n:1")
            let file = app.staticTexts["sample-1.jpg"].firstMatch
            XCTAssertFalse(file.exists)
            app.swipeUp()
            XCTAssertTrue(file.waitForExistence(timeout: 5))
        }
    }

    @MainActor func testZoomPanDoesNotDismiss() throws {
        try run("-SwipeViewer") { app in
            let page = app.staticTexts["fixture.swipe"]
            expect(page, label: "n:1")
            app.pinch(withScale: 2.5, velocity: 2)
            let pan = app.coordinate(withNormalizedOffset: CGVector(dx: 0.68, dy: 0.42))
            pan.press(forDuration: 0.06, thenDragTo: pan.withOffset(CGVector(dx: -app.frame.width * 0.54, dy: 20)))
            expect(page, label: "n:1")
            app.swipeDown()
            expect(page, label: "n:1")
            XCTAssertFalse(app.staticTexts["已关闭灯箱"].exists)
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).doubleTap()
            app.swipeDown()
            XCTAssertTrue(app.staticTexts["已关闭灯箱"].waitForExistence(timeout: 5))
        }
    }

    @MainActor func testFilmstripAndViewerDragIndependently() throws {
        try run("-SwipeViewer") { app in
            let page = app.staticTexts["fixture.swipe"]
            expect(page, label: "n:1")
            let thumbnail = app.buttons["第 2 项"].firstMatch
            XCTAssertTrue(thumbnail.waitForExistence(timeout: 5))
            let start = thumbnail.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: -94, dy: 6)))
            expect(page, label: "n:3")
            app.swipeDown()
            XCTAssertTrue(app.staticTexts["已关闭灯箱"].waitForExistence(timeout: 5))
        }
    }

    @MainActor func testPagingBothDirections() throws {
        for forward in [true, false] {
            try run(forward ? "-PageForward" : "-PageBackward") { app in
                let current = app.staticTexts["fixture.viewer"]
                expect(current, label: forward ? "n:512 · 512" : "n:257 · 512")
                if forward { app.swipeLeft() } else { app.swipeRight() }
                expect(current, label: forward ? "n:513 · 512" : "n:256 · 512")
                if forward { app.swipeRight() } else { app.swipeLeft() }
                expect(current, label: forward ? "n:512 · 512" : "n:257 · 512")
            }
        }
    }

    @MainActor func testLongViewerReversesAfterRecentering() throws {
        try run("-PageForward") { app in
            let current = app.staticTexts["fixture.viewer"]
            expect(current, label: "n:512 · 512")
            // Move beyond the re-centering threshold and back through the
            // original page boundary, checking every visible item in order.
            for id in 513...521 {
                app.swipeLeft()
                expect(current, label: "n:\(id) · 512")
            }
            for id in stride(from: 520, through: 511, by: -1) {
                app.swipeRight()
                expect(current, label: "n:\(id) · 512")
            }
        }
    }

    @MainActor func testLongViewerReversesAfterPrepending() throws {
        try run("-PageBackward") { app in
            let current = app.staticTexts["fixture.viewer"]
            expect(current, label: "n:257 · 512")
            for id in stride(from: 256, through: 248, by: -1) {
                app.swipeRight()
                expect(current, label: "n:\(id) · 512")
            }
            for id in 249...258 {
                app.swipeLeft()
                expect(current, label: "n:\(id) · 512")
            }
        }
    }

    @MainActor func testDenseWallStatusTapOpensPhoto() throws {
        try run("-WallFollow", options: ["-gallery.markers", "完整", "-gallery.columns", "6",
                                         "-gallery.tabletInspector", "NO"]) { app in
            let first = app.buttons.matching(identifier: "gallery.tile").firstMatch
            XCTAssertTrue(first.waitForExistence(timeout: 7))
            XCTAssertTrue((first.value as? String)?.contains("已收藏") == true)
            // Hit the center of the 23 pt glyph at the top trailing corner.
            first.coordinate(withNormalizedOffset: CGVector(dx: 1, dy: 0))
                .withOffset(CGVector(dx: -16, dy: 16)).tap()
            XCTAssertTrue(app.staticTexts["1/24"].waitForExistence(timeout: 7))
        }
    }

    @MainActor func testWallFollowsLastViewerItem() throws {
        try run("-WallFollow") { app in
            @MainActor func tile(_ month: Int) -> XCUIElement {
                app.buttons.matching(identifier: "gallery.tile")
                    .matching(NSPredicate(format: "label MATCHES %@", ".*2026[^0-9]+0?\(month)[^0-9]+15([^0-9].*)?")).firstMatch
            }
            tap(tile(12), app)
            // A regular-width iPad selects the tile in the inspector first.
            let pad = app.frame.width > 600
            if pad {
                XCTAssertTrue(app.staticTexts["照片信息"].waitForExistence(timeout: 5))
                XCTAssertTrue(app.staticTexts["sample-1.jpg"].waitForExistence(timeout: 5))
                tap(app.buttons["打开照片"], app)
            }
            // The grid begins with three months. The viewer loads 21 more.
            XCTAssertTrue(app.staticTexts["1/24"].waitForExistence(timeout: 7))
            for i in 2...9 {
                app.swipeLeft()
                XCTAssertTrue(app.staticTexts["\(i)/24"].waitForExistence(timeout: 5))
            }
            tap(app.buttons["完成"].firstMatch, app)
            let april = tile(4)
            XCTAssertTrue(april.waitForExistence(timeout: 6))
            let visible = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hittable == true"), object: april)
            XCTAssertEqual(XCTWaiter.wait(for: [visible], timeout: 5), .completed)
            XCTAssertTrue(app.frame.contains(april.frame))
            if pad {
                XCTAssertTrue(app.staticTexts["sample-9.jpg"].waitForExistence(timeout: 5))
            }
            print("WALL last viewer item", april.label, april.frame)
        }
    }
}
