import AppKit
import CorralContracts
import CorralServices
@testable import CorralUI
import XCTest

/// Bottom-up lists rest on the bottom edge of their viewport and measure scrolling from it; a direction switch
/// re-lays the lists in place while pin and favorite toggles keep their row motion.
@MainActor
final class SidebarBottomUpTests: XCTestCase {
    func testAShortBottomUpListHugsTheBottomAndARightClickHitsTheExactRow() throws {
        let (workspace, controller) = makeWorkspace()
        let window = try XCTUnwrap(controller.window)
        defer { window.close() }
        let sidebar = workspace.sidebar
        let spaces = (0..<3).map { CorralSidebarSpace(name: "Project \($0)") }
        sidebar.setSpaces(spaces)
        sidebar.setAgents((0..<3).map { CorralSidebarAgent(name: "Session \($0)", spaceID: spaces[$0].id, sessionID: SessionID("session-\($0)")) })
        settle(window)
        let table = sidebar.agentsTable
        let viewport = try windowRect(of: scrollView(containing: table, in: sidebar))
        XCTAssertGreaterThan(viewport.height, 6 * CorralSidebarView.agentRowHeight, "the fixture leaves room above the rows")
        XCTAssertEqual(windowRect(ofRow: 0, in: table).maxY, viewport.maxY, accuracy: 0.5, "top-down rows start at the top edge")

        sidebar.setOrder(.bottomUp)
        settle(window)
        XCTAssertEqual(sidebar.agents.map(\.name), ["Session 2", "Session 1", "Session 0"])
        XCTAssertEqual(windowRect(ofRow: 2, in: table).minY, viewport.minY, accuracy: 0.5, "the last row sits on the bottom edge")
        XCTAssertEqual(windowRect(ofRow: 0, in: table).maxY, viewport.minY + 3 * CorralSidebarView.agentRowHeight, accuracy: 0.5,
                       "the rows stack up from the bottom edge")
        for row in 0..<3 {
            let rect = windowRect(ofRow: row, in: table)
            let location = NSPoint(x: rect.midX, y: rect.midY)
            let hit = window.contentView?.hitTest(location)
            XCTAssertTrue(hit === table || hit?.isDescendant(of: table) == true, "row \(row): the right-click lands on the Agents table")
            XCTAssertNotNil(table.menu(for: try rightMouseDown(at: location, in: window)), "row \(row) opens its menu")
            XCTAssertEqual(table.selectedRow, row, "row \(row): the right-click resolves the row under the pointer")
        }
        let gap = NSPoint(x: viewport.midX, y: viewport.maxY - 10)
        XCTAssertNil(table.menu(for: try rightMouseDown(at: gap, in: window)), "the empty space above the rows opens no row menu")

        let spacesTable = sidebar.spacesTable
        let spacesViewport = try windowRect(of: scrollView(containing: spacesTable, in: sidebar))
        XCTAssertEqual(sidebar.spaces.map(\.name), ["Project 2", "Project 1", "Project 0", "收藏", "All Spaces"])
        XCTAssertGreaterThan(spacesViewport.minY, viewport.maxY, "Spaces stay stacked above Agents")
        XCTAssertEqual(windowRect(ofRow: 4, in: spacesTable).minY, spacesViewport.minY, accuracy: 0.5, "All Spaces sits on the Spaces bottom edge")
        for row in 0..<3 {
            let rect = windowRect(ofRow: row, in: spacesTable)
            let menu = spacesTable.menu(for: try rightMouseDown(at: NSPoint(x: rect.midX, y: rect.midY), in: window))
            XCTAssertEqual(menu?.title, sidebar.spaces[row].name, "Spaces row \(row): the right-click opens that directory's menu")
        }
    }

    func testAScrollableBottomUpListKeepsItsDistanceFromTheBottomAcrossUpdates() throws {
        let (workspace, controller) = makeWorkspace()
        let window = try XCTUnwrap(controller.window)
        defer { window.close() }
        let sidebar = workspace.sidebar
        var agents = (0..<40).map { CorralSidebarAgent(name: "Session \($0)", sessionID: SessionID("session-\($0)")) }
        sidebar.setOrder(.bottomUp)
        sidebar.setAgents(agents)
        settle(window)
        let table = sidebar.agentsTable
        let scroll = try scrollView(containing: table, in: sidebar)
        let clip = scroll.contentView
        XCTAssertGreaterThan(table.frame.height, clip.bounds.height + 200, "the fixture scrolls")
        XCTAssertEqual(distanceFromBottom(scroll), 0, accuracy: 0.5, "a bottom-up list opens at its bottom edge")
        XCTAssertEqual(bottomRowName(in: sidebar, scroll: scroll), "Session 0")

        clip.scroll(to: NSPoint(x: 0, y: table.frame.height - clip.bounds.height - 150)) // the user scrolls up a little
        scroll.reflectScrolledClipView(clip)
        let anchored = bottomRowName(in: sidebar, scroll: scroll)
        XCTAssertNotNil(anchored)
        XCTAssertEqual(distanceFromBottom(scroll), 150, accuracy: 0.5)

        agents += (40..<43).map { CorralSidebarAgent(name: "Session \($0)", sessionID: SessionID("session-\($0)")) }
        sidebar.setAgents(agents)
        settle(window)
        XCTAssertEqual(sidebar.agents.first?.name, "Session 42", "new agents join at the far (top) end")
        XCTAssertEqual(distanceFromBottom(scroll), 150, accuracy: 0.5, "adding agents keeps the distance from the bottom")
        XCTAssertEqual(bottomRowName(in: sidebar, scroll: scroll), anchored, "the rows the user sees stay put")

        agents.removeLast(5)
        sidebar.setAgents(agents)
        settle(window)
        XCTAssertEqual(distanceFromBottom(scroll), 150, accuracy: 0.5, "removing agents keeps the distance from the bottom")
        XCTAssertEqual(bottomRowName(in: sidebar, scroll: scroll), anchored)

        agents[10].status = .working
        sidebar.setAgents(agents)
        settle(window)
        XCTAssertEqual(distanceFromBottom(scroll), 150, accuracy: 0.5, "a status change keeps it too")

        window.setContentSize(NSSize(width: 1400, height: 760))
        settle(window)
        XCTAssertEqual(distanceFromBottom(scroll), 150, accuracy: 0.5, "a shorter viewport keeps the distance from the bottom")
        XCTAssertEqual(bottomRowName(in: sidebar, scroll: scroll), anchored)

        // Spaces scroll past nine rows and keep their distance from the bottom the same way.
        var spaces = (10..<22).map { CorralSidebarSpace(name: "Project \($0)") }
        sidebar.setSpaces(spaces)
        settle(window)
        let spacesScroll = try scrollView(containing: sidebar.spacesTable, in: sidebar)
        XCTAssertGreaterThan(sidebar.spacesTable.frame.height, spacesScroll.contentView.bounds.height + 60, "the Spaces fixture scrolls")
        XCTAssertEqual(distanceFromBottom(spacesScroll), 0, accuracy: 0.5, "All Spaces shows first, at the bottom edge")
        spacesScroll.contentView.scroll(to: NSPoint(x: 0, y: sidebar.spacesTable.frame.height - spacesScroll.contentView.bounds.height - 50))
        spacesScroll.reflectScrolledClipView(spacesScroll.contentView)
        spaces += (22..<24).map { CorralSidebarSpace(name: "Project \($0)") }
        sidebar.setSpaces(spaces)
        settle(window)
        XCTAssertEqual(sidebar.spaces.first?.name, "Project 23")
        XCTAssertEqual(distanceFromBottom(spacesScroll), 50, accuracy: 0.5, "new directories keep the Spaces distance from the bottom")
    }

    func testSwitchingDirectionReloadsInPlaceWhilePinAndFavoriteTogglesSlide() throws {
        let (workspace, controller) = makeWorkspace()
        let window = try XCTUnwrap(controller.window)
        defer { window.close() }
        let sidebar = workspace.sidebar
        var spaces = (0..<4).map { CorralSidebarSpace(name: "Project \($0)") }
        var agents = (0..<4).map { CorralSidebarAgent(name: "Session \($0)", spaceID: spaces[$0].id, sessionID: SessionID("session-\($0)")) }
        sidebar.setSpaces(spaces)
        sidebar.setAgents(agents)
        settle(window)
        sidebar.agentsTable.selectRowIndexes(IndexSet(integer: 1), byExtendingSelection: false)
        let selectedAgent = sidebar.agents[1].id

        for order in [SidebarOrder.bottomUp, .topDown, .bottomUp] {
            sidebar.setOrder(order)
            XCTAssertFalse(hasInFlightMotion(in: sidebar.spacesTable) || hasInFlightMotion(in: sidebar.agentsTable),
                           "switching to \(order) reloads without row motion")
            XCTAssertEqual(sidebar.selectedSpaceID, CorralSidebarSpace.allSpacesID)
            XCTAssertEqual(sidebar.spacesTable.selectedRow, order == .bottomUp ? 5 : 0, "All Spaces stays selected")
            XCTAssertEqual(sidebar.agentsTable.selectedRow, sidebar.agents.firstIndex { $0.id == selectedAgent }, "the selected agent stays selected")
            settle(window)
        }

        for (index, order) in [(2, SidebarOrder.bottomUp), (3, .topDown)] {
            sidebar.setOrder(order)
            settle(window)
            spaces[index].isPinned = true
            sidebar.setSpaces(spaces)
            XCTAssertTrue(hasInFlightMotion(in: sidebar.spacesTable), "pinning slides the row in \(order)")
            settle(window)
            agents[index].isFavorite = true
            sidebar.setAgents(agents)
            XCTAssertTrue(hasInFlightMotion(in: sidebar.agentsTable), "favoriting slides the row in \(order)")
            settle(window)
        }
        XCTAssertEqual(sidebar.spaces.map(\.name), ["All Spaces", "收藏", "Project 2", "Project 3", "Project 0", "Project 1"])
        XCTAssertEqual(sidebar.agents.map(\.name), ["Session 2", "Session 3", "Session 0", "Session 1"])
    }

    func testShrinkingAndRestoringTheWindowKeepsBottomUpListsInsideTheCard() throws {
        let (workspace, controller) = makeWorkspace()
        let window = try XCTUnwrap(controller.window)
        defer { window.close() }
        let sidebar = workspace.sidebar
        let spaces = (0..<3).map { CorralSidebarSpace(name: "Project \($0)") }
        sidebar.setSpaces(spaces)
        sidebar.setAgents((0..<4).map { CorralSidebarAgent(name: "Session \($0)", spaceID: spaces[$0 % 3].id, sessionID: SessionID("session-\($0)")) })
        var clicked: [SessionID] = []
        workspace.onSelectAgent = { id, _ in clicked.append(id) }
        settle(window)
        let spacesScroll = try scrollView(containing: sidebar.spacesTable, in: sidebar)
        let agentsScroll = try scrollView(containing: sidebar.agentsTable, in: sidebar)
        func viewports() -> [NSRect] { [spacesScroll, spacesScroll.contentView, agentsScroll, agentsScroll.contentView].map(windowRect(of:)) }
        let large = NSSize(width: 1400, height: 860), small = NSSize(width: 480, height: 540)
        resize(window, to: small)
        let smallTopDown = viewports()
        resize(window, to: large)
        let largeTopDown = viewports()

        sidebar.setOrder(.bottomUp)
        settle(window)
        for round in 1...3 {
            for (size, expected) in [(small, smallTopDown), (large, largeTopDown)] {
                resize(window, to: size)
                let label = "round \(round) at \(Int(size.width))×\(Int(size.height))"
                XCTAssertEqual(viewports(), expected, "\(label): bottom-up lists keep the top-down scroll and clip frames")
                let card = windowRect(of: workspace.sidebarCard)
                for frame in viewports() {
                    XCTAssertGreaterThanOrEqual(frame.minY, card.minY + CorralSidebarView.footerHeight, "\(label): \(frame) sits above the footer")
                    XCTAssertLessThanOrEqual(frame.maxY, card.maxY, "\(label): \(frame) stays inside the card")
                }
                let agentsClip = windowRect(of: agentsScroll.contentView)
                XCTAssertEqual(windowRect(ofRow: sidebar.agents.count - 1, in: sidebar.agentsTable).minY, agentsClip.minY, accuracy: 0.5,
                               "\(label): the last agent rests on the bottom edge")
                for row in sidebar.agents.indices {
                    let rect = windowRect(ofRow: row, in: sidebar.agentsTable)
                    XCTAssertTrue(agentsClip.contains(rect), "\(label): agent row \(row) \(rect) is inside its clip \(agentsClip)")
                    let center = NSPoint(x: rect.midX, y: rect.midY)
                    let hit = window.contentView?.hitTest(center)
                    XCTAssertTrue(hit === sidebar.agentsTable || hit?.isDescendant(of: sidebar.agentsTable) == true, "\(label): agent row \(row) is hit")
                    XCTAssertNotNil(sidebar.agentsTable.menu(for: try mouseEvent(.rightMouseDown, at: center, in: window)), "\(label): agent row \(row) right-clicks")
                    XCTAssertEqual(sidebar.agentsTable.selectedRow, row, "\(label): the right-click resolves agent row \(row)")
                    for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] { window.sendEvent(try mouseEvent(type, at: center, in: window)) }
                    XCTAssertEqual(clicked.last, sidebar.agents[row].sessionID, "\(label): a left-click opens agent row \(row)")
                }
                let spacesClip = windowRect(of: spacesScroll.contentView)
                for row in sidebar.spaces.indices {
                    let rect = windowRect(ofRow: row, in: sidebar.spacesTable)
                    XCTAssertTrue(spacesClip.contains(rect), "\(label): Spaces row \(row) \(rect) is inside its clip \(spacesClip)")
                    let center = NSPoint(x: rect.midX, y: rect.midY)
                    let hit = window.contentView?.hitTest(center)
                    XCTAssertTrue(hit === sidebar.spacesTable || hit?.isDescendant(of: sidebar.spacesTable) == true, "\(label): Spaces row \(row) is hit")
                    if sidebar.spaces[row].kind == .workspace {
                        XCTAssertEqual(sidebar.spacesTable.menu(for: try mouseEvent(.rightMouseDown, at: center, in: window))?.title, sidebar.spaces[row].name,
                                       "\(label): Spaces row \(row) right-clicks")
                    }
                }
            }
        }

        sidebar.setAgentsExpanded(false) // folding Agents collapses its scroll view, inset and all
        settle(window)
        XCTAssertEqual(agentsScroll.frame.height, 0, "a folded bottom-up Agents list takes no height")
        sidebar.setAgentsExpanded(true)
        settle(window)
        XCTAssertEqual(viewports(), largeTopDown, "unfolding restores the top-down frames")
        XCTAssertEqual(windowRect(ofRow: sidebar.agents.count - 1, in: sidebar.agentsTable).minY, windowRect(of: agentsScroll).minY, accuracy: 0.5)
    }

    // MARK: - Helpers

    private func resize(_ window: NSWindow, to size: NSSize) {
        window.setContentSize(size)
        settle(window)
    }

    private func mouseEvent(_ type: NSEvent.EventType, at location: NSPoint, in window: NSWindow) throws -> NSEvent {
        try XCTUnwrap(NSEvent.mouseEvent(with: type, location: location, modifierFlags: [],
                                         timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                         context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
    }

    private func makeWorkspace() -> (CorralWorkspaceView, CorralWindowController) {
        _ = NSApplication.shared
        let workspace = CorralWorkspaceView(tabs: [CorralTab(title: "Workspace", contentView: NSView())])
        let controller = CorralWindowController(workspaceView: workspace, contentRect: NSRect(x: 0, y: 0, width: 1400, height: 860))
        controller.window?.orderBack(nil)
        return (workspace, controller)
    }

    /// Lays the window out and lets any row motion finish, so the next check sees only what follows.
    private func settle(_ window: NSWindow) {
        window.contentView?.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.6))
        window.contentView?.layoutSubtreeIfNeeded()
    }

    private func scrollView(containing table: NSTableView, in sidebar: CorralSidebarView) throws -> NSScrollView {
        try XCTUnwrap(descendants(of: sidebar).compactMap { $0 as? NSScrollView }.first { $0.documentView === table })
    }

    private func windowRect(of view: NSView) -> NSRect { view.convert(view.bounds, to: nil) }

    private func windowRect(ofRow row: Int, in table: NSTableView) -> NSRect { table.convert(table.rect(ofRow: row), to: nil) }

    private func distanceFromBottom(_ scroll: NSScrollView) -> CGFloat {
        (scroll.documentView?.frame.height ?? 0) - scroll.contentView.bounds.maxY
    }

    private func bottomRowName(in sidebar: CorralSidebarView, scroll: NSScrollView) -> String? {
        let row = sidebar.agentsTable.row(at: NSPoint(x: 10, y: scroll.contentView.bounds.maxY - 1))
        return sidebar.agents.indices.contains(row) ? sidebar.agents[row].name : nil
    }

    private func rightMouseDown(at location: NSPoint, in window: NSWindow) throws -> NSEvent {
        try XCTUnwrap(NSEvent.mouseEvent(with: .rightMouseDown, location: location, modifierFlags: [],
                                         timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                         context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
    }

    private func hasInFlightMotion(in root: NSView) -> Bool {
        CATransaction.flush()
        RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        return ([root] + descendants(of: root)).compactMap(\.layer).contains { layer in
            if !(layer.animationKeys() ?? []).isEmpty { return true }
            guard let presentation = layer.presentation() else { return false }
            return hypot(presentation.position.x - layer.position.x, presentation.position.y - layer.position.y) > 0.5
        }
    }

    private func descendants(of view: NSView) -> [NSView] {
        view.subviews.flatMap { [$0] + descendants(of: $0) }
    }
}
