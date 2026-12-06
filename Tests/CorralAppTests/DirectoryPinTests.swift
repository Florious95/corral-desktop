import AppKit
import CorralContracts
import CorralProtocol
import CorralServices
import CorralUI
import Foundation
import XCTest
@testable import CorralApp

/// Directory rows pin from a real right-click: pinned directories lead the list and the pin is kept in workspace.json
/// by full path, even while the directory has no live session.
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
        let expected = ["case-twin", "left-twin", "right-twin", "x-twin", "upper-twin"]
        let fixture = try await makeFixture(sessions: sessions)
        defer { cleanup(fixture) }
        let sidebar = fixture.coordinator.workspaceView.sidebar
        sidebar.selectSpace(id: CorralSidebarSpace.allSpacesID) // list every directory's agent, to tell the twin rows apart
        // Same name (case-insensitively), so the full path decides: /work/c/twin, left/Twin, right/Twin, x/Twin, y/TWIN.
        func twinOrder() -> [String] {
            sidebar.spaces.filter { $0.name.lowercased() == "twin" }.compactMap { space in sidebar.agents.first { $0.spaceID == space.id }?.name }
        }
        XCTAssertEqual(twinOrder(), expected)
        for round in 1...8 {
            try choose("固定", onSpace: "Zulu", expecting: ["新建 Agent", "固定"], in: fixture)
            let pinned = await waitUntil { sidebar.spaces.dropFirst(2).first?.name == "Zulu" }
            XCTAssertTrue(pinned)
            XCTAssertEqual(twinOrder(), expected, "round \(round): pinning Zulu")
            try choose("取消固定", onSpace: "Zulu", expecting: ["新建 Agent", "取消固定"], in: fixture)
            let unpinned = await waitUntil { sidebar.spaces.last?.name == "Zulu" }
            XCTAssertTrue(unpinned)
            XCTAssertEqual(twinOrder(), expected, "round \(round): unpinning Zulu")
            try await fixture.link.emit(.control(.listing(listing(sequence: UInt64(round + 1), sessions: sessions))))
            try? await Task.sleep(for: .milliseconds(50))
            XCTAssertEqual(twinOrder(), expected, "round \(round): catalog refresh")
        }
    }

    // MARK: - Fixture

    private struct Fixture {
        let coordinator: CorralApplicationCoordinator
        let link: DirectoryPinRecordingLink
        let window: NSWindow
        let root: URL
    }

    /// `sessions` maps each directory to the one session listed in it.
    private func makeFixture(sessions: [String: String]? = nil) async throws -> Fixture {
        let sessions = sessions ?? directories
        _ = NSApplication.shared
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("corral-directory-pin-\(UUID().uuidString)", isDirectory: true)
        let store = try CorralWorkspaceStore(applicationSupportDirectory: root)
        let preferences = try UserPreferencesStore(applicationSupportDirectory: root)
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

    /// The menu a real right-click on the row's centre resolves through the Spaces table.
    private func rightClickMenu(onRow row: Int, in fixture: Fixture) throws -> NSMenu? {
        let table = fixture.coordinator.workspaceView.sidebar.spacesTable
        table.layoutSubtreeIfNeeded()
        let rect = table.rect(ofRow: row)
        let location = table.convert(NSPoint(x: rect.midX, y: rect.midY), to: nil)
        let event = try XCTUnwrap(NSEvent.mouseEvent(with: .rightMouseDown, location: location, modifierFlags: [],
                                                     timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: fixture.window.windowNumber,
                                                     context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        let hit = fixture.window.contentView?.hitTest(location)
        XCTAssertTrue(hit === table || hit?.isDescendant(of: table) == true, "the right-click lands on the Spaces table")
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

    func connect(to endpoint: ApprovedEndpoint, deviceID: DeviceID, credential: CredentialHandle) async throws -> AuthenticatedConnection {
        let connection = try AuthenticatedConnection(linkInstanceID: LinkInstanceID(), deviceID: deviceID, connectionEpoch: ConnectionEpoch(1))
        authenticated = connection
        return connection
    }

    func eventStream() async throws -> any SessionEventStream { stream }

    func send(_ command: ClientCommand) async throws -> CommandSendReceipt {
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
