import Foundation
import XCTest

@MainActor
class LiveHostTestCase: XCTestCase {
    override func setUpWithError() throws {
        try super.setUpWithError()
        continueAfterFailure = false
        let environment = ProcessInfo.processInfo.environment
        for key in ["HARNESS_TEST_RELAY_URL", "HARNESS_TEST_HOST_URL", "HARNESS_TEST_CONTROL_URL"] {
            guard let value = environment[key], let components = URLComponents(string: value) else {
                throw XCTSkip("\(key) is injected by ios/scripts/e2e.sh")
            }
            XCTAssertEqual(components.scheme, "http", "\(key) must use local HTTP")
            XCTAssertTrue(["127.0.0.1", "localhost", "::1"].contains(components.host?.lowercased() ?? ""), "\(key) must target loopback")
            XCTAssertNotEqual(components.port, 4545, "Tests must never target the owner's default host port")
        }
        let home = try XCTUnwrap(environment["HARNESS_HOME"], "Tests must use a temporary HARNESS_HOME")
        XCTAssertFalse(URL(fileURLWithPath: home).standardizedFileURL.path.hasSuffix("/.harness"))
    }

    func makeApp() -> XCUIApplication {
        let environment = ProcessInfo.processInfo.environment
        let app = XCUIApplication()
        app.launchEnvironment["HARNESS_TESTING"] = "1"
        app.launchEnvironment["HARNESS_FORCE_DEMO"] = "1"
        for key in ["HARNESS_TEST_RELAY_URL", "HARNESS_TEST_HOST_URL", "HARNESS_TEST_CONTROL_URL", "HARNESS_HOME"] {
            if let value = environment[key] { app.launchEnvironment[key] = value }
        }
        return app
    }

    func launchPaired(_ app: XCUIApplication) async throws {
        app.launchEnvironment["HARNESS_TEST_PAIRING_CODE"] = try await createPairingCode()
        if app.state != .notRunning { app.terminate() }
        app.launch()
        XCTAssertTrue(app.staticTexts["Activity"].waitForExistence(timeout: 30), "Pairing did not open live Activity.\n\(app.debugDescription)")
        let connection = app.staticTexts["activity.connection-status"]
        XCTAssertTrue(connection.waitForExistence(timeout: 20))
        let connected = NSPredicate(format: "label BEGINSWITH[c] 'Connected'")
        await fulfillment(of: [XCTNSPredicateExpectation(predicate: connected, object: connection)], timeout: 30)
    }

    func selectMode(_ app: XCUIApplication, _ mode: String) {
        chooseSuite(app, mode)
    }

    func openStudio(_ app: XCUIApplication, projectRowPrefix: String = "project.row.e2e-project") {
        openProjects(app)
        let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", projectRowPrefix)).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 15))
        row.tap()
        openProjectTools(app)
        app.buttons["Conversation"].tap()
        XCTAssertTrue(composer(app).waitForExistence(timeout: 30))
    }

    func openCreativeLibrary(_ app: XCUIApplication, projectRow: String = "project.row.e2e-project") {
        chooseSuite(app, "creative")
        openProjects(app)
        let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", projectRow)).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 15))
        row.tap()
        openProjectTools(app)
        app.buttons["Library"].tap()
        XCTAssertTrue(app.buttons["creative.action.generate"].waitForExistence(timeout: 10))
    }

    var codexAppProjectRow: String { injected("HARNESS_TEST_FAKE_APP_PROJECT_ROW") }
    var claudeAppProjectRow: String { injected("HARNESS_TEST_CLAUDE_APP_PROJECT_ROW") }

    private func injected(_ key: String) -> String {
        let value = ProcessInfo.processInfo.environment[key] ?? ""
        XCTAssertFalse(value.isEmpty || value.hasPrefix("$("), "\(key) must be injected by ios/scripts/e2e.sh")
        return value
    }

    func composer(_ app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: "studio.composer").firstMatch
    }

    func type(_ text: String, into field: XCUIElement) {
        field.tap()
        field.typeText(text)
    }

    func attachScreenshot(_ app: XCUIApplication, name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func createPairingCode() async throws -> String {
        let hostURL = try XCTUnwrap(ProcessInfo.processInfo.environment["HARNESS_TEST_HOST_URL"])
        var request = URLRequest(url: try XCTUnwrap(URL(string: "\(hostURL)/api/pairings")))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data("{}".utf8)
        let (data, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 201)
        struct Offer: Decodable { let code: String }
        return try JSONDecoder().decode(Offer.self, from: data).code
    }

    func revokeLatestPairedDevice() async throws {
        let hostURL = try XCTUnwrap(ProcessInfo.processInfo.environment["HARNESS_TEST_HOST_URL"])
        let (data, response) = try await URLSession.shared.data(from: try XCTUnwrap(URL(string: "\(hostURL)/api/devices")))
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let result = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        let devices = try XCTUnwrap(result?["devices"] as? [[String: Any]])
        let currentDevice = devices.last(where: { $0["online"] as? Bool == true }) ?? devices.last
        let deviceId = try XCTUnwrap(currentDevice?["id"] as? String)
        var request = URLRequest(url: try XCTUnwrap(URL(string: "\(hostURL)/api/devices/\(deviceId)")))
        request.httpMethod = "DELETE"
        let (_, revokeResponse) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((revokeResponse as? HTTPURLResponse)?.statusCode, 200)
    }
}
