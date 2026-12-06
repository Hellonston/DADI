import SwiftUI

struct WorkspaceScheduleEditor: View {
    @Environment(HarnessStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let schedule: WorkspaceSchedule?
    @State private var id: String
    @State private var name: String
    @State private var workerID: String
    @State private var projectID: String
    @State private var prompt: String
    @State private var frequency = "daily"
    @State private var time = Calendar.current.date(from: DateComponents(hour: 9)) ?? Date()
    @State private var customCron: String
    @State private var timezone: String
    @State private var enabled: Bool
    @State private var reuseSession: Bool
    @State private var workspaceMode: String
    @State private var error: String?
    @State private var isSaving = false

    init(schedule: WorkspaceSchedule? = nil) {
        self.schedule = schedule
        _id = State(initialValue: schedule?.id ?? UUID().uuidString)
        _name = State(initialValue: schedule?.name ?? "")
        _workerID = State(initialValue: schedule?.workerId ?? "")
        _projectID = State(initialValue: schedule?.projectId ?? "")
        _prompt = State(initialValue: schedule?.prompt ?? "")
        _customCron = State(initialValue: schedule?.cron ?? "0 9 * * *")
        _timezone = State(initialValue: schedule?.timezone ?? TimeZone.current.identifier)
        _enabled = State(initialValue: schedule?.enabled ?? true)
        _reuseSession = State(initialValue: schedule?.reuseSession ?? false)
        _workspaceMode = State(initialValue: schedule?.workspaceMode ?? "current")
        _frequency = State(initialValue: schedule == nil ? "daily" : "custom")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Automation name", text: $name).autocorrectionDisabled()
                    Picker("Agent", selection: $workerID) {
                        Text("Choose an agent").tag("")
                        ForEach(store.personal.agents) { Text($0.name).tag($0.id) }
                    }
                    Picker("Project", selection: $projectID) {
                        Text("Choose a project").tag("")
                        ForEach(store.projects.projects) { Text($0.name).tag($0.id) }
                    }
                    TextField("What should the agent do?", text: $prompt, axis: .vertical).lineLimit(4...12)
                }
                Section("Schedule") {
                    Picker("Repeat", selection: $frequency) {
                        Text("Daily").tag("daily")
                        Text("Weekdays").tag("weekdays")
                        Text("Hourly").tag("hourly")
                        Text("Custom").tag("custom")
                    }
                    if frequency == "custom" {
                        TextField("Cron expression", text: $customCron).autocorrectionDisabled().textInputAutocapitalization(.never)
                    } else {
                        DatePicker("Time", selection: $time, displayedComponents: .hourAndMinute)
                    }
                    TextField("Time zone", text: $timezone).autocorrectionDisabled().textInputAutocapitalization(.never)
                    Toggle("Enabled", isOn: $enabled)
                }
                Section {
                    DisclosureGroup("Advanced") {
                        Toggle("Reuse session", isOn: $reuseSession)
                        Picker("Workspace", selection: $workspaceMode) {
                            Text("Current project").tag("current")
                            Text("New worktree").tag("worktree")
                        }
                    }
                }
                if let error { Text(error).foregroundStyle(HarnessTokens.danger) }
            }
            .navigationTitle(schedule == nil ? "New automation" : "Edit automation")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(isSaving) }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isSaving ? "Saving…" : "Save") { Task { await save() } }
                        .disabled(isSaving || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || workerID.isEmpty || projectID.isEmpty)
                }
            }
            .task {
                await store.personal.refresh()
                if projectID.isEmpty { projectID = store.currentProject?.id ?? "" }
            }
        }
    }

    private var cron: String {
        let parts = Calendar.current.dateComponents([.hour, .minute], from: time)
        switch frequency {
        case "daily": return "\(parts.minute ?? 0) \(parts.hour ?? 9) * * *"
        case "weekdays": return "\(parts.minute ?? 0) \(parts.hour ?? 9) * * 1-5"
        case "hourly": return "\(parts.minute ?? 0) * * * *"
        default: return customCron
        }
    }

    private func save() async {
        isSaving = true
        defer { isSaving = false }
        do {
            try await store.personal.perform("schedules.save", [
                "id": .string(id), "workerId": .string(workerID), "projectId": .string(projectID),
                "name": .string(name), "prompt": .string(prompt), "cron": .string(cron), "timezone": .string(timezone),
                "enabled": .bool(enabled), "reuseSession": .bool(reuseSession), "workspaceMode": .string(workspaceMode),
            ])
            store.personal.schedules = try await store.personal.read("schedules.list")
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}
