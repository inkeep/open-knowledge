import Foundation
import Testing

@testable import OKMenuBarCore

private func hostMenu() throws -> (CoreFixture, MenuPresentation) {
  let fixture = try CoreFixture.load()
  let layout = try #require(MenuLayout.decode(fixture.layout))
  return (fixture, MenuPresentation.of(mode: .running(layout), product: fixture.product))
}

private func submenu(_ items: [NativeMenuItem], _ title: String) throws -> [NativeMenuItem] {
  try #require(items.first { $0.title == title }?.submenu)
}

private func row(_ items: [NativeMenuItem], _ title: String) throws -> NativeMenuItem {
  try #require(items.first { $0.title == title })
}

@Test func theRunningMenuIsTheHostLayoutInOrderWithTheProblemsTheOpenBrainsAndTheChatsInline() throws {
  let (fixture, presentation) = try hostMenu()
  let items = NativeMenu.items(presentation, band: .subtitle, now: fixture.now, ownerName: { _ in nil })
  #expect(items.map(\.title) == presentation.items.map(\.label))
  #expect(items.map(\.title) == [
    "OpenKnowledge Cloud", "", "Problems", "Disk Full", "", "Brains", "Team KB", "notes", "", "Chats",
    "Plan the Q3 launch", "", "Open OpenKnowledge Cloud", "Settings…", "", "Quit OpenKnowledge Cloud",
  ])
  #expect(items.map(\.kind) == [
    .heading, .separator, .heading, .item, .separator, .item, .item, .item, .separator, .heading, .item, .separator,
    .item, .item, .separator, .item,
  ])
  #expect(items.first?.dot == .red)
  #expect(items.filter { $0.submenu != nil }.map(\.title) == ["Brains"])
  let heading = try row(items, "Brains")
  #expect(heading.headingStyle && heading.enabled && heading.command == nil)
  let brains = try submenu(items, "Brains")
  #expect(brains.map(\.title) == ["On This Mac", "drafts", "notes", "research", "Design", "Team KB", "", "Cloud", "Specs"])
  let problem = try row(items, "Disk Full")
  #expect(problem.subtitle == "Sync paused" && problem.icon == .disk && problem.tone == .warning)
  #expect(problem.command == .layout(.openLink(
    "openknowledge-cloud://open?brain=https%3A%2F%2Fapp.openknowledge.example%2Fbrains%2Fb-design&show=folder-sync")))
  let teamKB = try row(items, "Team KB")
  #expect(teamKB.subtitle == nil && teamKB.toolTip == "~/kb")
  #expect(teamKB.command == .layout(.openLink("openknowledge-cloud://open?brain=https%3A%2F%2Fapp.openknowledge.example%2Fbrains%2Fb-kb")))
  #expect(try row(items, "Open OpenKnowledge Cloud").command == .layout(.openApp))
  #expect(try row(items, "Settings…").command == .layout(.openSettings(.backgroundProcess)))
  #expect(try row(items, "Quit OpenKnowledge Cloud").command == .layout(.quit))
  #expect(items.first?.enabled == false)
  #expect(presentation.accessibilityLabel(product: fixture.product) == "OpenKnowledge Cloud, needs you: disk full")
}

@Test func eachMacOSVersionBandShowsABrainsPlaceAsItsToolTipAndAProblemsCauseAsSubtitleOrToolTip() throws {
  let (fixture, presentation) = try hostMenu()
  func rows(_ band: MenuRowBand) throws -> (NativeMenuItem, NativeMenuItem) {
    let items = NativeMenu.items(presentation, band: band, now: fixture.now, ownerName: { _ in nil })
    return (try row(items, "Team KB"), try row(items, "Disk Full"))
  }
  let (subtitleBrain, subtitleProblem) = try rows(.subtitle)
  #expect([subtitleBrain.subtitle, subtitleBrain.toolTip] == [nil, "~/kb"])
  #expect([subtitleProblem.subtitle, subtitleProblem.toolTip] == ["Sync paused", nil])
  let (brain, problem) = try rows(.oneLine)
  #expect([brain.subtitle, brain.toolTip] == [nil, "~/kb"])
  #expect([problem.subtitle, problem.toolTip] == [nil, "Sync paused"])
  #expect(brain.command == subtitleBrain.command && brain.enabled)
}

@Test func theBandFollowsTheMacOSVersionWithSubtitlesFrom14Point4AndOneLineBefore() {
  func band(_ major: Int, _ minor: Int) -> MenuRowBand {
    .of(OperatingSystemVersion(majorVersion: major, minorVersion: minor, patchVersion: 0))
  }
  #expect(band(13, 6) == .oneLine)
  #expect(band(14, 0) == .oneLine)
  #expect(band(14, 3) == .oneLine)
  #expect(band(14, 4) == .subtitle)
  #expect(band(15, 0) == .subtitle)
  #expect(band(26, 1) == .subtitle)
}

@Test func anInAppChatNamesItsBrainAndOpensItself() throws {
  let (fixture, presentation) = try hostMenu()
  let items = NativeMenu.items(presentation, band: .subtitle, now: fixture.now, ownerName: { _ in "Terminal" })
  let chat = try row(items, "Plan the Q3 launch")
  #expect(chat.subtitle == "Team KB")
  #expect(chat.icon == .agentClaude && chat.tone == .active)
  #expect(chat.command == .layout(.openLink("openknowledge-cloud://open?brain=https%3A%2F%2Fapp.openknowledge.example%2Fbrains%2Fb-kb&thread=t1")))
  #expect(chat.enabled)
  #expect(!items.contains { $0.title == "Claude" || $0.title == "Codex" })
}

@Test func aChatRowReadsTheSameWheneverTheMenuIsBuilt() throws {
  let (fixture, presentation) = try hostMenu()
  for now in [fixture.now, fixture.now.addingTimeInterval(5 * 60)] {
    let items = NativeMenu.items(presentation, band: .oneLine, now: now, ownerName: { _ in nil })
    let chats = Array(items.drop { $0.title != "Chats" }.prefix(2))
    #expect(chats.map(\.title) == ["Chats", "Plan the Q3 launch"])
    #expect(chats.dropFirst().map(\.tone) == [.active])
  }
}

private struct ParityState {
  let name: String
  let layout: MenuLayout
  let tray: Any
}

private func parityStates() throws -> [ParityState] {
  try CoreFixture.load().list("parity").map { entry in
    ParityState(
      name: try #require(entry["name"] as? String),
      layout: try #require(MenuLayout.decode(entry["layout"] as? [String: Any])),
      tray: try #require(entry["tray"]))
  }
}

private func parityState(_ name: String) throws -> ParityState {
  try #require(try parityStates().first { $0.name == name })
}

private func parityMenu(_ state: ParityState, band: MenuRowBand, ownerName: (Int32) -> String? = { _ in nil }) throws
  -> (MenuPresentation, [NativeMenuItem])
{
  let fixture = try CoreFixture.load()
  let presentation = MenuPresentation.of(
    mode: .running(state.layout), product: fixture.product)
  return (presentation, NativeMenu.items(presentation, band: band, now: fixture.now, ownerName: ownerName))
}

private func trayLine(_ item: NativeMenuItem) -> [String: Any] {
  if item.kind == .separator { return ["separator": true] }
  let label = item.subtitle.map { SharedCopy.rowLine(label: item.title, detail: $0) } ?? item.title
  var line: [String: Any] = [
    "label": label.replacingOccurrences(of: "&", with: "&&"), "enabled": item.enabled, "action": NSNull(),
    "submenu": NSNull(), "icon": item.icon?.rawValue ?? NSNull(), "tone": item.tone?.rawValue ?? NSNull(),
  ]
  if case .layout(let action)? = item.command { line["action"] = action.wire }
  if let submenu = item.submenu { line["submenu"] = submenu.map(trayLine) }
  return line
}

@Test func theTrayRendersEverySharedStateItemForItemAsTheMenuBarDoesWithABrainsNoteLeftOutAndAProblemsCauseKept() throws {
  let states = try parityStates()
  #expect(states.map(\.name) == [
    "open-windows-and-agents", "no-windows-no-agents", "up-to-date", "back-online", "git-other-branch",
    "git-branch-deleted", "git-no-branch", "git-operation-running", "git-submodule", "git-data-removed",
    "mixed-offline-and-git-pause", "mixed-two-brains-and-a-chat", "mixed-more-than-three", "chat-needs-you",
    "sync-stopped", "folder-missing", "disk-full", "storage-full", "syncing", "offline", "signed-out",
    "signed-out-offline", "port-in-use", "folder-connecting", "folder-registering-changes", "folder-refused",
    "not-synced-files",
  ])
  #expect(Set(states.map(\.layout.state)) == [.needsYou, .quiet, .backOnline, .offline])
  for state in states {
    let (presentation, items) = try parityMenu(state, band: .subtitle)
    let expected = items.map(trayLine)
    #expect(try canonical(expected) == canonical(state.tray), "\(state.name)")
  }
}

private func withoutLogPath(_ value: Any) -> Any {
  if var object = value as? [String: Any] {
    if object["kind"] as? String == "show-log" { object.removeValue(forKey: "path") }
    return object.mapValues(withoutLogPath)
  }
  if let list = value as? [Any] { return list.map(withoutLogPath) }
  return value
}

@Test func everyCombinationOfHostDownFactsGivesCoresStateAndRendersAsTheTrayRendersIt() throws {
  let fixture = try CoreFixture.load()
  let entries = fixture.list("hostDownParity")
  #expect(Set(entries.compactMap { $0["name"] as? String }) == Set(HostDownMode.allCases.map(\.rawValue)))
  let owners: [String: GatewayOwner] = ["none": .none, "version-mismatch": .versionMismatch, "unverified": .unverified]
  for entry in entries {
    let name = try #require(entry["name"] as? String)
    let facts = HostDownFacts(
      launchLimit: try (entry["launchLimit"] as? String).map { try #require(LaunchLimitCause(rawValue: $0)) },
      owner: try #require(owners[entry["owner"] as? String ?? ""]))
    let presentation = MenuPresentation.of(layout: nil, facts: facts, product: fixture.product)
    let layout = try #require(entry["layout"] as? [String: Any])
    #expect(presentation.state.rawValue == entry["state"] as? String, "\(name)")
    #expect(presentation.glyph.rawValue == layout["glyph"] as? String, "\(name)")
    #expect(presentation.accessibilityLabel(product: fixture.product) == layout["accessibilityLabel"] as? String, "\(name)")
    #expect(
      try canonical(presentation.items.map(\.wire)) == canonical(withoutLogPath(layout["items"] ?? [])), "\(name)")
    #expect(presentation.submenus.agents.isEmpty, "\(name)")
    let items = NativeMenu.items(presentation, band: .subtitle, now: fixture.now, ownerName: { _ in nil })
    let rendered = items.map(trayLine)
    #expect(try canonical(rendered) == canonical(withoutLogPath(try #require(entry["tray"]))), "\(name)")
  }
}

@Test func openProjectRowsFollowTheVersionBandsAndEachOpensItsProjectSoTheAppFocusesItsWindow() throws {
  let state = try parityState("open-windows-and-agents")
  for band in MenuRowBand.allCases {
    let items = try parityMenu(state, band: band).1
    let open = Array(items.drop { $0.title != "Brains" }.dropFirst().prefix { $0.kind == .item && $0.submenu == nil })
    #expect(open.map(\.command) == [
      .layout(.openLink("openknowledge-cloud://open?brain=https%3A%2F%2Fapp.openknowledge.example%2Fbrains%2Fb-kb")),
      .layout(.openLink("openknowledge-cloud://open?brain=%2FUsers%2Fme%2Fnotes")),
    ], "\(band)")
    let notes = try #require(open.last)
    #expect(notes.enabled && notes.submenu == nil)
    #expect([notes.title, notes.subtitle, notes.toolTip] == ["notes", nil, "~/notes"], "\(band)")
  }
}

@Test func withNoOpenWindowAndNoChatTheMenuIsTheProblemTheBrainsHeadingAndTheAppItemsWithTheDotAfterTheTitle() throws {
  let quiet = try parityState("no-windows-no-agents")
  let items = try parityMenu(quiet, band: .subtitle, ownerName: { _ in "Terminal" }).1
  #expect(items.map(\.title) == [
    "OpenKnowledge Cloud", "", "Problems", "Disk Full", "", "Brains", "", "Open OpenKnowledge Cloud", "Settings…", "",
    "Quit OpenKnowledge Cloud",
  ])
  #expect(items.first?.dot == .red)
  let problem = try row(items, "Disk Full")
  #expect(problem.enabled && problem.icon == .disk && problem.subtitle == "Sync paused")
  #expect(problem.command == .layout(.openLink("openknowledge-cloud://open?brain=https%3A%2F%2Fapp.openknowledge.example%2Fbrains%2Fb-design&show=folder-sync")))
}

@Test func allGoodPutsNoDotAfterTheTitleAndNoStatusLine() throws {
  let items = try parityMenu(try parityState("up-to-date"), band: .subtitle).1
  #expect(items.first?.dot == .clear)
  #expect(!items.contains { $0.title.hasPrefix("Sync paused") || $0.title == "Offline" })
}

@Test func aLineThatNamesASubmenuWithNoRowsIsShownDisabledWithoutAnEmptySubmenu() {
  let layout = MenuLayout(
    state: .quiet,
    accessibilityLabel: nil,
    items: [MenuLayoutItem(.action, "Show All 0 Chats", enabled: true, submenu: .agents)],
    submenus: .none)
  let presentation = MenuPresentation.of(mode: .running(layout), product: "OKC")
  let items = NativeMenu.items(presentation, band: .subtitle, now: Date(), ownerName: { _ in nil })
  #expect(items.map(\.submenu) == [nil])
  #expect(items.map(\.enabled) == [false])
}

@Test func theChatsHeadingOpensASubmenuOfEveryChatTheHostSent() throws {
  let agent: (String) -> [String: Any] = { name in
    [
      "kind": "agent", "name": name, "project": "~/code", "place": NSNull(), "seen": "1 min ago",
      "lastSeen": NSNumber(value: 0), "pid": NSNull(), "action": NSNull(), "icon": NSNull(), "tone": NSNull(),
    ]
  }
  let wire: [String: Any] = [
      "state": "quiet",
      "items": [
        ["kind": "heading", "label": "Chats", "submenu": "agents"]
      ],
      "submenus": ["agents": ["A1", "A2", "A3", "A4", "A5", "A6"].map(agent)],
    ]
  let layout = try #require(MenuLayout.decode(wire))
  let presentation = MenuPresentation.of(mode: .running(layout), product: "OKC")
  let items = NativeMenu.items(presentation, band: .subtitle, now: Date(), ownerName: { _ in nil })
  let all = try #require(items.first?.submenu)
  #expect(items.first?.enabled == true && items.first?.headingStyle == true)
  #expect(all.map(\.title) == ["A1", "A2", "A3", "A4", "A5", "A6"])
}

@Test func anOfflineCloudOnlyProjectStaysDisabledWithItsStatusOnEveryBand() throws {
  let layout = MenuLayout(
    state: .offline,
    accessibilityLabel: nil,
    items: [
      .project(
        MenuProjectItem(
          name: "Specs", note: "Not on this Mac", status: "Unavailable offline", enabled: false, action: nil,
          icon: nil, tone: nil))
    ],
    submenus: .none)
  let presentation = MenuPresentation.of(mode: .running(layout), product: "OKC")
  for band in MenuRowBand.allCases {
    let specs = try #require(NativeMenu.items(presentation, band: band, now: Date(), ownerName: { _ in nil }).first)
    #expect(!specs.enabled, "\(band)")
    #expect(specs.command == nil)
    #expect(band == .oneLine ? specs.title == "Specs · Unavailable offline" : specs.subtitle == "Not on this Mac · Unavailable offline")
  }
}

@Test func aRefusedBrainsProblemLineAndItsShortReasonCarryTheWholeReasonAsTheirToolTipThroughTheLinkRestriction() throws {
  let reason =
    "This brain's local identity file could not be read [EACCES] (/Users/me/field-notes/.openknowledge/local/principal.json). OpenKnowledge left it untouched rather than replace it with a new identity."
  let short = "This brain's local identity file could not be read [EACCES] (principal.json)."
  let wire: [String: Any] = [
    "state": "needs-you",
    "items": [
      [
        "kind": "action", "label": "field-notes · Couldn’t open", "enabled": true,
        "action": ["kind": "open-link", "link": "openknowledge-cloud://open?brain=%2FUsers%2Fme%2Ffield-notes"],
        "submenu": NSNull(), "icon": "warning", "tone": "warning", "toolTip": reason,
      ],
      [
        "kind": "detail", "label": short, "enabled": false, "action": NSNull(), "submenu": NSNull(),
        "icon": NSNull(), "tone": NSNull(), "toolTip": reason,
      ],
    ],
    "submenus": ["agents": []],
  ]
  let layout = try #require(MenuLayout.decode(wire)).restrictingLinks(toScheme: "openknowledge-cloud")
  let presentation = MenuPresentation.of(mode: .running(layout), product: "OKC")
  let items = NativeMenu.items(presentation, band: .subtitle, now: Date(), ownerName: { _ in nil })
  #expect(try row(items, "field-notes · Couldn’t open").toolTip == reason)
  #expect(try row(items, short).toolTip == reason)
}
