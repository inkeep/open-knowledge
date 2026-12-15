import AppKit
import OKStartAtLogin

final class OpenOutcome: @unchecked Sendable {
  var error: Error?
}

func openThroughLaunchServices(_ app: URL, activates: Bool) -> Error? {
  let configuration = NSWorkspace.OpenConfiguration()
  configuration.activates = activates
  let outcome = OpenOutcome()
  let finished = DispatchSemaphore(value: 0)
  NSWorkspace.shared.openApplication(at: app, configuration: configuration) { _, error in
    outcome.error = error
    finished.signal()
  }
  finished.wait()
  return outcome.error
}

guard
  let launcher = LoginLauncher.from(
    info: Bundle.main.infoDictionary ?? [:],
    home: ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory(),
    launcher: Bundle.main.bundleURL,
    open: openThroughLaunchServices)
else {
  FileHandle.standardError.write(
    Data("OpenKnowledge login launcher: Info.plist needs OKUserHomeDirName and OKMenuBarAppName\n".utf8))
  exit(EX_CONFIG)
}
exit(launcher.run())
