import HarnessLink
import SwiftUI

struct SettingsView: View {
    @Environment(HarnessStore.self) private var store
    @State private var managedComputer: PairedComputer?
    @State private var managingPhone = false
    @State private var confirmingUnpair = false
    @State private var actionError: String?
    @State private var computerName = ""
    @State private var computerKind: HostPresentation.Kind = .unknown
    @State private var renaming = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                devicesSection
                Button("Integrations", systemImage: "link") { store.navigate(to: .integrations(connectionId: nil)) }
                    .accessibilityIdentifier("settings.integrations")
                notificationsSection
                appearanceSection
                aboutSection
            }
            .padding(.horizontal, 20)
            .padding(.bottom, 32)
        }
        .scrollPosition(id: store.workspace.scrollBinding(for: "settings"), anchor: .top)
        .background(HarnessTokens.background)
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: $managedComputer) { computer in computerSheet(computer) }
        .sheet(isPresented: $managingPhone) { phoneSheet }
    }

    private var devicesSection: some View {
        VStack(alignment: .leading, spacing: 16) {
            if !store.isReady && store.settings.pairedComputer == nil && store.settings.connectionState == .connecting {
                deviceSkeleton
            } else {
                if let selected = store.settings.pairedComputer {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Work runs on").font(.caption).foregroundStyle(HarnessTokens.content50)
                        Text(selected.displayName).font(.headline)
                    }.frame(maxWidth: .infinity, alignment: .leading).harnessCard()
                }
                deviceGroup("Cloud computers", computers: store.savedHosts.filter { $0.presentation?.kind == .cloud })
                deviceGroup("Personal devices", computers: store.savedHosts.filter { $0.presentation?.kind == .personal }, includePhone: true)
                if store.savedHosts.contains(where: { $0.presentation == nil || $0.presentation?.kind == .unknown }) {
                    deviceGroup("Unclassified computers", computers: store.savedHosts.filter { $0.presentation == nil || $0.presentation?.kind == .unknown }, showConnect: false)
                }
                Text("Phones control work. Computers run it.")
                    .font(.caption).foregroundStyle(HarnessTokens.content50)
                if let actionError {
                    Text(actionError).font(.caption).foregroundStyle(HarnessTokens.danger)
                }
            }
        }
    }

    private var deviceSkeleton: some View {
        VStack(alignment: .leading, spacing: 16) {
            RoundedRectangle(cornerRadius: 12).fill(HarnessTokens.content50.opacity(0.12)).frame(height: 72)
            ForEach(0..<2) { _ in
                VStack(alignment: .leading, spacing: 10) {
                    RoundedRectangle(cornerRadius: 4).fill(HarnessTokens.content50.opacity(0.12)).frame(width: 130, height: 14)
                    RoundedRectangle(cornerRadius: 12).fill(HarnessTokens.content50.opacity(0.12)).frame(height: 72)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Loading devices")
    }

    private func savePresentation(name: String, kind: HostPresentation.Kind) async {
        renaming = true
        defer { renaming = false }
        do {
            try await store.saveComputerPresentation(name: name, kind: kind)
            managedComputer = nil
            actionError = nil
        } catch {
            actionError = store.pendingPresentation(for: store.settings.pairedComputer?.hostId ?? "") == nil
                ? "Could not save computer details. Check the connection and try again."
                : "Could not confirm the computer update. Recover it before making another change."
        }
    }

    private func deviceGroup(_ title: String, computers: [PairedComputer], includePhone: Bool = false, showConnect: Bool = true) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                SectionCaption(title: title)
                Spacer()
                if !includePhone && showConnect {
                    Button("Connect", systemImage: "plus") { store.navigate(to: .pairing) }
                        .frame(minHeight: 44)
                        .accessibilityIdentifier("settings.pair")
                }
            }
            VStack(spacing: 0) {
                ForEach(computers) { computer in computerRow(computer) }
                if includePhone {
                    Button { managingPhone = true } label: {
                        deviceLabel(name: store.settings.thisDevice?.name ?? "This iPhone", detail: "This device · Controls work", symbol: "iphone", status: nil)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("settings.phone.manage")
                }
                if computers.isEmpty && !includePhone {
                    Text("Connect a computer for your agents.")
                        .font(.subheadline).foregroundStyle(HarnessTokens.content50)
                        .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
                }
            }.harnessCard()
        }
    }

    private func computerRow(_ computer: PairedComputer) -> some View {
        let selected = computer.hostId == store.settings.pairedComputer?.hostId
        let detail = computer.presentation?.kind == .cloud ? "Cloud computer" : computer.presentation?.kind == .personal ? "Personal computer" : "Unclassified computer"
        return HStack(spacing: 8) {
            Button { computerName = computer.displayName; computerKind = computer.presentation?.kind ?? .unknown; actionError = nil; managedComputer = computer } label: {
                deviceLabel(name: computer.displayName, detail: detail, symbol: computer.presentation?.kind == .cloud ? "cloud" : "desktopcomputer", status: selected ? connectionLabel : nil)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("settings.computer")
            if selected {
                Text("In use").font(.caption.weight(.medium)).foregroundStyle(HarnessTokens.accent)
            } else {
                Button("Use") {
                    Task {
                        do { try await store.selectHost(computer.hostId); actionError = nil }
                        catch { actionError = "Could not switch computers. Try again."; store.settings.recordConnection("Computer switch failed") }
                    }
                }.frame(minWidth: 44, minHeight: 44)
            }
        }
    }

    private func deviceLabel(name: String, detail: String, symbol: String, status: String?) -> some View {
        HStack(spacing: 12) {
            Image(systemName: symbol).foregroundStyle(HarnessTokens.accent).frame(width: 28).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(name).font(.subheadline.weight(.medium)).foregroundStyle(HarnessTokens.content)
                Text(detail).font(.caption).foregroundStyle(HarnessTokens.content50)
            }
            Spacer(minLength: 0)
            if let status {
                Image(systemName: status == "Connected" ? "checkmark.circle" : "exclamationmark.circle")
                    .foregroundStyle(connectionColor).accessibilityLabel(status)
            }
            Image(systemName: "ellipsis").foregroundStyle(HarnessTokens.content50).accessibilityHidden(true)
        }
        .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityHint("Manage device")
    }

    private func computerSheet(_ computer: PairedComputer) -> some View {
        NavigationStack {
            Form {
                Section {
                    Text(computer.presentation?.kind == .cloud ? "Cloud computer" : computer.presentation?.kind == .personal ? "Personal computer" : "Unclassified computer")
                    if computer.hostId == store.settings.pairedComputer?.hostId {
                        Text(connectionLabel)
                        if store.settings.connectionState == .revoked {
                            Button("Pair again") { managedComputer = nil; store.navigate(to: .pairing) }
                        } else if connectionLabel != "Connected" {
                            Button("Retry connection") { Task { await store.retryConnection() } }
                        }
                    }
                    Button("Remove computer", role: .destructive) { confirmingUnpair = true }
                    if computer.hostId == store.settings.pairedComputer?.hostId, computer.presentation != nil,
                       store.supports("host.presentation.v1"), store.supports("host.commands.v1") {
                        if let pending = store.pendingPresentation(for: computer.hostId) {
                            Text("A previous update needs confirmation: \(pending.name).")
                            Button("Recover update") {
                                Task { await savePresentation(name: pending.name, kind: pending.kind) }
                            }.disabled(renaming)
                        } else {
                            TextField("Name", text: $computerName)
                            Picker("Computer type", selection: $computerKind) {
                                Text("Cloud").tag(HostPresentation.Kind.cloud)
                                Text("Personal").tag(HostPresentation.Kind.personal)
                                Text("Unclassified").tag(HostPresentation.Kind.unknown)
                            }
                            Button("Save changes") {
                                Task { await savePresentation(name: computerName.trimmingCharacters(in: .whitespacesAndNewlines), kind: computerKind) }
                            }.disabled(renaming || computerName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }
                    } else {
                        Text("Computer name changes are not available on this connection.").font(.caption).foregroundStyle(.secondary)
                    }
                }
                if let actionError { Text(actionError).foregroundStyle(.red) }
            }
            .navigationTitle(computer.displayName)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { managedComputer = nil } } }
            .confirmationDialog("Unpair \(computer.displayName)?", isPresented: $confirmingUnpair, titleVisibility: .visible) {
                Button("Remove computer", role: .destructive) {
                    Task {
                        do { try await store.removeComputer(computer); managedComputer = nil; actionError = nil }
                        catch { actionError = HarnessStore.computerRemovalMessage(error); store.settings.recordConnection("Computer removal failed") }
                    }
                }
            } message: { Text("This removes the saved connection for this iPhone.") }
        }
    }

    private var phoneSheet: some View {
        NavigationStack {
            Form {
                Text("This iPhone controls work on your selected computer.")
                if store.settings.deviceReadFailed {
                    Text("Could not refresh this device. The last confirmed name is shown.").font(.caption).foregroundStyle(.secondary)
                    Button("Retry device details") { Task { await store.retryDeviceRead() } }
                }
                if store.settings.host == nil || store.supports("device.self.v1") {
                    TextField("Name", text: Binding(get: { store.settings.deviceNameDraft }, set: { store.settings.deviceNameDraft = $0 }))
                        .accessibilityIdentifier("settings.device-name")
                        .disabled(store.settings.thisDevice == nil)
                    Button("Save") { Task { await store.renameThisDevice(store.settings.deviceNameDraft) } }
                        .disabled(store.settings.thisDevice == nil || store.settings.isRenamingDevice || store.settings.deviceNameDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityIdentifier("settings.save-device-name")
                    Text(store.settings.thisDevice?.name ?? "Loading device details")
                        .font(.caption).foregroundStyle(.secondary)
                        .lineLimit(1)
                        .redacted(reason: store.settings.thisDevice == nil ? .placeholder : [])
                } else {
                    Text("Renaming is not available on this connection.").font(.caption).foregroundStyle(.secondary)
                }
                if store.errorMessage != nil { Text("Could not update this device. Try again.").foregroundStyle(.red) }
            }
            .navigationTitle(store.settings.thisDevice?.name ?? "This iPhone")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { managingPhone = false } } }
        }
    }

    private var appearanceSection: some View {
        VStack(alignment: .leading, spacing: 14) {
            SectionCaption(title: "Appearance")
            HStack(spacing: 12) {
                Label("Theme", systemImage: "circle.lefthalf.filled")
                    .font(.subheadline)
                    .foregroundStyle(HarnessTokens.content)
                Spacer()
                Picker("Appearance", selection: Binding(
                    get: { store.settings.appearance },
                    set: { store.settings.appearance = $0 }
                )) {
                    Text("Dark").tag("Dark")
                    Text("Light").tag("Light")
                    Text("System").tag("System")
                }
                .pickerStyle(.menu)
                .tint(HarnessTokens.content.opacity(0.8))
                .accessibilityIdentifier("settings.appearance")
            }
            .frame(minHeight: 48)
        }
        .harnessCard()
    }

    private var notificationsSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionCaption(title: "Notifications")
            Toggle("Session turns and permissions", isOn: Binding(
                get: { store.settings.notifySessions },
                set: { store.settings.notifySessions = $0; store.updateNotificationCategories() }
            ))
            .frame(minHeight: 44)
            .accessibilityIdentifier("settings.notify-sessions")
            Toggle("Mission tasks and completion", isOn: Binding(
                get: { store.settings.notifyMissions },
                set: { store.settings.notifyMissions = $0; store.updateNotificationCategories() }
            ))
            .frame(minHeight: 44)
            .accessibilityIdentifier("settings.notify-missions")
            Text("Alerts name the record only; they never include file contents. Delivery through Apple needs the owner's APNs key.")
                .font(.caption)
                .foregroundStyle(HarnessTokens.content50)
        }
        .harnessCard()
    }

    private var aboutSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            SectionCaption(title: "About")
            HStack {
                Text("Harness for iOS").font(.subheadline.weight(.medium)).foregroundStyle(HarnessTokens.content)
                Spacer()
                Text("Version \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "—") (\(Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "—")) · Link protocol 1")
                    .font(.caption)
                    .foregroundStyle(HarnessTokens.content50)
            }
            Text("Your selected host stores conversations and runs agents. This app connects through Harness Link.")
                .font(.caption)
                .foregroundStyle(HarnessTokens.content50)
                .fixedSize(horizontal: false, vertical: true)
        }
        .harnessCard()
    }

    private var connectionLabel: String {
        if case .connected = store.settings.connectionState { return "Connected" }
        switch store.settings.connectionState {
        case .revoked: return "Unpaired"
        case .offline: return "Offline"
        case .failed: return "Connection failed"
        case .demo: return "Not connected"
        default: return "Connecting"
        }
    }

    private var connectionColor: Color {
        switch store.settings.connectionState {
        case .demo: HarnessTokens.warning
        case .connected: HarnessTokens.success
        case .connecting, .reconnecting, .offline: HarnessTokens.accent
        case .revoked, .failed: HarnessTokens.danger
        }
    }
}
