import Darwin
import Foundation

public struct StartupLog: Sendable {
  public enum Source: String, Sendable {
    case menuBar = "menu-bar"
  }

  public enum Phase: String, Sendable {
    case menuEnter = "menu-enter"
    case menuReady = "menu-ready"
    case menuSetupFinish = "menu-setup-finish"
    case menuHostRequestStart = "menu-host-request-start"
    case menuHostRequestFinish = "menu-host-request-finish"
    case menuHostSpawnStart = "menu-host-spawn-start"
    case menuHostSpawnFinish = "menu-host-spawn-finish"
    case menuHostSpawnFailed = "menu-host-spawn-failed"
  }

  private let paths: HostPaths
  private let source: Source
  private let startedAt: ContinuousClock.Instant
  private let now: @Sendable () -> ContinuousClock.Instant

  public init(
    paths: HostPaths,
    source: Source,
    startedAt: ContinuousClock.Instant = .now,
    now: @escaping @Sendable () -> ContinuousClock.Instant = { .now }
  ) {
    self.paths = paths
    self.source = source
    self.startedAt = startedAt
    self.now = now
  }

  @discardableResult
  public func checkpoint(
    _ phase: Phase,
    since: ContinuousClock.Instant? = nil,
    childPid: pid_t? = nil,
    error: String? = nil
  ) -> ContinuousClock.Instant {
    let at = now()
    let date = Date()
    guard let fd = paths.openLog() else { return now() }
    do {
      let formatter = ISO8601DateFormatter()
      formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
      var record: [String: Any] = [
        "level": 30,
        "time": formatter.string(from: date),
        "pid": getpid(),
        "name": "background-host",
        "source": source.rawValue,
        "phase": phase.rawValue,
        "elapsedMs": milliseconds(startedAt.duration(to: at)),
        "phaseMs": milliseconds((since ?? startedAt).duration(to: at)),
      ]
      if let childPid { record["childPid"] = childPid }
      if let error { record["error"] = error }
      var data = try JSONSerialization.data(withJSONObject: record, options: [.sortedKeys])
      data.append(0x0A)
      try FileHandle(fileDescriptor: fd, closeOnDealloc: false).write(contentsOf: data)
    } catch {}
    close(fd)
    return now()
  }

  private func milliseconds(_ duration: Duration) -> Double {
    let parts = duration.components
    return Double(parts.seconds) * 1_000 + Double(parts.attoseconds) / 1_000_000_000_000_000
  }
}
