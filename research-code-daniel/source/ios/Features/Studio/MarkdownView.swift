import SwiftUI
import UIKit

enum MarkdownBlock: Equatable {
    case heading(level: Int, text: String)
    case paragraph(String)
    case bullets([String])
    case numbered(start: Int, items: [String])
    case quote(String)
    case code(language: String?, text: String)
}

enum MarkdownParser {
    static func blocks(_ source: String) -> [MarkdownBlock] {
        var blocks: [MarkdownBlock] = []
        var paragraph: [String] = []
        var bullets: [String] = []
        var numbers: [String] = []
        var numberStart = 1
        var quote: [String] = []

        func flush() {
            if !paragraph.isEmpty { blocks.append(.paragraph(paragraph.joined(separator: "\n"))); paragraph = [] }
            if !bullets.isEmpty { blocks.append(.bullets(bullets)); bullets = [] }
            if !numbers.isEmpty { blocks.append(.numbered(start: numberStart, items: numbers)); numbers = [] }
            if !quote.isEmpty { blocks.append(.quote(quote.joined(separator: "\n"))); quote = [] }
        }

        let lines = source.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var index = 0
        while index < lines.count {
            let line = lines[index]
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            index += 1
            if trimmed.hasPrefix("```") {
                flush()
                let language = trimmed.dropFirst(3).trimmingCharacters(in: .whitespaces)
                var code: [String] = []
                while index < lines.count, !lines[index].trimmingCharacters(in: .whitespaces).hasPrefix("```") {
                    code.append(lines[index])
                    index += 1
                }
                index += 1
                blocks.append(.code(language: language.isEmpty ? nil : language, text: code.joined(separator: "\n")))
            } else if trimmed.isEmpty {
                flush()
            } else if let heading = headingParts(trimmed) {
                flush()
                blocks.append(.heading(level: heading.level, text: heading.text))
            } else if let item = bulletItem(trimmed) {
                if bullets.isEmpty { flush() }
                bullets.append(item)
            } else if let item = numberedItem(trimmed) {
                if numbers.isEmpty { flush(); numberStart = item.number }
                numbers.append(item.text)
            } else if trimmed.hasPrefix(">") {
                if quote.isEmpty { flush() }
                quote.append(String(trimmed.dropFirst().drop { $0 == " " }))
            } else if line.hasPrefix(" "), !bullets.isEmpty || !numbers.isEmpty {
                if !bullets.isEmpty { bullets[bullets.count - 1] += " " + trimmed } else { numbers[numbers.count - 1] += " " + trimmed }
            } else {
                if !bullets.isEmpty || !numbers.isEmpty || !quote.isEmpty { flush() }
                paragraph.append(trimmed)
            }
        }
        flush()
        return blocks
    }

    private static func headingParts(_ line: String) -> (level: Int, text: String)? {
        let hashes = line.prefix { $0 == "#" }.count
        guard (1...6).contains(hashes), line.dropFirst(hashes).first == " " else { return nil }
        return (hashes, line.dropFirst(hashes).trimmingCharacters(in: .whitespaces))
    }

    private static func bulletItem(_ line: String) -> String? {
        guard let first = line.first, "-*+".contains(first), line.dropFirst().first == " " else { return nil }
        return line.dropFirst(2).trimmingCharacters(in: .whitespaces)
    }

    private static func numberedItem(_ line: String) -> (number: Int, text: String)? {
        let digits = line.prefix { $0.isNumber }
        guard !digits.isEmpty, let number = Int(digits) else { return nil }
        let rest = line.dropFirst(digits.count)
        guard let mark = rest.first, ".)".contains(mark), rest.dropFirst().first == " " else { return nil }
        return (number, rest.dropFirst(2).trimmingCharacters(in: .whitespaces))
    }
}

struct MarkdownView: View {
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(MarkdownParser.blocks(text).enumerated()), id: \.offset) { _, block in
                view(for: block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func view(for block: MarkdownBlock) -> some View {
        switch block {
        case .heading(let level, let text):
            inline(text, font: level == 1 ? .title3.weight(.bold) : level == 2 ? .headline : .subheadline.weight(.semibold))
                .padding(.top, 4)
        case .paragraph(let text):
            inline(text)
        case .bullets(let items):
            ForEach(Array(items.enumerated()), id: \.offset) { _, item in listRow(marker: "•", text: item) }
        case .numbered(let start, let items):
            ForEach(Array(items.enumerated()), id: \.offset) { offset, item in listRow(marker: "\(start + offset).", text: item) }
        case .quote(let text):
            inline(text)
                .foregroundStyle(HarnessTokens.content50)
                .padding(.leading, 12)
                .overlay(alignment: .leading) { Capsule().fill(HarnessTokens.content.opacity(0.25)).frame(width: 3) }
        case .code(let language, let text):
            CodeBlockView(language: language, code: text)
        }
    }

    private func listRow(marker: String, text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(marker).foregroundStyle(HarnessTokens.content50).monospacedDigit()
            inline(text)
        }
        .padding(.leading, 4)
    }

    private func inline(_ source: String, font: Font = .body) -> some View {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        let attributed = (try? AttributedString(markdown: source, options: options)) ?? AttributedString(source)
        return Text(attributed)
            .font(font)
            .foregroundStyle(HarnessTokens.content)
            .tint(HarnessTokens.accent)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct CodeBlockView: View {
    let language: String?
    let code: String
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language ?? "code")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(HarnessTokens.content50)
                Spacer(minLength: 8)
                Button {
                    UIPasteboard.general.string = code
                    copied = true
                    Task {
                        try? await Task.sleep(for: .seconds(1.6))
                        copied = false
                    }
                } label: {
                    Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(HarnessTokens.content.opacity(0.78))
                        .frame(minHeight: 44)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Copy code")
                .accessibilityIdentifier("studio.code.copy")
            }
            .padding(.horizontal, 12)
            Divider().overlay(HarnessTokens.content07)
            ScrollView(.horizontal, showsIndicators: false) {
                Text(code)
                    .font(.system(.footnote, design: .monospaced))
                    .foregroundStyle(HarnessTokens.content)
                    .fixedSize()
                    .padding(12)
            }
        }
        .background(HarnessTokens.raised, in: RoundedRectangle(cornerRadius: HarnessTokens.radiusMedium))
        .overlay { RoundedRectangle(cornerRadius: HarnessTokens.radiusMedium).stroke(HarnessTokens.content07, lineWidth: 1) }
    }
}
