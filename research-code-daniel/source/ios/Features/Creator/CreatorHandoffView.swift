import SwiftUI

struct CreatorHandoff: Decodable, Identifiable {
    struct Brief: Decodable { let id: String; let version: Int; let title: String; let sha256: String }
    struct Asset: Decodable { let assetId: String; let sha256: String }
    let handoffId: String
    let brief: Brief
    let assets: [Asset]
    let copy: [String]
    let aspectRatio: String
    let durationMs: Int64
    let sha256: String
    var id: String { handoffId }
}

struct CreatorHandoffView: View {
    @Environment(HarnessStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let projectId: String
    let briefID: String
    let version: Int
    let sourceIDs: [String]
    @State private var selected: Set<String> = []
    @State private var assets: [AssetRecord] = []
    @State private var copy = ""
    @State private var handoff: CreatorHandoff?
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                if let handoff {
                    Section("Ready to create") {
                        Text(handoff.brief.title).font(.headline)
                        Text("Version \(handoff.brief.version) · \(handoff.assets.count) references")
                        Text("\(handoff.aspectRatio) · \(handoff.durationMs / 1000) seconds")
                        ForEach(handoff.copy, id: \.self) { Text($0) }
                    }
                    Button("Open generator") {
                        store.creative.generationHandoffs[projectId] = handoff
                        dismiss()
                        store.navigate(to: .feature(projectId: projectId, feature: .generations))
                    }
                    Button("Discuss with copilot") {
                        store.studio.seedDraft("Use the approved brief “\(handoff.brief.title)” (version \(handoff.brief.version), handoff \(handoff.handoffId)). Reference assets: \(handoff.assets.map(\.assetId).joined(separator: ", ")).", projectId: projectId, mode: .creative)
                        dismiss()
                        store.navigate(to: .studio(projectId: projectId))
                    }
                } else {
                    Section("Reference media") {
                        ForEach(assets.filter { sourceIDs.contains($0.id) }) { asset in
                            Button {
                                if selected.contains(asset.id) { selected.remove(asset.id) } else { selected.insert(asset.id) }
                            } label: {
                                HStack {
                                    Text(asset.name)
                                    Spacer()
                                    Image(systemName: selected.contains(asset.id) ? "checkmark.circle.fill" : "circle")
                                }.frame(minHeight: 44).contentShape(Rectangle())
                            }.buttonStyle(.plain)
                        }
                    }
                    Text("Choose up to 16 reference assets for generation.").font(.footnote).foregroundStyle(.secondary)
                    Section("Copy") { TextField("One line per variation", text: $copy, axis: .vertical).lineLimit(4...12) }
                    Text("This package pins the approved brief, selected references, and their hashes. New brief edits do not change it.").font(.footnote).foregroundStyle(.secondary)
                }
                if let error { Text(error).foregroundStyle(HarnessTokens.danger) }
            }
            .navigationTitle("Creative handoff")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(handoff == nil ? "Cancel" : "Done") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    if handoff == nil { Button("Create") { Task { await create() } }.disabled(busy || selected.isEmpty || selected.count > 16) }
                }
            }
            .task {
                selected = Set(sourceIDs)
                do { assets = try await store.personal.read("creator.assets", ["projectId": .string(projectId)]) }
                catch { self.error = error.localizedDescription }
            }
        }
    }

    private func create() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            handoff = try await store.personal.mutate("creator.handoff", ["projectId": .string(projectId), "id": .string(briefID), "version": .number(Double(version)), "selected": .array(selected.sorted().map(JSONValue.string)), "copy": .array(copy.components(separatedBy: .newlines).filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }.map(JSONValue.string))])
        } catch { self.error = error.localizedDescription }
    }
}
