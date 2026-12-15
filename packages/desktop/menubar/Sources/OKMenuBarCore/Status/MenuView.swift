import Foundation

public enum MenuTone: String, Decodable, Equatable {
  case active
  case ok
  case syncing
  case warning
  case muted

  public init(from decoder: Decoder) throws {
    let raw = try decoder.singleValueContainer().decode(String.self)
    self = MenuTone(rawValue: raw) ?? UnknownFromHost.fallback("row tone", raw, .muted)
  }
}

public struct MenuRow: Decodable, Equatable {
  public let id: String
  public let name: String
  public let tone: MenuTone
}

public struct MenuView: Decodable, Equatable {
  public let local: [MenuRow]
  public let cloud: [MenuRow]

  public static func decode(_ value: Any?) -> MenuView? {
    guard let value, JSONSerialization.isValidJSONObject(value),
      let data = try? JSONSerialization.data(withJSONObject: value)
    else {
      UnknownFromHost.malformed("menu view", detail: "not an object")
      return nil
    }
    do {
      return try JSONDecoder().decode(MenuView.self, from: data)
    } catch {
      UnknownFromHost.malformed("menu view", detail: unreadable(error))
      return nil
    }
  }

  static func unreadable(_ error: Error) -> String {
    let path = { (keys: [CodingKey]) in keys.filter { $0.intValue == nil }.map(\.stringValue).joined(separator: ".") }
    switch error as? DecodingError {
    case .keyNotFound(let key, let context): return "missing \(path(context.codingPath + [key]))"
    case .typeMismatch(_, let context), .valueNotFound(_, let context), .dataCorrupted(let context):
      return "invalid \(path(context.codingPath))"
    case nil: return "\(error)"
    @unknown default: return "\(error)"
    }
  }

  public var attention: [MenuRow] { (local + cloud).filter { $0.tone == .warning } }
}

public enum GatewayOwner: Equatable {
  case none
  case versionMismatch
  case unverified
}

public enum LaunchLimitCause: String, Equatable {
  case keptStopping = "kept-stopping"
  case neverStarted = "never-started"
}

public struct HostDownFacts: Equatable {
  public let launchLimit: LaunchLimitCause?
  public let owner: GatewayOwner

  public init(launchLimit: LaunchLimitCause?, owner: GatewayOwner) {
    self.launchLimit = launchLimit
    self.owner = owner
  }
}

public enum MenuMode: Equatable {
  case running(MenuLayout)
  case down(HostDownMode)

  public static func of(layout: MenuLayout?, facts: HostDownFacts) -> MenuMode {
    if let layout { return .running(layout) }
    return .down(hostDown(facts))
  }

  public static func hostDown(_ facts: HostDownFacts) -> HostDownMode {
    switch facts.owner {
    case .versionMismatch: return .versionMismatch
    case .unverified: return .unverified
    case .none:
      switch facts.launchLimit {
      case nil: return .starting
      case .keptStopping: return .keptStopping
      case .neverStarted: return .neverStarted
      }
    }
  }
}

public struct MenuPresentation: Equatable {
  public let state: MenuState
  public let label: String?
  public let items: [MenuLayoutItem]
  public let submenus: MenuSubmenus

  public var glyph: StatusGlyphState { state.glyph }

  public func accessibilityLabel(product: String) -> String {
    label ?? state.accessibilityLabel(product: product)
  }

  public static func of(mode: MenuMode, product: String) -> MenuPresentation {
    switch mode {
    case .running(let layout):
      return MenuPresentation(
        state: layout.state, label: layout.accessibilityLabel, items: layout.items, submenus: layout.submenus)
    case .down(let down):
      return MenuPresentation(
        state: down.state,
        label: nil,
        items: SharedLayout.hostDown(down, product: product),
        submenus: .none)
    }
  }

  public static func of(layout: MenuLayout?, facts: HostDownFacts, product: String) -> MenuPresentation {
    of(mode: .of(layout: layout, facts: facts), product: product)
  }
}
