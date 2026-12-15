import AppKit
import OKMenuBarCore

final class MenuCommandBox: NSObject {
  let command: MenuCommand

  init(_ command: MenuCommand) {
    self.command = command
  }
}

enum MenuBuilder {
  private static let headingTag = 1
  private static let rowTag = 2

  static var band: MenuRowBand { .of(ProcessInfo.processInfo.operatingSystemVersion) }

  static func apply(_ entries: [NativeMenuItem], to menu: NSMenu, target: AnyObject, action: Selector) {
    menu.autoenablesItems = false
    let reusable = menu.items.count == entries.count && zip(menu.items, entries).allSatisfy(fits)
    guard !reusable else {
      for (item, entry) in zip(menu.items, entries) { configure(item, entry, target: target, action: action) }
      return
    }
    let items = entries.map { entry in
      let item = make(entry)
      configure(item, entry, target: target, action: action)
      return item
    }
    menu.removeAllItems()
    for item in items { menu.addItem(item) }
  }

  private static func fits(_ item: NSMenuItem, _ entry: NativeMenuItem) -> Bool {
    switch entry.kind {
    case .separator: return item.isSeparatorItem
    case .heading: return item.tag == headingTag
    case .item: return item.tag == rowTag && (item.submenu != nil) == (entry.submenu != nil)
    }
  }

  private static func make(_ entry: NativeMenuItem) -> NSMenuItem {
    switch entry.kind {
    case .separator:
      return .separator()
    case .heading:
      let item: NSMenuItem
      if #available(macOS 14, *) {
        item = .sectionHeader(title: entry.title)
      } else {
        item = NSMenuItem(title: entry.title, action: nil, keyEquivalent: "")
      }
      item.tag = headingTag
      return item
    case .item:
      let item = NSMenuItem(title: entry.title, action: nil, keyEquivalent: "")
      item.tag = rowTag
      if entry.submenu != nil { item.submenu = NSMenu(title: entry.title) }
      return item
    }
  }

  private static func headingTitle(_ entry: NativeMenuItem) -> NSAttributedString? {
    guard let dot = StatusGlyph.headerDot(for: entry.dot) else { return nil }
    let font = NSFont.boldSystemFont(ofSize: NSFont.smallSystemFontSize)
    let attachment = NSTextAttachment()
    attachment.image = dot
    attachment.bounds = CGRect(
      x: 0, y: (font.capHeight - dot.size.height) / 2, width: dot.size.width, height: dot.size.height)
    let title = NSMutableAttributedString(
      string: "\(entry.title) ", attributes: [.font: font, .foregroundColor: NSColor.secondaryLabelColor])
    title.append(NSAttributedString(attachment: attachment))
    return title
  }

  private static func configure(_ item: NSMenuItem, _ entry: NativeMenuItem, target: AnyObject, action: Selector) {
    guard !item.isSeparatorItem else { return }
    item.title = entry.title
    item.isEnabled = entry.enabled
    if entry.kind == .heading { item.attributedTitle = headingTitle(entry) }
    if entry.headingStyle {
      item.attributedTitle = NSAttributedString(
        string: entry.title,
        attributes: [
          .font: NSFont.boldSystemFont(ofSize: NSFont.smallSystemFontSize),
          .foregroundColor: NSColor.secondaryLabelColor,
        ])
    }
    guard entry.kind == .item else { return }
    item.image = entry.icon.flatMap { MenuIconImage.image($0, tone: entry.tone) }
    item.toolTip = entry.toolTip
    if #available(macOS 14.4, *) { item.subtitle = entry.subtitle }
    item.representedObject = entry.command.map(MenuCommandBox.init)
    item.target = entry.command == nil ? nil : target
    item.action = entry.command == nil ? nil : action
    if let submenu = item.submenu, let entries = entry.submenu {
      apply(entries, to: submenu, target: target, action: action)
    }
  }
}
