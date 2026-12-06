import SwiftUI
import UIKit

struct ModeStyle {
    let tint: Color
    let symbol: String

    private static func dynamic(dark: UIColor, light: UIColor) -> Color {
        Color(uiColor: UIColor { $0.userInterfaceStyle == .dark ? dark : light })
    }

    static let action = ModeStyle(
        tint: dynamic(dark: UIColor(red: 0.31, green: 0.76, blue: 0.84, alpha: 1), light: UIColor(red: 0.03, green: 0.42, blue: 0.53, alpha: 1)),
        symbol: "chevron.left.forwardslash.chevron.right"
    )
    static let creative = ModeStyle(
        tint: dynamic(dark: UIColor(red: 0.85, green: 0.58, blue: 0.96, alpha: 1), light: UIColor(red: 0.54, green: 0.20, blue: 0.70, alpha: 1)),
        symbol: "sparkles"
    )
}

extension HarnessMode {
    var style: ModeStyle { self == .action ? .action : .creative }
}
