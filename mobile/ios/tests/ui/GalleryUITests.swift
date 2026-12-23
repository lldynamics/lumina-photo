import XCTest

final class GalleryUITests: XCTestCase {
    @MainActor private func verifyIsolated(_ app: XCUIApplication) throws {
        XCTAssertFalse(app.staticTexts["测试包已有照片访问设置，停止测试"].exists)
    }

    @MainActor private func run(_ argument: String, options: [String] = [], perform: (XCUIApplication) throws -> Void) throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages","(zh-Hans)","-AppleLocale","zh_CN",argument] + options
        app.launchEnvironment["LUMINA_FIXTURE_SCOPE"] = UUID().uuidString
        app.launch()
        defer { app.terminate() }
        try verifyIsolated(app)
        try perform(app)
    }

    // Only use this in the synthetic gallery. Keep the app content in the
    // test bundle for visual review on a phone and at large Dynamic Type.
    @MainActor private func captureFixture(_ title: String, in app: XCUIApplication) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = title
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    @MainActor private func tap(_ item: XCUIElement, _ app: XCUIApplication) {
        guard item.waitForExistence(timeout: 7) else {
            print(String(app.debugDescription.prefix(6000)))
            return XCTFail("Missing \(item)")
        }
        item.tap()
    }

    // A SwiftUI List only exposes its loaded rows to XCTest. On an iPad at
    // the largest accessibility size the footer may also cover the next row.
    @MainActor private func reveal(_ item: XCUIElement, _ app: XCUIApplication, towardTop: Bool = false,
                                   above footer: XCUIElement? = nil) {
        for _ in 0..<5 {
            if item.exists && (item.isHittable || !item.isEnabled) {
                if let footer {
                    if item.frame.midY < footer.frame.minY { return }
                } else { return }
            }
            if towardTop { app.swipeDown(velocity: .slow) }
            else { app.swipeUp(velocity: .slow) }
        }
        XCTAssertTrue(item.waitForExistence(timeout: 3), String(app.debugDescription.prefix(6000)))
        if let footer { XCTAssertLessThan(item.frame.midY, footer.frame.minY) }
    }

    // SwiftUI exposes the entire labeled row as a switch. In a List its
    // center is the label, while the actual switch is at the trailing edge.
    @MainActor private func enableSync(_ app: XCUIApplication) {
        let toggle = app.switches["triage.sync"].firstMatch
        XCTAssertTrue(toggle.waitForExistence(timeout: 7))
        XCTAssertEqual(toggle.value as? String, "0")
        XCTAssertFalse(app.buttons["triage.pull"].exists)
        let control = toggle.switches.firstMatch
        if control.exists {
            control.tap()
        } else {
            toggle.coordinate(withNormalizedOffset: CGVector(dx: 1, dy: 0.5))
                .withOffset(CGVector(dx: -min(36, toggle.frame.width / 2), dy: 0)).tap()
        }
        let enabled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == '1'"), object: toggle)
        XCTAssertEqual(XCTWaiter.wait(for: [enabled], timeout: 5), .completed)
        XCTAssertEqual(toggle.value as? String, "1")
    }

    @MainActor private func expect(_ item: XCUIElement, label: String) {
        let condition = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == %@",label), object: item)
        XCTAssertEqual(XCTWaiter.wait(for: [condition], timeout: 7), .completed, "Expected \(label), got \(item.label)")
    }

    @MainActor func testSingleBackupStatus() throws {
        try run("-SingleBackup") { app in
            XCTAssertFalse(app.buttons["status.singleBackup"].exists)
            tap(app.buttons["连接备份接收端"], app)
            XCTAssertTrue(app.navigationBars["备份"].waitForExistence(timeout: 7))
        }
        // The fixture has no saved receiver token. Fail before any PhotoKit or network access.
        try run("-SingleBackup", options: ["-lumina.transfer.endpoint.v1", "https://synthetic.invalid"]) { app in
            let backup = app.buttons["status.singleBackup"]
            expect(backup, label: "立即备份这张照片")
            tap(backup, app)
            XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "访问令牌")).firstMatch
                .waitForExistence(timeout: 7))
            XCTAssertFalse(app.navigationBars["任务"].exists)
            tap(app.buttons["打开照片备份"], app)
            XCTAssertTrue(app.navigationBars["备份"].waitForExistence(timeout: 7))
        }
    }

    @MainActor func testLiveControlLeavesImageLongPressFree() throws {
        try run("-LiveViewer") { app in
            let control = app.buttons["viewer.live"].firstMatch
            let requests = app.staticTexts["fixture.liveRequests"]
            expect(control, label: "播放实况")
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.48)).press(forDuration: 0.75)
            expect(control, label: "播放实况")
            expect(requests, label: "0")
            control.press(forDuration: 1.2)
            expect(requests, label: "1")
            expect(control, label: "播放实况")
            tap(control, app)
            expect(control, label: "停止实况")
            expect(requests, label: "2")
            tap(control, app)
            expect(control, label: "播放实况")
            tap(control, app)
            expect(requests, label: "3")
            control.press(forDuration: 0.9)
            expect(control, label: "播放实况")
            expect(requests, label: "3")
            app.swipeLeft()
            XCTAssertTrue(app.staticTexts["2/2"].waitForExistence(timeout: 7))
            XCTAssertFalse(control.exists)
        }
    }

    @MainActor func testNASPhotoHDR() throws {
        try run("-HDRViewer") { app in
            let hdr = app.staticTexts["HDR"].firstMatch
            XCTAssertTrue(hdr.waitForExistence(timeout: 7))
            tap(app.buttons["追加一页"], app)
            XCTAssertTrue(app.staticTexts["1/5"].waitForExistence(timeout: 7))
            XCTAssertTrue(hdr.exists, "Paging must preserve the HDR result for the same original")
            tap(app.buttons["替换原件"], app)
            XCTAssertTrue(app.staticTexts["1/4"].waitForExistence(timeout: 7))
            XCTAssertFalse(hdr.waitForExistence(timeout: 1.5))
            for index in 2...4 {
                app.swipeLeft()
                XCTAssertTrue(app.staticTexts["\(index)/4"].waitForExistence(timeout: 7))
                if index == 3 { XCTAssertTrue(hdr.waitForExistence(timeout: 7)) }
                else { XCTAssertFalse(hdr.waitForExistence(timeout: 1.5)) }
            }
        }
    }

    @MainActor func testLockedSessionRetainsOfflineFiles() throws {
        try run("-Retention") { app in
            expect(app.staticTexts["fixture.retention"], label: "续期、锁定、重启、重验、退出通过")
        }
    }

    @MainActor func testSwitchToExpiringProfileRenewsOfflineFiles() throws {
        try run("-Retention", options: ["-SwitchRetention"]) { app in
            expect(app.staticTexts["fixture.retention"], label: "续期、锁定、重启、重验、退出通过")
        }
    }

    @MainActor func testStudioUndoAndFreeCrop() throws {
        try run("-Studio") { app in
            let commit = app.buttons["studio.commit"].firstMatch
            XCTAssertTrue(commit.waitForExistence(timeout: 10))
            XCTAssertTrue(app.sliders["曝光"].waitForExistence(timeout: 5))
            XCTAssertEqual(app.sliders.count, 1)
            app.sliders["曝光"].adjust(toNormalizedSliderPosition: 0.8)
            tap(app.buttons["studio.undo"].firstMatch, app)
            tap(app.buttons["studio.redo"].firstMatch, app)
            tap(app.buttons["裁剪"].firstMatch, app)
            tap(app.buttons["自由"].firstMatch, app)
            XCTAssertTrue(app.sliders["拉直"].waitForExistence(timeout: 5))
            XCTAssertEqual(app.sliders.count, 1)
            XCTAssertTrue(commit.isEnabled)
        }
    }

    @MainActor func testConnectionFeedback() throws {
        try run("-ConnectionStatus") { app in
            tap(app.buttons["开始验证"], app)
            XCTAssertTrue(app.descendants(matching: .any)["正在验证接收端连接…"].firstMatch.waitForExistence(timeout: 5))
            tap(app.buttons["证书异常"], app)
            let issue = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "证书验证失败")).firstMatch
            XCTAssertTrue(issue.waitForExistence(timeout: 5))
            tap(app.buttons["验证通过"], app)
            XCTAssertTrue(app.staticTexts["已连接 · 独立备份卷在线"].waitForExistence(timeout: 5))
            XCTAssertFalse(issue.exists)
        }
    }

    @MainActor func testNarrowRatingTouchTargets() throws {
        try run("-RatingTargets") { app in
            let clear = app.buttons["清除评分"].firstMatch
            XCTAssertTrue(clear.waitForExistence(timeout: 7))
            let stars = (1...5).map { app.buttons["\($0) 星"].firstMatch }
            // XCTest can report a 132-pixel control as 43.99999999999997 points on a 3x display.
            // Correct only floating-point roundoff, never round a fractional target up to size.
            let shot = try XCTUnwrap(app.screenshot().image.cgImage)
            let scale = (CGFloat(shot.width) / app.frame.width).rounded()
            XCTAssertGreaterThanOrEqual(scale, 1)
            let precision = CGFloat(max(shot.width, shot.height)).ulp * 4
            func pixels(_ points: CGFloat) -> CGFloat {
                let value = points * scale
                return abs(value - value.rounded()) <= precision ? value.rounded() : value
            }
            func pixelFrame(_ frame: CGRect) -> CGRect {
                CGRect(x: pixels(frame.minX), y: pixels(frame.minY),
                       width: pixels(frame.width), height: pixels(frame.height))
            }
            let bounds = pixelFrame(app.frame)
            let frames = (stars + [clear]).map { pixelFrame($0.frame) }
            for (index, frame) in frames.enumerated() {
                XCTAssertGreaterThanOrEqual(frame.width, 44 * scale)
                XCTAssertGreaterThanOrEqual(frame.height, 44 * scale)
                XCTAssertTrue(bounds.contains(frame))
                for prior in frames.prefix(index) {
                    XCTAssertTrue(prior.intersection(frame).isEmpty)
                }
            }
            XCTAssertGreaterThanOrEqual(frames[5].minY, frames[0].maxY)
            for n in [1, 5] {
                tap(stars[n - 1], app)
                expect(app.staticTexts["fixture.rating"], label: "n:\(n)")
            }
            tap(clear, app)
            expect(app.staticTexts["fixture.rating"], label: "n:0")
        }
    }

    @MainActor func testReleasePreviewIsReadOnly() throws {
        try run("-ReleasePreview") { app in
            let marker = app.descendants(matching: .any)["backup.previewOnly"].firstMatch
            XCTAssertTrue(marker.waitForExistence(timeout: 7))
            // On Duo, Label exposes its decorative eye before its text under the same identifier.
            let preview = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "只读预览")).firstMatch
            XCTAssertTrue(preview.waitForExistence(timeout: 7), String(app.debugDescription.suffix(2600)))
            for label in ["删除", "信息", "编辑", "分享", "收藏", "取消收藏", "存到系统相册"] {
                XCTAssertFalse(app.buttons[label].exists, label)
            }
            app.swipeLeft()
            expect(app.staticTexts["fixture.previewPosition"], label: "n:2")
            app.swipeUp()
            XCTAssertFalse(app.buttons["删除"].exists)
            let ready = XCTNSPredicateExpectation(predicate: NSPredicate(format: "hittable == true"), object: preview)
            let settled = XCTWaiter.wait(for: [ready], timeout: 5)
            XCTAssertEqual(settled, .completed, String(app.debugDescription.suffix(2600)))
            XCTAssertTrue(preview.isHittable)
            XCTAssertTrue(app.buttons["完成"].firstMatch.isHittable)
            app.swipeRight()
            expect(app.staticTexts["fixture.previewPosition"], label: "n:1")
            XCTAssertFalse(app.buttons["删除"].exists)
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

    @MainActor func testPlanExportRequiresConfirmation() throws {
        try run("-Plan") { app in
            XCTAssertTrue(app.buttons["movie.restorePlan"].waitForExistence(timeout: 5))
            tap(app.buttons["合成旅行的草稿操作"], app)
            tap(app.buttons["导出编辑方案到文件"], app)
            XCTAssertTrue(app.buttons["选择保存位置"].waitForExistence(timeout: 5))
            XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS '不含照片和配乐'")).firstMatch.exists)
            // Stop at the confirmation. Do not open a real Files provider.
        }
    }

    @MainActor func testAllResultsBeyondVisibleWindow() throws {
        try run("-Range") { app in
            tap(app.buttons["gallery.select"].firstMatch, app)
            tap(app.buttons["gallery.selectionMenu"].firstMatch, app)
            tap(app.buttons["bulk.all"].firstMatch, app)
            XCTAssertTrue(app.navigationBars["跨页选择"].waitForExistence(timeout: 5))
            tap(app.buttons["bulk.preview"].firstMatch, app)
            let accept = app.buttons["bulk.confirm"].firstMatch
            XCTAssertTrue(accept.waitForExistence(timeout: 6))
            let count = accept.label.replacingOccurrences(of: ",", with: "")
            XCTAssertEqual(count, "选择这 1480 项")
            tap(accept,app)
            let selected = app.buttons["gallery.selectionMenu"].firstMatch
            XCTAssertTrue(selected.waitForExistence(timeout: 7))
            XCTAssertEqual(selected.label.replacingOccurrences(of: ",", with: ""), "已选 1480")
            tap(selected, app)
            tap(app.buttons["bulk.triage"], app)
            let countInDeck = app.staticTexts["triage.counter"]
            XCTAssertTrue(countInDeck.waitForExistence(timeout: 7))
            XCTAssertEqual(countInDeck.label.replacingOccurrences(of: ",", with: ""), "1 / 1480")
            tap(app.buttons["关闭"].firstMatch, app)
            tap(app.buttons["gallery.select"].firstMatch, app)
            XCTAssertFalse(accept.exists)
        }
    }

    @MainActor func testNASTriageRating() throws {
        try run("-NASTriage") { app in
            tap(app.buttons["NAS 移目录与评星"].firstMatch, app)
            XCTAssertTrue(app.buttons["移动到文件夹…"].firstMatch.waitForExistence(timeout: 7))
            tap(app.buttons["评 4 星"].firstMatch, app)
            XCTAssertTrue(app.staticTexts["已评 4 星"].firstMatch.waitForExistence(timeout: 7))
        }
    }

    @MainActor func testTriageSkipSwipesAndFinalReview() throws {
        try run("-Triage") { app in
            let card = app.descendants(matching: .any)["triage.card"].firstMatch
            XCTAssertTrue(card.waitForExistence(timeout: 7))
            tap(app.buttons["跳过"], app)
            expect(card, label: "第 2 项，照片")
            tap(app.buttons["撤销"], app)
            expect(card, label: "第 1 项，照片")
            card.swipeLeft()
            expect(card, label: "第 2 项，照片")
            card.swipeUp()
            expect(card, label: "第 3 项，照片")
            card.swipeRight()
            expect(card, label: "第 4 项，照片")
            tap(app.buttons["跳过"], app)
            XCTAssertTrue(app.buttons["应用 1 项收藏"].waitForExistence(timeout: 6))
            tap(app.buttons["撤销上一步"], app)
            expect(card, label: "第 4 项，照片")
            tap(app.buttons["待删"], app)
            let scope = app.buttons["triage.reviewScope"]
            expect(scope, label: "复核删除范围（2 项）")
            tap(app.buttons["triage.review.n:1"], app)
            expect(scope, label: "复核删除范围（1 项）")
            tap(app.buttons["triage.review.n:4"], app)
            XCTAssertFalse(scope.isEnabled)
            tap(app.buttons["关闭"], app)
            XCTAssertTrue(app.buttons["放弃并关闭"].waitForExistence(timeout: 5))
        }
    }

    @MainActor func testTriageResumeWithPreferredAndBatchBoundary() throws {
        try run("-TriageResume") { app in
            tap(app.buttons["进入挑片"], app)
            let card = app.descendants(matching: .any)["triage.card"].firstMatch
            XCTAssertTrue(card.waitForExistence(timeout: 7))
            tap(app.buttons["triage.preferred"], app)
            expect(app.buttons["triage.preferred"], label: "取消首选")
            tap(app.buttons["跳过"], app)
            tap(app.buttons["待删"], app)
            tap(app.buttons["关闭"], app)
            tap(app.buttons["保存进度并关闭"], app)
            XCTAssertTrue(app.buttons["进入挑片"].waitForExistence(timeout: 7))
            app.terminate()
            app.launch()
            tap(app.buttons["进入挑片"], app)
            tap(app.buttons["triage.resume"], app)
            expect(card, label: "第 3 项，照片")
            for _ in 3...20 { tap(app.buttons["跳过"], app) }
            XCTAssertTrue(app.buttons["triage.nextBatch"].waitForExistence(timeout: 7))
            XCTAssertTrue(app.staticTexts["sample-1.jpg"].exists)
            captureFixture("picks-batch", in: app)
            reveal(app.buttons["triage.reviewScope"], app)
            expect(app.buttons["triage.reviewScope"], label: "复核删除范围（1 项）")
            reveal(app.buttons["triage.nextBatch"], app, towardTop: true)
            tap(app.buttons["triage.nextBatch"], app)
            expect(card, label: "第 21 项，照片")
        }
    }

    @MainActor func testTriageHandoffRequiresOptIn() throws {
        try run("-TriageResume") { app in
            tap(app.buttons["进入挑片"], app)
            tap(app.buttons["triage.options"], app)
            tap(app.buttons["跨设备接续"], app)
            enableSync(app)
            let pull = app.buttons["triage.pull"]
            reveal(pull, app)
            captureFixture("picks-sync", in: app)
            tap(pull, app)
            tap(app.buttons["确认接续"], app)
            let card = app.descendants(matching: .any)["triage.card"].firstMatch
            expect(card, label: "第 4 项，照片")
            tap(app.buttons["triage.options"], app)
            tap(app.buttons["查看结果"], app)
            XCTAssertTrue(app.staticTexts["sample-1.jpg"].waitForExistence(timeout: 7))
            reveal(app.buttons["应用 1 项收藏"], app)
            XCTAssertTrue(app.buttons["应用 1 项收藏"].exists)
            reveal(app.buttons["triage.reviewScope"], app)
            expect(app.buttons["triage.reviewScope"], label: "复核删除范围（1 项）")
        }
    }

    @MainActor func testCancelPickChecksPreservesLocalProgress() throws {
        try run("-SlowDraft") { app in
            tap(app.buttons["进入挑片"], app)
            tap(app.buttons["跳过"], app)
            tap(app.buttons["关闭"], app)
            tap(app.buttons["进入挑片"], app)
            tap(app.buttons["triage.resume"], app)
            tap(app.buttons["triage.stopResume"], app)
            XCTAssertTrue(app.buttons["triage.resume"].waitForExistence(timeout: 7))
            tap(app.buttons["triage.options"], app)
            tap(app.buttons["跨设备接续"], app)
            enableSync(app)
            let pull = app.buttons["triage.pull"]
            reveal(pull, app)
            tap(pull, app)
            tap(app.buttons["确认接续"], app)
            tap(app.buttons["triage.stopRead"], app)
            XCTAssertTrue(app.staticTexts["已停止读取，保留本机进度。"].waitForExistence(timeout: 7))
            tap(app.buttons["完成"], app)
            XCTAssertTrue(app.buttons["triage.resume"].waitForExistence(timeout: 7))
            expect(app.descendants(matching: .any)["triage.resumeProgress"].firstMatch, label: "已浏览 1 / 24")
        }
    }

    @MainActor func testEmptyFilterStillOffersHandoff() throws {
        try run("-EmptyHandoff") { app in
            tap(app.buttons["gallery.pickProgress"], app)
            tap(app.buttons["跨设备接续"], app)
            let toggle = app.switches["triage.sync"].firstMatch
            XCTAssertTrue(toggle.waitForExistence(timeout: 7))
            XCTAssertEqual(toggle.value as? String, "0")
            XCTAssertFalse(app.buttons["triage.pull"].exists)
        }
    }

    @MainActor func testTripExcerpt() throws {
        try run("-TripExcerpt") { app in
            tap(app.buttons["trip.excerpt"], app)
            let places = app.textFields["trip.places"]
            XCTAssertTrue(places.waitForExistence(timeout: 7))
            XCTAssertEqual(places.value as? String, "北京")
            captureFixture("trip-range", in: app)
            reveal(app.buttons["trip.search"], app)
            tap(app.buttons["trip.search"], app)
            let save = app.buttons["trip.save"].firstMatch
            XCTAssertTrue(save.waitForExistence(timeout: 7))
            reveal(save, app)
            tap(save, app)
            expect(save, label: "草稿已保存在本机")
        }
    }

    @MainActor func testTripDraftSearchSaveAndReopen() throws {
        try run("-Trip") { app in
            tap(app.buttons["trip.new"], app)
            XCTAssertTrue(app.textFields["trip.places"].waitForExistence(timeout: 7))
            reveal(app.buttons["trip.search"], app)
            tap(app.buttons["trip.search"], app)
            let save = app.buttons["trip.save"].firstMatch
            XCTAssertTrue(save.waitForExistence(timeout: 7))
            reveal(save, app)
            tap(save, app)
            expect(save, label: "草稿已保存在本机")
            tap(app.buttons["关闭"], app)
            tap(app.buttons["trip.resume"], app)
            XCTAssertTrue(save.waitForExistence(timeout: 7))
            expect(save, label: "草稿已保存在本机")
            captureFixture("trip-review", in: app)
            reveal(app.buttons["创建家庭相册…"], app)
            tap(app.buttons["创建家庭相册…"], app)
            tap(app.buttons["创建相册（2 项）"], app)
            XCTAssertTrue(app.buttons["邀请家人并共同选片"].waitForExistence(timeout: 7))
        }
    }

    @MainActor func testSampleRestoreLimitReportAndFailures() throws {
        try run("-SampleRestore") { app in
            let start = app.buttons["sample.start"]
            XCTAssertTrue(start.waitForExistence(timeout: 7))
            XCTAssertFalse(start.isEnabled)
            let footer = app.staticTexts["sample.chosen"]
            XCTAssertTrue(footer.waitForExistence(timeout: 5))
            for i in 1...5 {
                let row = app.buttons["sample.row.r\(i)"]
                reveal(row, app, above: footer)
                tap(row, app)
                XCTAssertTrue(row.isSelected)
                XCTAssertTrue(footer.label.contains("已选 \(i) / 5"))
            }
            let sixth = app.buttons["sample.row.r6"]
            reveal(sixth, app, above: footer)
            XCTAssertTrue(sixth.waitForExistence(timeout: 7))
            XCTAssertFalse(sixth.isEnabled)
            tap(start,app)
            let report = app.staticTexts["sample.summary"]
            XCTAssertTrue(report.waitForExistence(timeout: 7))
            expect(report, label: "通过 4 项 · 失败 1 项 · 未完成 0 项")
            captureFixture("sample-readback", in: app)
            let reason = app.staticTexts.matching(NSPredicate(format: "label CONTAINS '独立副本缺失'")).firstMatch
            reveal(reason, app)
            XCTAssertTrue(reason.exists)
        }
    }

    @MainActor func testSampleCancellationNamesIncompleteItems() throws {
        try run("-SampleCancel") { app in
            let row = app.buttons["sample.row.r1"]
            reveal(row, app)
            tap(row, app)
            tap(app.buttons["sample.start"], app)
            tap(app.buttons["停止抽样"], app)
            expect(app.staticTexts["sample.summary"], label: "通过 0 项 · 失败 0 项 · 未完成 1 项")
            XCTAssertTrue(app.staticTexts["未完成 · 测试 · 合成样本 1 · 已停止抽样"].waitForExistence(timeout: 7))
        }
    }

    @MainActor func testCompareFourAndTwo() throws {
        for count in [4,2] {
            try run("-Compare\(count)") { app in
                let sync = app.buttons["compare.sync"]
                XCTAssertTrue(sync.waitForExistence(timeout: 6))
                let all = app.descendants(matching: .any)
                for index in 0..<count {
                    let item = all["compare.photo.\(index)"].firstMatch
                    XCTAssertTrue(item.waitForExistence(timeout: 4))
                    XCTAssertTrue(app.frame.contains(item.frame) && item.frame.width > 30)
                }
                XCTAssertFalse(all["compare.photo.\(count)"].firstMatch.exists)
                let reset = app.buttons["复位"]
                expect(sync, label: "取消联动")
                XCTAssertTrue(reset.isEnabled)
                tap(sync,app)
                expect(sync, label: "同步缩放")
                XCTAssertFalse(reset.isEnabled)
                tap(sync,app)
                expect(sync, label: "取消联动")
                XCTAssertTrue(reset.isEnabled)
                tap(reset,app)
            }
        }
    }

    @MainActor func testExplicitSearchDraft() throws {
        try run("-SearchDraft") { app in
            let history = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "合成海边")).firstMatch
            XCTAssertTrue(history.waitForExistence(timeout: 10))
            history.tap()
            let submit = app.buttons["explore.submitDraft"]
            XCTAssertTrue(submit.waitForExistence(timeout: 5))
            let done = app.staticTexts["已完成合成查询"]
            XCTAssertFalse(done.waitForExistence(timeout: 1))
            submit.tap()
            XCTAssertTrue(done.waitForExistence(timeout: 10))
            XCTAssertFalse(submit.exists)
        }
    }

    @MainActor func testEditConditions() throws {
        try run("-Conditions") { app in
            tap(app.buttons["修改条件"], app)
            tap(app.buttons["condition.quick.最近3个月"], app)
            tap(app.buttons["condition.apply"], app)
            expect(app.staticTexts["fixture.condition"], label: "最近3个月")
        }
    }

    @MainActor func testOrganizerWithoutAccess() throws {
        try run("-Organize") { app in
            XCTAssertTrue(app.navigationBars["整理工作台"].waitForExistence(timeout: 6))
            XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format:"label CONTAINS '允许访问本机照片'")).firstMatch.exists)
            XCTAssertFalse(app.buttons["删除"].exists)
        }
    }

    @MainActor func testBackupCountsAndFilters() throws {
        try run("-BackupGrid") { app in
            let states = ["等待上传", "上传中", "已暂停", "上传失败", "等待入库", "待独立备份", "已独立备份", "入库或核验失败", "待核验"]
            for (index, state) in states.enumerated() {
                tap(app.buttons["\(state) \(index + 1) 项"], app)
                expect(app.staticTexts["fixture.filtered"], label: "\(state) · \(index + 1)")
            }
        }
    }

    // On Duo the system can present the tab buttons in a vertical rail
    // outside XCUIElementTypeTabBar. iPad's sidebar uses our own identifiers.
    @MainActor private func libraryEntry(_ key: String, _ label: String, in app: XCUIApplication) -> XCUIElement {
        let sidebar = app.descendants(matching: .any)["sidebar." + key].firstMatch
        if sidebar.exists { return sidebar }
        let tab = app.tabBars.buttons[label].firstMatch
        if tab.exists { return tab }
        return app.buttons.matching(NSPredicate(format: "label == %@", label)).firstMatch
    }

    @MainActor func testBackupMenuAndEdgeSwipe() throws {
        try run("-RealRoot") { app in
            XCTAssertTrue(app.navigationBars["照片"].waitForExistence(timeout: 10))
            tap(app.buttons["gallery.tasks"].firstMatch, app)
            XCTAssertTrue(app.buttons["待处理中心"].firstMatch.waitForExistence(timeout: 5))
            tap(app.buttons["照片备份"].firstMatch, app)
            XCTAssertTrue(app.navigationBars["备份"].waitForExistence(timeout: 7))
            let tasks = app.buttons["backup.tasks"].firstMatch
            reveal(tasks, app)
            tap(tasks, app)
            let bar = app.navigationBars["任务"]
            XCTAssertTrue(bar.waitForExistence(timeout: 6))
            // The navigation bar spans the sheet, even on a regular-width iPad.
            let start = bar.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 1))
                .withOffset(CGVector(dx: 2, dy: 120))
            start.press(forDuration: 0.08, thenDragTo: start.withOffset(CGVector(dx: bar.frame.width * 0.8, dy: 0)))
            XCTAssertTrue(app.navigationBars["备份"].waitForExistence(timeout: 6))
        }
    }

    @MainActor func testSpaceEntryWithoutPairing() throws {
        try run("-RealRoot") { app in
            XCTAssertTrue(app.navigationBars["照片"].waitForExistence(timeout: 10))
            tap(libraryEntry("account", "我的", in: app), app)
            let space = app.buttons["空间与释放"].firstMatch
            reveal(space, app)
            tap(space, app)
            XCTAssertTrue(app.navigationBars["空间与释放"].waitForExistence(timeout: 6))
            XCTAssertFalse(app.buttons["space.release"].exists)
            tap(app.buttons["space.configure"].firstMatch, app)
            XCTAssertTrue(app.navigationBars["备份"].waitForExistence(timeout: 7))
        }
    }

    @MainActor func testRootAndBackup() throws {
        try run("-RealRoot") { app in
            XCTAssertTrue(app.navigationBars["照片"].waitForExistence(timeout: 10))
            for (key,title) in [("albums","相册"),("discover","探索"),("account","我的")] {
                tap(libraryEntry(key, title, in: app), app)
                XCTAssertTrue(app.navigationBars[title].waitForExistence(timeout: 6),title)
            }
            tap(app.buttons["account.backup"].firstMatch, app)
            XCTAssertTrue(app.navigationBars["备份"].waitForExistence(timeout: 7))
            reveal(app.buttons["backup.tasks"].firstMatch, app)
            tap(app.buttons["backup.tasks"].firstMatch,app)
            XCTAssertTrue(app.navigationBars["任务"].waitForExistence(timeout: 5))
            // Duo may put Done first in the accessibility hierarchy.
            tap(app.buttons["BackButton"].firstMatch, app)
            XCTAssertTrue(app.navigationBars["备份"].waitForExistence(timeout: 5))
            reveal(app.buttons["backup.settings"].firstMatch, app)
            tap(app.buttons["backup.settings"].firstMatch, app)
            XCTAssertTrue(app.navigationBars["备份设置"].waitForExistence(timeout: 5))
            tap(app.buttons["BackButton"].firstMatch, app)
            XCTAssertTrue(app.navigationBars["备份"].waitForExistence(timeout: 5))
        }
    }

    @MainActor func testCrossYearReturn() throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages","(zh-Hans)","-AppleLocale","zh_CN"]
        app.launch()
        try verifyIsolated(app)
        defer { app.terminate() }
        func capture(_ title: String) {
            let snap = XCTAttachment(screenshot:XCUIScreen.main.screenshot())
            snap.name = title
            snap.lifetime = .keepAlways
            add(snap)
        }
        func press(_ label:String) {
            let control = app.buttons.matching(NSPredicate(format:"label BEGINSWITH %@",label)).firstMatch
            guard control.waitForExistence(timeout:5) else {
                capture("missing-"+label)
                print(String(app.debugDescription.prefix(4600)))
                return XCTFail("Missing button "+label)
            }
            control.tap()
        }
        XCTAssertTrue(app.buttons["2026年12月"].waitForExistence(timeout:12))
        let origin = app.buttons["2026年12月"].frame
        capture("01-start")
        press("2026年12月")
        for _ in 0..<3 { press("上一年") }
        press("3月")
        capture("02-calendar")
        press("浏览2023年3月")
        XCTAssertTrue(app.buttons["返回刚才位置"].waitForExistence(timeout:4))
        Thread.sleep(forTimeInterval:0.36)
        capture("03-jump")
        let rail = app.buttons["跳转到日期"]
        let value = rail.value as? String
        let headerVisible = app.buttons["2023年3月"].isHittable
        let first = app.buttons.matching(identifier:"gallery.tile").matching(NSPredicate(format:"label MATCHES '.*2023[^0-9]+0?3[^0-9]+15([^0-9].*)?'")).firstMatch
        let photoVisible = first.exists && first.isHittable
        if let details = try? first.snapshot() { print("WALL actual photo",details.label,details.frame) }
        print("WALL date and first photo",headerVisible,photoVisible)
        print("WALL jump rail",value ?? "nil")
        app.buttons["返回刚才位置"].tap()
        Thread.sleep(forTimeInterval:0.5)
        capture("04-return")
        continueAfterFailure = true
        XCTAssertTrue(headerVisible)
        XCTAssertTrue(photoVisible)
        XCTAssertEqual(value,"2023年3月")
        print("WALL original",origin,"returned",app.buttons["2026年12月"].frame)
        XCTAssertEqual(origin.minY,app.buttons["2026年12月"].frame.minY,accuracy:2)
        XCTAssertEqual(rail.value as? String,"2026年12月")
        XCTAssertTrue(app.buttons["2026年12月"].isHittable)
        XCTAssertFalse(app.buttons["返回刚才位置"].exists)
    }
}
