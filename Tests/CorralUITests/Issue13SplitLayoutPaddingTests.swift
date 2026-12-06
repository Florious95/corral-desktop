import AppKit
import CorralContracts
import CorralServices
import CorralUI
import XCTest
@testable import CorralApp

@MainActor
final class Issue13SplitLayoutPaddingTests: XCTestCase {
    func testSplitTerminalViewportsSitInsideTheirCardPadding() throws {
        let containerFrame = CGRect(x: 0, y: 0, width: 900, height: 560)
        let firstID = SessionID("issue13-left-pane")
        let secondID = SessionID("issue13-right-pane")
        let layout = WorkspaceLayoutNode.split(
            direction: .horizontal,
            ratio: 0.5,
            first: .session(firstID),
            second: .session(secondID)
        )

        let stage = NativeTerminalStageView(frame: containerFrame)
        let firstTerminal = CorralNativeTerminalView(frame: .zero)
        let secondTerminal = CorralNativeTerminalView(frame: .zero)
        stage.update(root: layout, focusedSessionID: firstID, views: [firstID: firstTerminal, secondID: secondTerminal])
        stage.layoutSubtreeIfNeeded()

        let splitChrome = SplitWorkspaceView(root: layout)
        splitChrome.frame = stage.bounds
        stage.addSubview(splitChrome)
        splitChrome.update(root: layout, focusedSessionID: firstID)
        stage.layoutSubtreeIfNeeded()

        let firstPane = try XCTUnwrap(splitChrome.projection.frame(of: firstID))
        let secondPane = try XCTUnwrap(splitChrome.projection.frame(of: secondID))
        let insets = CorralCardMetrics.terminalInsets
        for (terminal, pane) in [(firstTerminal, firstPane), (secondTerminal, secondPane)] {
            XCTAssertEqual(terminal.frame.minX - pane.minX, insets.left, accuracy: 0.1, "Text never touches the card's leading seam")
            XCTAssertEqual(pane.maxX - terminal.frame.maxX, insets.right, accuracy: 0.1, "Every pane keeps the same trailing padding, not an oversized gap")
            XCTAssertEqual(pane.maxY - terminal.frame.maxY, insets.bottom, accuracy: 0.1, "The bottom-anchored grid keeps its card's bottom padding")
            XCTAssertGreaterThanOrEqual(terminal.frame.minY - pane.minY, insets.top)
        }
    }
}