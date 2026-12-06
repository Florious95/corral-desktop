import AppKit
import CoreText
import CorralContracts
import CorralMetalTerminal
import CorralUI
@preconcurrency import SwiftTerm

@MainActor
final class CorralNativeTerminalView: TerminalView, NSTextContent {
    static let defaultForegroundColor = NSColor(srgbRed: 213.0 / 255, green: 220.0 / 255, blue: 230.0 / 255, alpha: 1)
    static let defaultBackgroundColor = NSColor(srgbRed: 16.0 / 255, green: 17.0 / 255, blue: 21.0 / 255, alpha: 1)
    static let lightForegroundColor = NSColor(srgbRed: 58.0 / 255, green: 56.0 / 255, blue: 53.0 / 255, alpha: 1)
    static let lightBackgroundColor = NSColor(srgbRed: 251.0 / 255, green: 250.0 / 255, blue: 248.0 / 255, alpha: 1)
    /// The light card CLIs paint behind dispatched messages, drawn dark on the dark stage only.
    static let darkCardBackgrounds: [Attribute.Color: Attribute.Color] = [
        .trueColor(red: 244, green: 244, blue: 240): .trueColor(red: 40, green: 47, blue: 57)
    ]
    /// Pi's cc-dark message and tool cards, drawn as their cc-light pairs on the light stage only.
    /// cc-dark paints user messages and successful tools the same #1E1E2E, so both take the user-message pair.
    static let lightCardBackgrounds: [Attribute.Color: Attribute.Color] = [
        .trueColor(red: 30, green: 30, blue: 46): .trueColor(red: 240, green: 238, blue: 244),
        .trueColor(red: 27, green: 25, blue: 36): .trueColor(red: 241, green: 243, blue: 249),
        .trueColor(red: 42, green: 27, blue: 34): .trueColor(red: 252, green: 239, blue: 241),
        .trueColor(red: 33, green: 28, blue: 48): .trueColor(red: 244, green: 239, blue: 250)
    ]

    /// U+F418 (Pi's footer branch icon), registered for this process only; its outline is centred on monospace digits.
    private static let symbolFontDescriptor: NSFontDescriptor? = {
        // App bundles must use their own asset, not SwiftPM's build-path fallback.
        let bundle = Bundle.main.bundleURL.pathExtension == "app" ? Bundle.main : Bundle.module
        guard let url = bundle.url(forResource: "CorralTerminalSymbols", withExtension: "ttf", subdirectory: "Fonts"),
              CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil) else { return nil }
        return NSFontDescriptor(fontAttributes: [.name: "CorralTerminalGitBranchSymbols-Regular"])
    }()

    private static func withSymbolFallback(_ font: NSFont) -> NSFont {
        guard let symbolFontDescriptor else { return font }
        let cascade = font.fontDescriptor.object(forKey: .cascadeList) as? [NSFontDescriptor]
            ?? CTFontCopyDefaultCascadeListForLanguages(font as CTFont, nil) as? [NSFontDescriptor] ?? []
        let descriptor = CTFontDescriptorCreateWithAttributes([kCTFontCascadeListAttribute: [symbolFontDescriptor] + cascade] as CFDictionary)
        return CTFontCreateCopyWithAttributes(font as CTFont, font.pointSize, nil, descriptor) as NSFont
    }

    private let pasteboard: NSPasteboard
    nonisolated var contentType: NSTextContentType? {
        get { nil }
        set {}
    }
    private var inputEnabled = true
    var onFocus: (() -> Void)?
    var onDiscardedAutomaticReply: ((Int) -> Void)?
    var workspaceContextMenuActions: (() -> CorralTerminalContextMenu.WorkspaceActions?)?

    private var terminalScroller: NSScroller? { subviews.compactMap { $0 as? NSScroller }.first }
    private var terminalScrollerWidth: CGFloat { NSScroller.scrollerWidth(for: .regular, scrollerStyle: scrollerStyle) }

    var terminalCellMetrics: (width: CGFloat, height: CGFloat)? {
        let terminal = getTerminal()
        guard terminal.cols > 0, terminal.rows > 0 else { return nil }
        let reservedWidth = terminalScroller?.isHidden == true ? 0 : terminalScrollerWidth
        let optimalSize = getOptimalFrameSize()
        return (
            max(1, (optimalSize.width - reservedWidth) / CGFloat(terminal.cols)),
            max(1, optimalSize.height / CGFloat(terminal.rows))
        )
    }

    func bottomAlignedFrame(in viewport: CGRect) -> CGRect {
        guard let metrics = terminalCellMetrics, viewport.height >= metrics.height else { return viewport }
        let remainder = viewport.height.truncatingRemainder(dividingBy: metrics.height)
        // The stage is flipped: move the complete rows down, leaving the fractional row above them.
        return CGRect(x: viewport.minX, y: viewport.minY + remainder,
                      width: viewport.width, height: viewport.height - remainder)
    }

    /// A PTY grid another device (a phone) owns. The desktop keeps it exactly instead of fitting
    /// its pane, so the remote layout is never reflowed into wrapped, misaligned rows.
    var pinnedGrid: GridSize? {
        didSet {
            automaticallyResizesTerminal = pinnedGrid == nil
            if pinnedGrid != oldValue { superview?.needsLayout = true }
        }
    }
    /// The pane a pinned grid overflows, in the stage's coordinates; nothing outside it is shown or hit.
    private var overflowClip: CGRect?

    /// A pinned grid hangs from the pane's bottom-left corner, where Agent CLIs keep their input and
    /// status lines. What does not fit is clipped above and to the right, never reflowed.
    func anchoredFrame(in viewport: CGRect) -> CGRect {
        guard let grid = pinnedGrid, let metrics = terminalCellMetrics else { return bottomAlignedFrame(in: viewport) }
        // Half a spare cell keeps every floor()-based fit on exactly `grid.columns`.
        let size = CGSize(width: (CGFloat(grid.columns) + 0.5) * metrics.width, height: CGFloat(grid.rows) * metrics.height)
        return CGRect(x: viewport.minX, y: viewport.maxY - size.height, width: size.width, height: size.height)
    }

    func place(in viewport: CGRect) {
        frame = anchoredFrame(in: viewport)
        overflowClip = viewport.contains(frame) ? nil : viewport
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if let overflowClip {
            let mask = layer?.mask ?? CALayer()
            mask.backgroundColor = NSColor.black.cgColor
            mask.frame = convert(overflowClip.intersection(frame), from: superview)
            layer?.mask = mask
        } else {
            layer?.mask = nil
        }
        CATransaction.commit()
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        if let overflowClip, !overflowClip.contains(point) { return nil }
        return super.hitTest(point)
    }

    override init(frame: CGRect) {
        pasteboard = .general
        super.init(frame: frame)
        installDarkColors()
    }

    init(frame: CGRect, pasteboard: NSPasteboard) {
        self.pasteboard = pasteboard
        super.init(frame: frame)
        installDarkColors()
    }

    required init?(coder: NSCoder) {
        pasteboard = .general
        super.init(coder: coder)
        installDarkColors()
    }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

    private var hasDeferredOutput = false

    private var canDisplayOutput: Bool {
        guard !isHiddenOrHasHiddenAncestor else { return false }
        guard let window else { return true } // Detached views also support offscreen rendering.
        return !window.isMiniaturized && window.occlusionState.contains(.visible)
    }

    override func viewWillMove(toWindow newWindow: NSWindow?) {
        if let window {
            NotificationCenter.default.removeObserver(self, name: NSWindow.didChangeOcclusionStateNotification, object: window)
        }
        super.viewWillMove(toWindow: newWindow)
        if let newWindow {
            NotificationCenter.default.addObserver(self, selector: #selector(windowOcclusionChanged(_:)),
                                                  name: NSWindow.didChangeOcclusionStateNotification, object: newWindow)
        }
    }

    override func viewDidUnhide() {
        super.viewDidUnhide()
        refreshDeferredOutput()
    }

    @objc private func windowOcclusionChanged(_ notification: Notification) {
        refreshDeferredOutput()
    }

    private func refreshDeferredOutput() {
        guard hasDeferredOutput, canDisplayOutput else { return }
        hasDeferredOutput = false
        // Reconcile search, cursor and pending paint once on reveal, even without a new PTY byte.
        getTerminal().updateFullScreen()
        feed(byteArray: [])
        needsDisplay = true
    }

    override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        onFocus?()
        super.mouseDown(with: event)
    }

    func setTerminalFont(family: String, size: Int) {
        let pointSize = CGFloat(size)
        let preferred = family.split(separator: ",").lazy.compactMap { candidate in
            NSFont(name: String(candidate).trimmingCharacters(in: CharacterSet(charactersIn: " \"'\t")), size: pointSize)
        }.first ?? NSFont.monospacedSystemFont(ofSize: pointSize, weight: .regular)
        let resolved = Self.withSymbolFallback(preferred)
        if font != resolved {
            let previousGrid = (terminal.cols, terminal.rows)
            let delegate = terminalDelegate
            let scroller = terminalScroller
            let wasHidden = scroller?.isHidden ?? false
            scroller?.isHidden = true
            terminalDelegate = nil
            font = resolved
            scroller?.isHidden = wasHidden
            terminalDelegate = delegate
            fitTerminalGrid(to: frame.size)
            superview?.needsLayout = true
            notifyGridChange(from: previousGrid, delegate: delegate)
        }
    }

    private func installDarkColors() {
        font = Self.withSymbolFallback(font)
        applyTerminalTheme(isDark: true)
    }

    override func setFrameSize(_ newSize: NSSize) {
        guard terminal != nil else { super.setFrameSize(newSize); return }
        if pinnedGrid != nil {
            super.setFrameSize(newSize)
            fitTerminalGrid(to: newSize)
            return
        }
        let previousGrid = (terminal.cols, terminal.rows)
        let delegate = terminalDelegate
        let scroller = terminalScroller
        let wasHidden = scroller?.isHidden ?? false
        let exactColumnFit = terminalCellMetrics.map { metrics in
            let columns = floor(newSize.width / metrics.width)
            return newSize.width - columns * metrics.width <= CGFloat.ulpOfOne * newSize.width
        } ?? false

        scroller?.isHidden = true
        if exactColumnFit { terminalDelegate = nil }
        super.setFrameSize(newSize)
        scroller?.isHidden = wasHidden
        terminalDelegate = delegate
        if exactColumnFit {
            fitTerminalGrid(to: newSize)
            notifyGridChange(from: previousGrid, delegate: delegate)
        } else {
            updateScrollerWidth(for: newSize)
        }
    }

    private func fitTerminalGrid(to size: NSSize) {
        guard size.width > 0, size.height > 0, let metrics = terminalCellMetrics else { return }
        let fullColumns = max(1, Int((size.width / metrics.width).rounded(.down)))
        let remainder = size.width - CGFloat(fullColumns) * metrics.width
        var columns = remainder <= CGFloat.ulpOfOne * size.width ? max(1, fullColumns - 1) : fullColumns
        var rows = max(1, Int((size.height / metrics.height).rounded(.down)))
        if let pinnedGrid { (columns, rows) = (pinnedGrid.columns, pinnedGrid.rows) }
        let trailingGutter = max(0, size.width - CGFloat(columns) * metrics.width)

        if terminal.cols != columns || terminal.rows != rows {
            selection.active = false
            let delegate = terminalDelegate
            terminalDelegate = nil
            getTerminal().resize(cols: columns, rows: rows)
            terminalDelegate = delegate
        }
        updateScrollerWidth(for: size, gutter: trailingGutter)
        needsDisplay = true
    }

    private func updateScrollerWidth(for size: NSSize, gutter explicitGutter: CGFloat? = nil) {
        guard let scroller = terminalScroller else { return }
        let gutter = explicitGutter ?? terminalCellMetrics.map {
            max(0, size.width - CGFloat(terminal.cols) * $0.width)
        } ?? 0
        scroller.constraints.first(where: { $0.firstAttribute == .width })?.constant = gutter
    }

    private func notifyGridChange(from previousGrid: (Int, Int), delegate: TerminalViewDelegate?) {
        let terminal = getTerminal()
        guard terminal.cols != previousGrid.0 || terminal.rows != previousGrid.1 else { return }
        delegate?.sizeChanged(source: self, newCols: terminal.cols, newRows: terminal.rows)
    }

    func applyTerminalTheme(isDark: Bool) {
        getTerminal().ansi256PaletteStrategy = .xterm
        // Dark-themed CLIs keep painting text white (Claude Code: 38;5;231) on the light stage;
        // raise only such foregrounds, never their backgrounds or the light palette itself.
        minimumContrastRatio = isDark ? 1 : 4.5
        // Applied while drawing, so cards already on screen follow a theme switch in either direction;
        // their text is then raised against the card actually drawn.
        backgroundColorMap = isDark ? Self.darkCardBackgrounds : Self.lightCardBackgrounds
        installColors(isDark ? CorralTerminalPalette.darkANSI16 : CorralTerminalPalette.lightANSI16)
        setTerminalColors(
            foreground: isDark ? Self.defaultForegroundColor : Self.lightForegroundColor,
            background: isDark ? Self.defaultBackgroundColor : Self.lightBackgroundColor
        )
    }

    func setTerminalColors(foreground: NSColor, background: NSColor) {
        if let color = Self.swiftTermColor(foreground) { getTerminal().foregroundColor = color }
        if let color = Self.swiftTermColor(background) { getTerminal().backgroundColor = color }
        needsDisplay = true
    }

    func replaceSnapshot(_ bytes: Data) {
        getTerminal().resetToInitialState()
        feedRemoteANSI(Self.normalizeSnapshotLineEndings(bytes)[...])
    }

    func feedRemoteANSI(_ bytes: ArraySlice<UInt8>) {
        // Hidden permanent Tabs still parse every byte in order. TerminalView.feed
        // also schedules per-view blink scans/paints; that work belongs only to
        // visible panes and can otherwise starve the shared event consumer.
        if canDisplayOutput { feed(byteArray: bytes) }
        else {
            hasDeferredOutput = true
            getTerminal().feed(buffer: bytes)
        }
        getTerminal().collectUnusedCellResources(afterFeeding: bytes.count)
    }

    private static func normalizeSnapshotLineEndings(_ data: Data) -> [UInt8] {
        var bytes: [UInt8] = []
        bytes.reserveCapacity(data.count)
        var previous: UInt8?
        for byte in data {
            if byte == 0x0A, previous != 0x0D { bytes.append(0x0D) }
            bytes.append(byte)
            previous = byte
        }
        return bytes
    }

    private static func swiftTermColor(_ source: NSColor) -> Color? {
        guard let color = source.usingColorSpace(.deviceRGB) else { return nil }
        func component(_ value: CGFloat) -> UInt16 {
            UInt16(min(255, max(0, Int((value * 255).rounded()))))
        }
        return Color(red8: component(color.redComponent), green8: component(color.greenComponent), blue8: component(color.blueComponent))
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        refreshDeferredOutput()
        updateBackingScale()
        if let window = window as? CorralWindow {
            window.onTerminalKeyDown = { [weak window] event in
                guard let window, event.window === window,
                      let view = window.firstResponder as? CorralNativeTerminalView,
                      view.inputEnabled else { return false }
                return view.handleControlVPaste(event: event)
            }
        }
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        updateBackingScale()
    }

    private func updateBackingScale() {
        guard let window else { return }
        layer?.contentsScale = window.backingScaleFactor
        // SwiftTerm snaps cell metrics in its font setter using the current window scale.
        let currentFont = font
        let previousGrid = (terminal.cols, terminal.rows)
        let delegate = terminalDelegate
        let scroller = terminalScroller
        let wasHidden = scroller?.isHidden ?? false
        scroller?.isHidden = true
        terminalDelegate = nil
        font = currentFont
        scroller?.isHidden = wasHidden
        terminalDelegate = delegate
        fitTerminalGrid(to: frame.size)
        superview?.needsLayout = true
        notifyGridChange(from: previousGrid, delegate: delegate)
        needsDisplay = true
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        guard event.window === window, window?.firstResponder === self else {
            return super.performKeyEquivalent(with: event)
        }
        if Self.isCommandVPaste(event) {
            handleCommandVPaste()
            return true
        }
        if Self.isCommandCCopy(event) {
            copy(self)
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    override func keyDown(with event: NSEvent) {
        let modifiers = event.modifierFlags.intersection([.control, .command, .option])
        let isCKey = event.keyCode == 8 || event.charactersIgnoringModifiers?.lowercased() == "c"
        if modifiers == .control, isCKey, selection.active, selection.hasSelectionRange {
            copy(self)
            return
        }
        super.keyDown(with: event)
    }

    override func copy(_ sender: Any) {
        let text = selection.getSelectedText()
        pasteboard.clearContents()
        pasteboard.setString(text, forType: .string)
    }

    override func interpretKeyEvents(_ eventArray: [NSEvent]) {
        guard eventArray.contains(where: Self.isCommandVPaste) else {
            super.interpretKeyEvents(eventArray)
            return
        }
        handleCommandVPaste()
    }

    override func paste(_ sender: Any) {
        handleCommandVPaste()
    }

    override func menu(for event: NSEvent) -> NSMenu? {
        workspaceContextMenuActions?().map(CorralTerminalContextMenu.init)
    }

    /// Shown as a plain pop-up: macOS appends AutoFill and other system items only to context menus.
    override func rightMouseDown(with event: NSEvent) {
        guard let menu = menu(for: event) else { return super.rightMouseDown(with: event) }
        menu.popUp(positioning: nil, at: convert(event.locationInWindow, from: nil), in: self)
    }

    private(set) var isSendingEngineReport = false

    override func send(source: Terminal, data: ArraySlice<UInt8>) {
        let isMouseReport = SwiftTermVTReplyFilter.isMouseReport(data)
        guard isMouseReport || !SwiftTermVTReplyFilter.isAutomaticResponse(data) else {
            onDiscardedAutomaticReply?(data.count)
            return
        }
        // User text/paste bypasses this engine callback. Literal ESC text must
        // never be classified as a physical position and deduplicated.
        isSendingEngineReport = true
        defer { isSendingEngineReport = false }
        terminalDelegate?.send(source: self, data: data)
    }

    /// Ctrl+V belongs to the terminal responder, alongside ordinary keyboard input.
    func handleControlVPaste(event: NSEvent) -> Bool {
        let modifiers = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        let isVKey = event.keyCode == 9 || event.charactersIgnoringModifiers?.lowercased() == "v"
        guard isVKey, modifiers.contains(.control), !modifiers.contains(.command) else { return false }
        _ = pasteFromClipboard(trigger: .controlV)
        return true
    }

    func setInputEnabled(_ enabled: Bool) { inputEnabled = enabled }

    private func handleCommandVPaste() {
        if !pasteFromClipboard(trigger: .commandV) { super.paste(self) }
    }

    private static func isCommandVPaste(_ event: NSEvent) -> Bool {
        let modifiers = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        let isVKey = event.keyCode == 9 || event.charactersIgnoringModifiers?.lowercased() == "v"
        return isVKey && modifiers.contains(.command) && !modifiers.contains(.control)
    }

    private static func isCommandCCopy(_ event: NSEvent) -> Bool {
        let modifiers = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        let isCKey = event.keyCode == 8 || event.charactersIgnoringModifiers?.lowercased() == "c"
        return isCKey && modifiers.contains(.command) && !modifiers.contains(.control)
    }

    @discardableResult
    private func pasteFromClipboard(trigger: TerminalClipboardPasteTrigger) -> Bool {
        TerminalClipboardPasteHandler.handle(pasteboard: pasteboard, trigger: trigger) { [weak self] userBytes in
            guard let self else { return }
            var payload: [UInt8] = []
            if getTerminal().bracketedPasteMode {
                payload.append(contentsOf: [0x1b, 0x5b, 0x32, 0x30, 0x30, 0x7e])
            }
            payload.append(contentsOf: userBytes)
            if getTerminal().bracketedPasteMode {
                payload.append(contentsOf: [0x1b, 0x5b, 0x32, 0x30, 0x31, 0x7e])
            }
            send(data: payload[...])
        }
    }
}

private enum SwiftTermVTReplyFilter {
    static func isMouseReport(_ data: ArraySlice<UInt8>) -> Bool {
        let bytes = Array(data)
        return bytes.starts(with: [0x1b, 0x5b, 0x3c]) || bytes.starts(with: [0x1b, 0x5b, 0x4d])
    }

    static func isAutomaticResponse(_ data: ArraySlice<UInt8>) -> Bool {
        let bytes = Array(data)
        guard bytes.count >= 2, bytes[0] == 0x1b else { return false }
        if bytes[1] == 0x5d || bytes[1] == 0x50 { return true }
        guard bytes.count >= 3, bytes[1] == 0x5b else { return false }
        let final = bytes[bytes.count - 1]
        guard [0x6e, 0x63, 0x79, 0x74, 0x49, 0x4f, 0x52].contains(final) else { return false }
        return bytes[2..<(bytes.count - 1)].allSatisfy {
            ($0 >= 0x30 && $0 <= 0x39) || [0x3b, 0x3f, 0x3e, 0x24].contains($0)
        }
    }
}
