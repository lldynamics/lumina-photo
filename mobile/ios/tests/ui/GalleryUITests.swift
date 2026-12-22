import XCTest

final class GalleryUITests: XCTestCase {
    @MainActor private func verifyIsolated(_ app: XCUIApplication) throws {
        XCTAssertFalse(app.staticTexts["测试包已有照片访问设置，停止测试"].exists)
    }

    @MainActor private func run(_ argument: String, perform: (XCUIApplication) throws -> Void) throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages","(zh-Hans)","-AppleLocale","zh_CN",argument]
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

    @MainActor func testRootAndBackup() throws {
        try run("-RealRoot") { app in
            XCTAssertTrue(app.navigationBars["照片"].waitForExistence(timeout: 10))
            let pad = app.frame.width > 600
            for (key,title) in [("albums","相册"),("discover","探索"),("account","我的")] {
                let entry = pad ? app.descendants(matching: .any)["sidebar." + key].firstMatch : app.tabBars.buttons[title].firstMatch
                tap(entry,app)
                XCTAssertTrue(app.navigationBars[title].waitForExistence(timeout: 6),title)
            }
            tap(app.buttons["account.backup"].firstMatch, app)
            XCTAssertTrue(app.navigationBars["备份"].waitForExistence(timeout: 7))
            tap(app.buttons["备份功能"].firstMatch,app)
            tap(app.buttons["任务与回执"].firstMatch,app)
            XCTAssertTrue(app.navigationBars["任务"].waitForExistence(timeout: 5))
            tap(app.buttons["backup.home"].firstMatch,app)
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
