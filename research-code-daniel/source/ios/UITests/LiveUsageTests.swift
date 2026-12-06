import XCTest

final class LiveUsageTests: LiveHostTestCase {
    @MainActor
    func testUsageSummaryRendersAndProviderLimitErrorShowsCooldown() async throws {
        let app = makeApp()
        try await launchPaired(app)

        let usage = app.descendants(matching: .any).matching(identifier: "activity.usage").firstMatch
        XCTAssertTrue(usage.waitForExistence(timeout: 20))
        XCTAssertTrue(app.staticTexts["fixture-provider · local-test"].waitForExistence(timeout: 20), "Usage should render the provider account.\n\(app.debugDescription)")
        XCTAssertTrue(app.staticTexts["Used 2 of 10 requests"].exists)
        XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'activity.usage.cooldown.'")).firstMatch.exists, "No cooldown before any provider error.")

        openStudio(app, projectRowPrefix: codexAppProjectRow)
        type("trigger LIMIT", into: composer(app))
        app.buttons["studio.send"].tap()
        XCTAssertTrue(app.staticTexts["Error: 429 rate limit reached for fake-claude. Retry after the cooldown."].waitForExistence(timeout: 60), "The provider error should appear in the session.\n\(app.debugDescription)")

        openRuns(app)
        let cooldown = app.descendants(matching: .any).matching(identifier: "activity.usage.cooldown.fake-claude").firstMatch
        XCTAssertTrue(cooldown.waitForExistence(timeout: 60), "The limit error should show the cooldown state.\n\(app.debugDescription)")
        XCTAssertTrue(app.staticTexts["fake-claude · e2e"].exists)
        XCTAssertTrue(app.staticTexts["Used 10 of 10 requests"].exists)
        for _ in 0..<8 where !cooldown.isHittable { app.swipeUp() }
        attachScreenshot(app, name: "screen-live-usage")
    }
}
