import XCTest

final class LiveSessionsTests: LiveHostTestCase {
    @MainActor
    func testPhoneMirrorsHarnessSessionWithFixedPermissionAndSendsText() async throws {
        let app = makeApp()
        try await launchPaired(app)
        openStudio(app, projectRowPrefix: codexAppProjectRow)

        let model = app.descendants(matching: .any).matching(NSPredicate(format: "identifier == %@ AND label CONTAINS %@", "studio.model", "gpt-test-model")).firstMatch
        XCTAssertTrue(model.waitForExistence(timeout: 20), "The desktop session model should be visible.")
        XCTAssertTrue(model.label.contains("gpt-test-model"))
        XCTAssertFalse(app.buttons["studio.model"].exists, "The model is display-only on the phone.")
        XCTAssertFalse(app.descendants(matching: .any)["studio.attachment"].exists, "The attachment control is disabled for this host capability set.")

        XCTAssertFalse(app.buttons["studio.permissions"].exists)

        type("phone-harness-session-hello", into: composer(app))
        app.buttons["studio.send"].tap()
        XCTAssertTrue(app.staticTexts["Received on the computer: phone-harness-session-hello"].waitForExistence(timeout: 60))
    }

    @MainActor
    func testRevokedPairingExplainsWhatHappenedAndOpensScanner() async throws {
        let app = makeApp()
        try await launchPaired(app)
        try await revokeLatestPairedDevice()

        openSettings(app)
        XCTAssertTrue(app.staticTexts["This iPhone was unpaired from the computer"].waitForExistence(timeout: 20))
        let pairAgain = app.buttons["settings.pair-again"]
        XCTAssertTrue(pairAgain.exists)
        pairAgain.tap()
        XCTAssertTrue(app.buttons["Close scanner"].waitForExistence(timeout: 10), "Pair again should open the scanner in one tap.")
    }

    @MainActor
    func testComposerSendStreamedReplyHistoryAfterRelaunchAndCancel() async throws {
        let app = makeApp()
        try await launchPaired(app)
        openStudio(app, projectRowPrefix: codexAppProjectRow)

        type("live-composer-hello", into: composer(app))
        app.buttons["studio.send"].tap()
        XCTAssertTrue(app.staticTexts["live-composer-hello"].waitForExistence(timeout: 20), "The sent message should appear in the conversation.\n\(app.debugDescription)")
        XCTAssertTrue(app.staticTexts["Received on the computer: live-composer-hello"].waitForExistence(timeout: 60), "The computer session reply should reach the phone.\n\(app.debugDescription)")
        attachScreenshot(app, name: "screen-live-composer")

        type("live-slow-turn SLOW", into: composer(app))
        app.buttons["studio.send"].tap()
        let cancel = app.buttons["studio.cancel"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 75), "A working session should offer Cancel.\n\(app.debugDescription)")
        cancel.tap()
        XCTAssertTrue(app.staticTexts["Turn interrupted from the phone."].waitForExistence(timeout: 40), "session.cancel should interrupt the turn.\n\(app.debugDescription)")
        XCTAssertTrue(cancel.waitForNonExistence(timeout: 50), "The working indicator should go away once the turn is interrupted.\n\(app.debugDescription)")
        XCTAssertFalse(app.descendants(matching: .any)["studio.working"].exists)

        app.terminate()
        let relaunched = makeApp()
        try await launchPaired(relaunched)
        openStudio(relaunched, projectRowPrefix: codexAppProjectRow)
        XCTAssertTrue(relaunched.staticTexts["Received on the computer: live-composer-hello"].waitForExistence(timeout: 60), "History should be replayed after relaunch.\n\(relaunched.debugDescription)")
    }

    @MainActor
    func testDraftsAreKeptPerModeWhenSwitchingActionAndCreative() async throws {
        let app = makeApp()
        try await launchPaired(app)
        selectMode(app, "action")
        openStudio(app)
        type("action draft", into: composer(app))

        selectMode(app, "creative")
        openStudio(app)
        XCTAssertNotEqual(composer(app).value as? String, "action draft", "The Creative composer must not show the Action draft.")
        type("creative draft", into: composer(app))

        selectMode(app, "action")
        openStudio(app)
        XCTAssertEqual(composer(app).value as? String, "action draft", "The Action draft should be retained.")
        selectMode(app, "creative")
        openStudio(app)
        XCTAssertEqual(composer(app).value as? String, "creative draft", "The Creative draft should be retained.")
    }

    @MainActor
    func testAttachmentControlStaysHiddenWithoutHostCapability() async throws {
        let app = makeApp()
        try await launchPaired(app)
        openStudio(app)
        XCTAssertFalse(app.buttons["studio.attachment"].exists, "Attachments remain unavailable until the host advertises their capability.")
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'studio.attachment.'")).firstMatch.exists)
    }
}
