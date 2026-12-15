import Foundation

public enum LoginItemStatus: Equatable, Sendable {
  case enabled
  case notRegistered
  case requiresApproval
  case notFound
  case unknown

  var system: String {
    switch self {
    case .enabled: return "registered"
    case .notRegistered, .notFound: return "not_registered"
    case .requiresApproval: return "needs_approval"
    case .unknown: return "unknown"
    }
  }
}

public protocol LoginItemService {
  var status: LoginItemStatus { get }
  func register() throws
  func unregister() throws
  func openSettings()
}

public struct LoginItemToolResult: Equatable, Sendable {
  public let exitStatus: Int32
  public let stdout: String?
  public let stderr: String?
}

public enum LoginItemTool {
  public static let answered: Int32 = 0
  public static let refused: Int32 = 1
  public static let usageError: Int32 = 2

  static let usage = "usage: login-item register|unregister|status|open-settings"
  static let outsideApp = "login-item runs only from inside the app"

  enum Command: String {
    case register
    case unregister
    case status
    case openSettings = "open-settings"

    func satisfied(by status: LoginItemStatus) -> Bool {
      switch self {
      case .register: return status == .enabled || status == .requiresApproval
      case .unregister: return status == .notRegistered || status == .notFound
      case .status, .openSettings: return true
      }
    }
  }

  public static func run(_ arguments: [String], service: LoginItemService?) -> LoginItemToolResult {
    guard arguments.count == 1, let command = Command(rawValue: arguments[0]) else {
      return LoginItemToolResult(exitStatus: usageError, stdout: nil, stderr: usage)
    }
    guard let service else {
      return LoginItemToolResult(exitStatus: usageError, stdout: nil, stderr: outsideApp)
    }
    var failure: Error?
    do {
      switch command {
      case .register: try service.register()
      case .unregister: try service.unregister()
      case .status: break
      case .openSettings: service.openSettings()
      }
    } catch {
      failure = error
    }
    let status = service.status
    let satisfied = command.satisfied(by: status)
    var answer: [String: Any] = ["system": status.system]
    if !satisfied, let failure = failure as NSError? {
      answer["error"] = [
        "domain": failure.domain,
        "code": failure.code,
        "description": failure.localizedDescription,
      ]
    }
    let data = (try? JSONSerialization.data(withJSONObject: answer, options: [.sortedKeys])) ?? Data()
    return LoginItemToolResult(
      exitStatus: satisfied ? answered : refused, stdout: String(decoding: data, as: UTF8.self), stderr: nil)
  }
}
