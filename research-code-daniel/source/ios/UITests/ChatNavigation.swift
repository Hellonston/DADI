import XCTest

extension XCTestCase {
    @MainActor
    func showSuiteRoot(_ app: XCUIApplication) {
        for _ in 0..<8 {
            let inbox = app.buttons["destination.inbox"]
            let creator = app.descendants(matching: .any)["creator.workspace"]
            if (inbox.exists && inbox.isHittable) || (creator.exists && creator.isHittable) { return }
            if app.buttons["inbox.back"].exists {
                app.buttons["inbox.back"].tap()
                continue
            }
            let back = app.navigationBars.buttons.firstMatch
            guard back.waitForExistence(timeout: 3) else {
                XCTFail("The suite root is unreachable.\n\(app.debugDescription)")
                return
            }
            back.tap()
        }
        XCTFail("The navigation path did not return to the suite root.")
    }

    @MainActor
    func chooseSuite(_ app: XCUIApplication, _ mode: String) {
        showSuiteRoot(app)
        let selector = app.buttons["suite.selector"]
        XCTAssertTrue(selector.waitForExistence(timeout: 10))
        selector.tap()
        app.buttons["mode.\(mode)"].tap()
    }

    @MainActor
    func openProjectTools(_ app: XCUIApplication) {
        showSuiteRoot(app)
        if app.buttons["destination.agents"].exists { app.buttons["destination.agents"].tap() }
        let tools = app.buttons["workspace.tools"]
        XCTAssertTrue(tools.waitForExistence(timeout: 8))
        tools.tap()
        app.buttons["workspace.open-tools"].tap()
    }

    @MainActor
    func openProjects(_ app: XCUIApplication) {
        showSuiteRoot(app)
        if app.buttons["destination.agents"].exists { app.buttons["destination.agents"].tap() }
        app.buttons["workspace.project"].tap()
        app.buttons["Manage projects"].tap()
        XCTAssertTrue(app.buttons["projects.screen-new"].waitForExistence(timeout: 10))
    }

    @MainActor
    func openRuns(_ app: XCUIApplication) {
        openProjectTools(app)
        app.buttons["Runs and workers"].tap()
    }

    @MainActor
    func openSettings(_ app: XCUIApplication) {
        showSuiteRoot(app)
        let gear = app.buttons["suite.settings"]
        XCTAssertTrue(gear.waitForExistence(timeout: 10))
        gear.tap()
    }
}
