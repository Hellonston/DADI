import XCTest

final class CombinedReleaseUITests: XCTestCase {
    override func setUpWithError() throws { continueAfterFailure = false }

    @MainActor
    func testOneBuildContainsTheIntegrationCatalogAndBrowserWatchControls() throws {
        let (app, agentID) = try launch()
        let integrations = app.buttons["workspace.zone.integrations"]
        XCTAssertTrue(integrations.waitForExistence(timeout: 10))
        integrations.tap()
        XCTAssertTrue(app.navigationBars["Integrations"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Meta"].exists)
        XCTAssertTrue(app.staticTexts["Mercado Libre"].exists)
        XCTAssertTrue(app.buttons["integrations.fix.meta"].waitForExistence(timeout: 5))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let chat = app.buttons["inbox.conversation.\(agentID)"]
        XCTAssertTrue(chat.waitForExistence(timeout: 5))
        chat.tap()
        let browser = app.buttons["Open agent browser"]
        XCTAssertTrue(browser.waitForExistence(timeout: 8))
        browser.tap()
        XCTAssertTrue(app.staticTexts["Watching agent"].waitForExistence(timeout: 5))
        let control = app.buttons["agent-browser.control"]
        XCTAssertEqual(control.label, "Take control")
        control.tap()
        XCTAssertTrue(app.staticTexts["You have control"].waitForExistence(timeout: 5))
        XCTAssertEqual(control.label, "Return to agent")
        control.tap()
        XCTAssertTrue(app.staticTexts["Watching agent"].waitForExistence(timeout: 5))
        app.buttons["Done"].tap()
        XCTAssertTrue(browser.waitForExistence(timeout: 5))
    }

    @MainActor
    func testAgentConnectionKeepsTheCatalogAndUsesAProtectedCredentialField() throws {
        let (app, _) = try launch(withConnection: true)
        app.buttons["workspace.zone.integrations"].tap()
        let key = app.secureTextFields["integration.key.fixture-connection"]
        XCTAssertTrue(key.waitForExistence(timeout: 8))
        XCTAssertTrue(app.links["• Create your key on the provider website"].exists)
        key.tap()
        key.typeText("fixture-private-key")
        app.buttons["Connect and continue"].tap()
        XCTAssertTrue(app.staticTexts["Connected"].waitForExistence(timeout: 8))
        XCTAssertFalse(key.exists)
        XCTAssertTrue(app.staticTexts["Meta"].exists)
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = "managed-integration-and-canonical-catalog"
        screenshot.lifetime = .keepAlways
        add(screenshot)
    }

    @MainActor
    func testUnpairedComputerStillShowsTheCatalogAndASettingsAction() throws {
        let app = XCUIApplication()
        app.launchEnvironment["HARNESS_TESTING"] = "1"
        for key in ["HARNESS_TEST_RELAY_URL", "HARNESS_TEST_HOST_URL", "HARNESS_TEST_CONTROL_URL", "HARNESS_HOME"] {
            if let value = ProcessInfo.processInfo.environment[key] { app.launchEnvironment[key] = value }
        }
        app.launch()
        let integrations = app.buttons["workspace.zone.integrations"]
        XCTAssertTrue(integrations.waitForExistence(timeout: 8))
        integrations.tap()
        XCTAssertTrue(app.staticTexts["Meta"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Mercado Libre"].exists)
        XCTAssertTrue(app.buttons["Open Settings"].exists)
        XCTAssertFalse(app.staticTexts["Mobile integration access is not available yet."].exists)
    }

    @MainActor
    func testOpenCatalogDuringStartupLoadsRequestsWhenTheHostBecomesReady() throws {
        let (app, _) = try launch(withConnection: true, delayedHello: true)
        let integrations = app.buttons["workspace.zone.integrations"]
        XCTAssertTrue(integrations.waitForExistence(timeout: 5))
        integrations.tap()
        XCTAssertTrue(app.staticTexts["Meta"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.buttons["Open Settings"].exists)
        XCTAssertFalse(app.secureTextFields["integration.key.fixture-connection"].exists)
        XCTAssertTrue(app.secureTextFields["integration.key.fixture-connection"].waitForExistence(timeout: 15))
    }

    @MainActor
    private func launch(withConnection: Bool = false, delayedHello: Bool = false) throws -> (XCUIApplication, String) {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "workspace", withExtension: "json"))
        var fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        if delayedHello { fixture["hostHelloDelayMilliseconds"] = 10000 }
        let agents = try XCTUnwrap(fixture["agents"] as? [[String: Any]])
        let id = try XCTUnwrap(agents.first?["id"] as? String)
        fixture["browserObservation"] = [
            "state": "watching", "owner": "agent", "sessionId": "session", "runId": "run",
            "data": NSNull(), "mediaType": "image/jpeg", "width": 1280, "height": 800,
            "url": "https://example.com", "title": "Agent page", "activity": NSNull(),
        ] as [String: Any]
        if withConnection {
            fixture["connections"] = [[
                "id": "fixture-connection", "hostId": "host-demo", "workerId": id,
                "integrationId": "unseen-provider", "revision": "v1", "name": "Fixture provider", "state": "needsKey", "checkedAt": NSNull(),
                "operations": ["read"], "setup": ["label": "Provider API key", "guideUrl": "https://example.com/keys", "permissions": ["read"]],
                "probeCost": "Free fixture request", "actions": [["label": "Continue with your agent", "url": "harness://agent?hostId=host-demo&workerId=\(id)"]]
            ]] as [[String: Any]]
        }
        let app = XCUIApplication()
        app.launchEnvironment["HARNESS_TESTING"] = "1"
        for key in ["HARNESS_TEST_RELAY_URL", "HARNESS_TEST_HOST_URL", "HARNESS_TEST_CONTROL_URL", "HARNESS_HOME"] {
            if let value = ProcessInfo.processInfo.environment[key] { app.launchEnvironment[key] = value }
        }
        app.launchArguments += ["--workspace-fixture", try JSONSerialization.data(withJSONObject: fixture).base64EncodedString()]
        app.launch()
        return (app, id)
    }
}
