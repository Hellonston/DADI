import SwiftUI

struct ProjectToolsView: View {
    @Environment(HarnessStore.self) private var store
    let projectId: String

    private var tools: [ProjectFeature] {
        store.mode == .action ? [.changes, .assets] : [.assets, .generations, .timeline, .exports, .changes, .automations, .appearance]
    }

    var body: some View {
        List {
            Section("Work") {
                Button("Conversation", systemImage: "bubble.left.and.bubble.right") { store.navigate(to: .studio(projectId: projectId)) }
                Button("Runs and workers", systemImage: "waveform.path") { store.navigate(to: .activity(projectId: projectId)) }
            }
            Section(store.mode == .creative ? "Creative tools" : "Project tools") {
                ForEach(tools) { feature in
                    Button(feature.title, systemImage: feature.symbol) {
                        store.navigate(to: feature == .changes ? .changes(projectId: projectId) : .feature(projectId: projectId, feature: feature))
                    }
                }
                if store.mode == .creative {
                    Button("Library", systemImage: "photo.on.rectangle.angled") { store.navigate(to: .creativeLibrary(projectId: projectId)) }
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(HarnessTokens.background)
        .navigationTitle("Project tools")
        .navigationBarTitleDisplayMode(.inline)
    }
}
