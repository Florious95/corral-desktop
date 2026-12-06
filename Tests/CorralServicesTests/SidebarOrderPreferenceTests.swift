import CorralContracts
@testable import CorralServices
import Foundation
import XCTest

final class SidebarOrderPreferenceTests: XCTestCase {
    private func temporaryDirectory() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("sidebar-order-\(UUID().uuidString)", isDirectory: true)
    }

    func testAFileWithoutTheDirectoryKeepsEveryValueAndReadsTopDown() async throws {
        let support = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: support) }
        let namespace = support.appendingPathComponent("com.corral.native.dev", isDirectory: true)
        try FileManager.default.createDirectory(at: namespace, withIntermediateDirectories: true)
        let previous = #"{"theme":"dark","fontFamily":"Menlo, monospace","fontSize":17,"followDirectory":true,"sidebarCollapsed":true,"piOpenMode":"gui"}"#
        try Data(previous.utf8).write(to: namespace.appendingPathComponent(UserPreferencesStore.storageFilename))
        let restored = await (try UserPreferencesStore(applicationSupportDirectory: support)).snapshot()
        XCTAssertEqual(restored, UserPreferences(theme: .dark, fontFamily: "Menlo, monospace", fontSize: 17, followDirectory: true,
                                                 sidebarCollapsed: true, piOpenMode: .gui, sidebarOrder: .topDown))
        XCTAssertEqual(UserPreferences().sidebarOrder, .topDown, "a fresh install lists top-down")
        let garbage = try JSONDecoder().decode(UserPreferences.self, from: Data(#"{"sidebarOrder":"sideways","fontSize":15}"#.utf8))
        XCTAssertEqual(garbage.sidebarOrder, .topDown, "an unknown stored direction falls back to top-down")
        XCTAssertEqual(garbage.fontSize, 15)
    }

    func testBottomUpSurvivesUnrelatedUpdatesAndAReload() async throws {
        let support = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: support) }
        let store = try UserPreferencesStore(applicationSupportDirectory: support)
        var preferences = await store.snapshot()
        preferences.sidebarOrder = .bottomUp
        let stored = try await store.update(preferences)
        XCTAssertEqual(stored.sidebarOrder, .bottomUp, "update() stores the direction")

        var unrelated = await store.snapshot()
        unrelated.fontSize = 18
        let updated = try await store.update(unrelated)
        XCTAssertEqual(updated.sidebarOrder, .bottomUp, "an unrelated update keeps the direction")
        let collapsed = try await store.setSidebarCollapsed(true)
        XCTAssertEqual(collapsed.sidebarOrder, .bottomUp)

        let reopened = await (try UserPreferencesStore(applicationSupportDirectory: support)).snapshot()
        XCTAssertEqual(reopened.sidebarOrder, .bottomUp, "the direction comes back after a reload")
        XCTAssertEqual(reopened.fontSize, 18)
        XCTAssertTrue(reopened.sidebarCollapsed)
        let json = try String(contentsOf: support.appendingPathComponent("com.corral.native.dev/preferences.json"), encoding: .utf8)
        XCTAssertTrue(json.contains(#""sidebarOrder":"bottomUp""#), json)
    }
}
