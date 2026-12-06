import SwiftUI
import UIKit

struct MessageBubble: View {
    let message: MessageRecord
    var identity = ChatIdentity(name: "Agent")
    @ScaledMetric(relativeTo: .body) private var metadataSize: CGFloat = 11

    var body: some View {
        content
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("studio.message.\(message.id)")
    }

    @ViewBuilder
    private var content: some View {
        switch message.role {
        case .user:
            HStack(alignment: .bottom) {
                Spacer(minLength: 36)
                VStack(alignment: .trailing, spacing: 5) {
                    Text(message.text)
                        .font(.body)
                        .foregroundStyle(HarnessTokens.content)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 11)
                    .frame(minHeight: 44)
                        .background(HarnessTokens.accent.opacity(0.16), in: UnevenRoundedRectangle(
                            topLeadingRadius: 18, bottomLeadingRadius: 18,
                            bottomTrailingRadius: 5, topTrailingRadius: 18
                        ))
                        .contextMenu { copyAction }
                    timestamp
                }
            }
        case .assistant:
            HStack(alignment: .bottom, spacing: 9) {
                AgentAvatar(identity: identity, size: 30)
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        Text(identity.name).font(.system(size: metadataSize, weight: .medium))
                        timestamp
                    }
                    .foregroundStyle(HarnessTokens.content50)
                    MarkdownView(text: message.text)
                        .textSelection(.enabled)
                        .padding(13)
                        .background(HarnessTokens.surface, in: UnevenRoundedRectangle(
                            topLeadingRadius: 18, bottomLeadingRadius: 5,
                            bottomTrailingRadius: 18, topTrailingRadius: 18
                        ))
                        .overlay {
                            UnevenRoundedRectangle(
                                topLeadingRadius: 18, bottomLeadingRadius: 5,
                                bottomTrailingRadius: 18, topTrailingRadius: 18
                            ).strokeBorder(HarnessTokens.content07)
                        }
                        .contextMenu { copyAction }
                }
            }
        case .tool:
            ToolChip(text: message.text)
                .accessibilityIdentifier("studio.tool.\(message.id)")
                .padding(.leading, 39)
        case .system:
            Text(message.text)
                .font(.footnote)
                .foregroundStyle(HarnessTokens.content50)
                .frame(maxWidth: .infinity)
        }
    }

    private var copyAction: some View {
        Button {
            UIPasteboard.general.string = message.text
        } label: {
            Label("Copy", systemImage: "doc.on.doc")
        }
    }

    private var timestamp: some View {
        Text(Date(timeIntervalSince1970: Double(message.at) / 1_000).formatted(date: .omitted, time: .shortened))
            .font(.system(size: metadataSize))
            .foregroundStyle(HarnessTokens.content50)
    }
}

private struct ToolChip: View {
    let text: String
    @State private var expanded = false

    private var summary: String { text.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? text }
    private var hasMore: Bool { text.contains("\n") || summary.count > 60 }

    var body: some View {
        Button {
            if hasMore { expanded.toggle() }
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Image(systemName: "wrench.and.screwdriver").font(.caption)
                    Text(expanded ? "Activity" : summary)
                        .font(.footnote.weight(.medium))
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    if hasMore {
                        Image(systemName: "chevron.right")
                            .font(.caption2.weight(.semibold))
                            .rotationEffect(.degrees(expanded ? 90 : 0))
                    }
                }
                if expanded {
                    Text(text)
                        .font(.system(.footnote, design: .monospaced))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .foregroundStyle(HarnessTokens.content50)
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .frame(minHeight: 44)
            .background(HarnessTokens.content05, in: RoundedRectangle(cornerRadius: HarnessTokens.radiusMedium, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityHint(hasMore ? (expanded ? "Collapses the details" : "Shows the details") : "")
    }
}

struct WorkingIndicator: View {
    let agentName: String?
    let onStop: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var phase = false

    var body: some View {
        HStack(spacing: 10) {
            HStack(spacing: 4) {
                ForEach(0..<3, id: \.self) { index in
                    Circle()
                        .fill(HarnessTokens.accent)
                        .frame(width: 6, height: 6)
                        .opacity(reduceMotion ? 0.7 : (phase ? 1 : 0.3))
                        .animation(reduceMotion ? nil : .easeInOut(duration: 0.6).repeatForever().delay(Double(index) * 0.15), value: phase)
                }
            }
            Text("\(agentName ?? "Your computer") is working…")
                .font(.subheadline)
                .foregroundStyle(HarnessTokens.content50)
            Spacer(minLength: 0)
            Button(action: onStop) {
                Text("Stop")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(HarnessTokens.danger)
                    .frame(minWidth: 44, minHeight: 44)
            }
            .accessibilityIdentifier("studio.cancel")
        }
        .padding(.horizontal, 4)
        .onAppear { phase = true }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("studio.working")
    }
}
