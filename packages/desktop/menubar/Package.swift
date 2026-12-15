// swift-tools-version:5.9
import PackageDescription

let package = Package(
  name: "OKMenuBar",
  platforms: [.macOS(.v13)],
  products: [
    .executable(name: "OKMenuBar", targets: ["OKMenuBar"]),
    .executable(name: "OKMenuBarProbe", targets: ["OKMenuBarProbe"]),
    .executable(name: "OKLoginLauncher", targets: ["OKLoginLauncher"]),
    .executable(name: "OKLoginItemTool", targets: ["OKLoginItemTool"]),
  ],
  targets: [
    .target(name: "OKMenuBarCore"),
    .target(name: "OKStartAtLogin"),
    .executableTarget(name: "OKMenuBar", dependencies: ["OKMenuBarCore"]),
    .executableTarget(name: "OKMenuBarProbe", dependencies: ["OKMenuBarCore"]),
    .executableTarget(name: "OKLoginLauncher", dependencies: ["OKStartAtLogin"]),
    .executableTarget(name: "OKLoginItemTool", dependencies: ["OKStartAtLogin"]),
    .testTarget(name: "OKMenuBarCoreTests", dependencies: ["OKMenuBarCore"]),
    .testTarget(name: "OKStartAtLoginTests", dependencies: ["OKStartAtLogin"]),
  ]
)
