import SwiftUI

struct ChatBrowserButton: View {
    @State private var showsStatus = false

    var body: some View {
        Button { showsStatus = true } label: {
            Image("DesktopBrowser")
                .resizable()
                .scaledToFit()
                .frame(width: 22, height: 22)
                .frame(width: 44, height: 44)
        }
        .foregroundStyle(HarnessTokens.content50)
        .accessibilityLabel("Browser")
        .accessibilityIdentifier("chat.browser")
        .popover(isPresented: $showsStatus) {
            Text("The native browser is in development.")
                .font(.subheadline)
                .padding(20)
                .presentationCompactAdaptation(.popover)
        }
    }
}
