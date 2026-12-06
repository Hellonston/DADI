import SwiftUI
import UIKit

struct AgentAvatar: View {
    let identity: ChatIdentity
    var size: CGFloat = 36

    private var tint: Color {
        switch identity.tint {
        case .blue: Color(red: 0.510, green: 0.663, blue: 0.910)
        case .mint: Color(red: 0.514, green: 0.796, blue: 0.706)
        case .amber: Color(red: 0.890, green: 0.745, blue: 0.455)
        case .violet: Color(red: 0.714, green: 0.627, blue: 0.875)
        case .rose: Color(red: 0.875, green: 0.620, blue: 0.686)
        case .cyan: Color(red: 0.502, green: 0.784, blue: 0.839)
        case .olive: Color(red: 0.698, green: 0.745, blue: 0.514)
        case .clay: Color(red: 0.808, green: 0.667, blue: 0.580)
        case .steel: Color(red: 0.620, green: 0.706, blue: 0.765)
        case .graphite: Color(red: 0.573, green: 0.596, blue: 0.651)
        }
    }

    var body: some View {
        Group {
            if let data = identity.imageData, let image = UIImage(data: data) {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
                    .clipShape(RoundedRectangle(cornerRadius: size * 0.28))
            } else if identity.kind == .agent {
                ZStack {
                    BotSilhouette(shape: identity.resolvedShape).fill(tint)
                    HStack(spacing: size * 0.12) {
                        Circle().frame(width: size * 0.1, height: size * 0.1)
                        Circle().frame(width: size * 0.1, height: size * 0.1)
                    }
                    .foregroundStyle(Color(red: 0.145, green: 0.161, blue: 0.196))
                    .offset(y: identity.resolvedShape == .cloud ? 0 : -size * 0.11)
                }
            } else {
                ZStack {
                    RoundedRectangle(cornerRadius: size * 0.28)
                        .fill(tint.opacity(0.18))
                    Image(systemName: identity.kind == .team ? "person.2.fill" : "sparkles")
                        .font(.system(size: size * 0.45, weight: .medium))
                        .foregroundStyle(tint)
                }
            }
        }
        .frame(width: size, height: size)
        .clipped()
        .accessibilityHidden(true)
    }
}

private struct BotSilhouette: Shape {
    let shape: ChatIdentity.Shape

    func path(in rect: CGRect) -> Path {
        var path = Path()
        switch shape {
        case .auto, .circle:
            path.addEllipse(in: CGRect(x: 2.5, y: 2.5, width: 35, height: 35))
        case .squircle:
            path.addRoundedRect(in: CGRect(x: 3, y: 3, width: 34, height: 34), cornerSize: CGSize(width: 11, height: 11))
        case .pill:
            path.addRoundedRect(in: CGRect(x: 2, y: 7, width: 36, height: 26), cornerSize: CGSize(width: 13, height: 13))
        case .triangle:
            path.move(to: CGPoint(x: 20, y: 5.5))
            path.addLine(to: CGPoint(x: 36, y: 33.5))
            path.addLine(to: CGPoint(x: 4, y: 33.5))
            path.closeSubpath()
        case .hexagon:
            path.move(to: CGPoint(x: 20, y: 3.5))
            path.addLine(to: CGPoint(x: 34.5, y: 11.75))
            path.addLine(to: CGPoint(x: 34.5, y: 28.25))
            path.addLine(to: CGPoint(x: 20, y: 36.5))
            path.addLine(to: CGPoint(x: 5.5, y: 28.25))
            path.addLine(to: CGPoint(x: 5.5, y: 11.75))
            path.closeSubpath()
        case .cloud:
            path.move(to: CGPoint(x: 11, y: 32))
            path.addCurve(to: CGPoint(x: 10, y: 17.1), control1: CGPoint(x: 1, y: 32), control2: CGPoint(x: 1, y: 17.1))
            path.addCurve(to: CGPoint(x: 29, y: 12.5), control1: CGPoint(x: 10, y: 3), control2: CGPoint(x: 29, y: 3))
            path.addCurve(to: CGPoint(x: 30, y: 32), control1: CGPoint(x: 40, y: 12.5), control2: CGPoint(x: 40, y: 32))
            path.closeSubpath()
        case .drop:
            path.move(to: CGPoint(x: 20, y: 3))
            path.addCurve(to: CGPoint(x: 6, y: 27), control1: CGPoint(x: 20, y: 3), control2: CGPoint(x: 6, y: 20))
            path.addCurve(to: CGPoint(x: 34, y: 27), control1: CGPoint(x: 6, y: 45), control2: CGPoint(x: 34, y: 45))
            path.addCurve(to: CGPoint(x: 20, y: 3), control1: CGPoint(x: 34, y: 20), control2: CGPoint(x: 20, y: 3))
            path.closeSubpath()
        }
        return path.applying(CGAffineTransform(scaleX: rect.width / 40, y: rect.height / 44))
            .applying(CGAffineTransform(translationX: rect.minX, y: rect.minY))
    }
}
