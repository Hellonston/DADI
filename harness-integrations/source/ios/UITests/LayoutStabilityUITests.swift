import XCTest

final class LayoutStabilityUITests: XCTestCase {
    @MainActor
    func testWorkspaceSectionsAndSettingsKeepOneNavigationFrame() async throws {
        let app = try launch()
        let selector = app.buttons["suite.selector"]
        XCTAssertTrue(selector.waitForExistence(timeout: 10))
        let rootTop = selector.frame.minY
        for zone in ["automations", "integrations", "skills"] {
            app.buttons["workspace.zone.\(zone)"].tap()
            let bar = app.navigationBars[zone.capitalized]
            XCTAssertTrue(bar.waitForExistence(timeout: 5))
            XCTAssertEqual(bar.frame.minY, rootTop, accuracy: 10)
            XCTAssertFalse(selector.isHittable)
            let title = bar.staticTexts[zone.capitalized]
            let back = bar.buttons.firstMatch
            let content = app.staticTexts[zone == "integrations" ? "Meta" : "No \(zone)"]
            XCTAssertTrue(content.waitForExistence(timeout: 5))
            try await assertStable([bar, title, back, content])
            back.tap()
            XCTAssertTrue(selector.waitForExistence(timeout: 5))
        }
        app.buttons["suite.settings"].tap()
        let bar = app.navigationBars["Settings"]
        XCTAssertTrue(bar.waitForExistence(timeout: 5))
        XCTAssertEqual(bar.frame.minY, rootTop, accuracy: 10)
        let pair = app.buttons["settings.pair"]
        XCTAssertTrue(pair.waitForExistence(timeout: 5))
        try await assertStable([bar, bar.staticTexts["Settings"], bar.buttons.firstMatch, pair])
    }

    @MainActor
    func testDeviceInformationKeepsSettingsContentInPlaceWhileItLoads() async throws {
        let app = try launch(deviceDelayMilliseconds: 10000)
        let settings = app.buttons["suite.settings"]
        XCTAssertTrue(settings.waitForExistence(timeout: 5))
        settings.tap()
        let phone = app.buttons["settings.phone.manage"]
        XCTAssertTrue(phone.waitForExistence(timeout: 5))
        let notifications = app.switches["settings.notify-sessions"]
        let before = notifications.frame
        let phoneFrame = phone.frame
        phone.tap()
        let name = app.textFields["settings.device-name"]
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        let nameFrame = name.frame
        await fulfillment(of: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == true"), object: name)], timeout: 15)
        XCTAssertEqual(name.frame.minY, nameFrame.minY, accuracy: 1)
        app.buttons["Done"].tap()
        XCTAssertTrue(phone.waitForExistence(timeout: 5))
        XCTAssertEqual(phone.frame.minY, phoneFrame.minY, accuracy: 1)
        XCTAssertEqual(notifications.frame.minY, before.minY, accuracy: 1)
        XCTAssertEqual(notifications.frame.height, before.height, accuracy: 1)
    }

    @MainActor
    func testEmptyInboxAndFreeAgentComposerStayInTheirAllocatedSpace() async throws {
        let app = try launch()
        let empty = app.staticTexts["Your Inbox"]
        XCTAssertTrue(empty.waitForExistence(timeout: 10))
        XCTAssertFalse(app.textFields["Search messages"].exists)
        let create = app.buttons["inbox.new"]
        let dock = app.descendants(matching: .any)["destination.pill"]
        try await assertStable([empty, create, dock])
        let headerFrame = create.frame
        app.swipeDown()
        XCTAssertEqual(create.frame.minY, headerFrame.minY, accuracy: 1)
        try await assertStable([empty, create, dock])
        app.buttons["destination.agents"].tap()
        let composer = app.textFields["agents.composer"]
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        XCTAssertTrue(composer.isHittable)
        XCTAssertFalse(app.buttons["workspace.zone.automations"].exists)
        XCTAssertFalse(app.buttons["workspace.zone.integrations"].exists)
        XCTAssertFalse(app.buttons["workspace.zone.skills"].exists)
        XCTAssertFalse(app.staticTexts["agents.model"].exists)
        XCTAssertFalse(app.staticTexts["Start with a prompt. Continue the conversation while your agent works."].exists)
        XCTAssertLessThanOrEqual(composer.frame.maxY, dock.frame.minY)
        try await assertStable([composer, app.buttons["agents.send"], dock])
        let heading = app.staticTexts["What should your agent do?"]
        let conversation = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "agents.session.")).firstMatch
        XCTAssertFalse(conversation.exists)
        let history = app.buttons["agents.history"]
        XCTAssertTrue(history.isHittable)
        let headingFrame = heading.frame
        for direction in [true, false] {
            if direction { app.swipeUp() } else { app.swipeDown() }
            XCTAssertEqual(heading.frame.minY, headingFrame.minY, accuracy: 1)
            XCTAssertTrue(history.isHittable)
            XCTAssertFalse(conversation.exists)
            XCTAssertTrue(composer.isHittable)
        }
        app.buttons["destination.inbox"].tap()
        XCTAssertTrue(empty.waitForExistence(timeout: 5))
        app.buttons["destination.agents"].tap()
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        XCTAssertTrue(composer.isHittable)
        try await assertStable([composer, dock])
    }

    @MainActor
    private func assertStable(_ elements: [XCUIElement]) async throws {
        let frames = elements.map(\.frame)
        for _ in 0..<4 {
            try await Task.sleep(for: .milliseconds(250))
            for (element, frame) in zip(elements, frames) {
                XCTAssertTrue(element.exists)
                XCTAssertEqual(element.frame.minY, frame.minY, accuracy: 1, element.identifier)
                XCTAssertEqual(element.frame.height, frame.height, accuracy: 1, element.identifier)
            }
        }
    }

    @MainActor
    private func launch(deviceDelayMilliseconds: Int = 0) throws -> XCUIApplication {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "workspace", withExtension: "json"))
        var fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        fixture["agents"] = []
        fixture["teams"] = []
        fixture["deviceDelayMilliseconds"] = deviceDelayMilliseconds
        let app = XCUIApplication()
        app.launchEnvironment["HARNESS_TESTING"] = "1"
        for key in ["HARNESS_TEST_RELAY_URL", "HARNESS_TEST_HOST_URL", "HARNESS_TEST_CONTROL_URL", "HARNESS_HOME"] {
            if let value = ProcessInfo.processInfo.environment[key] { app.launchEnvironment[key] = value }
        }
        app.launchArguments += ["--workspace-fixture", try JSONSerialization.data(withJSONObject: fixture).base64EncodedString()]
        app.launch()
        return app
    }
}
