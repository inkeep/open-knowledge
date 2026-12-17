import Foundation

public struct LaunchRequests {
  private var stopping: String?
  private var starting = false
  private var pending: String?
  private var restartsHeld = false
  public private(set) var adoptedService: OSSService?
  public private(set) var breaker = LaunchBreaker()
  public private(set) var stoppedTrying: LaunchLimitCause?

  public init() {}

  public var waitingForStart: Bool { starting }

  public mutating func connected(to service: OSSService? = nil) {
    adoptedService = service
    stopping = nil
    starting = false
    pending = nil
    stoppedTrying = nil
  }

  public mutating func tryAgain() {
    breaker.reset()
    stoppedTrying = nil
  }

  public mutating func holdRestarts() {
    restartsHeld = true
  }

  @discardableResult
  public mutating func stoppingAnnounced(reason: String) -> CloseAction {
    stopping = reason
    return Self.closeAction(for: reason)
  }

  public mutating func request(_ trigger: String, connected: Bool) -> String? {
    if connected {
      if stopping != nil, pending == nil { pending = trigger }
      return nil
    }
    guard starting else { return trigger }
    if pending == nil { pending = trigger }
    return nil
  }

  @discardableResult
  public mutating func launching(at now: Date = Date()) -> Bool {
    guard breaker.allow(at: now) else {
      stoppedTrying = breaker.limitCause
      return false
    }
    starting = true
    return true
  }

  public mutating func startWaitEnded() -> String? {
    defer {
      starting = false
      pending = nil
    }
    return starting && !restartsHeld ? pending ?? "menu" : nil
  }

  public mutating func lost() -> String? {
    defer {
      stopping = nil
      pending = nil
    }
    if stopping == nil || stopping == "signal" { breaker.launchEnded() }
    if restartsHeld { return nil }
    switch Self.closeAction(for: stopping) {
    case .quit: return nil
    case .relaunch: return pending ?? "menu"
    case .stayDown: return pending
    }
  }

  public func ownerExited(waiting trigger: String) -> String? {
    restartsHeld ? nil : trigger
  }

  public static func launchHeld(by observed: (owner: GatewayOwner, pid: pid_t?)) -> pid_t? {
    observed.owner == .none ? observed.pid : nil
  }

  public enum RefusedOwnerStep: Equatable {
    case keepWaiting
    case connect(String)
    case reconnect
  }

  public func refusedOwnerStep(_ observed: (owner: GatewayOwner, pid: pid_t?), waiting trigger: String) -> RefusedOwnerStep {
    guard observed.owner == .none else { return .keepWaiting }
    return ownerExited(waiting: trigger).map(RefusedOwnerStep.connect) ?? .reconnect
  }

  public enum CloseAction: Equatable {
    case relaunch
    case stayDown
    case quit
  }

  public static let hostStopReasons: Set<String> = [
    "stop", "quit", "signal", "update", "bundle-replaced", "replaced", "idle",
  ]

  public static func closeAction(for reason: String?) -> CloseAction {
    switch reason {
    case nil, "idle", "signal", "bundle-replaced", "replaced": return .relaunch
    case "update", "quit": return .quit
    default: return .stayDown
    }
  }
}
