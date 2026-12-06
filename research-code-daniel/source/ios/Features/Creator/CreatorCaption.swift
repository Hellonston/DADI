import Foundation

struct CreatorCaption: Codable, Identifiable, Equatable, Sendable {
    var id = UUID().uuidString
    var text: String
    var start: Double
    var end: Double

    func validate(duration: Double) throws {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.utf8.count <= 10000,
              start.isFinite, end.isFinite, start >= 0, end > start, end <= duration else { throw CreatorSubtitleError.invalidRange }
    }

    static func parseSRT(_ input: String) throws -> [CreatorCaption] {
        let blocks = input.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n\n").filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        guard blocks.count <= 1000 else { throw CreatorSubtitleError.tooMany }
        return try blocks.map { block in
            var lines = block.components(separatedBy: "\n")
            if let first = lines.first, Int(first.trimmingCharacters(in: .whitespaces)) != nil { lines.removeFirst() }
            guard let timing = lines.first else { throw CreatorSubtitleError.invalidFormat }
            let parts = timing.components(separatedBy: "-->")
            guard parts.count == 2 else { throw CreatorSubtitleError.invalidFormat }
            let start = try seconds(parts[0])
            let end = try seconds(parts[1])
            let caption = CreatorCaption(text: lines.dropFirst().joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines), start: start, end: end)
            try caption.validate(duration: .greatestFiniteMagnitude)
            return caption
        }
    }

    static func srt(_ captions: [CreatorCaption]) -> String {
        captions.sorted { $0.start < $1.start }.enumerated().map { index, caption in
            "\(index + 1)\n\(timestamp(caption.start)) --> \(timestamp(caption.end))\n\(caption.text)"
        }.joined(separator: "\n\n") + "\n"
    }

    private static func seconds(_ text: String) throws -> Double {
        let pattern = #"^(\d{2,}):(\d{2}):(\d{2})[,.](\d{3})$"#
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard value.range(of: pattern, options: .regularExpression) != nil else { throw CreatorSubtitleError.invalidFormat }
        let parts = value.replacingOccurrences(of: ",", with: ":").replacingOccurrences(of: ".", with: ":").split(separator: ":").compactMap { Double($0) }
        guard parts.count == 4, parts[1] < 60, parts[2] < 60 else { throw CreatorSubtitleError.invalidFormat }
        return parts[0] * 3600 + parts[1] * 60 + parts[2] + parts[3] / 1000
    }

    private static func timestamp(_ seconds: Double) -> String {
        let value = max(0, Int((seconds * 1000).rounded()))
        return String(format: "%02d:%02d:%02d,%03d", value / 3600000, value / 60000 % 60, value / 1000 % 60, value % 1000)
    }
}

enum CreatorSubtitleError: Error, LocalizedError {
    case invalidFormat, invalidRange, tooMany
    var errorDescription: String? {
        switch self {
        case .invalidFormat: "Choose an SRT file with valid time codes."
        case .invalidRange: "Each caption needs text and a time range inside the exported clip."
        case .tooMany: "Import up to 1,000 captions at a time."
        }
    }
}
