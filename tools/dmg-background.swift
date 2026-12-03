// dmg-background.swift draws the window background of the honk disk image: a
// pond at dawn, with a lily pad under each icon, a "honk!" from the app and a
// path to Applications. tools/dmg.py places the icons on the lily pads.
//
//   swift tools/dmg-background.swift out.png 2
import AppKit

let args = CommandLine.arguments
let out = args.count > 1 ? args[1] : "background.png"
let scale = args.count > 2 ? CGFloat(Double(args[2]) ?? 1) : 1

// The window size and icon centers, in points from the bottom left.
// tools/dmg.py uses the same numbers from the top left.
let width: CGFloat = 640, height: CGFloat = 400
let honk = NSPoint(x: 170, y: 190)
let apps = NSPoint(x: 470, y: 190)
let horizon: CGFloat = 262

guard let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: Int(width * scale), pixelsHigh: Int(height * scale),
    bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
    colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
else { fatalError("no bitmap") }
rep.size = NSSize(width: width, height: height)

NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)

func rgb(_ r: Double, _ g: Double, _ b: Double, _ a: Double = 1) -> NSColor {
    NSColor(srgbRed: r, green: g, blue: b, alpha: a)
}
let deep = rgb(0.07, 0.36, 0.52)

// A fixed seed, so each build draws the same shimmer.
var seed: UInt64 = 42
func random() -> CGFloat {
    seed = seed &* 6364136223846793005 &+ 1442695040888963407
    return CGFloat(seed >> 33) / CGFloat(1 << 31)
}

// The sky at dawn: peach at the horizon, pale blue at the top.
NSGradient(colors: [rgb(1.0, 0.86, 0.74), rgb(0.98, 0.93, 0.88), rgb(0.82, 0.93, 0.98)])!
    .draw(in: NSRect(x: 0, y: horizon, width: width, height: height - horizon), angle: 90)

// A low sun with a soft glow, half behind the far bank.
let sun = NSPoint(x: 596, y: horizon + 6)
NSGradient(colors: [rgb(1.0, 0.80, 0.45, 0.55), rgb(1.0, 0.80, 0.45, 0)])!
    .draw(fromCenter: sun, radius: 0, toCenter: sun, radius: 110, options: [])
rgb(1.0, 0.78, 0.42).setFill()
NSBezierPath(ovalIn: NSRect(x: sun.x - 26, y: sun.y - 26, width: 52, height: 52)).fill()

func cloud(_ x: CGFloat, _ y: CGFloat, _ s: CGFloat) {
    NSColor.white.withAlphaComponent(0.75).setFill()
    for (dx, dy, r) in [(0.0, 0.0, 14.0), (16.0, 6.0, 18.0), (36.0, 0.0, 13.0)] {
        NSBezierPath(ovalIn: NSRect(x: x + dx * s - r * s, y: y + dy * s - r * s, width: 2 * r * s, height: 2 * r * s)).fill()
    }
    NSBezierPath(roundedRect: NSRect(x: x - 14 * s, y: y - 14 * s, width: 64 * s, height: 16 * s), xRadius: 8 * s, yRadius: 8 * s).fill()
}
cloud(70, 352, 0.9)
cloud(520, 368, 0.7)

// The far bank: a soft green hill line at the horizon.
let bank = NSBezierPath()
bank.move(to: NSPoint(x: 0, y: horizon))
bank.curve(to: NSPoint(x: 260, y: horizon + 6), controlPoint1: NSPoint(x: 80, y: horizon + 22), controlPoint2: NSPoint(x: 170, y: horizon + 2))
bank.curve(to: NSPoint(x: width, y: horizon + 4), controlPoint1: NSPoint(x: 380, y: horizon + 12), controlPoint2: NSPoint(x: 520, y: horizon - 4))
bank.line(to: NSPoint(x: width, y: horizon - 4))
bank.line(to: NSPoint(x: 0, y: horizon - 4))
bank.close()
rgb(0.55, 0.75, 0.55).setFill()
bank.fill()

// The pond: light at the bank, deep at the bottom, like the app icon.
NSGradient(colors: [rgb(0.62, 0.87, 0.93), rgb(0.40, 0.74, 0.86)])!
    .draw(in: NSRect(x: 0, y: 0, width: width, height: horizon - 4), angle: -90)

// The sun's reflection, and short glints across the water.
for i in 0..<7 {
    let y = horizon - 14 - CGFloat(i) * 9
    let w = 54 - CGFloat(i) * 6
    rgb(1.0, 0.88, 0.62, 0.7 - Double(i) * 0.08).setFill()
    NSBezierPath(roundedRect: NSRect(x: sun.x - w / 2, y: y, width: w, height: 3), xRadius: 1.5, yRadius: 1.5).fill()
}
for _ in 0..<38 {
    let x = random() * width, y = random() * (horizon - 30)
    let w = 8 + random() * 18
    NSColor.white.withAlphaComponent(0.18 + random() * 0.2).setFill()
    NSBezierPath(roundedRect: NSRect(x: x, y: y, width: w, height: 2), xRadius: 1, yRadius: 1).fill()
}

// A lily pad under each icon, with a notch and a ripple round it.
func lilyPad(at c: NSPoint) {
    let pad = NSRect(x: c.x - 74, y: c.y - 64, width: 148, height: 32)
    NSColor.white.withAlphaComponent(0.45).setStroke()
    let ripple = NSBezierPath(ovalIn: pad.insetBy(dx: -20, dy: -4))
    ripple.lineWidth = 2
    ripple.stroke()

    NSGraphicsContext.saveGraphicsState()
    let shadow = NSShadow()
    shadow.shadowColor = deep.withAlphaComponent(0.35)
    shadow.shadowOffset = NSSize(width: 0, height: -3)
    shadow.shadowBlurRadius = 6
    shadow.set()
    let leaf = NSBezierPath()
    let mid = NSPoint(x: pad.midX, y: pad.midY)
    leaf.move(to: mid)
    leaf.appendArc(withCenter: .zero, radius: 1, startAngle: 0, endAngle: 0)
    leaf.removeAllPoints()
    leaf.move(to: mid)
    let notch: CGFloat = 18
    let steps = 64
    for s in 0...steps {
        let t = (notch + (360 - 2 * notch) * CGFloat(s) / CGFloat(steps) + 90) * .pi / 180
        leaf.line(to: NSPoint(x: mid.x + cos(t) * pad.width / 2, y: mid.y + sin(t) * pad.height / 2))
    }
    leaf.close()
    NSGradient(colors: [rgb(0.47, 0.74, 0.36), rgb(0.30, 0.58, 0.27)])!.draw(in: leaf, angle: -90)
    NSGraphicsContext.restoreGraphicsState()

    rgb(0.62, 0.84, 0.48, 0.8).setStroke()
    for s in stride(from: 40.0, through: 320.0, by: 40.0) {
        let t = (s + 90) * .pi / 180
        let vein = NSBezierPath()
        vein.move(to: mid)
        vein.line(to: NSPoint(x: mid.x + cos(t) * pad.width * 0.4, y: mid.y + sin(t) * pad.height * 0.4))
        vein.lineWidth = 1.5
        vein.stroke()
    }
}
lilyPad(at: honk)
lilyPad(at: apps)

// Reeds and cattails at both edges of the pond.
func reeds(_ base: CGFloat, _ lean: CGFloat) {
    for i in 0..<6 {
        let x = base + CGFloat(i) * 6 * lean + random() * 4
        let h = 90 + random() * 70
        let tip = NSPoint(x: x + lean * (2 + random() * 8), y: h)
        let stalk = NSBezierPath()
        stalk.move(to: NSPoint(x: x, y: -4))
        stalk.curve(to: tip, controlPoint1: NSPoint(x: x, y: h * 0.5), controlPoint2: NSPoint(x: tip.x - lean * 4, y: h * 0.8))
        stalk.lineWidth = 3
        stalk.lineCapStyle = .round
        rgb(0.28, 0.52, 0.30).setStroke()
        stalk.stroke()
        if i % 2 == 0 {
            rgb(0.45, 0.30, 0.18).setFill()
            NSBezierPath(roundedRect: NSRect(x: tip.x - 4.5, y: tip.y - 34, width: 9, height: 30), xRadius: 4.5, yRadius: 4.5).fill()
        }
    }
}
reeds(8, 1)
reeds(632, -1)

func rounded(_ size: CGFloat, _ weight: NSFont.Weight) -> NSFont {
    let base = NSFont.systemFont(ofSize: size, weight: weight)
    guard let d = base.fontDescriptor.withDesign(.rounded) else { return base }
    return NSFont(descriptor: d, size: size) ?? base
}
func centered(_ s: String, _ font: NSFont, _ color: NSColor, y: CGFloat) -> NSRect {
    let a = NSAttributedString(string: s, attributes: [.font: font, .foregroundColor: color])
    let p = NSPoint(x: (width - a.size().width) / 2, y: y)
    a.draw(at: p)
    return NSRect(origin: p, size: a.size())
}

// The heading, with a white glow so it reads on the sky.
NSGraphicsContext.saveGraphicsState()
let glow = NSShadow()
glow.shadowColor = NSColor.white.withAlphaComponent(0.9)
glow.shadowBlurRadius = 8
glow.set()
_ = centered("Drag honk to your Applications", rounded(22, .bold), deep, y: 338)
NSGraphicsContext.restoreGraphicsState()

// The flight path: a dashed trail up to the flying goose, then on to the folder.
let from = NSPoint(x: honk.x + 84, y: honk.y - 6)
let to = NSPoint(x: apps.x - 84, y: apps.y - 6)
let c1 = NSPoint(x: from.x + 30, y: from.y + 70)
let c2 = NSPoint(x: to.x - 30, y: to.y + 70)
let path = NSBezierPath()
path.move(to: from)
path.curve(to: to, controlPoint1: c1, controlPoint2: c2)
path.lineWidth = 3.5
path.lineCapStyle = .round
path.setLineDash([2, 10], count: 2, phase: 0)
deep.withAlphaComponent(0.8).setStroke()
path.stroke()

let angle = atan2(to.y - c2.y, to.x - c2.x)
func barb(_ turn: CGFloat) -> NSPoint {
    NSPoint(x: to.x - 16 * cos(angle + turn), y: to.y - 16 * sin(angle + turn))
}
let head = NSBezierPath()
head.move(to: barb(0.55))
head.line(to: to)
head.line(to: barb(-0.55))
head.lineWidth = 3.5
head.lineCapStyle = .round
head.lineJoinStyle = .round
head.stroke()

// A "honk!" bubble at the top right of the app icon, from its goose.
NSGraphicsContext.saveGraphicsState()
let tilt = NSAffineTransform()
tilt.translateX(by: honk.x + 62, yBy: honk.y + 72)
tilt.rotate(byDegrees: 10)
tilt.concat()
let word = NSAttributedString(string: "honk!", attributes: [.font: rounded(22, .heavy), .foregroundColor: deep])
let bubble = NSRect(x: -10, y: -5, width: word.size().width + 20, height: word.size().height + 10)
let bubbleShadow = NSShadow()
bubbleShadow.shadowColor = deep.withAlphaComponent(0.3)
bubbleShadow.shadowOffset = NSSize(width: 0, height: -2)
bubbleShadow.shadowBlurRadius = 5
bubbleShadow.set()
NSColor.white.setFill()
let tail = NSBezierPath(roundedRect: bubble, xRadius: bubble.height / 2, yRadius: bubble.height / 2)
tail.move(to: NSPoint(x: 4, y: -3))
tail.line(to: NSPoint(x: -12, y: -18))
tail.line(to: NSPoint(x: 22, y: -4))
tail.close()
tail.fill()
NSShadow().set()
word.draw(at: .zero)
NSGraphicsContext.restoreGraphicsState()

// The quarantine tip, in a soft pill at the bottom.
let tip = NSAttributedString(string: "Then clear its quarantine flag. The README tells you how.",
                             attributes: [.font: rounded(12, .medium), .foregroundColor: deep])
let pill = NSRect(x: (width - tip.size().width) / 2 - 12, y: 18, width: tip.size().width + 24, height: tip.size().height + 8)
NSColor.white.withAlphaComponent(0.6).setFill()
NSBezierPath(roundedRect: pill, xRadius: pill.height / 2, yRadius: pill.height / 2).fill()
tip.draw(at: NSPoint(x: pill.minX + 12, y: pill.minY + 4))

NSGraphicsContext.restoreGraphicsState()
guard let png = rep.representation(using: .png, properties: [:]) else { fatalError("no png") }
try! png.write(to: URL(fileURLWithPath: out))
