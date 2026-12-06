import AppKit
import CorralContracts
import CorralServices
@testable import CorralUI
import XCTest

/// A collapsed sidebar floats over the stage while the pointer rests on the expand control and stays across the
/// control, the bridge below it, the columns and the gutter between them; the stage never moves or resizes.
/// Pointer moves are app-local: each crossing of a tracking area on the workspace or a chrome control gets the
/// enter/exit AppKit would send, with the region and the timing left to the product.
@MainActor
final class SidebarHoverFloatTests: XCTestCase {
    func testToggleControlsShowAHoverPlateOnlyWhileHovered() throws {
        let (workspace, window, _) = try makeWorkspace()
        defer { window.close() }
        let collapse = workspace.titleBar.collapseButton
        XCTAssertFalse(collapse.showsPlate)
        XCTAssertNil(collapse.layer?.backgroundColor, "no plate at rest")
        move(to: center(of: collapse), in: workspace)
        XCTAssertTrue(collapse.isHovered && collapse.showsPlate, "the docked collapse control lights on hover")
        XCTAssertEqual(collapse.layer?.backgroundColor, CorralAestheticTokens.hover.cgColor)
        XCTAssertEqual(collapse.layer?.cornerRadius, 6)
        move(to: center(of: workspace.stageContainer), in: workspace)
        XCTAssertFalse(collapse.showsPlate, "and goes dark when the pointer leaves")
        XCTAssertNil(collapse.layer?.backgroundColor)

        try click(collapse, in: window)
        settle(window)
        let expand = workspace.tabBar.expandSidebarButton
        XCTAssertFalse(expand.showsPlate, "the expand control is not born hovered")
        move(to: center(of: expand), in: workspace)
        XCTAssertTrue(expand.showsPlate, "the collapsed expand control lights on hover")
        workspace.setTheme(.light)
        XCTAssertEqual(expand.layer?.backgroundColor, CorralAestheticTokens.hover.cgColor, "the plate follows the theme")
        workspace.setTheme(.dark)
        XCTAssertEqual(expand.layer?.backgroundColor, CorralAestheticTokens.hover.cgColor)
    }

    func testRestingOnTheExpandControlFloatsBothColumnsWithoutMovingTheStage() throws {
        let (workspace, window, content) = try makeWorkspace()
        defer { window.close() }
        populate(workspace.sidebar)
        workspace.setSidebarLayout(.twoColumn)
        try click(workspace.titleBar.collapseButton, in: window)
        settle(window)
        let stage = windowRect(of: workspace.stageContainer), tabBar = windowRect(of: workspace.tabBar), pane = windowRect(of: content)
        XCTAssertEqual(stage.minX, 6, accuracy: 0.01, "collapsed, the stage spans the window")
        content.resetCounts()

        // Sweeping across the control toward the Tabs floats nothing.
        let expand = workspace.tabBar.expandSidebarButton
        move(to: center(of: expand), in: workspace)
        wait(0.04)
        move(to: NSPoint(x: windowRect(of: expand).maxX + 30, y: windowRect(of: expand).midY), in: workspace)
        wait(0.3)
        XCTAssertFalse(workspace.isSidebarFloating, "a sweep over the control does not open it")

        move(to: center(of: expand), in: workspace)
        wait(0.04)
        XCTAssertFalse(workspace.isSidebarFloating, "a short intent delay comes first")
        wait(0.2)
        XCTAssertTrue(workspace.isSidebarFloating, "resting on the control floats the sidebar")
        XCTAssertTrue(workspace.isSidebarCollapsed, "floating is not docking")
        settle(window)
        let first = windowRect(of: workspace.sidebarCard), second = windowRect(of: workspace.sessionCard)
        let card = min(274, ((workspace.bounds.width - 324) / 2).rounded(.down))
        XCTAssertFalse(workspace.sidebarCard.isHidden || workspace.sessionCard.isHidden || workspace.sidebar.isHidden, "both columns show")
        XCTAssertTrue(workspace.sidebar.isTwoColumn)
        XCTAssertEqual(first.minX, 6, accuracy: 0.01)
        XCTAssertEqual(first.width, card, accuracy: 0.01, "the floating columns take their docked widths")
        XCTAssertEqual(second.width, card, accuracy: 0.01)
        XCTAssertEqual(second.minX - first.maxX, 6, accuracy: 0.01)
        XCTAssertEqual(first.maxY, workspace.bounds.height - CorralWorkspaceView.headerHeight, accuracy: 0.01, "below the header, as when docked")
        XCTAssertTrue(stage.contains(first.insetBy(dx: 1, dy: 1)) && stage.contains(second.insetBy(dx: 1, dy: 1)), "over the stage")
        let order = workspace.subviews
        XCTAssertGreaterThan(try XCTUnwrap(order.firstIndex { $0 === workspace.sessionCard }), try XCTUnwrap(order.firstIndex { $0 === workspace.stageContainer }))
        XCTAssertGreaterThan(try XCTUnwrap(order.firstIndex { $0 === workspace.sidebarCard }), try XCTUnwrap(order.firstIndex { $0 === workspace.stageContainer }), "drawn and hit above the stage")
        for card in [workspace.sidebarCard, workspace.sessionCard] {
            XCTAssertTrue(card.isFloating)
            XCTAssertEqual(card.material.blendingMode, .withinWindow, "the glass blurs the panes beneath")
        }
        let row = windowRect(ofRow: 0, in: workspace.sidebar.agentsTable)
        let hit = window.contentView?.hitTest(NSPoint(x: row.midX, y: row.midY))
        XCTAssertTrue(hit === workspace.sidebar.agentsTable || hit?.isDescendant(of: workspace.sidebar.agentsTable) == true, "rows over the stage take clicks")
        XCTAssertTrue(expand.isLatched && expand.showsPlate, "the control stays lit while its overlay is out")
        XCTAssertEqual(windowRect(of: workspace.stageContainer), stage, "the stage did not move")
        XCTAssertEqual(windowRect(of: workspace.tabBar), tabBar, "nor did the tab bar")
        XCTAssertEqual(windowRect(of: content), pane, "nor the pane")
        XCTAssertEqual(content.sizeChanges, 0, "the pane was never resized")
    }

    func testTheRegionKeepsTheColumnsOpenAcrossGapsAndAGraceSurvivesASlip() throws {
        let (workspace, window, content) = try makeWorkspace()
        defer { window.close() }
        populate(workspace.sidebar)
        workspace.setSidebarLayout(.twoColumn)
        try click(workspace.titleBar.collapseButton, in: window)
        settle(window)
        let stage = windowRect(of: workspace.stageContainer)
        content.resetCounts()
        try float(workspace, window)
        let control = windowRect(of: workspace.tabBar.expandSidebarButton)
        let first = windowRect(of: workspace.sidebarCard), second = windowRect(of: workspace.sessionCard)
        let stops: [(String, NSPoint)] = [
            ("the bridge below the control", NSPoint(x: control.midX, y: (control.minY + first.maxY) / 2)),
            ("the bridge's far end", NSPoint(x: second.midX, y: (control.minY + first.maxY) / 2)),
            ("the first column", NSPoint(x: first.midX, y: first.midY)),
            ("the gutter between the columns", NSPoint(x: (first.maxX + second.minX) / 2, y: first.midY)),
            ("the second column", NSPoint(x: second.midX, y: second.minY + 4)),
            ("the control again", NSPoint(x: control.midX, y: control.midY))
        ]
        XCTAssertGreaterThan(control.minY, first.maxY, "the control sits above the columns with a bridge between")
        for (label, point) in stops {
            move(to: point, in: workspace)
            wait(CorralSidebarHoverController.closeGrace + 0.15)
            XCTAssertTrue(workspace.isSidebarFloating, "\(label) keeps the columns open")
        }
        // A slip out and back inside the grace does not flicker.
        move(to: NSPoint(x: second.maxX + 40, y: second.midY), in: workspace)
        wait(0.08)
        move(to: NSPoint(x: second.midX, y: second.midY), in: workspace)
        wait(CorralSidebarHoverController.closeGrace + 0.15)
        XCTAssertTrue(workspace.isSidebarFloating, "a slip past the edge is forgiven")
        // The Tabs above the second column are outside the region, though inside its bounding box.
        move(to: NSPoint(x: second.midX, y: control.midY), in: workspace)
        wait(0.08)
        XCTAssertTrue(workspace.isSidebarFloating, "leaving starts a grace")
        wait(CorralSidebarHoverController.closeGrace + 0.15)
        XCTAssertFalse(workspace.isSidebarFloating, "the Tabs beside the control put the columns away")
        settle(window)
        XCTAssertTrue(workspace.sidebarCard.isHidden && workspace.sessionCard.isHidden)
        XCTAssertFalse(workspace.tabBar.expandSidebarButton.showsPlate)
        let order = workspace.subviews
        XCTAssertLessThan(try XCTUnwrap(order.firstIndex { $0 === workspace.sidebarCard }), try XCTUnwrap(order.firstIndex { $0 === workspace.stageContainer }), "put away, the cards go back under the stage")
        XCTAssertEqual(workspace.sidebarCard.material.blendingMode, .behindWindow)
        XCTAssertEqual(windowRect(of: workspace.stageContainer), stage)
        XCTAssertEqual(content.sizeChanges, 0, "showing, crossing and hiding never resized the pane")
        XCTAssertTrue(workspace.trackingAreas.isEmpty, "no region tracking is left behind")
    }

    func testAMenuOrAPressBegunInTheColumnsHoldsThemOpen() throws {
        let (workspace, window, _) = try makeWorkspace()
        defer { window.close() }
        populate(workspace.sidebar)
        var opened: [SessionID] = []
        workspace.onSelectAgent = { id, _ in opened.append(id) }
        try click(workspace.titleBar.collapseButton, in: window)
        settle(window)
        let outside = NSPoint(x: windowRect(of: workspace.stageContainer).maxX - 40, y: windowRect(of: workspace.stageContainer).midY)

        // A menu holds the columns while it is open; once it closes, the real cursor decides.
        try float(workspace, window)
        var cursor = center(of: workspace.sidebarCard)
        workspace.sidebarHover.cursorLocation = { cursor }
        move(to: cursor, in: workspace)
        let menu = NSMenu()
        NotificationCenter.default.post(name: NSMenu.didBeginTrackingNotification, object: menu)
        move(to: outside, in: workspace)
        wait(3 * CorralSidebarHoverController.closeGrace)
        XCTAssertTrue(workspace.isSidebarFloating, "an open context menu holds the columns")
        NotificationCenter.default.post(name: NSMenu.didEndTrackingNotification, object: menu)
        wait(2 * CorralSidebarHoverController.closeGrace + 0.25)
        XCTAssertTrue(workspace.isSidebarFloating, "an item chosen over the columns leaves them open, whatever the menu's own tracking reported")
        NotificationCenter.default.post(name: NSMenu.didBeginTrackingNotification, object: menu)
        cursor = outside
        NotificationCenter.default.post(name: NSMenu.didEndTrackingNotification, object: menu)
        wait(2 * CorralSidebarHoverController.closeGrace + 0.25)
        XCTAssertFalse(workspace.isSidebarFloating, "a menu dismissed with the cursor away lets them go")

        try float(workspace, window)
        let table = workspace.sidebar.agentsTable
        let pressed = windowRect(ofRow: 0, in: table), elsewhere = windowRect(ofRow: 1, in: table)
        move(to: NSPoint(x: pressed.midX, y: pressed.midY), in: workspace)
        window.sendEvent(try mouseEvent(.leftMouseDown, at: NSPoint(x: pressed.midX, y: pressed.midY), in: window))
        move(to: outside, in: workspace)
        wait(3 * CorralSidebarHoverController.closeGrace)
        XCTAssertTrue(workspace.isSidebarFloating, "a press begun on a row holds the columns while it is out of them")
        window.sendEvent(try mouseEvent(.leftMouseUp, at: NSPoint(x: elsewhere.midX, y: elsewhere.midY), in: window))
        wait(2 * CorralSidebarHoverController.closeGrace + 0.25)
        XCTAssertFalse(workspace.isSidebarFloating, "the release ends the hold")
        XCTAssertTrue(opened.isEmpty, "a press released on another row opens nothing")
    }

    func testSettingsOrTheHostsCardOpenedFromTheColumnsHoldThemAndTheCursorDecidesWhenTheyClose() throws {
        let (workspace, window, content) = try makeWorkspace()
        defer { window.close() }
        populate(workspace.sidebar)
        var settings: SettingsDialogViewController?
        workspace.onSettings = {
            let dialog = SettingsDialogViewController()
            dialog.present(over: window)
            settings = dialog
        }
        try click(workspace.titleBar.collapseButton, in: window)
        settle(window)
        XCTAssertTrue(window.makeFirstResponder(content))
        let stage = windowRect(of: workspace.stageContainer)
        content.resetCounts()
        let outside = NSPoint(x: stage.maxX - 40, y: stage.midY)
        var cursor = outside
        workspace.sidebarHover.cursorLocation = { cursor }
        let release = 2 * CorralSidebarHoverController.closeGrace + 0.25

        for (layout, closesOverTheColumns) in [(SidebarLayout.singleColumn, false), (.singleColumn, true), (.twoColumn, false), (.twoColumn, true)] {
            let label = "\(layout), " + (closesOverTheColumns ? "closed over the columns" : "closed away from them")
            workspace.setSidebarLayout(layout)
            try float(workspace, window)
            let cards = layout == .twoColumn ? [workspace.sidebarCard, workspace.sessionCard] : [workspace.sidebarCard]
            // The floating footer's own Settings button takes the click over the stage. (The packaged-app probe sends the
            // window-routed press; this inactive test app does not deliver one to a content-area button, so it presses it.)
            let footer = workspace.sidebar.settingsButton
            move(to: center(of: footer), in: workspace)
            XCTAssertTrue(window.contentView?.hitTest(center(of: footer)) === footer, "\(label): the floating footer is hit, not the stage")
            footer.performClick(nil)
            let dialog = try XCTUnwrap(settings, "\(label): the floating footer's Settings opens the dialog")
            XCTAssertTrue(window.makeFirstResponder(dialog.fontFamilyField))
            XCTAssertTrue((window.firstResponder as? NSText)?.delegate === dialog.fontFamilyField, "\(label): the custom font field is being edited")
            move(to: outside, in: workspace)
            wait(3 * CorralSidebarHoverController.closeGrace)
            XCTAssertTrue(workspace.isSidebarFloating, "\(label): Settings over the window holds the columns while its field has the keyboard")
            XCTAssertTrue(cards.allSatisfy { !$0.isHidden && $0.frame.width > 0 }, "\(label): every floating card stays out")
            XCTAssertEqual(windowRect(of: workspace.stageContainer), stage)
            cursor = closesOverTheColumns ? center(of: workspace.sidebarCard) : outside
            dialog.dismiss()
            settings = nil
            wait(release)
            XCTAssertEqual(workspace.isSidebarFloating, closesOverTheColumns, "\(label): once Settings closes, where the cursor really is decides")
            XCTAssertTrue(window.firstResponder === content, "\(label): the pane has the keyboard again")
            if closesOverTheColumns {
                move(to: cursor, in: workspace)
                cursor = outside
                move(to: outside, in: workspace)
                wait(CorralSidebarHoverController.closeGrace + 0.2)
                XCTAssertFalse(workspace.isSidebarFloating)
            }
        }

        // The hosts card hangs off the floating footer in its own panel; it holds the columns the same way.
        try float(workspace, window)
        let host = NSViewController()
        host.view = NSView(frame: NSRect(x: 0, y: 0, width: 300, height: 200))
        host.preferredContentSize = host.view.frame.size
        let card = CorralAnchoredCardPanel(contentViewController: host, anchoredTo: workspace.sidebar.devicesButton)
        card.orderFront(nil)
        defer { card.orderOut(nil) }
        move(to: outside, in: workspace)
        wait(3 * CorralSidebarHoverController.closeGrace)
        XCTAssertTrue(workspace.isSidebarFloating, "the hosts card holds the columns it hangs from")
        card.orderOut(nil)
        wait(release)
        XCTAssertFalse(workspace.isSidebarFloating, "and they go once it closes with the cursor away")

        // Covered by a dialog, the expand control floats nothing.
        let covering = SettingsDialogViewController()
        covering.present(over: window)
        move(to: center(of: workspace.tabBar.expandSidebarButton), in: workspace)
        wait(CorralSidebarHoverController.openDelay + 0.2)
        XCTAssertFalse(workspace.isSidebarFloating, "a dialog over the window keeps the collapsed sidebar put")
        covering.dismiss()
        XCTAssertEqual(windowRect(of: workspace.stageContainer), stage)
        XCTAssertEqual(content.sizeChanges, 0, "none of it resized the pane")
    }

    /// The race backend-dev measured on the packaged app: the pointer's exit is tracked while Settings holds the columns,
    /// Settings closes well inside the grace, and the close that exit scheduled must not act on it. Repeated with the
    /// close landing near the end of the grace, so a lucky heartbeat cannot hide a stale close.
    func testClosingSettingsWithinTheGraceAfterAnExitAsksWhereTheCursorIsNow() throws {
        let (workspace, window, content) = try makeWorkspace()
        defer { window.close() }
        populate(workspace.sidebar)
        var settings: SettingsDialogViewController?
        workspace.onSettings = {
            let dialog = SettingsDialogViewController()
            dialog.present(over: window)
            settings = dialog
        }
        try click(workspace.titleBar.collapseButton, in: window)
        settle(window)
        let stage = windowRect(of: workspace.stageContainer)
        content.resetCounts()
        let outside = NSPoint(x: stage.maxX - 40, y: stage.midY)
        var cursor = outside
        workspace.sidebarHover.cursorLocation = { cursor }
        let cases: [(SidebarLayout, TimeInterval, Bool)] = [.singleColumn, .twoColumn].flatMap { layout in
            [(layout, 0.164, true), (layout, 0.2, true), (layout, 0.22, true), (layout, 0.22, true), (layout, 0.164, false), (layout, 0.22, false)]
        }
        for (layout, delay, cursorOverTheCard) in cases {
            let label = "\(layout), Done \(Int(delay * 1000))ms after the exit, cursor " + (cursorOverTheCard ? "over the card" : "away")
            workspace.setSidebarLayout(layout)
            try float(workspace, window)
            workspace.sidebar.settingsButton.performClick(nil)
            let dialog = try XCTUnwrap(settings, label)
            XCTAssertTrue(window.makeFirstResponder(dialog.fontFamilyField))
            cursor = cursorOverTheCard ? center(of: layout == .twoColumn ? workspace.sessionCard : workspace.sidebarCard) : outside
            move(to: outside, in: workspace) // the tracked exit, while Settings holds the columns
            wait(delay)
            dialog.dismiss()
            settings = nil
            // Away, they go one grace after Settings closes: the close looks at once, not at the next heartbeat.
            wait(cursorOverTheCard ? 2 * CorralSidebarHoverController.closeGrace + 0.25 : CorralSidebarHoverController.closeGrace + 0.1)
            XCTAssertEqual(workspace.isSidebarFloating, cursorOverTheCard, "\(label): the cursor where it is now decides, not the exit")
            if workspace.isSidebarFloating {
                move(to: cursor, in: workspace)
                cursor = outside
                move(to: outside, in: workspace)
                wait(2 * CorralSidebarHoverController.closeGrace + 0.25)
                XCTAssertFalse(workspace.isSidebarFloating, "\(label): leaving afterwards still puts them away")
            }
        }
        XCTAssertEqual(windowRect(of: workspace.stageContainer), stage)
        XCTAssertEqual(content.sizeChanges, 0)
    }

    func testACloseAsksWhereTheCursorIsBeforeItActs() throws {
        let (workspace, window, _) = try makeWorkspace()
        defer { window.close() }
        populate(workspace.sidebar)
        try click(workspace.titleBar.collapseButton, in: window)
        settle(window)
        let outside = NSPoint(x: windowRect(of: workspace.stageContainer).maxX - 40, y: 100)
        try float(workspace, window)
        var cursor = outside
        workspace.sidebarHover.cursorLocation = { cursor }
        move(to: outside, in: workspace)
        wait(0.1)
        cursor = center(of: workspace.sidebarCard) // back over the card, but its enter never arrived
        wait(2 * CorralSidebarHoverController.closeGrace)
        XCTAssertTrue(workspace.isSidebarFloating, "the close finds the cursor over the card and keeps them")
        cursor = outside
        move(to: center(of: workspace.sidebarCard), in: workspace)
        move(to: outside, in: workspace)
        wait(CorralSidebarHoverController.closeGrace + 0.15)
        XCTAssertFalse(workspace.isSidebarFloating, "with the cursor away the same close goes ahead")
    }

    func testClickingTheExpandControlWhileFloatingPinsTheSidebarOpen() throws {
        let (workspace, window, content) = try makeWorkspace()
        defer { window.close() }
        populate(workspace.sidebar)
        var toggles = 0
        workspace.onToggleSidebar = { toggles += 1 }
        try click(workspace.titleBar.collapseButton, in: window)
        settle(window)
        try float(workspace, window)
        try click(workspace.tabBar.expandSidebarButton, in: window)
        settle(window)
        XCTAssertEqual(toggles, 2, "collapse, then pin")
        XCTAssertFalse(workspace.isSidebarCollapsed, "the click pins the sidebar open")
        XCTAssertFalse(workspace.isSidebarFloating)
        let card = windowRect(of: workspace.sidebarCard)
        XCTAssertFalse(workspace.sidebarCard.isHidden || workspace.titleBar.isHidden)
        XCTAssertEqual(card.minX, 6, accuracy: 0.01)
        XCTAssertEqual(card.width, 274, accuracy: 0.01)
        XCTAssertEqual(windowRect(of: workspace.stageContainer).minX, card.maxX + 6, accuracy: 0.01, "docked, the stage starts after the column")
        XCTAssertEqual(windowRect(of: content).minX, card.maxX + 6, accuracy: 0.01)
        XCTAssertFalse(workspace.sidebarCard.isFloating)
        XCTAssertEqual(workspace.sidebarCard.material.blendingMode, .behindWindow)
        XCTAssertEqual(workspace.sidebarCard.alphaValue, 1)
        let order = workspace.subviews
        XCTAssertLessThan(try XCTUnwrap(order.firstIndex { $0 === workspace.sidebarCard }), try XCTUnwrap(order.firstIndex { $0 === workspace.stageContainer }), "docked cards sit under the stage again")
        wait(CorralSidebarHoverController.closeGrace + 0.2)
        XCTAssertFalse(workspace.isSidebarCollapsed, "no leftover grace collapses it")
        XCTAssertFalse(workspace.sidebarCard.isHidden)
        XCTAssertFalse(workspace.tabBar.expandSidebarButton.showsPlate, "the hidden expand control is not left lit")

        // The saved preference echoing the collapsed state back keeps a preview open.
        try click(workspace.titleBar.collapseButton, in: window)
        settle(window)
        try float(workspace, window)
        workspace.setSidebarCollapsed(true)
        XCTAssertTrue(workspace.isSidebarFloating)
    }

    func testTheFloatingColumnsShowTheDockedSidebarItself() throws {
        let (workspace, window, _) = try makeWorkspace()
        defer { window.close() }
        let sidebar = workspace.sidebar
        let spaces = (0..<6).map { CorralSidebarSpace(name: "Project \($0)", isPinned: $0 == 4) }
        sidebar.setSpaces(spaces)
        sidebar.setAgents((0..<12).map { CorralSidebarAgent(name: "Session \($0)", spaceID: spaces[$0 % 6].id, isFavorite: $0 == 7, sessionID: SessionID("session-\($0)")) })
        sidebar.setOrder(.bottomUp)
        XCTAssertTrue(sidebar.selectSession(id: SessionID("session-3")))
        settle(window)
        let docked = state(of: sidebar)
        let dockedRows = rowFrames(sidebar, relativeTo: workspace.sidebarCard)
        try click(workspace.titleBar.collapseButton, in: window)
        settle(window)
        try float(workspace, window)
        XCTAssertTrue(sidebar.isDescendant(of: workspace.sidebarCard), "one sidebar, hosted by the same card")
        XCTAssertEqual(state(of: sidebar), docked, "the same Spaces, pins, order and selections")
        XCTAssertEqual(rowFrames(sidebar, relativeTo: workspace.sidebarCard), dockedRows, "laid out exactly as docked")

        // What follows the active Tab while collapsed is what the floating columns show.
        move(to: NSPoint(x: windowRect(of: workspace.stageContainer).maxX - 40, y: 100), in: workspace)
        wait(CorralSidebarHoverController.closeGrace + 0.2)
        XCTAssertFalse(workspace.isSidebarFloating)
        XCTAssertTrue(sidebar.selectSession(id: SessionID("session-10")))
        let followed = state(of: sidebar)
        XCTAssertNotEqual(followed, docked)
        try float(workspace, window)
        XCTAssertEqual(state(of: sidebar), followed)
        try click(workspace.tabBar.expandSidebarButton, in: window)
        settle(window)
        XCTAssertEqual(state(of: sidebar), followed, "and docking shows it unchanged")
    }

    func testAClickInTheColumnsGivesTheKeyboardBackToThePaneThatHadIt() throws {
        let (workspace, window, content) = try makeWorkspace()
        defer { window.close() }
        populate(workspace.sidebar)
        // Two panes side by side; the second in key-view order has the keyboard, so a plain "next key view" would not.
        let panes = [PaneProbe(), PaneProbe()]
        for (index, pane) in panes.enumerated() {
            pane.autoresizingMask = index == 0 ? [.height, .width, .maxXMargin] : [.height, .width, .minXMargin]
            pane.frame = NSRect(x: CGFloat(index) * content.bounds.width / 2, y: 0, width: content.bounds.width / 2, height: content.bounds.height)
            content.addSubview(pane)
        }
        try click(workspace.titleBar.collapseButton, in: window)
        settle(window)
        XCTAssertTrue(window.makeFirstResponder(panes[1]))
        try float(workspace, window)
        XCTAssertTrue(window.makeFirstResponder(workspace.sidebar.spacesTable), "a Space click takes the keyboard")
        move(to: NSPoint(x: windowRect(of: workspace.stageContainer).maxX - 40, y: 100), in: workspace)
        wait(CorralSidebarHoverController.closeGrace + 0.2)
        XCTAssertFalse(workspace.isSidebarFloating)
        XCTAssertTrue(window.firstResponder === panes[1], "typing goes back to the pane that had it, not the hidden list or another pane")
    }

    // MARK: - Helpers

    private final class PaneProbe: NSView {
        private(set) var sizeChanges = 0
        private var counting = false
        func resetCounts() { sizeChanges = 0; counting = true }
        override var acceptsFirstResponder: Bool { true }
        override func setFrameSize(_ newSize: NSSize) {
            if counting, newSize != frame.size { sizeChanges += 1 }
            super.setFrameSize(newSize)
        }
    }

    private struct SidebarState: Equatable {
        let spaces: [String], pinned: [Bool], selectedSpace: UUID, selectedSpaceRow: Int
        let agents: [SessionID?], selectedAgentRow: Int, twoColumn: Bool, order: SidebarOrder
    }

    /// A sweep picking rows holds the floating columns while the pointer strays out of them, and so does the picked rows'
    /// right-click menu; once that menu closes with the cursor away, they go.
    func testASweepAndThePickedRowsMenuHoldTheFloatingColumns() throws {
        let (workspace, window, _) = try makeWorkspace()
        defer { window.close() }
        populate(workspace.sidebar)
        try click(workspace.titleBar.collapseButton, in: window)
        settle(window)
        let outside = NSPoint(x: windowRect(of: workspace.stageContainer).maxX - 40, y: windowRect(of: workspace.stageContainer).midY)
        try float(workspace, window)
        let table = workspace.sidebar.agentsTable
        let first = windowRect(ofRow: 0, in: table), third = windowRect(ofRow: 2, in: table)
        let inside = NSPoint(x: first.midX, y: first.midY)
        move(to: inside, in: workspace)
        window.sendEvent(try mouseEvent(.leftMouseDown, at: inside, in: window))
        window.sendEvent(try mouseEvent(.leftMouseDragged, at: NSPoint(x: third.midX, y: third.midY), in: window))
        XCTAssertEqual(workspace.sidebar.pickedSessionIDs.count, 3)
        move(to: outside, in: workspace)
        window.sendEvent(try mouseEvent(.leftMouseDragged, at: outside, in: window))
        wait(3 * CorralSidebarHoverController.closeGrace)
        XCTAssertTrue(workspace.isSidebarFloating, "a sweep holds the columns while the pointer is out of them")
        move(to: inside, in: workspace)
        window.sendEvent(try mouseEvent(.leftMouseUp, at: inside, in: window))
        XCTAssertEqual(workspace.sidebar.pickedSessionIDs.count, 3, "straying out of the list neither adds nor drops picks")

        let event = try mouseEvent(.rightMouseDown, at: inside, in: window)
        let menu = try XCTUnwrap(table.menu(for: event))
        XCTAssertEqual(menu.items.map(\.title), ["在右侧新标签页并排打开（3）"])
        NotificationCenter.default.post(name: NSMenu.didBeginTrackingNotification, object: menu)
        move(to: outside, in: workspace)
        wait(3 * CorralSidebarHoverController.closeGrace)
        XCTAssertTrue(workspace.isSidebarFloating, "the picked rows' menu holds the columns")
        NotificationCenter.default.post(name: NSMenu.didEndTrackingNotification, object: menu)
        wait(2 * CorralSidebarHoverController.closeGrace + 0.25)
        XCTAssertFalse(workspace.isSidebarFloating, "dismissed with the cursor away, they go")
    }

    private func state(of sidebar: CorralSidebarView) -> SidebarState {
        SidebarState(spaces: sidebar.spaces.map(\.name), pinned: sidebar.spaces.map(\.isPinned), selectedSpace: sidebar.selectedSpaceID,
                     selectedSpaceRow: sidebar.spacesTable.selectedRow, agents: sidebar.agents.map(\.sessionID),
                     selectedAgentRow: sidebar.agentsTable.selectedRow, twoColumn: sidebar.isTwoColumn, order: sidebar.order)
    }

    private func rowFrames(_ sidebar: CorralSidebarView, relativeTo card: NSView) -> [NSRect] {
        let tables: [NSTableView] = [sidebar.spacesTable, sidebar.agentsTable]
        return tables.flatMap { table in (0..<table.numberOfRows).map { card.convert(table.rect(ofRow: $0), from: table) } }
    }

    private var pointer: NSPoint?

    /// Moves the app-local pointer, delivering enter/exit to every tracking area the move crosses on the workspace
    /// and its chrome icon controls.
    private func move(to point: NSPoint, in workspace: CorralWorkspaceView) {
        let owners: [NSView] = [workspace] + descendants(of: workspace).filter { $0 is CorralChromeIconButton }
        for view in owners {
            for area in view.trackingAreas {
                let rect = view.convert(area.options.contains(.inVisibleRect) ? view.visibleRect : area.rect, to: nil)
                let was = pointer.map(rect.contains) ?? false, now = rect.contains(point) && !view.isHiddenOrHasHiddenAncestor
                guard was != now, let owner = area.owner as? NSResponder, let window = workspace.window,
                      let event = NSEvent.enterExitEvent(with: now ? .mouseEntered : .mouseExited, location: point, modifierFlags: [],
                                                         timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                                         context: nil, eventNumber: 0, trackingNumber: 0, userData: nil) else { continue }
                if now { owner.mouseEntered(with: event) } else { owner.mouseExited(with: event) }
            }
        }
        pointer = point
    }

    private func float(_ workspace: CorralWorkspaceView, _ window: NSWindow) throws {
        XCTAssertFalse(workspace.isSidebarFloating)
        move(to: center(of: workspace.stageContainer), in: workspace)
        move(to: center(of: workspace.tabBar.expandSidebarButton), in: workspace)
        wait(CorralSidebarHoverController.openDelay + 0.1)
        XCTAssertTrue(workspace.isSidebarFloating, "resting on the expand control floats the sidebar")
        settle(window)
    }

    private func populate(_ sidebar: CorralSidebarView) {
        let spaces = (0..<8).map { CorralSidebarSpace(name: "Project \($0)") }
        sidebar.setSpaces(spaces)
        sidebar.setAgents((0..<16).map { CorralSidebarAgent(name: "Session \($0)", spaceID: spaces[$0 % 8].id, sessionID: SessionID("session-\($0)")) })
    }

    private func click(_ button: NSButton, in window: NSWindow) throws {
        let location = center(of: button)
        XCTAssertTrue(window.contentView?.hitTest(location) === button, "the click lands on \(button.accessibilityIdentifier())")
        NSApp.postEvent(try mouseEvent(.leftMouseUp, at: location, in: window), atStart: false) // the button's tracking loop takes the release
        window.sendEvent(try mouseEvent(.leftMouseDown, at: location, in: window))
    }

    private func mouseEvent(_ type: NSEvent.EventType, at location: NSPoint, in window: NSWindow) throws -> NSEvent {
        try XCTUnwrap(NSEvent.mouseEvent(with: type, location: location, modifierFlags: [],
                                         timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                         context: nil, eventNumber: 0, clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1))
    }

    private func makeWorkspace() throws -> (CorralWorkspaceView, NSWindow, PaneProbe) {
        _ = NSApplication.shared
        let content = PaneProbe()
        let workspace = CorralWorkspaceView(tabs: [CorralTab(title: "Workspace", contentView: content)])
        let controller = CorralWindowController(workspaceView: workspace, contentRect: NSRect(x: 0, y: 0, width: 1400, height: 860))
        let window = try XCTUnwrap(controller.window)
        window.orderBack(nil)
        settle(window)
        // When a lock ends the product reads the real cursor; here that is the app-local pointer.
        workspace.sidebarHover.cursorLocation = { [unowned self] in self.pointer }
        return (workspace, window, content)
    }

    private func settle(_ window: NSWindow) {
        window.contentView?.layoutSubtreeIfNeeded()
        wait(0.05)
        window.contentView?.layoutSubtreeIfNeeded()
    }

    private func wait(_ seconds: TimeInterval) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }
    private func center(of view: NSView) -> NSPoint { let rect = windowRect(of: view); return NSPoint(x: rect.midX, y: rect.midY) }
    private func windowRect(of view: NSView) -> NSRect { view.convert(view.bounds, to: nil) }
    private func windowRect(ofRow row: Int, in table: NSTableView) -> NSRect { table.convert(table.rect(ofRow: row), to: nil) }
    private func descendants(of view: NSView) -> [NSView] { view.subviews.flatMap { [$0] + descendants(of: $0) } }
}
