import Foundation
import Testing

@testable import OKMenuBarCore

@Test func socketPathMatchesTheHostForShortAndLongHomes() {
  #expect(
    HostPaths(home: "/Users/tim", userHomeDirName: ".openknowledge-cloud").controlSocketPath
      == "/Users/tim/.openknowledge-cloud/run/host.sock")
  let long = "/Users/" + String(repeating: "x", count: 90)
  #expect(
    HostPaths(home: long, userHomeDirName: ".openknowledge-cloud").controlSocketPath
      == "/tmp/openknowledge-10dd53c580f5d0ae/host.sock")
}

@Test func requestsAndEventsKeepTheirPayloadApartFromTheFrameAndRepliesAndAsksDecode() throws {
  let data = try #require(
    Wire.request(id: 7, kind: "menu-bar", params: ["menuOpen": false, "id": "param-id", "kind": "param-kind"]))
  #expect(data.last == 0x0A)
  let object = try #require(try JSONSerialization.jsonObject(with: data.dropLast()) as? [String: Any])
  #expect(object["id"] as? Int == 7)
  #expect(object["kind"] as? String == "menu-bar")
  let params = try #require(object["params"] as? [String: Any])
  #expect(params["menuOpen"] as? Bool == false)
  #expect(params["id"] as? String == "param-id" && params["kind"] as? String == "param-kind")

  guard case .reply(let id, let ok, _, let error, let code, let accepts) = Wire.decode(Data(#"{"id":3,"ok":false,"error":{"code":"unsupported","message":"nope","accepts":{"min":2,"max":3}}}"#.utf8)) else {
    Issue.record("not a reply")
    return
  }
  #expect(id == 3 && !ok && error == "nope" && code == "unsupported" && accepts == .range(2...3))
  for (body, expected) in [
    (#"{"id":4,"ok":false,"error":{"code":"unsupported","message":"nope","accepts":{"min":3,"max":1}}}"#, AcceptedRange.unreadable),
    (#"{"id":4,"ok":false,"error":{"code":"unsupported","message":"nope","accepts":"1-3"}}"#, .unreadable),
    (#"{"id":4,"ok":false,"error":{"code":"unsupported","message":"nope","accepts":{"min":true,"max":true}}}"#, .unreadable),
    (#"{"id":4,"ok":false,"error":{"code":"unsupported","message":"nope"}}"#, .absent),
  ] {
    guard case .reply(_, _, _, _, _, let read) = Wire.decode(Data(body.utf8)) else {
      Issue.record("not a reply: \(body)")
      continue
    }
    #expect(read == expected, "\(body)")
  }
  guard case .event(let topic, let body) = Wire.decode(Data(#"{"topic":"menu","event":{"kind":"icon","hidden":true}}"#.utf8)) else {
    Issue.record("not an event")
    return
  }
  #expect(topic == "menu" && body["kind"] as? String == "icon" && body["hidden"] as? Bool == true)
  guard
    case .event(let relayedTopic, let relayed) = Wire.decode(
      Data(#"{"topic":"folders","event":{"kind":"daemon","topic":"menu","event":{"kind":"upload-created"}}}"#.utf8))
  else {
    Issue.record("a relayed daemon event is not an event")
    return
  }
  #expect(relayedTopic == "folders" && relayed["kind"] as? String == "daemon" && relayed["topic"] as? String == "menu")
  #expect((relayed["event"] as? [String: Any])?["kind"] as? String == "upload-created")
  guard case .ask(let ask, let kind, let params) = Wire.decode(Data(#"{"ask":"h1","kind":"update-from-cli","params":{"install":true}}"#.utf8)) else {
    Issue.record("not an ask")
    return
  }
  #expect(ask == "h1" && kind == "update-from-cli" && params["install"] as? Bool == true)
}

@Test func lineBufferSplitsFramesAcrossChunks() {
  var buffer = LineBuffer()
  #expect(buffer.append(Data("{\"a\":1}\n{\"b\"".utf8)).count == 1)
  let rest = buffer.append(Data(":2}\n\n".utf8))
  #expect(rest.count == 1)
  #expect(String(decoding: rest[0], as: UTF8.self) == "{\"b\":2}")
}

@Test func aCoreBuiltViewDecodesToTheProjectsThePersistentAttentionNoticeNames() throws {
  let fixture = try CoreFixture.load()
  let view = try #require(MenuView.decode(fixture.reply))
  #expect(view.attention.map(\.id) == ["drafts", "design"])
  #expect(view.attention.map(\.name) == ["drafts", "Design"])
  #expect(view.local.count + view.cloud.count == 6)
  #expect(MenuView.decode(["local": [], "cloud": []]) == MenuView(local: [], cloud: []))
  #expect(MenuView.decode(["product": "missing fields"]) == nil)
  #expect(MenuView.decode(nil) == nil)
}

@Test func theGlyphPathReaderDrawsTheBubbleInsideItsViewBox() {
  let bubble = GlyphPath.bubble.boundingBoxOfPath
  #expect(bubble.minX > 0 && bubble.maxX < GlyphPath.viewBox.width)
  #expect(bubble.minY >= 0 && bubble.maxY < GlyphPath.viewBox.height)
  #expect(bubble.width > 60)
  let line = GlyphPath.parse("M1 2L3-4H5V6Z").boundingBoxOfPath
  #expect(line.minX == 1 && line.maxX == 5)
  #expect(line.minY == -4 && line.maxY == 6)
}

@Test func theStatusDotIsAndrewsFourTonesInsideTheCutoutWithTheRingOnlyOnRed() {
  #expect(StatusGlyphState.allCases.map(\.rawValue) == ["none", "gray", "green", "red"])
  #expect(SharedGlyph.dotColor(.clear) == nil)
  #expect(Set([StatusGlyphState.gray, .green, .red].compactMap(SharedGlyph.dotColor)).count == 3)
  let glyph = CGRect(origin: .zero, size: GlyphPath.viewBox)
  #expect(glyph.contains(SharedGlyph.ring.insetBy(dx: -SharedGlyph.ringWidth / 2, dy: -SharedGlyph.ringWidth / 2)))
  #expect(SharedGlyph.cutout.contains(SharedGlyph.ring))
  #expect(SharedGlyph.ring.contains(SharedGlyph.dot))
}

@Test func theNestedAppFindsTheOuterBundleAndLaunchesTheHostFromIt() {
  let outer = URL(fileURLWithPath: "/Applications/OpenKnowledge Cloud.app")
  let nested = outer.appendingPathComponent("Contents/Library/LoginItems/OpenKnowledge Cloud Menu.app")
  #expect(Configuration.outerApp(of: nested)?.path == outer.path)
  #expect(Configuration.outerApp(of: URL(fileURLWithPath: "/tmp/OKMenuBar.app")) == nil)
  let config = Configuration(
    productName: "OpenKnowledge Cloud", channel: "cloud", userHomeDirName: ".openknowledge-cloud", outerApp: outer,
    hostExecutable: "/h", cliEntry: "/c/cli.mjs")
  let launch = config.hostLaunch(trigger: "login")
  #expect(launch?.executable == "/h")
  #expect(launch?.arguments == ["/c/cli.mjs", "host", "--host-kind", "app", "--trigger", "login"])
}

@Test func theHostRelaunchBreakerStopsAfterThreeLaunchesInFiveMinutesUntilReset() {
  var breaker = LaunchBreaker()
  let start = Date(timeIntervalSince1970: 1_000)
  let offsets: [TimeInterval] = [0, 10, 20, 30, 301, 302]
  let allowed = offsets.map { breaker.allow(at: start.addingTimeInterval($0)) }
  #expect(allowed == [true, true, true, false, true, false])
  breaker.reset()
  let afterReset = breaker.allow(at: start.addingTimeInterval(303))
  #expect(afterReset)
}

@Test func theProcessTreeWalksFromThisProcessToItsParents() {
  let chain = ProcessTree.ancestors(of: getpid())
  #expect(chain.first == getpid())
  #expect(chain.count >= 2)
  #expect(chain.contains(getppid()))
}

@Test func aRequestToAHostThatClosedItsSocketFailsInsteadOfHanging() throws {
  let path = NSTemporaryDirectory() + "okmb-\(UUID().uuidString.prefix(8)).sock"
  defer { unlink(path) }
  let server = socket(AF_UNIX, SOCK_STREAM, 0)
  defer { Darwin.close(server) }
  var address = sockaddr_un()
  address.sun_family = sa_family_t(AF_UNIX)
  withUnsafeMutableBytes(of: &address.sun_path) { raw in
    for (index, byte) in Array(path.utf8).enumerated() { raw[index] = byte }
  }
  let bound = withUnsafePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
      bind(server, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
    }
  }
  #expect(bound == 0)
  #expect(listen(server, 1) == 0)
  let client = try ControlSocket(path: path)
  let peer = accept(server, nil, nil)
  Darwin.close(peer)
  usleep(200_000)
  let done = DispatchSemaphore(value: 0)
  let outcome = Locked<Result<Any?, Error>?>(nil)
  client.send(kind: "menu-view", params: ["pad": String(repeating: "x", count: 4096)]) { result in
    outcome.set(result)
    done.signal()
  }
  #expect(done.wait(timeout: .now() + 5) == .success)
  if case .success = outcome.get() { Issue.record("the request succeeded on a socket the host closed") }
  client.close()
}

private func listeningSocket(at path: String) -> Int32 {
  let server = socket(AF_UNIX, SOCK_STREAM, 0)
  var address = sockaddr_un()
  address.sun_family = sa_family_t(AF_UNIX)
  withUnsafeMutableBytes(of: &address.sun_path) { raw in
    for (index, byte) in Array(path.utf8).enumerated() { raw[index] = byte }
  }
  _ = withUnsafePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
      bind(server, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
    }
  }
  listen(server, 4)
  return server
}

private func readRequests(_ peer: Int32, count: Int, buffer: inout LineBuffer) -> [[String: Any]] {
  var requests: [[String: Any]] = []
  var chunk = [UInt8](repeating: 0, count: 4096)
  while requests.count < count {
    let read = Darwin.read(peer, &chunk, chunk.count)
    if read <= 0 { break }
    for line in buffer.append(Data(chunk[0..<read])) {
      if let request = try? JSONSerialization.jsonObject(with: line) as? [String: Any] { requests.append(request) }
    }
  }
  return requests
}

private func greetingKinds(
  server: Int32, path: String, holding: Bool, accepts: @escaping ([String: Any]) -> Bool = { _ in true }
) throws -> [String] {
  let client = try ControlSocket(path: path)
  defer { client.close() }
  let peer = accept(server, nil, nil)
  defer { Darwin.close(peer) }
  var limit = timeval(tv_sec: 5, tv_usec: 0)
  setsockopt(peer, SOL_SOCKET, SO_RCVTIMEO, &limit, socklen_t(MemoryLayout<timeval>.size))
  client.greet(client: "tray", holding: holding, accepts: accepts) { _ in
    client.send(kind: "subscribe", params: ["topics": ["menu"]])
  }
  var buffer = LineBuffer()
  let hello = readRequests(peer, count: 1, buffer: &buffer)
  guard let id = hello.first?["id"] as? Int else { return hello.compactMap { $0["kind"] as? String } }
  let reply = Data("{\"id\":\(id),\"ok\":true,\"result\":{\"protocol\":\(Wire.protocolVersion)}}\n".utf8)
  _ = reply.withUnsafeBytes { Darwin.write(peer, $0.baseAddress, reply.count) }
  var after: [[String: Any]] = []
  while !after.contains(where: { $0["kind"] as? String == "subscribe" }) {
    let next = readRequests(peer, count: 1, buffer: &buffer)
    if next.isEmpty { break }
    after += next
  }
  return (hello + after).compactMap { $0["kind"] as? String }
}

private func greetingParams(server: Int32, path: String, version: String?) throws -> [String: Any] {
  let client = try ControlSocket(path: path)
  defer { client.close() }
  let peer = accept(server, nil, nil)
  defer { Darwin.close(peer) }
  var limit = timeval(tv_sec: 5, tv_usec: 0)
  setsockopt(peer, SOL_SOCKET, SO_RCVTIMEO, &limit, socklen_t(MemoryLayout<timeval>.size))
  client.greet(client: "tray", version: version) { _ in }
  var buffer = LineBuffer()
  return try #require(readRequests(peer, count: 1, buffer: &buffer).first?["params"] as? [String: Any])
}

@Test func aGreetingCarriesTheMenuBarsBuildAndOneWithNoBuildSendsNone() throws {
  let path = NSTemporaryDirectory() + "okmb-\(UUID().uuidString.prefix(8)).sock"
  defer { unlink(path) }
  let server = listeningSocket(at: path)
  defer { Darwin.close(server) }
  let built = try greetingParams(server: server, path: path, version: "0.84.0-cloud.7")
  #expect(built["version"] as? String == "0.84.0-cloud.7")
  #expect(built["client"] as? String == "tray")
  #expect(built["protocol"] as? Int == Wire.protocolVersion)
  let unbuilt = try greetingParams(server: server, path: path, version: nil)
  #expect(unbuilt["version"] == nil)
  #expect(unbuilt["client"] as? String == "tray")
}

func menuBarBundle(
  _ extra: [String: Any], in parent: URL = FileManager.default.temporaryDirectory
) throws -> (bundle: Bundle, app: URL) {
  let app = parent.appendingPathComponent("\(UUID().uuidString).app")
  let contents = app.appendingPathComponent("Contents")
  try FileManager.default.createDirectory(at: contents, withIntermediateDirectories: true)
  let info: [String: Any] = [
    "CFBundleIdentifier": "com.example.menubar-\(UUID().uuidString)",
    "CFBundleShortVersionString": "0.84.0-cloud.7",
    "CFBundlePackageType": "APPL",
  ].merging(extra) { _, added in added }
  try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
    .write(to: contents.appendingPathComponent("Info.plist"))
  return (try #require(Bundle(url: app)), app)
}

let betaMenuBarKeys: [String: Any] = [
  "OKChannel": "beta", "OKProductName": "OpenKnowledge Beta", "OKUserHomeDirName": ".openknowledge-beta",
]

@Test func theMenuBarsConfigurationIsWhatItsBundleDeclares() throws {
  let (bundle, app) = try menuBarBundle(betaMenuBarKeys)
  defer { try? FileManager.default.removeItem(at: app) }
  let config = try #require(Configuration.from(bundle: bundle, environment: [:]))
  #expect(config.version == "0.84.0-cloud.7")
  #expect(config.channel == "beta")
  #expect(config.productName == "OpenKnowledge Beta")
  #expect(config.userHomeDirName == ".openknowledge-beta")
}

@Test(arguments: ["OKChannel", "OKProductName", "OKUserHomeDirName"])
func aMenuBarWhoseBundleLacksARequiredKeyHasNoConfiguration(_ missing: String) throws {
  let (bundle, app) = try menuBarBundle(betaMenuBarKeys.filter { $0.key != missing })
  defer { try? FileManager.default.removeItem(at: app) }
  #expect(Configuration.from(bundle: bundle, environment: [:]) == nil)
}

@Test func aHoldingGreetingAsksTheHostToHoldRightAfterEachAnsweredHelloAndAPlainGreetingDoesNot() throws {
  let path = NSTemporaryDirectory() + "okmb-\(UUID().uuidString.prefix(8)).sock"
  defer { unlink(path) }
  let server = listeningSocket(at: path)
  defer { Darwin.close(server) }
  #expect(try greetingKinds(server: server, path: path, holding: true) == ["hello", "hold", "subscribe"])
  #expect(try greetingKinds(server: server, path: path, holding: true) == ["hello", "hold", "subscribe"])
  #expect(try greetingKinds(server: server, path: path, holding: false) == ["hello", "subscribe"])
}

@Test func aHoldingGreetingToAHostItRefusesNeverAsksThatHostToHold() throws {
  let path = NSTemporaryDirectory() + "okmb-\(UUID().uuidString.prefix(8)).sock"
  defer { unlink(path) }
  let server = listeningSocket(at: path)
  defer { Darwin.close(server) }
  #expect(try greetingKinds(server: server, path: path, holding: true, accepts: { _ in false }) == ["hello", "subscribe"])
}

final class Locked<Value>: @unchecked Sendable {
  private var value: Value
  private let lock = NSLock()
  init(_ value: Value) { self.value = value }
  func set(_ next: Value) { lock.lock(); value = next; lock.unlock() }
  func get() -> Value { lock.lock(); defer { lock.unlock() }; return value }
}

private func linkLayout(_ links: [String]) throws -> MenuLayout {
  let items: [[String: Any]] = links.map { link in
    ["kind": "action", "label": link, "enabled": true, "action": ["kind": "open-link", "link": link], "submenu": NSNull()]
  }
  return try #require(MenuLayout.decode(["state": "needs-you", "items": items]))
}

@Test func onlyOpenLinksInTheAppSchemeSurviveIntoTheMenuAndTheRestOpenTheApp() throws {
  let open = "openknowledge-cloud://open?project=%2Fp"
  let layout = try linkLayout([
    open, "https://evil.example/open", "file:///Applications/Calculator.app", "openknowledge-cloud://settings",
    "OPENKNOWLEDGE-CLOUD://open?project=x&thread=t",
  ])
  _ = try standardError {
    let restricted = layout.restrictingLinks(toScheme: "openknowledge-cloud")
    #expect(restricted.items.map(\.action) == [
      .openLink(open), .openApp, .openApp, .openApp, .openLink("OPENKNOWLEDGE-CLOUD://open?project=x&thread=t"),
    ])
    let schemeless = layout.restrictingLinks(toScheme: nil)
    #expect(schemeless.items.allSatisfy { $0.action == .openApp })
  }
}

@Test func aDroppedRowLinkIsLoggedOnceNotOnEveryRefresh() throws {
  let layout = try linkLayout(["https://evil.example/drop-once"])
  let logged = try standardError {
    _ = layout.restrictingLinks(toScheme: "openknowledge-cloud")
    _ = layout.restrictingLinks(toScheme: "openknowledge-cloud")
  }
  #expect(logged.components(separatedBy: "https://evil.example/drop-once").count == 2)
}

@Test func theMenuBarSpeaksTheControlProtocolTheHostPins() {
  #expect(Wire.protocolVersion == 4)
}

@Test func aViewWithAToneThisBuildDoesNotKnowStillDecodesAndRaisesNoAttention() throws {
  let row: [String: Any] = ["id": "c1", "name": "wine", "status": "Sign in", "tone": "brand-new-tone"]
  var decoded: MenuView?
  _ = try standardError { decoded = MenuView.decode(["local": [], "cloud": [row], "icon": "brand-new-icon"]) }
  let view = try #require(decoded)
  #expect(view.cloud.first?.tone == .muted)
  #expect(view.attention.isEmpty)
}

@Test func aLaunchRequestWhileARequestedStopDrainsStartsTheHostOnceTheConnectionCloses() {
  var requests = LaunchRequests()
  requests.connected()
  requests.stoppingAnnounced(reason: "stop")
  #expect(requests.request("app", connected: true) == nil)
  #expect(requests.request("app", connected: true) == nil)
  #expect(requests.lost() == "app")
  #expect(requests.request("app", connected: false) == "app")
}

@Test func aRequestedStopWithNoLaunchRequestLeavesTheHostDownAndAnUnexpectedCloseOrAnEndBySignalRelaunchesIt() {
  var requests = LaunchRequests()
  requests.connected()
  #expect(requests.request("app", connected: true) == nil)
  requests.stoppingAnnounced(reason: "stop")
  #expect(requests.lost() == nil)
  requests.connected()
  #expect(requests.lost() == "menu")
  requests.connected()
  requests.stoppingAnnounced(reason: "signal")
  #expect(requests.lost() == "menu")
}

@Test func aCloseAnnouncedAsAReplacementStartsTheProcessAtOnce() {
  for reason in ["bundle-replaced", "replaced"] {
    var requests = LaunchRequests()
    requests.connected()
    requests.stoppingAnnounced(reason: reason)
    #expect(requests.lost() == "menu", "\(reason)")
    requests.connected()
    requests.stoppingAnnounced(reason: reason)
    #expect(requests.request("app", connected: true) == nil, "\(reason)")
    #expect(requests.lost() == "app", "\(reason)")
  }
}

@Test func aStartWaitsForADrainingOwnerToExitAndOnlyThatOwner() throws {
  let paths = temporaryHome("launch-hold")
  defer { try? FileManager.default.removeItem(atPath: paths.home) }
  let pid = getpid()
  func write(draining: Bool?) throws {
    var record: [String: Any] = [
      "discoveryVersion": SharedHost.discoveryVersion, "pid": Int(pid), "port": 24819,
      "url": "http://127.0.0.1:24819", "startedAt": "2026-11-29T12:00:00.000Z", "host": "app",
      "tokenPath": paths.tokenPath, "controlSocket": paths.controlSocketPath,
    ]
    if let draining { record["draining"] = draining }
    try HostState.writePrivate(paths, paths.discoveryPath, record)
  }
  func held(alive: Bool = true) -> pid_t? {
    LaunchRequests.launchHeld(by: HostState.gatewayOwnerObservation(paths, alive: { _ in alive }, startedAtMs: { _ in nil }))
  }

  #expect(held() == nil, "no record")
  try write(draining: true)
  #expect(held() == pid, "a live owner still draining after its control closed")
  #expect(held(alive: false) == nil, "the draining owner has exited")
  try write(draining: nil)
  #expect(held() == nil, "a live owner that is not stopping")
  try FileManager.default.removeItem(atPath: paths.discoveryPath)
  #expect(held() == nil, "the draining owner removed its record")
}

@Test func eachAnnouncedStopReasonChoosesRelaunchQuitOrStayDown() {
  #expect(LaunchRequests.closeAction(for: nil) == .relaunch)
  #expect(LaunchRequests.closeAction(for: "stop") == .stayDown)
  #expect(LaunchRequests.closeAction(for: "signal") == .relaunch)
  #expect(LaunchRequests.closeAction(for: "update") == .quit)
  #expect(LaunchRequests.closeAction(for: "quit") == .quit)
  #expect(LaunchRequests.closeAction(for: "bundle-replaced") == .relaunch)
  #expect(LaunchRequests.closeAction(for: "replaced") == .relaunch)
  #expect(LaunchRequests.closeAction(for: "idle") == .relaunch)
  #expect(LaunchRequests.closeAction(for: "something-new") == .stayDown)
}

@Test func anUpdateDrainQuitsAndSuppressesHeldLaunchRequests() {
  var requests = LaunchRequests()
  requests.connected()
  #expect(requests.stoppingAnnounced(reason: "update") == .quit)
  #expect(requests.lost() == nil)
  requests.connected()
  #expect(requests.stoppingAnnounced(reason: "update") == .quit)
  #expect(requests.request("app", connected: true) == nil)
  #expect(requests.lost() == nil)
  #expect(requests.request("app", connected: false) == "app")
}

@Test func aLaunchRequestWhileAStartIsInFlightIsHeldAndReplayedOnceWhenTheStartWaitEnds() {
  var requests = LaunchRequests()
  #expect(requests.request("login", connected: false) == "login")
  requests.launching()
  #expect(requests.request("app", connected: false) == nil)
  #expect(requests.request("menu", connected: false) == nil)
  #expect(requests.startWaitEnded() == "app")
  #expect(requests.startWaitEnded() == nil)
  #expect(requests.request("app", connected: false) == "app")
  requests.launching()
  #expect(requests.request("app", connected: false) == nil)
  requests.connected()
  #expect(requests.request("app", connected: false) == "app")
  #expect(requests.startWaitEnded() == nil)
}

@Test func onceRestartsAreHeldACloseOnAnyStopReasonAndAStartThatBringsNoProcessUpStartNothing() {
  for reason in [nil, "signal", "idle", "stop", "bundle-replaced"] as [String?] {
    var requests = LaunchRequests()
    requests.connected()
    requests.holdRestarts()
    if let reason { requests.stoppingAnnounced(reason: reason) }
    #expect(requests.request("app", connected: true) == nil, "\(String(describing: reason))")
    #expect(requests.lost() == nil, "\(String(describing: reason))")
  }
  var starting = LaunchRequests()
  starting.holdRestarts()
  starting.launching()
  #expect(starting.startWaitEnded() == nil)
}

@Test func aStartWaitingForAStoppingProcessToExitGoesAheadOnlyWhileRestartsAreNotHeld() {
  for reason in ["bundle-replaced", "replaced"] {
    var requests = LaunchRequests()
    requests.connected()
    requests.stoppingAnnounced(reason: reason)
    #expect(requests.lost() == "menu")
    #expect(requests.ownerExited(waiting: "menu") == "menu", "\(reason)")
    requests.holdRestarts()
    #expect(requests.ownerExited(waiting: "menu") == nil, "\(reason)")
  }
}

@Test func aStartThatBringsNoProcessUpIsTriedAgainFromTheMenuOnceItsWaitEnds() {
  var requests = LaunchRequests()
  requests.launching()
  #expect(requests.startWaitEnded() == "menu")
  #expect(requests.startWaitEnded() == nil)
}

@Test func onceTheLaunchLimitRefusesAStartTheMenuSaysItCouldNotStartUntilTryAgainOrAConnection() {
  var requests = LaunchRequests()
  let menu = { (requests: LaunchRequests) in
    MenuMode.of(layout: nil, facts: HostDownFacts(launchLimit: requests.stoppedTrying, owner: .none))
  }
  let start = Date(timeIntervalSince1970: 1_000)
  let tries = (0..<3).map { requests.launching(at: start.addingTimeInterval(TimeInterval($0))) }
  #expect(tries == [true, true, true])
  #expect(menu(requests) == .down(.starting))
  #expect(requests.launching(at: start.addingTimeInterval(3)) == false)
  #expect(menu(requests) == .down(.neverStarted))
  requests.tryAgain()
  #expect(menu(requests) == .down(.starting))
  #expect(requests.launching(at: start.addingTimeInterval(4)) == true)
  requests.connected()
  #expect(menu(requests) == .down(.starting))
}

@Test func whenTheLaunchLimitRefusesAfterStartsThatNeverCameUpTheMenuSaysItDidNotStartAfterSeveralTries() {
  var requests = LaunchRequests()
  for _ in 0..<3 {
    requests.launching()
    _ = requests.startWaitEnded()
  }
  #expect(requests.launching() == false)
  #expect(launchCause(requests) == .neverStarted)
}

@Test func whenTheLaunchLimitRefusesAfterAProcessThatCameUpKeptEndingTheMenuSaysItStoppedUnexpectedly() {
  var requests = LaunchRequests()
  for _ in 0..<3 {
    requests.launching()
    requests.connected()
    _ = requests.lost()
  }
  #expect(requests.launching() == false)
  #expect(launchCause(requests) == .keptStopping)
}

@Test func whenTwoStartsNeverCameUpAndTheThirdCameUpAndEndedOnceTheMenuSaysItDidNotStartAfterSeveralTries() {
  var requests = LaunchRequests()
  for _ in 0..<2 {
    requests.launching()
    _ = requests.startWaitEnded()
  }
  requests.launching()
  requests.connected()
  #expect(requests.lost() == "menu")
  #expect(requests.launching() == false)
  #expect(launchCause(requests) == .neverStarted)
}

@Test func whenTwoStartsCameUpAndEndedAndTheThirdNeverCameUpTheMenuSaysItStoppedUnexpectedly() {
  var requests = LaunchRequests()
  for _ in 0..<2 {
    requests.launching()
    requests.connected()
    #expect(requests.lost() == "menu")
  }
  requests.launching()
  #expect(requests.startWaitEnded() == "menu")
  #expect(requests.launching() == false)
  #expect(launchCause(requests) == .keptStopping)
}

private func launchCause(_ requests: LaunchRequests) -> HostDownMode {
  MenuMode.hostDown(HostDownFacts(launchLimit: requests.stoppedTrying, owner: .none))
}

extension ISO8601DateFormatter {
  static var fractional: ISO8601DateFormatter {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
  }
}

private func quit(
  _ paths: HostPaths, send: HostControl.Send?, into outcome: inout [String],
  alive: @escaping (pid_t) -> Bool = ProcessTree.isRunning
) {
  var recorded: [String] = []
  HostControl.quit(
    paths, send: send, failed: { recorded.append("failed \($0)") }, postponed: { recorded.append("postponed") },
    quitNow: { recorded.append("quit") }, askApp: { recorded.append("ask the app") }, alive: alive)
  outcome += recorded
}

@Test func quitWithNoConnectionToALiveBackgroundProcessSaysItIsNotAnsweringAndAsksTheAppOnceThatProcessIsEnding() throws {
  let paths = temporaryHome()
  defer { try? FileManager.default.removeItem(atPath: paths.home) }
  try HostState.writePrivate(paths, paths.discoveryPath, [
    "discoveryVersion": SharedHost.discoveryVersion, "pid": Int(getpid()), "port": 24819,
    "url": "http://127.0.0.1:24819", "startedAt": "2026-10-15T12:00:00.000Z", "host": "app",
    "tokenPath": paths.tokenPath, "controlSocket": paths.controlSocketPath,
  ])
  var outcome: [String] = []
  quit(paths, send: nil, into: &outcome)
  #expect(outcome == ["failed Try again."])
  var ending = try jsonObject(atPath: paths.discoveryPath)
  ending["draining"] = true
  try HostState.writePrivate(paths, paths.discoveryPath, ending)
  quit(paths, send: nil, into: &outcome)
  #expect(outcome.last == "ask the app")
  quit(paths, send: nil, into: &outcome, alive: { _ in false })
  #expect(outcome.count == 3)
  #expect(outcome.last == "ask the app")
}

@Test func quitWithNoConnectionBesideARecordLeftBehindAsksTheAppAsWhenNothingRuns() throws {
  for marks: [String: Any] in [[:], ["draining": true]] {
    let paths = temporaryHome()
    defer { try? FileManager.default.removeItem(atPath: paths.home) }
    var record: [String: Any] = [
      "discoveryVersion": SharedHost.discoveryVersion, "pid": Int(getpid()), "port": 24819,
      "url": "http://127.0.0.1:24819", "startedAt": "2026-10-15T12:00:00.000Z", "host": "app",
      "tokenPath": paths.tokenPath, "controlSocket": paths.controlSocketPath,
      "processStart": ["startedAtMs": 0],
    ]
    for (key, value) in marks { record[key] = value }
    try HostState.writePrivate(paths, paths.discoveryPath, record)
    #expect(HostState.gatewayOwner(paths) == .none, "\(marks)")
    var outcome: [String] = []
    quit(paths, send: nil, into: &outcome)
    #expect(outcome == ["ask the app"], "\(marks)")
  }
}

@Test func quitAsksTheBackgroundProcessAndQuitsOnlyWhenItAnswersThatItIsQuitting() {
  let paths = temporaryHome()
  defer { try? FileManager.default.removeItem(atPath: paths.home) }
  var sent: [(String, [String: Any])] = []
  var outcome: [String] = []
  for answered in ["quitting", "stayed", "postponed", "unknown"] {
    let answering: HostControl.Send = { kind, params, done in
      sent.append((kind, params))
      done(.success(["outcome": answered]))
    }
    quit(paths, send: answering, into: &outcome)
  }
  #expect(sent.map(\.0) == ["quit", "quit", "quit", "quit"])
  #expect(sent.allSatisfy { $0.1.count == 1 && $0.1["by"] as? String == "menu" })
  #expect(outcome == ["quit", "postponed"])
  let refusing: HostControl.Send = { _, _, done in
    done(.failure(ControlSocket.Failure(description: "the process is ending", code: "ending")))
  }
  quit(paths, send: refusing, into: &outcome)
  #expect(outcome == ["quit", "postponed", "failed Try again."])
}

@Test func aLaunchRequestCarriesTheRealTriggerForTheHostToRead() throws {
  let paths = temporaryHome()
  defer { try? FileManager.default.removeItem(atPath: paths.home) }
  #expect(paths.launchRequestPath == paths.runDir + "/launch-request.json")
  HostControl.requestLaunch(paths, trigger: "user")
  var object = try jsonObject(atPath: paths.launchRequestPath)
  #expect(object["trigger"] as? String == "user")
  #expect(object["by"] as? String == "menu")
  #expect((object["requestedAt"] as? String).flatMap { ISO8601DateFormatter.fractional.date(from: $0) } != nil)
  #expect(try FileManager.default.attributesOfItem(atPath: paths.launchRequestPath)[.posixPermissions] as? Int == 0o600)
  HostControl.requestLaunch(paths, trigger: "app")
  object = try jsonObject(atPath: paths.launchRequestPath)
  #expect(object["trigger"] as? String == "app")
  #expect(object["by"] == nil)
}

@Test func quitWithNoBackgroundProcessAsksTheApp() throws {
  let paths = temporaryHome()
  defer { try? FileManager.default.removeItem(atPath: paths.home) }
  var outcome: [String] = []
  quit(paths, send: nil, into: &outcome)
  #expect(outcome == ["ask the app"])
}

@Test func theMenuIsDownOnlyWhenNoHostAnswersEvenIfARefusalLingers() throws {
  let layout = try #require(MenuLayout.decode(["state": "up-to-date", "items": []]))
  let facts = { (owner: GatewayOwner) in
    HostDownFacts(launchLimit: nil, owner: owner)
  }
  #expect(MenuMode.of(layout: layout, facts: facts(.versionMismatch)) == .running(layout))
  #expect(MenuMode.of(layout: nil, facts: facts(.versionMismatch)) == .down(.versionMismatch))
  #expect(MenuMode.of(layout: nil, facts: facts(.none)) == .down(.starting))
}

@Test func theHostTheMenuBarStartsRunsAsNodeOnItsChannel() {
  let config = Configuration(
    productName: "OpenKnowledge Beta", channel: "beta", userHomeDirName: ".openknowledge-beta", outerApp: nil,
    hostExecutable: "/h", cliEntry: "/c/cli.mjs")
  let environment = config.hostEnvironment([
    "HOME": "/Users/tim", "OTEL_SDK_DISABLED": "false", "OK_DESKTOP_DISABLE_OTLP": "0",
    "OPENKNOWLEDGE_BUG_REPORT_INTAKE_URL": "https://example.invalid",
    "OPENKNOWLEDGE_FEEDBACK_INTAKE_ORIGIN": "https://example.invalid",
  ])
  #expect(environment == [
    "HOME": "/Users/tim", "ELECTRON_RUN_AS_NODE": "1", "OPENKNOWLEDGE_CHANNEL": "beta",
    "OK_DESKTOP_DISABLE_OTLP": "1", "OTEL_SDK_DISABLED": "false",
  ])
}

let standardErrorCapture = NSLock()

func standardError(during body: () throws -> Void) throws -> String {
  standardErrorCapture.lock()
  defer { standardErrorCapture.unlock() }
  guard let file = tmpfile() else {
    throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
  }
  defer { fclose(file) }
  let descriptor = fileno(file)
  let saved = dup(STDERR_FILENO)
  fflush(stderr)
  dup2(descriptor, STDERR_FILENO)
  let outcome = Result { try body() }
  fflush(stderr)
  dup2(saved, STDERR_FILENO)
  close(saved)
  try outcome.get()
  var captured = Data()
  var offset: off_t = 0
  var buffer = [UInt8](repeating: 0, count: 8192)
  while true {
    let count = pread(descriptor, &buffer, buffer.count, offset)
    guard count >= 0 else {
      throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
    }
    if count == 0 { break }
    captured.append(contentsOf: buffer.prefix(count))
    offset += off_t(count)
  }
  return String(decoding: captured, as: UTF8.self)
}

@Test func anUnknownToneFromTheHostIsLoggedVerbatimWhenItContainsFormatSpecifiers() throws {
  var tone: MenuTone?
  let logged = try standardError {
    tone = try JSONDecoder().decode(MenuTone.self, from: Data(#""odd%d%x""#.utf8))
  }
  #expect(tone == .muted)
  #expect(logged.contains(#"unknown row tone "odd%d%x" from the host"#))
}

private func packagesSource(_ relative: String) throws -> String {
  var packages = URL(fileURLWithPath: #filePath)
  for _ in 0..<5 { packages.deleteLastPathComponent() }
  return try String(contentsOf: packages.appendingPathComponent(relative), encoding: .utf8)
}

private func firstCapture(_ pattern: String, in text: String) throws -> String {
  let regex = try NSRegularExpression(pattern: pattern)
  let match = try #require(regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)))
  return try #require(Range(match.range(at: 1), in: text).map { String(text[$0]) })
}

@Test func settingsLinkIsTheAppsSettingsScreenUrlForTheSectionTheRowNames() {
  #expect(Configuration.settingsLink(scheme: "openknowledge-cloud", section: .backgroundProcess)?.absoluteString == "openknowledge-cloud://screen?name=settings&section=background-process")
  #expect(Configuration.settingsLink(scheme: "openknowledge-cloud", section: .agentConnections)?.absoluteString == "openknowledge-cloud://screen?name=settings&section=agent-connections")
}

@Test func signInLinkIsTheAppsSignInScreenUrl() {
  #expect(Configuration.signInLink(scheme: "openknowledge-cloud")?.absoluteString == "openknowledge-cloud://screen?name=sign-in")
}

@Test func anUnsupportedReplyIsANewerHostOnlyWhenTheHostsRangeLiesAboveThisClientAndOtherGreetFailuresAreALostConnection() {
  let ours = Wire.protocolVersion
  let refusal = { (accepts: AcceptedRange) in
    ControlSocket.GreetFailure(
      ControlSocket.Failure(
        description: "Restart the client so it matches the running host.", code: "unsupported", accepts: accepts,
        client: "menu-test"))
  }
  let hello = "the hello this menu bar sent (client menu-test, control protocol \(ours))"
  #expect(
    refusal(.range((ours + 1)...(ours + 3)))
      == .newerHost("it is newer than this menu bar: it accepts control protocols \(ours + 1) through \(ours + 3), and this menu bar uses \(ours)"))
  #expect(refusal(.range((ours + 1)...(ours + 3))).owner == .versionMismatch)
  #expect(
    refusal(.range((ours - 2)...(ours - 1)))
      == .unverified("it is older than this menu bar: it accepts control protocols \(ours - 2) through \(ours - 1), and this menu bar uses \(ours)"))
  #expect(
    refusal(.range(ours...(ours + 1)))
      == .unverified("it accepts control protocols \(ours) through \(ours + 1), including this menu bar's \(ours), yet refused \(hello)"))
  #expect(refusal(.absent) == .unverified("it refused \(hello) and sent no protocol range"))
  #expect(refusal(.absent).owner == .unverified)
  #expect(refusal(.unreadable) == .unverified("it refused \(hello) with a protocol range this menu bar cannot read"))
  #expect(ControlSocket.GreetFailure(ControlSocket.Failure(description: "closed")) == .lost("closed"))
  #expect(ControlSocket.GreetFailure(ControlSocket.Failure(description: "busy", code: "busy")).owner == nil)
}

@Test func aRefusedGreetingCarriesTheClientKindItSentIntoTheRefusal() throws {
  let path = NSTemporaryDirectory() + "okmb-\(UUID().uuidString.prefix(8)).sock"
  defer { unlink(path) }
  let server = socket(AF_UNIX, SOCK_STREAM, 0)
  try #require(server >= 0)
  defer { Darwin.close(server) }
  var address = sockaddr_un()
  address.sun_family = sa_family_t(AF_UNIX)
  withUnsafeMutableBytes(of: &address.sun_path) { raw in
    for (index, byte) in Array(path.utf8).enumerated() { raw[index] = byte }
  }
  let bound = withUnsafePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
      bind(server, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
    }
  }
  try #require(bound == 0)
  try #require(listen(server, 1) == 0)
  let client = try ControlSocket(path: path)
  defer { client.close() }
  let peer = accept(server, nil, nil)
  try #require(peer >= 0)
  defer { Darwin.close(peer) }
  var noSigPipe: Int32 = 1
  try #require(
    setsockopt(peer, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size)) == 0)
  let done = DispatchSemaphore(value: 0)
  let outcome = Locked<Result<[String: Any], Error>?>(nil)
  client.greet(client: "greeting-test") { result in
    outcome.set(result)
    done.signal()
  }
  var timeout = timeval(tv_sec: 5, tv_usec: 0)
  try #require(setsockopt(peer, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size)) == 0)
  var chunk = [UInt8](repeating: 0, count: 4096)
  try #require(Darwin.read(peer, &chunk, chunk.count) > 0)
  let reply = Array(#"{"id":1,"ok":false,"error":{"code":"unsupported","message":"nope"}}"#.utf8) + [0x0A]
  #expect(reply.withUnsafeBytes { Darwin.write(peer, $0.baseAddress!, $0.count) } == reply.count)
  #expect(done.wait(timeout: .now() + 5) == .success)
  guard case .failure(let error)? = outcome.get() else {
    Issue.record("the refused greeting succeeded")
    return
  }
  #expect(
    ControlSocket.GreetFailure(error)
      == .unverified(
        "it refused the hello this menu bar sent (client greeting-test, control protocol \(Wire.protocolVersion)) and sent no protocol range"))
}

@Test func wireProtocolVersionIsInsideTheHostsAcceptedRange() throws {
  let control = try packagesSource("core/src/background-host/control/control.ts")
  let maximum = try #require(Int(try firstCapture(#"CONTROL_PROTOCOL_VERSION = (\d+);"#, in: control)))
  let minimum = try #require(Int(try firstCapture(#"CONTROL_MIN_PROTOCOL_VERSION = (\d+);"#, in: control)))
  #expect((minimum...maximum).contains(Wire.protocolVersion))
}

@Test func swiftStopReasonsCoverEveryReasonTheHostAnnounces() throws {
  let budget = try packagesSource("core/src/background-host/stop-budget.ts")
  let list = try firstCapture(#"HOST_STOP_REASONS = \[([^\]]+)\]"#, in: budget)
  let reasons = Set(list.split(separator: ",").map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "' \n")) }.filter { !$0.isEmpty })
  #expect(!reasons.isEmpty)
  #expect(reasons == LaunchRequests.hostStopReasons)
  #expect(LaunchRequests.hostStopReasons.contains("update"))
  #expect(LaunchRequests.hostStopReasons.contains("bundle-replaced"))
}

@Test func hostLogPathMatchesTheCliAndOpensForAppend() throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).path
  try FileManager.default.createDirectory(atPath: root, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(atPath: root) }
  let paths = HostPaths(home: root, userHomeDirName: ".openknowledge-cloud")
  #expect(paths.logPath == root + "/.openknowledge-cloud/logs/background-host.log")
  for line in ["one\n", "two\n"] {
    let fd = try #require(paths.openLog())
    _ = line.withCString { write(fd, $0, strlen($0)) }
    close(fd)
  }
  #expect(try String(contentsOfFile: paths.logPath, encoding: .utf8) == "one\ntwo\n")
  var info = stat()
  #expect(stat(paths.logPath, &info) == 0 && info.st_mode & 0o777 == 0o600)
}

@Test func ownerSafetyDiagnosticsAppendToTheNamedHostLog() throws {
  let paths = temporaryHome("safety-log")
  defer { try? FileManager.default.removeItem(atPath: paths.home) }
  let expected = try CoreFixture.load().list("safetyDiagnostics")
  #expect(expected.count == HostState.OwnerSafetyCause.allCases.count)
  for cause in HostState.OwnerSafetyCause.allCases {
    #expect(HostState.recordSafetyDiagnostic(paths, pid: 12345, cause: cause))
  }
  let lines = try String(contentsOfFile: paths.logPath, encoding: .utf8).split(separator: "\n")
  #expect(lines.count == expected.count)
  for (line, contract) in zip(lines, expected) {
    var record = try #require(try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any])
    record.removeValue(forKey: "time")
    #expect(try canonical(record) == canonical(contract))
  }
}

@Test func ownerSafetyDiagnosticsCanBeSavedAfterLogAccessRecovers() throws {
  let paths = temporaryHome("safety-log-recovery")
  defer { try? FileManager.default.removeItem(atPath: paths.home) }
  try FileManager.default.createDirectory(atPath: paths.logPath, withIntermediateDirectories: true)
  #expect(!HostState.recordSafetyDiagnostic(paths, pid: 12345, cause: .ownerUnverified))
  try FileManager.default.removeItem(atPath: paths.logPath)
  #expect(HostState.recordSafetyDiagnostic(paths, pid: 12345, cause: .ownerUnverified))
  #expect(try jsonObject(atPath: paths.logPath)["pid"] as? Int == 12345)
}

@Test func pathsStayInTheEarlierHomeUntilItMovesAndThenFollowTheMove() throws {
  let home = (NSTemporaryDirectory() as NSString).appendingPathComponent("moving-\(UUID().uuidString)")
  let retired = (home as NSString).appendingPathComponent(".open-knowledge-cloud")
  let current = (home as NSString).appendingPathComponent(".openknowledge-cloud")
  try FileManager.default.createDirectory(atPath: retired, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(atPath: home) }
  let paths = HostPaths(
    home: home, userHomeDirName: ".openknowledge-cloud", retiredUserHomeDirName: ".open-knowledge-cloud")

  #expect(paths.stateRoot == retired)
  let fd = try #require(paths.openLog())
  close(fd)
  #expect(!FileManager.default.fileExists(atPath: current))

  try FileManager.default.moveItem(atPath: retired, toPath: current)
  #expect(paths.stateRoot == current)
  #expect(paths.controlSocketPath == HostPaths(home: home, userHomeDirName: ".openknowledge-cloud").controlSocketPath)
  #expect(paths.runDir == (current as NSString).appendingPathComponent("run"))
  #expect(FileManager.default.fileExists(atPath: (current as NSString).appendingPathComponent("logs/background-host.log")))
}


@Test func ossAcceptsOnlyTheProvenBuildAndExplicitServiceBeforeTheHold() {
  let build = String(repeating: "a", count: 64)
  var hello: [String: Any] = ["slot":"oss","buildId":build,"host":"app","instance":"one","pid":101,"port":24821,"service":["kind":"device"]]
  #expect(Wire.acceptsOSS(hello, buildId:build, expected: nil))
  #expect(!Wire.acceptsOSS(hello, buildId:build, expected: .configured("https://s.test")))
  hello["service"] = ["kind":"configured","server":"https://s.test"]
  #expect(Wire.acceptsOSS(hello, buildId:build, expected: nil))
  #expect(Wire.acceptsOSS(hello, buildId:build, expected: .configured("https://s.test")))
  #expect(!Wire.acceptsOSS(hello, buildId:build, expected: .configured("https://b.test")))
  #expect(!Wire.acceptsOSS(hello, buildId:String(repeating:"b",count:64), expected: nil))
  hello["slot"] = "stable"
  #expect(!Wire.acceptsOSS(hello, buildId:build, expected: nil))
}

@Test func ossMenuReceivesTheAppsDeviceSelectionWithoutAcceptingAConflictingOrigin() throws {
  let app = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).app")
  defer { try? FileManager.default.removeItem(at: app) }
  let (bundle, _) = try menuBarBundle([
    "OKProductName": "OpenKnowledge-OSS", "OKChannel": "oss", "OKUserHomeDirName": ".openknowledge-oss",
    "CFBundleIdentifier": "com.openknowledge.oss.menubar",
  ], in: app.appendingPathComponent("Contents/Library/LoginItems"))
  let resources = app.appendingPathComponent("Contents/Resources")
  try FileManager.default.createDirectory(at: resources, withIntermediateDirectories: true)
  let manifest = ["slot": "oss", "command": "build", "intent": "self", "updates": "self-managed",
                  "buildId": String(repeating: "a", count: 64), "embeddedOrigin": "https://embedded.test"]
  try JSONSerialization.data(withJSONObject: manifest).write(to: resources.appendingPathComponent("desktop-build.json"))
  var environment = ["OK_DESKTOP_HOST_DEVICE": "1", "OK_CLOUD_ORIGIN": ""]
  let config = try #require(Configuration.from(bundle: bundle, environment: environment))
  #expect(config.hostEnvironment([:])["OK_DESKTOP_HOST_DEVICE"] == "1")
  #expect(config.hostEnvironment([:])["OK_DESKTOP_DISABLE_OTLP"] == nil)
  environment["OK_CLOUD_ORIGIN"] = "https://other.test"
  #expect(Configuration.from(bundle: bundle, environment: environment) == nil)
}

@Test(arguments: [true, false])
func ossMenuRestartsTheAdoptedServiceAfterUnexpectedLoss(device: Bool) throws {
  let build = String(repeating: "a", count: 64)
  let config = Configuration(
    productName: "OpenKnowledge-OSS", channel: "oss", userHomeDirName: ".openknowledge-oss",
    outerApp: nil, hostExecutable: "/h", cliEntry: "/c/cli.mjs", ossBuildId: build)
  var requests = LaunchRequests()
  func hello(_ local: Bool) -> [String: Any] {
    let service = local ? ["kind": "device"] : ["kind": "configured", "server": "https://selected.test"]
    return ["slot": "oss", "buildId": build, "host": "app", "instance": "one",
            "pid": 101, "port": 24821, "service": service]
  }
  func accepts(_ greeting: [String: Any]) -> Bool {
    Wire.acceptsOSS(greeting, buildId: build, expected: requests.adoptedService ?? config.service)
  }
  #expect(config.hostEnvironment([:])["OK_CLOUD_ORIGIN"] == nil)
  try #require(accepts(hello(device)))
  requests.connected(to: OSSService(hello: hello(device)))
  let trigger = requests.lost()
  #expect(trigger == "menu")
  let restart = config.hostEnvironment([:], adopted: requests.adoptedService)
  #expect(restart["OK_CLOUD_ORIGIN"] == (device ? "" : "https://selected.test"))
  #expect(restart["OK_DESKTOP_HOST_DEVICE"] == (device ? "1" : nil))
  #expect(!accepts(hello(!device)))
  #expect(accepts(hello(device)))
}

@Test func ossStartupChecksTheWriterBeforeWaitingForASocket() throws {
  let paths = temporaryHome("oss", userHomeDirName: ".openknowledge-oss")
  defer { try? FileManager.default.removeItem(atPath: paths.home) }
  let pid: pid_t = 4242
  let start = 1_794_600_000_000
  let record: [String: Any] = [
    "discoveryVersion": SharedHost.discoveryVersion, "pid": Int(pid), "port": 0,
    "startedAt": "2026-11-14T05:00:00.000Z", "host": "app", "processStart": ["startedAtMs": start],
    "controlSocket": paths.controlSocketPath, "tokenPath": paths.tokenPath,
  ]
  func observe(alive: Bool, liveStart: Int) -> (GatewayOwner, pid_t?) {
    let result = HostState.gatewayOwnerObservation(paths, alive: { $0 == pid && alive }, startedAtMs: { _ in liveStart })
    return (result.owner, result.pid)
  }
  try HostState.writePrivate(paths, paths.discoveryPath, record)
  #expect(observe(alive: false, liveStart: start) == (.none, nil))
  #expect(observe(alive: true, liveStart: start) == (.unverified, pid))
  #expect(observe(alive: true, liveStart: start + SharedHost.processStartToleranceMs + 1) == (.none, nil))

  for field in ["url", "startedAt", "controlSocket", "tokenPath"] {
    var malformed = record
    malformed[field] = NSNull()
    try HostState.writePrivate(paths, paths.discoveryPath, malformed)
    #expect(observe(alive: false, liveStart: start) == (.unverified, nil))
  }
}

@Test func anOSSMenuBarRefusedByAStartingProcessLaunchesOnceThatProcessExitsWithoutServing() throws {
  let paths = temporaryHome("oss", userHomeDirName: ".openknowledge-oss")
  defer { try? FileManager.default.removeItem(atPath: paths.home) }
  let pid: pid_t = 4242
  try HostState.writePrivate(paths, paths.discoveryPath, [
    "discoveryVersion": SharedHost.discoveryVersion, "pid": Int(pid), "port": 0,
    "startedAt": "2026-11-14T05:00:00.000Z", "host": "app",
    "controlSocket": paths.controlSocketPath, "tokenPath": paths.tokenPath,
  ])
  func observe(alive: Bool) -> (owner: GatewayOwner, pid: pid_t?) {
    HostState.gatewayOwnerObservation(paths, alive: { $0 == pid && alive }, startedAtMs: { _ in nil })
  }
  try #require(observe(alive: true).owner == .unverified)
  var requests = LaunchRequests()
  #expect(requests.refusedOwnerStep(observe(alive: true), waiting: "login") == .keepWaiting)
  #expect(requests.refusedOwnerStep(observe(alive: false), waiting: "login") == .connect("login"))
  requests.holdRestarts()
  #expect(requests.refusedOwnerStep(observe(alive: false), waiting: "login") == .reconnect)
}

@Test func ossDoesNotTreatUnreadableOwnershipAsAbsent() throws {
  let paths = temporaryHome("oss", userHomeDirName:".openknowledge-oss")
  defer {try? FileManager.default.removeItem(atPath:paths.home)}
  #expect(HostState.gatewayOwner(paths) == .none)
  try HostState.writePrivate(paths, paths.discoveryPath, ["unexpected": 1])
  #expect(HostState.gatewayOwner(paths) == .unverified)
}
