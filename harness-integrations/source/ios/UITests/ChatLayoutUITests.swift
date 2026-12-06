import XCTest

final class ChatLayoutUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    @MainActor
    func testInboxKeepsDraftsAndHidesTheBottomPillInChat() {
        let app = launch()
        XCTAssertTrue(app.buttons["inbox.conversation.atlas"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.tabBars.firstMatch.exists)
        XCTAssertTrue(app.buttons["suite.settings"].exists)
        let inbox = app.buttons["destination.inbox"]
        let agents = app.buttons["destination.agents"]
        XCTAssertTrue(inbox.isHittable)
        XCTAssertTrue(agents.isHittable)
        XCTAssertGreaterThan(inbox.frame.minY, app.frame.height * 0.7)
        XCTAssertEqual((inbox.frame.midX + agents.frame.midX) / 2, app.frame.midX, accuracy: 2)
        capture(app, "screen-bottom-glass-pill")
        app.buttons["inbox.conversation.atlas"].tap()
        let composer = app.descendants(matching: .any)["inbox.composer"]
        XCTAssertTrue(composer.waitForExistence(timeout: 8))
        XCTAssertEqual(app.buttons["inbox.identity"].label, "Edit Atlas")
        XCTAssertFalse(app.buttons["suite.selector"].exists)
        XCTAssertFalse(app.buttons["suite.settings"].exists)
        XCTAssertFalse(inbox.exists)
        XCTAssertFalse(agents.exists)
        XCTAssertTrue(app.buttons["chat.browser"].exists)
        composer.tap()
        composer.typeText("Atlas draft")
        showSuiteRoot(app)
        app.buttons["inbox.conversation.nova"].tap()
        XCTAssertNotEqual(composer.value as? String, "Atlas draft")
        composer.tap()
        composer.typeText("Nova draft")
        showSuiteRoot(app)
        app.buttons["inbox.conversation.atlas"].tap()
        XCTAssertEqual(composer.value as? String, "Atlas draft")
        app.buttons["inbox.send"].tap()
        XCTAssertTrue(app.staticTexts["Atlas draft"].waitForExistence(timeout: 5))
        capture(app, "screen-inbox-chat")
    }

    @MainActor
    func testFreeAgentPromptStartsAConversationAndCreatorKeepsItsOwnDraft() {
        let app = launch()
        XCTAssertTrue(app.buttons["destination.agents"].waitForExistence(timeout: 10))
        app.buttons["destination.agents"].tap()
        let input = app.descendants(matching: .any)["agents.composer"]
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        let agents = app.buttons["destination.agents"]
        XCTAssertLessThan(input.frame.maxY, agents.frame.minY)
        XCTAssertFalse(app.staticTexts["agents.model"].exists)
        capture(app, "screen-agents-glass-pill")
        input.tap()
        input.typeText("Review the phone layout")
        XCTAssertLessThan(input.frame.maxY, agents.frame.minY)
        app.buttons["agents.send"].tap()
        let sessionInput = app.descendants(matching: .any)["studio.composer"]
        XCTAssertTrue(sessionInput.waitForExistence(timeout: 12))
        XCTAssertTrue(app.staticTexts["Review the phone layout"].waitForExistence(timeout: 8))
        sessionInput.tap()
        sessionInput.typeText("Action follow-up")
        capture(app, "screen-agents-chat")
        chooseSuite(app, "creative")
        XCTAssertTrue(app.descendants(matching: .any)["creator.workspace"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["creative.tab.generate"].exists)
        app.buttons["creator.copilot"].tap()
        XCTAssertTrue(sessionInput.waitForExistence(timeout: 10))
        XCTAssertNotEqual(sessionInput.value as? String, "Action follow-up")
        sessionInput.tap()
        sessionInput.typeText("Refine the cover image")
        chooseSuite(app, "action")
        openProjectTools(app)
        app.buttons["Conversation"].tap()
        XCTAssertEqual(sessionInput.value as? String, "Action follow-up")
        chooseSuite(app, "creative")
        app.buttons["creator.copilot"].tap()
        XCTAssertEqual(sessionInput.value as? String, "Refine the cover image")
        capture(app, "screen-creator-chat")
    }

    @MainActor
    func testAvatarOpensEditingAndCancelPreservesTheBot() {
        let app = launch()
        let atlas = app.buttons["inbox.conversation.atlas"]
        XCTAssertTrue(atlas.waitForExistence(timeout: 10), app.debugDescription)
        atlas.tap()
        app.buttons["inbox.identity"].tap()
        let name = app.textFields["inbox.profile.name"]
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        name.tap()
        name.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 5) + "Orion")
        app.buttons["inbox.profile.cancel"].tap()
        XCTAssertTrue(app.buttons["Edit Atlas"].waitForExistence(timeout: 5))
        app.buttons["inbox.identity"].tap()
        XCTAssertEqual(name.value as? String, "Atlas")
        name.tap()
        name.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 5) + "Orion")
        app.buttons["inbox.profile.save"].tap()
        XCTAssertTrue(app.buttons["Edit Orion"].waitForExistence(timeout: 5))
        showSuiteRoot(app)
        XCTAssertTrue(atlas.label.contains("Orion"))
    }

    @MainActor
    func testLightChatKeepsItsControlsAccessible() throws {
        let app = launch()
        XCTAssertTrue(app.buttons["inbox.conversation.atlas"].waitForExistence(timeout: 10))
        openSettings(app)
        let appearance = app.descendants(matching: .any).matching(identifier: "settings.appearance").firstMatch
        XCTAssertTrue(appearance.waitForExistence(timeout: 8))
        appearance.tap()
        app.buttons["Light"].tap()
        showSuiteRoot(app)
        app.buttons["inbox.conversation.atlas"].tap()
        XCTAssertTrue(app.buttons["chat.browser"].waitForExistence(timeout: 8))
        XCTAssertFalse(app.buttons["suite.settings"].exists)
        capture(app, "screen-inbox-light")
        try app.performAccessibilityAudit()
    }

    @MainActor
    func testPlusCreatesAgentsTeamsAndAutomationDrafts() {
        let app = launch()
        XCTAssertTrue(app.buttons["inbox.new"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["Sample Inbox"].exists)
        app.buttons["inbox.new"].tap()
        app.buttons["inbox.create.agent"].tap()
        let name = app.textFields["inbox.create.name"]
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        name.tap()
        name.typeText("Iris")
        app.buttons["inbox.create.save"].tap()
        XCTAssertTrue(app.buttons["Edit Iris"].waitForExistence(timeout: 5))
        showSuiteRoot(app)
        app.buttons["inbox.new"].tap()
        app.buttons["inbox.create.team"].tap()
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        name.tap()
        XCTAssertEqual(name.value as? String, "Team name")
        name.typeText("QA team")
        XCTAssertEqual(name.value as? String, "QA team")
        app.buttons["inbox.create.member.atlas"].tap()
        XCTAssertTrue(app.buttons["inbox.create.save"].isEnabled)
        app.buttons["inbox.create.save"].tap()
        XCTAssertTrue(app.buttons["Edit QA team"].waitForExistence(timeout: 5))
        showSuiteRoot(app)
        app.buttons["inbox.new"].tap()
        app.buttons["inbox.create.automation"].tap()
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        name.tap()
        name.typeText("Daily review")
        let prompt = app.descendants(matching: .any)["inbox.create.prompt"]
        prompt.tap()
        prompt.typeText("Summarize the latest work")
        app.buttons["inbox.create.save"].tap()
        XCTAssertTrue(app.staticTexts["Automation draft"].waitForExistence(timeout: 5))
        showSuiteRoot(app)
        app.buttons["workspace.zone.automations"].tap()
        XCTAssertTrue(app.staticTexts["Daily review"].waitForExistence(timeout: 5))
        capture(app, "screen-automation-drafts")
    }

    @MainActor
    func testZonesAndProjectMenuKeepCreativeToolsSeparate() {
        let app = launch()
        XCTAssertTrue(app.buttons["workspace.zone.integrations"].waitForExistence(timeout: 10))
        app.buttons["workspace.zone.integrations"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["workspace.zone-page.integrations"].waitForExistence(timeout: 5))
        showSuiteRoot(app)
        app.buttons["workspace.zone.skills"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["workspace.zone-page.skills"].waitForExistence(timeout: 5))
        showSuiteRoot(app)
        app.buttons["destination.agents"].tap()
        app.buttons["workspace.tools"].tap()
        XCTAssertTrue(app.buttons["Search"].exists)
        XCTAssertTrue(app.buttons["Runs and workers"].exists)
        XCTAssertTrue(app.buttons["workspace.open-tools"].exists)
        XCTAssertFalse(app.buttons["Generations"].exists)
        XCTAssertFalse(app.buttons["Meta publishing"].exists)
        capture(app, "screen-project-menu")
        app.buttons["workspace.open-tools"].tap()
        XCTAssertTrue(app.buttons["Conversation"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Assets"].exists)
        XCTAssertFalse(app.buttons["Generations"].exists)
        chooseSuite(app, "creative")
        openProjectTools(app)
        XCTAssertTrue(app.buttons["Generations"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Timeline"].exists)
    }

    @MainActor
    func testTeamComposerClearsTheKeyboardWithoutSampleChrome() {
        let app = launch()
        XCTAssertTrue(app.buttons["inbox.conversation.team"].waitForExistence(timeout: 10))
        app.buttons["inbox.conversation.team"].tap()
        let composer = app.descendants(matching: .any)["inbox.composer"]
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        composer.tap()
        composer.typeText("A note for the team")
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        XCTAssertLessThanOrEqual(composer.frame.maxY, keyboard.frame.minY)
        XCTAssertLessThanOrEqual(keyboard.frame.minY - composer.frame.maxY, 64)
        XCTAssertFalse(app.staticTexts["Sample conversation"].exists)
        XCTAssertFalse(app.buttons["destination.inbox"].exists)
        capture(app, "screen-team-keyboard")
    }

    @MainActor
    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["HARNESS_TESTING"] = "1"
        app.launchEnvironment["HARNESS_FORCE_DEMO"] = "1"
        for key in ["HARNESS_TEST_RELAY_URL", "HARNESS_TEST_HOST_URL", "HARNESS_TEST_CONTROL_URL", "HARNESS_HOME"] {
            if let value = ProcessInfo.processInfo.environment[key] { app.launchEnvironment[key] = value }
        }
        app.launch()
        return app
    }

    @MainActor
    private func capture(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
