import Foundation

public enum MenuRowBand: Equatable, CaseIterable {
  case oneLine
  case subtitle

  public static func of(_ version: OperatingSystemVersion) -> MenuRowBand {
    if version.majorVersion < 14 || (version.majorVersion == 14 && version.minorVersion < 4) { return .oneLine }
    return .subtitle
  }
}

public enum MenuCommand: Equatable {
  case layout(MenuLayoutAction)
  case activateOwner(Int32)
}

public struct NativeMenuItem: Equatable {
  public enum Kind: Equatable {
    case separator
    case heading
    case item
  }

  public let kind: Kind
  public let title: String
  public let subtitle: String?
  public let toolTip: String?
  public let enabled: Bool
  public let command: MenuCommand?
  public let submenu: [NativeMenuItem]?
  public let icon: MenuIcon?
  public let tone: MenuTone?
  public var dot: StatusGlyphState = .clear
  public var headingStyle = false

  static let separator = NativeMenuItem(
    kind: .separator, title: "", subtitle: nil, toolTip: nil, enabled: false, command: nil, submenu: nil,
    icon: nil, tone: nil)

  static func heading(_ title: String, dot: StatusGlyphState = .clear) -> NativeMenuItem {
    NativeMenuItem(
      kind: .heading, title: title, subtitle: nil, toolTip: nil, enabled: false, command: nil, submenu: nil,
      icon: nil, tone: nil, dot: dot)
  }

  static func line(
    _ title: String, enabled: Bool, command: MenuCommand?, submenu: [NativeMenuItem]? = nil, icon: MenuIcon? = nil,
    tone: MenuTone? = nil, toolTip: String? = nil
  ) -> NativeMenuItem {
    NativeMenuItem(
      kind: .item, title: title, subtitle: nil, toolTip: toolTip, enabled: enabled, command: command,
      submenu: submenu, icon: icon, tone: tone)
  }

  static func row(
    _ title: String, note: String, status: String, band: MenuRowBand, enabled: Bool, command: MenuCommand?,
    icon: MenuIcon? = nil, tone: MenuTone? = nil, toolTip: String? = nil
  ) -> NativeMenuItem {
    let note = note.isEmpty ? nil : note
    let status = status.isEmpty ? nil : status
    switch band {
    case .subtitle:
      let subtitle = note.map { note in status.map { SharedCopy.rowLine(label: note, detail: $0) } ?? note } ?? status
      return NativeMenuItem(
        kind: .item, title: title, subtitle: subtitle, toolTip: toolTip, enabled: enabled,
        command: command, submenu: nil, icon: icon, tone: tone)
    case .oneLine:
      return NativeMenuItem(
        kind: .item, title: status.map { SharedCopy.rowLine(label: title, detail: $0) } ?? title, subtitle: nil,
        toolTip: toolTip ?? note, enabled: enabled, command: command, submenu: nil, icon: icon, tone: tone)
    }
  }
}

public enum NativeMenu {
  public static func items(
    _ presentation: MenuPresentation, band: MenuRowBand, now: Date, ownerName: (Int32) -> String?
  ) -> [NativeMenuItem] {
    let projects = presentation.submenus.projects.map { projectEntry($0, band: band) }
    let agents = presentation.submenus.agents.map { agentRow($0, band: band, now: now, ownerName: ownerName) }
    return presentation.items.map { item in
      switch (item.kind, item.row) {
      case (_, .project(let row)?):
        return projectRow(row, band: band)
      case (_, .agent(let row)?):
        return agentRow(row, band: band, now: now, ownerName: ownerName)
      case (.separator, _):
        return .separator
      case (.header, _):
        return .heading(item.label, dot: presentation.glyph)
      case (.heading, _):
        let entries = item.submenu.map { $0 == .projects ? projects : agents } ?? []
        guard !entries.isEmpty else { return .heading(item.label) }
        var titled = NativeMenuItem.line(item.label, enabled: true, command: nil, submenu: entries)
        titled.headingStyle = true
        return titled
      default:
        let entries: [NativeMenuItem]
        switch item.submenu {
        case .projects: entries = projects
        case .agents: entries = agents
        case nil: entries = []
        }
        let submenu = entries.isEmpty ? nil : entries
        let command = item.action.map(MenuCommand.layout)
        return .line(
          item.label, enabled: item.enabled && (command != nil || submenu != nil), command: command, submenu: submenu,
          icon: item.icon, tone: item.tone, toolTip: item.toolTip)
      }
    }
  }

  static func projectEntry(_ entry: MenuProjectsEntry, band: MenuRowBand) -> NativeMenuItem {
    switch entry {
    case .separator: return .separator
    case .heading(let title): return .heading(title)
    case .project(let row): return projectRow(row, band: band)
    }
  }

  static func projectRow(_ row: MenuProjectItem, band: MenuRowBand) -> NativeMenuItem {
    let command = row.action.map(MenuCommand.layout)
    return .row(
      row.name, note: row.note, status: row.status, band: band, enabled: row.enabled && command != nil,
      command: command, icon: row.icon, tone: row.tone, toolTip: row.toolTip)
  }

  static func agentRow(
    _ row: MenuAgentItem, band: MenuRowBand, now: Date, ownerName: (Int32) -> String?
  ) -> NativeMenuItem {
    let owner = row.place == nil ? row.pid.flatMap(ownerName) : nil
    let place = row.place ?? owner.map { SharedCopy.runsIn(app: $0) }
    let note: String
    switch (row.project, place) {
    case let (project?, place?): note = SharedCopy.rowLine(label: project, detail: place)
    case let (project?, nil): note = project
    case let (nil, place?): note = place
    case (nil, nil): note = ""
    }
    let command: MenuCommand?
    if let action = row.action {
      command = .layout(action)
    } else if let pid = row.pid, owner != nil {
      command = .activateOwner(pid)
    } else {
      command = nil
    }
    return .row(
      row.name, note: note, status: row.seen(at: now), band: band, enabled: true, command: command,
      icon: row.icon, tone: row.tone(at: now))
  }
}
