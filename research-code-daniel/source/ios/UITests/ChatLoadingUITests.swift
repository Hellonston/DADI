import XCTest

final class ChatLoadingUITests: XCTestCase {
    override func setUpWithError() throws { continueAfterFailure = false }

    @MainActor
    func testInboxWaitsForMessagesWithoutFlashingAnEmptyConversation() throws {
        let app = try launch(delay: 4000)
        let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "inbox.conversation.")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        let loading = app.descendants(matching: .any)["inbox.loading"]
        XCTAssertTrue(loading.waitForExistence(timeout: 2))
        XCTAssertFalse(app.staticTexts["Start a conversation"].exists)
        let composer = app.textFields["inbox.composer"]
        let frame = composer.frame
        XCTAssertFalse(app.buttons["inbox.send"].isEnabled)
        XCTAssertTrue(app.staticTexts["Actual reply: Review the release"].waitForExistence(timeout: 12))
        XCTAssertTrue(loading.waitForNonExistence(timeout: 3))
        XCTAssertEqual(composer.frame.minY, frame.minY, accuracy: 1)
        XCTAssertFalse(app.staticTexts["Start a conversation"].exists)
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.tap()
        XCTAssertTrue(app.staticTexts["Actual reply: Review the release"].waitForExistence(timeout: 1))
        XCTAssertFalse(loading.exists)
    }

    @MainActor
    func testIntegrationsShowTheDesktopCatalogAndPrepareAnAgentRecoveryDraft() throws {
        let app = try launch(catalogDelay: 4000)
        let integrations = app.buttons["workspace.zone.integrations"]
        XCTAssertTrue(integrations.waitForExistence(timeout: 10))
        integrations.tap()
        XCTAssertTrue(app.navigationBars["Integrations"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Meta"].exists)
        XCTAssertTrue(app.staticTexts["Advertising"].exists)
        let nextIntegration = app.staticTexts["Mercado Libre"]
        let position = nextIntegration.frame.minY
        XCTAssertTrue(app.buttons["Refresh catalog"].exists)
        let fix = app.buttons["integrations.fix.meta"]
        XCTAssertTrue(fix.waitForExistence(timeout: 8), app.debugDescription)
        XCTAssertEqual(nextIntegration.frame.minY, position, accuracy: 1)
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = "phone-desktop-integration-catalog"
        screenshot.lifetime = .keepAlways
        add(screenshot)
        fix.tap()
        let chooser = app.navigationBars["Choose an agent"]
        XCTAssertTrue(chooser.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(chooser.frame.minY, app.frame.height * 0.35)
        XCTAssertTrue(chooser.buttons["Cancel"].exists)
        let chooserScreenshot = XCTAttachment(screenshot: app.screenshot())
        chooserScreenshot.name = "agent-chooser-bottom-sheet"
        chooserScreenshot.lifetime = .keepAlways
        add(chooserScreenshot)
        chooser.buttons["Cancel"].tap()
        XCTAssertTrue(chooser.waitForNonExistence(timeout: 5))
        XCTAssertTrue(app.navigationBars["Integrations"].exists)
        fix.tap()
        XCTAssertTrue(chooser.waitForExistence(timeout: 5))
        let agent = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "integrations.agent.")).firstMatch
        XCTAssertTrue(agent.waitForExistence(timeout: 5))
        agent.tap()
        let composer = app.textFields["inbox.composer"]
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        let draft = try XCTUnwrap(composer.value as? String)
        XCTAssertTrue(draft.contains("Help me troubleshoot this integration"))
        XCTAssertTrue(draft.contains("meta"))
        XCTAssertTrue(app.staticTexts["Actual reply: Review the release"].waitForExistence(timeout: 8))
    }

    @MainActor
    func testFailedInboxHistoryOffersRetryAndThenLoadsMessages() throws {
        let app = try launch(delay: 2000, failures: 1)
        let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "inbox.conversation.")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        let retry = app.buttons["inbox.reload"]
        XCTAssertTrue(retry.waitForExistence(timeout: 8), app.debugDescription)
        XCTAssertFalse(app.staticTexts["Start a conversation"].exists)
        retry.tap()
        XCTAssertTrue(app.staticTexts["Actual reply: Review the release"].waitForExistence(timeout: 12))
        XCTAssertFalse(retry.exists)
    }

    @MainActor
    func testLiveProfileEditsSaveAndSurviveReopening() throws {
        let app = try launch()
        struct Fixture: Decodable {
            struct Agent: Decodable { let id: String }
            let agents: [Agent]
        }
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "workspace", withExtension: "json"))
        let id = try XCTUnwrap(JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url)).agents.first?.id)
        let row = app.buttons["inbox.conversation.\(id)"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        let edit = app.buttons["Edit Atlas"]
        XCTAssertTrue(edit.waitForExistence(timeout: 8))
        edit.tap()
        let name = app.textFields["inbox.profile.name"]
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        replace(name, with: "Orion phone")
        let role = app.textFields["inbox.profile.role"]
        replace(role, with: "Reviewer")
        let instructions = app.descendants(matching: .any)["inbox.profile.instructions"]
        instructions.tap()
        instructions.typeText(" Review the release before changing files.")
        let expectedInstructions = try XCTUnwrap(instructions.value as? String)
        XCTAssertTrue(expectedInstructions.contains("Review the release before changing files."))
        XCTAssertFalse(app.pickers["Mode"].exists)
        XCTAssertFalse(app.buttons["Mode"].exists)
        let save = app.buttons["inbox.profile.save"]
        XCTAssertTrue(save.isEnabled)
        save.tap()
        let updated = app.buttons["Edit Orion phone"]
        XCTAssertTrue(updated.waitForExistence(timeout: 8))
        updated.tap()
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        XCTAssertEqual(name.value as? String, "Orion phone")
        XCTAssertEqual(role.value as? String, "Reviewer")
        XCTAssertEqual(instructions.value as? String, expectedInstructions)
    }

    @MainActor
    func testHistoryOpensAConversationAndPreservesTheFreeAgentDraft() {
        let app = XCUIApplication()
        app.launchEnvironment["HARNESS_TESTING"] = "1"
        app.launchEnvironment["HARNESS_FORCE_DEMO"] = "1"
        copyEnvironment(to: app)
        app.launch()
        let agents = app.buttons["destination.agents"]
        XCTAssertTrue(agents.waitForExistence(timeout: 10))
        agents.tap()
        let input = app.textFields["agents.composer"]
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["Recent conversations"].exists)
        input.tap()
        input.typeText("Keep my next task")
        app.buttons["agents.history"].tap()
        XCTAssertTrue(app.navigationBars["History"].waitForExistence(timeout: 5))
        let session = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "agents.session.")).firstMatch
        XCTAssertTrue(session.waitForExistence(timeout: 5))
        app.buttons["agents.history.done"].tap()
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        XCTAssertEqual(input.value as? String, "Keep my next task")
        app.buttons["agents.history"].tap()
        XCTAssertTrue(session.waitForExistence(timeout: 5))
        session.tap()
        XCTAssertTrue(app.descendants(matching: .any)["studio.composer"].waitForExistence(timeout: 10))
        showSuiteRoot(app)
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        XCTAssertEqual(input.value as? String, "Keep my next task")
    }

    @MainActor
    private func replace(_ field: XCUIElement, with value: String) {
        field.doubleTap()
        field.typeText(value)
    }

    @MainActor
    private func launch(delay: Int = 0, failures: Int = 0, catalogDelay: Int = 0) throws -> XCUIApplication {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "workspace", withExtension: "json"))
        var fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        fixture["chatDelayMilliseconds"] = delay
        fixture["catalogDelayMilliseconds"] = catalogDelay
        fixture["chatReadFailures"] = failures
        let app = XCUIApplication()
        app.launchEnvironment["HARNESS_TESTING"] = "1"
        copyEnvironment(to: app)
        app.launchArguments += ["--workspace-fixture", try JSONSerialization.data(withJSONObject: fixture).base64EncodedString()]
        app.launch()
        return app
    }

    @MainActor
    private func copyEnvironment(to app: XCUIApplication) {
        for key in ["HARNESS_TEST_RELAY_URL", "HARNESS_TEST_HOST_URL", "HARNESS_TEST_CONTROL_URL", "HARNESS_HOME"] {
            if let value = ProcessInfo.processInfo.environment[key] { app.launchEnvironment[key] = value }
        }
    }
}
