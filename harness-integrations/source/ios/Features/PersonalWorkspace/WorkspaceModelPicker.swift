import SwiftUI

struct WorkspaceModelChoice: Decodable, Identifiable, Sendable {
    let provider: String
    let accountId: String
    let model: String
    let name: String
    let isDefault: Bool

    var target: WorkspaceTarget { WorkspaceTarget(provider: provider, accountId: accountId, model: model) }
    var id: WorkspaceTarget { target }

    static func current(_ choices: [Self]) -> [Self] {
        let preferred = ["gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-luna"]
        var seen: Set<WorkspaceTarget> = []
        return choices.filter { choice in
            guard choice.provider == "codex", seen.insert(choice.target).inserted else { return false }
            if preferred.contains(choice.model) { return true }
            let parts = choice.model.split(separator: "-")
            guard parts.count >= 2, parts[0] == "gpt" else { return false }
            let version = parts[1].split(separator: ".")
            guard let major = version.first.flatMap({ Int($0) }) else { return false }
            return major > 6 || (major == 6 && version.count > 1 && (Int(version[1]) ?? 0) >= 1)
        }.sorted {
            let left = preferred.firstIndex(of: $0.model) ?? preferred.count
            let right = preferred.firstIndex(of: $1.model) ?? preferred.count
            if left != right { return left < right }
            if $0.model != $1.model { return $0.model.localizedStandardCompare($1.model) == .orderedDescending }
            return $0.accountId < $1.accountId
        }
    }
}

struct WorkspaceModelPicker: View {
    @Binding var target: WorkspaceTarget
    let choices: [WorkspaceModelChoice]
    var isLoading = false

    private var selection: Binding<WorkspaceTarget?> {
        Binding(get: { choices.contains { $0.target == target } ? target : nil }, set: { if let value = $0 { target = value } })
    }

    var body: some View {
        Picker(selection: selection) {
            Text("Choose a model").tag(Optional<WorkspaceTarget>.none)
            ForEach(choices) { choice in
                VStack(alignment: .leading) {
                    Text(choice.model)
                    if Set(choices.map(\.accountId)).count > 1 {
                        Text(choice.accountId).font(.caption).foregroundStyle(.secondary)
                    }
                }
                .tag(Optional(choice.target))
                .accessibilityIdentifier("inbox.model.\(choice.model)")
            }
        } label: {
            HStack(spacing: 8) {
                Text("Model")
                if isLoading { ProgressView().controlSize(.small) }
            }
        }
        .pickerStyle(.navigationLink)
        .accessibilityIdentifier("inbox.profile.model")
    }
}
