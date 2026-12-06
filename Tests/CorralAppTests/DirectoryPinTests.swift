import AppKit
import CorralContracts
import CorralProtocol
import CorralServices
import CorralUI
import Foundation
import XCTest
@testable import CorralApp

/// Directory rows pin from a real right-click: pinned directories lead the list and the pin is kept in workspace.json
/// by full path, even while the directory has no live session. Bottom-up order (the titlebar's view options) mirrors
/// both lists, so pinned rows sit just above 收藏 / All Spaces and favorite agents at the bottom. The Spaces header's
/// jump button scrolls All Spaces back to that anchored edge and touches nothing else: no selection, no wire traffic.
/// Two columns (also a view option, kept in preferences.json) put Agents in a second card while the window is wide enough.
@MainActor
final class DirectoryPinTests: XCTestCase {
    private let deviceID = DeviceID("corral-native-development-endpoint")
    private let directories = ["/work/beta": "b1", "/work/alpha": "a1", "/work/gamma": "g1"]

    func testRightClickPinsAndUnpinsADirectoryAndPersistsIt() async throws {
        let fixture = try await makeFixture()
        defer { cleanup(fixture) }
        let sidebar = fixture.coordinator.workspaceView.sidebar
        XCTAssertEqual(sidebar.spaces.map(\.name), ["All Spaces", "收藏", "alpha", "beta", "gamma"])
        XCTAssertNil(try rightClickMenu(onRow: 0, in: fixture), "All Spaces cannot be pinned")
        XCTAssertNil(try rightClickMenu(onRow: 1, in: fixture), "收藏 cannot be pinned")

        try choose("固定", onSpace: "gamma", expecting: ["新建 Agent", "固定"], in: fixture)
        let gammaFirst = await waitUntil { sidebar.spaces.map(\.name) == ["All Spaces", "收藏", "gamma", "alpha", "beta"] }
        XCTAssertTrue(gammaFirst, "a pinned directory leads the unpinned ones: \(sidebar.spaces.map(\.name))")
        XCTAssertEqual(pinnedRows(in: sidebar), ["gamma"], "only the pinned row shows the pin")
        XCTAssertEqual(try savedPins(fixture), ["/work/gamma"])

        try choose("固定", onSpace: "beta", expecting: ["新建 Agent", "固定"], in: fixture)
        let pinnedAlphabetically = await waitUntil { sidebar.spaces.map(\.name) == ["All Spaces", "收藏", "beta", "gamma", "alpha"] }
        XCTAssertTrue(pinnedAlphabetically, "pinned directories sort alphabetically among themselves: \(sidebar.spaces.map(\.name))")
        XCTAssertEqual(Set(pinnedRows(in: sidebar)), ["beta", "gamma"])

        try choose("取消固定", onSpace: "gamma", expecting: ["新建 Agent", "取消固定"], in: fixture)
        let unpinned = await waitUntil { sidebar.spaces.map(\.name) == ["All Spaces", "收藏", "beta", "alpha", "gamma"] }
        XCTAssertTrue(unpinned, "an unpinned directory returns to the alphabetical rows: \(sidebar.spaces.map(\.name))")
        XCTAssertEqual(pinnedRows(in: sidebar), ["beta"])
        XCTAssertEqual(try savedPins(fixture), ["/work/beta"])
    }

    func testAPinnedDirectoryWithoutLiveSessionsComesBackPinned() async throws {
        let fixture = try await makeFixture()
        defer { cleanup(fixture) }
        let sidebar = fixture.coordinator.workspaceView.sidebar
        try choose("固定", onSpace: "gamma", expecting: ["新建 Agent", "固定"], in: fixture)
        let pinned = await waitUntil { sidebar.spaces.map(\.name) == ["All Spaces", "收藏", "gamma", "alpha", "beta"] }
        XCTAssertTrue(pinned)

        try await fixture.link.emit(.control(.listing(listing(sequence: 2, sessions: directories.filter { $0.key != "/work/gamma" }))))
        let gone = await waitUntil { sidebar.spaces.map(\.name) == ["All Spaces", "收藏", "alpha", "beta"] }
        XCTAssertTrue(gone, "a directory without sessions leaves the list")
        XCTAssertEqual(try savedPins(fixture), ["/work/gamma"], "its pin stays saved")

        try await fixture.link.emit(.control(.listing(listing(sequence: 3, sessions: directories))))
        let back = await waitUntil { sidebar.spaces.map(\.name) == ["All Spaces", "收藏", "gamma", "alpha", "beta"] }
        XCTAssertTrue(back, "it returns pinned: \(sidebar.spaces.map(\.name))")
        XCTAssertEqual(pinnedRows(in: sidebar), ["gamma"])
    }

    func testPinningKeepsTheFavoritesSpaceSelected() async throws {
        let fixture = try await makeFixture()
        defer { cleanup(fixture) }
        let sidebar = fixture.coordinator.workspaceView.sidebar
        sidebar.spacesTable.selectRowIndexes(IndexSet(integer: 1), byExtendingSelection: false) // the user picks 收藏
        XCTAssertEqual(sidebar.selectedSpaceID, CorralSidebarSpace.favoritesID)

        try choose("固定", onSpace: "gamma", expecting: ["新建 Agent", "固定"], in: fixture)
        let pinned = await waitUntil { sidebar.spaces.map(\.name) == ["All Spaces", "收藏", "gamma", "alpha", "beta"] }
        XCTAssertTrue(pinned)
        XCTAssertEqual(sidebar.selectedSpaceID, CorralSidebarSpace.favoritesID, "pinning another row keeps 收藏 selected")
        XCTAssertEqual(sidebar.spacesTable.selectedRow, 1)

        try await fixture.link.emit(.control(.listing(listing(sequence: 2, sessions: directories))))
        try? await Task.sleep(for: .milliseconds(300)) // a later catalog refresh runs the same sidebar update
        XCTAssertEqual(sidebar.selectedSpaceID, CorralSidebarSpace.favoritesID, "a catalog refresh keeps 收藏 selected too")
        XCTAssertEqual(sidebar.spacesTable.selectedRow, 1)
    }

    func testAMenuLeftOpenAcrossAChangeSetsItsOwnStateInsteadOfToggling() async throws {
        let fixture = try await makeFixture()
        defer { cleanup(fixture) }
        let sidebar = fixture.coordinator.workspaceView.sidebar
        let gamma = try XCTUnwrap(sidebar.spaces.firstIndex { $0.name == "gamma" })
        let stalePin = try XCTUnwrap(try rightClickMenu(onRow: gamma, in: fixture)?.items.first { $0.title == "固定" })
        try choose("固定", onSpace: "gamma", expecting: ["新建 Agent", "固定"], in: fixture)
        let pinned = await waitUntil { (try? self.savedPins(fixture)) == ["/work/gamma"] }
        XCTAssertTrue(pinned)
        XCTAssertTrue(NSApp.sendAction(try XCTUnwrap(stalePin.action), to: stalePin.target, from: stalePin))
        try? await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(try savedPins(fixture), ["/work/gamma"], "a stale 固定 pins again; it never unpins")
        XCTAssertEqual(pinnedRows(in: sidebar), ["gamma"])

        let staleUnpin = try XCTUnwrap(try rightClickMenu(onRow: 2, in: fixture)?.items.first { $0.title == "取消固定" })
        try choose("取消固定", onSpace: "gamma", expecting: ["新建 Agent", "取消固定"], in: fixture)
        let unpinned = await waitUntil { (try? self.savedPins(fixture)) == [] }
        XCTAssertTrue(unpinned)
        XCTAssertTrue(NSApp.sendAction(try XCTUnwrap(staleUnpin.action), to: staleUnpin.target, from: staleUnpin))
        try? await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(try savedPins(fixture), [], "a stale 取消固定 unpins again; it never pins")
        XCTAssertEqual(pinnedRows(in: sidebar), [])
    }

    func testDirectoriesWithTheSameNameKeepTheirOrderAcrossUnrelatedPins() async throws {
        let sessions = ["/work/left/Twin": "left-twin", "/work/right/Twin": "right-twin", "/work/c/twin": "case-twin",
                        "/work/x/Twin": "x-twin", "/work/y/TWIN": "upper-twin", "/work/Zulu": "zulu"]
        let topDown = ["case-twin", "left-twin", "right-twin", "x-twin", "upper-twin"]
        for order in [SidebarOrder.topDown, .bottomUp] {
            let expected: [String] = order == .bottomUp ? topDown.reversed() : topDown
            let fixture = try await makeFixture(sessions: sessions, order: order)
            defer { cleanup(fixture) }
            let sidebar = fixture.coordinator.workspaceView.sidebar
            sidebar.selectSpace(id: CorralSidebarSpace.allSpacesID) // list every directory's agent, to tell the twin rows apart
            // Same name (case-insensitively), so the full path decides: /work/c/twin, left/Twin, right/Twin, x/Twin, y/TWIN.
            func twinOrder() -> [String] {
                sidebar.spaces.filter { $0.name.lowercased() == "twin" }.compactMap { space in sidebar.agents.first { $0.spaceID == space.id }?.name }
            }
            func readingTopDown() -> [String] { (order == .bottomUp ? sidebar.spaces.reversed() : sidebar.spaces).map(\.name) }
            XCTAssertEqual(twinOrder(), expected, "\(order)")
            for round in 1...8 {
                try choose("固定", onSpace: "Zulu", expecting: ["新建 Agent", "固定"], in: fixture)
                let pinned = await waitUntil { readingTopDown().dropFirst(2).first == "Zulu" }
                XCTAssertTrue(pinned, "\(order): \(sidebar.spaces.map(\.name))")
                XCTAssertEqual(twinOrder(), expected, "\(order) round \(round): pinning Zulu")
                try choose("取消固定", onSpace: "Zulu", expecting: ["新建 Agent", "取消固定"], in: fixture)
                let unpinned = await waitUntil { readingTopDown().last == "Zulu" }
                XCTAssertTrue(unpinned)
                XCTAssertEqual(twinOrder(), expected, "\(order) round \(round): unpinning Zulu")
                try await fixture.link.emit(.control(.listing(listing(sequence: UInt64(round + 1), sessions: sessions))))
                try? await Task.sleep(for: .milliseconds(50))
                XCTAssertEqual(twinOrder(), expected, "\(order) round \(round): catalog refresh")
            }
        }
    }

    // MARK: - Bottom-up order

    func testTheViewOptionsMenuFlipsBothListsAndKeepsTheChoice() async throws {
        let fixture = try await makeFixture()
        defer { cleanup(fixture) }
        let sidebar = fixture.coordinator.workspaceView.sidebar
        sidebar.selectSpace(id: CorralSidebarSpace.allSpacesID) // list every directory's agent
        let topDownAgents = sidebar.agents.map(\.name)
        XCTAssertEqual(topDownAgents.count, 3)
        XCTAssertEqual(try chooseViewOption("自下往上", in: fixture), ["✓自上而下", "自下往上", "", "✓单列", "双列"], "the menu marks the current direction and layout")
        XCTAssertEqual(sidebar.spaces.map(\.name), ["gamma", "beta", "alpha", "收藏", "All Spaces"], "Spaces mirror")
        XCTAssertEqual(sidebar.agents.map(\.name), topDownAgents.reversed(), "Agents mirror")
        let savedBottomUp = await waitUntil { (try? self.savedOrder(fixture)) == "bottomUp" }
        XCTAssertTrue(savedBottomUp, "the direction is kept in preferences.json")

        XCTAssertEqual(try chooseViewOption("自上而下", in: fixture), ["自上而下", "✓自下往上", "", "✓单列", "双列"])
        XCTAssertEqual(sidebar.spaces.map(\.name), ["All Spaces", "收藏", "alpha", "beta", "gamma"])
        XCTAssertEqual(sidebar.agents.map(\.name), topDownAgents)
        let savedTopDown = await waitUntil { (try? self.savedOrder(fixture)) == "topDown" }
        XCTAssertTrue(savedTopDown)
    }

    func testBottomUpPinsSitJustAboveTheVirtualRowsAndFavoritesAtTheBottom() async throws {
        let fixture = try await makeFixture(order: .bottomUp)
        defer { cleanup(fixture) }
        let sidebar = fixture.coordinator.workspaceView.sidebar
        XCTAssertEqual(sidebar.spaces.map(\.name), ["gamma", "beta", "alpha", "收藏", "All Spaces"], "a stored bottom-up choice opens mirrored")
        XCTAssertNil(try rightClickMenu(onRow: 4, in: fixture), "All Spaces cannot be pinned")
        XCTAssertNil(try rightClickMenu(onRow: 3, in: fixture), "收藏 cannot be pinned")

        try choose("固定", onSpace: "gamma", expecting: ["新建 Agent", "固定"], in: fixture)
        let gammaPinned = await waitUntil { sidebar.spaces.map(\.name) == ["beta", "alpha", "gamma", "收藏", "All Spaces"] }
        XCTAssertTrue(gammaPinned, "a pinned directory sits just above 收藏: \(sidebar.spaces.map(\.name))")
        try choose("固定", onSpace: "beta", expecting: ["新建 Agent", "固定"], in: fixture)
        let bothPinned = await waitUntil { sidebar.spaces.map(\.name) == ["alpha", "gamma", "beta", "收藏", "All Spaces"] }
        XCTAssertTrue(bothPinned, "pinned directories mirror their alphabetical order: \(sidebar.spaces.map(\.name))")
        XCTAssertEqual(Set(pinnedRows(in: sidebar)), ["beta", "gamma"])
        try choose("取消固定", onSpace: "gamma", expecting: ["新建 Agent", "取消固定"], in: fixture)
        let gammaUnpinned = await waitUntil { sidebar.spaces.map(\.name) == ["gamma", "alpha", "beta", "收藏", "All Spaces"] }
        XCTAssertTrue(gammaUnpinned, "an unpinned directory returns to the mirrored alphabetical rows: \(sidebar.spaces.map(\.name))")
        XCTAssertEqual(try savedPins(fixture), ["/work/beta"])

        sidebar.selectSpace(id: CorralSidebarSpace.allSpacesID) // list every directory's agent
        let topDownAgents = sidebar.agents.reversed().map(\.name)
        XCTAssertEqual(topDownAgents.count, 3)
        let favorite = try XCTUnwrap(sidebar.agents.firstIndex { $0.name == topDownAgents[1] })
        let menu = try XCTUnwrap(try rightClickMenu(onRow: favorite, in: fixture, table: sidebar.agentsTable))
        let item = try XCTUnwrap(menu.items.first { $0.title == "收藏" })
        XCTAssertTrue(NSApp.sendAction(try XCTUnwrap(item.action), to: item.target, from: item))
        let favoriteAtBottom = await waitUntil { sidebar.agents.map(\.name) == [topDownAgents[2], topDownAgents[0], topDownAgents[1]] }
        XCTAssertTrue(favoriteAtBottom, "a favorite agent sits at the bottom: \(sidebar.agents.map(\.name))")
    }

    func testBottomUpPinningKeepsTheSelectedSpace() async throws {
        let fixture = try await makeFixture(order: .bottomUp)
        defer { cleanup(fixture) }
        let sidebar = fixture.coordinator.workspaceView.sidebar
        let alpha = try XCTUnwrap(sidebar.spaces.first { $0.name == "alpha" }?.id)
        for (selection, label) in [(CorralSidebarSpace.allSpacesID, "All Spaces"), (CorralSidebarSpace.favoritesID, "收藏"), (alpha, "alpha")] {
            sidebar.spacesTable.selectRowIndexes(IndexSet(integer: try XCTUnwrap(sidebar.spaces.firstIndex { $0.id == selection })),
                                                 byExtendingSelection: false) // the user picks it
            XCTAssertEqual(sidebar.selectedSpaceID, selection)
            func assertKept(_ step: String) {
                XCTAssertEqual(sidebar.selectedSpaceID, selection, "\(step) keeps \(label) selected")
                XCTAssertEqual(sidebar.spacesTable.selectedRow, sidebar.spaces.firstIndex { $0.id == selection }, "\(step): \(label)'s row stays highlighted")
            }
            try choose("固定", onSpace: "gamma", expecting: ["新建 Agent", "固定"], in: fixture)
            let pinned = await waitUntil { sidebar.spaces.map(\.name) == ["beta", "alpha", "gamma", "收藏", "All Spaces"] }
            XCTAssertTrue(pinned)
            assertKept("pinning")
            try choose("取消固定", onSpace: "gamma", expecting: ["新建 Agent", "取消固定"], in: fixture)
            let unpinned = await waitUntil { sidebar.spaces.map(\.name) == ["gamma", "beta", "alpha", "收藏", "All Spaces"] }
            XCTAssertTrue(unpinned)
            assertKept("unpinning")
            try await fixture.link.emit(.control(.listing(listing(sequence: 2, sessions: directories))))
            try? await Task.sleep(for: .milliseconds(300)) // a later catalog refresh runs the same sidebar update
            assertKept("a catalog refresh")
        }
    }

    func testTheSpacesJumpScrollsAllSpacesToItsEdgeAndTouchesNothingElse() async throws {
        let fixture = try await makeFixture(sessions: manyDirectories)
        defer { cleanup(fixture) }
        let sidebar = fixture.coordinator.workspaceView.sidebar
        // A directory far from All Spaces is selected and its agent is open.
        sidebar.selectSpace(id: try XCTUnwrap(sidebar.spaces.first { $0.name == "dir-25" }).id)
        fixture.window.contentView?.layoutSubtreeIfNeeded()
        let agentRow = sidebar.agentsTable.convert(NSPoint(x: sidebar.agentsTable.rect(ofRow: 0).midX, y: sidebar.agentsTable.rect(ofRow: 0).midY), to: nil)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] { fixture.window.sendEvent(try mouseEvent(type, at: agentRow, in: fixture)) }
        let opened = await waitUntil { sidebar.agentsTable.selectedRow == 0 && sidebar.agents.first?.name == "s25" }
        XCTAssertTrue(opened, "dir-25's agent opens and is selected")
        let selection = selectionState(sidebar)

        let large = NSSize(width: 1400, height: 860), small = NSSize(width: 480, height: 540)
        var topDownViewports: [[NSRect]] = []
        for order in [SidebarOrder.topDown, .bottomUp] {
            if order == .bottomUp { _ = try chooseViewOption("自下往上", in: fixture) }
            try assertJumpButton(pointsTo: order, in: fixture)
            for (index, size) in [large, small].enumerated() {
                try await resize(fixture, to: size)
                let label = "\(order) at \(Int(size.width))×\(Int(size.height))"
                try scrollSpacesAwayFromAllSpaces(in: fixture, label: label)
                let sent = await fixture.link.sent.count
                var landed: NSRect?
                for click in 1...3 {
                    try clickSpacesJump(in: fixture)
                    try await settle(fixture)
                    try assertAllSpacesFlush(in: fixture, label: "\(label), click \(click)")
                    XCTAssertTrue(sidebar.spacesExpanded, "\(label), click \(click): the jump does not fold Spaces")
                    XCTAssertEqual(selectionState(sidebar), selection, "\(label), click \(click): the selected Space and Agent stay")
                    if let landed { XCTAssertEqual(sidebar.spacesTable.enclosingScrollView?.contentView.bounds, landed, "\(label): a click at the edge changes nothing") }
                    landed = sidebar.spacesTable.enclosingScrollView?.contentView.bounds
                }
                let traffic = await fixture.link.sent.dropFirst(sent)
                XCTAssertEqual(Array(traffic), [], "\(label): the jump sends nothing")
                let viewports = try assertViewportsInsideTheCard(in: fixture, label: label)
                if order == .topDown { topDownViewports.append(viewports) } else { XCTAssertEqual(viewports, topDownViewports[index], "\(label): the lists keep their top-down frames") }
            }
        }
        _ = try chooseViewOption("自上而下", in: fixture)
        try assertJumpButton(pointsTo: .topDown, in: fixture)
    }

    func testTheSpacesJumpOpensAFoldedSectionFirst() async throws {
        for order in [SidebarOrder.topDown, .bottomUp] {
            let fixture = try await makeFixture(sessions: manyDirectories, order: order)
            defer { cleanup(fixture) }
            let sidebar = fixture.coordinator.workspaceView.sidebar
            sidebar.selectSpace(id: CorralSidebarSpace.favoritesID)
            try await settle(fixture)
            let selection = selectionState(sidebar)
            let label = "\(order)"
            let expandedHeight = try XCTUnwrap(sidebar.spacesTable.enclosingScrollView).frame.height
            try scrollSpacesAwayFromAllSpaces(in: fixture, label: label)

            // Fold with a real click on the header's title.
            let header = try XCTUnwrap(jumpButton(in: fixture).superview)
            let title = try XCTUnwrap(header.subviews.first { ($0 as? NSTextField)?.stringValue == "Spaces" })
            let titleCenter = title.convert(NSPoint(x: title.bounds.midX, y: title.bounds.midY), to: nil)
            XCTAssertTrue(fixture.window.contentView?.hitTest(titleCenter).map { $0 === header || $0.isDescendant(of: header) } == true)
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] { fixture.window.sendEvent(try mouseEvent(type, at: titleCenter, in: fixture)) }
            try await settle(fixture)
            XCTAssertFalse(sidebar.spacesExpanded, "\(label): the header title folds Spaces")
            XCTAssertEqual(try XCTUnwrap(sidebar.spacesTable.enclosingScrollView).frame.height, 0, "\(label): folded Spaces takes no height")

            let sent = await fixture.link.sent.count
            try clickSpacesJump(in: fixture)
            try await settle(fixture)
            XCTAssertTrue(sidebar.spacesExpanded, "\(label): the jump opens a folded Spaces section")
            XCTAssertEqual(try XCTUnwrap(sidebar.spacesTable.enclosingScrollView).frame.height, expandedHeight, "\(label): to its full height")
            try assertAllSpacesFlush(in: fixture, label: label)
            _ = try assertViewportsInsideTheCard(in: fixture, label: label)
            XCTAssertEqual(selectionState(sidebar), selection, "\(label): 收藏 stays selected")
            let traffic = await fixture.link.sent.dropFirst(sent)
            XCTAssertEqual(Array(traffic), [], "\(label): the jump sends nothing")
        }
    }

    // MARK: - One or two columns

    func testTheViewOptionsMenuSwitchesToTwoColumnsAndBackWithTheFoldsKept() async throws {
        let fixture = try await makeFixture()
        defer { cleanup(fixture) }
        let workspace = fixture.coordinator.workspaceView, sidebar = workspace.sidebar
        try await resize(fixture, to: NSSize(width: 1400, height: 860))
        try clickHeader(titled: "Spaces", in: fixture)
        try clickHeader(titled: try XCTUnwrap(sectionHeaders(in: workspace).compactMap(headerTitle).first { $0 != "Spaces" }), in: fixture)
        try await settle(fixture)
        XCTAssertFalse(sidebar.spacesExpanded, "a real click on each header folds it in one column")
        XCTAssertFalse(sidebar.agentsExpanded)
        let folded = columnFrames(fixture)

        XCTAssertEqual(try chooseViewOption("双列", in: fixture), ["✓自上而下", "自下往上", "", "✓单列", "双列"])
        try await settle(fixture)
        let savedTwo = await waitUntil { (try? self.savedLayout(fixture)) == "twoColumn" }
        XCTAssertTrue(savedTwo, "双列 is saved")
        try assertTwoColumns(in: fixture, label: "双列")
        XCTAssertTrue(chevrons(in: fixture).allSatisfy(\.isHidden), "two columns show no fold chevrons")
        try clickHeader(titled: "Spaces", in: fixture)
        try await settle(fixture)
        try assertTwoColumns(in: fixture, label: "after a header click")
        XCTAssertFalse(sidebar.spacesExpanded, "the one-column fold is kept for later")

        // A real click on a Space in the first column titles the second.
        for (name, title) in [("All Spaces", "Agents"), ("收藏", "收藏的 Agents"), ("alpha", "alpha 的 Agents"), ("All Spaces", "Agents")] {
            let row = try XCTUnwrap(sidebar.spaces.firstIndex { $0.name == name })
            try leftClick(row: row, in: sidebar.spacesTable, fixture: fixture)
            XCTAssertEqual(sidebar.selectedSpaceID, sidebar.spaces[row].id, "the click selects \(name)")
            let header = try XCTUnwrap(sectionHeaders(in: workspace.sessionCard).first, "the second card has the Agents header")
            XCTAssertEqual(headerTitle(header), title)
        }

        XCTAssertEqual(try chooseViewOption("单列", in: fixture), ["✓自上而下", "自下往上", "", "单列", "✓双列"])
        try await settle(fixture)
        let savedOne = await waitUntil { (try? self.savedLayout(fixture)) == "singleColumn" }
        XCTAssertTrue(savedOne, "单列 is saved")
        XCTAssertFalse(sidebar.isTwoColumn)
        XCTAssertTrue(workspace.sessionCard.isHidden)
        XCTAssertFalse(sidebar.spacesExpanded)
        XCTAssertFalse(sidebar.agentsExpanded)
        XCTAssertEqual(columnFrames(fixture), folded, "one column comes back as it was, both sections still folded")
        XCTAssertTrue(chevrons(in: fixture).allSatisfy { !$0.isHidden })
    }

    func testAStoredTwoColumnLayoutOpensInTwoColumnsAndOutlivesNarrowWindows() async throws {
        let fixture = try await makeFixture(layout: .twoColumn)
        defer { cleanup(fixture) }
        let workspace = fixture.coordinator.workspaceView
        XCTAssertEqual(workspace.sidebarLayout, .twoColumn, "the stored layout is applied at launch")
        try assertTwoColumns(in: fixture, label: "launch")
        let threshold = CorralWorkspaceView.twoColumnMinimumWidth
        for width in [threshold - 1, threshold, 600, 520, 900, threshold - 1, 1400] {
            try await resize(fixture, to: NSSize(width: width, height: 860))
            let label = "\(Int(width))pt"
            if width >= threshold {
                try assertTwoColumns(in: fixture, label: label)
            } else {
                XCTAssertFalse(workspace.sidebar.isTwoColumn, "\(label): one column")
                XCTAssertTrue(workspace.sessionCard.isHidden, "\(label): no second card")
                let column = min(280, max(180, width - 300))
                XCTAssertEqual(windowRect(of: workspace.sidebarCard).width, column - 6, accuracy: 0.5, "\(label): the one-column width of before")
                XCTAssertEqual(windowRect(of: workspace.stageContainer).width, width - column - 12, accuracy: 0.5, label)
            }
            XCTAssertEqual(workspace.sidebarLayout, .twoColumn, "\(label): the choice stays two columns")
            XCTAssertEqual(try savedLayout(fixture), "twoColumn", "\(label): and so does preferences.json")
        }
    }

    func testTwoColumnBottomUpListsPinAndJumpInTheirOwnCards() async throws {
        let fixture = try await makeFixture(order: .bottomUp, layout: .twoColumn)
        defer { cleanup(fixture) }
        let workspace = fixture.coordinator.workspaceView, sidebar = workspace.sidebar
        try await resize(fixture, to: NSSize(width: 1400, height: 860))
        sidebar.selectSpace(id: CorralSidebarSpace.allSpacesID) // list every directory's agent
        try await settle(fixture)
        try assertTwoColumns(in: fixture, label: "bottom-up")
        func assertRestingOnTheirCards(_ label: String) throws {
            for (table, rows) in [(sidebar.spacesTable, sidebar.spaces.count), (sidebar.agentsTable, sidebar.agents.count)] {
                let clip = windowRect(of: try XCTUnwrap(table.enclosingScrollView).contentView)
                XCTAssertEqual(windowRect(ofRow: rows - 1, in: table).minY, clip.minY, accuracy: 0.5, "\(label): the last row rests on the bottom of its card")
                XCTAssertTrue(clip.contains(windowRect(ofRow: 0, in: table)), "\(label): the short list shows whole")
            }
        }
        try assertRestingOnTheirCards("before pinning")
        try choose("固定", onSpace: "gamma", expecting: ["新建 Agent", "固定"], in: fixture)
        let pinned = await waitUntil { sidebar.spaces.map(\.name) == ["beta", "alpha", "gamma", "收藏", "All Spaces"] }
        XCTAssertTrue(pinned, "a pinned directory sits just above the virtual rows: \(sidebar.spaces.map(\.name))")
        XCTAssertEqual(try savedPins(fixture), ["/work/gamma"])
        try await settle(fixture)
        try assertRestingOnTheirCards("after pinning")

        // A real left-click on an agent in the second card opens it.
        let subscribed = await fixture.link.subscribedNames
        let row = try XCTUnwrap(sidebar.agents.indices.last { !subscribed.contains(sidebar.agents[$0].name) }, "an agent that is not open yet")
        let name = sidebar.agents[row].name
        try leftClick(row: row, in: sidebar.agentsTable, fixture: fixture)
        let opened = await waitUntil { await fixture.link.subscribedNames.contains(name) }
        XCTAssertTrue(opened, "the click opens \(name)")

        // The Spaces jump scrolls the first card back to All Spaces.
        let many = try await makeFixture(sessions: manyDirectories, order: .bottomUp, layout: .twoColumn)
        defer { cleanup(many) }
        try await resize(many, to: NSSize(width: 1400, height: 860))
        try assertTwoColumns(in: many, label: "26 directories")
        try scrollSpacesAwayFromAllSpaces(in: many, label: "two columns")
        let sent = await many.link.sent.count
        try clickSpacesJump(in: many)
        try await settle(many)
        try assertAllSpacesFlush(in: many, label: "two columns")
        try assertTwoColumns(in: many, label: "after the jump")
        let traffic = await many.link.sent.dropFirst(sent)
        XCTAssertEqual(Array(traffic), [], "the jump sends nothing")
    }

    /// Two equal cards with each list filling its own, and the tab bar and a stage of at least 300pt after the second.
    private func assertTwoColumns(in fixture: Fixture, label: String) throws {
        let workspace = fixture.coordinator.workspaceView, sidebar = workspace.sidebar
        XCTAssertTrue(sidebar.isTwoColumn, "\(label): two columns")
        XCTAssertFalse(workspace.sessionCard.isHidden, "\(label): the second card shows")
        let first = windowRect(of: workspace.sidebarCard), second = windowRect(of: workspace.sessionCard)
        let width = try XCTUnwrap(fixture.window.contentView).bounds.width
        XCTAssertEqual(first.width, min(274, ((width - 324) / 2).rounded(.down)), accuracy: 0.01, "\(label): the cards share what the stage leaves")
        XCTAssertLessThan(abs(second.width - first.width), 0.01, "\(label): both cards share one width: \(first) and \(second)")
        XCTAssertGreaterThanOrEqual(first.width, 180, label)
        XCTAssertEqual(second.minX - first.maxX, 6, accuracy: 0.5, label)
        XCTAssertEqual(windowRect(of: workspace.tabBar).minX, second.maxX, accuracy: 0.5, "\(label): the tab bar starts after the second card")
        let stage = windowRect(of: workspace.stageContainer)
        XCTAssertEqual(stage.minX, second.maxX + 6, accuracy: 0.5, label)
        XCTAssertGreaterThanOrEqual(stage.width, 300, "\(label): the stage keeps 300pt")
        let spaces = windowRect(of: try XCTUnwrap(sidebar.spacesTable.enclosingScrollView)), agents = windowRect(of: try XCTUnwrap(sidebar.agentsTable.enclosingScrollView))
        XCTAssertEqual(spaces.height, first.height - 38 - CorralSidebarView.footerHeight, accuracy: 0.5, "\(label): Spaces fills its card above the footer")
        XCTAssertTrue(first.contains(spaces), label)
        XCTAssertEqual(agents.height, second.height - 38, accuracy: 0.5, "\(label): Agents fills the second card below its header")
        XCTAssertTrue(second.contains(agents), label)
    }

    /// The sidebar's frames in window coordinates: cards, lanes, lists and section headers.
    private func columnFrames(_ fixture: Fixture) -> [NSRect] {
        let workspace = fixture.coordinator.workspaceView
        let views: [NSView] = [workspace.sidebarCard, workspace.sessionCard, workspace.titleBar, workspace.tabBar, workspace.stageContainer]
            + [workspace.sidebar.spacesTable, workspace.sidebar.agentsTable].compactMap(\.enclosingScrollView) + sectionHeaders(in: workspace)
        return views.map(windowRect(of:))
    }

    private func sectionHeaders(in root: NSView) -> [NSView] {
        descendants(of: root).filter { String(describing: type(of: $0)) == "CorralSidebarSectionHeader" && !$0.isHidden }
    }

    private func headerTitle(_ header: NSView) -> String? {
        header.subviews.compactMap { ($0 as? NSTextField)?.stringValue }.first
    }

    /// Each section header's disclosure glyph.
    private func chevrons(in fixture: Fixture) -> [NSView] {
        sectionHeaders(in: fixture.coordinator.workspaceView).compactMap { $0.subviews.first { $0 is NSImageView } }
    }

    /// A real left-click on the header's title.
    private func clickHeader(titled title: String, in fixture: Fixture) throws {
        let header = try XCTUnwrap(sectionHeaders(in: fixture.coordinator.workspaceView).first { headerTitle($0) == title })
        let label = try XCTUnwrap(header.subviews.first { $0 is NSTextField })
        let location = label.convert(NSPoint(x: label.bounds.midX, y: label.bounds.midY), to: nil)
        let hit = fixture.window.contentView?.hitTest(location)
        XCTAssertTrue(hit === header || hit?.isDescendant(of: header) == true, "the click lands on the \(title) header")
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] { fixture.window.sendEvent(try mouseEvent(type, at: location, in: fixture)) }
    }

    /// A left-click on the centre of a row, hit-tested in the window. Agent rows take the real events. The Spaces table
    /// is a stock NSTableView, which ignores synthesized presses while the test app is inactive, so its click resolves
    /// the row under the point and selects it the way the table's own press does.
    private func leftClick(row: Int, in table: NSTableView, fixture: Fixture) throws {
        let rect = windowRect(ofRow: row, in: table), location = NSPoint(x: rect.midX, y: rect.midY)
        let hit = fixture.window.contentView?.hitTest(location)
        XCTAssertTrue(hit === table || hit?.isDescendant(of: table) == true, "the click lands on row \(row)")
        XCTAssertEqual(table.row(at: table.convert(location, from: nil)), row)
        if table === fixture.coordinator.workspaceView.sidebar.spacesTable { table.selectRowIndexes(IndexSet(integer: row), byExtendingSelection: false); return }
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] { fixture.window.sendEvent(try mouseEvent(type, at: location, in: fixture)) }
    }

    private func savedLayout(_ fixture: Fixture) throws -> String? {
        let file = fixture.root.appendingPathComponent("com.corral.native.dev/preferences.json")
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
        return json["sidebarLayout"] as? String
    }

    // MARK: - Spaces jump

    /// 26 directories: 28 Spaces rows, far more than the list shows at once.
    private var manyDirectories: [String: String] {
        Dictionary(uniqueKeysWithValues: (0..<26).map { (String(format: "/work/dir-%02d", $0), String(format: "s%02d", $0)) })
    }

    private func jumpButton(in fixture: Fixture) throws -> NSButton {
        let sidebar = fixture.coordinator.workspaceView.sidebar
        return try XCTUnwrap(descendants(of: sidebar).first { $0.accessibilityIdentifier() == "corral.sidebar.spaces.jumpToHead" } as? NSButton,
                             "the Spaces header has a jump button")
    }

    /// A real left-click on the jump button, which sits at the trailing end of the Spaces title's line.
    private func clickSpacesJump(in fixture: Fixture) throws {
        let button = try jumpButton(in: fixture)
        let header = try XCTUnwrap(button.superview)
        let title = try XCTUnwrap(header.subviews.first { ($0 as? NSTextField)?.stringValue == "Spaces" })
        XCTAssertEqual(header.bounds.maxX - button.frame.maxX, 14, accuracy: 0.5, "it ends 14pt inside the header")
        XCTAssertEqual(button.frame.midY, title.frame.midY, accuracy: 0.5, "on the title's line")
        XCTAssertGreaterThan(button.frame.minX, title.frame.maxX, "clear of the title")
        XCTAssertTrue(header.bounds.contains(button.frame), "inside the header")
        let location = button.convert(NSPoint(x: button.bounds.midX, y: button.bounds.midY), to: nil)
        XCTAssertTrue(fixture.window.contentView?.hitTest(location) === button, "the click lands on the jump button")
        let events = try [NSEvent.EventType.leftMouseDown, .leftMouseUp].map { try mouseEvent($0, at: location, in: fixture) }
        NSApp.postEvent(events[1], atStart: false) // queued like a user's release, for the button's tracking loop
        fixture.window.sendEvent(events[0])
    }

    private func assertJumpButton(pointsTo order: SidebarOrder, in fixture: Fixture) throws {
        let button = try jumpButton(in: fixture)
        let (glyph, other, tip) = order == .topDown ? (CorralLegacyIcon.arrowUp, CorralLegacyIcon.arrowDown, "回到 Spaces 顶部") : (.arrowDown, .arrowUp, "回到 Spaces 底部")
        XCTAssertEqual(button.toolTip, tip)
        XCTAssertEqual(button.accessibilityLabel(), tip)
        let image = try XCTUnwrap(button.image?.tiffRepresentation)
        XCTAssertEqual(image, CorralLegacyIcon.image(glyph, size: 12)?.tiffRepresentation, "\(order): the arrow points to All Spaces")
        XCTAssertNotEqual(image, CorralLegacyIcon.image(other, size: 12)?.tiffRepresentation)
    }

    /// Scrolls the Spaces list to its far end, so All Spaces is out of sight.
    private func scrollSpacesAwayFromAllSpaces(in fixture: Fixture, label: String) throws {
        let sidebar = fixture.coordinator.workspaceView.sidebar
        let scroll = try XCTUnwrap(sidebar.spacesTable.enclosingScrollView), clip = scroll.contentView
        clip.scroll(to: NSPoint(x: 0, y: sidebar.order == .topDown ? sidebar.spacesTable.frame.height - clip.bounds.height : 0))
        scroll.reflectScrolledClipView(clip)
        let row = try XCTUnwrap(sidebar.spaces.firstIndex { $0.id == CorralSidebarSpace.allSpacesID })
        XCTAssertFalse(windowRect(of: clip).intersects(windowRect(ofRow: row, in: sidebar.spacesTable)), "\(label): All Spaces is scrolled out of sight")
    }

    private func assertAllSpacesFlush(in fixture: Fixture, label: String) throws {
        let sidebar = fixture.coordinator.workspaceView.sidebar
        let row = try XCTUnwrap(sidebar.spaces.firstIndex { $0.id == CorralSidebarSpace.allSpacesID })
        XCTAssertEqual(row, sidebar.order == .topDown ? 0 : sidebar.spaces.count - 1)
        let rect = windowRect(ofRow: row, in: sidebar.spacesTable)
        let clip = windowRect(of: try XCTUnwrap(sidebar.spacesTable.enclosingScrollView).contentView)
        if sidebar.order == .topDown {
            XCTAssertEqual(rect.maxY, clip.maxY, accuracy: 0.5, "\(label): All Spaces \(rect) is flush with the top of \(clip)")
        } else {
            XCTAssertEqual(rect.minY, clip.minY, accuracy: 0.5, "\(label): All Spaces \(rect) is flush with the bottom of \(clip)")
        }
        XCTAssertTrue(clip.contains(rect), "\(label): All Spaces is inside its clip")
        let hit = fixture.window.contentView?.hitTest(NSPoint(x: rect.midX, y: rect.midY))
        XCTAssertTrue(hit === sidebar.spacesTable || hit?.isDescendant(of: sidebar.spacesTable) == true, "\(label): All Spaces is hit")
    }

    /// Both lists' scroll and clip frames, in window coordinates, inside the sidebar card and above its footer.
    private func assertViewportsInsideTheCard(in fixture: Fixture, label: String) throws -> [NSRect] {
        let workspace = fixture.coordinator.workspaceView
        let scrolls = try [workspace.sidebar.spacesTable, workspace.sidebar.agentsTable].map { try XCTUnwrap($0.enclosingScrollView) }
        let viewports = scrolls.flatMap { [windowRect(of: $0), windowRect(of: $0.contentView)] }
        let card = windowRect(of: workspace.sidebarCard)
        for frame in viewports {
            XCTAssertGreaterThanOrEqual(frame.minY, card.minY + CorralSidebarView.footerHeight, "\(label): \(frame) sits above the footer")
            XCTAssertLessThanOrEqual(frame.maxY, card.maxY, "\(label): \(frame) stays inside the card \(card)")
        }
        return viewports
    }

    /// The selected Space, the selected agent row and that agent's name.
    private func selectionState(_ sidebar: CorralSidebarView) -> [String] {
        let row = sidebar.agentsTable.selectedRow
        return [sidebar.selectedSpaceID.uuidString, "\(row)", sidebar.agents.indices.contains(row) ? sidebar.agents[row].name : "-"]
    }

    /// Resizes the window and waits for the terminal resize traffic it causes to end.
    private func resize(_ fixture: Fixture, to size: NSSize) async throws {
        fixture.window.setContentSize(size)
        try await settle(fixture)
        XCTAssertEqual(fixture.window.contentView?.bounds.size, size)
        var count = -1
        while await fixture.link.sent.count != count {
            count = await fixture.link.sent.count
            try await Task.sleep(for: .milliseconds(300))
        }
    }

    /// Lays the window out and lets section and scroll motion finish.
    private func settle(_ fixture: Fixture) async throws {
        fixture.window.contentView?.layoutSubtreeIfNeeded()
        try await Task.sleep(for: .milliseconds(600))
        fixture.window.contentView?.layoutSubtreeIfNeeded()
    }

    private func mouseEvent(_ type: NSEvent.EventType, at location: NSPoint, in fixture: Fixture) throws -> NSEvent {
        try XCTUnwrap(NSEvent.mouseEvent(with: type, location: location, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                         windowNumber: fixture.window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
    }

    private func windowRect(of view: NSView) -> NSRect { view.convert(view.bounds, to: nil) }

    private func windowRect(ofRow row: Int, in table: NSTableView) -> NSRect { table.convert(table.rect(ofRow: row), to: nil) }

    // MARK: - Fixture

    private struct Fixture {
        let coordinator: CorralApplicationCoordinator
        let link: DirectoryPinRecordingLink
        let window: NSWindow
        let root: URL
    }

    /// `sessions` maps each directory to the one session listed in it.
    private func makeFixture(sessions: [String: String]? = nil, order: SidebarOrder = .topDown, layout: SidebarLayout = .singleColumn) async throws -> Fixture {
        let sessions = sessions ?? directories
        _ = NSApplication.shared
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("corral-directory-pin-\(UUID().uuidString)", isDirectory: true)
        let store = try CorralWorkspaceStore(applicationSupportDirectory: root)
        let preferences = try UserPreferencesStore(applicationSupportDirectory: root)
        _ = try await preferences.update(UserPreferences(sidebarOrder: order, sidebarLayout: layout))
        let link = DirectoryPinRecordingLink()
        let coordinator = CorralApplicationCoordinator(
            deviceRepository: DirectoryPinEmptyDeviceRepository(),
            credentialVault: DirectoryPinEmptyCredentialVault(),
            sessionLink: link,
            deviceSessionLifecycle: CoordinatorDeviceSessionLifecycle(sessionLink: link),
            workspaceStore: store,
            userPreferencesStore: preferences,
            initialWorkspaceState: await store.snapshot(),
            initialUserPreferences: await preferences.snapshot(),
            environment: [
                "CORRAL_NATIVE_ENDPOINT": "ws://127.0.0.1:9919/ws",
                "CORRAL_NATIVE_TOKEN": "directory-pin-test-only",
                "CORRAL_NATIVE_BACKGROUND": "1"
            ]
        )
        let window = try XCTUnwrap(coordinator.windowController.window)
        window.orderBack(nil)
        window.displayIfNeeded()
        window.contentView?.layoutSubtreeIfNeeded()
        await coordinator.start()
        try await link.emit(.control(.listing(listing(sequence: 1, sessions: sessions))))
        let listed = await waitUntil { coordinator.workspaceView.sidebar.spaces.count == 2 + sessions.count }
        XCTAssertTrue(listed)
        return Fixture(coordinator: coordinator, link: link, window: window, root: root)
    }

    private func listing(sequence: UInt64, sessions: [String: String]) throws -> SessionListing {
        SessionListing(requestID: 1, sequence: sequence, workspaces: try sessions.keys.sorted().map { path in
            let name = sessions[path] ?? "agent"
            return WorkspaceRecord(workingDirectory: path, sessionCount: 1, aggregateState: .idle, sessions: [
                WireSessionRecord(reference: try SessionReference(name), name: name, workingDirectory: path, state: .idle, rows: 24, columns: 80)
            ])
        })
    }

    /// The menu a real right-click on the row's centre resolves through the Spaces (or given) table.
    private func rightClickMenu(onRow row: Int, in fixture: Fixture, table: NSTableView? = nil) throws -> NSMenu? {
        let table = table ?? fixture.coordinator.workspaceView.sidebar.spacesTable
        table.layoutSubtreeIfNeeded()
        let rect = table.rect(ofRow: row)
        let location = table.convert(NSPoint(x: rect.midX, y: rect.midY), to: nil)
        let event = try XCTUnwrap(NSEvent.mouseEvent(with: .rightMouseDown, location: location, modifierFlags: [],
                                                     timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: fixture.window.windowNumber,
                                                     context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        let hit = fixture.window.contentView?.hitTest(location)
        XCTAssertTrue(hit === table || hit?.isDescendant(of: table) == true, "the right-click lands on the table")
        return table.menu(for: event)
    }

    private func choose(_ title: String, onSpace name: String, expecting titles: [String], in fixture: Fixture) throws {
        let sidebar = fixture.coordinator.workspaceView.sidebar
        let row = try XCTUnwrap(sidebar.spaces.firstIndex { $0.name == name })
        let menu = try XCTUnwrap(try rightClickMenu(onRow: row, in: fixture), "\(name) has a right-click menu")
        XCTAssertEqual(menu.items.map(\.title), titles)
        let item = try XCTUnwrap(menu.items.first { $0.title == title })
        XCTAssertTrue(NSApp.sendAction(try XCTUnwrap(item.action), to: item.target, from: item))
    }

    /// Clicks the titlebar's view-options button with real events and picks `title` from the menu it drops down;
    /// returns that menu as shown, the current direction and layout marked "✓".
    private func chooseViewOption(_ title: String, in fixture: Fixture) throws -> [String] {
        let titleBar = fixture.coordinator.workspaceView.titleBar
        titleBar.layoutSubtreeIfNeeded()
        let button = try XCTUnwrap(descendants(of: titleBar).first { $0.accessibilityIdentifier() == "corral.sidebar.viewOptions" } as? NSButton)
        let collapse = titleBar.collapseButton
        XCTAssertEqual(button.frame.midY, collapse.frame.midY, accuracy: 0.5, "it sits on the collapse control's row")
        XCTAssertEqual(collapse.frame.minX - button.frame.maxX, 2, accuracy: 0.5, "right beside it")
        let location = button.convert(NSPoint(x: button.bounds.midX, y: button.bounds.midY), to: nil)
        XCTAssertTrue(fixture.window.contentView?.hitTest(location) === button, "the click lands on the view-options button")
        let pick = ViewOptionsPick(title)
        let observer = NotificationCenter.default.addObserver(forName: NSMenu.didBeginTrackingNotification, object: nil, queue: nil) { note in
            nonisolated(unsafe) let menu = note.object as? NSMenu // posted on the main thread, inside the menu's tracking
            MainActor.assumeIsolated { if let menu { pick.choose(in: menu) } }
        }
        defer { NotificationCenter.default.removeObserver(observer) }
        let events = try [NSEvent.EventType.leftMouseDown, .leftMouseUp].map { type in
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: location, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                             windowNumber: fixture.window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        }
        NSApp.postEvent(events[1], atStart: false) // queued like a user's release, for the button's tracking loop
        fixture.window.sendEvent(events[0])
        return pick.shown
    }

    private func savedOrder(_ fixture: Fixture) throws -> String? {
        let file = fixture.root.appendingPathComponent("com.corral.native.dev/preferences.json")
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
        return json["sidebarOrder"] as? String
    }

    private func pinnedRows(in sidebar: CorralSidebarView) -> [String] {
        sidebar.spaces.indices.compactMap { row in
            guard let cell = sidebar.spacesTable.view(atColumn: 0, row: row, makeIfNecessary: true) else { return nil }
            return descendants(of: cell).contains { $0.identifier?.rawValue == "corral.sidebar.space.pinned" } ? sidebar.spaces[row].name : nil
        }
    }

    private func savedPins(_ fixture: Fixture) throws -> [String] {
        let file = fixture.root.appendingPathComponent("com.corral.native.dev/workspace.json")
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
        return json["pinnedDirectories"] as? [String] ?? []
    }

    private func descendants(of view: NSView) -> [NSView] {
        view.subviews + view.subviews.flatMap(descendants)
    }

    private func cleanup(_ fixture: Fixture) {
        fixture.window.close()
        Task { await fixture.coordinator.stop() }
        try? FileManager.default.removeItem(at: fixture.root)
    }

    private func waitUntil(timeout: Duration = .seconds(5), _ predicate: @MainActor () async -> Bool) async -> Bool {
        let deadline = ContinuousClock.now.advanced(by: timeout)
        while ContinuousClock.now < deadline {
            if await predicate() { return true }
            try? await Task.sleep(for: .milliseconds(20))
        }
        return await predicate()
    }
}

/// Picks one item from the view-options menu once it is on screen, recording the items as shown.
@MainActor
private final class ViewOptionsPick {
    let title: String
    private(set) var shown: [String] = []
    init(_ title: String) { self.title = title }
    func choose(in menu: NSMenu) {
        shown = menu.items.map { ($0.state == .on ? "✓" : "") + $0.title }
        if let index = menu.items.firstIndex(where: { $0.title == title }) { menu.performActionForItem(at: index) }
        // This arrives before the menu's event loop runs; dismiss it from inside that loop.
        menu.perform(#selector(NSMenu.cancelTracking), with: nil, afterDelay: 0, inModes: [.eventTracking, .default])
    }
}

private actor DirectoryPinEmptyDeviceRepository: DeviceRepositoryProtocol {
    func listDevices() async throws -> [DeviceRecord] { [] }
    func save(_ device: DeviceRecord) async throws {}
    func delete(id: DeviceID) async throws {}
}

private actor DirectoryPinEmptyCredentialVault: DeviceCredentialVault {
    func store(_ secret: String, for handle: CredentialHandle) async throws {}
    func resolve(_ handle: CredentialHandle) async throws -> String? { nil }
    func delete(_ handle: CredentialHandle) async throws {}
}

private actor DirectoryPinRecordingLink: SessionLinkProtocol {
    private let stream = DirectoryPinEventStream()
    private var authenticated: AuthenticatedConnection?
    private var ordinal: UInt64 = 0
    /// Every command the app sent, in order.
    private(set) var sent: [ClientCommand] = []

    func connect(to endpoint: ApprovedEndpoint, deviceID: DeviceID, credential: CredentialHandle) async throws -> AuthenticatedConnection {
        let connection = try AuthenticatedConnection(linkInstanceID: LinkInstanceID(), deviceID: deviceID, connectionEpoch: ConnectionEpoch(1))
        authenticated = connection
        return connection
    }

    func eventStream() async throws -> any SessionEventStream { stream }

    func send(_ command: ClientCommand) async throws -> CommandSendReceipt {
        sent.append(command)
        if case let .subscribe(reference, _) = command {
            try await emit(.frame(.snapshot(reference: reference, ansi: Data())))
        }
        let requestID: UInt32? = switch command {
        case let .list(id): id
        case let .input(request): request.sequence
        default: nil
        }
        return CommandSendReceipt(requestID: requestID, socketWritten: true)
    }

    func disconnect() async {
        authenticated = nil
        await stream.finish()
    }

    /// The sessions the app has subscribed to.
    var subscribedNames: Set<String> {
        Set(sent.compactMap { if case let .subscribe(reference, _) = $0 { reference.rawValue } else { nil } })
    }

    func emit(_ event: SessionEvent) async throws {
        guard let authenticated else { throw SessionLinkFailure.disconnected }
        ordinal += 1
        let origin = SessionEventOrigin(linkInstanceID: authenticated.linkInstanceID, deviceID: authenticated.deviceID,
                                        connectionEpoch: authenticated.connectionEpoch, receiveOrdinal: ReceiveOrdinal(ordinal))
        try await stream.yield(SessionEventEnvelope(origin: origin, wireByteCount: 0, event: event))
    }
}

private actor DirectoryPinEventStream: SessionEventStream {
    private var queued: [SessionEventEnvelope] = []
    private var waiter: CheckedContinuation<SessionEventEnvelope?, Never>?
    private var finished = false

    var budget: SessionEventStreamBudget {
        SessionEventStreamBudget(maximumBufferedBytes: 1_000_000, maximumBufferedEvents: 128, maximumBufferedControls: 32)
    }

    func next() async throws -> SessionEventEnvelope? {
        if !queued.isEmpty { return queued.removeFirst() }
        if finished { return nil }
        return await withCheckedContinuation { waiter = $0 }
    }

    func yield(_ envelope: SessionEventEnvelope) {
        if let waiter {
            self.waiter = nil
            waiter.resume(returning: envelope)
        } else {
            queued.append(envelope)
        }
    }

    func finish() {
        finished = true
        waiter?.resume(returning: nil)
        waiter = nil
    }
}
