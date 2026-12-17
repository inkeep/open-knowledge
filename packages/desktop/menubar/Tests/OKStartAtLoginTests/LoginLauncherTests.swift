import Darwin
import Foundation
import Testing

@testable import OKStartAtLogin

private let installedLauncher = URL(
  fileURLWithPath: "/Applications/OpenKnowledge Cloud.app/Contents/Library/LoginItems/OpenKnowledge Cloud Launcher.app",
  isDirectory: true)
private let installedApp = "/Applications/OpenKnowledge Cloud.app"
private let installedMenuBar = "/Applications/OpenKnowledge Cloud.app/Contents/Library/LoginItems/OpenKnowledge Cloud Menu.app"

private final class RecordingOpener: @unchecked Sendable {
  var opened: [(path: String, activates: Bool)] = []
  let failure: Error?

  init(failing failure: Error? = nil) { self.failure = failure }

  func open(_ app: URL, _ activates: Bool) -> Error? {
    opened.append((app.path, activates))
    return failure
  }
}

private struct LauncherHome {
  let home: String

  init(_ name: String) {
    home = NSTemporaryDirectory() + "oksal-\(name)-\(UUID().uuidString.prefix(8))"
    mkdir(home, 0o700)
  }

  var savedPath: String { home + "/.openknowledge-cloud/background/start-at-login.json" }
  var logPath: String { home + "/.openknowledge-cloud/logs/background-host.log" }

  func save(_ contents: String) throws {
    try FileManager.default.createDirectory(
      atPath: (savedPath as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try Data(contents.utf8).write(to: URL(fileURLWithPath: savedPath))
  }

  func launcher(_ opener: RecordingOpener) -> LoginLauncher {
    LoginLauncher(
      paths: LoginLauncherPaths(home: home, userHomeDirName: ".openknowledge-cloud"),
      layout: LoginLauncherLayout(launcher: installedLauncher, menuBarAppName: "OpenKnowledge Cloud Menu.app"),
      version: "0.90.1",
      open: opener.open)
  }

  func records() throws -> [[String: Any]] {
    try String(contentsOfFile: logPath, encoding: .utf8)
      .split(separator: "\n")
      .map { try #require(try JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any]) }
  }

  func remove() { try? FileManager.default.removeItem(atPath: home) }
}

struct SavedValueCase: CustomTestStringConvertible, Sendable {
  let saved: String?
  let opens: String?
  let activates: Bool
  let read: String
  let open: String
  let level: Int
  var testDescription: String { "saved \(saved ?? "nothing")" }
}

@Test(arguments: [
  SavedValueCase(saved: #"{"chosen":"background"}"#, opens: installedMenuBar, activates: false, read: "background", open: "menu-bar", level: 30),
  SavedValueCase(saved: #"{"chosen":"app"}"#, opens: installedApp, activates: true, read: "app", open: "app", level: 30),
  SavedValueCase(saved: #"{"chosen":"off"}"#, opens: nil, activates: false, read: "off", open: "nothing", level: 30),
  SavedValueCase(saved: nil, opens: nil, activates: false, read: "missing", open: "nothing", level: 30),
  SavedValueCase(saved: #"{"chosen":"#, opens: nil, activates: false, read: "unreadable", open: "nothing", level: 40),
  SavedValueCase(saved: #"{"chosen":"sometimes"}"#, opens: nil, activates: false, read: "unrecognized", open: "nothing", level: 40),
])
func theLauncherOpensWhatTheSavedValueSaysRecordsItAndExitsCleanly(_ example: SavedValueCase) throws {
  let home = LauncherHome("value")
  defer { home.remove() }
  if let saved = example.saved { try home.save(saved) }
  let opener = RecordingOpener()

  let status = home.launcher(opener).run()

  #expect(status == 0)
  #expect(opener.opened.map(\.path) == [example.opens].compactMap { $0 })
  #expect(opener.opened.map(\.activates) == (example.opens == nil ? [] : [example.activates]))
  let records = try home.records()
  #expect(records.count == 1)
  let record = try #require(records.first)
  #expect(record["source"] as? String == "login-launcher")
  #expect(record["read"] as? String == example.read)
  #expect(record["open"] as? String == example.open)
  #expect(record["result"] as? String == (example.opens == nil ? nil : "opened"))
  #expect(record["level"] as? Int == example.level)
  #expect(record["version"] as? String == "0.90.1")
  #expect(record["pid"] as? Int == Int(getpid()))
  let formatter = ISO8601DateFormatter()
  formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  #expect(formatter.date(from: try #require(record["time"] as? String)) != nil)
}

@Test func anOpenTheSystemRefusesIsRecordedAndTheLauncherStillExitsCleanly() throws {
  let home = LauncherHome("open-failed")
  defer { home.remove() }
  try home.save(#"{"chosen":"app"}"#)
  let refusal = NSError(
    domain: NSCocoaErrorDomain, code: NSFileReadNoSuchFileError,
    userInfo: [NSLocalizedDescriptionKey: "The application can’t be opened."])
  let opener = RecordingOpener(failing: refusal)

  let status = home.launcher(opener).run()

  #expect(status == 0)
  #expect(opener.opened.map(\.path) == [installedApp])
  let record = try #require(try home.records().first)
  #expect(record["open"] as? String == "app")
  #expect(record["result"] as? String == "failed")
  #expect(record["level"] as? Int == 40)
  #expect(record["error"] as? String == "The application can’t be opened.")
  #expect(record["errorDomain"] as? String == NSCocoaErrorDomain)
  #expect(record["errorCode"] as? Int == NSFileReadNoSuchFileError)
}

@Test func eachStartAppendsOneRecordAndKeepsWhatTheLogAlreadyHeld() throws {
  let home = LauncherHome("append")
  defer { home.remove() }
  try home.save(#"{"chosen":"off"}"#)
  try FileManager.default.createDirectory(
    atPath: (home.logPath as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
  let earlier = #"{"level":30,"source":"menu-bar","phase":"menu-enter"}"# + "\n"
  try Data(earlier.utf8).write(to: URL(fileURLWithPath: home.logPath))

  _ = home.launcher(RecordingOpener()).run()
  _ = home.launcher(RecordingOpener()).run()

  let content = try String(contentsOfFile: home.logPath, encoding: .utf8)
  #expect(content.hasPrefix(earlier))
  #expect(content.hasSuffix("\n"))
  let records = try home.records()
  #expect(records.count == 3)
  #expect(records.dropFirst().map { $0["source"] as? String } == ["login-launcher", "login-launcher"])
}

private let betaLauncher = URL(
  fileURLWithPath: "/Applications/OpenKnowledge Beta.app/Contents/Library/LoginItems/OpenKnowledge Beta Launcher.app",
  isDirectory: true)
private let betaLauncherInfo: [String: Any] = [
  "OKUserHomeDirName": ".openknowledge-beta",
  "OKMenuBarAppName": "OpenKnowledge Beta Menu.app",
  "CFBundleShortVersionString": "0.91.0",
]

@Test func theLauncherReadsItsHomeAndMenuBarFromItsBundle() throws {
  let home = LauncherHome("bundle")
  defer { home.remove() }
  let saved = home.home + "/.openknowledge-beta/background/start-at-login.json"
  try FileManager.default.createDirectory(
    atPath: (saved as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
  try Data(#"{"chosen":"background"}"#.utf8).write(to: URL(fileURLWithPath: saved))
  let opener = RecordingOpener()
  let launcher = try #require(
    LoginLauncher.from(info: betaLauncherInfo, home: home.home, launcher: betaLauncher, open: opener.open))

  #expect(launcher.run() == 0)

  #expect(
    opener.opened.map(\.path) == [
      "/Applications/OpenKnowledge Beta.app/Contents/Library/LoginItems/OpenKnowledge Beta Menu.app"
    ])
  let log = home.home + "/.openknowledge-beta/logs/background-host.log"
  let record = try #require(
    try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: log))) as? [String: Any])
  #expect(record["version"] as? String == "0.91.0")
}

@Test(arguments: ["OKUserHomeDirName", "OKMenuBarAppName"])
func aLauncherWhoseBundleLacksARequiredKeyIsNotMade(_ missing: String) {
  let info = betaLauncherInfo.filter { $0.key != missing }
  #expect(LoginLauncher.from(info: info, home: "/Users/tim", launcher: betaLauncher, open: RecordingOpener().open) == nil)
}

@Test func beforeTheHomeMovesTheLauncherReadsAndLogsInTheEarlierHomeAndCreatesNoNewOne() throws {
  let home = LauncherHome("moving")
  defer { home.remove() }
  let retired = home.home + "/.open-knowledge-cloud"
  try FileManager.default.createDirectory(atPath: retired + "/background", withIntermediateDirectories: true)
  try Data(#"{"chosen":"background"}"#.utf8).write(to: URL(fileURLWithPath: retired + "/background/start-at-login.json"))
  let opener = RecordingOpener()

  let launcher = LoginLauncher(
    paths: LoginLauncherPaths(
      home: home.home, userHomeDirName: ".openknowledge-cloud", retiredUserHomeDirName: ".open-knowledge-cloud"),
    layout: LoginLauncherLayout(launcher: installedLauncher, menuBarAppName: "OpenKnowledge Cloud Menu.app"),
    version: "0.90.1",
    open: opener.open)

  #expect(launcher.run() == EXIT_SUCCESS)
  #expect(opener.opened.map(\.path) == [installedMenuBar])
  #expect(FileManager.default.fileExists(atPath: retired + "/logs/background-host.log"))
  #expect(!FileManager.default.fileExists(atPath: home.home + "/.openknowledge-cloud"))
}


@Test func ossRejectsMismatchedLoginTarget() {
  let info = ["OKChannel":"oss","OKUserHomeDirName":".openknowledge","OKMenuBarAppName":"OpenKnowledge-OSS Menu.app"]
  #expect(LoginLauncher.from(info:info,home:"/synthetic",launcher:installedLauncher,open:{_,_ in nil}) == nil)
}
