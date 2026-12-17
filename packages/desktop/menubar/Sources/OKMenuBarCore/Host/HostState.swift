import Darwin
import Foundation

public enum HostState {
  public static func writeLaunchRequest(_ paths: HostPaths, trigger: String, by: String? = nil, now: Date = Date()) throws {
    var request: [String: Any] = ["trigger": trigger, "requestedAt": timestamp(now)]
    if let by { request["by"] = by }
    try writePrivate(paths, paths.launchRequestPath, request)
  }

  static func jsonBoolean(_ value: Any?) -> Bool? {
    guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
    return number.boolValue
  }

  static func jsonInteger(_ value: Any?) -> Int? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    return Int(exactly: number.doubleValue)
  }

  public static func gatewayOwner(
    _ paths: HostPaths, alive: (pid_t) -> Bool = ProcessTree.isRunning,
    startedAtMs: (pid_t) -> Int? = ProcessTree.startedAtMs
  ) -> GatewayOwner {
    gatewayOwnerObservation(paths, alive: alive, startedAtMs: startedAtMs).owner
  }

  public static func gatewayOwnerObservation(
    _ paths: HostPaths, alive: (pid_t) -> Bool = ProcessTree.isRunning,
    startedAtMs: (pid_t) -> Int? = ProcessTree.startedAtMs
  ) -> (owner: GatewayOwner, pid: pid_t?) {
    let unresolved: (GatewayOwner, pid_t?) = paths.oss && FileManager.default.fileExists(atPath: paths.discoveryPath)
      ? (.unverified, nil) : (.none, nil)
    guard let data = trustedData(paths, paths.discoveryPath),
      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let version = jsonInteger(object["discoveryVersion"]), let pid = jsonInteger(object["pid"]).flatMap(pid_t.init(exactly:)),
      pid > 1
    else { return unresolved }
    if version > SharedHost.discoveryVersion { return alive(pid) ? (.versionMismatch, pid) : (.none, nil) }
    guard version == SharedHost.discoveryVersion, let port = jsonInteger(object["port"]),
      object["startedAt"] is String, let host = object["host"] as? String, ["app", "cli"].contains(host),
      let socket = object["controlSocket"] as? String, object["tokenPath"] as? String == paths.tokenPath
    else { return unresolved }
    if port == 0 {
      guard object["url"] == nil, socket == paths.controlSocketPath, !paths.oss || host == "app"
      else { return unresolved }
      guard alive(pid), !startedAfterRecord(object, live: startedAtMs(pid)) else { return (.none, nil) }
      return (.unverified, pid)
    }
    guard (1...65535).contains(port), let url = object["url"] as? String, loopback(url, port: port)
    else { return unresolved }
    if paths.oss && (socket != paths.controlSocketPath || host != "app") {
      return (.unverified, pid)
    }
    guard alive(pid) else { return (.none, nil) }
    if startedAfterRecord(object, live: startedAtMs(pid)) { return (.none, nil) }
    return jsonBoolean(object["draining"]) == true ? (.none, pid) : (.unverified, pid)
  }

  public static func matchesOSS(_ paths: HostPaths, hello: [String: Any]) -> Bool {
    guard let data = trustedData(paths, paths.discoveryPath),
      let record = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let pid = jsonInteger(record["pid"]).flatMap(pid_t.init(exactly:)),
      jsonInteger(hello["pid"]) == Int(pid), jsonInteger(record["port"]) == jsonInteger(hello["port"]),
      record["controlSocket"] as? String == paths.controlSocketPath,
      record["tokenPath"] as? String == paths.tokenPath
    else { return false }
    let observed = gatewayOwnerObservation(paths)
    return observed.owner == .unverified && observed.pid == pid
  }

  static func startedAfterRecord(_ record: [String: Any], live: Int?) -> Bool {
    guard let live, let processStart = record["processStart"] as? [String: Any],
      let recorded = jsonInteger(processStart["startedAtMs"])
    else { return false }
    return live - recorded > SharedHost.processStartToleranceMs
  }

  public enum OwnerSafetyCause: String, CaseIterable {
    case ownerUnverified = "owner-unverified"
    case unsupportedControlProtocol = "unsupported-control-protocol"
  }

  public static func recordSafetyDiagnostic(_ paths: HostPaths, pid: pid_t, cause: OwnerSafetyCause) -> Bool {
    guard let fd = paths.openLog() else { return false }
    defer { Darwin.close(fd) }
    do {
      var data = try JSONSerialization.data(withJSONObject: [
        "level": 40,
        "time": timestamp(Date()),
        "name": "background-host",
        "event": "background-host-safety",
        "observer": "menu-bar",
        "pid": pid,
        "state": "unverified",
        "phase": "owner-verification",
        "cause": cause.rawValue,
      ], options: [.sortedKeys])
      data.append(0x0A)
      try FileHandle(fileDescriptor: fd, closeOnDealloc: false).write(contentsOf: data)
      return true
    } catch {
      return false
    }
  }

  static func loopback(_ raw: String, port: Int) -> Bool {
    guard let url = URL(string: raw), url.scheme == "http", let host = url.host else { return false }
    return ["127.0.0.1", "localhost", "::1"].contains(host) && url.port == port
  }

  static func timestamp(_ date: Date) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.string(from: date)
  }

  static func writePrivate(_ paths: HostPaths, _ path: String, _ object: [String: Any]) throws {
    try privateRunDir(paths, create: true)
    try atomicWrite(object, to: path)
  }

  static func atomicWrite(_ object: [String: Any], to path: String) throws {
    var data = try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
    data.append(0x0A)
    let temp = path + ".\(getpid()).tmp"
    guard FileManager.default.createFile(atPath: temp, contents: data, attributes: [.posixPermissions: 0o600])
    else { throw CocoaError(.fileWriteUnknown) }
    guard rename(temp, path) == 0 else {
      unlink(temp)
      throw CocoaError(.fileWriteUnknown)
    }
  }

  enum RunFile {
    case absent
    case unreadable
    case contents(Data)
  }

  static func runFile(_ paths: HostPaths, _ path: String) -> RunFile {
    guard (try? privateRunDir(paths, create: false)) != nil else { return .absent }
    var info = stat()
    guard lstat(path, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_uid == geteuid(),
      info.st_mode & 0o077 == 0
    else { return .absent }
    do {
      return .contents(try Data(contentsOf: URL(fileURLWithPath: path)))
    } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
      return .absent
    } catch {
      return .unreadable
    }
  }

  static func trustedData(_ paths: HostPaths, _ path: String) -> Data? {
    guard case .contents(let data) = runFile(paths, path) else { return nil }
    return data
  }

  static func privateRunDir(_ paths: HostPaths, create: Bool) throws {
    let denied = CocoaError(.fileReadNoPermission)
    var info = stat()
    let home = (paths.home as NSString).resolvingSymlinksInPath
    guard lstat(home, &info) == 0, info.st_uid == geteuid(), info.st_mode & S_IFMT == S_IFDIR else { throw denied }
    let chain = [paths.stateRoot, paths.runDir].map {
      (home as NSString).appendingPathComponent(String($0.dropFirst(paths.home.count)))
    }
    for (index, directory) in chain.enumerated() {
      if create { mkdir(directory, 0o700) }
      guard lstat(directory, &info) == 0, info.st_uid == geteuid(), info.st_mode & S_IFMT == S_IFDIR,
        info.st_mode & 0o022 == 0
      else { throw denied }
      if index == chain.count - 1, info.st_mode & 0o777 != 0o700 { throw denied }
    }
  }
}
