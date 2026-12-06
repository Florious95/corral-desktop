import AppKit
import CorralContracts
import CorralServices

/// Pane chrome over the shared stage: floating session cards (rings here, shadows and fills in `backdrop`),
/// hover close buttons and draggable dividers. Frames come only from `SplitLayout.project`, the same projection
/// that places the terminal viewports, and the view has no constraints, so panes can never size the window.
/// Clicks inside a pane fall through to its terminal input.
@MainActor
public final class SplitWorkspaceView: NSView {
    public private(set) var root: WorkspaceLayoutNode?
    public private(set) var focusedSessionID: SessionID?
    public private(set) var projection = SplitLayout.Projection()
    public private(set) var closeButtons: [SessionID: NSButton] = [:]
    /// The hovered or dragged divider; it shows the divider handle.
    public private(set) var activeDividerPath: String?
    /// Card shadows and fills; the stage keeps it beneath the Tab content.
    public let backdrop = CorralCardBackdropView()
    /// One 1-device-pixel ring per card, in projection order; an empty stage is a single resting card.
    public private(set) var ringLayers: [CALayer] = []
    public enum DividerHandleState: Equatable { case hidden, hover, drag }
    /// The gap paints nothing at rest, a hairline and grip on hover, and a longer accent grip while dragged.
    /// The hit target stays the whole gap whatever the paint.
    public private(set) var dividerHandleState = DividerHandleState.hidden
    public let dividerHandle = CALayer()
    public let dividerHairline = CALayer()
    public let dividerGrip = CALayer()
    private var handleDivider: SplitLayout.Divider?
    public var splitterCount: Int { projection.dividers.count }
    /// Live layout while a divider is dragged; nil ends the preview without a change.
    public var onLayoutPreview: ((WorkspaceLayoutNode?) -> Void)?
    /// Committed once per gesture with a legacy resizer path ("root.first…") and a four-decimal ratio.
    public var onRatioChange: ((String, Double) -> Void)?
    public var onFocusPane: ((SessionID) -> Void)?
    /// Client-side pane close only; it never terminates the Agent.
    public var onClosePane: ((SessionID) -> Void)?

    private struct DividerDrag {
        let divider: SplitLayout.Divider
        let origin: CGPoint
        let bounds: CGRect
        var ratio: Double?
    }
    private var drag: DividerDrag?
    private var previewRoot: WorkspaceLayoutNode?
    private var hoveredPane: SessionID?
    private var dividerElements: [SplitDividerAccessibilityElement] = []
    private struct Geometry: Equatable {
        let root: WorkspaceLayoutNode?
        let bounds: CGRect
        let pixel: CGFloat
    }
    private var renderedGeometry: Geometry?
    private var renderedFocus: SessionID?

    public init(root: WorkspaceLayoutNode? = nil) {
        self.root = root
        super.init(frame: .zero)
        wantsLayer = true
        dividerHandle.opacity = 0
        dividerGrip.cornerRadius = 1
        dividerHandle.addSublayer(dividerHairline)
        dividerHandle.addSublayer(dividerGrip)
        layer?.addSublayer(dividerHandle)
        setAccessibilityRole(.splitGroup)
        setAccessibilityIdentifier("corral.split")
    }

    public required init?(coder: NSCoder) { fatalError("SplitWorkspaceView is created programmatically") }
    public override var isFlipped: Bool { true }
    public override var isOpaque: Bool { false }
    public override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    public func update(root: WorkspaceLayoutNode?, focusedSessionID: SessionID?) {
        if root != self.root { endDrag(committing: false) }
        self.root = root
        self.focusedSessionID = focusedSessionID
        refresh()
    }

    public override func layout() {
        super.layout()
        if let drag, drag.bounds != bounds { endDrag(committing: false) }
        refresh()
    }

    public override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        refresh()
    }

    private func refresh() {
        let geometry = Geometry(root: previewRoot ?? root, bounds: bounds, pixel: devicePixel)
        if geometry == renderedGeometry {
            if focusedSessionID != renderedFocus {
                renderedFocus = focusedSessionID
                layoutCards()
            }
            return
        }
        renderedGeometry = geometry
        renderedFocus = focusedSessionID
        projection = SplitLayout.project(geometry.root, in: bounds)
        let closable = projection.panes.count > 1 ? projection.panes : []
        for id in closeButtons.keys where !closable.contains(where: { $0.sessionID == id }) {
            closeButtons.removeValue(forKey: id)?.removeFromSuperview()
        }
        for pane in closable {
            let button = closeButtons[pane.sessionID] ?? makeCloseButton(for: pane.sessionID)
            button.frame = CGRect(x: pane.frame.maxX - 30, y: pane.frame.minY + 8, width: 22, height: 22)
            button.alphaValue = pane.sessionID == hoveredPane ? 1 : 0
        }
        dividerElements = projection.dividers.map { SplitDividerAccessibilityElement(divider: $0, owner: self) }
        layoutCards()
        layoutDividerHandle()
        window?.invalidateCursorRects(for: self)
    }

    /// Cards follow the projection (live while dragging); a lone pane is always the focused, lifted card.
    private var cards: [CorralCardBackdropView.Card] {
        guard !projection.panes.isEmpty else { return bounds.isEmpty ? [] : [.init(frame: bounds, isFocused: false)] }
        return projection.panes.map { .init(frame: $0.frame, isFocused: projection.panes.count == 1 || $0.sessionID == focusedSessionID) }
    }

    private func layoutCards() {
        let cards = self.cards
        backdrop.update(cards: cards)
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        while ringLayers.count > cards.count { ringLayers.removeLast().removeFromSuperlayer() }
        while ringLayers.count < cards.count {
            let ring = CALayer()
            ring.cornerRadius = CorralCardMetrics.radius
            ring.borderColor = ringColor(cards[ringLayers.count]).cgColor
            layer?.insertSublayer(ring, below: dividerHandle)
            ringLayers.append(ring)
        }
        for (ring, card) in zip(ringLayers, cards) {
            ring.frame = card.frame
            ring.borderWidth = devicePixel
        }
        CATransaction.commit()
        // Focus moves by color alone: the old ring dims as the new one sharpens.
        CATransaction.begin()
        CATransaction.setAnimationDuration(0.2)
        CATransaction.setAnimationTimingFunction(CAMediaTimingFunction(controlPoints: 0.16, 1, 0.3, 1))
        for (ring, card) in zip(ringLayers, cards) where ring.borderColor != ringColor(card).cgColor {
            ring.borderColor = ringColor(card).cgColor
        }
        CATransaction.commit()
    }

    private func ringColor(_ card: CorralCardBackdropView.Card) -> NSColor {
        card.isFocused ? CorralAestheticTokens.cardRingActive : CorralAestheticTokens.cardRing
    }

    /// Theme switches are instant.
    public func refreshTheme() {
        backdrop.refreshTheme()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        for (ring, card) in zip(ringLayers, cards) { ring.borderColor = ringColor(card).cgColor }
        styleDividerHandle()
        CATransaction.commit()
    }

    private func gripSize(for divider: SplitLayout.Divider) -> CGSize {
        // A fading grip keeps the length it is leaving with.
        let resting = max(dividerGrip.bounds.width, dividerGrip.bounds.height)
        let length: CGFloat = switch dividerHandleState {
        case .drag: 48
        case .hover: 32
        case .hidden: resting > 0 ? resting : 32
        }
        return divider.direction == .horizontal ? CGSize(width: 2, height: length) : CGSize(width: length, height: 2)
    }

    /// The hairline runs only along the cards' straight edges; the grip sits on the gap's centre. Both snap
    /// to device pixels and track the live divider with no lag.
    private func layoutDividerHandle() {
        if let path = activeDividerPath { handleDivider = projection.dividers.first { $0.path == path } }
        if let path = handleDivider?.path, !projection.dividers.contains(where: { $0.path == path }) { handleDivider = nil }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        guard let divider = handleDivider else { dividerHandle.opacity = 0; return }
        let pixel = devicePixel
        func snap(_ value: CGFloat) -> CGFloat { (value / pixel).rounded(.down) * pixel }
        let frame = divider.frame, inset = CorralCardMetrics.radius
        dividerHandle.frame = bounds
        if divider.direction == .horizontal {
            dividerHairline.frame = CGRect(x: snap(frame.midX), y: frame.minY + inset, width: pixel, height: max(0, frame.height - 2 * inset))
        } else {
            dividerHairline.frame = CGRect(x: frame.minX + inset, y: snap(frame.midY), width: max(0, frame.width - 2 * inset), height: pixel)
        }
        dividerGrip.bounds = CGRect(origin: .zero, size: gripSize(for: divider))
        dividerGrip.position = CGPoint(x: snap(frame.midX + pixel / 2), y: snap(frame.midY + pixel / 2))
    }

    private func styleDividerHandle() {
        dividerHandle.opacity = dividerHandleState == .hidden ? 0 : 1
        // A fading handle keeps the colors it is leaving with.
        guard dividerHandleState != .hidden else { return }
        let dragging = dividerHandleState == .drag
        dividerHairline.backgroundColor = (dragging ? CorralAestheticTokens.dividerHairlineDrag : CorralAestheticTokens.dividerHairline).cgColor
        dividerGrip.backgroundColor = (dragging ? CorralAestheticTokens.dividerGripDrag : CorralAestheticTokens.dividerGrip).cgColor
        var glow = CorralAestheticTokens.dividerGlowDrag
        if !dragging { glow.opacity = 0 }
        dividerGrip.apply(glow)
    }

    private func updateDividerHandle() {
        let state: DividerHandleState = drag != nil ? .drag : activeDividerPath != nil ? .hover : .hidden
        let previous = dividerHandleState
        let previousGrip = dividerGrip.presentation()?.bounds ?? dividerGrip.bounds
        dividerHandleState = state
        layoutDividerHandle()
        guard state != previous else { return }
        let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
        let (duration, timing): (CFTimeInterval, CAMediaTimingFunction) = switch (previous, state) {
        case _ where reduceMotion: (0.15, CAMediaTimingFunction(name: .linear))
        case (_, .drag): (0.22, CAMediaTimingFunction(controlPoints: 0.18, 0.89, 0.32, 1.12))
        case (.drag, _): (0.2, CAMediaTimingFunction(controlPoints: 0.16, 1, 0.3, 1))
        default: (0.15, CAMediaTimingFunction(name: .easeOut))
        }
        CATransaction.begin()
        CATransaction.setAnimationDuration(duration)
        CATransaction.setAnimationTimingFunction(timing)
        styleDividerHandle()
        // Geometry snaps; only the grip's length grows or shrinks between hover and drag.
        if !reduceMotion, previous != .hidden, state != .hidden, previousGrip.size != dividerGrip.bounds.size {
            let grow = CABasicAnimation(keyPath: "bounds")
            grow.fromValue = NSValue(rect: previousGrip)
            grow.toValue = NSValue(rect: dividerGrip.bounds)
            grow.duration = duration
            grow.timingFunction = timing
            dividerGrip.add(grow, forKey: "length")
        }
        CATransaction.commit()
    }

    private func makeCloseButton(for sessionID: SessionID) -> NSButton {
        let button = NSButton(title: "", target: self, action: #selector(closePane(_:)))
        button.isBordered = false
        button.image = CorralLegacyIcon.image(.close, size: 12)
        button.imagePosition = .imageOnly
        button.contentTintColor = CorralAestheticTokens.textMuted
        button.wantsLayer = true
        button.layer?.cornerRadius = 11
        button.toolTip = "关闭窗格"
        button.setAccessibilityLabel("关闭窗格")
        button.setAccessibilityIdentifier("corral.pane.close")
        addSubview(button)
        closeButtons[sessionID] = button
        return button
    }

    @objc private func closePane(_ sender: NSButton) {
        guard let id = closeButtons.first(where: { $0.value === sender })?.key else { return }
        onClosePane?(id)
    }

    public override func hitTest(_ point: NSPoint) -> NSView? {
        guard !isHidden, let superview else { return nil }
        let local = convert(point, from: superview)
        if let button = closeButtons.values.first(where: { $0.alphaValue > 0 && $0.frame.contains(local) }) { return button }
        if divider(at: local) != nil { return self }
        return nil
    }

    public override func mouseDown(with event: NSEvent) {
        let point = convert(event.locationInWindow, from: nil)
        if let divider = divider(at: point) {
            drag = DividerDrag(divider: divider, origin: point, bounds: bounds)
            activeDividerPath = divider.path
            updateDividerHandle()
        } else if let pane = pane(at: point), pane.sessionID != focusedSessionID {
            onFocusPane?(pane.sessionID)
        }
    }

    public override func mouseDragged(with event: NSEvent) { dragDivider(to: convert(event.locationInWindow, from: nil)) }

    public override func mouseUp(with event: NSEvent) {
        guard drag != nil else { return }
        let point = convert(event.locationInWindow, from: nil)
        dragDivider(to: point)
        endDrag(committing: true, pointer: point)
    }

    private func dragDivider(to point: CGPoint) {
        guard var drag, let root else { return }
        let delta = drag.divider.direction == .horizontal ? point.x - drag.origin.x : point.y - drag.origin.y
        drag.ratio = SplitLayout.ratio(dragging: drag.divider, by: delta)
        self.drag = drag
        let preview = drag.ratio.flatMap { root.settingRatio($0, at: drag.divider.path) }
        guard preview != previewRoot else { return }
        previewRoot = preview
        refresh()
        onLayoutPreview?(preview)
    }

    /// A release that stays in the gap returns the handle to hover; any other end fades it out.
    private func endDrag(committing: Bool, pointer: CGPoint? = nil) {
        guard let drag else { return }
        self.drag = nil
        activeDividerPath = nil
        if committing, let ratio = drag.ratio, let committed = previewRoot {
            root = committed
            previewRoot = nil
            refresh()
            onRatioChange?(drag.divider.path, ratio)
        } else {
            let hadPreview = previewRoot != nil
            previewRoot = nil
            refresh()
            if hadPreview { onLayoutPreview?(nil) }
        }
        activeDividerPath = pointer.flatMap { divider(at: $0)?.path }
        updateDividerHandle()
    }

    /// Accessibility splitter value: the first child's extent in points.
    fileprivate func setFirstExtent(_ extent: CGFloat, of divider: SplitLayout.Divider) {
        guard drag == nil, let ratio = SplitLayout.ratio(dragging: divider, by: extent - divider.firstExtent),
              let updated = root?.settingRatio(ratio, at: divider.path) else { return }
        root = updated
        refresh()
        onRatioChange?(divider.path, ratio)
    }

    public override func resetCursorRects() {
        for divider in projection.dividers {
            addCursorRect(divider.frame, cursor: divider.direction == .horizontal ? .resizeLeftRight : .resizeUpDown)
        }
    }

    public override func updateTrackingAreas() {
        super.updateTrackingAreas()
        trackingAreas.forEach(removeTrackingArea)
        addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self, userInfo: nil))
    }

    public override func mouseMoved(with event: NSEvent) { hover(at: convert(event.locationInWindow, from: nil)) }
    public override func mouseExited(with event: NSEvent) { hover(at: nil) }

    private func hover(at point: CGPoint?) {
        hoveredPane = point.flatMap { self.pane(at: $0)?.sessionID }
        for (id, button) in closeButtons {
            let underPointer = point.map(button.frame.contains) ?? false
            button.alphaValue = id == hoveredPane ? 1 : 0
            button.layer?.backgroundColor = underPointer ? CorralAestheticTokens.hover.cgColor : nil
            button.contentTintColor = underPointer ? CorralAestheticTokens.text : CorralAestheticTokens.textMuted
        }
        guard drag == nil else { return }
        activeDividerPath = point.flatMap { divider(at: $0)?.path }
        updateDividerHandle()
    }

    public override func accessibilityChildren() -> [Any]? { (super.accessibilityChildren() ?? []) + dividerElements }

    private func divider(at point: CGPoint) -> SplitLayout.Divider? { projection.dividers.first { $0.frame.contains(point) } }
    private func pane(at point: CGPoint) -> SplitLayout.Pane? { projection.panes.first { $0.frame.contains(point) } }
}

/// Exposes each divider as an AX splitter so headless automation can resize panes without synthesizing input.
@MainActor
private final class SplitDividerAccessibilityElement: NSAccessibilityElement {
    let divider: SplitLayout.Divider
    weak var owner: SplitWorkspaceView?

    init(divider: SplitLayout.Divider, owner: SplitWorkspaceView) {
        self.divider = divider
        self.owner = owner
        super.init()
        setAccessibilityRole(.splitter)
        setAccessibilityIdentifier("corral.split.divider")
        setAccessibilityOrientation(divider.direction == .horizontal ? .vertical : .horizontal)
        setAccessibilityParent(owner)
        setAccessibilityFrameInParentSpace(divider.frame)
    }

    override func accessibilityValue() -> Any? { NSNumber(value: Double(divider.firstExtent)) }
    override func setAccessibilityValue(_ value: Any?) {
        guard let value = value as? NSNumber else { return }
        owner?.setFirstExtent(CGFloat(value.doubleValue), of: divider)
    }
    override func isAccessibilitySelectorAllowed(_ selector: Selector) -> Bool { true }
}
