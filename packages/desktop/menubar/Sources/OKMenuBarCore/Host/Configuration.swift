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
  public let ossBuildId: String?
  public let service: OSSService?

  public init(
    productName: String, version: String? = nil, channel: String, userHomeDirName: String,
    retiredUserHomeDirName: String? = nil, outerApp: URL?, hostExecutable: String?, cliEntry: String?,
    ossBuildId: String? = nil, service: OSSService? = nil
  ) {
    self.productName = productName
    self.version = version
    self.channel = channel
    self.userHomeDirName = userHomeDirName
    self.retiredUserHomeDirName = retiredUserHomeDirName
    self.outerApp = outerApp
    self.hostExecutable = hostExecutable
    self.cliEntry = cliEntry
    self.ossBuildId = ossBuildId
    self.service = service
  }

  public static func from(bundle: Bundle, environment: [String: String]) -> Configuration? {
    let info = bundle.infoDictionary ?? [:]
    guard let channel = info["OKChannel"] as? String,
      let product = info["OKProductName"] as? String,
      let homeDir = info["OKUserHomeDirName"] as? String
    else { return nil }
    let outer = Self.outerApp(of: bundle.bundleURL)
    let contents = outer?.appendingPathComponent("Contents")
    var buildId: String?
    var service: OSSService?
    if channel == "oss" || product == "OpenKnowledge-OSS" || homeDir == ".openknowledge-oss" {
      guard channel == "oss", product == "OpenKnowledge-OSS", homeDir == ".openknowledge-oss",
        info["OKRetiredUserHomeDirName"] == nil, bundle.bundleIdentifier == "com.openknowledge.oss.menubar",
        let contents, let bytes = try? Data(contentsOf: contents.appendingPathComponent("Resources/desktop-build.json")),
        let build = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
        build["slot"] as? String == "oss", build["intent"] as? String == "self",
        build["command"] as? String == "build", build["updates"] as? String == "self-managed",
        let id = build["buildId"] as? String, id.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil
      else { return nil }
      buildId = id
      if let raw = environment["OK_CLOUD_ORIGIN"]?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
        guard let server = Wire.origin(raw) else { return nil }
        service = .configured(server)
      }
      if environment["OK_DESKTOP_HOST_DEVICE"] == "1" {
        guard service == nil else { return nil }
        service = .device
      }
    }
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
      hostExecutable: channel == "oss" ? defaultHost : environment["OK_MENUBAR_HOST_EXECUTABLE"] ?? defaultHost,
      cliEntry: channel == "oss" ? defaultCli : environment["OK_MENUBAR_CLI_ENTRY"] ?? defaultCli,
      ossBuildId: buildId, service: service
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

  public func hostEnvironment(
    _ base: [String: String], adopted: OSSService? = nil
  ) -> [String: String] {
    var environment = base
    environment["ELECTRON_RUN_AS_NODE"] = "1"
    environment["OPENKNOWLEDGE_CHANNEL"] = channel
    if channel != "oss" {
      environment["OK_DESKTOP_DISABLE_OTLP"] = "1"
      environment.removeValue(forKey: "OPENKNOWLEDGE_BUG_REPORT_INTAKE_URL")
      environment.removeValue(forKey: "OPENKNOWLEDGE_FEEDBACK_INTAKE_ORIGIN")
    }
    switch adopted ?? service {
    case .device:
      environment["OK_DESKTOP_HOST_DEVICE"] = "1"
      environment["OK_CLOUD_ORIGIN"] = ""
    case .configured(let server):
      environment.removeValue(forKey: "OK_DESKTOP_HOST_DEVICE")
      environment["OK_CLOUD_ORIGIN"] = server
    case nil: break
    }
    return environment
  }

  public static func settingsLink(scheme: String, section: MenuSettingsSection) -> URL? {
    URL(string: "\(scheme)://screen?name=settings&section=\(section.rawValue)")
  }

  public static func reportBugLink(scheme: String) -> URL? {
    URL(string: "\(scheme)://screen?name=report-bug")
  }

  public static func signInLink(scheme: String) -> URL? {
    URL(string: "\(scheme)://screen?name=sign-in")
  }
}
