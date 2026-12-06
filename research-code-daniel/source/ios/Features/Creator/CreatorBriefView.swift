import SwiftUI

struct CreatorBriefSummary: Decodable, Identifiable {
    let id: String
    let title: String
    let version: Int
    let state: String
}

private struct CreatorBriefDocument: Decodable {
    struct Version: Decodable, Identifiable {
        let version: Int
        let sha256: String
        let state: String
        let content: Content
        var id: Int { version }
    }
    struct Content: Decodable {
        struct Observation: Decodable { let assetId: String; let text: String; let timeMs: Int64? }
        struct Claim: Decodable { let quote: String; let status: String }
        struct Interpretation: Decodable {
            struct Item: Decodable { let text: String }
            let hooks: [Item]
            let angles: [Item]
            let shots: [Item]
        }
        struct Deliverable: Decodable { let aspectRatio: String; let durationMs: Int64 }
        let title: String
        let sources: [String]
        let observations: [Observation]
        let claims: [Claim]
        let interpretations: Interpretation
        let deliverable: Deliverable
    }
    let id: String
    let versions: [Version]
    let intact: Bool
}

struct CreatorBriefView: View {
    @Environment(HarnessStore.self) private var store
    let projectId: String
    let brief: CreatorBriefSummary
    @State private var document: CreatorBriefDocument?
    @State private var version: Int?
    @State private var error: String?
    @State private var busy = false
    @State private var confirmingApproval = false
    @State private var creatingHandoff = false

    private var selected: CreatorBriefDocument.Version? {
        document?.versions.first { $0.version == version } ?? document?.versions.last
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                if let document, let selected {
                    Picker("Version", selection: Binding(get: { selected.version }, set: { version = $0 })) {
                        ForEach(document.versions) { item in Text("Version \(item.version)").tag(item.version) }
                    }
                    Text(selected.content.title).font(.title2.weight(.semibold))
                    Text(selected.state == "inReview" ? "In review" : selected.state.capitalized).font(.subheadline).foregroundStyle(.secondary)
                    if !document.intact { Text("This brief failed its integrity check. Approval is unavailable.").foregroundStyle(HarnessTokens.danger) }
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Deliverable").font(.headline)
                        Text("\(selected.content.deliverable.aspectRatio) · \(selected.content.deliverable.durationMs / 1000) seconds")
                    }
                    if !selected.content.observations.isEmpty {
                        VStack(alignment: .leading, spacing: 12) {
                            Text("Observations").font(.headline)
                            ForEach(selected.content.observations.indices, id: \.self) { index in
                                Text(selected.content.observations[index].text).textSelection(.enabled)
                            }
                        }
                    }
                    if !selected.content.claims.isEmpty {
                        VStack(alignment: .leading, spacing: 12) {
                            Text("Sourced claims").font(.headline)
                            ForEach(selected.content.claims.indices, id: \.self) { index in
                                let claim = selected.content.claims[index]
                                VStack(alignment: .leading, spacing: 4) {
                                    Text("“\(claim.quote)”").textSelection(.enabled)
                                    Text(claim.status.capitalized).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                    interpretations("Hooks", selected.content.interpretations.hooks)
                    interpretations("Angles", selected.content.interpretations.angles)
                    interpretations("Shots", selected.content.interpretations.shots)
                    Text("\(selected.content.sources.count) reference assets").font(.footnote).foregroundStyle(.secondary)
                    if document.intact {
                        if selected.state == "draft" {
                            Button("Submit for review") { Task { await change("submit", selected) } }.buttonStyle(.borderedProminent).disabled(busy)
                        } else if selected.state == "approved" {
                            Button("Create handoff") { creatingHandoff = true }.buttonStyle(.borderedProminent).disabled(busy)
                        } else if selected.state == "inReview" {
                            Button("Approve this version") { confirmingApproval = true }.buttonStyle(.borderedProminent).disabled(busy)
                        }
                    }
                } else if error == nil { ProgressView("Loading brief…") }
                if let error { Text(error).foregroundStyle(HarnessTokens.danger) }
            }
            .frame(maxWidth: 760, alignment: .leading).frame(maxWidth: .infinity).padding(20)
        }
        .background(HarnessTokens.background)
        .navigationTitle(brief.title)
        .navigationBarTitleDisplayMode(.inline)
        .task { await reload() }
        .sheet(isPresented: $creatingHandoff) {
            if let selected { CreatorHandoffView(projectId: projectId, briefID: brief.id, version: selected.version, sourceIDs: selected.content.sources) }
        }
        .confirmationDialog("Approve this brief version?", isPresented: $confirmingApproval, titleVisibility: .visible) {
            if let selected { Button("Approve version \(selected.version)") { Task { await change("approve", selected) } } }
        } message: { Text("Approval applies to the version you reviewed. Later edits need a new approval.") }
    }

    private func interpretations(_ title: String, _ items: [CreatorBriefDocument.Content.Interpretation.Item]) -> some View {
        Group {
            if !items.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    Text(title).font(.headline)
                    Text("Interpretation").font(.caption).foregroundStyle(.secondary)
                    ForEach(items.indices, id: \.self) { Text(items[$0].text).textSelection(.enabled) }
                }
            }
        }
    }

    private func reload() async {
        do {
            document = try await store.personal.read("creator.brief", ["projectId": .string(projectId), "id": .string(brief.id)])
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    private func change(_ action: String, _ selected: CreatorBriefDocument.Version) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            var input: [String: JSONValue] = ["projectId": .string(projectId), "id": .string(brief.id), "version": .number(Double(selected.version))]
            if action == "approve" { input["sha256"] = .string(selected.sha256) }
            try await store.personal.perform("creator.\(action)", input)
            await reload()
        } catch { self.error = error.localizedDescription }
    }
}
