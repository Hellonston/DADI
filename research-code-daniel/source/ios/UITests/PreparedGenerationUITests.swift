import XCTest

final class PreparedGenerationUITests: XCTestCase {
    @MainActor
    func testDiscoveredModelsShowAnEstimateBeforeTheSampleRequestStarts() throws {
        let bundle = Bundle(for: Self.self)
        let workspaceFile = try XCTUnwrap(bundle.url(forResource: "workspace", withExtension: "json"))
        let generationFile = try XCTUnwrap(bundle.url(forResource: "generation-submission", withExtension: "json"))
        var fixture = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: workspaceFile)) as? [String: Any])
        fixture["generation"] = try JSONSerialization.jsonObject(with: Data(contentsOf: generationFile))
        let app = XCUIApplication()
        app.launchEnvironment["HARNESS_TESTING"] = "1"
        for key in ["HARNESS_TEST_RELAY_URL", "HARNESS_TEST_HOST_URL", "HARNESS_TEST_CONTROL_URL", "HARNESS_HOME"] {
            if let value = ProcessInfo.processInfo.environment[key] { app.launchEnvironment[key] = value }
        }
        app.launchArguments += ["--workspace-fixture", try JSONSerialization.data(withJSONObject: fixture).base64EncodedString()]
        app.launch()
        chooseSuite(app, "creative")
        app.buttons["Generate"].tap()
        let prompt = app.textFields["generations.prompt"]
        XCTAssertTrue(prompt.waitForExistence(timeout: 10))
        prompt.tap()
        prompt.typeText("Neon city")
        app.buttons["generations.prepare"].tap()
        XCTAssertTrue(app.navigationBars["Confirm generation"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Sample estimate"].exists)
        let estimate = app.descendants(matching: .any).matching(identifier: "generations.confirm.estimate").firstMatch
        XCTAssertTrue(estimate.label.contains("12 credits"), app.debugDescription)
        XCTAssertTrue(app.staticTexts["Neon city"].exists)
        XCTAssertFalse(app.descendants(matching: .any)["generation.prompt.fixture-generation"].exists)
        app.buttons["generations.confirm.start"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["generation.prompt.fixture-generation"].waitForExistence(timeout: 10))
        let image = XCTAttachment(screenshot: app.screenshot())
        image.name = "creator-generation-confirmed"
        image.lifetime = .keepAlways
        add(image)
    }
}
