import HarnessLink
import Foundation
import Observation

@MainActor
@Observable
final class HarnessStore {
    var client: any LinkClient
    var projects: ProjectsStore
    var studio: StudioStore
    var activity: ActivityStore
    var creative: CreativeStore
    var personal: PersonalWorkspaceStore
    var uploads: AssetUploadStore
    let settings = SettingsStore()
    private let actionWorkspace = WorkspaceState()
    private let creativeWorkspace = WorkspaceState()
    var mode: HarnessMode = .action
    var isReady = false
    var eventEpoch: String?
    var lastAppliedSequence: Int64 = 0
    var errorMessage: String?
    var pairingCode = ""
    @ObservationIgnored private var pairedComputer: PairedComputer?
    @ObservationIgnored private var hasStarted = false
    @ObservationIgnored private var clientGeneration = 0
    @ObservationIgnored private var deviceReadGeneration = 0
    @ObservationIgnored private let computers: ComputerEnvironment
    @ObservationIgnored private var eventTask: Task<Void, Never>?
    @ObservationIgnored private var snapshotTask: Task<Void, Never>?
    @ObservationIgnored private var connectionTask: Task<Void, Never>?
    @ObservationIgnored private var apnsToken: Data?
    @ObservationIgnored private var pendingNotificationRecord: NotificationRecordReference?
    @ObservationIgnored private var testNetworkError: String?
    @ObservationIgnored private var credentialRestoreError: String?

    init(client suppliedClient: (any LinkClient)? = nil, computer: PairedComputer? = nil, computers: ComputerEnvironment = .live) {
        self.computers = computers
        let environment = ProcessInfo.processInfo.environment
        let isTesting = HarnessTestNetworkPolicy.isEnabled(in: environment)
        let forceDemo = isTesting || environment["HARNESS_FORCE_DEMO"] == "1" || environment["HARNESS_TEST_PAIRING_CODE"] != nil
        let storedComputer = computer ?? (suppliedClient == nil && !forceDemo ? PairedComputerStore.load(defaults: computers.defaults) : nil)
        let storedSecrets = computers.loadSecrets(storedComputer?.hostId)
        let selectedClient = suppliedClient ?? computers.makeClient(storedComputer, storedSecrets) ?? DemoLinkClient()
        client = selectedClient
        personal = PersonalWorkspaceStore(client: selectedClient)
        projects = ProjectsStore(client: selectedClient)
        studio = StudioStore(client: selectedClient)
        activity = ActivityStore(client: selectedClient)
        creative = CreativeStore(client: selectedClient)
        uploads = AssetUploadStore(client: selectedClient, hostId: storedComputer?.hostId, defaults: computers.defaults)
        let activeComputer = storedComputer
        pairedComputer = activeComputer
        settings.setPairedComputer(activeComputer)
        if storedComputer != nil && selectedClient.isDemo {
            credentialRestoreError = "Saved computer credentials are unavailable"
            settings.apply(connection: .failed("Saved computer credentials are unavailable"))
        }
        do { try HarnessTestNetworkPolicy.validate(environment: environment) }
        catch { testNetworkError = error.localizedDescription }
        NotificationEventBridge.shared.install(
            tokenHandler: { [weak self] in
                if isTesting, environment["HARNESS_TEST_APNS_TOKEN"] != nil { return }
                self?.receiveAPNSToken($0)
            },
            recordHandler: { [weak self] in self?.openNotificationRecord($0) },
            errorHandler: { [weak self] in self?.settings.recordConnection("Push registration failed: \($0)") }
        )
        if isTesting, let injectedToken = environment["HARNESS_TEST_APNS_TOKEN"],
           let tokenData = Data(hexadecimal: injectedToken) {
            receiveAPNSToken(tokenData)
        }
    }

    var workspace: WorkspaceState { workspace(for: mode) }

    func workspace(for mode: HarnessMode) -> WorkspaceState {
        switch mode {
        case .action: actionWorkspace
        case .creative: creativeWorkspace
        }
    }
    var currentProject: ProjectRecord? { projects.project(for: mode) }
    var isDemo: Bool { client.isDemo && pairedComputer == nil }
    var savedHosts: [PairedComputer] { PairedComputerStore.list(defaults: computers.defaults) }
    var usesPersonalWorkspace: Bool { supports("personal.inbox.v1") && (!isDemo || DemoLinkClient.workspaceFixture != nil) }

    func start() async {
        guard !hasStarted else { return }
        let generation = clientGeneration
        let client = self.client
        hasStarted = true
        if let testNetworkError {
            errorMessage = testNetworkError
            settings.recordConnection(testNetworkError)
            return
        }
        if let credentialRestoreError {
            errorMessage = credentialRestoreError
            settings.apply(connection: .failed(credentialRestoreError))
            return
        }
        await observe(client)
        guard generation == clientGeneration else { return }
        do {
            let host = try await client.hostHello(client: HostClientDescriptor(app: "Harness", version: "1.0", platform: "ios"))
            guard generation == clientGeneration else { return }
            applyHost(host, isDemo: client.isDemo)
            let snapshot = try await client.snapshotGet()
            guard generation == clientGeneration else { return }
            apply(snapshot: snapshot)
            await client.acknowledgeSnapshot(epoch: snapshot.epoch, sequence: snapshot.seq)
            let subscription = try await client.eventsSubscribe(epoch: snapshot.epoch, afterSeq: snapshot.seq)
            guard generation == clientGeneration else { return }
            if subscription.snapshotRequired {
                let refreshed = try await client.snapshotGet()
                guard generation == clientGeneration else { return }
                apply(snapshot: refreshed)
                await client.acknowledgeSnapshot(epoch: refreshed.epoch, sequence: refreshed.seq)
                _ = try await client.eventsSubscribe(epoch: refreshed.epoch, afterSeq: refreshed.seq)
            }
            await activity.listenToOutput()
            guard generation == clientGeneration else { return }
            if supports("device.self.v1") { await retryDeviceRead() }
            guard generation == clientGeneration else { return }
            await registerPushToken(using: client)
            guard generation == clientGeneration else { return }
            if supports("push.apns.v1"), !client.isDemo, pairedComputer != nil {
                await PushPermissionManager.registerIfAlreadyAuthorized(isTesting: HarnessTestNetworkPolicy.isEnabled(in: ProcessInfo.processInfo.environment))
            }
            if let pendingNotificationRecord {
                self.pendingNotificationRecord = nil
                routeToNotificationRecord(pendingNotificationRecord)
            }
            errorMessage = nil
            uploads.start()
        } catch {
            guard generation == clientGeneration else { return }
            settings.recordConnection("Connection unavailable")
            errorMessage = Self.connectionError(error)
            if errorMessage == nil, let live = client as? LiveLinkClient {
                await live.recoverInitialConnection()
            }
        }
    }

    private func applyHost(_ host: HostHelloResult, isDemo: Bool) {
        settings.apply(host: host, isDemo: isDemo)
        guard !isDemo, let computer = pairedComputer, computer.hostId == host.hostId,
              let presentation = host.presentation, !presentation.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              presentation.revision >= 1 else { return }
        do {
            try PairedComputerStore.updatePresentation(presentation, hostId: computer.hostId, defaults: computers.defaults)
            pairedComputer = PairedComputerStore.load(defaults: computers.defaults)
            settings.setPairedComputer(pairedComputer)
        } catch {
            settings.recordConnection("Could not save computer details")
        }
    }

    func pendingPresentation(for hostId: String) -> PresentationOperation? {
        PresentationOperation.load(hostId: hostId, defaults: computers.defaults)
    }

    func saveComputerPresentation(name: String, kind: HostPresentation.Kind) async throws {
        guard let computer = pairedComputer, supports("host.presentation.v1"),
              supports("host.commands.v1"), computer.presentation != nil else {
            throw LinkClientError.featureUnavailable
        }
        let generation = clientGeneration
        let operation: PresentationOperation
        if let pending = pendingPresentation(for: computer.hostId) {
            operation = pending
        } else {
            guard !PresentationOperation.exists(hostId: computer.hostId, defaults: computers.defaults) else { throw ComputerRemovalError.pendingPresentation }
            let presentation = try await client.readPresentation()
            guard generation == clientGeneration else { throw LinkPeerError.disconnected(nil) }
            try PairedComputerStore.updatePresentation(presentation, hostId: computer.hostId, defaults: computers.defaults)
            pairedComputer = PairedComputerStore.load(defaults: computers.defaults)
            settings.setPairedComputer(pairedComputer)
            operation = PresentationOperation(hostId: computer.hostId, previous: presentation,
                                              name: name, kind: kind, requestId: try ULID.generate())
            try operation.save(defaults: computers.defaults)
        }
        let updated: HostPresentation
        do {
            updated = try await client.updatePresentation(operation.previous, name: operation.name,
                                                          kind: operation.kind, requestId: operation.requestId)
        } catch LinkPeerError.rpc(let code, let message) where code == "conflict" || code == "invalid_params" {
            operation.clear(defaults: computers.defaults)
            throw LinkPeerError.rpc(code: code, message: message)
        }
        try PairedComputerStore.updatePresentation(updated, hostId: operation.hostId, defaults: computers.defaults)
        operation.clear(defaults: computers.defaults)
        guard generation == clientGeneration else { return }
        pairedComputer = PairedComputerStore.load(defaults: computers.defaults)
        settings.setPairedComputer(pairedComputer)
    }

    func retryConnection() async {
        if let live = client as? LiveLinkClient { await live.recoverInitialConnection() }
    }

    func pair(with offer: PairingOffer) async throws {
        try offer.validate(now: Int64(Date().timeIntervalSince1970 * 1_000))
        if settings.connectionState != .revoked, savedHosts.contains(where: { $0.hostId == offer.hostId }), computers.loadSecrets( offer.hostId) != nil {
            try await selectHost(offer.hostId)
            return
        }
        let previousComputer = pairedComputer
        let environment = ProcessInfo.processInfo.environment
        let relayURL = try HarnessTestNetworkPolicy.relayURL(for: offer.relayUrl, environment: environment)
        settings.recordConnection("Claiming pairing offer for \(offer.hostName)")
        let keys = LinkKeyPair.generate()
        var claim: PairingClaimResult?
        do {
            let accepted = try await RelayAPI().claim(
                offer: offer,
                devicePublicKey: keys.publicKey,
                deviceName: DeviceModelName.current,
                relayURL: relayURL
            )
            claim = accepted
            guard accepted.hostId == offer.hostId, accepted.hostPublicKey == offer.hostPublicKey else {
                throw PairingFlowError.hostIdentityMismatch
            }
            let secrets = DeviceSecrets(staticPrivateKey: keys.privateKey, deviceToken: accepted.deviceToken)
            try computers.saveSecrets(secrets, accepted.hostId)
            let computer = PairedComputer(
                hostId: accepted.hostId,
                name: accepted.hostName,
                relayURL: relayURL,
                hostPublicKey: accepted.hostPublicKey,
                deviceId: accepted.deviceId,
                pairedAt: Int64(Date().timeIntervalSince1970 * 1_000)
            )
            try PairedComputerStore.save(computer, defaults: computers.defaults)
            guard let liveClient = computers.makeClient(computer, secrets) else {
                throw PairingFlowError.credentialsUnavailable
            }
            pairedComputer = computer
            settings.setPairedComputer(computer)
            settings.recordConnection("Paired with \(computer.name)")
            await computers.disconnect(client)
            replaceClient(liveClient)
            await start()
            if supports("push.apns.v1") {
                Task { await PushPermissionManager.requestAfterPairing() }
            }
        } catch {
            if let claim {
                try? await RelayAPI().selfUnpair(relayURL: relayURL, deviceId: claim.deviceId, deviceToken: claim.deviceToken)
            }
            if claim != nil {
                try? computers.deleteSecrets( claim?.hostId)
                PairedComputerStore.delete(hostId: claim?.hostId)
                if let previousComputer { _ = try? PairedComputerStore.select(previousComputer.hostId) }
                pairedComputer = previousComputer
                settings.setPairedComputer(previousComputer)
            }
            throw error
        }
    }

    func selectHost(_ hostId: String) async throws {
        guard let computer = savedHosts.first(where: { $0.hostId == hostId }) else {
            throw HostSelectionError.unknownHost
        }
        guard let secrets = computers.loadSecrets( hostId),
              let next = computers.makeClient(computer, secrets) else {
            throw PairingFlowError.credentialsUnavailable
        }
        _ = try PairedComputerStore.select(hostId, defaults: computers.defaults)
        let previous = client
        pairedComputer = computer
        settings.setPairedComputer(computer)
        replaceClient(next)
        let generation = clientGeneration
        await computers.disconnect(previous)
        guard generation == clientGeneration else { return }
        await start()
    }

    func removeComputer(_ computer: PairedComputer) async throws {
        let queue = AssetUploadStore(client: client, hostId: computer.hostId, defaults: computers.defaults)
        guard queue.attachments.isEmpty else { throw ComputerRemovalError.pendingUploads }
        guard !PresentationOperation.exists(hostId: computer.hostId, defaults: computers.defaults) else { throw ComputerRemovalError.pendingPresentation }
        if let secrets = computers.loadSecrets( computer.hostId) {
            try await computers.unpair(computer, secrets)
        }
        let selected = computer.hostId == pairedComputer?.hostId
        let generation = clientGeneration
        if selected { await computers.disconnect(client) }
        try computers.deleteSecrets( computer.hostId)
        PairedComputerStore.delete(hostId: computer.hostId, defaults: computers.defaults)
        if selected, generation == clientGeneration, pairedComputer?.hostId == computer.hostId {
            pairedComputer = nil
            settings.setPairedComputer(nil)
            replaceClient(DemoLinkClient())
            await start()
        }
    }

    func renameThisDevice(_ name: String) async {
        guard let current = settings.thisDevice else { return }
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != current.name else { return }
        let generation = clientGeneration
        let client = self.client
        settings.isRenamingDevice = true
        defer { if generation == clientGeneration { settings.isRenamingDevice = false } }
        do {
            let result = try await client.deviceRename(name: trimmed)
            guard generation == clientGeneration else { return }
            deviceReadGeneration += 1
            settings.isReadingDevice = false
            settings.deviceReadFailed = false
            settings.thisDevice = result.device
            settings.deviceNameDraft = result.device.name
            errorMessage = nil
        } catch {
            guard generation == clientGeneration else { return }
            errorMessage = error.localizedDescription
        }
    }

    func retryDeviceRead() async {
        let generation = clientGeneration
        deviceReadGeneration += 1
        let read = deviceReadGeneration
        let client = self.client
        settings.isReadingDevice = true
        defer {
            if generation == clientGeneration, read == deviceReadGeneration { settings.isReadingDevice = false }
        }
        do {
            let result = try await client.deviceSelf()
            guard generation == clientGeneration, read == deviceReadGeneration else { return }
            let previousName = settings.thisDevice?.name
            settings.thisDevice = result.device
            if settings.deviceNameDraft.isEmpty || settings.deviceNameDraft == previousName {
                settings.deviceNameDraft = result.device.name
            }
            settings.deviceReadFailed = false
        } catch {
            guard generation == clientGeneration, read == deviceReadGeneration else { return }
            settings.deviceReadFailed = true
            settings.recordConnection("Could not load this device")
        }
    }

    static func computerRemovalMessage(_ error: Error) -> String {
        if let removal = error as? ComputerRemovalError { return removal.localizedDescription }
        return "Could not remove this computer. Check the connection and try again."
    }

    func handleDeepLink(_ url: URL) {
        if let target = IntegrationNavigation(url: url) {
            Task {
                do {
                    if (settings.pairedComputer?.hostId ?? settings.host?.hostId) != target.hostId { try await selectHost(target.hostId) }
                    guard (settings.pairedComputer?.hostId ?? settings.host?.hostId) == target.hostId else { return }
                    switch target.destination {
                    case .integration(let id): navigate(to: .integrations(connectionId: id))
                    case .agent(let id): navigate(to: .workspaceChat(.agent(id)))
                    }
                } catch { errorMessage = "Could not open this link. Connect its computer in Settings first." }
            }
            return
        }
        guard url.scheme == "harness", url.host == "pair",
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let code = components.queryItems?.first(where: { $0.name == "code" })?.value else { return }
        pairingCode = code
        navigate(to: .pairing)
    }

    func openNotificationRecord(_ reference: NotificationRecordReference) {
        guard isReady else {
            pendingNotificationRecord = reference
            return
        }
        routeToNotificationRecord(reference)
    }

    func setMode(_ mode: HarnessMode) { self.mode = mode }

    func navigate(to route: HarnessRoute) {
        if mode == .action {
            switch route {
            case .inboxConversation, .workspaceChat:
                workspace.destination = .inbox
            case .settings, .pairing, .workspaceZone:
                break
            default:
                workspace.destination = .agents
            }
        }
        workspace.navigationPath = [route]
    }

    func showHome() {
        workspace.navigationPath = []
    }

    func selectProject(_ project: ProjectRecord) {
        projects.select(project, mode: mode)
        if let firstSession = studio.sessions(projectId: project.id, mode: mode).first {
            studio.select(firstSession)
        }
    }

    func supports(_ capability: String?) -> Bool {
        guard let capability else { return false }
        return settings.host?.capabilities.contains(capability) == true
    }

    @discardableResult
    func apply(_ event: LinkEvent) -> Bool {
        if let eventEpoch, eventEpoch != event.epoch { return false }
        guard event.seq > lastAppliedSequence else { return false }
        eventEpoch = event.epoch
        lastAppliedSequence = event.seq
        switch event.record {
        case .project(let record): projects.apply(record)
        case .session(let record): studio.apply(record)
        case .message(let record): studio.apply(record)
        case .worker(let record): activity.apply(record)
        case .run(let record): activity.apply(record)
        case .approval(let record):
            if let index = activity.approvals.firstIndex(where: { $0.id == record.id }) {
                guard activity.approvals[index].revision <= record.revision else { return true }
                activity.approvals[index] = record
            } else {
                activity.approvals.insert(record, at: 0)
            }
        case .usage(let record): activity.apply(record)
        case .mission(let record): activity.apply(record)
        case .asset(let record): creative.apply(record)
        case .generation(let record): creative.apply(record)
        case .timeline(let record): creative.apply(record)
        case .export(let record): creative.apply(record)
        case .appearance(let record): creative.apply(record)
        case .unknown: break
        }
        return true
    }

    private func observe(_ client: any LinkClient) async {
        let generation = clientGeneration
        let events = await client.eventStream()
        eventTask = Task {
            for await event in events {
                guard generation == self.clientGeneration else { return }
                if self.apply(event) { await client.acknowledgeEvent(epoch: event.epoch, sequence: event.seq) }
            }
        }
        let snapshots = await client.snapshotStream()
        snapshotTask = Task {
            for await snapshot in snapshots {
                guard generation == self.clientGeneration else { return }
                self.apply(snapshot: snapshot)
                await client.acknowledgeSnapshot(epoch: snapshot.epoch, sequence: snapshot.seq)
            }
        }
        let connections = await client.connectionStream()
        connectionTask = Task {
            for await state in connections {
                guard generation == self.clientGeneration else { return }
                self.settings.apply(connection: state)
                await self.activity.connectionChanged(state)
                guard generation == self.clientGeneration else { return }
                if case .connected = state {
                    if let host = await client.currentHost() {
                        guard generation == self.clientGeneration else { return }
                        self.applyHost(host, isDemo: client.isDemo)
                    }
                    guard generation == self.clientGeneration else { return }
                    self.errorMessage = nil
                    if self.supports("device.self.v1") { await self.retryDeviceRead() }
                    guard generation == self.clientGeneration else { return }
                    self.uploads.connectionRestored()
                    await self.registerPushToken(using: client)
                }
            }
        }
    }

    private func receiveAPNSToken(_ token: Data) {
        guard apnsToken != token else { return }
        apnsToken = token
        if case .connected = settings.connectionState {
            Task { await registerPushToken(using: client) }
        }
    }

    func updateNotificationCategories() {
        UserDefaults.standard.set(settings.notifySessions, forKey: "notify.sessions")
        UserDefaults.standard.set(settings.notifyMissions, forKey: "notify.missions")
        Task { await registerPushToken(using: client) }
    }

    private func registerPushToken(using client: any LinkClient) async {
        guard supports("push.apns.v1"), !client.isDemo, settings.pairedComputer != nil, let apnsToken else { return }
        let registration = PushRegistration(tokenData: apnsToken, environment: PushConfiguration.environment)
        do {
            try await registration.send { token, environment in
                let result = try await client.notificationsRegister(apnsToken: token, environment: environment, sessions: settings.notifySessions, missions: settings.notifyMissions)
                guard result.ok else { throw PairingFlowError.pushRegistrationRejected }
            }
        } catch {
            settings.recordConnection("Push registration unavailable")
        }
    }

    private func routeToNotificationRecord(_ reference: NotificationRecordReference) {
        switch reference.type {
        case "worker":
            navigate(to: .workerDetail(workerId: reference.id))
        case "session":
            guard let session = studio.sessions.first(where: { $0.id == reference.id }) else {
                if let projectId = reference.projectId { navigate(to: .studio(projectId: projectId)) }
                else { navigate(to: .activity(projectId: nil)) }
                return
            }
            setMode(session.mode)
            studio.select(session)
            navigate(to: .studio(projectId: session.projectId))
        case "project":
            guard let project = projects.projects.first(where: { $0.id == reference.id }) else {
                navigate(to: .projects)
                return
            }
            selectProject(project)
            navigate(to: .studio(projectId: project.id))
        case "run":
            navigate(to: .activity(projectId: activity.runs.first(where: { $0.id == reference.id })?.projectId))
        case "approval":
            navigate(to: .activity(projectId: activity.approvals.first(where: { $0.id == reference.id })?.projectId))
        case "mission":
            navigate(to: .activity(projectId: nil))
        case "asset", "export":
            let projectId = reference.projectId
                ?? creative.assetsByProject.first(where: { $0.value.contains(where: { $0.id == reference.id }) })?.key
                ?? creative.exportsByProject.first(where: { $0.value.contains(where: { $0.id == reference.id }) })?.key
                ?? currentProject?.id
            if let projectId { navigate(to: .feature(projectId: projectId, feature: reference.type == "export" ? .exports : .assets)) }
            else { navigate(to: .projects) }
        case "generation":
            let projectId = reference.projectId ?? creative.generationsByProject.first(where: { $0.value.contains(where: { $0.id == reference.id }) })?.key ?? currentProject?.id
            if let projectId { navigate(to: .feature(projectId: projectId, feature: .generations)) }
            else { navigate(to: .projects) }
        case "timeline":
            let projectId = reference.projectId ?? creative.timelinesByProject.first(where: { $0.value.id == reference.id })?.key ?? currentProject?.id
            if let projectId { navigate(to: .feature(projectId: projectId, feature: .timeline)) }
            else { navigate(to: .projects) }
        case "appearance":
            let projectId = reference.projectId ?? creative.appearances.first(where: { $0.value.projectId == reference.id })?.key ?? currentProject?.id
            if let projectId { navigate(to: .feature(projectId: projectId, feature: .appearance)) }
            else { navigate(to: .projects) }
        default:
            navigate(to: .activity(projectId: nil))
        }
    }

    func apply(snapshot: LinkSnapshot) {
        projects.load(snapshot)
        studio.load(snapshot)
        activity.load(snapshot)
        eventEpoch = snapshot.epoch
        lastAppliedSequence = snapshot.seq
        isReady = true
    }

    func replaceClient(_ next: any LinkClient) {
        clientGeneration += 1
        credentialRestoreError = nil
        settings.deviceReadFailed = false
        settings.isReadingDevice = false
        deviceReadGeneration += 1
        settings.deviceNameDraft = ""
        settings.isRenamingDevice = false
        settings.host = nil
        settings.thisDevice = nil
        settings.apply(connection: .connecting)
        for workspace in [actionWorkspace, creativeWorkspace] { workspace.navigationPath = [] }
        uploads.stop()
        personal = PersonalWorkspaceStore(client: next)
        eventTask?.cancel()
        snapshotTask?.cancel()
        connectionTask?.cancel()
        hasStarted = false
        isReady = false
        eventEpoch = nil
        lastAppliedSequence = 0
        errorMessage = nil
        activity.resetOutput()
        client = next
        projects = ProjectsStore(client: next)
        studio = StudioStore(client: next)
        activity = ActivityStore(client: next)
        creative = CreativeStore(client: next)
        uploads = AssetUploadStore(client: next, hostId: pairedComputer?.hostId, defaults: computers.defaults)
    }

    private static func connectionError(_ error: Error) -> String? {
        if let error = error as? LinkPeerError {
            switch error {
            case .disconnected, .requestTimeout: return nil
            default: break
            }
        }
        if error is URLError { return nil }
        return error.localizedDescription
    }


}

enum PairingFlowError: Error, LocalizedError {
    case alreadyPaired
    case hostIdentityMismatch
    case credentialsUnavailable
    case pushRegistrationRejected

    var errorDescription: String? {
        switch self {
        case .alreadyPaired: "Unpair the current computer before pairing another one."
        case .hostIdentityMismatch: "The relay returned a different computer identity than the pairing code."
        case .credentialsUnavailable: "The paired computer credentials could not be loaded."
        case .pushRegistrationRejected: "The computer did not accept notification registration."
        }
    }
}

private extension Data {
    init?(hexadecimal: String) {
        let bytes = Array(hexadecimal.utf8)
        guard bytes.count.isMultiple(of: 2) else { return nil }
        var output = Data(capacity: bytes.count / 2)
        for index in stride(from: 0, to: bytes.count, by: 2) {
            guard let byte = UInt8(String(decoding: bytes[index..<(index + 2)], as: UTF8.self), radix: 16) else { return nil }
            output.append(byte)
        }
        self = output
    }
}

private enum ComputerRemovalError: Error, LocalizedError {
    case pendingUploads, pendingPresentation
    var errorDescription: String? {
        switch self {
        case .pendingUploads: "Finish or remove pending uploads before removing this computer."
        case .pendingPresentation: "Recover the pending computer update before removing this computer."
        }
    }
}
