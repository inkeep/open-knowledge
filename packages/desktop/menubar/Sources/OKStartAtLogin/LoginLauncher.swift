import Darwin
import Foundation

public struct LoginLauncherPaths: Equatable, Sendable {
  public let stateRoot: String
  public let startAtLoginPath: String
  public let logPath: String

  public init(home: String, userHomeDirName: String, retiredUserHomeDirName: String? = nil) {
    let current = (home as NSString).appendingPathComponent(userHomeDirName)
    let retired = retiredUserHomeDirName.map { (home as NSString).appendingPathComponent($0) }
    stateRoot =
      if let retired, !FileManager.default.fileExists(atPath: current), FileManager.default.fileExists(atPath: retired) {
        retired
      } else {
        current
      }
    startAtLoginPath = (stateRoot as NSString).appendingPathComponent("background/start-at-login.json")
    logPath = (stateRoot as NSString).appendingPathComponent("logs/background-host.log")
  }
}

public struct LoginLauncherLayout: Equatable, Sendable {
  public let app: URL
  public let menuBar: URL

  public init(launcher: URL, menuBarAppName: String) {
    let loginItems = launcher.deletingLastPathComponent()
    menuBar = loginItems.appendingPathComponent(menuBarAppName, isDirectory: true)
    app = loginItems.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
  }
}

public enum LoginLauncherTarget: String, Sendable {
  case menuBar = "menu-bar"
  case app
}

public struct LoginLauncher {
  public typealias Open = (_ app: URL, _ activates: Bool) -> Error?

  let paths: LoginLauncherPaths
  let layout: LoginLauncherLayout
  let version: String?
  let open: Open

  public init(paths: LoginLauncherPaths, layout: LoginLauncherLayout, version: String?, open: @escaping Open) {
    self.paths = paths
    self.layout = layout
    self.version = version
    self.open = open
  }

  public static func from(info: [String: Any], home: String, launcher: URL, open: @escaping Open) -> LoginLauncher? {
    guard let userHomeDirName = info["OKUserHomeDirName"] as? String,
      let menuBarAppName = info["OKMenuBarAppName"] as? String
    else { return nil }
    if info["OKChannel"] as? String == "oss" || userHomeDirName == ".openknowledge-oss" || menuBarAppName == "OpenKnowledge-OSS Menu.app" {
      guard info["OKChannel"] as? String == "oss", userHomeDirName == ".openknowledge-oss",
        menuBarAppName == "OpenKnowledge-OSS Menu.app", info["OKRetiredUserHomeDirName"] == nil,
        info["CFBundleIdentifier"] as? String == "com.openknowledge.oss.launcher"
      else { return nil }
    }
    return LoginLauncher(
      paths: LoginLauncherPaths(
        home: home, userHomeDirName: userHomeDirName,
        retiredUserHomeDirName: info["OKRetiredUserHomeDirName"] as? String),
      layout: LoginLauncherLayout(launcher: launcher, menuBarAppName: menuBarAppName),
      version: info["CFBundleShortVersionString"] as? String,
      open: open)
  }

  public func run() -> Int32 {
    let saved = SavedStartAtLogin.read(atPath: paths.startAtLoginPath)
    let target = Self.target(for: saved)
    let failure = target.flatMap { target in
      switch target {
      case .menuBar: return open(layout.menuBar, false)
      case .app: return open(layout.app, true)
      }
    }
    record(saved: saved, target: target, failure: failure)
    return EXIT_SUCCESS
  }

  static func target(for saved: SavedStartAtLogin) -> LoginLauncherTarget? {
    switch saved {
    case .chosen(.background): return .menuBar
    case .chosen(.app): return .app
    case .chosen(.off), .missing, .unreadable, .unrecognized: return nil
    }
  }

  func record(saved: SavedStartAtLogin, target: LoginLauncherTarget?, failure: Error?) {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    var record: [String: Any] = [
      "level": saved.isAbnormal || failure != nil ? 40 : 30,
      "time": formatter.string(from: Date()),
      "pid": getpid(),
      "source": "login-launcher",
      "read": saved.recorded,
      "open": target?.rawValue ?? "nothing",
    ]
    if let version { record["version"] = version }
    if target != nil { record["result"] = failure == nil ? "opened" : "failed" }
    if let failure = failure as NSError? {
      record["error"] = failure.localizedDescription
      record["errorDomain"] = failure.domain
      record["errorCode"] = failure.code
    }
    guard var line = try? JSONSerialization.data(withJSONObject: record, options: [.sortedKeys]) else { return }
    line.append(0x0A)
    mkdir(paths.stateRoot, 0o700)
    mkdir((paths.logPath as NSString).deletingLastPathComponent, 0o700)
    let fd = Darwin.open(paths.logPath, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0o600)
    guard fd >= 0 else { return }
    defer { close(fd) }
    try? FileHandle(fileDescriptor: fd, closeOnDealloc: false).write(contentsOf: line)
  }
}
