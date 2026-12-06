import AppKit
import CorralContracts
import CorralServices
@testable import CorralUI
import XCTest

/// The tab bar's own Tab drag, driven by real window mouse events: over the stage it previews and drops a split;
/// inside the bar it still reorders.
@MainActor
final class TabHeaderStageDropTests: XCTestCase {
    private let a = SessionID("dev::A"), b = SessionID("dev::B"), s = SessionID("dev::S")
    private var controller: CorralWindowController?

    override func tearDown() {
        controller?.window?.orderOut(nil)
        controller = nil
        super.tearDown()
    }

    func testDraggingATabHeaderOntoTheStageHighlightsTheSlotAndDropsThere() throws {
        let (window, workspace, tabs) = try makeWorkspace()
        let stage = workspace.stageContainer
        stage.splitView.update(root: .split(direction: .horizontal, ratio: 0.5, first: .session(a), second: .session(b)), focusedSessionID: a)
        stage.sessionForTab = { [s] id in id == tabs[0].id ? s : nil }
        var drops: [(UUID, SessionID?, WorkspaceDropZone)] = [], reorders: [(UUID, Int)] = []
        stage.onDropTab = { drops.append(($0, $1, $2)) }
        workspace.tabBar.onReorderTabs = { reorders.append(($0, $1)) }
        let start = center(of: try tabItem(tabs[0], in: workspace.tabBar))
        let paneB = stage.splitView.convert(try XCTUnwrap(stage.splitView.projection.panes.last).frame, to: nil)
        let overRightEdgeOfB = NSPoint(x: paneB.maxX - 8, y: paneB.midY)

        send(.leftMouseDown, at: start, in: window)
        send(.leftMouseDragged, at: NSPoint(x: start.x + 20, y: start.y), in: window)
        XCTAssertNotNil(ghost(in: workspace.tabBar), "the Tab lifts first")
        XCTAssertTrue(stage.dropZone.isHidden, "no stage highlight while the Tab is still in the bar")
        send(.leftMouseDragged, at: overRightEdgeOfB, in: window)
        XCTAssertFalse(stage.dropZone.isHidden, "over the stage the real Tab drag highlights the slot")
        XCTAssertEqual(stage.dropTarget?.target, b)
        XCTAssertEqual(stage.dropTarget?.edge, .right)
        XCTAssertTrue(drops.isEmpty, "nothing commits while held")

        send(.leftMouseUp, at: overRightEdgeOfB, in: window)
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        XCTAssertEqual(drops.map(\.0), [tabs[0].id])
        XCTAssertEqual(drops.first?.1, b)
        XCTAssertEqual(drops.first?.2, .right)
        XCTAssertTrue(reorders.isEmpty, "a stage drop is not also a reorder")
        XCTAssertEqual(workspace.tabs.map(\.id), tabs.map(\.id))
        XCTAssertTrue(stage.dropZone.isHidden)
        XCTAssertNil(ghost(in: workspace.tabBar))
    }

    func testATabDraggedOverTheStageAndBackIntoTheBarStillOnlyReorders() throws {
        let (window, workspace, tabs) = try makeWorkspace()
        let stage = workspace.stageContainer
        stage.splitView.update(root: .session(a), focusedSessionID: a)
        stage.sessionForTab = { [s] _ in s }
        var drops = 0, reorders: [(UUID, Int)] = []
        stage.onDropTab = { _, _, _ in drops += 1 }
        workspace.tabBar.onReorderTabs = { reorders.append(($0, $1)) }
        let source = try tabItem(tabs[0], in: workspace.tabBar)
        let start = center(of: source)
        let stageCenter = stage.convert(NSPoint(x: stage.bounds.midX, y: stage.bounds.midY), to: nil)

        send(.leftMouseDown, at: start, in: window)
        send(.leftMouseDragged, at: NSPoint(x: start.x + 20, y: start.y), in: window)
        send(.leftMouseDragged, at: stageCenter, in: window)
        XCTAssertFalse(stage.dropZone.isHidden)
        let pastNeighbour = NSPoint(x: start.x + source.frame.width * 0.75, y: start.y) // the card covers half the neighbour
        send(.leftMouseDragged, at: pastNeighbour, in: window)
        XCTAssertTrue(stage.dropZone.isHidden, "back in the bar the stage highlight clears")
        send(.leftMouseUp, at: pastNeighbour, in: window)
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        XCTAssertEqual(drops, 0)
        XCTAssertEqual(reorders.map(\.0), [tabs[0].id])
        XCTAssertEqual(reorders.map(\.1), [1])
    }

    func testTheStageRefusesATabItAlreadyShowsAloneAndSplitsBelowTheMinimum() throws {
        // The visible layout is the dragged Tab's own session alone: dropping it there changes nothing.
        do {
            let (window, workspace, tabs) = try makeWorkspace()
            let stage = workspace.stageContainer
            stage.splitView.update(root: .session(s), focusedSessionID: s)
            stage.sessionForTab = { [s] _ in s }
            var drops = 0
            stage.onDropTab = { _, _, _ in drops += 1 }
            try dragTab(tabs[0], in: workspace, window: window, to: stage.convert(NSPoint(x: stage.bounds.midX, y: stage.bounds.midY), to: nil))
            XCTAssertEqual(drops, 0, "a Tab whose session is the only pane has nothing to add")
        }
        // A 480pt window leaves a ~288pt stage: B | A fit, a third column would be below 120pt.
        do {
            let (window, workspace, tabs) = try makeWorkspace(width: 480)
            let stage = workspace.stageContainer
            stage.splitView.update(root: .split(direction: .horizontal, ratio: 0.5, first: .session(a), second: .session(b)), focusedSessionID: a)
            XCTAssertLessThan(stage.splitView.bounds.width, 3 * SplitLayout.minimumPaneWidth + 2 * SplitLayout.gap)
            stage.sessionForTab = { [s] _ in s }
            var drops = 0
            stage.onDropTab = { _, _, _ in drops += 1 }
            let panes = stage.splitView.projection.panes.map { stage.splitView.convert($0.frame, to: nil) }
            try dragTab(tabs[0], in: workspace, window: window, to: NSPoint(x: try XCTUnwrap(panes.first).minX + 6, y: panes[0].midY))
            try dragTab(tabs[0], in: workspace, window: window, to: NSPoint(x: try XCTUnwrap(panes.last).maxX - 6, y: panes[1].midY))
            XCTAssertEqual(drops, 0, "a split that would squeeze a pane below 120pt is refused")
        }
    }

    func testReleasingATabOutsideBothTheBarAndTheStageCancels() throws {
        let (window, workspace, tabs) = try makeWorkspace()
        let stage = workspace.stageContainer
        stage.splitView.update(root: .session(a), focusedSessionID: a)
        stage.sessionForTab = { [s] _ in s }
        var drops = 0
        stage.onDropTab = { _, _, _ in drops += 1 }
        let stageFrame = stage.convert(stage.bounds, to: nil), barFrame = workspace.tabBar.convert(workspace.tabBar.bounds, to: nil)
        let content = try XCTUnwrap(window.contentView).frame
        // The gutters right of, below and left of the stage: inside the window, outside both the stage and the bar.
        for point in [NSPoint(x: stageFrame.maxX + 3, y: stageFrame.midY), NSPoint(x: stageFrame.midX, y: stageFrame.minY - 3),
                      NSPoint(x: stageFrame.minX - 3, y: stageFrame.midY)] {
            XCTAssertTrue(content.contains(point))
            XCTAssertFalse(stageFrame.contains(point))
            XCTAssertFalse(barFrame.contains(point))
            try dragTab(tabs[0], in: workspace, window: window, to: point)
        }
        XCTAssertEqual(drops, 0)
    }

    // MARK: - Fixture

    /// Presses Tab `tab`, lifts it, holds it over the refused stage `point` and releases there: no highlight, and the
    /// cancelled drag leaves the Tab order alone.
    private func dragTab(_ tab: CorralTab, in workspace: CorralWorkspaceView, window: NSWindow, to point: NSPoint) throws {
        let order = workspace.tabs.map(\.id)
        let start = center(of: try tabItem(tab, in: workspace.tabBar))
        send(.leftMouseDown, at: start, in: window)
        send(.leftMouseDragged, at: NSPoint(x: start.x + 20, y: start.y), in: window)
        send(.leftMouseDragged, at: point, in: window)
        XCTAssertTrue(workspace.stageContainer.dropZone.isHidden, "a refused slot is never highlighted")
        send(.leftMouseUp, at: point, in: window)
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        XCTAssertTrue(workspace.stageContainer.dropZone.isHidden)
        XCTAssertEqual(workspace.tabs.map(\.id), order, "releasing over a refused stage slot never reorders the Tabs")
    }

    private func makeWorkspace(width: CGFloat = 1200) throws -> (NSWindow, CorralWorkspaceView, [CorralTab]) {
        _ = NSApplication.shared
        controller?.window?.orderOut(nil)
        let tabs = ["Alpha", "Beta", "Gamma"].map { CorralTab(title: $0, isBlankWorkspace: false, provider: "codex") }
        let workspace = CorralWorkspaceView(tabs: tabs)
        let controller = CorralWindowController(workspaceView: workspace, contentRect: NSRect(x: 0, y: 0, width: width, height: 700))
        self.controller = controller
        let window = try XCTUnwrap(controller.window)
        window.alphaValue = 0
        window.orderFrontRegardless()
        workspace.selectTab(id: tabs[2].id)
        settle(window)
        workspace.tabBar.needsLayout = true
        settle(window)
        return (window, workspace, tabs)
    }

    private func settle(_ window: NSWindow) {
        window.contentView?.layoutSubtreeIfNeeded()
        window.displayIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        window.contentView?.layoutSubtreeIfNeeded()
    }

    private func send(_ type: NSEvent.EventType, at point: NSPoint, in window: NSWindow) {
        guard let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                             windowNumber: window.windowNumber, context: nil, eventNumber: 0,
                                             clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1) else {
            return XCTFail("Could not build \(type)")
        }
        window.sendEvent(event)
    }

    private func center(of view: NSView) -> NSPoint {
        let frame = view.convert(view.bounds, to: nil)
        return NSPoint(x: frame.midX, y: frame.midY)
    }

    private func tabItem(_ tab: CorralTab, in bar: NSView) throws -> NSView {
        try XCTUnwrap(descendants(of: bar).first {
            $0.accessibilityIdentifier() == "corral.tab" && $0.accessibilityLabel() == tab.title && !$0.isDescendant(of: ghost(in: bar) ?? NSView())
        }, "Missing Tab \(tab.title)")
    }

    private func ghost(in bar: NSView) -> NSView? {
        descendants(of: bar).first { $0.accessibilityIdentifier() == "corral.tab.dragCard" }
    }

    private func descendants(of view: NSView) -> [NSView] {
        view.subviews + view.subviews.flatMap(descendants)
    }
}
