import AppKit
import QuartzCore

/// One Core Animation shadow; `down` is the on-screen downward offset in the flipped card trees.
public struct CorralShadow: Equatable {
    public var color: NSColor
    public var opacity: Float
    public var radius: CGFloat
    public var down: CGFloat
}

public enum CorralElevation: Equatable { case card, sidebar, floatingSidebar, focused, focusedInInactiveWindow }

/// Shared floating-card geometry. The gutter is the split gap, so window margins, sidebar↔stage and pane↔pane
/// share one rhythm, and the 10pt radius sits concentric inside the 16pt window corner.
public enum CorralCardMetrics {
    public static let gutter = SplitLayout.gap
    public static let radius: CGFloat = 10
    /// The terminal grid inset inside its card. The grid stays bottom-anchored, so top and trailing absorb the remainder.
    public static let terminalInsets = NSEdgeInsets(top: 8, left: 10, bottom: 8, right: 10)

    /// Shadow path for a card of `size`; masks, rings and fills use the same circular corner.
    static func path(_ size: CGSize) -> CGPath {
        let rect = CGRect(x: 0, y: 0, width: max(0, size.width), height: max(0, size.height))
        let corner = min(radius, rect.width / 2, rect.height / 2)
        return CGPath(roundedRect: rect, cornerWidth: corner, cornerHeight: corner, transform: nil)
    }
}

extension CALayer {
    /// Card shadows are only ever applied inside flipped views, where a positive offset falls downward.
    func apply(_ shadow: CorralShadow) {
        shadowColor = shadow.color.cgColor
        shadowOpacity = shadow.opacity
        shadowRadius = shadow.radius
        shadowOffset = CGSize(width: 0, height: shadow.down)
    }
}

extension NSView {
    /// One device pixel in points; never a hard-coded 0.5.
    var devicePixel: CGFloat { 1 / max(1, window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2) }
}

/// A decorative, layer-only view: never a hit target over terminal text, menus or split interactions.
@MainActor
final class CorralDecorationView: NSView {
    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
    }
    required init?(coder: NSCoder) { fatalError("CorralDecorationView is created programmatically") }
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

/// Shadow and fill planes beneath the stage content. Every shadow lives in a plane below every fill, so
/// elevation only reads in the canvas gutters and never darkens a neighbouring card or its text.
@MainActor
public final class CorralCardBackdropView: NSView {
    public struct Card: Equatable {
        public var frame: CGRect
        public var isFocused: Bool
        public init(frame: CGRect, isFocused: Bool) { self.frame = frame; self.isFocused = isFocused }
    }

    public private(set) var cards: [Card] = []
    /// Equals the terminal background so a grid and its padding read as one surface.
    public var fillColor = CorralAestheticTokens.background {
        didSet { if fillColor != oldValue { restyle(animated: false) } }
    }
    private let shadowPlane = CALayer()
    private let fillPlane = CALayer()
    private var planes: [(contact: CALayer, ambient: CALayer, fill: CALayer)] = []

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.addSublayer(shadowPlane)
        layer?.addSublayer(fillPlane)
    }
    public required init?(coder: NSCoder) { fatalError("CorralCardBackdropView is created programmatically") }
    public override var isFlipped: Bool { true }
    public override func hitTest(_ point: NSPoint) -> NSView? { nil }

    /// The elevation the card at `index` currently renders.
    public func elevation(at index: Int) -> CorralElevation? { cards.indices.contains(index) ? level(for: cards[index]) : nil }

    /// Frames snap; only the focus treatment animates.
    public func update(cards: [Card]) {
        let previous = self.cards
        guard previous != cards else { return }
        self.cards = cards
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        while planes.count > cards.count {
            let removed = planes.removeLast()
            [removed.contact, removed.ambient, removed.fill].forEach { $0.removeFromSuperlayer() }
        }
        while planes.count < cards.count {
            let plane = (contact: CALayer(), ambient: CALayer(), fill: CALayer())
            plane.fill.cornerRadius = CorralCardMetrics.radius
            shadowPlane.addSublayer(plane.ambient)
            shadowPlane.addSublayer(plane.contact)
            fillPlane.addSublayer(plane.fill)
            planes.append(plane)
            style(planes.count - 1)
        }
        for (index, card) in cards.enumerated() {
            let oldFrame = previous.indices.contains(index) ? previous[index].frame : nil
            guard oldFrame != card.frame else { continue }
            let plane = planes[index]
            for layer in [plane.contact, plane.ambient, plane.fill] { layer.frame = card.frame }
            guard oldFrame?.size != card.frame.size else { continue }
            let path = CorralCardMetrics.path(card.frame.size)
            plane.contact.shadowPath = path
            plane.ambient.shadowPath = path
        }
        CATransaction.commit()
        let focusMoved = cards.count != previous.count || zip(cards, previous).contains { $0.isFocused != $1.isFocused }
        if focusMoved { restyle(animated: true) }
    }

    public func refreshTheme() { restyle(animated: false) }

    public override func viewWillMove(toWindow newWindow: NSWindow?) {
        super.viewWillMove(toWindow: newWindow)
        for name in [NSWindow.didBecomeKeyNotification, NSWindow.didResignKeyNotification] {
            NotificationCenter.default.removeObserver(self, name: name, object: nil)
            if let newWindow { NotificationCenter.default.addObserver(self, selector: #selector(keyStateChanged), name: name, object: newWindow) }
        }
    }

    @objc private func keyStateChanged() { restyle(animated: true) }

    private func level(for card: Card) -> CorralElevation {
        guard card.isFocused else { return .card }
        return window?.isKeyWindow == false ? .focusedInInactiveWindow : .focused
    }

    private func style(_ index: Int) {
        let shadows = CorralAestheticTokens.elevation(level(for: cards[index]))
        planes[index].contact.apply(shadows.contact)
        planes[index].ambient.apply(shadows.ambient)
        planes[index].fill.backgroundColor = fillColor.cgColor
    }

    private func restyle(animated: Bool) {
        CATransaction.begin()
        if animated {
            CATransaction.setAnimationDuration(0.2)
            CATransaction.setAnimationTimingFunction(CAMediaTimingFunction(controlPoints: 0.16, 1, 0.3, 1))
        } else {
            CATransaction.setDisableActions(true)
        }
        cards.indices.forEach(style)
        CATransaction.commit()
    }
}

/// A sidebar column as a floating glass card inside the window: an unclipped host carries the shadows, a rounded
/// clip holds the material, the warm tint and the content (its edge is the ring), and the specular rim sits on top.
@MainActor
public final class CorralSidebarCardView: NSView {
    public let material = NSVisualEffectView()
    private let shadowView = CorralDecorationView()
    private let clip = NSView()
    let tint = NSView()
    private let rimView = CorralDecorationView()
    private let contact = CALayer()
    private let ambient = CALayer()
    private let rim = CALayer()
    private let rimFade = CAGradientLayer()
    /// Over the stage the glass blurs the panes beneath it and lifts on a deeper shadow; docked it shows the desktop.
    public var isFloating = false { didSet { if isFloating != oldValue { refreshTheme() } } }

    public init(content: NSView) {
        super.init(frame: .zero)
        for view in [shadowView, clip, rimView] {
            view.autoresizingMask = [.width, .height]
            addSubview(view)
        }
        clip.wantsLayer = true
        clip.layer?.cornerRadius = CorralCardMetrics.radius
        clip.layer?.masksToBounds = true
        material.material = .sidebar
        material.blendingMode = .behindWindow
        material.state = .followsWindowActiveState
        // Behind-window materials do not reliably honour ancestor masks; give the effect the card's own corner.
        let radius = CorralCardMetrics.radius
        material.maskImage = NSImage(size: NSSize(width: 2 * radius + 1, height: 2 * radius + 1), flipped: false) { rect in
            NSColor.black.setFill()
            NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).fill()
            return true
        }
        material.maskImage?.capInsets = NSEdgeInsets(top: radius, left: radius, bottom: radius, right: radius)
        material.maskImage?.resizingMode = .stretch
        tint.wantsLayer = true
        for view in [material, tint, content] {
            view.translatesAutoresizingMaskIntoConstraints = false
            clip.addSubview(view)
            NSLayoutConstraint.activate([
                view.leadingAnchor.constraint(equalTo: clip.leadingAnchor), view.trailingAnchor.constraint(equalTo: clip.trailingAnchor),
                view.topAnchor.constraint(equalTo: clip.topAnchor), view.bottomAnchor.constraint(equalTo: clip.bottomAnchor)
            ])
        }
        shadowView.layer?.addSublayer(ambient)
        shadowView.layer?.addSublayer(contact)
        rim.mask = rimFade
        rimFade.colors = [NSColor.black.cgColor, NSColor.clear.cgColor]
        rimView.layer?.addSublayer(rim)
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(displayOptionsChanged), name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil)
        refreshTheme()
    }
    public required init?(coder: NSCoder) { fatalError("CorralSidebarCardView is created programmatically") }
    public override var isFlipped: Bool { true }

    public override func layout() {
        super.layout()
        let hairline = devicePixel
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if contact.frame != bounds || contact.shadowPath == nil {
            let path = CorralCardMetrics.path(bounds.size)
            for layer in [contact, ambient] {
                layer.frame = bounds
                layer.shadowPath = path
            }
        }
        clip.layer?.borderWidth = hairline
        // The rim is a second hairline just inside the ring, fading out over the top 24pt.
        rim.frame = bounds.insetBy(dx: hairline, dy: hairline)
        rim.cornerRadius = CorralCardMetrics.radius - hairline
        rim.borderWidth = hairline
        rimFade.frame = rim.bounds
        rimFade.startPoint = CGPoint(x: 0.5, y: 0)
        rimFade.endPoint = CGPoint(x: 0.5, y: min(1, 24 / max(1, rim.bounds.height)))
        CATransaction.commit()
    }

    public override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        needsLayout = true
    }

    @objc private func displayOptionsChanged() { refreshTheme() }

    public func refreshTheme() {
        let workspace = NSWorkspace.shared
        let opaque = workspace.accessibilityDisplayShouldReduceTransparency || workspace.accessibilityDisplayShouldIncreaseContrast
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        material.isHidden = opaque
        material.blendingMode = isFloating ? .withinWindow : .behindWindow
        // The material follows the workspace theme, not the system appearance, when the user forces one.
        material.appearance = NSAppearance(named: CorralAestheticTokens.isDark ? .darkAqua : .aqua)
        tint.layer?.backgroundColor = (opaque ? CorralAestheticTokens.sidebarOpaque : CorralAestheticTokens.sidebarGlassTint).cgColor
        clip.layer?.borderColor = CorralAestheticTokens.sidebarRing.cgColor
        rim.borderColor = CorralAestheticTokens.glassRim.cgColor
        rim.isHidden = opaque
        let shadows = CorralAestheticTokens.elevation(isFloating ? .floatingSidebar : .sidebar)
        contact.apply(shadows.contact)
        ambient.apply(shadows.ambient)
        CATransaction.commit()
    }
}
