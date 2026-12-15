import Foundation
import Testing

@testable import OKStartAtLogin

private final class ScriptedLoginItem: LoginItemService, @unchecked Sendable {
  var status: LoginItemStatus
  let afterCall: LoginItemStatus
  let failure: NSError?
  var calls: [String] = []

  init(_ status: LoginItemStatus, after afterCall: LoginItemStatus? = nil, failing failure: NSError? = nil) {
    self.status = status
    self.afterCall = afterCall ?? status
    self.failure = failure
  }

  func register() throws { try call("register") }
  func unregister() throws { try call("unregister") }
  func openSettings() { calls.append("open-settings") }

  private func call(_ name: String) throws {
    calls.append(name)
    status = afterCall
    if let failure { throw failure }
  }
}

private func smError(_ code: Int) -> NSError {
  NSError(domain: "SMAppServiceErrorDomain", code: code, userInfo: [NSLocalizedDescriptionKey: "macOS said \(code)"])
}

private func answer(_ result: LoginItemToolResult) throws -> [String: Any] {
  let stdout = try #require(result.stdout)
  return try #require(try JSONSerialization.jsonObject(with: Data(stdout.utf8)) as? [String: Any])
}

@Test(arguments: [
  (LoginItemStatus.enabled, "registered"),
  (.notRegistered, "not_registered"),
  (.notFound, "not_registered"),
  (.requiresApproval, "needs_approval"),
])
func statusReportsWhatMacOSSaysWithoutChangingAnything(_ status: LoginItemStatus, _ system: String) throws {
  let item = ScriptedLoginItem(status)
  let result = LoginItemTool.run(["status"], service: item)
  #expect(result.exitStatus == 0)
  #expect(try answer(result) as NSDictionary == ["system": system])
  #expect(result.stderr == nil)
  #expect(item.calls.isEmpty)
}

@Test(arguments: [
  ("register", LoginItemStatus.notFound, LoginItemStatus.enabled, nil as Int?, "registered"),
  ("register", .enabled, .enabled, 12, "registered"),
  ("register", .requiresApproval, .requiresApproval, 11, "needs_approval"),
  ("unregister", .enabled, .notRegistered, nil, "not_registered"),
  ("unregister", .notRegistered, .notRegistered, 6, "not_registered"),
  ("unregister", .requiresApproval, .notRegistered, nil, "not_registered"),
])
func aChangeIsAnsweredByTheStateMacOSReportsAfterIt(
  _ command: String, _ before: LoginItemStatus, _ after: LoginItemStatus, _ errorCode: Int?, _ system: String
) throws {
  let item = ScriptedLoginItem(before, after: after, failing: errorCode.map(smError))
  let result = LoginItemTool.run([command], service: item)
  #expect(item.calls == [command])
  #expect(result.exitStatus == 0)
  #expect(try answer(result) as NSDictionary == ["system": system])
}

@Test(arguments: [
  ("register", LoginItemStatus.notFound, "not_registered"),
  ("unregister", .enabled, "registered"),
  ("unregister", .requiresApproval, "needs_approval"),
])
func aChangeMacOSDoesNotMakeIsARefusalCarryingItsError(
  _ command: String, _ state: LoginItemStatus, _ system: String
) throws {
  let item = ScriptedLoginItem(state, failing: smError(22))
  let result = LoginItemTool.run([command], service: item)
  #expect(result.exitStatus == 1)
  #expect(
    try answer(result) as NSDictionary == [
      "system": system,
      "error": ["domain": "SMAppServiceErrorDomain", "code": 22, "description": "macOS said 22"],
    ])
}

@Test(arguments: [LoginItemStatus.enabled, .requiresApproval])
func openSettingsOpensTheLoginItemsPaneAndAnswersTheStatusWithoutChangingIt(_ status: LoginItemStatus) throws {
  let item = ScriptedLoginItem(status)
  let result = LoginItemTool.run(["open-settings"], service: item)
  #expect(item.calls == ["open-settings"])
  #expect(result.exitStatus == 0)
  #expect(try answer(result) as NSDictionary == ["system": status.system])
}

@Test(arguments: [[], ["enable"], ["register", "now"], ["open-settings", "now"]])
func anythingButOneKnownCommandIsAUsageErrorThatTouchesNothing(_ arguments: [String]) {
  let item = ScriptedLoginItem(.enabled)
  let result = LoginItemTool.run(arguments, service: item)
  #expect(result.exitStatus == 2)
  #expect(result.stdout == nil)
  #expect(result.stderr == "usage: login-item register|unregister|status|open-settings")
  #expect(item.calls.isEmpty)
}
