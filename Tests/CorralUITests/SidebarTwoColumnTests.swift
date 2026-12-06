import AppKit
import CorralContracts
import CorralServices
@testable import CorralUI
import XCTest

/// Two columns put Agents in a second frosted card beside Spaces, each list at full height, while the window leaves
/// both cards 180pt and the stage 300pt; a narrower window shows the one-column sidebar exactly as before.
@MainActor
final class SidebarTwoColumnTests: XCTestCase {
    func testTwoColumnsShareTheWidthFromTheThresholdAndNarrowerWindowsShowTheOneColumnLayout() throws {
        let (workspace, controller) = makeWorkspace()
        let window = try XCTUnwrap(controller.window)
        defer { window.close() }
        populate(workspace.sidebar)
        let threshold = CorralWorkspaceView.twoColumnMinimumWidth
        XCTAssertEqual(threshold, 684, "two 180pt cards, a 300pt stage and four 6pt gutters")
        for width in [1400, 900, threshold, threshold - 1, 600, 520, 480, threshold, 1400] {
            let label = "\(Int(width))pt"
            workspace.setSidebarLayout(.singleColumn)
            resize(window, to: NSSize(width: width, height: 860))
            try assertOneColumn(workspace, "\(label), one column chosen")
            let oneColumn = frames(workspace)
            workspace.setSidebarLayout(.twoColumn)
            settle(window)
            XCTAssertEqual(workspace.sidebarLayout, .twoColumn)
            if width >= threshold {
                try assertTwoColumns(workspace, label)
            } else {
                try assertOneColumn(workspace, "\(label), two columns chosen")
                XCTAssertEqual(frames(workspace), oneColumn, "\(label): too narrow for two columns, the sidebar is the one-column layout")
            }
        }
        // Folds belong to one column: two columns show both lists, and one column brings the folds back.
        workspace.setSidebarLayout(.singleColumn)
        settle(window)
        for folds in [(false, true), (true, false), (false, false)] {
            workspace.sidebar.setSpacesExpanded(folds.0)
            workspace.sidebar.setAgentsExpanded(folds.1)
            settle(window)
            let folded = frames(workspace)
            workspace.setSidebarLayout(.twoColumn)
            settle(window)
            try assertTwoColumns(workspace, "two columns over folds \(folds)")
            workspace.setSidebarLayout(.singleColumn)
            settle(window)
            XCTAssertEqual([workspace.sidebar.spacesExpanded, workspace.sidebar.agentsExpanded], [folds.0, folds.1])
            XCTAssertEqual(frames(workspace), folded, "one column comes back with folds \(folds) as it was")
        }
    }

    func testOddWindowWidthsGiveBothCardsTheSameWholePointWidth() throws {
        let (workspace, controller) = makeWorkspace()
        let window = try XCTUnwrap(controller.window)
        defer { window.close() }
        populate(workspace.sidebar)
        workspace.setSidebarLayout(.twoColumn)
        for width in [threshold - 1, threshold, 685, 686, 687, 688, 689, 690, 685] {
            resize(window, to: NSSize(width: width, height: 540))
            let label = "\(Int(width))×540 at \(window.backingScaleFactor)x"
            guard width >= threshold else { try assertOneColumn(workspace, label); continue }
            try assertTwoColumns(workspace, label)
            let clips = try [workspace.sidebar.spacesTable, workspace.sidebar.agentsTable].map { windowRect(of: try scrollView($0).contentView) }
            XCTAssertLessThan(abs(clips[0].width - clips[1].width), 0.01, "\(label): the Spaces clip \(clips[0]) and the Agents clip \(clips[1]) share one width")
            XCTAssertEqual(windowRect(of: workspace.stageContainer).width, width - 2 * (((width - 324) / 2).rounded(.down) + 6) - 12, accuracy: 0.01,
                           "\(label): an odd point goes to the stage")
        }
    }

    func testCollapsingHidesBothCardsAndExpandingRestoresTheSavedLayout() throws {
        let (workspace, controller) = makeWorkspace()
        let window = try XCTUnwrap(controller.window)
        defer { window.close() }
        populate(workspace.sidebar)
        workspace.setSidebarLayout(.twoColumn)
        settle(window)
        try assertTwoColumns(workspace, "two columns")
        let collapse = workspace.titleBar.collapseButton
        let expand = try XCTUnwrap(descendants(of: workspace.tabBar).first { $0.accessibilityIdentifier() == "corral.sidebar.expand" } as? NSButton)
        try click(collapse, in: window)
        settle(window)
        XCTAssertTrue(workspace.isSidebarCollapsed)
        XCTAssertTrue(workspace.sidebarCard.isHidden, "collapsing hides the first card")
        XCTAssertTrue(workspace.sessionCard.isHidden, "and the second")
        XCTAssertEqual(windowRect(of: workspace.stageContainer).minX, 6, accuracy: 0.5, "the stage takes the sidebar's place")
        try click(expand, in: window)
        settle(window)
        XCTAssertFalse(workspace.isSidebarCollapsed)
        try assertTwoColumns(workspace, "expanded")

        try click(collapse, in: window)
        resize(window, to: NSSize(width: 600, height: 860))
        try click(expand, in: window)
        settle(window)
        try assertOneColumn(workspace, "expanded in a narrow window")
        XCTAssertEqual(workspace.sidebarLayout, .twoColumn, "the choice outlives the narrow window")
        resize(window, to: NSSize(width: 900, height: 860))
        try assertTwoColumns(workspace, "widened again")
    }

    func testThemeAndDisplayOptionChangesReachBothCards() throws {
        let previous = CorralAestheticTokens.themeMode
        defer { CorralAestheticTokens.themeMode = previous }
        let (workspace, controller) = makeWorkspace()
        let window = try XCTUnwrap(controller.window)
        defer { window.close() }
        workspace.setSidebarLayout(.twoColumn)
        settle(window)
        for (mode, appearance) in [(CorralThemeMode.dark, NSAppearance.Name.darkAqua), (.light, .aqua), (.dark, .darkAqua)] {
            workspace.setTheme(mode)
            for (name, card) in [("first", workspace.sidebarCard), ("second", workspace.sessionCard)] {
                XCTAssertEqual(card.material.appearance?.name, appearance, "\(mode): the \(name) card's material follows the theme")
                XCTAssertEqual(card.tint.layer?.backgroundColor, (card.material.isHidden ? CorralAestheticTokens.sidebarOpaque : CorralAestheticTokens.sidebarGlassTint).cgColor,
                               "\(mode): the \(name) card's tint")
            }
        }
        // Reduce Transparency and Increase Contrast arrive as this notification; both cards restyle from it.
        CorralAestheticTokens.themeMode = .light
        NSWorkspace.shared.notificationCenter.post(name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil)
        for card in [workspace.sidebarCard, workspace.sessionCard] { XCTAssertEqual(card.material.appearance?.name, .aqua) }
    }

    func testTwoColumnBottomUpListsRestOnTheirCardsAndTakeRealClicks() throws {
        let (workspace, controller) = makeWorkspace()
        let window = try XCTUnwrap(controller.window)
        defer { window.close() }
        let sidebar = workspace.sidebar
        let spaces = (0..<3).map { CorralSidebarSpace(name: "Project \($0)") }
        sidebar.setSpaces(spaces)
        sidebar.setAgents((0..<4).map { CorralSidebarAgent(name: "Session \($0)", spaceID: spaces[$0 % 3].id, sessionID: SessionID("session-\($0)")) })
        var clicked: [SessionID] = []
        workspace.onSelectAgent = { id, _ in clicked.append(id) }
        sidebar.setOrder(.bottomUp)
        workspace.setSidebarLayout(.twoColumn)
        for size in [NSSize(width: 1400, height: 860), NSSize(width: threshold, height: 540), NSSize(width: 1400, height: 860)] {
            resize(window, to: size)
            let label = "\(Int(size.width))×\(Int(size.height))"
            try assertTwoColumns(workspace, label)
            for (table, rows) in [(sidebar.spacesTable, sidebar.spaces.count), (sidebar.agentsTable, sidebar.agents.count)] {
                let clip = windowRect(of: try scrollView(table).contentView)
                XCTAssertEqual(windowRect(ofRow: rows - 1, in: table).minY, clip.minY, accuracy: 0.5, "\(label): the last row rests on the bottom of its column")
                for row in 0..<rows {
                    let rect = windowRect(ofRow: row, in: table), center = NSPoint(x: rect.midX, y: rect.midY)
                    XCTAssertTrue(clip.contains(rect), "\(label): row \(row) \(rect) is inside its clip \(clip)")
                    let hit = window.contentView?.hitTest(center)
                    XCTAssertTrue(hit === table || hit?.isDescendant(of: table) == true, "\(label): row \(row) is hit")
                    let menu = table.menu(for: try mouseEvent(.rightMouseDown, at: center, in: window))
                    if table === sidebar.agentsTable || sidebar.spaces[row].kind == .workspace { XCTAssertNotNil(menu, "\(label): row \(row) right-clicks") }
                    if table === sidebar.agentsTable {
                        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] { window.sendEvent(try mouseEvent(type, at: center, in: window)) }
                        XCTAssertEqual(clicked.last, sidebar.agents[row].sessionID, "\(label): a left-click opens agent row \(row)")
                    }
                }
            }
            // A left-click in the first column picks the Space whose agents the second column lists. The stock Spaces
            // table ignores synthesized presses while the test app is inactive, so the hit-tested row is selected as its press would.
            let favorites = try XCTUnwrap(sidebar.spaces.firstIndex { $0.kind == .favorites })
            let all = try XCTUnwrap(sidebar.spaces.firstIndex { $0.kind == .allSpaces })
            for (row, title) in [(favorites, "收藏的 Agents"), (sidebar.spaces.firstIndex { $0.name == "Project 1" } ?? 0, "Project 1 的 Agents"), (all, "Agents")] {
                let rect = windowRect(ofRow: row, in: sidebar.spacesTable), center = NSPoint(x: rect.midX, y: rect.midY)
                let hit = window.contentView?.hitTest(center)
                XCTAssertTrue(hit === sidebar.spacesTable || hit?.isDescendant(of: sidebar.spacesTable) == true, "\(label): Spaces row \(row) is hit")
                XCTAssertEqual(sidebar.spacesTable.row(at: sidebar.spacesTable.convert(center, from: nil)), row)
                sidebar.spacesTable.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false)
                XCTAssertEqual(sidebar.selectedSpaceID, sidebar.spaces[row].id, "\(label): the click selects \(sidebar.spaces[row].name)")
                XCTAssertEqual(try sectionHeaders(in: workspace.sessionCard).first?.title, title, "\(label): the second column is titled for it")
            }
        }

        // Scrollable full-height lists keep their distance from the bottom across updates and resizes.
        let many = (0..<30).map { CorralSidebarSpace(name: "Directory \($0)") }
        sidebar.setSpaces(many)
        sidebar.setAgents((0..<40).map { CorralSidebarAgent(name: "Agent \($0)", spaceID: many[$0 % 30].id, sessionID: SessionID("agent-\($0)")) })
        settle(window)
        try assertTwoColumns(workspace, "40 agents")
        for (table, distance) in [(sidebar.spacesTable, CGFloat(50)), (sidebar.agentsTable, 150)] {
            let scroll = try scrollView(table), clip = scroll.contentView
            XCTAssertGreaterThan(table.frame.height, clip.bounds.height, "the list scrolls")
            clip.scroll(to: NSPoint(x: 0, y: table.frame.height - distance - clip.bounds.height))
            scroll.reflectScrolledClipView(clip)
        }
        func distances() throws -> [CGFloat] { try [sidebar.spacesTable, sidebar.agentsTable].map { (try scrollView($0).documentView?.frame.height ?? 0) - (try scrollView($0).contentView.bounds.maxY) } }
        XCTAssertEqual(try distances(), [50, 150])
        sidebar.setSpaces(many + [CorralSidebarSpace(name: "Directory 30"), CorralSidebarSpace(name: "Directory 31")])
        sidebar.setAgents((0..<43).map { CorralSidebarAgent(name: "Agent \($0)", spaceID: many[$0 % 30].id, sessionID: SessionID("agent-\($0)")) })
        settle(window)
        XCTAssertEqual(try distances(), [50, 150], "an update keeps each list's distance from the bottom")
        resize(window, to: NSSize(width: 1400, height: 760))
        XCTAssertEqual(try distances(), [50, 150], "so does a resize")
        try assertTwoColumns(workspace, "after the resize")
    }

    // MARK: - Helpers

    private var threshold: CGFloat { CorralWorkspaceView.twoColumnMinimumWidth }

    /// Two cards of one whole-point width from the window's leading gutter, each list filling its own card, no fold
    /// chevrons, and the titlebar, tab bar and stage after the second card with exact gutters and the stage at 300pt or more.
    private func assertTwoColumns(_ workspace: CorralWorkspaceView, _ label: String) throws {
        let sidebar = workspace.sidebar, width = workspace.bounds.width
        XCTAssertTrue(sidebar.isTwoColumn, "\(label): two columns")
        XCTAssertFalse(workspace.sessionCard.isHidden, "\(label): the second card shows")
        let first = windowRect(of: workspace.sidebarCard), second = windowRect(of: workspace.sessionCard)
        let card = min(274, ((width - 324) / 2).rounded(.down))
        XCTAssertGreaterThanOrEqual(card, 180, label)
        XCTAssertEqual(first.width, card, accuracy: 0.01, "\(label): the first card is \(card)pt wide")
        XCTAssertLessThan(abs(second.width - first.width), 0.01, "\(label): both cards share one width: \(first) and \(second)")
        XCTAssertEqual(first.minX, 6, accuracy: 0.01, label)
        XCTAssertEqual(second.minX - first.maxX, 6, accuracy: 0.01, "\(label): one gutter between the cards")
        XCTAssertEqual(second.minY, first.minY, accuracy: 0.5, label)
        XCTAssertEqual(second.maxY, first.maxY, accuracy: 0.5, label)
        let stage = windowRect(of: workspace.stageContainer), titleBar = windowRect(of: workspace.titleBar)
        XCTAssertEqual(windowRect(of: workspace.tabBar).minX, second.maxX, accuracy: 0.01, "\(label): the tab bar starts after the second card")
        XCTAssertEqual(stage.minX - second.maxX, 6, accuracy: 0.01, "\(label): the stage follows one gutter later")
        XCTAssertEqual(width - stage.maxX, 6, accuracy: 0.01, "\(label): and ends one gutter from the edge")
        XCTAssertGreaterThanOrEqual(stage.width, 300, "\(label): the stage keeps 300pt")
        XCTAssertEqual(titleBar.maxX, second.maxX, accuracy: 0.01, "\(label): the titlebar spans both columns")
        let origins = [first.minX, first.maxX, second.minX, second.maxX, stage.minX, windowRect(of: workspace.tabBar).minX, titleBar.maxX]
        XCTAssertEqual(origins, origins.map { $0.rounded() }, "\(label): the column edges sit on whole points")
        let collapse = windowRect(of: workspace.titleBar.collapseButton), options = windowRect(of: workspace.titleBar.viewOptionsButton)
        XCTAssertTrue(titleBar.contains(collapse) && titleBar.contains(options) && options.maxX <= collapse.minX, "\(label): the titlebar controls sit side by side inside it")
        assertRect(windowRect(of: try scrollView(sidebar.spacesTable)), NSRect(x: first.minX, y: first.minY + CorralSidebarView.footerHeight, width: first.width,
                   height: first.height - CorralSidebarSectionHeader.height - CorralSidebarView.footerHeight), "\(label): Spaces fills its card above the footer")
        assertRect(windowRect(of: try scrollView(sidebar.agentsTable)), NSRect(x: second.minX, y: second.minY, width: second.width, height: second.height - CorralSidebarSectionHeader.height),
                   "\(label): Agents fills the second card below its header")
        for (header, card) in [(try XCTUnwrap(sectionHeaders(in: workspace.sidebarCard).first), first), (try XCTUnwrap(sectionHeaders(in: workspace.sessionCard).first), second)] {
            assertRect(windowRect(of: header), NSRect(x: card.minX, y: card.maxY - CorralSidebarSectionHeader.height, width: card.width, height: CorralSidebarSectionHeader.height),
                       "\(label): \(header.title) heads its card")
            XCTAssertTrue(chevron(of: header).isHidden, "\(label): \(header.title) shows no fold chevron")
        }
    }

    /// The one-column sidebar of before: one card, the column `min(280, max(180, w - 300))` wide with its gutter.
    private func assertOneColumn(_ workspace: CorralWorkspaceView, _ label: String) throws {
        let sidebar = workspace.sidebar, width = workspace.bounds.width
        XCTAssertFalse(sidebar.isTwoColumn, "\(label): one column")
        XCTAssertTrue(workspace.sessionCard.isHidden, "\(label): no second card")
        XCTAssertEqual(windowRect(of: workspace.sessionCard).width, 0, label)
        let column = min(280, max(180, width - 300)), card = windowRect(of: workspace.sidebarCard), stage = windowRect(of: workspace.stageContainer)
        XCTAssertEqual(card.minX, 6, accuracy: 0.5, label)
        XCTAssertEqual(card.width, column - 6, accuracy: 0.5, label)
        XCTAssertEqual(windowRect(of: workspace.tabBar).minX, card.maxX, accuracy: 0.5, label)
        XCTAssertEqual(stage.minX, card.maxX + 6, accuracy: 0.5, label)
        XCTAssertEqual(stage.width, width - column - 12, accuracy: 0.5, label)
        XCTAssertTrue(try scrollView(sidebar.agentsTable).isDescendant(of: sidebar), "\(label): Agents sits under Spaces")
        let headers = try sectionHeaders(in: workspace.sidebarCard)
        XCTAssertEqual(headers.count, 2, label)
        XCTAssertTrue(headers.allSatisfy { !chevron(of: $0).isHidden }, "\(label): both sections fold")
    }

    /// The sidebar's frames in window coordinates, cards to rows.
    private func frames(_ workspace: CorralWorkspaceView) -> [NSRect] {
        let views: [NSView] = [workspace.sidebarCard, workspace.sessionCard, workspace.titleBar, workspace.tabBar, workspace.stageContainer]
            + [workspace.sidebar.spacesTable, workspace.sidebar.agentsTable].compactMap(\.enclosingScrollView)
        return views.map(windowRect(of:)) + ((try? sectionHeaders(in: workspace)) ?? []).map(windowRect(of:))
    }

    private func sectionHeaders(in root: NSView) throws -> [CorralSidebarSectionHeader] {
        descendants(of: root).compactMap { $0 as? CorralSidebarSectionHeader }.filter { !$0.isHidden && $0.window != nil }
    }

    private func chevron(of header: CorralSidebarSectionHeader) -> NSView {
        header.subviews.first { $0 is NSImageView } ?? header
    }

    private func populate(_ sidebar: CorralSidebarView) {
        let spaces = (0..<12).map { CorralSidebarSpace(name: "Project \($0)") }
        sidebar.setSpaces(spaces)
        sidebar.setAgents((0..<24).map { CorralSidebarAgent(name: "Session \($0)", spaceID: spaces[$0 % 12].id, sessionID: SessionID("session-\($0)")) })
    }

    private func assertRect(_ actual: NSRect, _ expected: NSRect, _ message: String) {
        let delta = [actual.minX - expected.minX, actual.minY - expected.minY, actual.width - expected.width, actual.height - expected.height].map(abs).max() ?? 0
        XCTAssertLessThanOrEqual(delta, 0.5, "\(message): \(actual) is not \(expected)")
    }

    private func click(_ button: NSButton, in window: NSWindow) throws {
        let location = button.convert(NSPoint(x: button.bounds.midX, y: button.bounds.midY), to: nil)
        XCTAssertTrue(window.contentView?.hitTest(location) === button, "the click lands on \(button.accessibilityIdentifier())")
        NSApp.postEvent(try mouseEvent(.leftMouseUp, at: location, in: window), atStart: false) // the button's tracking loop takes the release
        window.sendEvent(try mouseEvent(.leftMouseDown, at: location, in: window))
    }

    private func resize(_ window: NSWindow, to size: NSSize) {
        window.setContentSize(size)
        settle(window)
        XCTAssertEqual(window.contentView?.bounds.size, size)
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

    /// Lays the window out and lets section and row motion finish.
    private func settle(_ window: NSWindow) {
        window.contentView?.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.6))
        window.contentView?.layoutSubtreeIfNeeded()
    }

    private func scrollView(_ table: NSTableView) throws -> NSScrollView { try XCTUnwrap(table.enclosingScrollView) }

    private func windowRect(of view: NSView) -> NSRect { view.convert(view.bounds, to: nil) }

    private func windowRect(ofRow row: Int, in table: NSTableView) -> NSRect { table.convert(table.rect(ofRow: row), to: nil) }

    private func descendants(of view: NSView) -> [NSView] {
        view.subviews.flatMap { [$0] + descendants(of: $0) }
    }
}
