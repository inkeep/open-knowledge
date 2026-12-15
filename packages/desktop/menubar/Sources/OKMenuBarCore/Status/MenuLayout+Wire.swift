import Foundation

extension MenuLayoutAction {
  public var wire: [String: Any] {
    switch self {
    case .openLink(let link): return ["kind": "open-link", "link": link]
    case .openApp: return ["kind": "open-app"]
    case .openSettings(let section): return ["kind": "open-settings", "section": section.rawValue]
    case .tryAgain: return ["kind": "try-again"]
    case .signIn: return ["kind": "sign-in"]
    case .showLog: return ["kind": "show-log"]
    case .reportProblem: return ["kind": "report-problem"]
    case .reopenClient: return ["kind": "reopen-client"]
    case .copy(let text): return ["kind": "copy", "text": text]
    case .quit: return ["kind": "quit"]
    }
  }
}

private func wireAction(_ action: MenuLayoutAction?) -> Any { action?.wire ?? NSNull() }

private func wireOptional(_ value: Any?) -> Any { value ?? NSNull() }

extension MenuProjectItem {
  public var wire: [String: Any] {
    var wire: [String: Any] = [
      "kind": "project", "name": name, "note": note, "status": status, "enabled": enabled,
      "action": wireAction(action), "icon": wireOptional(icon?.rawValue), "tone": wireOptional(tone?.rawValue),
    ]
    if let toolTip { wire["toolTip"] = toolTip }
    if problem { wire["problem"] = true }
    return wire
  }
}

extension MenuAgentItem {
  public var wire: [String: Any] {
    [
      "kind": "agent", "name": name, "project": wireOptional(project), "place": wireOptional(place), "seen": seen,
      "lastSeen": NSNumber(value: Int64(lastSeen)), "chatState": chatState ?? NSNull(),
      "pid": wireOptional(pid.map { NSNumber(value: $0) }), "action": wireAction(action),
      "icon": wireOptional(icon?.rawValue), "tone": wireOptional(tone?.rawValue),
    ]
  }
}

extension MenuLayoutItem {
  public var wire: [String: Any] {
    switch (kind, row) {
    case (_, .project(let project)?): return project.wire
    case (_, .agent(let agent)?): return agent.wire
    case (.separator, nil): return ["kind": "separator"]
    case (.heading, nil):
      guard let submenu else { return ["kind": "heading", "label": label] }
      return ["kind": "heading", "label": label, "submenu": submenu.rawValue]
    default:
      var line: [String: Any] = [
        "kind": kind.rawValue, "label": label, "enabled": enabled, "action": wireAction(action),
        "submenu": wireOptional(submenu?.rawValue), "icon": wireOptional(icon?.rawValue),
        "tone": wireOptional(tone?.rawValue),
      ]
      if let toolTip { line["toolTip"] = toolTip }
      return line
    }
  }
}

extension MenuProjectsEntry {
  public var wire: [String: Any] {
    switch self {
    case .separator: return ["kind": "separator"]
    case .heading(let label): return ["kind": "heading", "label": label]
    case .project(let row): return row.wire
    }
  }
}

extension MenuSubmenus {
  public var wire: [String: Any] {
    ["projects": projects.map(\.wire), "agents": agents.map(\.wire)]
  }
}

extension MenuPresentation {
  public func wire(product: String) -> [String: Any] {
    [
      "state": state.rawValue, "glyph": glyph.rawValue, "accessibilityLabel": accessibilityLabel(product: product),
      "items": items.map(\.wire), "submenus": submenus.wire,
    ]
  }
}

extension MenuMode {
  public var wireName: String {
    switch self {
    case .running: return "running"
    case .down(let mode): return mode.rawValue
    }
  }
}
