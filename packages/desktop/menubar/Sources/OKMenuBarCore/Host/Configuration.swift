import Foundation

public struct Configuration {
  public let productName: String
  public let version: String?
  public let channel: String
  public let userHomeDirName: String
  public let retiredUserHomeDirName: String?
  public let outerApp: URL?
  public let hostExecutable: String?
  public let cliEntry: String?

  public init(
    productName: String, version: String? = nil, channel: String, userHomeDirName: String,
    retiredUserHomeDirName: String? = nil, outerApp: URL?, hostExecutable: String?, cliEntry: String?
  ) {
    self.productName = productName
    self.version = version
    self.channel = channel
    self.userHomeDirName = userHomeDirName
    self.retiredUserHomeDirName = retiredUserHomeDirName
    self.outerApp = outerApp
    self.hostExecutable = hostExecutable
    self.cliEntry = cliEntry
  }

  public static func from(bundle: Bundle, environment: [String: String]) -> Configuration? {
    let info = bundle.infoDictionary ?? [:]
    guard let channel = info["OKChannel"] as? String,
      let product = info["OKProductName"] as? String,
      let homeDir = info["OKUserHomeDirName"] as? String
    else { return nil }
    let outer = Self.outerApp(of: bundle.bundleURL)
    let contents = outer?.appendingPathComponent("Contents")
    let defaultHost = contents?
      .appendingPathComponent("Frameworks/\(product) Server.app/Contents/MacOS/\(product) Helper").path
    let defaultCli = contents?
      .appendingPathComponent(
        "Resources/app.asar.unpacked/node_modules/@inkeep/openknowledge/dist/cli.mjs"
      ).path
    return Configuration(
      productName: product,
      version: info["CFBundleShortVersionString"] as? String,
      channel: channel,
      userHomeDirName: homeDir,
      retiredUserHomeDirName: info["OKRetiredUserHomeDirName"] as? String,
      outerApp: outer,
      hostExecutable: environment["OK_MENUBAR_HOST_EXECUTABLE"] ?? defaultHost,
      cliEntry: environment["OK_MENUBAR_CLI_ENTRY"] ?? defaultCli
    )
  }

  public static func outerApp(of bundleURL: URL) -> URL? {
    let loginItems = bundleURL.deletingLastPathComponent()
    guard loginItems.lastPathComponent == "LoginItems" else { return nil }
    let outer = loginItems.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return outer.pathExtension == "app" ? outer : nil
  }

  public func hostLaunch(trigger: String) -> (executable: String, arguments: [String])? {
    guard let hostExecutable, let cliEntry else { return nil }
    return (hostExecutable, [cliEntry, "host", "--host-kind", "app", "--trigger", trigger])
  }

  public func hostEnvironment(_ base: [String: String]) -> [String: String] {
    var environment = base
    environment["ELECTRON_RUN_AS_NODE"] = "1"
    environment["OPENKNOWLEDGE_CHANNEL"] = channel
    return environment
  }

  public static func settingsLink(scheme: String, section: MenuSettingsSection) -> URL? {
    URL(string: "\(scheme)://screen?name=settings&section=\(section.rawValue)")
  }

  public static func reportBugLink(scheme: String) -> URL? {
    URL(string: "\(scheme)://screen?name=report-bug")
  }
}
