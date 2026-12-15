import Foundation

public enum StartAtLoginChoice: String, CaseIterable, Sendable {
  case off
  case background
  case app
}

public enum SavedStartAtLogin: Equatable, Sendable {
  case chosen(StartAtLoginChoice)
  case missing
  case unreadable
  case unrecognized

  public static func read(atPath path: String) -> SavedStartAtLogin {
    let data: Data
    do {
      data = try Data(contentsOf: URL(fileURLWithPath: path))
    } catch CocoaError.fileReadNoSuchFile {
      return .missing
    } catch {
      return .unreadable
    }
    guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return .unreadable }
    guard let raw = object["chosen"] as? String, let choice = StartAtLoginChoice(rawValue: raw) else {
      return .unrecognized
    }
    return .chosen(choice)
  }

  var recorded: String {
    switch self {
    case .chosen(let choice): return choice.rawValue
    case .missing: return "missing"
    case .unreadable: return "unreadable"
    case .unrecognized: return "unrecognized"
    }
  }

  var isAbnormal: Bool {
    switch self {
    case .unreadable, .unrecognized: return true
    case .chosen, .missing: return false
    }
  }
}
