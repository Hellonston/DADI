import Foundation
import Testing
@testable import Harness

actor BrowserTestRequests {
    struct Call: Sendable { let action: String; let input: [String: JSONValue]; let idem: String? }
    private(set) var calls: [Call] = []
    private var owner: String? = "agent"
    private var failOpen = false
    private var loseOpenResponse = false

    func failNextOpen() { failOpen = true }
    func loseNextOpenResponse() { loseOpenResponse = true }

    func request(_ action: String, _ input: [String: JSONValue], _ idem: String?) async throws -> JSONValue {
        calls.append(Call(action: action, input: input, idem: idem))
        if action == "browser.open" {
            if failOpen { failOpen = false; throw URLError(.networkConnectionLost) }
            owner = "human"
            if loseOpenResponse { loseOpenResponse = false; throw URLError(.networkConnectionLost) }
        }
        if action == "browser.close" { owner = "agent" }
        if action != "browser.watch" { return .object([:]) }
        return .object([
            "state": .string(owner == "human" ? "controlling" : "watching"),
            "owner": owner.map(JSONValue.string) ?? .null,
            "sessionId": .string("session"), "runId": .string("run"),
            "data": .null, "mediaType": .string("image/jpeg"),
            "width": .number(1280), "height": .number(800),
            "url": .string("https://example.com/"), "title": .string("Agent page"), "activity": .null,
        ])
    }
}

@MainActor
struct AgentBrowserTests {
    @Test
    func observingNeverOpensOrClosesTheAgentBrowser() async {
        let requests = BrowserTestRequests()
        let browser = AgentBrowserStore(workerId: "agent", request: requests.request)
        await browser.refresh()
        await browser.command(["type": .string("text"), "text": .string("blocked")])
        await browser.releaseControl()
        #expect(browser.status == "Watching agent")
        #expect(!browser.hasControl)
        #expect(await requests.calls.map(\.action) == ["browser.watch"])
        #expect(await requests.calls.first?.idem == nil)
    }

    @Test
    func explicitControlAllowsInputAndReturnsToWatching() async {
        let requests = BrowserTestRequests()
        let browser = AgentBrowserStore(workerId: "agent", request: requests.request)
        await browser.takeControl()
        #expect(browser.hasControl)
        await browser.command(["type": .string("scroll"), "y": .number(100)])
        await browser.releaseControl()
        #expect(!browser.hasControl)
        #expect(browser.status == "Watching agent")
        let mutations = await requests.calls.filter { $0.idem != nil }
        #expect(mutations.map(\.action) == ["browser.open", "browser.command", "browser.close"])
        #expect(mutations.allSatisfy { $0.input["workerId"] == .string("agent") })
    }

    @Test
    func uncertainTakeoverRetriesWithTheSameReceipt() async {
        let requests = BrowserTestRequests()
        await requests.failNextOpen()
        let browser = AgentBrowserStore(workerId: "agent", request: requests.request)
        await browser.takeControl()
        #expect(!browser.hasControl)
        #expect(browser.error != nil)
        await browser.takeControl()
        #expect(browser.hasControl)
        let opens = await requests.calls.filter { $0.action == "browser.open" }
        #expect(opens.count == 2)
        #expect(opens[0].idem == opens[1].idem)
    }

    @Test
    func closingAfterALostTakeoverResponseReturnsControlToTheAgent() async {
        let requests = BrowserTestRequests()
        await requests.loseNextOpenResponse()
        let browser = AgentBrowserStore(workerId: "agent", request: requests.request)
        await browser.takeControl()
        #expect(!browser.hasControl)
        #expect(browser.needsRelease)
        await browser.releaseControl()
        #expect(!browser.needsRelease)
        #expect(browser.status == "Watching agent")
        #expect(await requests.calls.map(\.action) == ["browser.open", "browser.close", "browser.watch"])
    }
}
