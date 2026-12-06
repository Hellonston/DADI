import PhotosUI
import SwiftUI
import UIKit

struct InboxAgentEditor: View {
    @Environment(InboxStore.self) private var inbox
    @Environment(\.dismiss) private var dismiss
    @State private var draft: InboxAgent
    @State private var photo: PhotosPickerItem?
    @State private var photoError: String?
    @State private var isLoadingPhoto = false

    init(agent: InboxAgent) {
        _draft = State(initialValue: agent)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack {
                        Spacer()
                        AgentAvatar(identity: draft.identity, size: 76)
                        Spacer()
                    }
                    .listRowBackground(Color.clear)
                    PhotosPicker(selection: $photo, matching: .images) {
                        Label("Choose avatar photo", systemImage: "photo")
                    }
                    if draft.imageData != nil {
                        Button("Use bot avatar") {
                            draft.imageData = nil
                            photo = nil
                        }
                    } else {
                        Picker("Avatar shape", selection: $draft.shape) {
                            ForEach(ChatIdentity.Shape.allCases) { shape in
                                Text(shape.title).tag(shape)
                            }
                        }
                        Picker("Avatar color", selection: $draft.tint) {
                            ForEach(ChatIdentity.Tint.allCases) { color in
                                Text(color.title).tag(color)
                            }
                        }
                        HStack {
                            Button("Randomize") {
                                draft.shape = ChatIdentity.Shape.allCases.dropFirst().randomElement() ?? .circle
                                draft.tint = ChatIdentity.Tint.allCases.randomElement() ?? .blue
                            }
                            .frame(minHeight: 44)
                            Spacer()
                            Button("Match name") {
                                draft.shape = .auto
                                draft.tint = ChatIdentity.Tint.allCases[Int(draft.identity.nameSeed % UInt32(ChatIdentity.Tint.allCases.count))]
                            }
                            .frame(minHeight: 44)
                        }
                        .buttonStyle(.borderless)
                    }
                    if let photoError { Text(photoError).foregroundStyle(HarnessTokens.danger) }
                }
                Section("Identity") {
                    TextField("Name", text: $draft.name)
                        .accessibilityIdentifier("inbox.profile.name")
                    TextField("Title", text: $draft.title)
                    TextField("Description", text: $draft.description, axis: .vertical)
                        .lineLimit(2...5)
                }
                Section {
                    DisclosureGroup("Advanced") {
                        TextField("Role", text: $draft.role)
                        TextField("Model", text: $draft.model)
                        TextField("Instructions", text: $draft.instructions, axis: .vertical)
                            .lineLimit(3...10)
                    }
                }
                if let error = inbox.persistenceError { Text(error).foregroundStyle(HarnessTokens.danger) }
            }
            .navigationTitle("Edit agent")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .accessibilityIdentifier("inbox.profile.cancel")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        if inbox.saveAgent(draft) { dismiss() }
                    }
                    .disabled(draft.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isLoadingPhoto)
                    .accessibilityIdentifier("inbox.profile.save")
                }
            }
        }
        .task(id: photo) {
            guard let photo else { return }
            isLoadingPhoto = true
            photoError = nil
            defer { isLoadingPhoto = false }
            do {
                guard let data = try await photo.loadTransferable(type: Data.self) else {
                    photoError = "The photo could not load. Choose another image."
                    return
                }
                guard !Task.isCancelled else { return }
                guard data.count <= 3 * 1_024 * 1_024, UIImage(data: data) != nil else {
                    photoError = "Choose an image smaller than 3 MB."
                    return
                }
                draft.imageData = data
            } catch {
                if !Task.isCancelled { photoError = "The photo could not load. Try again." }
            }
        }
    }
}

struct InboxTeamEditor: View {
    @Environment(InboxStore.self) private var inbox
    @Environment(\.dismiss) private var dismiss
    let conversation: InboxConversation
    @State private var name: String
    @State private var memberIDs: Set<String>

    init(conversation: InboxConversation) {
        self.conversation = conversation
        _name = State(initialValue: conversation.name)
        if case .team(let ids) = conversation.kind {
            _memberIDs = State(initialValue: Set(ids))
        } else {
            _memberIDs = State(initialValue: [])
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                TextField("Team name", text: $name)
                    .accessibilityIdentifier("inbox.team.name")
                Section("Members") {
                    ForEach(inbox.agents) { agent in
                        Toggle(isOn: Binding(
                            get: { memberIDs.contains(agent.id) },
                            set: { selected in
                                if selected { memberIDs.insert(agent.id) }
                                else { memberIDs.remove(agent.id) }
                            }
                        )) {
                            HStack(spacing: 10) {
                                AgentAvatar(identity: agent.identity, size: 32)
                                Text(agent.name)
                            }
                        }
                    }
                }
            }
            .navigationTitle("Edit team")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        if inbox.saveTeam(id: conversation.id, name: name, memberIDs: Array(memberIDs)) { dismiss() }
                    }
                    .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || memberIDs.isEmpty)
                }
            }
        }
    }
}
