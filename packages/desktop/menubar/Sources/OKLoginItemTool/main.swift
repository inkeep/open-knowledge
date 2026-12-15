import Foundation
import OKStartAtLogin
import ServiceManagement

struct SystemLoginItem: LoginItemService {
  let service: SMAppService

  var status: LoginItemStatus {
    switch service.status {
    case .enabled: return .enabled
    case .notRegistered: return .notRegistered
    case .requiresApproval: return .requiresApproval
    case .notFound: return .notFound
    @unknown default: return .unknown
    }
  }

  func register() throws { try service.register() }
  func unregister() throws { try service.unregister() }
  func openSettings() { SMAppService.openSystemSettingsLoginItems() }
}

let service = Bundle.main.bundleIdentifier.map { SystemLoginItem(service: .loginItem(identifier: "\($0).launcher")) }
let result = LoginItemTool.run(Array(CommandLine.arguments.dropFirst()), service: service)
if let stdout = result.stdout { print(stdout) }
if let stderr = result.stderr { FileHandle.standardError.write(Data((stderr + "\n").utf8)) }
exit(result.exitStatus)
