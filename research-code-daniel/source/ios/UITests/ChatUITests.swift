import XCTest

final class ChatUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    @MainActor
    func testEmptySessionHasOnlyTheEssentialControls() {
        let app = openChat(scenario: "empty")
        XCTAssertTrue(app.staticTexts["Say hello to Claude"].waitForExistence(timeout: 10))
        XCTAssertEqual(model(app).label, "Claude Sonnet 5.5")
        XCTAssertFalse(app.buttons["studio.model"].exists, "The model chip is a label, never a control.")
        XCTAssertFalse(app.buttons["studio.permissions"].exists)
        XCTAssertTrue(app.buttons["studio.send"].exists)
        XCTAssertFalse(app.buttons["studio.send"].isEnabled, "Send stays disabled until there is text.")
        for removed in ["studio.sessions", "project.tools", "studio.attachment"] {
            XCTAssertFalse(app.descendants(matching: .any)[removed].exists, "\(removed) was removed from the chat.")
        }
        XCTAssertFalse(app.staticTexts["Idle"].exists, "The status pill was removed.")
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] 'orca'")).firstMatch.exists)
        attach(app, "chat-empty")
    }

    @MainActor
    func testWorkingSessionShowsIndicatorAndTranscript() {
        let app = openChat(scenario: "working")
        XCTAssertTrue(app.staticTexts["Claude is working…"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.descendants(matching: .any)["studio.working"].exists)
        XCTAssertTrue(app.buttons["studio.cancel"].exists)
        XCTAssertTrue(app.staticTexts["Can you tidy the checkout flow and explain what you changed?"].exists)
        app.buttons["studio.tool.scenario-2"].tap()
        XCTAssertTrue(app.staticTexts["Read src/checkout/Cart.swift\n42 lines"].exists)
        attach(app, "chat-working")
        app.buttons["studio.cancel"].tap()
        XCTAssertTrue(app.buttons["studio.cancel"].waitForNonExistence(timeout: 10))
    }

    @MainActor
    func testRefusedSendKeepsTextAndOffersRetry() {
        let app = openChat(scenario: "error")
        let composer = app.descendants(matching: .any)["studio.composer"]
        composer.tap()
        composer.typeText("Please summarise the repo")
        app.buttons["studio.send"].tap()

        let retry = app.buttons["studio.retry"]
        XCTAssertTrue(retry.waitForExistence(timeout: 10))
        XCTAssertEqual(composer.value as? String, "Please summarise the repo", "The text stays in the composer.")
        XCTAssertFalse(app.staticTexts["Please summarise the repo"].exists, "The optimistic message is rolled back.")
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] 'orca' OR label CONTAINS[c] 'managed by'")).firstMatch.exists)
        attach(app, "chat-error-retry")
    }

    @MainActor
    func testLongCodeBlockCanBeCopied() {
        let app = openChat(scenario: "code")
        let copy = app.buttons["studio.code.copy"]
        XCTAssertTrue(copy.waitForExistence(timeout: 10))
        copy.tap()
        XCTAssertTrue(app.buttons["Copy code"].waitForExistence(timeout: 2))
        attach(app, "chat-code")
    }

    @MainActor
    func testLargeTextStillFitsTheComposer() {
        let app = openChat(scenario: "code", contentSize: "UICTContentSizeCategoryAccessibilityXL")
        XCTAssertTrue(app.buttons["studio.send"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.descendants(matching: .any)["studio.composer"].isHittable)
        attach(app, "chat-large-text")
    }

    @MainActor
    private func openChat(scenario: String, contentSize: String? = nil) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["HARNESS_TESTING"] = "1"
        app.launchEnvironment["HARNESS_FORCE_DEMO"] = "1"
        app.launchEnvironment["HARNESS_TEST_CHAT_SCENARIO"] = scenario
        let environment = ProcessInfo.processInfo.environment
        for key in ["HARNESS_TEST_RELAY_URL", "HARNESS_TEST_HOST_URL", "HARNESS_TEST_CONTROL_URL", "HARNESS_TEST_APNS_TOKEN", "HARNESS_HOME"] {
            if let value = environment[key] { app.launchEnvironment[key] = value }
        }
        if let contentSize { app.launchArguments += ["-UIPreferredContentSizeCategoryName", contentSize] }
        app.launch()
        openProjects(app)
        let project = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'project.row.project-harness'")).firstMatch
        XCTAssertTrue(project.waitForExistence(timeout: 6))
        project.tap()
        openProjectTools(app)
        app.buttons["Conversation"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["studio.composer"].waitForExistence(timeout: 10))
        return app
    }

    @MainActor
    private func model(_ app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any)["studio.model"]
    }

    @MainActor
    private func attach(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
