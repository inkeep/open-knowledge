import AppKit
import OKMenuBarCore

enum OwningApp {
  static func find(for pid: Int32) -> NSRunningApplication? {
    for candidate in ProcessTree.ancestors(of: pid) {
      if let app = NSRunningApplication(processIdentifier: candidate), app.activationPolicy == .regular {
        return app
      }
    }
    return nil
  }
}
