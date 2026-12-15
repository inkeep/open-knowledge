import Darwin
import Foundation
import Testing
import os

@testable import OKMenuBarCore

@Test func startupCheckpointsRecordTheNamedPhaseAndMonotonicDurations() throws {
  let paths = temporaryHome("startup-log")
  defer { try? FileManager.default.removeItem(atPath: paths.home) }
  let start = ContinuousClock.now
  let finish = start.advanced(by: .milliseconds(25))
  let log = StartupLog(paths: paths, source: .menuBar, startedAt: start, now: { finish })
  log.checkpoint(.menuHostSpawnStart, since: start)
  let row = try jsonObject(atPath: paths.logPath)
  #expect(row["phase"] as? String == "menu-host-spawn-start")
  #expect(row["source"] as? String == "menu-bar")
  #expect(row["elapsedMs"] as? Double == 25)
  #expect(row["phaseMs"] as? Double == 25)
  #expect(row["pid"] as? Int == Int(getpid()))
  let time = try #require(row["time"] as? String)
  let formatter = ISO8601DateFormatter()
  formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  #expect(formatter.date(from: time) != nil)
  let content = try String(contentsOfFile: paths.logPath, encoding: .utf8)
  #expect(content.hasSuffix("\n"))
  #expect(!row.values.compactMap { $0 as? String }.contains { $0.contains(paths.home) })
}

@Test func aFailedSpawnCheckpointCarriesTheLauncherErrorIntoTheLogShowLogReveals() throws {
  let paths = temporaryHome("startup-spawn-failed")
  defer { try? FileManager.default.removeItem(atPath: paths.home) }
  let log = StartupLog(paths: paths, source: .menuBar)
  log.checkpoint(.menuHostSpawnFailed, error: "The file “OpenKnowledge Cloud” doesn’t exist.")
  let row = try jsonObject(atPath: paths.logPath)
  #expect(row["phase"] as? String == "menu-host-spawn-failed")
  #expect(row["error"] as? String == "The file “OpenKnowledge Cloud” doesn’t exist.")
}

@Test func startupCheckpointsAppendWithoutRotatingRetainedHistory() throws {
  let paths = temporaryHome("startup-append")
  defer { try? FileManager.default.removeItem(atPath: paths.home) }
  let fd = try #require(paths.openLog())
  close(fd)
  let liveURL = URL(fileURLWithPath: paths.logPath)
  let archiveURL = URL(fileURLWithPath: paths.logPath + ".1")
  var previous = Data(repeating: 120, count: 10 * 1024 * 1024)
  previous.append(0x0A)
  let archive = Data("retained earlier host log\n".utf8)
  try previous.write(to: liveURL)
  try archive.write(to: archiveURL)
  StartupLog(paths: paths, source: .menuBar).checkpoint(.menuEnter)
  #expect(try Data(contentsOf: archiveURL) == archive)
  let current = try Data(contentsOf: liveURL)
  #expect(current.starts(with: previous))
  let appended = Data(current.dropFirst(previous.count))
  let row = try #require(try JSONSerialization.jsonObject(with: appended) as? [String: Any])
  #expect(row["source"] as? String == "menu-bar")
  #expect(row["phase"] as? String == "menu-enter")
}

@Test func anUnavailableStartupLogDoesNotChangeTheLaunchPath() throws {
  let paths = temporaryHome("startup-unavailable")
  defer { try? FileManager.default.removeItem(atPath: paths.home) }
  try Data("not a directory".utf8).write(to: URL(fileURLWithPath: paths.stateRoot))
  #expect(FileManager.default.fileExists(atPath: paths.stateRoot))
  let start = ContinuousClock.now
  let finish = start.advanced(by: .milliseconds(25))
  let log = StartupLog(paths: paths, source: .menuBar, startedAt: start, now: { finish })
  #expect(log.checkpoint(.menuEnter) == finish)
  #expect(!FileManager.default.fileExists(atPath: paths.logPath))
}

@Test func startupCheckpointsPreserveArchiveAndAppendTimingWhenTheLiveLogCannotBeCopied() throws {
  let paths = temporaryHome("startup-copy-denied")
  defer {
    chmod(paths.logPath, 0o600)
    try? FileManager.default.removeItem(atPath: paths.home)
  }
  try #require(geteuid() != 0)
  let initialWriter = try #require(paths.openLog())
  close(initialWriter)
  let liveURL = URL(fileURLWithPath: paths.logPath)
  let archiveURL = URL(fileURLWithPath: paths.logPath + ".1")
  var previous = Data(repeating: 120, count: 10 * 1024 * 1024)
  previous.append(0x0A)
  let archive = Data(
    "{\"name\":\"background-host\",\"source\":\"host\",\"phase\":\"host-enter\",\"elapsedMs\":17,\"phaseMs\":2,\"msg\":\"retained earlier startup context\"}\n".utf8
  )
  try previous.write(to: liveURL)
  try archive.write(to: archiveURL)
  try #require(try Data(contentsOf: archiveURL) == archive)
  let attributes = try FileManager.default.attributesOfItem(atPath: paths.logPath)
  try #require(try #require(attributes[.size] as? Int) > 10 * 1024 * 1024)
  try #require(chmod(paths.logPath, 0o200) == 0)
  let permissions = try FileManager.default.attributesOfItem(atPath: paths.logPath)
  let mode = try #require(permissions[.posixPermissions] as? Int)
  try #require(mode & 0o777 == 0o200)
  let reader = open(paths.logPath, O_RDONLY | O_CLOEXEC | O_NOFOLLOW)
  let readFailure = errno
  if reader >= 0 { close(reader) }
  try #require(reader == -1)
  try #require(readFailure == EACCES)
  var copyFailure: NSError?
  do {
    try FileManager.default.copyItem(atPath: paths.logPath, toPath: paths.logPath + ".copy-probe")
  } catch {
    copyFailure = error as NSError
  }
  let deniedCopy = try #require(copyFailure)
  let appendWriter = try #require(paths.openLog())
  close(appendWriter)
  try #require(try Data(contentsOf: archiveURL) == archive)
  print(
    "startup-copy-precondition uid=\(geteuid()) mode=\(String(mode, radix: 8)) liveBytes=\(previous.count) archiveBytes=\(archive.count) readErrno=\(readFailure) copyDomain=\(deniedCopy.domain) copyCode=\(deniedCopy.code)"
  )

  let start = ContinuousClock.now
  let finish = start.advanced(by: .milliseconds(25))
  let log = StartupLog(paths: paths, source: .menuBar, startedAt: start, now: { finish })
  log.checkpoint(.menuEnter, since: start)

  try #require(chmod(paths.logPath, 0o600) == 0)
  let current = try Data(contentsOf: liveURL)
  let retained = try? Data(contentsOf: archiveURL)
  let appended = Data(current.dropFirst(previous.count))
  print(
    "startup-copy-outcome archiveExists=\(FileManager.default.fileExists(atPath: archiveURL.path)) archiveRetained=\(retained == archive) liveBytes=\(current.count) appendedBytes=\(appended.count)"
  )
  #expect(retained == archive)
  #expect(current.starts(with: previous))
  try #require(!appended.isEmpty)
  let row = try #require(try JSONSerialization.jsonObject(with: appended) as? [String: Any])
  #expect(row["source"] as? String == "menu-bar")
  #expect(row["phase"] as? String == "menu-enter")
  #expect(row["elapsedMs"] as? Double == 25)
  #expect(row["phaseMs"] as? Double == 25)
}

@Test func startupCheckpointsExcludePublicationFromPhaseWorkWithoutLosingTotalElapsedTime() throws {
  let paths = temporaryHome("startup-accounting")
  defer { try? FileManager.default.removeItem(atPath: paths.home) }
  let start = ContinuousClock.now
  let publicationCost = Duration.milliseconds(75)
  let operationWork = Duration.milliseconds(25)
  let operationElapsed = OSAllocatedUnfairLock(initialState: Duration.zero)
  let now: @Sendable () -> ContinuousClock.Instant = {
    let published = FileManager.default.contents(atPath: paths.logPath)?.isEmpty == false
    let publicationElapsed = published ? publicationCost : Duration.zero
    return start.advanced(by: publicationElapsed + operationElapsed.withLock { $0 })
  }
  let log = StartupLog(paths: paths, source: .menuBar, startedAt: start, now: now)
  let since = log.checkpoint(.menuHostRequestStart)
  let firstRow = try jsonObject(atPath: paths.logPath)
  try #require(firstRow["source"] as? String == "menu-bar")
  try #require(firstRow["phase"] as? String == "menu-host-request-start")
  try #require(firstRow["elapsedMs"] as? Double == 0)
  try #require(firstRow["phaseMs"] as? Double == 0)
  let afterPublication = now()
  try #require(start.duration(to: afterPublication) == publicationCost)

  operationElapsed.withLock { $0 = operationWork }
  log.checkpoint(.menuHostRequestFinish, since: since)
  let rows: [[String: Any]] = try String(contentsOfFile: paths.logPath, encoding: .utf8)
    .split(separator: "\n")
    .map { line in
      try #require(try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
    }
  let finish = try #require(rows.first { $0["phase"] as? String == "menu-host-request-finish" })
  try #require(finish["source"] as? String == "menu-bar")
  let totalElapsedMs = try #require(finish["elapsedMs"] as? Double)
  let phaseMs = try #require(finish["phaseMs"] as? Double)
  print(
    "startup-accounting publicationMs=75 operationWorkMs=25 totalElapsedMs=\(totalElapsedMs) phaseMs=\(phaseMs) firstRow=\(firstRow)"
  )
  try #require(totalElapsedMs == 100)
  #expect(phaseMs == 25)
}
