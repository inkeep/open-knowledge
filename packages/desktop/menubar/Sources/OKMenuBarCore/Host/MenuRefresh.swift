import Foundation

public enum MenuHostEvent: Equatable {
  case stopping(reason: String)
  case viewChanged
  case ignored

  public static func of(topic: String, body: [String: Any]) -> MenuHostEvent {
    guard topic == "menu" || topic == "folders" else { return .ignored }
    if topic == "menu", body["kind"] as? String == "stopping" {
      return .stopping(reason: body["reason"] as? String ?? "")
    }
    return .viewChanged
  }
}

public final class MenuRefresh {
  public struct Reply {
    public let view: Result<Any?, Error>
  }

  public static let pushDelay: TimeInterval = 0.3

  private let send: () -> HostControl.Send?
  private let after: (TimeInterval, @escaping () -> Void) -> Void
  private let deliver: (Reply) -> Void
  private var pushPending = false

  public init(
    send: @escaping () -> HostControl.Send?,
    after: @escaping (TimeInterval, @escaping () -> Void) -> Void = { delay, run in
      DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: run)
    },
    deliver: @escaping (Reply) -> Void
  ) {
    self.send = send
    self.after = after
    self.deliver = deliver
  }

  public func menuOpened() {
    request(menuOpen: true)
  }

  public func connected() {
    request(menuOpen: false)
  }

  public func pushed() {
    guard !pushPending else { return }
    pushPending = true
    after(Self.pushDelay) { [weak self] in
      guard let self else { return }
      self.pushPending = false
      self.request(menuOpen: false)
    }
  }

  private func request(menuOpen: Bool) {
    guard let send = send() else { return }
    let deliver = deliver
    send("menu-bar", menuOpen ? ["menuOpen": true] : [:]) { view in deliver(Reply(view: view)) }
  }
}
