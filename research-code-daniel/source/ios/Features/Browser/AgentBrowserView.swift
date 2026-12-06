import SwiftUI

struct AgentBrowserView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var browser: AgentBrowserStore
    @State private var location = ""
    @State private var text = ""
    @State private var typing = false
    @FocusState private var editingAddress: Bool

    init(workerId: String, request: @escaping AgentBrowserStore.Request) {
        _browser = State(initialValue: AgentBrowserStore(workerId: workerId, request: request))
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                HStack(spacing: 10) {
                    Image(systemName: browser.hasControl ? "hand.raised.fill" : "eye")
                    VStack(alignment: .leading, spacing: 3) {
                        Text(browser.status).font(.subheadline.weight(.semibold))
                            .accessibilityIdentifier("agent-browser.status")
                        if let activity = browser.observation?.activity, activity.actor == "agent" {
                            Text(activity.status == "running" && browser.observation?.state != "idle" ? activity.label : "Last action: \(activity.label.lowercased())")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    Spacer(minLength: 8)
                    Button(browser.needsRelease ? "Return to agent" : "Take control") {
                        Task {
                            if browser.needsRelease { await browser.releaseControl() }
                            else { await browser.takeControl() }
                        }
                    }
                    .font(.subheadline.weight(.medium))
                    .frame(minHeight: 44).disabled(browser.isBusy)
                    .accessibilityIdentifier("agent-browser.control")
                }
                .padding(.horizontal, 16)
                address
                if let error = browser.error {
                    HStack {
                        Text(error).font(.footnote).foregroundStyle(HarnessTokens.warning)
                        Button("Refresh") { Task { await browser.refresh() } }.frame(minHeight: 44)
                    }.padding(.horizontal, 16)
                }
                page
                if browser.hasControl { controls }
            }
            .background(HarnessTokens.background)
            .navigationTitle("Browser")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") {
                        Task {
                            await browser.releaseControl()
                            if !browser.needsRelease { dismiss() }
                        }
                    }.disabled(browser.isBusy)
                }
            }
            .sheet(isPresented: $typing) { keyboard }
            .task {
                while !Task.isCancelled {
                    if scenePhase == .active, !browser.isBusy { await browser.refresh() }
                    do { try await Task.sleep(for: .milliseconds(700)) } catch { break }
                }
            }
            .onChange(of: browser.observation?.url) { _, url in
                if !editingAddress { location = url ?? "" }
            }
        }
        .interactiveDismissDisabled()
    }

    private var address: some View {
        HStack {
            if browser.hasControl {
                TextField("Website address", text: $location)
                    .textContentType(.URL).keyboardType(.URL).autocorrectionDisabled()
                    .textInputAutocapitalization(.never).focused($editingAddress)
                    .submitLabel(.go).onSubmit { navigate() }
                Button(action: navigate) { Image(systemName: "arrow.right").frame(width: 44, height: 44) }
                    .accessibilityLabel("Go to website").disabled(browser.isBusy)
            } else {
                let url = browser.observation?.url ?? ""
                Text(url.isEmpty ? "The agent’s page will appear here" : url)
                    .font(.footnote).foregroundStyle(.secondary).lineLimit(1)
                Spacer(minLength: 0)
            }
        }.padding(.horizontal, 16).frame(minHeight: 44)
    }

    private var page: some View {
        GeometryReader { geometry in
            if let frame = browser.observation, let data = frame.data,
               let bytes = Data(base64Encoded: data), let image = UIImage(data: bytes) {
                let scale = min(geometry.size.width / max(frame.width, 1), geometry.size.height / max(frame.height, 1))
                Image(uiImage: image).resizable().scaledToFit()
                    .frame(width: frame.width * scale, height: frame.height * scale)
                    .contentShape(Rectangle())
                    .gesture(SpatialTapGesture().onEnded { tap in
                        send(["type": .string("pointer"), "x": .number(tap.location.x / scale), "y": .number(tap.location.y / scale)])
                    })
                    .gesture(DragGesture(minimumDistance: 20).onEnded { drag in
                        send(["type": .string("scroll"), "x": .number(-drag.translation.width / scale), "y": .number(-drag.translation.height / scale)])
                    })
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                    .accessibilityLabel(frame.title.isEmpty ? "Agent browser" : frame.title)
                    .accessibilityIdentifier("agent-browser.page")
            } else if !browser.hasLoaded {
                ProgressView("Connecting to agent browser").frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ContentUnavailableView("Ready to watch", systemImage: "globe", description: Text("Ask your agent to browse. Its page appears here."))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    private var controls: some View {
        HStack {
            control("Back", symbol: "chevron.left") { send(["type": .string("key"), "key": .string("Alt+ArrowLeft")]) }
            control("Scroll up", symbol: "arrow.up") { send(["type": .string("scroll"), "y": .number(-500)]) }
            control("Scroll down", symbol: "arrow.down") { send(["type": .string("scroll"), "y": .number(500)]) }
            control("Type", symbol: "keyboard") { typing = true }
            control("Enter", symbol: "return") { send(["type": .string("key"), "key": .string("Enter")]) }
        }.padding(.horizontal, 8).background(.bar)
    }

    private var keyboard: some View {
        NavigationStack {
            Form { TextField("Text for the selected field", text: $text, axis: .vertical).lineLimit(3...10) }
                .navigationTitle("Type in browser")
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { typing = false } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Send") {
                            send(["type": .string("text"), "text": .string(text)])
                            text = ""
                            typing = false
                        }.disabled(text.isEmpty || browser.isBusy)
                    }
                }
        }.presentationDetents([.medium])
    }

    private func control(_ title: String, symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) { Image(systemName: symbol).frame(maxWidth: .infinity, minHeight: 48) }
            .accessibilityLabel(title).disabled(browser.isBusy)
    }

    private func navigate() {
        guard !location.isEmpty else { return }
        editingAddress = false
        send(["type": .string("navigate"), "url": .string(location.contains("://") ? location : "https://\(location)")])
    }

    private func send(_ command: [String: JSONValue]) {
        guard browser.hasControl else { return }
        Task { await browser.command(command) }
    }
}
