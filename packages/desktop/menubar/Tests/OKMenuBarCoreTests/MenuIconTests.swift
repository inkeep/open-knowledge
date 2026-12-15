import AppKit
import Foundation
import Testing

@testable import OKMenuBarCore

struct MenuIconTests {
  @Test func everyMenuIconDrawsAsASystemSymbolOrAnEmbeddedAgentMark() {
    for icon in MenuIcon.allCases {
      if let name = MenuIconSymbol.name(icon) {
        #expect(NSImage(systemSymbolName: name, accessibilityDescription: nil) != nil, "\(icon.rawValue): \(name)")
        #expect(SharedAgentMarks.png(icon.rawValue) == nil, "\(icon.rawValue) has both a symbol and a mark")
      } else {
        let data = SharedAgentMarks.png(icon.rawValue)
        #expect(data.flatMap(NSBitmapImageRep.init(data:)) != nil, "\(icon.rawValue) has no decodable mark")
      }
    }
  }

  @Test func onlyAgentIconsAndThePausedFolderUseEmbeddedMarks() {
    let marked = MenuIcon.allCases.filter { MenuIconSymbol.name($0) == nil }.map(\.rawValue)
    #expect(marked.contains("folder-pause"))
    #expect(marked.allSatisfy { $0.hasPrefix("agent-") || $0 == "folder-pause" })
    #expect(MenuIconSymbol.name(.folderSearch) != nil)
  }

  @Test func layoutIconsSurviveDecodingAndReachTheNativeRows() throws {
    let wire: [String: Any] = [
      "state": "quiet",
      "items": [
        ["kind": "header", "label": "OpenKnowledge Cloud", "enabled": false, "action": NSNull(), "submenu": NSNull(),
         "icon": NSNull()],
        ["kind": "project", "name": "notes", "note": "~/notes", "status": "Ready",
         "enabled": true, "action": ["kind": "open-app"], "icon": "folder", "tone": "active"],
        ["kind": "agent", "name": "Claude", "project": "notes", "place": NSNull(), "seen": "",
         "lastSeen": 0, "chatState": "working", "pid": NSNull(), "action": NSNull(), "icon": "agent-claude",
         "tone": "active"],
        ["kind": "action", "label": "Settings…", "enabled": true,
         "action": ["kind": "open-settings", "section": "background-process"], "submenu": NSNull(),
         "icon": "a-future-icon"],
      ],
      "submenus": [:],
    ]
    let layout = try #require(MenuLayout.decode(wire))
    #expect(layout.items.map(\.icon) == [nil, .folder, .agentClaude, nil])
    let presentation = MenuPresentation.of(
      mode: .running(layout), product: "OpenKnowledge Cloud")
    let native = NativeMenu.items(presentation, band: .subtitle, now: Date(timeIntervalSince1970: 0)) { _ in nil }
    #expect(native.map(\.icon) == [nil, .folder, .agentClaude, nil])
    #expect(native.map(\.tone) == [nil, .active, .active, nil])
    #expect(native[2].enabled, "an agent row with nothing to open still reads as enabled")
  }
}
