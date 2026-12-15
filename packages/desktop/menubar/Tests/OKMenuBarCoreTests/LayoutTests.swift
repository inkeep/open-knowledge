import Foundation
import Testing

@testable import OKMenuBarCore

struct CoreFixture {
  let object: [String: Any]

  static func load() throws -> CoreFixture {
    var tests = URL(fileURLWithPath: #filePath)
    tests.deleteLastPathComponent()
    tests.deleteLastPathComponent()
    let data = try Data(contentsOf: tests.appendingPathComponent("Fixtures/core-menu.json"))
    return CoreFixture(object: try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any]))
  }

  var product: String { object["product"] as? String ?? "" }
  var now: Date { Date(timeIntervalSince1970: (object["now"] as? Double ?? 0) / 1000) }
  var reply: [String: Any] { object["reply"] as? [String: Any] ?? [:] }
  var layout: [String: Any] { reply["layout"] as? [String: Any] ?? [:] }
  func list(_ key: String) -> [[String: Any]] { object[key] as? [[String: Any]] ?? [] }
}

func canonical(_ value: Any) throws -> String {
  let data = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .fragmentsAllowed])
  return String(decoding: data, as: UTF8.self)
}

private func withoutLogPath(_ items: Any?) -> [[String: Any]] {
  (items as? [[String: Any]] ?? []).map { item in
    guard var action = item["action"] as? [String: Any], action["kind"] as? String == "show-log" else { return item }
    action.removeValue(forKey: "path")
    var copy = item
    copy["action"] = action
    return copy
  }
}

@Test func aCoreBuiltMenuViewReplyDecodesIntoTheHostsLayoutWithItsInlineSectionsUnchanged() throws {
  let fixture = try CoreFixture.load()
  let layout = try #require(MenuLayout.decode(fixture.layout))
  #expect(layout.state.rawValue == fixture.layout["state"] as? String)
  #expect(try canonical(layout.items.map(\.wire)) == canonical(fixture.layout["items"] ?? []))
  #expect(try canonical(layout.submenus.wire) == canonical(fixture.layout["submenus"] ?? [:]))
  #expect(layout.accessibilityLabel == fixture.layout["accessibilityLabel"] as? String)
  #expect(layout.items.contains(.heading("Problems")))
  #expect(layout.items.contains { $0.kind == .heading && $0.label == "Brains" && $0.submenu == .projects })
  #expect(layout.items.contains(.heading("Chats")))
  let open = layout.items.compactMap { item -> String? in
    guard case .project(let row)? = item.row else { return nil }
    return row.name
  }
  #expect(open == ["Disk Full", "Team KB", "notes"])
  let chats = layout.items.compactMap { item -> MenuAgentItem? in
    guard case .agent(let row)? = item.row else { return nil }
    return row
  }
  #expect(chats.map(\.name) == ["Plan the Q3 launch"])
}

@Test func theRunningMenuIsTheHostLayout() throws {
  let fixture = try CoreFixture.load()
  let layout = try #require(MenuLayout.decode(fixture.layout))
  let presentation = MenuPresentation.of(mode: .running(layout), product: fixture.product)
  #expect(presentation.items == layout.items)
}

@Test func everyHostDownMenuMatchesCore() throws {
  let fixture = try CoreFixture.load()
  let cases = fixture.list("hostDown")
  #expect(Set(cases.compactMap { $0["mode"] as? String }) == Set(HostDownMode.allCases.map(\.rawValue)))
  for entry in cases {
    let mode = try #require(HostDownMode(rawValue: entry["mode"] as? String ?? ""))
    let presentation = MenuPresentation.of(mode: .down(mode), product: fixture.product)
    #expect(
      try canonical(presentation.items.map(\.wire)) == canonical(withoutLogPath(entry["items"])), "\(mode)")
    #expect(presentation.submenus == .none)
  }
}

@Test func theMenuModeFollowsCoresHostDownPrecedenceForEveryCombinationOfFacts() throws {
  let fixture = try CoreFixture.load()
  let rows = fixture.list("hostDownModes")
  #expect(rows.count == 9)
  let owners: [String: GatewayOwner] = ["none": .none, "version-mismatch": .versionMismatch, "unverified": .unverified]
  for row in rows {
    let facts = HostDownFacts(
      launchLimit: try (row["launchLimit"] as? String).map { try #require(LaunchLimitCause(rawValue: $0)) },
      owner: try #require(owners[row["owner"] as? String ?? ""]))
    #expect(MenuMode.hostDown(facts).rawValue == row["mode"] as? String, "\(row)")
    #expect(MenuMode.of(layout: nil, facts: facts) == .down(MenuMode.hostDown(facts)))
  }
  let layout = try #require(MenuLayout.decode(fixture.layout))
  let refused = HostDownFacts(launchLimit: nil, owner: .versionMismatch)
  #expect(MenuMode.of(layout: layout, facts: refused) == .running(layout))
}

@Test func eachStateDrawsCoresGlyphAndNamesItselfForVoiceOver() throws {
  let fixture = try CoreFixture.load()
  let states = fixture.list("states")
  #expect(Set(states.compactMap { $0["state"] as? String }) == Set(MenuState.allCases.map(\.rawValue)))
  for entry in states {
    let state = try #require(MenuState(rawValue: entry["state"] as? String ?? ""))
    #expect(state.glyph.rawValue == entry["glyph"] as? String)
    #expect(state.accessibilityLabel(product: fixture.product) == entry["accessibilityLabel"] as? String)
  }
  #expect(MenuPresentation.of(mode: .down(.starting), product: "OKC").glyph == .clear)
  #expect(MenuPresentation.of(mode: .down(.keptStopping), product: "OKC").glyph == .red)
}

@Test func aDiscoveryRecordNamingALiveHostThisMenuBarCannotReachIsUnverified() throws {
  let paths = temporaryHome("layout")
  defer { try? FileManager.default.removeItem(atPath: paths.home) }
  #expect(HostState.gatewayOwner(paths) == .none)
  func record(_ changes: [String: Any] = [:]) -> [String: Any] {
    var object: [String: Any] = [
      "discoveryVersion": SharedHost.discoveryVersion, "pid": Int(getpid()), "port": 24819,
      "url": "http://127.0.0.1:24819", "startedAt": "2026-10-15T12:00:00.000Z", "host": "app",
      "tokenPath": paths.tokenPath, "controlSocket": paths.controlSocketPath,
    ]
    for (key, value) in changes { object[key] = value }
    return object
  }
  try HostState.writePrivate(paths, paths.discoveryPath, record())
  #expect(HostState.gatewayOwner(paths) == .unverified)
  #expect(HostState.gatewayOwner(paths, alive: { _ in false }) == .none)
  try HostState.writePrivate(paths, paths.discoveryPath, record(["discoveryVersion": SharedHost.discoveryVersion + 1]))
  #expect(HostState.gatewayOwner(paths) == .versionMismatch)
  for unusable in [
    record(["tokenPath": "/elsewhere/gateway.token"]), record(["url": "http://example.com:24819"]),
    record(["url": "http://127.0.0.1:9"]), record(["port": 0]), record(["pid": 1]), record(["host": "robot"]),
    record(["pid": 9_999_999_999]), record(["discoveryVersion": true]),
  ] {
    try HostState.writePrivate(paths, paths.discoveryPath, unusable)
    #expect(HostState.gatewayOwner(paths) == .none, "\(unusable)")
  }
  try HostState.writePrivate(paths, paths.discoveryPath, record())
  chmod(paths.discoveryPath, 0o644)
  #expect(HostState.gatewayOwner(paths) == .none)
  #expect(ProcessTree.isRunning(getpid()))
}

@Test func aRecordIsUnverifiedOnlyWhileItsProcessIsTheWriterThatIsNotStoppingOrCannotBeToldApart() throws {
  let paths = temporaryHome("layout")
  defer { try? FileManager.default.removeItem(atPath: paths.home) }
  let pid: pid_t = 4242
  let recordedAtMs = 1_794_600_000_000
  let tolerance = SharedHost.processStartToleranceMs
  func write(draining: Bool? = nil, recordedStart: Int? = recordedAtMs, version: Int = SharedHost.discoveryVersion) throws {
    var record: [String: Any] = [
      "discoveryVersion": version, "pid": Int(pid), "port": 24819, "url": "http://127.0.0.1:24819",
      "startedAt": "2026-11-14T05:00:00.000Z", "host": "app", "tokenPath": paths.tokenPath,
      "controlSocket": paths.controlSocketPath,
    ]
    if let draining { record["draining"] = draining }
    if let recordedStart { record["processStart"] = ["startedAtMs": recordedStart] }
    try HostState.writePrivate(paths, paths.discoveryPath, record)
  }
  func observe(alive: Bool = true, liveStart: Int?) -> (GatewayOwner, pid_t?) {
    let observation = HostState.gatewayOwnerObservation(paths, alive: { _ in alive }, startedAtMs: { _ in liveStart })
    return (observation.owner, observation.pid)
  }

  try write()
  #expect(observe(liveStart: recordedAtMs) == (.unverified, pid), "written by its process, not stopping")
  #expect(observe(liveStart: recordedAtMs + tolerance) == (.unverified, pid), "within the lock's tolerance")
  #expect(observe(liveStart: recordedAtMs + tolerance + 1000) == (.none, nil), "started after the record")
  #expect(observe(liveStart: recordedAtMs - 5000) == (.unverified, pid), "started before the record")
  #expect(observe(liveStart: nil) == (.unverified, pid), "start unreadable")
  #expect(observe(alive: false, liveStart: recordedAtMs) == (.none, nil))

  try write(recordedStart: nil)
  #expect(observe(liveStart: recordedAtMs + 60_000) == (.unverified, pid), "no recorded start")

  try write(draining: true)
  #expect(observe(liveStart: recordedAtMs) == (.none, pid), "stopping")
  #expect(observe(liveStart: nil) == (.none, pid), "stopping, start unreadable")
  #expect(observe(liveStart: recordedAtMs + tolerance) == (.none, pid), "stopping, within the lock's tolerance")
  #expect(observe(liveStart: recordedAtMs + tolerance + 1000) == (.none, nil), "marked stopping, started after the record")
  #expect(observe(alive: false, liveStart: nil) == (.none, nil))
  try write(draining: false)
  #expect(observe(liveStart: recordedAtMs) == (.unverified, pid))

  try write(draining: true, version: SharedHost.discoveryVersion + 1)
  #expect(observe(liveStart: recordedAtMs + tolerance + 1000) == (.versionMismatch, pid), "a newer build's record")
}

@Test func theProcessStartIsReadAsPsPrintsItForTheLock() throws {
  let ps = Process()
  ps.executableURL = URL(fileURLWithPath: "/bin/ps")
  ps.arguments = ["-p", String(getpid()), "-o", "lstart="]
  ps.environment = ["LC_ALL": "C", "TZ": "UTC0"]
  let output = Pipe()
  ps.standardOutput = output
  try ps.run()
  let data = output.fileHandleForReading.readDataToEndOfFile()
  ps.waitUntilExit()
  #expect(ps.terminationStatus == 0)
  let printed = String(decoding: data, as: UTF8.self).split(whereSeparator: \.isWhitespace).joined(separator: " ")
  let formatter = DateFormatter()
  formatter.locale = Locale(identifier: "en_US_POSIX")
  formatter.timeZone = TimeZone(identifier: "UTC")
  formatter.dateFormat = "EEE MMM d HH:mm:ss yyyy"
  let printedStart = try #require(formatter.date(from: printed), "\(printed)")
  let start = try #require(ProcessTree.startedAtMs(getpid()))
  #expect(start == Int(printedStart.timeIntervalSince1970) * 1000, "\(printed)")
}

@Test func anUnknownItemKindActionOrStateFromANewerHostIsSkippedAndLoggedOnce() throws {
  let novel = "kind-\(UUID().uuidString)"
  let teleport = "teleport-\(UUID().uuidString)"
  let layout: [String: Any] = [
    "state": "state-\(UUID().uuidString)",
    "items": [
      ["kind": novel, "label": "Brand new", "enabled": true, "action": NSNull(), "submenu": NSNull()],
      ["kind": "action", "label": "Teleport", "enabled": true, "action": ["kind": teleport], "submenu": NSNull()],
      ["kind": "action", "label": "Settings…", "enabled": true, "action": ["kind": "open-settings", "section": "background-process"], "submenu": NSNull()],
    ],
    "submenus": [:],
  ]
  var decoded: [MenuLayout?] = []
  let logged = try standardError {
    decoded = [MenuLayout.decode(layout), MenuLayout.decode(layout)]
  }
  let first = try #require(decoded.first.flatMap { $0 })
  #expect(first.state == .quiet)
  #expect(first.items == [MenuLayoutItem(.action, "Settings…", enabled: true, action: .openSettings(.backgroundProcess))])
  #expect(first.submenus == .none)
  #expect(logged.components(separatedBy: novel).count == 2)
  #expect(logged.components(separatedBy: teleport).count == 2)
  #expect(MenuLayout.decode(["items": []]) == nil)
  #expect(MenuLayout.decode(nil) == nil)
}

private func hostLayout(row: String, rows: String, agentBrain: String) -> [String: Any] {
  let open: [String: Any] = ["kind": "open-link", "link": "openknowledge-cloud://open?brain=%2Fnotes"]
  let brainRow: [String: Any] = [
    "kind": row, "name": "notes", "note": "~/notes", "status": "", "enabled": true, "action": open,
  ]
  return [
    "state": "up-to-date",
    "items": [
      ["kind": "heading", "label": "Brains", "submenu": rows],
      brainRow,
      [
        "kind": "agent", "name": "Plan", agentBrain: "notes", "place": NSNull(), "seen": "", "lastSeen": 0,
        "action": open,
      ],
    ],
    "submenus": [rows: [["kind": "heading", "label": "On This Mac"], brainRow], "agents": []],
  ]
}

@Test func aLayoutFromAHostThatSpellsBrainsDecodesLikeOneFromAHostThatSpellsProjects() throws {
  let earlier = try #require(
    MenuLayout.decode(hostLayout(row: "project", rows: "projects", agentBrain: "project")))
  let current = try #require(
    MenuLayout.decode(hostLayout(row: "brain", rows: "brains", agentBrain: "brain")))
  #expect(current == earlier)
  #expect(current.items.contains { $0.kind == .heading && $0.label == "Brains" && $0.submenu == .projects })
  let rows = current.items.compactMap { item -> String? in
    guard case .project(let row)? = item.row else { return nil }
    return row.name
  }
  #expect(rows == ["notes"])
  let agents = current.items.compactMap { item -> MenuAgentItem? in
    guard case .agent(let row)? = item.row else { return nil }
    return row
  }
  #expect(agents.map(\.project) == ["notes"])
  #expect(current.submenus.projects.count == 2)
}

@Test func aKnownItemOrActionMissingAFieldIsSkippedAndItsFieldsNamedOnceWithoutItsValues() throws {
  let probe = "probe-\(UUID().uuidString)"
  let layout: [String: Any] = [
    "state": "up-to-date",
    "items": [
      ["kind": "action", "label": "Open", "enabled": true, "action": ["kind": "open-link", probe: true]],
      ["kind": "project", "name": "Team KB", "enabled": true, probe: true],
      ["kind": "heading", probe: true],
      ["kind": "action", "label": "Open Settings", "enabled": true, "action": ["kind": "open-settings", "section": "agent-connections"]],
      ["kind": "action", "label": "Settings…", "enabled": true, "action": ["kind": "open-settings"]],
    ],
    "submenus": [:],
  ]
  var decoded: [MenuLayout?] = []
  let logged = try standardError {
    decoded = [MenuLayout.decode(layout), MenuLayout.decode(layout)]
  }
  let first = try #require(decoded.first.flatMap { $0 })
  #expect(first.items == [MenuLayoutItem(.action, "Open Settings", enabled: true, action: .openSettings(.agentConnections))])
  #expect(first.submenus == .none)
  #expect(logged.components(separatedBy: probe).count == 4)
  #expect(logged.contains("malformed menu action \"open-link\""))
  #expect(logged.contains("malformed menu action \"open-settings\""))
  #expect(!logged.contains("Team KB"))
}

@Test func aMenuViewTheHostSentInAShapeThisBuildCannotReadNamesTheFieldOnce() throws {
  var decoded: [MenuView?] = []
  let logged = try standardError {
    decoded = [MenuView.decode(["local": []]), MenuView.decode(["local": []])]
  }
  #expect(decoded == [nil, nil])
  #expect(logged.components(separatedBy: "malformed menu view from the host (missing cloud)").count == 2)
}

@Test func aLayoutFromANewerHostOnTheSameProtocolWithAStateThisBuildDoesNotKnowRendersQuietNotAsAVersionMismatch() throws {
  var decoded: MenuLayout?
  _ = try standardError {
    decoded = MenuLayout.decode(["state": "state-\(UUID().uuidString)", "items": [], "submenus": [:]])
  }
  let layout = try #require(decoded)
  let facts = HostDownFacts(launchLimit: nil, owner: .none)
  let presentation = MenuPresentation.of(layout: layout, facts: facts, product: "OpenKnowledge Cloud")
  #expect(presentation.state == .quiet)
  #expect(presentation.glyph == .clear)
  #expect(MenuMode.of(layout: layout, facts: facts).wireName == "running")
}

@Test func onlyOpenLinksInTheAppSchemeSurviveInTheLayoutAndOthersOpenTheAppInstead() throws {
  let fixture = try CoreFixture.load()
  let layout = try #require(MenuLayout.decode(fixture.layout))
  let kept = try standardError {
    #expect(layout.restrictingLinks(toScheme: "openknowledge-cloud") == layout)
  }
  #expect(!kept.contains("dropped the host link"))
  var restricted = layout
  let dropped = try standardError { restricted = layout.restrictingLinks(toScheme: "other-scheme") }
  let links = restricted.items.compactMap(\.action)
  #expect(!links.isEmpty)
  #expect(!links.contains { if case .openLink = $0 { return true } else { return false } })
  #expect(dropped.contains("dropped the host link"))
}
