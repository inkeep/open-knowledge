import Foundation

public enum MenuLayoutAction: Equatable {
  case openLink(String)
  case openApp
  case openSettings(MenuSettingsSection)
  case tryAgain
  case signIn
  case showLog
  case reportProblem
  case reopenClient
  case copy(String)
  case quit
}

public enum MenuSubmenuKind: String, Equatable {
  case projects
  case agents
}

public enum MenuLayoutRow: Equatable {
  case project(MenuProjectItem)
  case agent(MenuAgentItem)
}

public struct MenuLayoutItem: Equatable {
  public enum Kind: String, Equatable {
    case separator
    case header
    case status
    case detail
    case action
    case heading
    case project
    case agent
  }

  public let kind: Kind
  public let label: String
  public let enabled: Bool
  public let action: MenuLayoutAction?
  public let submenu: MenuSubmenuKind?
  public let icon: MenuIcon?
  public let tone: MenuTone?
  public let toolTip: String?
  public let row: MenuLayoutRow?

  public init(
    _ kind: Kind, _ label: String, enabled: Bool, action: MenuLayoutAction? = nil, submenu: MenuSubmenuKind? = nil,
    icon: MenuIcon? = nil, tone: MenuTone? = nil, toolTip: String? = nil
  ) {
    self.kind = kind
    self.label = label
    self.enabled = enabled
    self.action = action
    self.submenu = submenu
    self.icon = icon
    self.tone = tone
    self.toolTip = toolTip
    self.row = nil
  }

  private init(row: MenuLayoutRow) {
    switch row {
    case .project(let project):
      kind = .project
      label = project.name
      enabled = project.enabled
      action = project.action
      icon = project.icon
      tone = project.tone
    case .agent(let agent):
      kind = .agent
      label = agent.name
      enabled = true
      action = agent.action
      icon = agent.icon
      tone = agent.tone
    }
    submenu = nil
    toolTip = nil
    self.row = row
  }

  public static let separator = MenuLayoutItem(.separator, "", enabled: false)

  public static func heading(_ label: String, submenu: MenuSubmenuKind? = nil) -> MenuLayoutItem {
    MenuLayoutItem(.heading, label, enabled: submenu != nil, submenu: submenu)
  }

  public static func project(_ row: MenuProjectItem) -> MenuLayoutItem { MenuLayoutItem(row: .project(row)) }

  public static func agent(_ row: MenuAgentItem) -> MenuLayoutItem { MenuLayoutItem(row: .agent(row)) }
}

public struct MenuProjectItem: Equatable {
  public let name: String
  public let note: String
  public let status: String
  public let enabled: Bool
  public let action: MenuLayoutAction?
  public let icon: MenuIcon?
  public let tone: MenuTone?
  public var toolTip: String? = nil
  public var problem = false
}

public enum MenuProjectsEntry: Equatable {
  case separator
  case heading(String)
  case project(MenuProjectItem)
}

public struct MenuAgentItem: Equatable {
  public let name: String
  public let project: String?
  public let place: String?
  public let seen: String
  public let lastSeen: Double
  public var chatState: String? = nil
  public let pid: Int32?
  public let action: MenuLayoutAction?
  public let icon: MenuIcon?
  public let tone: MenuTone?

  public func seen(at now: Date) -> String {
    chatState == nil ? SharedRecency.agent(lastSeen: lastSeen, now: now) : seen
  }

  public func tone(at now: Date) -> MenuTone? {
    chatState == nil ? nil : tone
  }
}

public struct MenuSubmenus: Equatable {
  public var projects: [MenuProjectsEntry] = []
  public var agents: [MenuAgentItem] = []

  public static let none = MenuSubmenus()
}

public struct MenuLayout: Equatable {
  public let state: MenuState
  public let accessibilityLabel: String?
  public let items: [MenuLayoutItem]
  public let submenus: MenuSubmenus

  public static func decode(_ value: Any?) -> MenuLayout? {
    guard let object = value as? [String: Any], let rawState = object["state"] as? String,
      let items = object["items"] as? [Any]
    else {
      UnknownFromHost.malformed("menu layout", value)
      return nil
    }
    let state = MenuState(rawValue: rawState) ?? UnknownFromHost.fallback("menu state", rawState, .quiet)
    let submenus = object["submenus"] as? [String: Any]
    return MenuLayout(
      state: state,
      accessibilityLabel: object["accessibilityLabel"] as? String,
      items: items.compactMap(LayoutDecoder.item),
      submenus: MenuSubmenus(
        projects: (submenus?["brains"] as? [Any] ?? submenus?["projects"] as? [Any] ?? []).compactMap(
          LayoutDecoder.projectsEntry),
        agents: (submenus?["agents"] as? [Any] ?? []).compactMap {
          ($0 as? [String: Any]).flatMap(LayoutDecoder.agentItem)
        }))
  }

  static func admits(_ link: String, scheme: String?) -> Bool {
    guard let scheme, let url = URL(string: link) else { return false }
    return url.scheme?.lowercased() == scheme.lowercased() && url.host == "open"
  }

  public func restrictingLinks(toScheme scheme: String?) -> MenuLayout {
    var dropped: [String] = []
    func admit(_ action: MenuLayoutAction?) -> MenuLayoutAction? {
      guard case .openLink(let link) = action else { return action }
      if Self.admits(link, scheme: scheme) { return action }
      dropped.append(link)
      return .openApp
    }
    func project(_ row: MenuProjectItem) -> MenuProjectItem {
      MenuProjectItem(
        name: row.name, note: row.note, status: row.status, enabled: row.enabled,
        action: admit(row.action), icon: row.icon, tone: row.tone, toolTip: row.toolTip, problem: row.problem)
    }
    func agent(_ row: MenuAgentItem) -> MenuAgentItem {
      MenuAgentItem(
        name: row.name, project: row.project, place: row.place, seen: row.seen, lastSeen: row.lastSeen,
        chatState: row.chatState, pid: row.pid, action: admit(row.action), icon: row.icon, tone: row.tone)
    }
    let restricted = MenuLayout(
      state: state,
      accessibilityLabel: accessibilityLabel,
      items: items.map { item in
        switch item.row {
        case .project(let row): return .project(project(row))
        case .agent(let row): return .agent(agent(row))
        case nil:
          return MenuLayoutItem(
            item.kind, item.label, enabled: item.enabled, action: admit(item.action), submenu: item.submenu,
            icon: item.icon, tone: item.tone, toolTip: item.toolTip)
        }
      },
      submenus: MenuSubmenus(
        projects: submenus.projects.map {
          guard case .project(let row) = $0 else { return $0 }
          return .project(project(row))
        },
        agents: submenus.agents.map(agent)))
    for link in dropped { UnknownFromHost.droppedLink(link) }
    return restricted
  }
}

enum UnknownFromHost {
  private static let lock = NSLock()
  private static var reported: Set<String> = []

  private static func once(_ key: String, _ message: @autoclosure () -> String) {
    lock.lock()
    let first = reported.insert(key).inserted
    lock.unlock()
    if first { NSLog("%@", message()) }
  }

  static func report(_ what: String, _ value: String) {
    once(
      "unknown\u{0}\(what)\u{0}\(value)",
      "OpenKnowledge menu bar: unknown \(what) \"\(value)\" from the host; this build skips it")
  }

  static func malformed(_ what: String, detail: String) {
    once(
      "malformed\u{0}\(what)\u{0}\(detail)",
      "OpenKnowledge menu bar: malformed \(what) from the host (\(detail)); this build skips it")
  }

  static func malformed(_ what: String, _ value: Any?) {
    malformed(
      what,
      detail: (value as? [String: Any]).map { "fields: \($0.keys.sorted().joined(separator: ", "))" }
        ?? "not an object")
  }

  static func droppedLink(_ link: String) {
    once(
      "dropped link\u{0}\(link)",
      "OpenKnowledge menu bar: dropped the host link \"\(link)\" because it is not an open link for this app")
  }

  static func fallback<T>(_ what: String, _ value: String, _ fallback: T) -> T {
    report(what, value)
    return fallback
  }
}

enum LayoutDecoder {
  static func earlierName(_ raw: String) -> String {
    switch raw {
    case "brain": return "project"
    case "brains": return "projects"
    default: return raw
    }
  }

  enum Action {
    case decoded(MenuLayoutAction?)
    case unknown
  }

  static func action(_ value: Any?) -> Action {
    guard let object = value as? [String: Any] else { return .decoded(nil) }
    guard let kind = object["kind"] as? String else {
      UnknownFromHost.malformed("menu action", object)
      return .unknown
    }
    switch kind {
    case "open-link":
      guard let link = object["link"] as? String else {
        UnknownFromHost.malformed("menu action \"open-link\"", object)
        return .unknown
      }
      return .decoded(.openLink(link))
    case "open-app": return .decoded(.openApp)
    case "open-settings":
      guard let raw = object["section"] as? String, let section = MenuSettingsSection(rawValue: raw) else {
        UnknownFromHost.malformed("menu action \"open-settings\"", object)
        return .unknown
      }
      return .decoded(.openSettings(section))
    case "try-again": return .decoded(.tryAgain)
    case "sign-in": return .decoded(.signIn)
    case "show-log": return .decoded(.showLog)
    case "report-problem": return .decoded(.reportProblem)
    case "reopen-client": return .decoded(.reopenClient)
    case "copy":
      guard let text = object["text"] as? String else {
        UnknownFromHost.malformed("menu action \"copy\"", object)
        return .unknown
      }
      return .decoded(.copy(text))
    case "quit": return .decoded(.quit)
    default:
      UnknownFromHost.report("menu action", kind)
      return .unknown
    }
  }

  static func item(_ value: Any) -> MenuLayoutItem? {
    guard let object = value as? [String: Any], let rawKind = object["kind"] as? String else {
      UnknownFromHost.malformed("menu item", value)
      return nil
    }
    guard let kind = MenuLayoutItem.Kind(rawValue: earlierName(rawKind)) else {
      UnknownFromHost.report("menu item kind", rawKind)
      return nil
    }
    let decoded = known(kind, object)
    if decoded == nil { UnknownFromHost.malformed("menu item \"\(rawKind)\"", object) }
    return decoded
  }

  private static func known(_ kind: MenuLayoutItem.Kind, _ object: [String: Any]) -> MenuLayoutItem? {
    switch kind {
    case .separator: return .separator
    case .heading:
      guard let label = object["label"] as? String else { return nil }
      let submenu = (object["submenu"] as? String).flatMap {
        MenuSubmenuKind(rawValue: earlierName($0)) ?? UnknownFromHost.fallback("submenu", $0, nil)
      }
      return .heading(label, submenu: submenu)
    case .project: return projectItem(object).map(MenuLayoutItem.project)
    case .agent: return agentItem(object).map(MenuLayoutItem.agent)
    case .header, .status, .detail, .action: break
    }
    guard let label = object["label"] as? String, let enabled = object["enabled"] as? Bool,
      case .decoded(let action) = Self.action(object["action"])
    else { return nil }
    var submenu: MenuSubmenuKind?
    if let raw = object["submenu"] as? String {
      submenu = MenuSubmenuKind(rawValue: earlierName(raw)) ?? UnknownFromHost.fallback("submenu", raw, nil)
    }
    return MenuLayoutItem(
      kind, label, enabled: enabled, action: action, submenu: submenu, icon: icon(object), tone: tone(object),
      toolTip: object["toolTip"] as? String)
  }

  static func tone(_ object: [String: Any]) -> MenuTone? {
    guard let raw = object["tone"] as? String else { return nil }
    return MenuTone(rawValue: raw) ?? UnknownFromHost.fallback("row tone", raw, nil)
  }

  static func icon(_ object: [String: Any]) -> MenuIcon? {
    guard let raw = object["icon"] as? String else { return nil }
    return MenuIcon(rawValue: raw) ?? UnknownFromHost.fallback("menu icon", raw, nil)
  }

  static func projectItem(_ object: [String: Any]) -> MenuProjectItem? {
    guard let name = object["name"] as? String, let note = object["note"] as? String,
      let status = object["status"] as? String, let enabled = object["enabled"] as? Bool,
      case .decoded(let action) = Self.action(object["action"])
    else { return nil }
    return MenuProjectItem(
      name: name, note: note, status: status, enabled: enabled, action: action, icon: icon(object), tone: tone(object),
      toolTip: object["toolTip"] as? String, problem: object["problem"] as? Bool ?? false)
  }

  static func agentItem(_ object: [String: Any]) -> MenuAgentItem? {
    guard let name = object["name"] as? String, let seen = object["seen"] as? String,
      let lastSeen = (object["lastSeen"] as? NSNumber)?.doubleValue,
      case .decoded(let action) = Self.action(object["action"])
    else { return nil }
    return MenuAgentItem(
      name: name, project: object["brain"] as? String ?? object["project"] as? String,
      place: object["place"] as? String, seen: seen,
      lastSeen: lastSeen, chatState: object["chatState"] as? String,
      pid: (object["pid"] as? NSNumber).map { Int32(truncatingIfNeeded: $0.int64Value) },
      action: action, icon: icon(object), tone: tone(object))
  }

  static func projectsEntry(_ value: Any) -> MenuProjectsEntry? {
    guard let object = value as? [String: Any], let kind = object["kind"] as? String else {
      UnknownFromHost.malformed("projects submenu entry", value)
      return nil
    }
    let decoded: MenuProjectsEntry?
    switch earlierName(kind) {
    case "separator": return .separator
    case "heading": decoded = (object["label"] as? String).map(MenuProjectsEntry.heading)
    case "project": decoded = projectItem(object).map(MenuProjectsEntry.project)
    default:
      UnknownFromHost.report("projects submenu entry", kind)
      return nil
    }
    if decoded == nil { UnknownFromHost.malformed("projects submenu entry \"\(kind)\"", object) }
    return decoded
  }
}

public enum SharedRecency {
  static let minute: Double = 60_000
  static let hour = 60 * minute
  static let day = 24 * hour

  public static func isActive(lastSeen: Double, now: Date) -> Bool {
    now.timeIntervalSince1970 * 1000 - lastSeen < minute
  }

  public static func agent(lastSeen: Double, now: Date) -> String {
    let elapsed = now.timeIntervalSince1970 * 1000 - lastSeen
    if isActive(lastSeen: lastSeen, now: now) { return SharedCopy.activeNow }
    if elapsed < hour { return SharedCopy.minutesAgo(minutes: Int(elapsed / minute)) }
    if elapsed < day { return SharedCopy.hoursAgo(hours: Int(elapsed / hour)) }
    return SharedCopy.daysAgo(days: Int(elapsed / day))
  }
}
