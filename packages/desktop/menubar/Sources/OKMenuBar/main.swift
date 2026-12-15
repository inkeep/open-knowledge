import AppKit
import OKMenuBarCore

let startupStartedAt = ContinuousClock.now
guard let config = Configuration.from(bundle: .main, environment: ProcessInfo.processInfo.environment) else {
  FileHandle.standardError.write(
    Data("OpenKnowledge menu bar: Info.plist needs OKChannel, OKProductName and OKUserHomeDirName\n".utf8))
  exit(EX_CONFIG)
}
let paths = HostPaths(
  home: ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory(), userHomeDirName: config.userHomeDirName,
  retiredUserHomeDirName: config.retiredUserHomeDirName)
let startup = StartupLog(paths: paths, source: .menuBar, startedAt: startupStartedAt)
startup.checkpoint(.menuEnter)

let app = NSApplication.shared
let controller = MenuBarController(startup: startup, config: config)
app.delegate = controller
app.run()
