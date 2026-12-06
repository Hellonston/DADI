import XCTest

final class LiveGenerationTests: LiveHostTestCase {
    private func element(_ app: XCUIApplication, _ identifier: String) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    @MainActor
    private func openGenerations(_ app: XCUIApplication) {
        openCreativeLibrary(app)
        app.buttons["creative.action.generate"].tap()
    }

    @MainActor
    func testGenerationsListPlaySelectAndUnavailableSubmission() async throws {
        let app = makeApp()
        try await launchPaired(app)
        openGenerations(app)

        XCTAssertFalse(element(app, "feature.unavailable").exists, "The host advertises generation.v1.")
        let livePrompt = element(app, "generation.prompt.01JOB000000000000000000001")
        XCTAssertTrue(livePrompt.waitForExistence(timeout: 20), "The seeded generation should be listed.\n\(app.debugDescription)")
        XCTAssertEqual(livePrompt.label, "a fox in snow")
        let sampleBadge = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Sample")).firstMatch
        XCTAssertTrue(sampleBadge.waitForExistence(timeout: 10), "The fake-provider record shows a Sample badge.\n\(app.debugDescription)")

        let play = element(app, "generation.take.play.out_1")
        XCTAssertTrue(play.waitForExistence(timeout: 10), "Take play button.\n\(app.debugDescription)")
        play.tap()
        XCTAssertTrue(element(app, "generation.player.image").waitForExistence(timeout: 20), "The take should render from asset.read.\n\(app.debugDescription)")
        element(app, "generation.player.done").tap()

        let select = element(app, "generation.take.select.out_2")
        XCTAssertTrue(select.waitForExistence(timeout: 10))
        select.tap()
        XCTAssertTrue(element(app, "generation.take.selected.out_2").waitForExistence(timeout: 20), "The selection should be confirmed.\n\(app.debugDescription)")

        XCTAssertTrue(element(app, "generations.submit-unavailable").waitForExistence(timeout: 10))
        XCTAssertFalse(element(app, "generations.generate").exists)
        attachScreenshot(app, name: "screen-live-generation")
    }

    @MainActor
    func testCompareLinkedGenerationSelectsTakeFromHost() async throws {
        let environment = ProcessInfo.processInfo.environment
        guard let jobId = environment["HARNESS_TEST_COMPARE_JOB_ID"], !jobId.isEmpty, !jobId.hasPrefix("$("),
              let takeId = environment["HARNESS_TEST_COMPARE_TAKE_ID"], !takeId.isEmpty, !takeId.hasPrefix("$(") else {
            throw XCTSkip("The compare selection fixture is injected by scripts/generation-link-e2e.sh")
        }
        let app = makeApp()
        try await launchPaired(app)
        openGenerations(app)

        let generation = element(app, "generation.prompt.\(jobId)")
        XCTAssertTrue(generation.waitForExistence(timeout: 20), "The comparison generation should be listed.\n\(app.debugDescription)")
        XCTAssertTrue(element(app, "generation.sample.\(jobId)").exists, "The fake-provider comparison must remain labelled as a sample.")
        let select = element(app, "generation.take.select.\(takeId)")
        XCTAssertTrue(select.waitForExistence(timeout: 10), "The comparison take should be selectable.\n\(app.debugDescription)")
        select.tap()
        XCTAssertTrue(element(app, "generation.take.selected.\(takeId)").waitForExistence(timeout: 20), "The host should confirm the selected comparison take.\n\(app.debugDescription)")
    }
}
