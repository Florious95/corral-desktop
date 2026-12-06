import AppKit
@testable import CorralUI
import XCTest

@MainActor
final class NativeContextMenuTests: XCTestCase {
    func testTerminalContextMenuHoldsOnlyPaneActionsWithFitFirstAndGUILast() throws {
        _ = NSApplication.shared
        var actions: [String] = []
        let plain = CorralTerminalContextMenu(.init(onAdapt: { actions.append("adapt") }, onClosePane: { actions.append("close") }))
        XCTAssertEqual(plain.items.map(\.title), ["适应当前窗口", "关闭此分屏"], "a plain shell gets no GUI entry and no orphan separator")
        let managed = CorralTerminalContextMenu(.init(onAdapt: { actions.append("adapt") }, onClosePane: { actions.append("close") },
                                                      onSwitchToGUI: { actions.append("gui") }))
        XCTAssertEqual(managed.items.map(\.title), ["适应当前窗口", "关闭此分屏", "", "切换为 GUI 模式"])
        XCTAssertTrue(managed.items[2].isSeparatorItem)
        XCTAssertEqual(actions, [], "building or opening the menu must not act")
        for item in managed.items where !item.isSeparatorItem {
            XCTAssertTrue(NSApp.sendAction(try XCTUnwrap(item.action), to: item.target, from: item))
        }
        XCTAssertEqual(actions, ["adapt", "close", "gui"])
    }

    func testDialogOwnsWindowFocusOnlyWhilePresented() throws {
        _ = NSApplication.shared
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 600), styleMask: [.titled], backing: .buffered, defer: true)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        let dialog = CorralConfirmDialogViewController(title: "T", subject: "S", message: "M", confirmTitle: "OK", kind: .danger)
        XCTAssertFalse(CorralDialogViewController.isPresented(over: window))
        dialog.present(over: window)
        XCTAssertTrue(CorralDialogViewController.isPresented(over: window))
        dialog.closeDialog()
        XCTAssertFalse(CorralDialogViewController.isPresented(over: window))
    }

    func testClosingDialogReturnsTheKeyboardToItsPaneOrElseTheActivePane() throws {
        _ = NSApplication.shared
        let window = CorralWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 600))
        defer { window.close() }
        let container = try XCTUnwrap(window.contentView)
        let pane = FocusablePane(), activePane = FocusablePane()
        [pane, activePane].forEach(container.addSubview)
        window.focusActivePane = { window.makeFirstResponder(activePane) }
        func closeDialog(after change: () -> Void) -> NSResponder? {
            window.makeFirstResponder(pane)
            let dialog = CorralConfirmDialogViewController(title: "T", subject: "S", message: "M", confirmTitle: "OK", kind: .danger)
            dialog.present(over: window)
            XCTAssertFalse(window.firstResponder === pane)
            change()
            dialog.closeDialog()
            return window.firstResponder
        }

        XCTAssertTrue(closeDialog {} === pane, "the pane still on screen gets its keyboard back")
        XCTAssertTrue(closeDialog { pane.isHidden = true } === activePane, "a pane hidden meanwhile must not keep typing")
        pane.isHidden = false
        XCTAssertTrue(closeDialog { pane.removeFromSuperview() } === activePane, "a pane closed meanwhile leaves no responder behind")
    }
}

private final class FocusablePane: NSView {
    override var acceptsFirstResponder: Bool { true }
}
