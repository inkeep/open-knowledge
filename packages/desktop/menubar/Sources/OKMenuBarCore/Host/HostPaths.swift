import CryptoKit
import Foundation

public struct HostPaths: Equatable, Sendable {
  public let home: String
  public let userHomeDirName: String
  public let retiredUserHomeDirName: String?

  static let socketPathMaxBytes = 103

  public init(home: String, userHomeDirName: String, retiredUserHomeDirName: String? = nil) {
    self.home = home
    self.userHomeDirName = userHomeDirName
    self.retiredUserHomeDirName = retiredUserHomeDirName
  }

  public var oss: Bool { userHomeDirName == ".openknowledge-oss" }

  public var stateRoot: String {
    let current = (home as NSString).appendingPathComponent(userHomeDirName)
    guard !oss, let retiredUserHomeDirName, !FileManager.default.fileExists(atPath: current) else { return current }
    let retired = (home as NSString).appendingPathComponent(retiredUserHomeDirName)
    return FileManager.default.fileExists(atPath: retired) ? retired : current
  }

  public var runDir: String { (stateRoot as NSString).appendingPathComponent("run") }
  public var discoveryPath: String { (runDir as NSString).appendingPathComponent("gateway.lock") }
  public var tokenPath: String { (runDir as NSString).appendingPathComponent("gateway.token") }
  public var launchRequestPath: String { (runDir as NSString).appendingPathComponent("launch-request.json") }
  public var logPath: String { (stateRoot as NSString).appendingPathComponent("logs/background-host.log") }

  public var controlSocketPath: String {
    let root = stateRoot
    let preferred = (root as NSString).appendingPathComponent("run/host.sock")
    if preferred.utf8.count <= Self.socketPathMaxBytes { return preferred }
    let digest = SHA256.hash(data: Data(root.utf8))
    let id = digest.map { String(format: "%02x", $0) }.joined().prefix(16)
    let prefix = root == (home as NSString).appendingPathComponent(userHomeDirName) ? "openknowledge" : "open-knowledge"
    return "/tmp/\(prefix)-\(id)/host.sock"
  }

  public func openLog() -> Int32? {
    let log = logPath
    let logs = (log as NSString).deletingLastPathComponent
    mkdir((logs as NSString).deletingLastPathComponent, 0o700)
    mkdir(logs, 0o700)
    let fd = open(log, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0o600)
    return fd >= 0 ? fd : nil
  }
}
