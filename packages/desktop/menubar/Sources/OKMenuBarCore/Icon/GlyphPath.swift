import CoreGraphics
import Foundation

public enum GlyphPath {
  public static func parse(_ data: String) -> CGPath {
    let path = CGMutablePath()
    var tokens: [String] = []
    var current = ""
    for character in data {
      if character.isLetter {
        if !current.isEmpty { tokens.append(current) }
        tokens.append(String(character))
        current = ""
      } else if character == " " || character == "," {
        if !current.isEmpty { tokens.append(current) }
        current = ""
      } else if character == "-", !current.isEmpty, current.last != "e" {
        tokens.append(current)
        current = "-"
      } else {
        current.append(character)
      }
    }
    if !current.isEmpty { tokens.append(current) }
    var index = 0
    var command = "M"
    var point = CGPoint.zero
    func number() -> CGFloat {
      defer { index += 1 }
      return CGFloat(Double(tokens[index]) ?? 0)
    }
    while index < tokens.count {
      if let first = tokens[index].first, first.isLetter {
        command = tokens[index]
        index += 1
        if command == "Z" || command == "z" {
          path.closeSubpath()
          continue
        }
      }
      switch command {
      case "M":
        point = CGPoint(x: number(), y: number())
        path.move(to: point)
        command = "L"
      case "L":
        point = CGPoint(x: number(), y: number())
        path.addLine(to: point)
      case "H":
        point = CGPoint(x: number(), y: point.y)
        path.addLine(to: point)
      case "V":
        point = CGPoint(x: point.x, y: number())
        path.addLine(to: point)
      case "C":
        let control1 = CGPoint(x: number(), y: number())
        let control2 = CGPoint(x: number(), y: number())
        point = CGPoint(x: number(), y: number())
        path.addCurve(to: point, control1: control1, control2: control2)
      default:
        index += 1
      }
    }
    return path
  }

  public static let bubble = parse(SharedGlyph.bubble)
  public static let chevron = parse(SharedGlyph.chevron)
  public static let viewBox = CGSize(width: SharedGlyph.size, height: SharedGlyph.size)
}
