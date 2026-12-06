import XCTest

final class LiveProjectsTests: LiveHostTestCase {
    @MainActor
    func testCloneLocalBareRepositoryAndOpenExistingFolder() async throws {
        let cloneURL = try XCTUnwrap(ProcessInfo.processInfo.environment["HARNESS_TEST_CLONE_URL"], "HARNESS_TEST_CLONE_URL is injected by ios/scripts/e2e.sh")
        let folder = try XCTUnwrap(ProcessInfo.processInfo.environment["HARNESS_TEST_FOLDER_PATH"], "HARNESS_TEST_FOLDER_PATH is injected by ios/scripts/e2e.sh")
        let app = makeApp()
        try await launchPaired(app)

        try createProject(app, name: "Live clone", source: "clone", field: "project.clone-url", value: cloneURL)
        let cloned = projectRow(app, named: "Live clone")
        XCTAssertTrue(cloned.waitForExistence(timeout: 30), "The cloned project should be listed.\n\(app.debugDescription)")

        try createProject(app, name: "Live folder", source: "folder", field: "project.folder-path", value: folder)
        let opened = projectRow(app, named: "Live folder")
        XCTAssertTrue(opened.waitForExistence(timeout: 30), "The opened host folder should be listed.\n\(app.debugDescription)")
    }

    private func projectRow(_ app: XCUIApplication, named name: String) -> XCUIElement {
        openProjects(app)
        return app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'project.row.' AND label CONTAINS %@", name)).firstMatch
    }

    @MainActor
    private func createProject(_ app: XCUIApplication, name: String, source: String, field: String, value: String) throws {
        openProjects(app)
        app.buttons["projects.screen-new"].tap()
        let nameField = app.textFields["project.name"]
        XCTAssertTrue(nameField.waitForExistence(timeout: 10))
        type(name, into: nameField)
        app.buttons["project.source.\(source)"].tap()
        let sourceField = app.textFields[field]
        XCTAssertTrue(sourceField.waitForExistence(timeout: 5))
        type(value, into: sourceField)
        let create = app.buttons["project.create"]
        XCTAssertTrue(create.isEnabled)
        create.tap()
    }
}
