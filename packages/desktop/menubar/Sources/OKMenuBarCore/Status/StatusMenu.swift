import AppKit

public final class StatusMenuDelegate: NSObject, NSMenuDelegate {
  public private(set) var isOpen = false
  private let refresh: MenuRefresh
  private let opened: () -> Void
  private let rebuild: () -> Void

  public init(refresh: MenuRefresh, opened: @escaping () -> Void, rebuild: @escaping () -> Void) {
    self.refresh = refresh
    self.opened = opened
    self.rebuild = rebuild
  }

  public func menuNeedsUpdate(_ menu: NSMenu) {
    rebuild()
  }

  public func menuWillOpen(_ menu: NSMenu) {
    isOpen = true
    opened()
    refresh.menuOpened()
  }

  public func menuDidClose(_ menu: NSMenu) {
    isOpen = false
  }
}
