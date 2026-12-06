import SwiftUI

struct SuiteHeader: View {
    @Environment(HarnessStore.self) private var store

    var body: some View {
        HStack {
            Menu {
                ForEach(HarnessMode.allCases) { mode in
                    Button {
                        store.setMode(mode)
                    } label: {
                        Label(mode.title, systemImage: store.mode == mode ? "checkmark" : mode.style.symbol)
                    }
                    .accessibilityIdentifier("mode.\(mode.rawValue)")
                }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: store.mode.style.symbol)
                        .foregroundStyle(store.mode.style.tint)
                    Text(store.mode.title)
                    Image(systemName: "chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(HarnessTokens.content50)
                }
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(HarnessTokens.content)
                .padding(.horizontal, 14)
                .frame(minHeight: 44)
                .background(HarnessTokens.surface, in: Capsule())
                .overlay { Capsule().strokeBorder(HarnessTokens.content07) }
            }
            .accessibilityLabel("Suite: \(store.mode.title)")
            .accessibilityIdentifier("suite.selector")
            Spacer()
            Button { store.workspace.navigationPath.append(.settings) } label: {
                Image(systemName: "gearshape")
                    .font(.system(size: 19, weight: .regular))
                    .foregroundStyle(HarnessTokens.content50)
                    .frame(width: 44, height: 44)
                    .background(HarnessTokens.surface, in: Circle())
                    .overlay { Circle().strokeBorder(HarnessTokens.content07) }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Settings")
            .accessibilityIdentifier("suite.settings")
            .disabled(store.workspace.navigationPath.last == .settings)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        .background(HarnessTokens.background)
    }
}
