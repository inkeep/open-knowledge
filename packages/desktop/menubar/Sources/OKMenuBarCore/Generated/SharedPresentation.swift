import CoreGraphics

public enum SharedCopy {
  public static let quitTryAgain = "Try again."
  public static let quitPostponed = "Folder sync has an edit it can’t save yet. Quit again once it’s saved. If it stays unsaved, check disk space and folder permissions."
  public static let activeNow = "active now"

  public static func quitFailedTitle(product: String) -> String {
    "Couldn’t quit \(product)"
  }

  public static func minutesAgo(minutes: Int) -> String {
    "\(minutes) min ago"
  }

  public static func hoursAgo(hours: Int) -> String {
    "\(hours) h ago"
  }

  public static func daysAgo(days: Int) -> String {
    "\(days) d ago"
  }

  public static func runsIn(app: String) -> String {
    "in \(app)"
  }

  public static func rowLine(label: String, detail: String) -> String {
    "\(label) · \(detail)"
  }
}

public enum StatusGlyphState: String, CaseIterable {
  case clear = "none"
  case gray
  case green
  case red
}

public enum SharedGlyph {
  public static let size: CGFloat = 80
  public static let bubble = "M66.8902 16.1017C58.2694 3.86669 46.1739 -0.690239 29.9182 2.17749C21.3995 3.67813 13.4602 9.555 8.67934 17.9009C3.93974 26.1701 2.98514 35.6533 6.05714 43.9166C9.31574 52.6868 16.7168 58.4752 24.2299 63.4231C25.7973 64.4562 26.1351 65.7172 26.3551 68.9896C26.5221 71.4625 26.799 75.6011 30.6842 77.7204C31.8176 78.3372 33.0648 78.6515 34.3946 78.6515C37.0796 78.6515 39.4033 77.3649 40.5189 76.7482C47.1049 73.1046 68.8878 59.7147 72.6453 40.4027C74.3444 31.6679 70.9797 21.9019 66.8922 16.1017H66.8902ZM37.4214 71.154C28.7888 75.929 36.787 64.0397 27.7458 58.0843C21.6372 54.0616 14.788 49.0568 12.0499 41.6911C6.74463 27.4192 17.5438 10.8473 31.028 8.47262C45.1977 5.97613 54.6946 9.8947 61.6635 19.7844C65.2089 24.8167 67.6013 32.8365 66.3658 39.1828C63.6906 52.9341 49.073 64.7075 37.4214 71.154Z"
  public static let chevron = "M52.7244 29.2638C53.4665 28.5217 54.6697 28.5217 55.4119 29.2638V29.2638C56.154 30.0059 56.154 31.2091 55.4119 31.9513L49.2589 38.1042L46.5715 35.4167L52.7244 29.2638ZM55.4119 38.8821C56.154 39.6242 56.154 40.8274 55.4119 41.5696V41.5696C54.6698 42.3117 53.4665 42.3117 52.7244 41.5696L46.5715 35.4166L49.259 32.7292L55.4119 38.8821Z"
  public static let cutout = CGRect(x: 44, y: 45, width: 36, height: 36)
  public static let dot = CGRect(x: 52, y: 53, width: 20, height: 20)
  public static let ring = CGRect(x: 47, y: 48, width: 30, height: 30)
  public static let ringWidth: CGFloat = 3
  public static let ringOpacity: CGFloat = 0.7

  public static func dotColor(_ state: StatusGlyphState) -> UInt32? {
    switch state {
    case .clear: return nil
    case .gray: return 0x8E8E93
    case .green: return 0x34C759
    case .red: return 0xDC2626
    }
  }
}

public enum MenuState: String, CaseIterable {
  case quiet
  case offline
  case backOnline = "back-online"
  case needsYou = "needs-you"
  case starting
  case stopped
  case versionMismatch = "version-mismatch"
  case unverified

  public var glyph: StatusGlyphState {
    switch self {
    case .quiet: return .clear
    case .offline: return .gray
    case .backOnline: return .green
    case .needsYou: return .red
    case .starting: return .clear
    case .stopped: return .red
    case .versionMismatch: return .red
    case .unverified: return .red
    }
  }

  public func accessibilityLabel(product: String) -> String {
    switch self {
    case .quiet: return "\(product)"
    case .offline: return "\(product), offline"
    case .backOnline: return "\(product), back online"
    case .needsYou: return "\(product), needs you"
    case .starting: return "\(product)"
    case .stopped: return "\(product), needs you: sync and AI tools are stopped"
    case .versionMismatch: return "\(product), needs you: update"
    case .unverified: return "\(product), needs you: can’t verify the background process"
    }
  }
}

public enum MenuIcon: String, CaseIterable {
  case folder
  case cloudSync = "cloud-sync"
  case cloud
  case warning
  case plug
  case app
  case settings
  case start
  case log
  case copy
  case quit
  case signIn = "sign-in"
  case reopen
  case chat
  case terminal
  case folderPause = "folder-pause"
  case folderSearch = "folder-search"
  case offline
  case disk
  case agentClaude = "agent-claude"
  case agentCursor = "agent-cursor"
  case agentCodex = "agent-codex"
  case agentCopilot = "agent-copilot"
  case agentWindsurf = "agent-windsurf"
  case agentCline = "agent-cline"
  case agentOpencode = "agent-opencode"
  case agentOpenclaw = "agent-openclaw"
  case agentPi = "agent-pi"
  case agentAntigravity = "agent-antigravity"
  case agentLmStudio = "agent-lm-studio"
  case agentHermes = "agent-hermes"
}

public enum MenuSettingsSection: String, CaseIterable {
  case backgroundProcess = "background-process"
  case agentConnections = "agent-connections"
  case about
}

public enum HostDownMode: String, CaseIterable {
  case starting
  case versionMismatch = "version-mismatch"
  case unverified
  case keptStopping = "kept-stopping"
  case neverStarted = "never-started"

  public var state: MenuState {
    switch self {
    case .starting: return .starting
    case .versionMismatch: return .versionMismatch
    case .unverified: return .unverified
    case .keptStopping: return .stopped
    case .neverStarted: return .stopped
    }
  }
}

public enum SharedLayout {
  public static func hostDown(
    _ mode: HostDownMode, product: String
  ) -> [MenuLayoutItem] {
    switch mode {
    case .starting:
      return [
        MenuLayoutItem(.header, "\(product)", enabled: false),
        MenuLayoutItem.separator,
        MenuLayoutItem(.action, "Open \(product)", enabled: true, action: .openApp, icon: .app),
        MenuLayoutItem(.action, "Settings…", enabled: true, action: .openSettings(.backgroundProcess), icon: .settings),
      ]
    case .versionMismatch:
      return [
        MenuLayoutItem(.header, "\(product)", enabled: false),
        MenuLayoutItem(.status, "Update \(product)", enabled: false),
        MenuLayoutItem(.detail, "Already updated? Reopen the menu bar to finish.", enabled: false),
        MenuLayoutItem(.action, "Reopen Menu Bar", enabled: true, action: .reopenClient, icon: .reopen),
        MenuLayoutItem.separator,
        MenuLayoutItem(.action, "Open \(product)", enabled: true, action: .openApp, icon: .app),
        MenuLayoutItem(.action, "Settings…", enabled: true, action: .openSettings(.backgroundProcess), icon: .settings),
      ]
    case .unverified:
      return [
        MenuLayoutItem(.header, "\(product)", enabled: false),
        MenuLayoutItem(.status, "Can’t Verify the Running Background Process", enabled: false),
        MenuLayoutItem(.detail, "Keep it running and check the background process log before trying again. Forcing it to quit can lose unsaved edits.", enabled: false),
        MenuLayoutItem(.action, "Show Log", enabled: true, action: .showLog, icon: .log),
        MenuLayoutItem.separator,
        MenuLayoutItem(.action, "Open \(product)", enabled: true, action: .openApp, icon: .app),
        MenuLayoutItem(.action, "Settings…", enabled: true, action: .openSettings(.backgroundProcess), icon: .settings),
      ]
    case .keptStopping:
      return [
        MenuLayoutItem(.header, "\(product)", enabled: false),
        MenuLayoutItem(.status, "Sync and AI tools are stopped", enabled: false),
        MenuLayoutItem(.action, "Restart", enabled: true, action: .tryAgain, icon: .start),
        MenuLayoutItem(.action, "Report a Problem…", enabled: true, action: .reportProblem, icon: .warning),
        MenuLayoutItem.separator,
        MenuLayoutItem(.action, "Open \(product)", enabled: true, action: .openApp, icon: .app),
        MenuLayoutItem(.action, "Settings…", enabled: true, action: .openSettings(.backgroundProcess), icon: .settings),
        MenuLayoutItem.separator,
        MenuLayoutItem(.action, "Quit \(product)", enabled: true, action: .quit, icon: .quit),
      ]
    case .neverStarted:
      return [
        MenuLayoutItem(.header, "\(product)", enabled: false),
        MenuLayoutItem(.status, "Sync and AI tools are stopped", enabled: false),
        MenuLayoutItem(.action, "Restart", enabled: true, action: .tryAgain, icon: .start),
        MenuLayoutItem(.action, "Report a Problem…", enabled: true, action: .reportProblem, icon: .warning),
        MenuLayoutItem.separator,
        MenuLayoutItem(.action, "Open \(product)", enabled: true, action: .openApp, icon: .app),
        MenuLayoutItem(.action, "Settings…", enabled: true, action: .openSettings(.backgroundProcess), icon: .settings),
        MenuLayoutItem.separator,
        MenuLayoutItem(.action, "Quit \(product)", enabled: true, action: .quit, icon: .quit),
      ]
    }
  }
}

public enum SharedHost {
  public static let discoveryVersion = 1
  public static let processStartToleranceMs = 1000
  public static let iconQuitArgument = "--quit-from-icon"
  public static let iconQuitStayedSuffix = ".quit-from-icon.stayed"
  public static let iconCloseAsk = "close-icon"
}
