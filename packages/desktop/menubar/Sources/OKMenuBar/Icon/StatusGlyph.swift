import AppKit
import OKMenuBarCore

enum StatusGlyph {
  static func image(for state: StatusGlyphState, description: String) -> NSImage {
    let size = NSSize(width: 18, height: 18)
    let image = NSImage(size: size, flipped: true) { rect in
      guard let context = NSGraphicsContext.current?.cgContext else { return false }
      let scale = min(rect.width / GlyphPath.viewBox.width, rect.height / GlyphPath.viewBox.height)
      context.scaleBy(x: scale, y: scale)
      context.setFillColor((state == .clear ? NSColor.black : inkColor()).cgColor)
      context.saveGState()
      if state != .clear {
        context.addRect(CGRect(origin: .zero, size: GlyphPath.viewBox))
        context.addEllipse(in: SharedGlyph.cutout)
        context.clip(using: .evenOdd)
      }
      context.addPath(GlyphPath.bubble)
      context.fillPath(using: .evenOdd)
      context.addPath(GlyphPath.chevron)
      context.fillPath()
      context.restoreGState()
      drawDot(state, in: context)
      return true
    }
    image.isTemplate = state == .clear
    image.accessibilityDescription = description
    return image
  }

  static func headerDot(for state: StatusGlyphState) -> NSImage? {
    guard state != .clear else { return nil }
    let side: CGFloat = 14
    let image = NSImage(size: NSSize(width: side, height: side), flipped: true) { rect in
      guard let context = NSGraphicsContext.current?.cgContext else { return false }
      let scale = 3.5 / (SharedGlyph.dot.width / 2)
      context.translateBy(x: rect.midX - SharedGlyph.dot.midX * scale, y: rect.midY - SharedGlyph.dot.midY * scale)
      context.scaleBy(x: scale, y: scale)
      drawDot(state, in: context)
      return true
    }
    image.isTemplate = false
    return image
  }

  private static func drawDot(_ state: StatusGlyphState, in context: CGContext) {
    guard let hex = SharedGlyph.dotColor(state) else { return }
    let color = NSColor(
      srgbRed: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
      blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    if state == .red {
      context.setStrokeColor(color.withAlphaComponent(SharedGlyph.ringOpacity).cgColor)
      context.setLineWidth(SharedGlyph.ringWidth)
      context.strokeEllipse(in: SharedGlyph.ring)
    }
    context.setFillColor(color.cgColor)
    context.fillEllipse(in: SharedGlyph.dot)
  }

  private static func inkColor() -> NSColor {
    NSAppearance.currentDrawing().bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? .white : .black
  }
}
