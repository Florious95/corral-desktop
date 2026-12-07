import AppKit
import CorralContracts
import CorralProtocol
import CorralServices
import CorralUI
import Foundation
import XCTest
@testable import CorralApp
@testable import SwiftTerm

/// One session shown by several Tabs: one terminal view and one subscription, detached per Tab.
@MainActor
final class MultiTabCoexistenceTests: XCTestCase {
    private let deviceID = DeviceID("corral-native-development-endpoint")

    func testClosingASharedTileKeepsTheOtherTabLiveWithoutUnsubscribing() async throws {
        let fixture = try await makeFixture(references: ["shared", "companion"]) { store, ids in
            try await Self.openSplitTabAndCollectionTab(store, shared: ids[0], companion: ids[1])
        }
        defer { cleanup(fixture) }
        let shared = fixture.references[0], ids = fixture.sessionIDs
        let ready = await waitUntil {
            fixture.coordinator.subscribedSessionIDs.contains(shared.rawValue)
                && fixture.coordinator.subscribedSessionIDs.contains(fixture.references[1].rawValue)
        }
        XCTAssertTrue(ready)
        let splitTab = fixture.coordinator.workspaceState.tabs[0], collectionTab = fixture.coordinator.workspaceState.tabs[1]
        XCTAssertEqual(splitTab.sessionIDs, [ids[0], ids[1]], "the split Tab shows the shared session")
        XCTAssertEqual(collectionTab.root, .session(ids[0]), "the collection Tab shows it too")
        XCTAssertEqual(fixture.coordinator.workspaceState.activeTabID, splitTab.id)
        let sharedView = try XCTUnwrap(fixture.coordinator.terminalView(for: shared))
        let commandsBefore = await fixture.link.commands().count

        await fixture.coordinator.closeWorkspacePane(ids[0])
        XCTAssertEqual(fixture.coordinator.workspaceState.activeTab?.root, .session(ids[1]))
        XCTAssertEqual(fixture.coordinator.workspaceState.tabs.first { $0.id == collectionTab.id }?.root, .session(ids[0]))
        try? await Task.sleep(for: .milliseconds(300)) // the subscription reconciler runs asynchronously
        let afterClose = await fixture.link.commands().dropFirst(commandsBefore)
        XCTAssertFalse(afterClose.contains(.unsubscribe(reference: shared)), "detaching one tile must not end the stream another Tab shows")
        XCTAssertTrue(fixture.coordinator.subscribedSessionIDs.contains(shared.rawValue))
        XCTAssertTrue(fixture.coordinator.terminalView(for: shared) === sharedView)

        await fixture.coordinator.selectWorkspaceTab(id: collectionTab.id)
        let shown = await waitUntil { fixture.coordinator.workspaceState.visibleSessionID == ids[0] && !sharedView.isHidden }
        XCTAssertTrue(shown)
        let afterSwitch = await fixture.link.commands().dropFirst(commandsBefore)
        XCTAssertFalse(afterSwitch.contains { if case .subscribe(reference: shared, _) = $0 { true } else { false } },
                       "the collection Tab reuses the live subscription")
        XCTAssertTrue(fixture.coordinator.terminalView(for: shared) === sharedView, "scrollback and screen stay in the one view")
    }

    func testSwitchingTabsResizesASharedSessionOncePerSwitchAndSingleTabSessionsNever() async throws {
        // Tab A: shared | left-only (side by side). Tab B: shared over right-only (stacked).
        let fixture = try await makeFixture(references: ["shared", "left-only", "right-only"]) { store, ids in
            _ = try await store.smartOpenSession(ids[0], gesture: .doubleClick)
            _ = try await store.splitSession(ids[1], target: ids[0], edge: .right)
            let tabA = await store.snapshot().activeTabID
            _ = try await store.createTab()
            _ = try await store.splitSession(ids[0], edge: .center)
            _ = try await store.splitSession(ids[2], target: ids[0], edge: .bottom)
            _ = try await store.switchTab(tabA)
        }
        defer { cleanup(fixture) }
        let refs = fixture.references, coordinator = fixture.coordinator
        let tabA = coordinator.workspaceState.tabs[0].id, tabB = coordinator.workspaceState.tabs[1].id
        XCTAssertEqual(coordinator.workspaceState.tabs.map(\.sessionIDs), [[fixture.sessionIDs[0], fixture.sessionIDs[1]],
                                                                         [fixture.sessionIDs[0], fixture.sessionIDs[2]]])

        func grid(_ reference: SessionReference) -> GridSize? {
            coordinator.terminalView(for: reference).map { GridSize(rows: $0.terminal.rows, columns: $0.terminal.cols) }
        }
        // Each pane measures its own grid, then presence lets the desktop own it.
        func announce(_ references: [SessionReference]) async throws {
            let measured = await waitUntil {
                references.allSatisfy { coordinator.subscribedSessionIDs.contains($0.rawValue) && grid($0).map { $0 != GridSize(rows: 24, columns: 80) } == true }
            }
            XCTAssertTrue(measured)
            for reference in references {
                try await fixture.link.emit(.control(.presenceUpdate(reference: reference, hasMobile: false, mobileCount: 0, desktopCount: 1)))
            }
            let owned = await waitUntil {
                let commands = await fixture.link.commands()
                return references.allSatisfy { reference in grid(reference).map { commands.contains(.resize(reference: reference, size: $0)) } == true }
            }
            XCTAssertTrue(owned)
        }
        try await announce([refs[0], refs[1]])
        let gridInA = try XCTUnwrap(grid(refs[0]))
        await coordinator.selectWorkspaceTab(id: tabB)
        try await announce([refs[2]])
        let gridInB = try XCTUnwrap(grid(refs[0]))
        XCTAssertNotEqual(gridInA, gridInB, "the two Tabs give the shared session different pane sizes")

        for (tab, expected) in [(tabA, gridInA), (tabB, gridInB), (tabA, gridInA), (tabB, gridInB)] {
            let before = await fixture.link.commands().count
            await coordinator.selectWorkspaceTab(id: tab)
            let resized = await waitUntil {
                await fixture.link.commands().dropFirst(before).contains(.resize(reference: refs[0], size: expected))
            }
            XCTAssertTrue(resized, "the visible pane owns the shared session's grid")
            try? await Task.sleep(for: .milliseconds(300)) // nothing else may follow
            let switchCommands = await fixture.link.commands().dropFirst(before)
            func resizes(_ reference: SessionReference) -> Int {
                switchCommands.filter { if case .resize(reference: reference, _) = $0 { true } else { false } }.count
            }
            XCTAssertEqual(resizes(refs[0]), 1, "exactly one resize per switch for the shared session")
            XCTAssertEqual(resizes(refs[1]), 0, "a session only Tab A shows keeps a silent warm switch")
            XCTAssertEqual(resizes(refs[2]), 0, "a session only Tab B shows keeps a silent warm switch")
            XCTAssertFalse(switchCommands.contains {
                switch $0 { case .subscribe, .unsubscribe: true; default: false }
            }, "a warm switch never resubscribes")
            XCTAssertEqual(grid(refs[0]), expected)
        }
    }

    func testRemoteCloseRemovesASharedSessionFromEveryTab() async throws {
        let fixture = try await makeFixture(references: ["shared", "companion"]) { store, ids in
            try await Self.openSplitTabAndCollectionTab(store, shared: ids[0], companion: ids[1])
        }
        defer { cleanup(fixture) }
        let ids = fixture.sessionIDs, refs = fixture.references
        let ready = await waitUntil { fixture.coordinator.subscribedSessionIDs.contains(refs[0].rawValue) }
        XCTAssertTrue(ready)
        XCTAssertEqual(fixture.coordinator.workspaceState.tabs.map(\.sessionIDs), [[ids[0], ids[1]], [ids[0]]])

        let requestID = try await fixture.coordinator.closeAgent(SessionKey(deviceID: deviceID, reference: refs[0]))
        try await fixture.link.emit(.control(.closeSessionResult(CloseSessionResult(requestID: requestID, ok: true))))
        try await fixture.link.emit(.control(.listing(listing(sequence: 2, references: [refs[1]]))))
        let removed = await waitUntil { !fixture.coordinator.workspaceState.tabs.flatMap(\.sessionIDs).contains(ids[0]) }
        XCTAssertTrue(removed, "an explicit remote close removes the session from every Tab")
        XCTAssertEqual(fixture.coordinator.workspaceState.tabs.map(\.root), [.session(ids[1]), nil])
    }

    func testAddToCurrentTabIsOfferedOnlyOutsideTheActiveTabAndKeepsTheOtherTab() async throws {
        let fixture = try await makeFixture(references: ["shared", "companion"]) { store, ids in
            _ = try await store.smartOpenSession(ids[0], gesture: .doubleClick)
            _ = try await store.splitSession(ids[1], target: ids[0], edge: .right)
            _ = try await store.createTab()
        }
        defer { cleanup(fixture) }
        let ids = fixture.sessionIDs, sidebar = fixture.coordinator.workspaceView.sidebar
        let listed = await waitUntil { sidebar.agents.count == 2 }
        XCTAssertTrue(listed)
        let splitTabID = fixture.coordinator.workspaceState.tabs[0].id
        // The first catalog may auto-open its first session, which jumps to the split Tab; return to the blank one.
        await fixture.coordinator.selectWorkspaceTab(id: fixture.coordinator.workspaceState.tabs[1].id)
        XCTAssertTrue(fixture.coordinator.workspaceState.activeTab?.isBlank == true)
        let sharedAgent = try XCTUnwrap(sidebar.agents.first { $0.sessionID == ids[0] })
        let menu = try XCTUnwrap(sidebar.agentContextMenu(for: sharedAgent.id))
        XCTAssertEqual(menu.items.map(\.title), ["添加到当前标签页", "收藏", "关闭 agent-cli"])
        let add = try XCTUnwrap(menu.items.first)
        XCTAssertTrue(NSApp.sendAction(try XCTUnwrap(add.action), to: add.target, from: add))

        let added = await waitUntil {
            fixture.coordinator.workspaceState.activeTab?.root == .session(ids[0])
                && fixture.coordinator.subscribedSessionIDs.contains(fixture.references[0].rawValue)
        }
        XCTAssertTrue(added, "the blank active Tab now shows the session")
        XCTAssertEqual(fixture.coordinator.workspaceState.tabs.first { $0.id == splitTabID }?.sessionIDs, [ids[0], ids[1]],
                       "adding never removes it from the Tab that already showed it")
        XCTAssertFalse(try XCTUnwrap(sidebar.agentContextMenu(for: sharedAgent.id)).items.map(\.title).contains("添加到当前标签页"))
        let companion = try XCTUnwrap(sidebar.agents.first { $0.sessionID == ids[1] })
        XCTAssertEqual(sidebar.agentContextMenu(for: companion.id)?.items.first?.title, "添加到当前标签页")
    }

    func testAddToCurrentTabOnAWideStageSplitsWhenEveryPaneKeepsTheMinimum() async throws {
        let fixture = try await makeFixture(references: ["incoming", "left", "right"]) { store, ids in
            try await Self.openIncomingTabAndActivePair(store, incoming: ids[0], left: ids[1], right: ids[2])
        }
        defer { cleanup(fixture) }
        let ids = fixture.sessionIDs, sidebar = fixture.coordinator.workspaceView.sidebar
        let ready = await waitUntil { sidebar.agents.count == 3 && fixture.coordinator.subscribedSessionIDs.count == 2 }
        XCTAssertTrue(ready)
        XCTAssertGreaterThanOrEqual(fixture.coordinator.workspaceView.stageContainer.splitView.bounds.width, 3 * 120 + 2 * SplitLayout.gap)
        let incoming = try XCTUnwrap(sidebar.agents.first { $0.sessionID == ids[0] })
        let add = try XCTUnwrap(sidebar.agentContextMenu(for: incoming.id)?.items.first { $0.title == "添加到当前标签页" })
        XCTAssertTrue(NSApp.sendAction(try XCTUnwrap(add.action), to: add.target, from: add))
        let added = await waitUntil { fixture.coordinator.workspaceState.activeTab?.sessionIDs == [ids[1], ids[2], ids[0]] }
        XCTAssertTrue(added, "three columns fit, so the session joins the active Tab")
        XCTAssertEqual(fixture.coordinator.workspaceState.tabs.first?.root, .session(ids[0]))
    }

    func testAddToCurrentTabOnANarrowStageIsWithheldAndChangesNothing() async throws {
        let fixture = try await makeFixture(references: ["incoming", "left", "right"], windowWidth: 480) { store, ids in
            try await Self.openIncomingTabAndActivePair(store, incoming: ids[0], left: ids[1], right: ids[2])
        }
        defer { cleanup(fixture) }
        let refs = fixture.references, ids = fixture.sessionIDs, coordinator = fixture.coordinator, sidebar = coordinator.workspaceView.sidebar
        let ready = await waitUntil { sidebar.agents.count == 3 && coordinator.subscribedSessionIDs.count == 2 }
        XCTAssertTrue(ready)
        let stageWidth = coordinator.workspaceView.stageContainer.splitView.bounds.width
        XCTAssertLessThan(stageWidth, 3 * 120 + 2 * SplitLayout.gap, "a third column would squeeze a pane below 120pt")
        XCTAssertGreaterThanOrEqual(stageWidth, 2 * 120 + SplitLayout.gap, "the existing pair still fits")
        let incoming = try XCTUnwrap(sidebar.agents.first { $0.sessionID == ids[0] })
        XCTAssertEqual(sidebar.agentContextMenu(for: incoming.id)?.items.map(\.title), ["收藏", "关闭 agent-cli"],
                       "the menu does not offer a split the stage cannot hold")

        func grids() -> [GridSize?] {
            refs.map { reference in coordinator.terminalView(for: reference).map { GridSize(rows: $0.terminal.rows, columns: $0.terminal.cols) } }
        }
        let rootBefore = coordinator.workspaceState.activeTab?.root, gridsBefore = grids()
        let commandsBefore = await fixture.link.commands().count
        sidebar.onAddAgentToCurrentTab?(incoming.id) // the commit path rechecks the gate
        try? await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(coordinator.workspaceState.activeTab?.root, rootBefore)
        XCTAssertEqual(grids(), gridsBefore)
        XCTAssertNil(coordinator.terminalView(for: refs[0]))
        let commands = await fixture.link.commands().dropFirst(commandsBefore)
        XCTAssertFalse(commands.contains { switch $0 { case .subscribe, .unsubscribe, .resize: true; default: false } },
                       "a refused add sends nothing")
    }

    func testTwoQueuedAddsOnANarrowStageCommitOnlyTheOneThatStillFits() async throws {
        // Tab 1: first. Tab 2: second. Tab 3: base (active), on a 480pt window.
        let fixture = try await makeFixture(references: ["first", "second", "base"], windowWidth: 480) { store, ids in
            _ = try await store.smartOpenSession(ids[0], gesture: .doubleClick)
            _ = try await store.createTab()
            _ = try await store.smartOpenSession(ids[1])
            _ = try await store.createTab()
            _ = try await store.smartOpenSession(ids[2])
        }
        defer { cleanup(fixture) }
        let refs = fixture.references, ids = fixture.sessionIDs, coordinator = fixture.coordinator, sidebar = coordinator.workspaceView.sidebar
        let ready = await waitUntil { sidebar.agents.count == 3 && coordinator.subscribedSessionIDs == [refs[2].rawValue] }
        XCTAssertTrue(ready)
        XCTAssertEqual(coordinator.workspaceState.activeTab?.root, .session(ids[2]))
        let stage = coordinator.workspaceView.stageContainer.splitView.bounds
        XCTAssertLessThan(stage.width, 3 * 120 + 2 * SplitLayout.gap, "three columns do not fit")
        XCTAssertGreaterThanOrEqual(stage.width, 2 * 120 + SplitLayout.gap, "two columns do")

        // Both menus are opened on the one-pane layout, so each add fits on its own.
        let adds = try [ids[0], ids[1]].map { id in
            let agent = try XCTUnwrap(sidebar.agents.first { $0.sessionID == id })
            return try XCTUnwrap(sidebar.agentContextMenu(for: agent.id)?.items.first { $0.title == "添加到当前标签页" })
        }
        // Back to back on the main actor: the second fires before the first reaches the store.
        for add in adds { XCTAssertTrue(NSApp.sendAction(try XCTUnwrap(add.action), to: add.target, from: add)) }

        let firstAdded = await waitUntil { coordinator.workspaceState.activeTab?.sessionIDs == [ids[2], ids[0]] }
        XCTAssertTrue(firstAdded, "the first add still fits and commits")
        try? await Task.sleep(for: .milliseconds(300)) // let the queued second add reach the store
        let root = coordinator.workspaceState.activeTab?.root
        let widths = SplitLayout.project(root, in: stage).panes.map(\.frame.width)
        XCTAssertEqual(coordinator.workspaceState.activeTab?.sessionIDs, [ids[2], ids[0]], "pane widths: \(widths)")
        XCTAssertTrue(widths.allSatisfy { $0 >= SplitLayout.minimumPaneWidth }, "pane widths: \(widths)")
        XCTAssertNil(coordinator.terminalView(for: refs[1]), "the rejected session gets no view")
        let commands = await fixture.link.commands()
        XCTAssertFalse(commands.contains { if case .subscribe(reference: refs[1], _) = $0 { true } else { false } })
        let reloaded = try CorralWorkspaceStore(applicationSupportDirectory: fixture.root)
        let onDisk = await reloaded.snapshot()
        XCTAssertEqual(onDisk.tabs.last?.sessionIDs, [ids[2], ids[0]], "workspace.json keeps the two-pane layout")
    }

    func testARealTabHeaderDragOntoABlankTabsStageAddsItsSessionAndKeepsTheSourceTab() async throws {
        let fixture = try await makeFixture(references: ["shared"]) { store, ids in
            _ = try await store.smartOpenSession(ids[0], gesture: .doubleClick)
            _ = try await store.createTab()
        }
        defer { cleanup(fixture) }
        let ids = fixture.sessionIDs, coordinator = fixture.coordinator, window = fixture.window
        let listed = await waitUntil { coordinator.workspaceView.sidebar.agents.count == 1 }
        XCTAssertTrue(listed)
        let sourceTabID = coordinator.workspaceState.tabs[0].id
        // The first catalog may auto-open its session, which jumps to the source Tab; return to the blank one.
        await coordinator.selectWorkspaceTab(id: coordinator.workspaceState.tabs[1].id)
        XCTAssertTrue(coordinator.workspaceState.activeTab?.isBlank == true)
        window.contentView?.layoutSubtreeIfNeeded()
        let stage = coordinator.workspaceView.stageContainer
        let headers = descendants(of: coordinator.workspaceView.tabBar)
            .filter { $0.accessibilityIdentifier() == "corral.tab" }
            .sorted { $0.convert($0.bounds, to: nil).minX < $1.convert($1.bounds, to: nil).minX }
        XCTAssertEqual(headers.count, 2)
        let source = try XCTUnwrap(headers.first).convert(try XCTUnwrap(headers.first).bounds, to: nil)
        let start = NSPoint(x: source.midX, y: source.midY)
        let stageCenter = stage.convert(NSPoint(x: stage.bounds.midX, y: stage.bounds.midY), to: nil)

        send(.leftMouseDown, at: start, in: window)
        send(.leftMouseDragged, at: NSPoint(x: start.x + 20, y: start.y), in: window)
        send(.leftMouseDragged, at: stageCenter, in: window)
        XCTAssertFalse(stage.dropZone.isHidden, "the real Tab drag highlights the blank stage")
        XCTAssertEqual(stage.dropTarget?.previewFrame, stage.splitView.bounds)
        send(.leftMouseUp, at: stageCenter, in: window)

        let added = await waitUntil { coordinator.workspaceState.activeTab?.root == .session(ids[0]) }
        XCTAssertTrue(added, "releasing over the stage adds the dragged Tab's session")
        XCTAssertEqual(coordinator.workspaceState.tabs.first { $0.id == sourceTabID }?.root, .session(ids[0]), "the source Tab keeps it")
        XCTAssertTrue(stage.dropZone.isHidden)
        let subscribed = await waitUntil { coordinator.subscribedSessionIDs.contains(fixture.references[0].rawValue) }
        XCTAssertTrue(subscribed)
    }

    func testReleasingATabHeaderOverARefusedStageSlotCancelsWithoutReorderingOrSplitting() async throws {
        // Tabs [A, B | C] with B | C active on a 480pt window: a third column on the ~288pt stage is below 120pt.
        let fixture = try await makeFixture(references: ["incoming", "left", "right"], windowWidth: 480) { store, ids in
            try await Self.openIncomingTabAndActivePair(store, incoming: ids[0], left: ids[1], right: ids[2])
        }
        defer { cleanup(fixture) }
        let coordinator = fixture.coordinator, window = fixture.window, stage = coordinator.workspaceView.stageContainer
        let ready = await waitUntil { coordinator.workspaceView.sidebar.agents.count == 3 && coordinator.subscribedSessionIDs.count == 2 }
        XCTAssertTrue(ready)
        window.contentView?.layoutSubtreeIfNeeded()
        XCTAssertLessThan(stage.splitView.bounds.width, 3 * SplitLayout.minimumPaneWidth + 2 * SplitLayout.gap)
        let tabOrder = coordinator.workspaceState.tabs.map(\.id), rootBefore = coordinator.workspaceState.activeTab?.root
        let headers = descendants(of: coordinator.workspaceView.tabBar)
            .filter { $0.accessibilityIdentifier() == "corral.tab" }
            .sorted { $0.convert($0.bounds, to: nil).minX < $1.convert($1.bounds, to: nil).minX }
        let source = try XCTUnwrap(headers.first).convert(try XCTUnwrap(headers.first).bounds, to: nil)
        let start = NSPoint(x: source.midX, y: source.midY)
        let stageFrame = stage.convert(stage.bounds, to: nil)
        let rightEdge = NSPoint(x: stageFrame.maxX - 6, y: stageFrame.midY)
        let commandsBefore = await fixture.link.commands().count

        send(.leftMouseDown, at: start, in: window)
        send(.leftMouseDragged, at: NSPoint(x: start.x + 20, y: start.y), in: window)
        send(.leftMouseDragged, at: rightEdge, in: window)
        XCTAssertTrue(stage.dropZone.isHidden, "the refused third column is never highlighted")
        send(.leftMouseUp, at: rightEdge, in: window)
        try? await Task.sleep(for: .milliseconds(400))

        XCTAssertEqual(coordinator.workspaceState.tabs.map(\.id), tabOrder, "a cancelled stage drop must not reorder the Tabs")
        XCTAssertEqual(coordinator.workspaceView.tabs.map(\.id), tabOrder)
        XCTAssertEqual(coordinator.workspaceState.activeTab?.root, rootBefore)
        XCTAssertNil(coordinator.terminalView(for: fixture.references[0]))
        let commands = await fixture.link.commands().dropFirst(commandsBefore)
        XCTAssertFalse(commands.contains { switch $0 { case .subscribe, .unsubscribe, .resize: true; default: false } })
    }

    func testReleasingATabHeaderInTheGutterRightOfTheStageCancelsWithoutReordering() async throws {
        // Tabs [A, B | C] with B | C active on a 480pt window; A is released in the 6pt gutter right of the stage.
        let fixture = try await makeFixture(references: ["incoming", "left", "right"], windowWidth: 480) { store, ids in
            try await Self.openIncomingTabAndActivePair(store, incoming: ids[0], left: ids[1], right: ids[2])
        }
        defer { cleanup(fixture) }
        let coordinator = fixture.coordinator, window = fixture.window, stage = coordinator.workspaceView.stageContainer
        let ready = await waitUntil { coordinator.workspaceView.sidebar.agents.count == 3 && coordinator.subscribedSessionIDs.count == 2 }
        XCTAssertTrue(ready)
        window.contentView?.layoutSubtreeIfNeeded()
        let tabOrder = coordinator.workspaceState.tabs.map(\.id), rootBefore = coordinator.workspaceState.activeTab?.root
        let bar = coordinator.workspaceView.tabBar
        let headers = descendants(of: bar)
            .filter { $0.accessibilityIdentifier() == "corral.tab" }
            .sorted { $0.convert($0.bounds, to: nil).minX < $1.convert($1.bounds, to: nil).minX }
        let source = try XCTUnwrap(headers.first).convert(try XCTUnwrap(headers.first).bounds, to: nil)
        let start = NSPoint(x: source.midX, y: source.midY)
        let stageFrame = stage.convert(stage.bounds, to: nil)
        let gutter = NSPoint(x: stageFrame.maxX + 3, y: stageFrame.midY)
        XCTAssertTrue(try XCTUnwrap(window.contentView).frame.contains(gutter), "in the window content")
        XCTAssertFalse(stageFrame.contains(gutter), "outside the stage")
        XCTAssertFalse(bar.convert(bar.bounds, to: nil).contains(gutter), "outside the tab bar")
        let commandsBefore = await fixture.link.commands().count

        send(.leftMouseDown, at: start, in: window)
        send(.leftMouseDragged, at: NSPoint(x: start.x + 20, y: start.y), in: window)
        send(.leftMouseDragged, at: gutter, in: window)
        XCTAssertTrue(stage.dropZone.isHidden)
        send(.leftMouseUp, at: gutter, in: window)
        try? await Task.sleep(for: .milliseconds(400))

        XCTAssertEqual(coordinator.workspaceState.tabs.map(\.id), tabOrder, "a release outside the bar and the stage cancels")
        XCTAssertEqual(coordinator.workspaceView.tabs.map(\.id), tabOrder)
        XCTAssertEqual(coordinator.workspaceState.activeTab?.root, rootBefore)
        let commands = await fixture.link.commands().dropFirst(commandsBefore)
        XCTAssertFalse(commands.contains { switch $0 { case .subscribe, .unsubscribe, .resize: true; default: false } })
    }

    func testAHiddenSessionShownByTwoBackgroundTabsPrewarmsAtTheFirstTabsFrame() throws {
        _ = NSApplication.shared
        let stage = NativeTerminalStageView(frame: NSRect(x: 0, y: 0, width: 1000, height: 600))
        let visible = SessionID("visible"), shared = SessionID("shared"), other = SessionID("other")
        let visibleView = CorralNativeTerminalView(frame: NSRect(x: 0, y: 0, width: 800, height: 480))
        let sharedView = CorralNativeTerminalView(frame: NSRect(x: 0, y: 0, width: 800, height: 480))
        let halfWidth = WorkspaceLayoutNode.split(direction: .horizontal, ratio: 0.5, first: .session(shared), second: .session(other))
        stage.update(root: .session(visible), focusedSessionID: visible, views: [visible: visibleView, shared: sharedView],
                     backgroundRoots: [.session(visible), .session(shared), halfWidth])
        XCTAssertFalse(visibleView.isHidden)
        XCTAssertTrue(sharedView.isHidden)
        XCTAssertEqual(sharedView.frame, visibleView.frame, "the first background Tab shows it full size, like the visible pane")
    }

    /// A session other Tabs show looks exactly like one no Tab shows, in Favorites and in its Space, in one or two
    /// columns, docked or floating: no fill, tint or mark. The active session's selection and the pointer's hover still
    /// mark their rows, and switching Tabs moves the selection.
    func testASessionOtherTabsShowLooksExactlyLikeOneNoTabShows() async throws {
        let fixture = try await makeFixture(references: ["home", "held", "free"]) { store, ids in
            _ = try await store.smartOpenSession(ids[0], gesture: .doubleClick)
        }
        defer { cleanup(fixture) }
        let coordinator = fixture.coordinator, ids = fixture.sessionIDs, window = fixture.window
        let workspace = coordinator.workspaceView, sidebar = workspace.sidebar, table = sidebar.agentsTable
        let listed = await waitUntil { sidebar.agents.count == 3 && sidebar.spaces.contains { $0.kind == .workspace } }
        XCTAssertTrue(listed)
        let home = coordinator.workspaceState.activeTabID
        XCTAssertEqual(coordinator.workspaceState.tabs.map(\.sessionIDs), [[ids[0]]], "only the home Tab shows a session")
        let space = try XCTUnwrap(sidebar.spaces.first { $0.kind == .workspace }).id
        func menu(_ title: String, on session: SessionID) throws {
            sidebar.selectSpace(id: CorralSidebarSpace.allSpacesID)
            let agent = try XCTUnwrap(sidebar.agents.first { $0.sessionID == session })
            let item = try XCTUnwrap(sidebar.agentContextMenu(for: agent.id)?.items.first { $0.title == title }, title)
            XCTAssertTrue(NSApp.sendAction(try XCTUnwrap(item.action), to: item.target, from: item))
        }
        for id in ids { try menu("收藏", on: id) }
        let favorited = await waitUntil { coordinator.workspaceState.favorites.count == 3 && sidebar.agents.allSatisfy(\.isFavorite) }
        XCTAssertTrue(favorited)

        let enter = try XCTUnwrap(NSEvent.enterExitEvent(with: .mouseEntered, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: window.windowNumber, context: nil, eventNumber: 0, trackingNumber: 0, userData: nil))
        let exit = try XCTUnwrap(NSEvent.enterExitEvent(with: .mouseExited, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: window.windowNumber, context: nil, eventNumber: 0, trackingNumber: 0, userData: nil))
        let expand = try XCTUnwrap(descendants(of: workspace.tabBar).first { $0.accessibilityIdentifier() == "corral.sidebar.expand" } as? NSButton)
        func settle() async { window.contentView?.layoutSubtreeIfNeeded(); try? await Task.sleep(for: .milliseconds(150)); window.contentView?.layoutSubtreeIfNeeded() }
        /// The row as its table draws it (row fill, selection, hover and cell), and the row view's own appearance.
        struct Look: Equatable { let pixels: Data; let selected: Bool; let alpha: CGFloat; let layerFill: [CGFloat]; let sublayers: Int }
        func look(_ session: SessionID, hovered: Bool = false) throws -> Look {
            let index = try XCTUnwrap(sidebar.agents.firstIndex { $0.sessionID == session })
            let row = try XCTUnwrap(table.rowView(atRow: index, makeIfNecessary: true)), bounds = table.rect(ofRow: index)
            if hovered { row.mouseEntered(with: enter) }
            defer { if hovered { row.mouseExited(with: exit) } }
            let bitmap = try XCTUnwrap(table.bitmapImageRepForCachingDisplay(in: bounds))
            table.cacheDisplay(in: bounds, to: bitmap)
            return Look(pixels: Data(bytes: try XCTUnwrap(bitmap.bitmapData), count: bitmap.bytesPerRow * bitmap.pixelsHigh),
                        selected: row.isSelected, alpha: row.alphaValue, layerFill: row.layer?.backgroundColor?.components ?? [],
                        sublayers: row.layer?.sublayers?.count ?? 0)
        }
        func looks() async throws -> [String: Look] {
            var seen: [String: Look] = [:]
            for layout in [SidebarLayout.singleColumn, .twoColumn] {
                var preferences = coordinator.userPreferences
                preferences.sidebarLayout = layout
                try await coordinator.updateUserPreferences(preferences)
                await settle()
                XCTAssertTrue(coordinator.userPreferences.sidebarLayout == layout && sidebar.isTwoColumn == (layout == .twoColumn), "\(layout.rawValue) applies")
                for floating in [false, true] {
                    if floating {
                        workspace.titleBar.collapseButton.performClick(nil)
                        // Collapsing and pinning save the sidebar's preferences; the next layout waits for that save.
                        let collapsed = await waitUntil { workspace.isSidebarCollapsed && coordinator.userPreferences.sidebarCollapsed }
                        XCTAssertTrue(collapsed)
                        expand.mouseEntered(with: enter)
                        let floated = await waitUntil(timeout: .seconds(2)) { workspace.isSidebarFloating }
                        XCTAssertTrue(floated, "resting on the expand control floats the collapsed sidebar")
                    }
                    for shown in [CorralSidebarSpace.favoritesID, space] {
                        sidebar.selectSpace(id: shown)
                        await settle()
                        for (name, session) in [("held", ids[1]), ("free", ids[2])] {
                            for hovered in [false, true] {
                                let key = "\(layout.rawValue) \(floating ? "floating" : "docked") \(shown == space ? "Space" : "Favorites") \(name)"
                                seen[key + (hovered ? " hovered" : "")] = try look(session, hovered: hovered)
                            }
                        }
                    }
                    if floating {
                        expand.performClick(nil)
                        let pinned = await waitUntil { !workspace.isSidebarCollapsed && !workspace.isSidebarFloating && !coordinator.userPreferences.sidebarCollapsed }
                        XCTAssertTrue(pinned, "a click while floating pins the sidebar")
                    }
                }
            }
            return seen
        }

        let alone = try await looks()
        XCTAssertEqual(alone.count, 32)
        for (key, value) in alone where !key.hasSuffix("hovered") {
            XCTAssertFalse(value.selected, key)
            XCTAssertNotEqual(value.pixels, alone[key + " hovered"]?.pixels, "\(key): hover marks the row")
        }
        // Two more Tabs show the held session; the home Tab is active again.
        for _ in 0..<2 {
            await coordinator.createWorkspaceTab()
            try menu("添加到当前标签页", on: ids[1])
            let added = await waitUntil { coordinator.workspaceState.activeTab?.root == .session(ids[1]) }
            XCTAssertTrue(added)
        }
        let holders = coordinator.workspaceState.tabs.filter { $0.sessionIDs.contains(ids[1]) }.map(\.id)
        XCTAssertEqual(holders.count, 2)
        XCTAssertFalse(holders.contains(home))
        await coordinator.selectWorkspaceTab(id: home)
        let returned = await waitUntil { coordinator.workspaceState.visibleSessionID == ids[0] }
        XCTAssertTrue(returned)

        let shared = try await looks()
        for key in alone.keys.sorted() {
            XCTAssertEqual(shared[key], alone[key], "\(key): a session two other Tabs show must look like one no Tab shows")
        }

        // Switching to a Tab that shows it makes it the active session, and only that marks it.
        await coordinator.selectWorkspaceTab(id: holders[0])
        let switched = await waitUntil { coordinator.workspaceState.visibleSessionID == ids[1] && sidebar.selectedSpaceID == space }
        XCTAssertTrue(switched)
        await settle()
        let active = try look(ids[1])
        XCTAssertTrue(active.selected, "the active session's row is selected")
        XCTAssertEqual(table.selectedRow, sidebar.agents.firstIndex { $0.sessionID == ids[1] })
        XCTAssertNotEqual(active.pixels, alone["twoColumn docked Space held"]?.pixels, "and draws the selection")
        XCTAssertEqual(try look(ids[2]), alone["twoColumn docked Space free"])
        await coordinator.selectWorkspaceTab(id: home)
        let back = await waitUntil { coordinator.workspaceState.visibleSessionID == ids[0] && table.selectedRow == sidebar.agents.firstIndex { $0.sessionID == ids[0] } }
        XCTAssertTrue(back)
        await settle()
        XCTAssertEqual(try look(ids[1]), alone["twoColumn docked Space held"], "leaving it for another Tab leaves no mark")
    }

    /// Sweeping up or down the Agents list picks the rows it spans, at most five, in one or two columns, top-down or
    /// bottom-up, docked or floating, in its Space or Favorites. While rows are picked a click toggles one (still at most
    /// five) and opens nothing, and a click on no row ends picking and selects the active session's row again.
    func testSweepingTheAgentsListPicksUpToFiveRowsThatClicksToggleAndABlankClickClears() async throws {
        let fixture = try await makeFixture(references: (1...7).map { "pick-\($0)" }) { store, ids in
            _ = try await store.smartOpenSession(ids[0], gesture: .doubleClick)
        }
        defer { cleanup(fixture) }
        let coordinator = fixture.coordinator, ids = fixture.sessionIDs, window = fixture.window
        let workspace = coordinator.workspaceView, sidebar = workspace.sidebar, table = sidebar.agentsTable
        let listed = await waitUntil { sidebar.agents.count == 7 && sidebar.spaces.contains { $0.kind == .workspace } }
        XCTAssertTrue(listed)
        for id in ids {
            let agent = try XCTUnwrap(sidebar.agents.first { $0.sessionID == id })
            let item = try XCTUnwrap(sidebar.agentContextMenu(for: agent.id)?.items.first { $0.title == "收藏" })
            XCTAssertTrue(NSApp.sendAction(try XCTUnwrap(item.action), to: item.target, from: item))
        }
        let favorited = await waitUntil { coordinator.workspaceState.favorites.count == 7 }
        XCTAssertTrue(favorited)
        let space = try XCTUnwrap(sidebar.spaces.first { $0.kind == .workspace }).id
        let expand = try XCTUnwrap(descendants(of: workspace.tabBar).first { $0.accessibilityIdentifier() == "corral.sidebar.expand" } as? NSButton)
        let enter = try XCTUnwrap(NSEvent.enterExitEvent(with: .mouseEntered, location: .zero, modifierFlags: [], timestamp: 0,
            windowNumber: window.windowNumber, context: nil, eventNumber: 0, trackingNumber: 0, userData: nil))
        func settle() async { window.contentView?.layoutSubtreeIfNeeded(); try? await Task.sleep(for: .milliseconds(150)); window.contentView?.layoutSubtreeIfNeeded() }
        func center(_ row: Int) -> NSPoint { let rect = table.convert(table.rect(ofRow: row), to: nil); return NSPoint(x: rect.midX, y: rect.midY) }
        /// One press, sweep and release, delivered as the window delivers them; it never pauses.
        func sweep(_ rows: [Int]) {
            send(.leftMouseDown, at: center(rows[0]), in: window)
            for row in rows.dropFirst() { send(.leftMouseDragged, at: center(row), in: window) }
            send(.leftMouseUp, at: center(rows[rows.count - 1]), in: window)
        }
        func click(_ point: NSPoint) { send(.leftMouseDown, at: point, in: window); send(.leftMouseUp, at: point, in: window) }
        /// A point of the list that no row covers: below a top-down list, above a bottom-up one.
        func blank() throws -> NSPoint {
            let scroll = try XCTUnwrap(table.enclosingScrollView), list = scroll.convert(scroll.bounds, to: nil)
            let rows = (0..<table.numberOfRows).reduce(CGRect.null) { $0.union(table.convert(table.rect(ofRow: $1), to: nil)) }
            if rows.minY - list.minY > 20 { return NSPoint(x: list.midX, y: (list.minY + rows.minY) / 2) }
            XCTAssertGreaterThan(list.maxY - rows.maxY, 20, "the list has room left over")
            return NSPoint(x: list.midX, y: (rows.maxY + list.maxY) / 2)
        }

        for (layout, order, floating, shown) in [(SidebarLayout.singleColumn, SidebarOrder.topDown, false, space),
                                                  (.twoColumn, .bottomUp, false, CorralSidebarSpace.favoritesID),
                                                  (.singleColumn, .bottomUp, true, CorralSidebarSpace.favoritesID),
                                                  (.twoColumn, .topDown, true, space)] {
            let label = "\(layout.rawValue) \(order) \(floating ? "floating" : "docked")"
            var preferences = coordinator.userPreferences
            preferences.sidebarLayout = layout; preferences.sidebarOrder = order; preferences.sidebarCollapsed = floating
            try await coordinator.updateUserPreferences(preferences)
            await settle()
            if floating {
                expand.mouseEntered(with: enter)
                let floated = await waitUntil(timeout: .seconds(2)) { workspace.isSidebarFloating }
                XCTAssertTrue(floated, label)
            }
            sidebar.selectSpace(id: shown)
            await settle()
            XCTAssertTrue(sidebar.isTwoColumn == (layout == .twoColumn) && sidebar.order == order && sidebar.agents.count == 7, label)
            let before = coordinator.workspaceState
            let active = try XCTUnwrap(sidebar.agents.firstIndex { $0.sessionID == before.visibleSessionID })
            XCTAssertEqual(table.selectedRowIndexes, [active], "\(label): the active session's row is selected")

            sweep([0, 1, 2, 3, 4, 5, 6])
            XCTAssertEqual(table.selectedRowIndexes, IndexSet(0...4), "\(label): a sweep down picks the pressed row and four more")
            click(center(2))
            XCTAssertEqual(table.selectedRowIndexes, [0, 1, 3, 4], "\(label): a click on a picked row drops it")
            click(center(6))
            XCTAssertEqual(table.selectedRowIndexes, [0, 1, 3, 4, 6], "\(label): a click on another row picks it")
            click(center(5))
            XCTAssertEqual(table.selectedRowIndexes, [0, 1, 3, 4, 6], "\(label): never more than five")
            try await Task.sleep(for: .milliseconds(200))
            XCTAssertEqual(coordinator.workspaceState, before, "\(label): picking opens and switches nothing")
            click(try blank())
            XCTAssertEqual(table.selectedRowIndexes, [active], "\(label): a click on no row ends picking")

            sweep([6, 5, 4, 3, 2, 1, 0])
            XCTAssertEqual(table.selectedRowIndexes, IndexSet(2...6), "\(label): a sweep up picks the pressed row and four above")
            click(try blank())
            XCTAssertEqual(table.selectedRowIndexes, [active], label)
            click(center(3))
            let opened = await waitUntil { coordinator.workspaceState.visibleSessionID == sidebar.agents[3].sessionID }
            XCTAssertTrue(opened, "\(label): after picking ends a click opens its session again")
            if floating {
                expand.performClick(nil)
                let pinned = await waitUntil { !workspace.isSidebarCollapsed && !coordinator.userPreferences.sidebarCollapsed }
                XCTAssertTrue(pinned, label)
            }
        }
    }

    /// The right-click on picked sessions opens them side by side in a new Tab just right of the active one: one column
    /// each, left to right in list order, equal widths, shown at once, and picking ends. Tabs that showed them keep them,
    /// the new Tab survives switching away and back and a reload, five columns fit, and a stage too narrow for them
    /// withholds the action.
    func testTheRightClickOpensPickedSessionsSideBySideInANewTabRightOfTheActiveOne() async throws {
        let fixture = try await makeFixture(references: (1...7).map { "side-\($0)" }) { store, ids in
            _ = try await store.smartOpenSession(ids[0], gesture: .doubleClick)
            _ = try await store.createTab()
            _ = try await store.smartOpenSession(ids[6], gesture: .doubleClick)
            _ = try await store.switchTab(await store.snapshot().tabs[0].id)
        }
        defer { cleanup(fixture) }
        let coordinator = fixture.coordinator, ids = fixture.sessionIDs, window = fixture.window
        let workspace = coordinator.workspaceView, sidebar = workspace.sidebar, table = sidebar.agentsTable
        let listed = await waitUntil { sidebar.agents.count == 7 }
        XCTAssertTrue(listed)
        let home = coordinator.workspaceState.tabs[0].id, other = coordinator.workspaceState.tabs[1].id
        XCTAssertEqual(coordinator.workspaceState.activeTabID, home)
        func settle() async { window.contentView?.layoutSubtreeIfNeeded(); try? await Task.sleep(for: .milliseconds(150)); window.contentView?.layoutSubtreeIfNeeded() }
        func center(_ row: Int) -> NSPoint { let rect = table.convert(table.rect(ofRow: row), to: nil); return NSPoint(x: rect.midX, y: rect.midY) }
        func sweep(_ rows: ClosedRange<Int>, upward: Bool = false) {
            let path = upward ? Array(rows.reversed()) : Array(rows)
            send(.leftMouseDown, at: center(path[0]), in: window)
            for row in path.dropFirst() { send(.leftMouseDragged, at: center(row), in: window) }
            send(.leftMouseUp, at: center(path[path.count - 1]), in: window)
        }
        func menu(at row: Int) throws -> NSMenu {
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: .rightMouseDown, location: center(row), modifierFlags: [], timestamp: 0,
                windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
            let menu = try XCTUnwrap(table.menu(for: event))
            menu.update()
            return menu
        }
        func open(_ count: Int, from row: Int) throws {
            let item = try XCTUnwrap(try menu(at: row).items.first { $0.title == "在右侧新标签页并排打开（\(count)）" })
            XCTAssertTrue(item.isEnabled)
            XCTAssertTrue(NSApp.sendAction(try XCTUnwrap(item.action), to: item.target, from: item))
        }
        func columns() -> [CGRect] { workspace.stageContainer.splitView.projection.panes.map(\.frame) }
        /// The terminals the columns draw, left to right, as laid out in the window.
        func terminals() -> [CGRect] {
            func descendants(_ view: NSView) -> [NSView] { view.subviews + view.subviews.flatMap(descendants) }
            return descendants(workspace.stageContainer).compactMap { $0 as? CorralNativeTerminalView }.filter { !$0.isHiddenOrHasHiddenAncestor }
                .map { $0.convert($0.bounds, to: nil) }.sorted { $0.minX < $1.minX }
        }
        /// Both the column cells and the terminals in them are equal to the point (whole-point stages leave at most one
        /// point over, on the right).
        func assertEqualColumns(_ count: Int, _ context: String, file: StaticString = #filePath, line: UInt = #line) {
            for (name, frames) in [("cells", columns()), ("terminals", terminals())] {
                let widths = frames.map(\.width)
                XCTAssertEqual(widths.count, count, "\(name) (\(context))", file: file, line: line)
                XCTAssertLessThanOrEqual((widths.max() ?? 0) - (widths.min() ?? 0), 1, "\(name) \(widths) (\(context))", file: file, line: line)
            }
        }

        // Bottom-up lists read top to bottom on screen too: the columns follow the rows as shown, however they were swept.
        var preferences = coordinator.userPreferences
        preferences.sidebarOrder = .bottomUp
        try await coordinator.updateUserPreferences(preferences)
        sidebar.selectSpace(id: CorralSidebarSpace.allSpacesID)
        await settle()
        sweep(0...2, upward: true)
        let picked = (0...2).compactMap { sidebar.agents[$0].sessionID }
        XCTAssertTrue(picked.contains(ids[6]), "a session another Tab shows is among the picks")
        XCTAssertEqual(table.selectedRowIndexes, IndexSet(0...2))
        XCTAssertEqual(try menu(at: 5).items.map(\.title), ["在右侧新标签页并排打开（3）"], "the right-click offers the picks, wherever it lands")
        try open(3, from: 1)
        let three = await waitUntil { coordinator.workspaceState.tabs.count == 3 && coordinator.workspaceState.activeTab?.sessionIDs == picked }
        XCTAssertTrue(three, "a new Tab shows the three picks")
        var state = coordinator.workspaceState
        let sideBySide = state.activeTabID
        XCTAssertEqual(state.tabs.map(\.id), [home, sideBySide, other], "the new Tab sits just right of the Tab it was opened from")
        XCTAssertEqual(state.activeTab?.root, WorkspaceLayoutNode.equalColumns(picked.map(WorkspaceLayoutNode.session)), "one row of equal columns")
        XCTAssertEqual(state.visibleSessionID, picked[0], "the leftmost column has the focus")
        XCTAssertNil(state.previewUID)
        XCTAssertEqual(state.tabs.first { $0.id == home }?.sessionIDs, [ids[0]], "the Tab they came from keeps its session")
        XCTAssertEqual(state.tabs.first { $0.id == other }?.sessionIDs, [ids[6]])
        await settle()
        let threeColumns = columns()
        XCTAssertEqual(workspace.stageContainer.splitView.projection.panes.map(\.sessionID), picked, "left to right in list order")
        XCTAssertEqual(threeColumns.map(\.minX), threeColumns.map(\.minX).sorted())
        XCTAssertTrue(threeColumns.allSatisfy { $0.minY == threeColumns[0].minY && $0.height == threeColumns[0].height }, "one row")
        assertEqualColumns(3, "opened")
        XCTAssertEqual(table.selectedRowIndexes, IndexSet(integer: try XCTUnwrap(sidebar.agents.firstIndex { $0.sessionID == picked[0] })),
                       "picking ended; the active session's row is selected")
        let streams = picked.compactMap { id in ids.firstIndex(of: id).map { fixture.references[$0].rawValue } }
        let subscribed = await waitUntil { streams.count == 3 && streams.allSatisfy(coordinator.subscribedSessionIDs.contains) }
        XCTAssertTrue(subscribed, "every column streams")

        // Switching away and back, and a reload from disk, keep the Tab as it was made.
        await coordinator.selectWorkspaceTab(id: home)
        let left = await waitUntil { coordinator.workspaceState.visibleSessionID == ids[0] }
        XCTAssertTrue(left)
        await coordinator.selectWorkspaceTab(id: sideBySide)
        await settle()
        XCTAssertEqual(coordinator.workspaceState.activeTab?.root, state.activeTab?.root)
        XCTAssertEqual(columns(), threeColumns, "the columns come back where they were")
        assertEqualColumns(3, "back from another Tab")
        let openedSize = window.frame.size
        for width: CGFloat in [1_700, 1_000, 760] {
            window.setFrame(NSRect(origin: window.frame.origin, size: NSSize(width: width, height: openedSize.height)), display: true, animate: false)
            await settle()
            assertEqualColumns(3, "a \(width)pt window, \(workspace.stageContainer.splitView.bounds.width)pt stage")
        }
        window.setFrame(NSRect(origin: window.frame.origin, size: openedSize), display: true, animate: false)
        await settle()
        XCTAssertEqual(columns(), threeColumns, "and back at the first width, where they were")
        let reloaded = try CorralWorkspaceStore(applicationSupportDirectory: fixture.root)
        let persisted = await reloaded.snapshot().tabs
        XCTAssertEqual(persisted, coordinator.workspaceState.tabs, "and survive a reload")

        // Five fit on this stage; the new Tab again goes just right of the active one.
        preferences = coordinator.userPreferences
        preferences.sidebarOrder = .topDown
        try await coordinator.updateUserPreferences(preferences)
        await settle()
        sweep(0...6)
        let five = (0...4).compactMap { sidebar.agents[$0].sessionID }
        XCTAssertEqual(table.selectedRowIndexes, IndexSet(0...4))
        try open(5, from: 0)
        let opened = await waitUntil { coordinator.workspaceState.tabs.count == 4 && coordinator.workspaceState.activeTab?.sessionIDs == five }
        XCTAssertTrue(opened)
        state = coordinator.workspaceState
        XCTAssertEqual(state.tabs.map(\.id).firstIndex(of: state.activeTabID), 2)
        await settle()
        XCTAssertEqual(columns().count, 5)
        XCTAssertTrue(columns().allSatisfy { $0.width >= SplitLayout.minimumPaneWidth }, "five columns keep the pane minimum")
        assertEqualColumns(5, "five")

        // A stage too narrow for five withholds the action and keeps the picks.
        var frame = window.frame
        frame.size.width = 760
        window.setFrame(frame, display: true, animate: false)
        await settle()
        sweep(0...6)
        let narrow = try menu(at: 0).items
        XCTAssertEqual(narrow.map(\.title), ["窗口太窄，放不下 5 列并排"])
        XCTAssertFalse(narrow[0].isEnabled)
        XCTAssertEqual(table.selectedRowIndexes, IndexSet(0...4))
        XCTAssertEqual(coordinator.workspaceState.tabs.count, 4)
    }

    /// The side-by-side item is judged when it fires, not when its menu was built: one taken at a wide window and fired
    /// after the stage shrank below the columns' minimum changes nothing (no Tab, no resize, the picks stay), and the
    /// same item works again once the window is wide enough.
    func testASideBySideItemFiredAfterTheStageShrankChangesNothingUntilTheColumnsFitAgain() async throws {
        let fixture = try await makeFixture(references: (1...4).map { "gate-\($0)" }) { store, ids in
            _ = try await store.smartOpenSession(ids[0], gesture: .doubleClick)
        }
        defer { cleanup(fixture) }
        let coordinator = fixture.coordinator, window = fixture.window
        let workspace = coordinator.workspaceView, sidebar = workspace.sidebar, table = sidebar.agentsTable
        let listed = await waitUntil { sidebar.agents.count == 4 }
        XCTAssertTrue(listed)
        func settle() async { window.contentView?.layoutSubtreeIfNeeded(); try? await Task.sleep(for: .milliseconds(300)); window.contentView?.layoutSubtreeIfNeeded() }
        func center(_ row: Int) -> NSPoint { let rect = table.convert(table.rect(ofRow: row), to: nil); return NSPoint(x: rect.midX, y: rect.midY) }
        func resize(to size: NSSize) async {
            var frame = window.frame
            frame.size = size
            window.setFrame(frame, display: true, animate: false)
            await settle()
        }
        send(.leftMouseDown, at: center(0), in: window)
        for row in 1...2 { send(.leftMouseDragged, at: center(row), in: window) }
        send(.leftMouseUp, at: center(2), in: window)
        XCTAssertEqual(table.selectedRowIndexes, IndexSet(0...2))
        let event = try XCTUnwrap(NSEvent.mouseEvent(with: .rightMouseDown, location: center(1), modifierFlags: [], timestamp: 0,
            windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        let menu = try XCTUnwrap(table.menu(for: event))
        menu.update()
        let item = try XCTUnwrap(menu.items.first { $0.title == "在右侧新标签页并排打开（3）" })
        XCTAssertTrue(item.isEnabled, "three columns fit the wide stage")
        let wide = window.frame.size

        await resize(to: NSSize(width: 480, height: 540))
        let stage = workspace.stageContainer.splitView.bounds
        XCTAssertLessThan(stage.width, 3 * SplitLayout.minimumPaneWidth + 2 * SplitLayout.gap, "three columns no longer fit")
        XCTAssertFalse(item.isEnabled, "the menu, still open, disables its item as the stage shrinks")
        let state = coordinator.workspaceState
        let panes = workspace.stageContainer.splitView.projection.panes, sent = await fixture.link.commands().count
        XCTAssertTrue(NSApp.sendAction(try XCTUnwrap(item.action), to: item.target, from: item), "the stale item still fires")
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(coordinator.workspaceState, state, "no Tab is made or switched to")
        let saved = await (try CorralWorkspaceStore(applicationSupportDirectory: fixture.root)).snapshot()
        XCTAssertEqual(saved, state, "nothing is saved")
        XCTAssertEqual(table.selectedRowIndexes, IndexSet(0...2), "the picks stay")
        XCTAssertEqual(workspace.stageContainer.splitView.projection.panes, panes, "the stage keeps its panes")
        let after = await fixture.link.commands().dropFirst(sent)
        XCTAssertFalse(after.contains { switch $0 { case .resize, .subscribe, .unsubscribe: true; default: false } }, "no PTY is touched")
        menu.update()
        XCTAssertFalse(item.isEnabled, "validated again, it stays disabled")

        await resize(to: wide)
        XCTAssertTrue(item.isEnabled, "and enables it again once the columns fit")
        XCTAssertTrue(NSApp.sendAction(try XCTUnwrap(item.action), to: item.target, from: item))
        let opened = await waitUntil { coordinator.workspaceState.tabs.count == 2 && coordinator.workspaceState.activeTab?.sessionIDs.count == 3 }
        XCTAssertTrue(opened, "once the columns fit, the same item opens them")
        let ended = await waitUntil { table.selectedRowIndexes.count == 1 }
        XCTAssertTrue(ended, "and picking ends")
    }

    /// The open an enabled side-by-side item queues is judged as the store commits, on the window as it is then: a shrink
    /// below the columns' minimum, or a change of picks, in the same turn as the item fired (before the queued open has
    /// run) leaves no Tab, nothing saved, no PTY touched and the picks as they are; widened, with the picks back, it opens.
    func testASideBySideOpenQueuedAtAWideWindowIsJudgedOnTheWindowItCommitsTo() async throws {
        let fixture = try await makeFixture(references: (1...4).map { "race-\($0)" }) { store, ids in
            _ = try await store.smartOpenSession(ids[0], gesture: .doubleClick)
        }
        defer { cleanup(fixture) }
        let coordinator = fixture.coordinator, window = fixture.window
        let workspace = coordinator.workspaceView, sidebar = workspace.sidebar, table = sidebar.agentsTable
        let listed = await waitUntil { sidebar.agents.count == 4 }
        XCTAssertTrue(listed)
        func settle() async { window.contentView?.layoutSubtreeIfNeeded(); try? await Task.sleep(for: .milliseconds(300)); window.contentView?.layoutSubtreeIfNeeded() }
        func center(_ row: Int) -> NSPoint { let rect = table.convert(table.rect(ofRow: row), to: nil); return NSPoint(x: rect.midX, y: rect.midY) }
        func click(_ row: Int) { send(.leftMouseDown, at: center(row), in: window); send(.leftMouseUp, at: center(row), in: window) }
        func resize(to size: NSSize) { var frame = window.frame; frame.size = size; window.setFrame(frame, display: true, animate: false) }
        let shown = Set(fixture.sessionIDs.indices.filter { coordinator.workspaceState.activeTab?.sessionIDs.contains(fixture.sessionIDs[$0]) == true }
            .map { fixture.references[$0] })
        func unchanged(since state: CorralWorkspaceState, commands sent: Int, picks: IndexSet, _ context: String) async throws {
            try await Task.sleep(for: .milliseconds(500))
            await settle()
            XCTAssertEqual(coordinator.workspaceState, state, "no Tab is made or switched to (\(context))")
            let saved = await (try CorralWorkspaceStore(applicationSupportDirectory: fixture.root)).snapshot()
            XCTAssertEqual(saved, state, "nothing is saved (\(context))")
            XCTAssertEqual(table.selectedRowIndexes, picks, "the picks stay as they are (\(context))")
            let after = await fixture.link.commands().dropFirst(sent)
            XCTAssertFalse(after.contains { switch $0 {
                case let .resize(reference, _): !shown.contains(reference)
                case .subscribe, .unsubscribe: true
                default: false } }, "no PTY beyond the shown one is touched (\(context))")
        }
        send(.leftMouseDown, at: center(0), in: window)
        for row in 1...2 { send(.leftMouseDragged, at: center(row), in: window) }
        send(.leftMouseUp, at: center(2), in: window)
        XCTAssertEqual(table.selectedRowIndexes, IndexSet(0...2))
        let event = try XCTUnwrap(NSEvent.mouseEvent(with: .rightMouseDown, location: center(1), modifierFlags: [], timestamp: 0,
            windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        let menu = try XCTUnwrap(table.menu(for: event))
        menu.update()
        let item = try XCTUnwrap(menu.items.first { $0.title == "在右侧新标签页并排打开（3）" })
        let action = try XCTUnwrap(item.action), wide = window.frame.size
        XCTAssertTrue(item.isEnabled, "three columns fit the wide stage")

        // Fired, then shrunk in the same turn: the queued open finds the stage too narrow as it commits.
        var state = coordinator.workspaceState, sent = await fixture.link.commands().count
        XCTAssertTrue(NSApp.sendAction(action, to: item.target, from: item))
        resize(to: NSSize(width: 480, height: 540))
        window.contentView?.layoutSubtreeIfNeeded()
        XCTAssertLessThan(workspace.stageContainer.splitView.bounds.width, 3 * SplitLayout.minimumPaneWidth + 2 * SplitLayout.gap,
                          "three columns no longer fit")
        try await unchanged(since: state, commands: sent, picks: IndexSet(0...2), "shrunk in the turn it fired")

        // Fired at the wide window again, then a click drops a pick in the same turn: the open is for picks gone by then.
        resize(to: wide)
        await settle()
        menu.update()
        XCTAssertTrue(item.isEnabled, "the columns fit again")
        state = coordinator.workspaceState
        sent = await fixture.link.commands().count
        XCTAssertTrue(NSApp.sendAction(action, to: item.target, from: item))
        click(2)
        try await unchanged(since: state, commands: sent, picks: IndexSet(0...1), "a pick dropped in the turn it fired")

        // The pick back and the window wide, the same item opens the three side by side.
        click(2)
        XCTAssertEqual(table.selectedRowIndexes, IndexSet(0...2))
        menu.update()
        XCTAssertTrue(item.isEnabled)
        XCTAssertTrue(NSApp.sendAction(action, to: item.target, from: item))
        let opened = await waitUntil { coordinator.workspaceState.tabs.count == 2 && coordinator.workspaceState.activeTab?.sessionIDs.count == 3 }
        XCTAssertTrue(opened, "once nothing stands in the way, the same item opens them")
        let ended = await waitUntil { table.selectedRowIndexes.count == 1 }
        XCTAssertTrue(ended, "and picking ends")
    }

    // MARK: - Fixture

    /// Tab 1: shared | companion (active). Tab 2: shared alone.
    private static func openSplitTabAndCollectionTab(_ store: CorralWorkspaceStore, shared: SessionID, companion: SessionID) async throws {
        _ = try await store.smartOpenSession(shared, gesture: .doubleClick)
        _ = try await store.splitSession(companion, target: shared, edge: .right)
        let splitTab = await store.snapshot().activeTabID
        _ = try await store.createTab()
        _ = try await store.splitSession(shared, edge: .center)
        _ = try await store.switchTab(splitTab)
    }

    /// Tab 1: incoming alone. Tab 2: left | right (active).
    private static func openIncomingTabAndActivePair(_ store: CorralWorkspaceStore, incoming: SessionID, left: SessionID, right: SessionID) async throws {
        _ = try await store.smartOpenSession(incoming, gesture: .doubleClick)
        _ = try await store.createTab()
        _ = try await store.smartOpenSession(left)
        _ = try await store.splitSession(right, target: left, edge: .right)
    }

    private struct Fixture {
        let coordinator: CorralApplicationCoordinator
        let link: MultiTabRecordingSessionLink
        let references: [SessionReference]
        let sessionIDs: [SessionID]
        let window: NSWindow
        let root: URL
    }

    private func makeFixture(
        references names: [String],
        windowWidth: CGFloat = 1_200,
        prepare: (CorralWorkspaceStore, [SessionID]) async throws -> Void
    ) async throws -> Fixture {
        _ = NSApplication.shared
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("corral-multitab-\(UUID().uuidString)", isDirectory: true)
        let store = try CorralWorkspaceStore(applicationSupportDirectory: root)
        let preferences = try UserPreferencesStore(applicationSupportDirectory: root)
        let references = try names.map { try SessionReference($0) }
        let sessionIDs = references.map { SessionID("\(deviceID.rawValue.utf8.count):\(deviceID.rawValue)\($0.rawValue)") }
        try await prepare(store, sessionIDs)
        let link = MultiTabRecordingSessionLink()
        let coordinator = CorralApplicationCoordinator(
            deviceRepository: MultiTabEmptyDeviceRepository(),
            credentialVault: MultiTabEmptyCredentialVault(),
            sessionLink: link,
            deviceSessionLifecycle: CoordinatorDeviceSessionLifecycle(sessionLink: link),
            workspaceStore: store,
            userPreferencesStore: preferences,
            initialWorkspaceState: await store.snapshot(),
            initialUserPreferences: await preferences.snapshot(),
            environment: [
                "CORRAL_NATIVE_ENDPOINT": "ws://127.0.0.1:9919/ws",
                "CORRAL_NATIVE_TOKEN": "multitab-test-only",
                "CORRAL_NATIVE_BACKGROUND": "1"
            ]
        )
        let window = try XCTUnwrap(coordinator.windowController.window)
        var frame = window.frame
        frame.size = NSSize(width: windowWidth, height: 800)
        window.setFrame(frame, display: true, animate: false)
        window.orderBack(nil)
        window.displayIfNeeded()
        window.contentView?.layoutSubtreeIfNeeded()
        coordinator.workspaceView.layoutSubtreeIfNeeded()
        await coordinator.start()
        try await link.emit(.control(.listing(listing(sequence: 1, references: references))))
        return Fixture(coordinator: coordinator, link: link, references: references, sessionIDs: sessionIDs, window: window, root: root)
    }

    private func listing(sequence: UInt64, references: [SessionReference]) -> SessionListing {
        SessionListing(requestID: 1, sequence: sequence, workspaces: [
            WorkspaceRecord(workingDirectory: "/fixture/multitab", sessionCount: references.count, aggregateState: .idle,
                            sessions: references.map {
                WireSessionRecord(reference: $0, name: $0.rawValue, workingDirectory: "/fixture/multitab", state: .idle, rows: 24, columns: 80)
            })
        ])
    }

    private func cleanup(_ fixture: Fixture) {
        fixture.window.close()
        Task { await fixture.coordinator.stop() }
        try? FileManager.default.removeItem(at: fixture.root)
    }

    private func send(_ type: NSEvent.EventType, at point: NSPoint, in window: NSWindow) {
        guard let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                             windowNumber: window.windowNumber, context: nil, eventNumber: 0,
                                             clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1) else {
            return XCTFail("Could not build \(type)")
        }
        window.sendEvent(event)
    }

    private func descendants(of view: NSView) -> [NSView] {
        view.subviews + view.subviews.flatMap(descendants)
    }

    private func waitUntil(timeout: Duration = .seconds(8), _ predicate: @MainActor () async -> Bool) async -> Bool {
        let deadline = ContinuousClock.now.advanced(by: timeout)
        while ContinuousClock.now < deadline {
            if await predicate() { return true }
            try? await Task.sleep(for: .milliseconds(20))
        }
        return await predicate()
    }
}

private actor MultiTabEmptyDeviceRepository: DeviceRepositoryProtocol {
    func listDevices() async throws -> [DeviceRecord] { [] }
    func save(_ device: DeviceRecord) async throws {}
    func delete(id: DeviceID) async throws {}
}

private actor MultiTabEmptyCredentialVault: DeviceCredentialVault {
    func store(_ secret: String, for handle: CredentialHandle) async throws {}
    func resolve(_ handle: CredentialHandle) async throws -> String? { nil }
    func delete(_ handle: CredentialHandle) async throws {}
}

private actor MultiTabRecordingSessionLink: SessionLinkProtocol {
    private let stream = MultiTabEventStream()
    private var authenticated: AuthenticatedConnection?
    private var ordinal: UInt64 = 0
    private var sentCommands: [ClientCommand] = []

    func connect(to endpoint: ApprovedEndpoint, deviceID: DeviceID, credential: CredentialHandle) async throws -> AuthenticatedConnection {
        let connection = try AuthenticatedConnection(linkInstanceID: LinkInstanceID(), deviceID: deviceID, connectionEpoch: ConnectionEpoch(1))
        authenticated = connection
        return connection
    }

    func eventStream() async throws -> any SessionEventStream { stream }

    func send(_ command: ClientCommand) async throws -> CommandSendReceipt {
        sentCommands.append(command)
        if case let .subscribe(reference, _) = command {
            try await emit(.frame(.snapshot(reference: reference, ansi: Data())))
        }
        let requestID: UInt32? = switch command {
        case let .list(id): id
        case let .input(request): request.sequence
        case let .createAgent(request): request.requestID
        case let .closeSession(request): request.requestID
        default: nil
        }
        return CommandSendReceipt(requestID: requestID, socketWritten: true)
    }

    func disconnect() async {
        authenticated = nil
        await stream.finish()
    }

    func emit(_ event: SessionEvent) async throws {
        guard let authenticated else { throw SessionLinkFailure.disconnected }
        ordinal += 1
        let origin = SessionEventOrigin(linkInstanceID: authenticated.linkInstanceID, deviceID: authenticated.deviceID,
                                        connectionEpoch: authenticated.connectionEpoch, receiveOrdinal: ReceiveOrdinal(ordinal))
        try await stream.yield(SessionEventEnvelope(origin: origin, wireByteCount: 0, event: event))
    }

    func commands() -> [ClientCommand] { sentCommands }
}

private actor MultiTabEventStream: SessionEventStream {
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
