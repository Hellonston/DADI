import SwiftUI

struct ManagedIntegrationSections: View {
    @Environment(HarnessStore.self) private var store
    @Binding var connections: [ManagedIntegration]
    @Binding var error: String?
    @State private var keys: [String: String] = [:]
    @State private var pending: Set<String> = []

    var body: some View {
        Group {
            if let error { Text(error).foregroundStyle(.red).accessibilityIdentifier("integrations.error") }
                ForEach(connections) { connection in
                    Section(connection.name) {
                        Text(connection.statusText).accessibilityIdentifier("integration.status.\(connection.id)")
                        if let checkedAt = connection.checkedAt {
                            Text("Last checked: \(Date(timeIntervalSince1970: Double(checkedAt) / 1000).formatted())").font(.caption)
                        }
                        Text("Required access: \(connection.setup.permissions.joined(separator: ", "))")
                            .font(.subheadline)
                        if connection.state != "connected" {
                            Link("• Create your key on the provider website", destination: connection.setup.guideUrl)
                            SecureField(connection.setup.label, text: Binding(get: { keys[connection.id] ?? "" }, set: { keys[connection.id] = $0 }))
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .accessibilityIdentifier("integration.key.\(connection.id)")
                            Button("Connect and continue") { perform("connect", connection: connection) }
                                .disabled((keys[connection.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || pending.contains(connection.id))
                        } else {
                            Button("• Check connection") { perform("check", connection: connection) }
                                .disabled(pending.contains(connection.id))
                            Button("Disconnect", role: .destructive) { perform("disconnect", connection: connection) }
                                .disabled(pending.contains(connection.id))
                        }
                        Text("Connection check: \(connection.probeCost)").font(.caption)
                        ForEach(connection.actions.filter { $0.label == "Continue with your agent" }, id: \.url) { action in
                            Link("• \(action.label)", destination: action.url)
                        }
                    }.id(connection.id)
                }
        }
    }

    private func perform(_ action: String, connection: ManagedIntegration) {
        guard !pending.contains(connection.id), connection.hostId == (store.settings.pairedComputer?.hostId ?? store.settings.host?.hostId) else { return }
        pending.insert(connection.id)
        let secret = action == "connect" ? keys.removeValue(forKey: connection.id) : nil
        let workspace = store.personal
        Task {
            defer { pending.remove(connection.id) }
            do {
                var input: [String: JSONValue] = ["connectionId": .string(connection.id)]
                if let secret { input["secret"] = .string(secret) }
                let updated: ManagedIntegration = try await workspace.mutate("integrations.\(action)", input)
                guard store.personal === workspace, updated.hostId == (store.settings.pairedComputer?.hostId ?? store.settings.host?.hostId) else { return }
                connections = connections.map { $0.id == updated.id ? updated : $0 }
                error = nil
                await workspace.loadIntegrations(refresh: true)
            } catch {
                guard store.personal === workspace else { return }
                self.error = "Could not complete this action. Check the connection and try again."
            }
        }
    }
}
