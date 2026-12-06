import XCTest

final class WorkspaceInboxUITests: XCTestCase {
    @MainActor
    func testModelSelectionSavesAndRemovalReturnsToInbox() throws {
        let app = try launch()
        let row = app.buttons["inbox.conversation.\(try agentID())"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        let edit = app.buttons["Edit Atlas"]
        XCTAssertTrue(edit.waitForExistence(timeout: 8))
        edit.tap()
        let picker = app.buttons["inbox.profile.model"]
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        picker.tap()
        XCTAssertTrue(app.buttons["inbox.model.gpt-6.1-sol"].exists)
        XCTAssertTrue(app.buttons["inbox.model.gpt-6.1-terra"].exists)
        XCTAssertTrue(app.buttons["inbox.model.gpt-6-luna"].exists)
        XCTAssertFalse(app.buttons["inbox.model.gpt-5.6-sol"].exists)
        app.buttons["inbox.model.gpt-6.1-terra"].tap()
        if !app.navigationBars["Edit agent"].waitForExistence(timeout: 1) { app.navigationBars.buttons.element(boundBy: 0).tap() }
        app.buttons["inbox.profile.save"].tap()
        XCTAssertTrue(edit.waitForExistence(timeout: 8))
        edit.tap()
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        picker.tap()
        XCTAssertTrue(app.buttons["inbox.model.gpt-6.1-terra"].isSelected)
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.swipeUp()
        let remove = app.buttons["inbox.profile.remove"]
        XCTAssertTrue(remove.waitForExistence(timeout: 5))
        remove.tap()
        let confirmation = app.alerts["Remove this agent?"]
        XCTAssertTrue(confirmation.waitForExistence(timeout: 5))
        confirmation.buttons["Cancel"].tap()
        XCTAssertTrue(remove.exists)
        remove.tap()
        XCTAssertTrue(confirmation.waitForExistence(timeout: 5))
        confirmation.buttons["Remove agent"].tap()
        XCTAssertTrue(app.buttons["inbox.new"].waitForExistence(timeout: 8))
        XCTAssertFalse(row.exists)
        let team = app.buttons["inbox.conversation.\(try teamID())"]
        team.tap()
        XCTAssertTrue(app.buttons["Edit Release"].waitForExistence(timeout: 8))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertFalse(row.exists)
    }

    @MainActor
    func testProfileAppearanceSelectionsUseTheEditorNavigation() throws {
        let app = try launch()
        let row = app.buttons["inbox.conversation.\(try agentID())"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        let edit = app.buttons["Edit Atlas"]
        XCTAssertTrue(edit.waitForExistence(timeout: 8))
        edit.tap()
        let appearance = app.buttons["Appearance"]
        XCTAssertTrue(appearance.waitForExistence(timeout: 5))
        appearance.tap()
        app.buttons["inbox.profile.shape"].tap()
        XCTAssertTrue(app.navigationBars["Shape"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Circle"].exists)
        app.buttons["Circle"].tap()
        if !app.navigationBars["Edit agent"].waitForExistence(timeout: 1) { app.navigationBars.buttons.element(boundBy: 0).tap() }
        app.buttons["inbox.profile.color"].tap()
        XCTAssertTrue(app.navigationBars["Color"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Mint"].exists)
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = "profile-color-selection-page"
        screenshot.lifetime = .keepAlways
        add(screenshot)
        app.buttons["Mint"].tap()
        if !app.navigationBars["Edit agent"].waitForExistence(timeout: 1) { app.navigationBars.buttons.element(boundBy: 0).tap() }
        app.buttons["inbox.profile.save"].tap()
        XCTAssertTrue(edit.waitForExistence(timeout: 8))
    }

    @MainActor
    func testLiveInboxLayoutShowsAgentsTeamsAndMemberReplies() throws {
        let app = try launch()
        let team = app.buttons["inbox.conversation.\(try teamID())"]
        XCTAssertTrue(team.waitForExistence(timeout: 10))
        team.tap()
        XCTAssertTrue(app.staticTexts["Actual reply: Review the release"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["Edit Release"].exists)
        XCTAssertFalse(app.buttons["destination.inbox"].exists)
        XCTAssertFalse(app.buttons["suite.settings"].exists)
        XCTAssertFalse(app.buttons["suite.selector"].exists)
        let composer = app.textFields["inbox.composer"]
        XCTAssertTrue(composer.exists)
        composer.tap()
        composer.typeText("Keep this team draft")
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        XCTAssertLessThanOrEqual(composer.frame.maxY, app.keyboards.firstMatch.frame.minY + 2)
        app.navigationBars.buttons.element(boundBy: 0).tap()
        team.tap()
        XCTAssertEqual(app.textFields["inbox.composer"].value as? String, "Keep this team draft")
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = "live-team-keyboard"
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    @MainActor
    func testLiveWorkspaceToolsAndCreationStayWithinSimpleScreens() throws {
        let app = try launch()
        XCTAssertTrue(app.buttons["inbox.new"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.textFields["Search messages"].exists)
        app.buttons["inbox.new"].tap()
        app.buttons["Personal agent"].tap()
        XCTAssertTrue(app.navigationBars["New agent"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["Project"].exists)
        XCTAssertFalse(app.staticTexts["WORKSPACE"].exists)
        app.buttons["Cancel"].tap()
        app.buttons["inbox.new"].tap()
        app.buttons["Team"].tap()
        XCTAssertTrue(app.navigationBars["New team"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.textFields["Team name"].exists)
        XCTAssertTrue(app.buttons.containing(.staticText, identifier: "Atlas").firstMatch.exists)
        app.buttons["Cancel"].tap()
        app.buttons["workspace.zone.skills"].tap()
        XCTAssertTrue(app.navigationBars["Skills"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["No skills"].exists)
    }

    private func teamID() throws -> String {
        struct Fixture: Decodable {
            struct Team: Decodable { let id: String }
            let teams: [Team]
        }
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "workspace", withExtension: "json"))
        return try XCTUnwrap(JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url)).teams.first?.id)
    }

    private func agentID() throws -> String {
        struct Fixture: Decodable {
            struct Agent: Decodable { let id: String }
            let agents: [Agent]
        }
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "workspace", withExtension: "json"))
        return try XCTUnwrap(JSONDecoder().decode(Fixture.self, from: Data(contentsOf: url)).agents.first?.id)
    }

    @MainActor
    private func launch() throws -> XCUIApplication {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "workspace", withExtension: "json"))
        let fixture = try String(contentsOf: url, encoding: .utf8)
        let app = XCUIApplication()
        app.launchEnvironment["HARNESS_TESTING"] = "1"
        for key in ["HARNESS_TEST_RELAY_URL", "HARNESS_TEST_HOST_URL", "HARNESS_TEST_CONTROL_URL", "HARNESS_HOME"] {
            if let value = ProcessInfo.processInfo.environment[key] { app.launchEnvironment[key] = value }
        }
        app.launchArguments += ["--workspace-fixture", Data(fixture.utf8).base64EncodedString()]
        app.launch()
        return app
    }
}
