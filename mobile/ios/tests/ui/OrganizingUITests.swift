import XCTest

extension GalleryUITests {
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
            let rating = app.buttons["评 4 星"].firstMatch
            if !rating.exists || !rating.isHittable {
                // The menu opens above or below its anchor. At accessibility
                // sizes only the first few entries nearest the anchor load.
                let move = app.buttons["移动到文件夹…"].firstMatch
                let clear = app.buttons["清除评分"].firstMatch
                let menu = app.collectionViews.containing(.button, identifier: "移动到文件夹…").firstMatch
                XCTAssertTrue(menu.exists && clear.exists)
                if clear.frame.midY < move.frame.midY { menu.swipeDown(velocity: .slow) }
                else { menu.swipeUp(velocity: .slow) }
            }
            tap(rating, app)
            XCTAssertTrue(app.staticTexts["已评 4 星"].firstMatch.waitForExistence(timeout: 7))
        }
    }

    @MainActor func testTriageSwipeWithoutCachedCover() throws {
        try run("-Triage", options: ["-NoTriageCovers"]) { app in
            let card = app.descendants(matching: .any)["triage.card"].firstMatch
            XCTAssertTrue(card.waitForExistence(timeout: 7))
            tap(app.buttons["跳过"], app)
            expect(card, label: "第 2 项，照片")
            tap(app.buttons["撤销"], app)
            expect(card, label: "第 1 项，照片")
            // Start away from the centered fallback icon and the bottom gradient.
            let start = card.coordinate(withNormalizedOffset: CGVector(dx: 0.75, dy: 0.35))
            start.press(forDuration: 0.06, thenDragTo: start.withOffset(CGVector(dx: -165, dy: 0)))
            expect(card, label: "第 2 项，照片")
            tap(app.buttons["撤销"], app)
            expect(card, label: "第 1 项，照片")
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
            reveal(scope, app)
            expect(scope, label: "复核删除范围（2 项）")
            reveal(app.buttons["triage.review.n:1"], app, towardTop: true)
            tap(app.buttons["triage.review.n:1"], app)
            reveal(scope, app)
            expect(scope, label: "复核删除范围（1 项）")
            reveal(app.buttons["triage.review.n:4"], app, towardTop: true)
            tap(app.buttons["triage.review.n:4"], app)
            reveal(scope, app)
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
}
