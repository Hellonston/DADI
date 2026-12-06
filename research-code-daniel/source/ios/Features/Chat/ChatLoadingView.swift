import SwiftUI

struct ChatLoadingView: View {
    let identity: ChatIdentity
    var namespace = "inbox"

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            ForEach(0..<3) { index in
                HStack(alignment: .bottom, spacing: 10) {
                    if index == 1 { Spacer(minLength: 60) }
                    RoundedRectangle(cornerRadius: 18)
                        .fill(HarnessTokens.content.opacity(0.04))
                        .frame(maxWidth: index == 1 ? 190 : 245)
                        .frame(height: index == 2 ? 88 : 54)
                    if index != 1 { Spacer(minLength: 30) }
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 20)
        .padding(.top, 26)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Loading messages")
        .accessibilityIdentifier("\(namespace).loading")
    }
}
