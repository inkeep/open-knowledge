import Foundation

public struct LaunchBreaker {
  public let limit: Int
  public let window: TimeInterval
  private var launches: [Launch] = []
  private static let keptStoppingEnds = 2

  private struct Launch {
    let at: Date
    var endedUnexpectedly = false
  }

  public init(limit: Int = 3, window: TimeInterval = 300) {
    self.limit = limit
    self.window = window
  }

  public mutating func allow(at now: Date = Date()) -> Bool {
    launches = launches.filter { now.timeIntervalSince($0.at) < window }
    guard launches.count < limit else { return false }
    launches.append(Launch(at: now))
    return true
  }

  public mutating func launchEnded() {
    guard !launches.isEmpty else { return }
    launches[launches.count - 1].endedUnexpectedly = true
  }

  public var limitCause: LaunchLimitCause {
    launches.filter(\.endedUnexpectedly).count >= Self.keptStoppingEnds ? .keptStopping : .neverStarted
  }

  public mutating func reset() {
    launches.removeAll()
  }
}
