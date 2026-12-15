import Foundation

public enum HostControl {
  public typealias Send = (
    _ kind: String, _ params: [String: Any], _ completion: @escaping (Result<Any?, Error>) -> Void
  ) -> Void

  public static func requestLaunch(_ paths: HostPaths, trigger: String) {
    do {
      try HostState.writeLaunchRequest(paths, trigger: trigger, by: trigger == "user" ? "menu" : nil)
    } catch {
      NSLog("%@", "OpenKnowledge menu bar: could not write the launch request at \(paths.launchRequestPath): \(error); the host starts with trigger login")
    }
  }

  public static let quitParams: [String: Any] = ["by": "menu"]

  public enum QuitOutcome: String, Equatable {
    case quitting, stayed, postponed
  }

  public static func quitOutcome(_ reply: Any?) -> QuitOutcome? {
    guard let reply = reply as? [String: Any], let outcome = reply["outcome"] as? String
    else { return nil }
    return QuitOutcome(rawValue: outcome)
  }

  public static func quit(
    _ paths: HostPaths, send: Send?, failed: @escaping (String) -> Void, postponed: @escaping () -> Void,
    quitNow: @escaping () -> Void, askApp: () -> Void,
    alive: (pid_t) -> Bool = ProcessTree.isRunning
  ) {
    guard let send else {
      let observed = HostState.gatewayOwnerObservation(paths, alive: alive)
      if observed.owner != .none, let pid = observed.pid {
        NSLog("%@", "OpenKnowledge menu bar: Quit found background process \(pid) running but not connected; not quitting")
        return failed(SharedCopy.quitTryAgain)
      }
      NSLog("%@", "OpenKnowledge menu bar: no background process is connected; Quit asks the app, and the menu bar quits once the app has")
      return askApp()
    }
    send("quit", quitParams) { result in
      switch result {
      case .success(let reply):
        switch quitOutcome(reply) {
        case .quitting: quitNow()
        case .stayed: NSLog("%@", "OpenKnowledge menu bar: Quit ended; nothing stopped because the app did not agree to quit")
        case .postponed:
          NSLog("%@", "OpenKnowledge menu bar: Quit postponed; folder sync has an edit it cannot save")
          postponed()
        case nil: NSLog("%@", "OpenKnowledge menu bar: the background process answered Quit in a way the menu bar cannot read")
        }
      case .failure(let error as ControlSocket.Failure) where error.code != nil:
        NSLog("%@", "OpenKnowledge menu bar: the background process refused Quit: \(error.description)")
        failed(SharedCopy.quitTryAgain)
      case .failure(let error):
        NSLog("%@", "OpenKnowledge menu bar: the Quit request did not reach the background process: \(error)")
        failed(SharedCopy.quitTryAgain)
      }
    }
  }
}
