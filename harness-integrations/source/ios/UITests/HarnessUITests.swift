import Foundation
import XCTest

final class HarnessUITests: XCTestCase {
    override func setUpWithError() throws {
        try super.setUpWithError()
        try assertLocalTestTargets()
    }

    @MainActor
    func testSuiteSelectorAndProjectCreation() throws {
        let app = makeApp()
        launchDemo(app)
        XCTAssertTrue(app.buttons["inbox.conversation.atlas"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["suite.settings"].exists)
        XCTAssertFalse(app.tabBars.firstMatch.exists)
        chooseSuite(app, "creative")
        XCTAssertTrue(app.descendants(matching: .any)["creator.workspace"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["creative.tab.library"].exists)
        openProjects(app)
        app.buttons["projects.screen-new"].tap()
        let name = app.textFields["project.name"]
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        name.tap()
        name.typeText("QA workspace")
        app.buttons["project.create"].tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "QA workspace")).firstMatch.waitForExistence(timeout: 10))
        showSuiteRoot(app)
        XCTAssertTrue(app.buttons["suite.selector"].label.contains("Creative"))
    }

    @MainActor
    func testCaptureMainScreens() throws {
        let app = makeApp()
        launchDemo(app)
        XCTAssertTrue(app.buttons["inbox.conversation.atlas"].waitForExistence(timeout: 10))
        attachScreenshot(app, name: "screen-inbox")
        app.buttons["inbox.conversation.atlas"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["inbox.composer"].waitForExistence(timeout: 8))
        attachScreenshot(app, name: "screen-inbox-chat")
        showSuiteRoot(app)
        app.buttons["destination.agents"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["agents.composer"].waitForExistence(timeout: 8))
        attachScreenshot(app, name: "screen-agents")
        openRuns(app)
        XCTAssertTrue(app.staticTexts["MISSION PROGRESS"].waitForExistence(timeout: 8))
        attachScreenshot(app, name: "screen-activity")
        chooseSuite(app, "creative")
        XCTAssertTrue(app.descendants(matching: .any)["creator.workspace"].waitForExistence(timeout: 8))
        attachScreenshot(app, name: "screen-creator")
        openSettings(app)
        XCTAssertTrue(app.staticTexts["CLOUD COMPUTERS"].waitForExistence(timeout: 8))
        attachScreenshot(app, name: "screen-settings")
    }

    @MainActor
    func testAccessibilityAuditOnInbox() throws {
        let app = makeApp()
        launchDemo(app)
        XCTAssertTrue(app.buttons["inbox.conversation.atlas"].waitForExistence(timeout: 10))
        try app.performAccessibilityAudit()
    }

    @MainActor
    func testLinkPairingWorkerMessageAndRelayReplay() async throws {
        let code = try await createPairingCode()
        let app = makeApp()
        app.launchEnvironment["HARNESS_TEST_PAIRING_CODE"] = code
        app.launch()
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let allowNotifications = springboard.buttons["Allow"]
        if allowNotifications.waitForExistence(timeout: 10) { allowNotifications.tap() }
        XCTAssertTrue(app.staticTexts["Activity"].waitForExistence(timeout: 30), "Pairing did not open live Activity.\n\(app.debugDescription)")
        XCTAssertTrue(app.staticTexts["MISSION PROGRESS"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.staticTexts["Mobile Link E2E"].waitForExistence(timeout: 15), "The running mission from the initial snapshot should appear in Activity.\n\(app.debugDescription)")
        if allowNotifications.waitForExistence(timeout: 10) { allowNotifications.tap() }
        let connection = app.staticTexts["activity.connection-status"]
        XCTAssertTrue(connection.waitForExistence(timeout: 15), "The live connection status should appear after pairing.\n\(app.debugDescription)")
        XCTAssertTrue(connection.label.hasPrefix("Connected"), "The live host did not connect: \(connection.label)\n\(app.debugDescription)")
        XCTAssertTrue(app.staticTexts["WORKERS · 1"].waitForExistence(timeout: 20), "The initial snapshot should include the host worktree before the fake terminal event.\n\(app.debugDescription)")
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "activity.worker-detail.worktree:e2e-link-worktree").firstMatch.waitForExistence(timeout: 10), "The host worktree should appear as a worker.\n\(app.debugDescription)")
        chooseSuite(app, "creative")
        openProjects(app)
        let e2eProject = app.buttons["project.row.e2e-project"]
        XCTAssertTrue(e2eProject.waitForExistence(timeout: 10), "The host project from the initial snapshot should appear in Projects.\n\(app.debugDescription)")
        e2eProject.tap()
        XCTAssertTrue(app.descendants(matching: .any)["creator.workspace"].waitForExistence(timeout: 10))
        openRuns(app)
        XCTAssertTrue(app.staticTexts["Mobile Link E2E"].waitForExistence(timeout: 10), "Project Activity should retain its running mission.\n\(app.debugDescription)")
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(app.descendants(matching: .any)["creator.workspace"].waitForExistence(timeout: 8))
        attachScreenshot(app, name: "screen-paired-home")
        openSettings(app)
        let currentDeviceName = app.staticTexts["settings.device-name-current"]
        XCTAssertTrue(currentDeviceName.waitForExistence(timeout: 10))
        XCTAssertFalse(currentDeviceName.label.contains("This iPhone"))
        let newDeviceName = app.textFields["settings.device-name"]
        XCTAssertTrue(newDeviceName.waitForExistence(timeout: 5))
        newDeviceName.tap()
        newDeviceName.typeText("E2E renamed iPhone")
        app.buttons["settings.save-device-name"].tap()
        XCTAssertTrue(app.staticTexts["settings.device-name-current"].waitForExistence(timeout: 5))
        let names = try await hostDeviceNames()
        XCTAssertTrue(names.contains("E2E renamed iPhone"), "The host Devices list should show the phone's renamed device.")
        openRuns(app)
        XCTAssertTrue(app.staticTexts["WORKERS · 1"].waitForExistence(timeout: 8))
        try await signalInitialSnapshot()

        let workerCard = app.buttons["activity.worker-detail.terminal-e2e"]
        XCTAssertTrue(workerCard.waitForExistence(timeout: 75), "The worker.changed event should add the worker after the next throttled host refresh.")
        app.buttons["activity.worker-detail.terminal-e2e"].tap()

        let message = app.descendants(matching: .any).matching(identifier: "worker.message").firstMatch
        XCTAssertTrue(message.waitForExistence(timeout: 10))
        message.tap()
        message.typeText("link-e2e-message")
        app.buttons["worker.send"].tap()

        let disconnected = NSPredicate(format: "label CONTAINS[c] 'reconnect' OR label CONTAINS[c] 'offline'")
        await fulfillment(of: [XCTNSPredicateExpectation(predicate: disconnected, object: connection)], timeout: 60)

        let connected = NSPredicate(format: "label BEGINSWITH[c] 'Connected'")
        await fulfillment(of: [XCTNSPredicateExpectation(predicate: connected, object: connection)], timeout: 90)

        app.buttons["worker.back-to-activity"].tap()
        XCTAssertEqual(app.buttons.matching(identifier: "activity.worker-detail.terminal-e2e").count, 1)
        attachScreenshot(app, name: "screen-live-activity")

        chooseSuite(app, "action")
        openProjects(app)
        app.buttons["project.row.e2e-project"].tap()
        openProjectTools(app)
        app.buttons["Conversation"].tap()
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "studio.composer").firstMatch.waitForExistence(timeout: 20))
        attachScreenshot(app, name: "screen-live-studio")

        openProjectTools(app)
        app.buttons["Changes"].tap()
        let changedFile = app.descendants(matching: .any).matching(identifier: "changes.file.review.txt").firstMatch
        XCTAssertTrue(changedFile.waitForExistence(timeout: 40))
        changedFile.tap()
        XCTAssertTrue(app.staticTexts["+Changed by the local host fixture."].waitForExistence(timeout: 10))
        attachScreenshot(app, name: "screen-live-changes")

        openLibraryTool(app, feature: "automations")
        let automation = app.switches["automation.toggle.automation-e2e"]
        XCTAssertTrue(automation.waitForExistence(timeout: 15))
        automation.tap()
        XCTAssertTrue(app.staticTexts["Daily review"].exists)
        attachScreenshot(app, name: "screen-live-automations")

        openLibraryTool(app, feature: "appearance")
        XCTAssertTrue(app.staticTexts["#5478aa"].waitForExistence(timeout: 15))
        attachScreenshot(app, name: "screen-live-appearance")

        openLibraryTool(app, feature: "assets")
        XCTAssertTrue(app.buttons["assets.import-file"].waitForExistence(timeout: 15))
        attachScreenshot(app, name: "screen-live-assets")

        openLibraryTool(app, feature: "generations")
        let unavailable = app.descendants(matching: .any).matching(identifier: "feature.unavailable").firstMatch
        XCTAssertTrue(unavailable.waitForExistence(timeout: 10))
        XCTAssertEqual(unavailable.label, "Not available on this computer yet")
        attachScreenshot(app, name: "screen-live-generations-unavailable")

        XCUIDevice.shared.press(.home)
        try await signalPushReady()
        let notification = springboard.staticTexts["Open live worker"]
        XCTAssertTrue(notification.waitForExistence(timeout: 30), "The simulator did not receive the test push.\n\(springboard.debugDescription)")
        for _ in 0..<6 where !app.staticTexts["E2E worker"].exists {
            if notification.waitForExistence(timeout: 8), notification.isHittable { notification.tap() }
            _ = app.staticTexts["E2E worker"].waitForExistence(timeout: 4)
        }
        XCTAssertTrue(app.staticTexts["E2E worker"].waitForExistence(timeout: 30), "The notification did not open its worker recordRef.\n\(app.debugDescription)")
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "worker.message").firstMatch.waitForExistence(timeout: 15))
    }

    @MainActor
    private func createPairingCode() async throws -> String {
        guard let hostURL = ProcessInfo.processInfo.environment["HARNESS_TEST_HOST_URL"],
              let url = URL(string: "\(hostURL)/api/pairings") else {
            throw XCTSkip("The local Harness host is started by ios/scripts/e2e.sh")
        }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data("{}".utf8)
        let data: Data
        let response: URLResponse
        do { (data, response) = try await URLSession.shared.data(for: request) }
        catch { throw XCTSkip("The local Harness host is started by ios/scripts/e2e.sh") }
        let httpResponse = try XCTUnwrap(response as? HTTPURLResponse)
        XCTAssertEqual(httpResponse.statusCode, 201)
        return try JSONDecoder().decode(PairingOfferResponse.self, from: data).code
    }

    @MainActor
    private func signalInitialSnapshot() async throws {
        let controlURL = try XCTUnwrap(ProcessInfo.processInfo.environment["HARNESS_TEST_CONTROL_URL"])
        let url = try XCTUnwrap(URL(string: "\(controlURL)/snapshot-ready"))
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        let (_, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204)
    }

    @MainActor
    private func signalPushReady() async throws {
        let controlURL = try XCTUnwrap(ProcessInfo.processInfo.environment["HARNESS_TEST_CONTROL_URL"])
        let url = try XCTUnwrap(URL(string: "\(controlURL)/push-ready"))
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        let (_, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204)
    }

    @MainActor
    private func openLibraryTool(_ app: XCUIApplication, feature: String) {
        let labels = ["automations": "Automations", "appearance": "Appearance", "assets": "Assets", "generations": "Generations"]
        chooseSuite(app, "creative")
        openProjectTools(app)
        app.buttons[labels[feature] ?? feature].tap()
    }

    @MainActor
    private func launchDemo(_ app: XCUIApplication) {
        app.launch()
    }

    @MainActor
    private func makeApp() -> XCUIApplication {
        let environment = ProcessInfo.processInfo.environment
        let app = XCUIApplication()
        app.launchEnvironment["HARNESS_TESTING"] = "1"
        app.launchEnvironment["HARNESS_FORCE_DEMO"] = "1"
        for key in ["HARNESS_TEST_RELAY_URL", "HARNESS_TEST_HOST_URL", "HARNESS_TEST_CONTROL_URL", "HARNESS_TEST_APNS_TOKEN", "HARNESS_HOME"] {
            if let value = environment[key] { app.launchEnvironment[key] = value }
        }
        return app
    }

    @MainActor
    private func hostDeviceNames() async throws -> [String] {
        let hostURL = try XCTUnwrap(ProcessInfo.processInfo.environment["HARNESS_TEST_HOST_URL"])
        let url = try XCTUnwrap(URL(string: "\(hostURL)/api/devices"))
        let (data, response) = try await URLSession.shared.data(from: url)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        return try JSONDecoder().decode(DeviceNamesResponse.self, from: data).devices.map(\.name)
    }

    private func assertLocalTestTargets() throws {
        let environment = ProcessInfo.processInfo.environment
        let keys = ["HARNESS_TEST_RELAY_URL", "HARNESS_TEST_HOST_URL", "HARNESS_TEST_CONTROL_URL"]
        let urls = try keys.map { key -> URLComponents in
            let value = try XCTUnwrap(environment[key], "\(key) must be injected by an iOS test script")
            let components = try XCTUnwrap(URLComponents(string: value))
            XCTAssertEqual(components.scheme, "http", "\(key) must use local HTTP")
            XCTAssertTrue(["127.0.0.1", "localhost", "::1"].contains(components.host?.lowercased() ?? ""), "\(key) must target loopback")
            XCTAssertNotNil(components.port, "\(key) must use a random local port")
            XCTAssertNotEqual(components.port, 4545, "Tests must never target the owner's default host port")
            XCTAssertNotEqual(components.host, "harness-relay.onrender.com", "Tests must never target the production relay")
            return components
        }
        XCTAssertEqual(Set(urls.compactMap(\.port)).count, 3, "Each local test service must use its own random port")
        let home = try XCTUnwrap(environment["HARNESS_HOME"], "Tests must use a temporary HARNESS_HOME")
        XCTAssertFalse(URL(fileURLWithPath: home).standardizedFileURL.path.hasSuffix("/.harness"))
    }

    @MainActor
    private func attachScreenshot(_ app: XCUIApplication, name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}

private struct PairingOfferResponse: Decodable {
    let code: String
}

private struct DeviceNamesResponse: Decodable {
    let devices: [DeviceNameRecord]
}

private struct DeviceNameRecord: Decodable {
    let name: String
}
