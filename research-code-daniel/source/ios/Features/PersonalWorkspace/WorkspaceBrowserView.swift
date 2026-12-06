import SwiftUI

struct WorkspaceBrowserView: View {
    @Environment(HarnessStore.self) private var store
    let workerId: String

    var body: some View {
        let client = store.personal.client
        AgentBrowserView(workerId: workerId) { action, input, idem in
            try await client.workspaceRequest(action: action, input: .object(input), idem: idem)
        }
    }
}
