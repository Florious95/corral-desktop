import AppKit

/// A borderless 28×27 chrome icon control with a rounded hover plate. `isLatched` holds the plate while the overlay the
/// control opened is out, so the control reads as the source of the floating sidebar.
@MainActor
public final class CorralChromeIconButton: NSButton {
    var onHoverChanged: ((Bool) -> Void)?
    public private(set) var isHovered = false
    public var isLatched = false { didSet { if isLatched != oldValue { refreshPlate() } } }
    public var showsPlate: Bool { isHovered || isLatched || isHighlighted }
    private var hoverArea: NSTrackingArea?

    public override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        title = ""; isBordered = false; imagePosition = .imageOnly; imageScaling = .scaleProportionallyDown
        wantsLayer = true; layer?.cornerRadius = 6
        refreshTheme()
    }
    public required init?(coder: NSCoder) { fatalError("CorralChromeIconButton is created programmatically") }

    public func refreshTheme() { contentTintColor = CorralAestheticTokens.icon; refreshPlate() }
    private func refreshPlate() { layer?.backgroundColor = showsPlate ? CorralAestheticTokens.hover.cgColor : nil }
    private func setHovered(_ hovered: Bool) {
        guard hovered != isHovered else { return }
        isHovered = hovered
        refreshPlate()
        onHoverChanged?(hovered)
    }
    public override func highlight(_ flag: Bool) { super.highlight(flag); refreshPlate() }
    public override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let hoverArea { removeTrackingArea(hoverArea) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self, userInfo: nil)
        addTrackingArea(area)
        hoverArea = area
    }
    public override func mouseEntered(with event: NSEvent) { setHovered(true) }
    public override func mouseExited(with event: NSEvent) { setHovered(false) }
    /// A hidden control gets no exit; it must not come back hovered.
    public override func viewDidHide() { super.viewDidHide(); setHovered(false) }
}

/// Hover-to-float for the collapsed sidebar. Resting on the expand control floats the columns over the stage; they stay
/// while the pointer is anywhere in the control, the bridge below it, the columns or the gutter between them. Leaving
/// starts a short grace, so a slip across a gap or past an edge never flickers. A menu, dialog, hosts card, sheet,
/// modal, edit or press holds it open and cancels any close in flight. Tracking-area events only say when to look:
/// nothing closes without asking where the cursor is at that moment, so an exit seen during a lock never acts later.
@MainActor
final class CorralSidebarHoverController: NSResponder {
    /// Resting this long on the control floats the columns; sweeping across it toward the Tabs does not.
    static let openDelay: TimeInterval = 0.12
    /// Out of the region this long puts them away.
    static let closeGrace: TimeInterval = 0.25
    private unowned let workspace: CorralWorkspaceView
    private var controlHovered = false
    private var pointer: NSPoint?
    private var pendingOpen: DispatchWorkItem?
    private var pendingClose: DispatchWorkItem?
    /// While floating, looks every grace for a lock that has just ended.
    private var heartbeat: DispatchWorkItem?
    private var lockWasActive = false
    private var regionAreas: [NSTrackingArea] = []
    private var menuIsTracking = false
    /// The real cursor, read before any close and when a lock ends.
    var cursorLocation: () -> NSPoint?

    init(workspace: CorralWorkspaceView) {
        self.workspace = workspace
        cursorLocation = { [weak workspace] in workspace?.window?.mouseLocationOutsideOfEventStream }
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(menuBegan), name: NSMenu.didBeginTrackingNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(menuEnded), name: NSMenu.didEndTrackingNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(lockEnded), name: .corralTransientDidDismiss, object: nil)
    }
    required init?(coder: NSCoder) { fatalError("CorralSidebarHoverController is created programmatically") }

    var isBusy: Bool { menuIsTracking || workspace.sidebarOverlayIsBusy }

    func controlHoverChanged(_ hovered: Bool) {
        controlHovered = hovered
        pendingOpen?.cancel(); pendingOpen = nil
        guard workspace.isSidebarCollapsed else { return }
        if workspace.isSidebarFloating {
            if hovered { cancelClose() }
            return
        }
        guard hovered else { return }
        // Under a dialog, a menu or a press the control is covered or busy: hovering it floats nothing.
        pendingOpen = schedule(Self.openDelay) { [weak self] in
            guard let self, self.controlHovered, self.workspace.isSidebarCollapsed, !self.isBusy else { return }
            self.workspace.setSidebarFloating(true)
        }
    }

    override func mouseEntered(with event: NSEvent) { pointerMoved(to: event.locationInWindow) }
    override func mouseExited(with event: NSEvent) { pointerMoved(to: event.locationInWindow) }

    /// The region's tracking areas follow the floating columns; none exist while docked or collapsed.
    func refresh() {
        if !workspace.isSidebarFloating {
            cancelClose()
            heartbeat?.cancel(); heartbeat = nil
            lockWasActive = false
        } else if heartbeat == nil {
            beat()
        }
        let rects = workspace.isSidebarFloating ? workspace.sidebarHoverRegion.filter { !$0.isEmpty }.map { workspace.convert($0, from: nil) } : []
        guard rects != regionAreas.map(\.rect) else { return }
        regionAreas.forEach(workspace.removeTrackingArea)
        // A drag begun in the columns still reports where it goes; the control's own area stays quiet during drags,
        // so a Tab dragged across it floats nothing.
        regionAreas = rects.map { NSTrackingArea(rect: $0, options: [.mouseEnteredAndExited, .activeAlways, .enabledDuringMouseDrag], owner: self, userInfo: nil) }
        regionAreas.forEach(workspace.addTrackingArea)
    }

    /// Docking or collapsing ends any preview in progress.
    func reset() {
        pendingOpen?.cancel(); pendingOpen = nil
        cancelClose()
        refresh()
    }

    private func pointerMoved(to point: NSPoint) {
        pointer = point
        guard workspace.isSidebarFloating else { return }
        if regionContains(point) {
            cancelClose()
        } else if isBusy {
            // The lock holds the columns; when it ends they look again where the cursor is.
            cancelClose()
            lockWasActive = true
        } else if pendingClose == nil {
            scheduleClose()
        }
    }

    private func regionContains(_ point: NSPoint) -> Bool { workspace.sidebarHoverRegion.contains { $0.contains(point) } }

    private func scheduleClose() {
        pendingClose = schedule(Self.closeGrace) { [weak self] in
            self?.pendingClose = nil
            self?.closeIfAway()
        }
    }

    /// The only way the columns go: never during a lock, and only if the cursor is away from the region right now.
    private func closeIfAway() {
        guard workspace.isSidebarFloating else { return }
        if isBusy { lockWasActive = true; return }
        if let cursor = cursorLocation() { pointer = cursor }
        guard !(pointer.map(regionContains) ?? false) else { return }
        workspace.setSidebarFloating(false)
    }

    /// A lock may have ended (a dialog or card went, a menu closed, or a beat found it over): where is the cursor now?
    /// Over the region the columns stay; away from it the grace starts from here.
    @objc private func lockEnded() {
        guard workspace.isSidebarFloating, !isBusy else { return }
        lockWasActive = false
        if let cursor = cursorLocation() { pointerMoved(to: cursor) }
    }

    /// Catches the ends that send no word, such as a press released or a modal finished.
    private func beat() {
        heartbeat = schedule(Self.closeGrace) { [weak self] in
            guard let self else { return }
            self.heartbeat = nil
            guard self.workspace.isSidebarFloating else { return }
            if self.isBusy {
                self.cancelClose()
                self.lockWasActive = true
            } else if self.lockWasActive {
                self.lockEnded()
            }
            self.beat()
        }
    }

    private func cancelClose() { pendingClose?.cancel(); pendingClose = nil }

    /// Main-queue work also runs while a menu tracks or a modal runs, so the grace keeps counting there.
    private func schedule(_ delay: TimeInterval, _ action: @escaping @MainActor () -> Void) -> DispatchWorkItem {
        let work = DispatchWorkItem { MainActor.assumeIsolated { action() } }
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
        return work
    }

    @objc private func menuBegan() { menuIsTracking = true }
    /// Its tracking may have swallowed the moves that matter.
    @objc private func menuEnded() {
        menuIsTracking = false
        lockWasActive = true
        lockEnded()
    }
}
