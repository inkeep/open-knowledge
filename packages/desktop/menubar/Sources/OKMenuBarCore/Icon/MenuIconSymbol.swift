import Foundation

public enum MenuIconSymbol {
  public static func name(_ icon: MenuIcon) -> String? {
    switch icon {
    case .folder: return "folder"
    case .cloudSync: return "arrow.triangle.2.circlepath.icloud"
    case .cloud: return "icloud"
    case .warning: return "exclamationmark.triangle"
    case .plug: return "powerplug"
    case .app: return "macwindow"
    case .settings: return "gearshape"
    case .start: return "play"
    case .log: return "doc.text"
    case .copy: return "doc.on.doc"
    case .quit: return "power"
    case .signIn: return "person.crop.circle"
    case .reopen: return "arrow.clockwise"
    case .chat: return "bubble.left"
    case .terminal: return "terminal"
    case .folderPause: return nil
    case .folderSearch: return "folder.badge.questionmark"
    case .offline: return "icloud.slash"
    case .disk: return "internaldrive"
    case .agentClaude, .agentCursor, .agentCodex, .agentCopilot, .agentWindsurf, .agentCline, .agentOpencode,
      .agentOpenclaw, .agentPi, .agentAntigravity, .agentLmStudio, .agentHermes:
      return nil
    }
  }
}
