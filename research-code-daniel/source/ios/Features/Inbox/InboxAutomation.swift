import Foundation

struct InboxAutomation: Identifiable, Codable {
    enum Frequency: String, CaseIterable, Identifiable, Codable {
        case daily, weekdays, interval
        var id: String { rawValue }
        var title: String { rawValue.capitalized }
    }

    var id = UUID().uuidString
    var name = ""
    var agentID: String
    var prompt = ""
    var frequency: Frequency = .weekdays
    var hour = 9
    var minute = 0
    var intervalMinutes = 60
    var timezone = TimeZone.current.identifier

    var scheduleLabel: String {
        if frequency == .interval { return "Every \(intervalMinutes) minutes" }
        return "\(frequency.title) at \(String(format: "%02d:%02d", hour, minute))"
    }
}
