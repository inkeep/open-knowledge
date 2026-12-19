import AppKit
import OKMenuBarCore
import UserNotifications

final class MenuBarController: NSObject, NSApplicationDelegate {
  private let startup: StartupLog
  private let config: Configuration
  private lazy var paths = HostPaths(
    home: ProcessInfo.processInfo.environment["HOME"] ?? NSHomeDirectory(),
    userHomeDirName: config.userHomeDirName,
    retiredUserHomeDirName: config.retiredUserHomeDirName)
  private lazy var store = MenuStore(productName: config.productName)
  private var statusItem: NSStatusItem!
  private let menu = NSMenu()
  private lazy var refresh = MenuRefresh(
    send: { [weak self] in self?.hostSend },
    deliver: { [weak self] reply in DispatchQueue.main.async { self?.apply(reply) } })
  private lazy var statusMenu = StatusMenuDelegate(
    refresh: refresh,
    opened: {},
    rebuild: { [weak self] in
      self?.render()
      self?.rebuildMenu()
    })
  private var socket: ControlSocket?
  private var lastSafetyDiagnostic: String?
  private var lastSafetyDiagnosticFailure: String?
  private var reconnectTimer: Timer?
  private var launchRequests = LaunchRequests()
  private var powerOffObserver: NSObjectProtocol?
  private var attentionSince: [String: Date] = [:]
  private var notified: Set<String> = []
  private lazy var linkScheme: String? = config.outerApp
    .flatMap { Bundle(url: $0)?.infoDictionary?["CFBundleURLTypes"] as? [[String: Any]] }?
    .lazy.compactMap { ($0["CFBundleURLSchemes"] as? [String])?.first }.first

  init(startup: StartupLog, config: Configuration) {
    self.startup = startup
    self.config = config
    super.init()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let readyAt = startup.checkpoint(.menuReady)
    defer { startup.checkpoint(.menuSetupFinish, since: readyAt) }
    NSApp.setActivationPolicy(.accessory)
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    statusItem.behavior = []
    statusItem.isVisible = true
    menu.delegate = statusMenu
    statusItem.menu = menu
    render()
    rebuildMenu()
    powerOffObserver = NSWorkspace.shared.notificationCenter.addObserver(
      forName: NSWorkspace.willPowerOffNotification, object: nil, queue: .main
    ) { [weak self] _ in self?.holdRestarts("the session is logging out, restarting or shutting down") }
    connect(trigger: "login")
  }

  func applicationWillTerminate(_ notification: Notification) {
    holdRestarts("this menu bar app is quitting")
  }

  private func holdRestarts(_ cause: String) {
    NSLog("%@", "OpenKnowledge menu bar: \(cause), so it starts the background process no more")
    launchRequests.holdRestarts()
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    request("app")
    return false
  }

  private var hostSend: HostControl.Send? {
    guard let socket, !socket.hello.isEmpty else { return nil }
    return { kind, params, done in socket.send(kind: kind, params: params, completion: done) }
  }

  private func rebuildMenu() {
    let items = NativeMenu.items(
      store.presentation(), band: MenuBuilder.band, now: Date(),
      ownerName: { OwningApp.find(for: $0)?.localizedName })
    MenuBuilder.apply(items, to: menu, target: self, action: #selector(choose(_:)))
  }

  @objc private func choose(_ sender: NSMenuItem) {
    guard let command = (sender.representedObject as? MenuCommandBox)?.command else { return }
    switch command {
    case .activateOwner(let pid):
      OwningApp.find(for: pid)?.activate()
    case .layout(let action):
      perform(action)
    }
  }

  private func perform(_ action: MenuLayoutAction) {
    switch action {
    case .openLink(let link): openLink(link)
    case .openApp: openMainApp()
    case .signIn: openAppScreen("Sign In") { Configuration.signInLink(scheme: $0) }
    case .openSettings(let section):
      openAppScreen("Settings") { Configuration.settingsLink(scheme: $0, section: section) }
    case .reportProblem: openAppScreen("Report a Problem") { Configuration.reportBugLink(scheme: $0) }
    case .tryAgain: tryAgain()
    case .showLog: NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: paths.logPath)])
    case .reopenClient: reopenMenuBar()
    case .copy(let text): copy(text)
    case .quit: quitEverything()
    }
  }

  private func request(_ trigger: String) {
    guard let trigger = launchRequests.request(trigger, connected: socket != nil) else { return }
    connect(trigger: trigger)
  }

  private func tryAgain() {
    launchRequests.tryAgain()
    request("user")
    render()
  }

  private func quitEverything() {
    HostControl.quit(
      paths, send: hostSend,
      failed: { [weak self] cause in DispatchQueue.main.async { self?.quitFailed(cause) } },
      postponed: { [weak self] in DispatchQueue.main.async { self?.quitPostponed() } },
      quitNow: { DispatchQueue.main.async { NSApp.terminate(nil) } },
      askApp: { [weak self] in self?.quitThroughApp() })
  }

  private var appQuitObservers: [(NotificationCenter, NSObjectProtocol)] = []
  private var appStayObserver: NSObjectProtocol?
  private var appQuitClicks = 0

  private func quitThroughApp() {
    guard let outer = config.outerApp, let app = Bundle(url: outer), let id = app.bundleIdentifier,
      let executable = app.executableURL
    else { return NSApp.terminate(nil) }
    let appRunning = { !NSRunningApplication.runningApplications(withBundleIdentifier: id).isEmpty }
    guard appRunning() else { return NSApp.terminate(nil) }
    if appQuitObservers.isEmpty {
      let askedApps = Set(NSRunningApplication.runningApplications(withBundleIdentifier: id).map(\.processIdentifier))
      let workspace = NSWorkspace.shared.notificationCenter
      appQuitObservers = [
        (workspace, workspace.addObserver(forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main) { note in
          let ended = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
          if let ended, askedApps.contains(ended.processIdentifier) { NSApp.terminate(nil) }
        })
      ]
    }
    appQuitClicks += 1
    let distributed = DistributedNotificationCenter.default()
    if let appStayObserver { distributed.removeObserver(appStayObserver) }
    appStayObserver = distributed.addObserver(
      forName: Notification.Name(id + SharedHost.iconQuitStayedSuffix + ".\(appQuitClicks)"),
      object: nil, queue: .main
    ) { [weak self] _ in
      NSLog("%@", "OpenKnowledge menu bar: Quit ended; a window of the app answered Stay")
      self?.stopWaitingForAppQuit()
    }
    let messenger = Process()
    messenger.executableURL = executable
    messenger.arguments = [SharedHost.iconQuitArgument, String(appQuitClicks)]
    messenger.terminationHandler = { _ in
      DispatchQueue.main.async { if !appRunning() { NSApp.terminate(nil) } }
    }
    do {
      try messenger.run()
    } catch {
      stopWaitingForAppQuit()
      NSLog("%@", "OpenKnowledge menu bar: Quit could not ask the app: \(error)")
      quitFailed(SharedCopy.quitTryAgain)
    }
  }

  private func stopWaitingForAppQuit() {
    for (center, observer) in appQuitObservers { center.removeObserver(observer) }
    appQuitObservers = []
    if let appStayObserver { DistributedNotificationCenter.default().removeObserver(appStayObserver) }
    appStayObserver = nil
  }

  private func quitFailed(_ cause: String) {
    showAlert(SharedCopy.quitFailedTitle(product: config.productName), cause)
  }

  private func quitPostponed() {
    showAlert(SharedCopy.quitFailedTitle(product: config.productName), SharedCopy.quitPostponed)
  }

  private func showAlert(_ title: String, _ text: String) {
    render()
    NSApp.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    alert.alertStyle = .warning
    alert.messageText = title
    alert.informativeText = text
    alert.addButton(withTitle: "OK")
    alert.runModal()
  }

  private func repeating(every interval: TimeInterval, _ tick: @escaping (Timer) -> Void) -> Timer {
    let timer = Timer(timeInterval: interval, repeats: true, block: tick)
    RunLoop.main.add(timer, forMode: .common)
    return timer
  }

  private func connect(trigger: String) {
    reconnectTimer?.invalidate()
    if let connected = try? ControlSocket(path: paths.controlSocketPath) {
      adopt(connected)
      return
    }
    let observed = HostState.gatewayOwnerObservation(paths)
    if paths.oss && observed.owner != .none {
      store.refusal = observed.owner
      render()
      return awaitRefusedOwner(trigger: trigger)
    }
    if let owner = LaunchRequests.launchHeld(by: observed) {
      NSLog("%@", "OpenKnowledge menu bar: process \(owner) is still stopping; starting one for \(trigger) once it has exited")
      return awaitOwnerExit(trigger: trigger)
    }
    launchHost(trigger: trigger)
    awaitStart()
  }

  private func awaitOwnerExit(trigger: String) {
    render()
    reconnectTimer = repeating(every: 0.5) { [weak self] timer in
      guard let self else { return timer.invalidate() }
      guard LaunchRequests.launchHeld(by: HostState.gatewayOwnerObservation(self.paths)) == nil else { return }
      timer.invalidate()
      guard let trigger = self.launchRequests.ownerExited(waiting: trigger) else { return self.scheduleReconnect() }
      self.connect(trigger: trigger)
    }
  }

  private func awaitRefusedOwner(trigger: String) {
    reconnectTimer?.invalidate()
    reconnectTimer = repeating(every: 5) { [weak self] timer in
      guard let self else { return timer.invalidate() }
      if let connected = try? ControlSocket(path: self.paths.controlSocketPath) {
        timer.invalidate()
        return self.adopt(connected)
      }
      switch self.launchRequests.refusedOwnerStep(HostState.gatewayOwnerObservation(self.paths), waiting: trigger) {
      case .keepWaiting:
        self.render()
      case .connect(let next):
        timer.invalidate()
        self.store.refusal = nil
        self.connect(trigger: next)
      case .reconnect:
        timer.invalidate()
        self.store.refusal = nil
        self.render()
        self.scheduleReconnect()
      }
    }
  }

  private func awaitStart() {
    render()
    var attempts = 0
    reconnectTimer = repeating(every: 0.5) { [weak self] timer in
      guard let self else { return timer.invalidate() }
      attempts += 1
      if let connected = try? ControlSocket(path: self.paths.controlSocketPath) {
        timer.invalidate()
        self.adopt(connected)
      } else if attempts > 40 {
        timer.invalidate()
        let next = self.launchRequests.startWaitEnded()
        self.render()
        if let next {
          self.connect(trigger: next)
        } else {
          self.scheduleReconnect()
        }
      }
    }
  }

  private func scheduleReconnect() {
    reconnectTimer?.invalidate()
    reconnectTimer = repeating(every: 5) { [weak self] timer in
      guard let self else { return timer.invalidate() }
      guard let connected = try? ControlSocket(path: self.paths.controlSocketPath) else { return self.render() }
      timer.invalidate()
      self.adopt(connected)
    }
  }

  private func launchHost(trigger: String) {
    let at = startup.checkpoint(.menuHostRequestStart)
    defer { startup.checkpoint(.menuHostRequestFinish, since: at) }
    guard let launch = config.hostLaunch(trigger: trigger) else {
      NSLog("%@", "OpenKnowledge menu bar: host launch for \(trigger) refused: no host executable and CLI entry are configured; the menu bar app is not inside its app bundle")
      return
    }
    guard launchRequests.launching() else {
      NSLog("%@", "OpenKnowledge menu bar: host launch for \(trigger) refused: \(launchRequests.breaker.limit) launches in the last \(Int(launchRequests.breaker.window)) seconds; Restart in the menu clears the limit")
      return
    }
    let environment = config.hostEnvironment(ProcessInfo.processInfo.environment, adopted: launchRequests.adoptedService)
    let paths = paths
    HostControl.requestLaunch(paths, trigger: trigger)
    let startup = startup
    DispatchQueue.global(qos: .userInitiated).async {
      let process = Process()
      process.executableURL = URL(fileURLWithPath: launch.executable)
      process.arguments = launch.arguments
      process.environment = environment
      process.standardOutput = FileHandle.nullDevice
      if let log = paths.openLog() {
        process.standardError = FileHandle(fileDescriptor: log, closeOnDealloc: true)
      } else {
        NSLog("%@", "OpenKnowledge menu bar: could not open the host log at \(paths.logPath); the host's stderr is discarded")
        process.standardError = FileHandle.nullDevice
      }
      let spawnAt = startup.checkpoint(.menuHostSpawnStart)
      do {
        try process.run()
        startup.checkpoint(.menuHostSpawnFinish, since: spawnAt, childPid: process.processIdentifier)
      } catch {
        startup.checkpoint(.menuHostSpawnFailed, since: spawnAt, error: "\(error)")
        NSLog("%@", "OpenKnowledge menu bar: host launch for \(trigger) failed to spawn: \(error)")
      }
    }
  }

  private func adopt(_ connected: ControlSocket) {
    if let previous = socket, previous !== connected { previous.close() }
    socket = connected
    connected.onClose = { [weak self] in self?.lost(connected) }
    let expected = launchRequests.adoptedService ?? config.service
    connected.greet(client: "tray", version: config.version, holding: true, accepts: { [config, paths] hello in
      guard paths.oss else { return hello["slot"] as? String != "oss" }
      guard let id = config.ossBuildId else { return false }
      return Wire.acceptsOSS(hello, buildId: id, expected: expected)
        && HostState.matchesOSS(paths, hello: hello)
    }) { [weak self] result in
      if case .failure(let error) = result {
        let failure = ControlSocket.GreetFailure(error)
        switch failure {
        case .newerHost(let message), .unverified(let message):
          NSLog("%@", "OpenKnowledge menu bar: the background process did not accept this menu bar: \(message)")
          DispatchQueue.main.async {
            self?.store.refusal = failure.owner
            self?.render()
          }
        case .lost(let cause):
          NSLog("%@", "OpenKnowledge menu bar: the greeting to the background process failed, reconnecting: \(cause)")
          connected.close()
          DispatchQueue.main.async { self?.lost(connected) }
        }
        return
      }
      guard case .success(let hello) = result else { return }
      let service = OSSService(hello: hello)
      DispatchQueue.main.async {
        guard let self, self.socket === connected else { return }
        self.launchRequests.connected(to: self.paths.oss ? service : nil)
        self.store.refusal = nil
        connected.onEvent = { [weak self] topic, body in self?.handle(topic: topic, body: body) }
        connected.onAsk = { [weak self] kind, params in self?.answer(kind: kind, params: params) }
        connected.send(kind: "subscribe", params: ["topics": service == .device ? ["menu"] : ["folders", "menu"]])
        self.refresh.connected()
      }
    }
  }

  private func lost(_ connection: ControlSocket) {
    guard socket === connection else { return }
    socket = nil
    store.view = nil
    store.layout = nil
    store.refusal = nil
    render()
    guard let trigger = launchRequests.lost() else {
      return launchRequests.waitingForStart ? awaitStart() : scheduleReconnect()
    }
    connect(trigger: trigger)
  }

  private func handle(topic: String, body: [String: Any]) {
    switch MenuHostEvent.of(topic: topic, body: body) {
    case .stopping(let reason):
      if launchRequests.stoppingAnnounced(reason: reason) == .quit {
        NSLog("%@", "OpenKnowledge menu bar: terminating for announced stop reason \(reason)")
        NSApp.terminate(nil)
      }
    case .viewChanged: refresh.pushed()
    case .ignored: break
    }
  }

  private func answer(kind: String, params: [String: Any]) -> Any? {
    if kind == SharedHost.iconCloseAsk {
      NSLog("%@", "OpenKnowledge menu bar: closing because it was asked to close")
      DispatchQueue.main.async { NSApp.terminate(nil) }
      return [String: Any]()
    }
    return nil
  }

  private func apply(_ reply: MenuRefresh.Reply) {
    switch reply.view {
    case .success(let value):
      if let decoded = MenuView.decode(value) { store.view = decoded }
      if let layout = MenuLayout.decode((value as? [String: Any])?["layout"]) {
        store.layout = layout.restrictingLinks(toScheme: linkScheme)
      }
    case .failure(let error):
      NSLog("%@", "OpenKnowledge menu bar: the menu view request failed: \(error)")
    }
    notifyPersistentAttention()
    render()
  }

  private func notifyPersistentAttention() {
    let now = Date()
    let rows = store.view?.attention ?? []
    let attention = Set(rows.map(\.id))
    attentionSince = attentionSince.filter { attention.contains($0.key) }
    notified = notified.intersection(attention)
    for id in attention where attentionSince[id] == nil { attentionSince[id] = now }
    for (id, since) in attentionSince where now.timeIntervalSince(since) >= 60 && !notified.contains(id) {
      notified.insert(id)
      let name = rows.first { $0.id == id }?.name ?? id
      let content = UNMutableNotificationContent()
      content.title = config.productName
      content.body = "\(name) needs attention. Open \(config.productName) to fix it."
      let center = UNUserNotificationCenter.current()
      center.requestAuthorization(options: [.alert]) { granted, _ in
        guard granted else { return }
        center.add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
      }
    }
  }

  private func render() {
    let observation = socket == nil || store.refusal == .unverified
      ? HostState.gatewayOwnerObservation(paths) : (owner: GatewayOwner.none, pid: nil as pid_t?)
    let owner = store.refusal ?? observation.owner
    if owner == .unverified, let pid = observation.pid {
      let cause: HostState.OwnerSafetyCause = store.refusal == .unverified
        ? .unsupportedControlProtocol : .ownerUnverified
      let diagnostic = "\(pid):\(cause.rawValue)"
      if lastSafetyDiagnostic != diagnostic {
        if HostState.recordSafetyDiagnostic(paths, pid: pid, cause: cause) {
          lastSafetyDiagnostic = diagnostic
          lastSafetyDiagnosticFailure = nil
        } else if lastSafetyDiagnosticFailure != diagnostic {
          NSLog("%@", "OpenKnowledge menu bar: the background process diagnostic could not be saved")
          lastSafetyDiagnosticFailure = diagnostic
        }
      }
    } else {
      lastSafetyDiagnostic = nil
      lastSafetyDiagnosticFailure = nil
    }
    store.facts = HostDownFacts(launchLimit: launchRequests.stoppedTrying, owner: owner)
    let presentation = store.presentation()
    statusItem.button?.image = StatusGlyph.image(
      for: presentation.glyph, description: presentation.accessibilityLabel(product: config.productName))
    if statusMenu.isOpen { rebuildMenu() }
  }

  private func openLink(_ link: String) {
    guard let url = URL(string: link) else { return openMainApp() }
    NSWorkspace.shared.open(url)
  }

  private func openMainApp() {
    guard let outer = config.outerApp else {
      return NSLog("%@", "OpenKnowledge menu bar: Open did nothing: the menu bar app is not inside its app bundle")
    }
    NSWorkspace.shared.openApplication(at: outer, configuration: NSWorkspace.OpenConfiguration()) { _, error in
      if let error { NSLog("%@", "OpenKnowledge menu bar: opening \(outer.path) failed: \(error)") }
    }
  }

  private func openAppScreen(_ name: String, link: (String) -> URL?) {
    guard let outer = config.outerApp else {
      return NSLog("%@", "OpenKnowledge menu bar: \(name) did nothing: the menu bar app is not inside its app bundle")
    }
    guard let scheme = linkScheme, let url = link(scheme) else {
      NSLog("%@", "OpenKnowledge menu bar: \(name) opened the app without its screen: \(outer.path) declares no usable URL scheme")
      return openMainApp()
    }
    NSWorkspace.shared.open([url], withApplicationAt: outer, configuration: NSWorkspace.OpenConfiguration()) { _, error in
      if let error { NSLog("%@", "OpenKnowledge menu bar: opening \(url.absoluteString) in \(outer.path) failed: \(error)") }
    }
  }

  private func copy(_ text: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(text, forType: .string)
  }

  private func reopenMenuBar() {
    let bundle = Bundle.main.bundleURL
    let configuration = NSWorkspace.OpenConfiguration()
    configuration.createsNewApplicationInstance = true
    configuration.activates = false
    NSWorkspace.shared.openApplication(at: bundle, configuration: configuration) { _, error in
      if let error {
        return NSLog("%@", "OpenKnowledge menu bar: reopening \(bundle.path) failed, so this menu bar keeps running: \(error)")
      }
      DispatchQueue.main.async { NSApp.terminate(nil) }
    }
  }
}
