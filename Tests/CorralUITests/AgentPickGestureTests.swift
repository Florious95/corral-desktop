import AppKit
import CorralContracts
@testable import CorralUI
import XCTest

/// The Agents list tells a sweep from a drag-out by the list's own column: reaching another row inside it picks, and a
/// sweep stays a sweep however far the pointer then strays; leaving the column to the right on the pressed row drags
/// that one card out to the stage.
@MainActor
final class AgentPickGestureTests: XCTestCase {
    func testLeavingTheColumnRightOnThePressedRowDragsThatCardOutAndASweepNeverDoes() throws {
        let (workspace, window) = try makeWorkspace()
        defer { window.close() }
        let sidebar = workspace.sidebar
        let table = try XCTUnwrap(sidebar.agentsTable as? CorralAgentTableView)
        var draggedOut: [SessionID] = [], opened: [SessionID] = []
        table.beginSessionDrag = { id, _, _ in draggedOut.append(id) }
        sidebar.onSelectAgent = { id, _ in opened.append(id) }
        let scroll = try XCTUnwrap(table.enclosingScrollView), column = scroll.convert(scroll.bounds, to: nil)
        func center(_ row: Int) -> NSPoint { let rect = table.convert(table.rect(ofRow: row), to: nil); return NSPoint(x: rect.midX, y: rect.midY) }
        let session = { (row: Int) in sidebar.agents[row].sessionID! }

        // Right out of the column while still on the pressed row, drifting a little: that card drags out.
        var start = center(1)
        try send(.leftMouseDown, start, window)
        try send(.leftMouseDragged, NSPoint(x: start.x + 40, y: start.y + 6), window)
        XCTAssertEqual(draggedOut, [], "inside the column nothing leaves yet")
        try send(.leftMouseDragged, NSPoint(x: column.maxX + 12, y: start.y + 8), window)
        try send(.leftMouseDragged, NSPoint(x: column.maxX + 80, y: start.y + 60), window)
        try send(.leftMouseUp, NSPoint(x: column.maxX + 80, y: start.y + 60), window)
        XCTAssertEqual(draggedOut, [session(1)], "exactly the pressed card drags out")
        XCTAssertTrue(sidebar.pickedSessionIDs.isEmpty)

        // Out of the column to the left drags nothing out and opens nothing.
        start = center(2)
        try send(.leftMouseDown, start, window)
        try send(.leftMouseDragged, NSPoint(x: column.minX - 20, y: start.y), window)
        try send(.leftMouseUp, NSPoint(x: column.minX - 20, y: start.y), window)
        XCTAssertEqual(draggedOut, [session(1)])
        XCTAssertTrue(sidebar.pickedSessionIDs.isEmpty && opened.isEmpty)

        // Reaching the next row inside the column picks, and the sweep holds when the pointer then strays right.
        try send(.leftMouseDown, center(0), window)
        try send(.leftMouseDragged, center(1), window)
        XCTAssertEqual(sidebar.pickedSessionIDs, [session(0), session(1)])
        try send(.leftMouseDragged, NSPoint(x: column.maxX + 40, y: center(1).y), window)
        try send(.leftMouseDragged, NSPoint(x: column.maxX + 40, y: center(3).y), window)
        XCTAssertEqual(draggedOut, [session(1)], "a sweep never turns into a drag-out")
        try send(.leftMouseDragged, center(3), window)
        try send(.leftMouseUp, center(3), window)
        XCTAssertEqual(sidebar.pickedSessionIDs, (0...3).map(session))
        XCTAssertTrue(opened.isEmpty, "a sweep opens nothing")

        // While picking, a card still drags out on its own and the picks stay.
        start = center(5)
        try send(.leftMouseDown, start, window)
        try send(.leftMouseDragged, NSPoint(x: column.maxX + 12, y: start.y), window)
        try send(.leftMouseUp, NSPoint(x: column.maxX + 12, y: start.y), window)
        XCTAssertEqual(draggedOut, [session(1), session(5)])
        XCTAssertEqual(sidebar.pickedSessionIDs, (0...3).map(session))

        // The second click of a double-click does not undo the first.
        try send(.leftMouseDown, center(6), window)
        try send(.leftMouseUp, center(6), window)
        try send(.leftMouseDown, center(6), window, clicks: 2)
        try send(.leftMouseUp, center(6), window, clicks: 2)
        XCTAssertEqual(sidebar.pickedSessionIDs, (0...3).map(session) + [session(6)])
        XCTAssertTrue(opened.isEmpty)
    }

    private func send(_ type: NSEvent.EventType, _ location: NSPoint, _ window: NSWindow, clicks: Int = 1) throws {
        window.sendEvent(try XCTUnwrap(NSEvent.mouseEvent(with: type, location: location, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
            eventNumber: 0, clickCount: clicks, pressure: type == .leftMouseUp ? 0 : 1)))
    }

    private func makeWorkspace() throws -> (CorralWorkspaceView, NSWindow) {
        _ = NSApplication.shared
        let workspace = CorralWorkspaceView(tabs: [CorralTab(title: "Workspace", contentView: NSView())])
        let controller = CorralWindowController(workspaceView: workspace, contentRect: NSRect(x: 0, y: 0, width: 1400, height: 860))
        let window = try XCTUnwrap(controller.window)
        window.orderBack(nil)
        let space = CorralSidebarSpace(name: "Project")
        workspace.sidebar.setSpaces([space])
        workspace.sidebar.setAgents((0..<8).map { CorralSidebarAgent(name: "Session \($0)", spaceID: space.id, sessionID: SessionID("session-\($0)")) })
        window.contentView?.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        window.contentView?.layoutSubtreeIfNeeded()
        return (workspace, window)
    }
}
