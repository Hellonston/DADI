import SwiftUI

struct ChatComposer: View {
    @Binding var text: String
    let placeholder: String
    var detail: String?
    var error: String?
    var isSending = false
    var isEnabled = true
    var namespace = "studio"
    var focus: FocusState<Bool>.Binding?
    let onSend: () -> Void
    @FocusState private var isFocused: Bool

    private var canSend: Bool {
        isEnabled && !isSending && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let error {
                HStack(alignment: .top, spacing: 8) {
                    Image(systemName: "exclamationmark.circle")
                        .foregroundStyle(HarnessTokens.warning)
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(HarnessTokens.content50)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    Button("Retry", action: onSend)
                        .font(.caption.weight(.semibold))
                        .frame(minWidth: 44, minHeight: 44)
                        .disabled(!canSend)
                        .accessibilityIdentifier("\(namespace).retry")
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("\(namespace).send-error")
            }
            HStack(alignment: .bottom, spacing: 6) {
                TextField(placeholder, text: $text, axis: .vertical)
                    .focused(focus ?? $isFocused)
                    .font(.body)
                    .lineLimit(1...6)
                    .fixedSize(horizontal: false, vertical: true)
                    .textFieldStyle(.plain)
                    .foregroundStyle(HarnessTokens.content)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                    .frame(minHeight: 48)
                    .accessibilityLabel(placeholder)
                    .accessibilityIdentifier("\(namespace).composer")
                Button(action: onSend) {
                    Image(systemName: isSending ? "ellipsis" : "arrow.up")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(canSend || isSending ? Color.white : HarnessTokens.content50)
                        .frame(width: 40, height: 40)
                        .background(canSend || isSending ? HarnessTokens.accent : HarnessTokens.content07, in: Circle())
                        .frame(width: 48, height: 48)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!canSend)
                .accessibilityLabel(isSending ? "Sending message" : "Send message")
                .accessibilityIdentifier("\(namespace).send")
            }
            .background(HarnessTokens.surface, in: RoundedRectangle(cornerRadius: 26))
            .overlay { RoundedRectangle(cornerRadius: 26).strokeBorder(HarnessTokens.content10) }
            if let detail {
                Text(detail)
                    .font(.caption)
                    .lineLimit(2, reservesSpace: true)
                    .foregroundStyle(HarnessTokens.content50)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 12)
                    .accessibilityIdentifier("\(namespace).model")
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 4)
        .background {
            HarnessTokens.background.ignoresSafeArea(.all, edges: .bottom)
        }
    }
}
