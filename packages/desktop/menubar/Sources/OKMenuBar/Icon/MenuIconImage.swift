import AppKit
import OKMenuBarCore

enum MenuIconImage {
  private static let pointSize = NSSize(width: 16, height: 16)
  private static var cache: [String: NSImage] = [:]

  static func image(_ icon: MenuIcon, tone: MenuTone?) -> NSImage? {
    let key = "\(icon.rawValue)\u{0}\(tone?.rawValue ?? "")"
    if let cached = cache[key] { return cached }
    let color = tone.map(MenuIconImage.color)
    guard let made = MenuIconSymbol.name(icon).flatMap({ symbol($0, color: color) }) ?? mark(icon, color: color) else {
      NSLog("%@", "OpenKnowledge menu bar: no image for the menu icon \(icon.rawValue); the row shows without one")
      return nil
    }
    cache[key] = made
    return made
  }

  static func color(_ tone: MenuTone) -> NSColor {
    switch tone {
    case .active, .ok: return .systemGreen
    case .syncing: return .systemBlue
    case .warning: return .systemOrange
    case .muted: return .secondaryLabelColor
    }
  }

  private static func symbol(_ name: String, color: NSColor?) -> NSImage? {
    guard let image = NSImage(systemSymbolName: name, accessibilityDescription: nil) else { return nil }
    guard let color else {
      image.isTemplate = true
      return image
    }
    let tinted = image.withSymbolConfiguration(NSImage.SymbolConfiguration(paletteColors: [color])) ?? image
    tinted.isTemplate = false
    return tinted
  }

  private static func mark(_ icon: MenuIcon, color: NSColor?) -> NSImage? {
    guard let data = SharedAgentMarks.png(icon.rawValue), let rep = NSBitmapImageRep(data: data) else { return nil }
    rep.size = pointSize
    let image = NSImage(size: pointSize)
    image.addRepresentation(rep)
    guard let color else {
      image.isTemplate = true
      return image
    }
    let tinted = NSImage(size: pointSize, flipped: false) { rect in
      image.draw(in: rect)
      color.set()
      rect.fill(using: .sourceAtop)
      return true
    }
    tinted.isTemplate = false
    return tinted
  }
}
