import XCTest

final class GalleryUITests: XCTestCase {
    @MainActor private func verifyIsolated(_ app: XCUIApplication) throws {
        XCTAssertFalse(app.staticTexts["测试包已有照片访问设置，停止测试"].exists)
    }

    @MainActor private func run(_ argument: String, options: [String] = [], english: Bool = false,
                                perform: (XCUIApplication) throws -> Void) throws {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-AppleLanguages", english ? "(en)" : "(zh-Hans)",
                               "-AppleLocale", english ? "en_US" : "zh_CN", argument] + options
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
            let issue = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "访问令牌")).firstMatch
            reveal(issue, app)
            XCTAssertTrue(issue.waitForExistence(timeout: 7))
            XCTAssertFalse(app.navigationBars["任务"].exists)
            reveal(app.buttons["打开照片备份"], app)
            tap(app.buttons["打开照片备份"], app)
            XCTAssertTrue(app.navigationBars["备份"].waitForExistence(timeout: 7))
        }
    }

    @MainActor func testLegacySaveAndDownloadDuplicates() throws {
        try run("-DownloadSafety") { app in
            expect(app.staticTexts["fixture.downloadSafety"], label: "旧任务待确认，两种保存分别去重，未请求相册权限")
        }
    }

    @MainActor func testStatusCheckAndOfflineDestinations() throws {
        try run("-StatusDestinations") { app in
            let marker = app.staticTexts["fixture.destinations"].firstMatch
            let check = app.buttons["status.checkOriginal"]
            tap(check, app)
            expect(app.staticTexts["status.checkResult"], label: "已核验 NAS 原件，版本一致。")
            XCTAssertFalse(check.exists)
            let system = app.buttons["status.saveToPhotos"]
            reveal(system, app)
            tap(system, app)
            let prompt = app.alerts["保存原件到系统相册？"]
            XCTAssertTrue(prompt.waitForExistence(timeout: 5))
            XCTAssertTrue(prompt.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "重复项目")).firstMatch.exists)
            tap(prompt.buttons["取消"], app)
            expect(marker, label: "jobs 0 offline 0 permission untouched")
            let offline = app.buttons["status.saveOffline"]
            reveal(offline, app)
            tap(offline, app)
            expect(marker, label: "jobs 1 offline 1 permission untouched")
            XCTAssertFalse(offline.exists)
            XCTAssertTrue(app.descendants(matching: .any)["status.offlineSaved"].firstMatch.waitForExistence(timeout: 5))
            reveal(system, app)
            XCTAssertTrue(system.exists)
        }
    }

    @MainActor func testStatusCheckWithoutNetwork() throws {
        try run("-StatusNetworkFailure") { app in
            tap(app.buttons["status.checkOriginal"], app)
            reveal(app.staticTexts["status.checkResult"], app)
            expect(app.staticTexts["status.checkResult"], label: "未能连接 NAS，原件状态尚未更新。请联网后重试。")
            reveal(app.buttons["status.checkOriginal"], app, towardTop: true)
            XCTAssertTrue(app.buttons["status.checkOriginal"].isEnabled)
            XCTAssertFalse(app.buttons["status.saveOffline"].exists)
            XCTAssertFalse(app.buttons["status.saveToPhotos"].exists)
        }
    }

    @MainActor func testUnverifiedReceiverIsNotUnuploaded() throws {
        try run("-ReceiverUnavailable", options: ["-lumina.transfer.endpoint.v1", "https://synthetic.invalid"]) { app in
            XCTAssertTrue(app.staticTexts["备份状态暂不可用"].waitForExistence(timeout: 7))
            let receiver = app.buttons["status.checkReceiver"]
            reveal(receiver, app)
            XCTAssertTrue(receiver.isEnabled)
            XCTAssertFalse(app.buttons["status.retryReceipts"].exists)
            XCTAssertFalse(app.buttons["status.singleBackup"].exists)
        }
    }

    @MainActor func testReceiptUnavailableIsNotUnuploaded() throws {
        try run("-ReceiptUnavailable") { app in
            XCTAssertTrue(app.staticTexts["备份状态暂不可用"].waitForExistence(timeout: 7))
            let retry = app.buttons["status.retryReceipts"]
            reveal(retry, app)
            XCTAssertTrue(retry.isEnabled)
            XCTAssertFalse(app.buttons["status.singleBackup"].exists)
            XCTAssertFalse(app.buttons["连接备份接收端"].exists)
        }
    }

    @MainActor func testPiPCleanupOnReplacementFailureAndStop() throws {
        try run("-PiPLifecycle") { app in
            expect(app.staticTexts["fixture.pip"], label: "画中画回调收尾通过")
        }
    }

    @MainActor func testEncryptedMovieSeekAndFailure() throws {
        try run("-VaultPlayback") { app in
            let result = app.staticTexts["fixture.vault"]
            let done = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == %@", "跨分块播放与跳转通过"), object: result)
            XCTAssertEqual(XCTWaiter.wait(for: [done], timeout: 45), .completed, result.label)
        }
        try run("-VaultFailure") { app in
            let issue = app.staticTexts["vault.playback.error"]
            XCTAssertTrue(issue.waitForExistence(timeout: 10))
            XCTAssertTrue(issue.label.contains("无法解密或播放视频"))
        }
    }

    @MainActor func testMovieStreamAndResume() throws {
        try run("-MovieStream", options: ["-gallery.download.wifi", "YES"]) { app in
            let counts = app.staticTexts["fixture.movie"]
            expect(counts, label: "0 / 0")
            tap(app.segmentedControls.buttons["1080p"], app)
            XCTAssertTrue(app.staticTexts["movie.buffered"].waitForExistence(timeout: 8))
            let recommendation = app.buttons["建议切换到 720p"]
            XCTAssertTrue(recommendation.waitForExistence(timeout: 15), String(app.debugDescription.prefix(5000)))
            tap(recommendation, app)
            expect(counts, label: "1 / 0")
            tap(app.buttons["从头播放"], app)
            expect(counts, label: "1 / 1")
            XCTAssertTrue(app.buttons["播放速度"].waitForExistence(timeout: 8))
            XCTAssertFalse(recommendation.exists)
            tap(app.segmentedControls.buttons["原画"], app)
            XCTAssertTrue(app.buttons["播放速度"].waitForExistence(timeout: 8))
            XCTAssertFalse(app.staticTexts["无法播放"].exists)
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
            app.swipeDown()
            expect(control, label: "停止实况")
            expect(requests, label: "2")
            tap(control, app)
            expect(control, label: "播放实况")
            tap(control, app)
            expect(requests, label: "3")
            control.press(forDuration: 0.9)
            expect(control, label: "播放实况")
            expect(requests, label: "3")
            let start = control.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
            start.press(forDuration: 0.65, thenDragTo: start.withOffset(CGVector(dx: 4, dy: 145)))
            expect(requests, label: "4")
            expect(control, label: "播放实况")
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

    @MainActor func testThumbnailCacheAndSharedRequests() throws {
        try run("-Retention", options: ["-ThumbnailRequests"]) { app in
            expect(app.staticTexts["fixture.retention"], label: "缩略图缓存、合并、取消、重锁和回退通过")
        }
    }

    @MainActor func testForegroundRefreshAndPrivacyLock() throws {
        try run("-Retention", options: ["-ForegroundRefresh"]) { app in
            expect(app.staticTexts["fixture.retention"], label: "续期、锁定、重启、重验、退出通过")
        }
    }

    @MainActor func testForegroundWithoutRenewalSupport() throws {
        try run("-Retention", options: ["-ForegroundRefresh", "-RenewUnavailable"]) { app in
            expect(app.staticTexts["fixture.retention"], label: "续期不可用，原会话刷新一次")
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
            XCTAssertTrue(commit.isHittable)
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
            let warning = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "重新配对无法接续旧任务")).firstMatch
            XCTAssertFalse(warning.exists)
            tap(app.buttons["配对临期"], app)
            XCTAssertTrue(warning.waitForExistence(timeout: 5))
            XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "7 天内到期")).firstMatch.exists)
            tap(app.buttons["验证通过"], app)
            XCTAssertTrue(warning.waitForNonExistence(timeout: 5))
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

    @MainActor func testPreviewCompletionDoesNotReloadGallery() throws {
        try run("-GalleryRefresh") { app in
            tap(app.buttons["开始只读预览"], app)
            tap(app.buttons["结束只读预览"], app)
            let invalidate = app.buttons["通知本机回执失效"]
            XCTAssertTrue(invalidate.waitForExistence(timeout: 6))
            let count = app.staticTexts["fixture.refreshCount"]
            expect(count, label: "刷新 0 次")
            tap(invalidate, app)
            expect(count, label: "刷新 1 次")
        }
    }

    @MainActor func testReleaseSelectionAndSorting() throws {
        try run("-ReleaseSelection") { app in
            @MainActor func check(_ count: Int, megabytes: Int) {
                reveal(app.buttons["backup.spaceSort"], app, towardTop: true)
                expect(app.staticTexts["backup.spaceSelectionCount"], label: "已选 \(count) 项")
                let size = app.descendants(matching: .any)["backup.spaceSelectionBytes"].firstMatch
                XCTAssertTrue(size.waitForExistence(timeout: 4))
                let value = size.value as? String ?? ""
                XCTAssertEqual(value.filter { !$0.isWhitespace }, "\(megabytes)MB")
            }
            let video = app.buttons["取消勾选 视频样本"]
            let photo = app.buttons["取消勾选 照片样本"]
            let live = app.buttons["取消勾选 实况样本"]
            check(3, megabytes: 13)
            reveal(live, app)
            reveal(video, app, towardTop: true)
            XCTAssertLessThan(video.frame.minY, live.frame.minY)
            reveal(photo, app)
            tap(photo, app)
            check(2, megabytes: 12)
            tap(app.buttons["backup.spaceSort"], app)
            tap(app.buttons["拍摄从旧到新"], app)
            let excluded = app.buttons["勾选 照片样本"]
            reveal(video, app)
            reveal(excluded, app, towardTop: true)
            XCTAssertTrue(excluded.waitForExistence(timeout: 5))
            XCTAssertLessThan(excluded.frame.minY, video.frame.minY)
            check(2, megabytes: 12)
            tap(app.buttons["backup.spaceSelectVideos"], app)
            check(1, megabytes: 8)
            reveal(app.buttons["勾选 实况样本"], app)
            XCTAssertTrue(video.exists && app.buttons["勾选 实况样本"].exists)
            reveal(app.buttons["backup.spaceSelectAll"], app, towardTop: true)
            tap(app.buttons["backup.spaceSelectAll"], app)
            check(3, megabytes: 13)
            tap(app.buttons["backup.spaceSelectAll"], app)
            expect(app.staticTexts["backup.spaceSelectionCount"], label: "已选 0 项")
            reveal(app.buttons["勾选 实况样本"], app)
            tap(app.buttons["勾选 实况样本"], app)
            check(1, megabytes: 4)
        }
    }

    @MainActor func testReleaseProgressAndNASBatches() throws {
        try run("-ReleaseProgress") { app in
            let next = app.buttons["下一阶段"]
            @MainActor func shows(_ text: String) {
                let match = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
                XCTAssertTrue(match.waitForExistence(timeout: 8), String(app.debugDescription.suffix(2500)))
                XCTAssertTrue(match.isHittable)
            }
            shows("已读取 160 / 160 条")
            shows("已检查 100 / 160 项")
            shows("符合条件 75 项，已排除 25 项")
            captureFixture("release-local", in: app)
            tap(next, app)
            shows("预检查主存储和独立备份")
            shows("已检查 80 项，剩余 80 项")
            tap(next, app)
            shows("查询入库回执")
            shows("已查询 100 份，剩余 2 份")
            captureFixture("release-receipts", in: app)
            tap(next, app)
            shows("已处理 48 / 160 项")
            shows("核验速度")
            shows("预计剩余")
            shows("已安全跳过 2 项")
            captureFixture("release-verify", in: app)
            tap(next, app)
            shows("正在核验第 2 / 3 批")
            shows("已核验 16 项，剩余 27 项")
            tap(next, app)
            XCTAssertTrue(app.descendants(matching: .any).matching(
                NSPredicate(format: "label CONTAINS %@", "等待系统确认移除 43 项原件")
            ).firstMatch.waitForExistence(timeout: 5))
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

    @MainActor func testIndexedQueueFilteringAndPaging() throws {
        try run("-QueuePage") { app in
            XCTAssertTrue(app.navigationBars["任务"].waitForExistence(timeout: 7))
            let filter = app.buttons["backup.queueFilter"].firstMatch
            reveal(filter, app)
            tap(filter, app)
            tap(app.buttons["上传失败"].firstMatch, app)
            XCTAssertTrue(app.staticTexts["合成任务 123"].firstMatch.waitForExistence(timeout: 5))
            tap(filter, app)
            tap(app.buttons["已暂停"].firstMatch, app)
            tap(app.buttons["管理 合成任务 122"].firstMatch, app)
            tap(app.buttons["放回等待队列"].firstMatch, app)
            XCTAssertTrue(app.staticTexts["当前筛选下暂无队列项目。"].firstMatch.waitForExistence(timeout: 5))
            tap(filter, app)
            tap(app.buttons["等待上传"].firstMatch, app)
            let more = app.buttons["backup.queueMore"].firstMatch
            // Bound scrolling by the page length. A tall accessible row can
            // reduce the visible portion to just a few tasks per swipe.
            for _ in 0..<60 {
                if more.exists && more.isHittable { break }
                app.swipeUp(velocity: .fast)
            }
            XCTAssertTrue(more.exists && more.isHittable)
            XCTAssertTrue(app.staticTexts["合成任务 59"].firstMatch.exists)
            XCTAssertFalse(app.staticTexts["合成任务 60"].firstMatch.exists)
            tap(more, app)
            let next = app.staticTexts["合成任务 60"].firstMatch
            reveal(next, app)
            XCTAssertTrue(next.exists)
        }
    }

    @MainActor func testBackupHealthLinksToReceiptReview() throws {
        try run("-BackupHealth", options: ["-lumina.transfer.endpoint.v1", "https://synthetic.invalid/backup"]) { app in
            XCTAssertTrue(app.navigationBars["备份"].waitForExistence(timeout: 7))
            let health = app.buttons["backup.health"].firstMatch
            reveal(health, app)
            tap(health, app)
            XCTAssertTrue(app.navigationBars["备份健康报告"].waitForExistence(timeout: 5))
            let receipts = app.buttons["查看回执与抽样恢复"].firstMatch
            reveal(receipts, app)
            XCTAssertTrue(app.staticTexts["请连接正式接收端后查看此目标的抽样记录。"].firstMatch.exists)
            tap(receipts, app)
            XCTAssertTrue(app.navigationBars["回执与核验"].waitForExistence(timeout: 5))
            let sample = app.buttons["backup.sample"].firstMatch
            reveal(sample, app)
            XCTAssertFalse(sample.isEnabled)
        }
    }

    @MainActor func testTemporaryQueueFailureNeverOffersIsolation() throws {
        try run("-TemporaryQueue") { app in
            XCTAssertTrue(app.buttons["重试读取任务"].firstMatch.waitForExistence(timeout: 7))
            XCTAssertFalse(app.buttons["隔离异常任务…"].exists)
            XCTAssertFalse(app.buttons["隔离本机上传数据库…"].exists)
        }
    }

    @MainActor func testBrokenTasksRequireExplicitConfirmation() throws {
        try run("-DamagedQueue") { app in
            let isolate = app.buttons["隔离异常任务…"].firstMatch
            tap(isolate, app)
            let alert = app.alerts.firstMatch
            XCTAssertTrue(alert.waitForExistence(timeout: 5))
            XCTAssertTrue(alert.buttons["确认隔离"].exists)
            tap(alert.buttons["取消"], app)
            XCTAssertTrue(alert.waitForNonExistence(timeout: 5))
            XCTAssertTrue(isolate.exists)
            XCTAssertFalse(app.buttons["隔离本机上传数据库…"].exists)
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

    @MainActor func testRecoveryReceiptRemovalRequiresConfirmation() throws {
        try run("-RecoveryReceipts") { app in
            XCTAssertTrue(app.navigationBars["抽样检查释放前的备份"].waitForExistence(timeout: 8))
            let footer = app.staticTexts["sample.chosen"]
            let first = app.buttons["sample.row.r1"]
            let second = app.buttons["sample.row.r2"]
            let remove = app.buttons["移除所选恢复回执"]
            XCTAssertFalse(remove.exists)
            reveal(first, app, above: footer)
            tap(first, app)
            tap(remove, app)
            let confirm = app.buttons["仅移除本机回执"].firstMatch
            XCTAssertTrue(confirm.waitForExistence(timeout: 5))
            XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "NAS 原件和独立备份不受影响")).firstMatch.exists)
            tap(confirm, app)
            XCTAssertTrue(first.waitForNonExistence(timeout: 5))
            XCTAssertFalse(remove.exists)
            reveal(second, app, above: footer)
            tap(second, app)
            tap(app.buttons["sample.start"], app)
            expect(app.staticTexts["sample.summary"], label: "通过 1 项 · 失败 0 项 · 未完成 0 项")
        }
    }

    @MainActor func testEnglishPrivacyAndDeletionWarning() throws {
        try run("-RealRoot", english: true) { app in
            XCTAssertTrue(app.navigationBars["Photos"].waitForExistence(timeout: 10))
            tap(libraryEntry("account", "Account", in: app), app)
            let policy = app.descendants(matching: .any)["lumina.privacy"].firstMatch
            reveal(policy, app)
            XCTAssertTrue(policy.label.contains("Privacy Policy"))
            let row = app.buttons["account.data"].firstMatch
            reveal(row, app)
            tap(row, app)
            XCTAssertTrue(app.navigationBars["Data Storage and Deletion"].waitForExistence(timeout: 6))
            let warning = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "iCloud Photos")).firstMatch
            XCTAssertTrue(warning.waitForExistence(timeout: 5))
            XCTAssertTrue(warning.label.contains("deletion syncs to your other devices"))
        }
    }

    @MainActor func testWelcomeGuideWithoutPhotoAccess() throws {
        try run("-RealRoot") { app in
            XCTAssertTrue(app.navigationBars["照片"].waitForExistence(timeout: 10))
            let policy = app.descendants(matching: .any)["lumina.privacy"].firstMatch
            reveal(policy, app)
            XCTAssertTrue(policy.isHittable)
            tap(app.buttons["welcome.guide"].firstMatch, app)
            XCTAssertTrue(app.navigationBars["使用指南"].waitForExistence(timeout: 6))
            XCTAssertTrue(app.buttons["连接 NAS 相册"].firstMatch.exists)
            let backup = app.buttons["guide.backup"].firstMatch
            reveal(backup, app)
            tap(backup, app)
            XCTAssertTrue(app.navigationBars["备份"].waitForExistence(timeout: 7))
        }
    }

    @MainActor func testAccountPrivacyAndDataGuide() throws {
        try run("-RealRoot") { app in
            XCTAssertTrue(app.navigationBars["照片"].waitForExistence(timeout: 10))
            tap(libraryEntry("account", "我的", in: app), app)
            let row = app.buttons["account.data"].firstMatch
            reveal(row, app)
            let policy = app.descendants(matching: .any)["lumina.privacy"].firstMatch
            XCTAssertTrue(policy.isHittable)
            tap(row, app)
            XCTAssertTrue(app.navigationBars["数据存储与删除"].waitForExistence(timeout: 6))
            XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "iCloud")).firstMatch.exists)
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
