import Foundation
import OKMenuBarCore

let arguments = CommandLine.arguments

func emit(_ object: [String: Any]) {
  if let data = Wire.encode(object) { FileHandle.standardOutput.write(data) }
}

func usage() -> Never {
  FileHandle.standardError.write(
    Data(
      """
      usage: OKMenuBarProbe <control socket path>
             OKMenuBarProbe layout <home> <user home dir name> <product name> [--native]

      """.utf8))
  exit(64)
}

func nativeWire(_ item: NativeMenuItem) -> [String: Any] {
  var wire: [String: Any] = [
    "kind": item.kind == .separator ? "separator" : item.kind == .heading ? "heading" : "item",
    "title": item.title, "subtitle": item.subtitle ?? NSNull(),
    "toolTip": item.toolTip ?? NSNull(), "enabled": item.enabled, "command": NSNull(),
    "icon": item.icon?.rawValue ?? NSNull(), "tone": item.tone?.rawValue ?? NSNull(),
    "submenu": item.submenu.map { $0.map(nativeWire) } ?? NSNull(),
  ]
  switch item.command {
  case .layout(let action)?: wire["command"] = action.wire
  case .activateOwner(let pid)?: wire["command"] = ["kind": "activate-owner", "pid": pid]
  case nil: break
  }
  return wire
}

func probeLayout(home: String, userHomeDirName: String, product: String, native: Bool) -> Never {
  let paths = HostPaths(home: home, userHomeDirName: userHomeDirName)
  func finish(layout: MenuLayout?, connected: Bool, refused: GatewayOwner? = nil) -> Never {
    let facts = HostDownFacts(
      launchLimit: nil,
      owner: refused ?? (connected ? .none : HostState.gatewayOwner(paths)))
    let presentation = MenuPresentation.of(layout: layout, facts: facts, product: product)
    let mode = MenuMode.of(layout: layout, facts: facts)
    var output = presentation.wire(product: product)
    output["mode"] = mode.wireName
    if native {
      output["native"] = NativeMenu.items(presentation, band: .subtitle, now: Date(), ownerName: { _ in nil })
        .map(nativeWire)
    }
    emit(output)
    exit(0)
  }
  guard let socket = try? ControlSocket(path: paths.controlSocketPath) else {
    finish(layout: nil, connected: false)
  }
  socket.greet(client: "tray") { result in
    if case .failure(let error) = result {
      if let owner = ControlSocket.GreetFailure(error).owner { finish(layout: nil, connected: true, refused: owner) }
      finish(layout: nil, connected: false)
    }
    socket.send(kind: "menu-bar", params: ["menuOpen": true]) { reply in
      let value = try? reply.get()
      finish(layout: MenuLayout.decode((value as? [String: Any])?["layout"]), connected: true)
    }
  }
  RunLoop.main.run()
  exit(70)
}

if arguments.count >= 5, arguments[1] == "layout" {
  probeLayout(
    home: arguments[2], userHomeDirName: arguments[3], product: arguments[4],
    native: arguments.dropFirst(5).contains("--native"))
}
guard arguments.count == 2 else { usage() }

let socket: ControlSocket
do {
  socket = try ControlSocket(path: arguments[1])
} catch {
  emit(["error": String(describing: error)])
  exit(69)
}
socket.onAsk = { kind, params in
  emit(["asked": kind, "params": params])
  return nil
}
socket.onEvent = { topic, body in emit(["event": topic, "body": body]) }
socket.onClose = { exit(0) }
socket.greet(client: "tray", holding: true) { result in
  guard case .success(let hello) = result else { exit(70) }
  emit(["hello": hello])
  socket.send(kind: "subscribe", params: ["topics": ["menu"]]) { _ in
    socket.send(kind: "status") { status in
      emit(["status": (try? status.get()) ?? NSNull()])
    }
  }
}
RunLoop.main.run()
