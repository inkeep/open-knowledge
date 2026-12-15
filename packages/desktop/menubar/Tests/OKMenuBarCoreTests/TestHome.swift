import Foundation
import Testing

@testable import OKMenuBarCore

func temporaryHome(_ prefix: String = "home", userHomeDirName: String = ".openknowledge-cloud") -> HostPaths {
  let home = NSTemporaryDirectory() + "okmb-\(prefix)-\(UUID().uuidString.prefix(8))"
  mkdir(home, 0o700)
  return HostPaths(home: home, userHomeDirName: userHomeDirName)
}

func jsonObject(atPath path: String) throws -> [String: Any] {
  try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any])
}
