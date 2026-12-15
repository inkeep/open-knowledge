import AppKit
import Foundation
import Testing

@testable import OKMenuBarCore

private final class HostWire {
  var requests: [(kind: String, params: [String: Any])] = []
  var connected = true
  var replies: [MenuRefresh.Reply] = []
  var scheduled: [(delay: TimeInterval, run: () -> Void)] = []

  lazy var refresh = MenuRefresh(
    send: { [unowned self] in
      guard self.connected else { return nil }
      return { kind, params, done in
        self.requests.append((kind, params))
        done(.success(["layout": ["state": "up-to-date", "items": []]]))
      }
    },
    after: { [unowned self] delay, run in self.scheduled.append((delay, run)) },
    deliver: { [unowned self] reply in self.replies.append(reply) })

  var viewRequests: [[String: Any]] { requests.filter { $0.kind == "menu-bar" }.map(\.params) }

  func runScheduled() {
    let due = scheduled
    scheduled = []
    for task in due { task.run() }
  }
}

@MainActor @Test func openingTheMenuAsksTheHostForAMenuOpenViewAndNothingElseDoes() throws {
  let wire = HostWire()
  var opened = 0
  let delegate = StatusMenuDelegate(refresh: wire.refresh, opened: { opened += 1 }, rebuild: {})
  let menu = NSMenu()
  delegate.menuNeedsUpdate(menu)
  #expect(wire.requests.isEmpty)
  delegate.menuWillOpen(menu)
  #expect(delegate.isOpen)
  #expect(opened == 1)
  #expect(wire.requests.map(\.kind) == ["menu-bar"])
  #expect(wire.viewRequests.first?["menuOpen"] as? Bool == true)
  #expect(wire.replies.count == 1)
  delegate.menuDidClose(menu)
  #expect(!delegate.isOpen)
}

@Test func aPushedViewChangeAsksForAPlainViewOnceAfterItsDelayHoweverManyArrive() {
  let wire = HostWire()
  for (topic, body) in [("menu", ["kind": "view"]), ("folders", [:]), ("menu", ["kind": "cloud"])] as [(String, [String: Any])] {
    #expect(MenuHostEvent.of(topic: topic, body: body) == .viewChanged)
    wire.refresh.pushed()
  }
  #expect(wire.requests.isEmpty)
  #expect(wire.scheduled.map(\.delay) == [MenuRefresh.pushDelay])
  wire.runScheduled()
  #expect(wire.viewRequests.count == 1)
  #expect(wire.viewRequests.first?["menuOpen"] == nil)
  wire.refresh.pushed()
  wire.runScheduled()
  #expect(wire.viewRequests.count == 2)
  #expect(wire.viewRequests.allSatisfy { $0["menuOpen"] == nil })
}

@Test func aNewConnectionAsksForAPlainViewAndNothingIsSentWithoutOne() {
  let wire = HostWire()
  wire.refresh.connected()
  #expect(wire.viewRequests.count == 1)
  #expect(wire.viewRequests.first?["menuOpen"] == nil)
  wire.connected = false
  wire.refresh.menuOpened()
  wire.refresh.pushed()
  wire.runScheduled()
  #expect(wire.viewRequests.count == 1)
  #expect(wire.replies.count == 1)
}

@Test func hostEventsSplitIntoStoppingAndViewChanges() {
  #expect(MenuHostEvent.of(topic: "menu", body: ["kind": "stopping", "reason": "stop"]) == .stopping(reason: "stop"))
  #expect(MenuHostEvent.of(topic: "menu", body: ["kind": "stopping"]) == .stopping(reason: ""))
  #expect(MenuHostEvent.of(topic: "folders", body: ["kind": "stopping"]) == .viewChanged)
  #expect(MenuHostEvent.of(topic: "gateway", body: ["kind": "account"]) == .ignored)
}
