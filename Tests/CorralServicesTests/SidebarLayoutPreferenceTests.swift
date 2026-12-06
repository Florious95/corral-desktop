import CorralContracts
@testable import CorralServices
import Foundation
import XCTest

final class SidebarLayoutPreferenceTests: XCTestCase {
    private func temporaryDirectory() -> URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("sidebar-layout-\(UUID().uuidString)", isDirectory: true)
    }

    func testAFileWithoutTheLayoutKeepsEveryValueAndReadsOneColumn() async throws {
        let support = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: support) }
        let namespace = support.appendingPathComponent("com.corral.native.dev", isDirectory: true)
        try FileManager.default.createDirectory(at: namespace, withIntermediateDirectories: true)
        let previous = #"{"theme":"dark","fontFamily":"Menlo, monospace","fontSize":17,"followDirectory":true,"sidebarCollapsed":true,"piOpenMode":"gui","sidebarOrder":"bottomUp"}"#
        try Data(previous.utf8).write(to: namespace.appendingPathComponent(UserPreferencesStore.storageFilename))
        let restored = await (try UserPreferencesStore(applicationSupportDirectory: support)).snapshot()
        XCTAssertEqual(restored, UserPreferences(theme: .dark, fontFamily: "Menlo, monospace", fontSize: 17, followDirectory: true,
                                                 sidebarCollapsed: true, piOpenMode: .gui, sidebarOrder: .bottomUp, sidebarLayout: .singleColumn))
        XCTAssertEqual(UserPreferences().sidebarLayout, .singleColumn, "a fresh install shows one column")
        let garbage = try JSONDecoder().decode(UserPreferences.self, from: Data(#"{"sidebarLayout":"threeColumn","fontSize":15}"#.utf8))
        XCTAssertEqual(garbage.sidebarLayout, .singleColumn, "an unknown stored layout falls back to one column")
        XCTAssertEqual(garbage.fontSize, 15)
    }

    func testTwoColumnsSurviveUnrelatedUpdatesAndAReload() async throws {
        let support = temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: support) }
        let store = try UserPreferencesStore(applicationSupportDirectory: support)
        var preferences = await store.snapshot()
        preferences.sidebarLayout = .twoColumn
        let stored = try await store.update(preferences)
        XCTAssertEqual(stored.sidebarLayout, .twoColumn, "update() stores the layout")

        var unrelated = await store.snapshot()
        unrelated.fontSize = 18
        unrelated.sidebarOrder = .bottomUp
        let updated = try await store.update(unrelated)
        XCTAssertEqual(updated.sidebarLayout, .twoColumn, "an unrelated update keeps the layout")
        let collapsed = try await store.setSidebarCollapsed(true)
        XCTAssertEqual(collapsed.sidebarLayout, .twoColumn)

        let reopened = await (try UserPreferencesStore(applicationSupportDirectory: support)).snapshot()
        XCTAssertEqual(reopened.sidebarLayout, .twoColumn, "the layout comes back after a reload")
        XCTAssertEqual(reopened.sidebarOrder, .bottomUp)
        XCTAssertEqual(reopened.fontSize, 18)
        XCTAssertTrue(reopened.sidebarCollapsed)
        let json = try String(contentsOf: support.appendingPathComponent("com.corral.native.dev/preferences.json"), encoding: .utf8)
        XCTAssertTrue(json.contains(#""sidebarLayout":"twoColumn""#), json)
    }
}
