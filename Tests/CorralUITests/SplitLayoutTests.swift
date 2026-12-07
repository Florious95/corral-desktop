import CorralContracts
import CorralServices
@testable import CorralUI
import XCTest

/// Legacy `workspaceLayout.js` / `tabDrag.js` geometry (Issue #271/#272, PR #274): 6pt gaps, 120×60 leaves.
final class SplitLayoutTests: XCTestCase {
    private let a = SessionID("A"), b = SessionID("B"), c = SessionID("C"), d = SessionID("D"), s = SessionID("S")

    private func columns(_ ratio: Double, _ first: WorkspaceLayoutNode, _ second: WorkspaceLayoutNode) -> WorkspaceLayoutNode {
        .split(direction: .horizontal, ratio: ratio, first: first, second: second)
    }
    private func rows(_ ratio: Double, _ first: WorkspaceLayoutNode, _ second: WorkspaceLayoutNode) -> WorkspaceLayoutNode {
        .split(direction: .vertical, ratio: ratio, first: first, second: second)
    }
    private func frames(_ projection: SplitLayout.Projection) -> [SessionID: CGRect] {
        Dictionary(uniqueKeysWithValues: projection.panes.map { ($0.sessionID, $0.frame) })
    }

    func testNarrowProjectionAdjustsNestedRatiosBeforeViolatingPaneMinimums() {
        let root = columns(0.5, columns(0.1, .session(a), .session(b)), .session(c))
        let bounds = CGRect(x: 0, y: 0, width: 372, height: 240)
        let projection = SplitLayout.project(root, in: bounds)
        XCTAssertEqual(projection.panes.count, 3)
        for pane in projection.panes {
            XCTAssertEqual(pane.frame.width, 120)
            XCTAssertTrue(bounds.contains(pane.frame))
        }
    }

    func testProjectionLeavesSixPointGapsWithRemainderToTheSecondChild() {
        let pair = SplitLayout.project(columns(0.5, .session(a), .session(b)), in: CGRect(x: 0, y: 0, width: 1001, height: 600))
        XCTAssertEqual(frames(pair), [a: CGRect(x: 0, y: 0, width: 497, height: 600), b: CGRect(x: 503, y: 0, width: 498, height: 600)])
        XCTAssertEqual(pair.dividers.map(\.frame), [CGRect(x: 497, y: 0, width: 6, height: 600)])
        XCTAssertEqual(pair.dividers.map(\.path), ["root"])
        XCTAssertEqual(SplitLayout.project(.session(a), in: CGRect(x: 0, y: 0, width: 800, height: 500)).panes,
                       [SplitLayout.Pane(sessionID: a, frame: CGRect(x: 0, y: 0, width: 800, height: 500))])
        XCTAssertTrue(SplitLayout.project(nil, in: CGRect(x: 0, y: 0, width: 800, height: 500)).panes.isEmpty)
    }

    func testOneLeftTwoRightAndTwoByTwoProjectExactlyWithoutOverlapOrCracks() {
        let stage = CGRect(x: 0, y: 0, width: 1206, height: 806)
        let three = SplitLayout.project(columns(0.5, .session(a), rows(0.5, .session(b), .session(c))), in: stage)
        XCTAssertEqual(frames(three), [
            a: CGRect(x: 0, y: 0, width: 600, height: 806),
            b: CGRect(x: 606, y: 0, width: 600, height: 400),
            c: CGRect(x: 606, y: 406, width: 600, height: 400)
        ])
        XCTAssertEqual(three.dividers.map(\.path), ["root", "root.second"])
        XCTAssertEqual(three.dividers[1].frame, CGRect(x: 606, y: 400, width: 600, height: 6))

        let grid = SplitLayout.project(columns(0.5, rows(0.5, .session(a), .session(c)), rows(0.5, .session(b), .session(d))), in: stage)
        XCTAssertEqual(frames(grid), [
            a: CGRect(x: 0, y: 0, width: 600, height: 400), c: CGRect(x: 0, y: 406, width: 600, height: 400),
            b: CGRect(x: 606, y: 0, width: 600, height: 400), d: CGRect(x: 606, y: 406, width: 600, height: 400)
        ])
        XCTAssertEqual(grid.panes.map(\.sessionID), [a, c, b, d])
        XCTAssertEqual(grid.dividers.count, 3)
        let covered = grid.panes.reduce(0) { $0 + $1.frame.width * $1.frame.height } + grid.dividers.reduce(0) { $0 + $1.frame.width * $1.frame.height }
        XCTAssertEqual(covered, stage.width * stage.height, "leaves + gaps tile the stage exactly")
    }

    func testSubtreeMinimumsAreRecursiveAndProjectionNeverRoundsBelowTheFloor() {
        XCTAssertEqual(SplitLayout.minimumExtent(of: .session(a), along: .horizontal), 120)
        XCTAssertEqual(SplitLayout.minimumExtent(of: .session(a), along: .vertical), 60)
        let nested = columns(0.5, .session(a), columns(0.5, .session(b), .session(c)))
        XCTAssertEqual(SplitLayout.minimumExtent(of: columns(0.5, .session(b), .session(c)), along: .horizontal), 246)
        XCTAssertEqual(SplitLayout.minimumExtent(of: nested, along: .horizontal), 372, "three panes plus two gaps; ratios adapt to fit")
        XCTAssertEqual(SplitLayout.minimumExtent(of: nested, along: .vertical), 60)
        XCTAssertEqual(SplitLayout.minimumExtent(of: rows(0.5, .session(a), .session(b)), along: .vertical), 126)

        // 1200pt two columns at the persisted 0.1005 would floor to 119pt; the projection clamps to 120.
        let skewed = SplitLayout.project(columns(0.1005, .session(a), .session(b)), in: CGRect(x: 0, y: 0, width: 1200, height: 600))
        XCTAssertEqual(frames(skewed)[a]?.width, 120)
        XCTAssertEqual(frames(skewed)[b]?.width, 1074)
        let tall = SplitLayout.project(rows(0.95, .session(a), .session(b)), in: CGRect(x: 0, y: 0, width: 600, height: 700))
        XCTAssertEqual(frames(tall)[b]?.height, 60)
    }

    func testSinglePaneSupportsEdgeZonesAndCentralMidlineSplitsAndRejectsSelfDrops() throws {
        let stage = CGRect(x: 0, y: 0, width: 1000, height: 600)
        for (point, zone) in [(CGPoint(x: 50, y: 300), WorkspaceDropZone.left),
                              (CGPoint(x: 950, y: 300), .right), (CGPoint(x: 500, y: 20), .top),
                              (CGPoint(x: 500, y: 580), .bottom), (CGPoint(x: 480, y: 300), .left),
                              (CGPoint(x: 520, y: 300), .right), (CGPoint(x: 500, y: 300), .right)] {
            let drop = try XCTUnwrap(SplitLayout.dropTarget(at: point, source: s, root: .session(a), in: stage))
            XCTAssertEqual(drop.edge, zone)
            XCTAssertEqual(drop.target, a)
            let candidate = try XCTUnwrap(WorkspaceLayoutNode.session(a).dropping(s, onto: a, edge: zone))
            XCTAssertEqual(drop.previewFrame, SplitLayout.project(candidate, in: stage).frame(of: s))
        }
        XCTAssertNil(SplitLayout.dropTarget(at: CGPoint(x: 400, y: 20), source: a, root: .session(a), in: stage))
        XCTAssertNil(SplitLayout.dropTarget(at: CGPoint(x: 1000, y: 20), source: s, root: .session(a), in: stage))
        let empty = try XCTUnwrap(SplitLayout.dropTarget(at: CGPoint(x: 10, y: 10), source: s, root: nil, in: stage))
        XCTAssertNil(empty.target)
        XCTAssertEqual(empty.previewFrame, stage)
    }

    func testMultiPaneDropPicksNearestEdgeOrPaneMidlineWithHysteresis() throws {
        let stage = CGRect(x: 0, y: 0, width: 1000, height: 600)
        let root = columns(0.5, .session(a), .session(b)) // A: 0..<497
        func edge(_ x: CGFloat, _ y: CGFloat, previous: SplitLayout.DropTarget? = nil) -> WorkspaceDropZone? {
            SplitLayout.dropTarget(at: CGPoint(x: x, y: y), source: s, root: root, in: stage, previous: previous)?.edge
        }
        XCTAssertEqual(edge(20, 300), .left)
        XCTAssertEqual(edge(480, 300), .right)
        XCTAssertEqual(edge(248, 10), .top)
        XCTAssertEqual(edge(248, 590), .bottom)
        XCTAssertEqual(edge(248, 300), .left, "the left side of A's midline splits left")
        XCTAssertEqual(edge(248.5, 300), .right, "the midline tie deterministically splits right")
        XCTAssertEqual(edge(10, 10), .top, "diagonal corners resolve by normalized distance, not by axis order")
        XCTAssertEqual(edge(62.125, 75), .left, "exact ties (u = v = 0.125) prefer left > right > top > bottom")

        // Bottom wins by less than 3pt of left's axis: the previous edge holds; without history it flips.
        let held = SplitLayout.DropTarget(target: a, edge: .left, previewFrame: .zero)
        XCTAssertEqual(edge(25, 571.2), .bottom)
        XCTAssertEqual(edge(25, 571.2, previous: held), .left)
        XCTAssertEqual(edge(30, 580, previous: held), .bottom)

        let top = try XCTUnwrap(SplitLayout.dropTarget(at: CGPoint(x: 248, y: 10), source: s, root: root, in: stage))
        XCTAssertEqual(top.target, a)
        XCTAssertEqual(top.previewFrame, CGRect(x: 0, y: 0, width: 497, height: 297))
        let midlineSplit = try XCTUnwrap(SplitLayout.dropTarget(at: CGPoint(x: 700, y: 300), source: s, root: root, in: stage))
        XCTAssertEqual(midlineSplit.target, b)
        XCTAssertEqual(midlineSplit.edge, .left)
        XCTAssertEqual(midlineSplit.previewFrame, CGRect(x: 335, y: 0, width: 329, height: 600), "the middle of three equal columns")
        XCTAssertNil(SplitLayout.dropTarget(at: CGPoint(x: 499, y: 300), source: s, root: root, in: stage), "the 6pt gap is not a pane")
    }

    func testDropsThatWouldSqueezeAnyLeafBelow120By60AreRejected() throws {
        // 300pt row: a third column would be 96pt wide.
        let narrow = columns(0.5, .session(a), .session(b))
        let narrowStage = CGRect(x: 0, y: 0, width: 300, height: 600)
        XCTAssertNil(SplitLayout.dropTarget(at: CGPoint(x: 5, y: 300), source: s, root: narrow, in: narrowStage))
        XCTAssertNil(SplitLayout.dropTarget(at: CGPoint(x: 70, y: 300), source: s, root: narrow, in: narrowStage),
                     "a center-line horizontal split is refused when it would leave either child below 120pt")
        // 100pt tall stage: a top/bottom split would leave 47pt rows.
        let short = CGRect(x: 0, y: 0, width: 1000, height: 100)
        XCTAssertNil(SplitLayout.dropTarget(at: CGPoint(x: 248, y: 2), source: s, root: narrow, in: short))
        // 401pt: moving A to B's right yields two ~197pt columns, a legal layout (legacy R3).
        let moved = try XCTUnwrap(SplitLayout.dropTarget(at: CGPoint(x: 395, y: 300), source: a, root: narrow, in: CGRect(x: 0, y: 0, width: 401, height: 600)))
        XCTAssertEqual(moved.edge, .right)
        XCTAssertEqual(moved.previewFrame, CGRect(x: 203, y: 0, width: 198, height: 600))
        // Every leaf in a deep tree is checked, not only the target: 4 columns fit 520pt (≥124pt); a 5th does not.
        let four = try XCTUnwrap(WorkspaceLayoutNode.equalColumns([a, b, c, d].map(WorkspaceLayoutNode.session)))
        let wide = CGRect(x: 0, y: 0, width: 520, height: 600)
        XCTAssertNil(SplitLayout.dropTarget(at: CGPoint(x: 1, y: 300), source: s, root: four, in: wide))
        XCTAssertEqual(SplitLayout.dropTarget(at: CGPoint(x: 1, y: 300), source: s, root: four, in: CGRect(x: 0, y: 0, width: 700, height: 600))?.edge, .left)
    }

    /// A 1:1:…:1 chain of two to five columns projects them within a point of each other at every whole width they fit,
    /// 6pt apart with no cracks: the ratios share out the panes' room, not the gaps inside the chain.
    func testEqualColumnsStayWithinAPointOfEachOtherAtEveryWidth() throws {
        func widths(_ count: Int, at width: CGFloat) throws -> [CGFloat] {
            let ids = (0..<count).map { SessionID("column-\($0)") }
            let panes = SplitLayout.project(try XCTUnwrap(WorkspaceLayoutNode.equalColumns(ids.map(WorkspaceLayoutNode.session))),
                                            in: CGRect(x: 0, y: 0, width: width, height: 600)).panes
            XCTAssertEqual(panes.map(\.sessionID), ids)
            XCTAssertEqual(panes.first?.frame.minX, 0)
            XCTAssertEqual(panes.last?.frame.maxX, width)
            XCTAssertTrue(zip(panes, panes.dropFirst()).allSatisfy { $1.frame.minX - $0.frame.maxX == SplitLayout.gap }, "\(count) at \(width)pt")
            return panes.map(\.frame.width)
        }
        XCTAssertEqual(try widths(5, at: 1_108), [216, 217, 217, 217, 217], "1084pt of panes in five")
        XCTAssertEqual(try widths(3, at: 1_108), [365, 365, 366], "1096pt of panes in three")
        for count in 2...5 {
            let minimum = CGFloat(count) * SplitLayout.minimumPaneWidth + CGFloat(count - 1) * SplitLayout.gap
            for width in stride(from: minimum, through: 2_560, by: 1) {
                let each = try widths(count, at: width)
                guard let narrowest = each.min(), let widest = each.max(), widest - narrowest > 1 || narrowest < SplitLayout.minimumPaneWidth else { continue }
                XCTFail("\(count) columns at \(width)pt: \(each)")
            }
        }
    }

    func testDividerDragClampsToRecursiveMinimumsAndKeepsFourDecimalRatios() throws {
        let pair = SplitLayout.project(columns(0.5, .session(a), .session(b)), in: CGRect(x: 0, y: 0, width: 1000, height: 600))
        let divider = try XCTUnwrap(pair.dividers.first)
        XCTAssertEqual(divider.firstExtent, 497)
        XCTAssertEqual(SplitLayout.ratio(dragging: divider, by: 100), 0.6011)
        XCTAssertEqual(SplitLayout.ratio(dragging: divider, by: -1000), 0.1208, "left limit rounds up so floor(994 × r) ≥ 120")
        XCTAssertEqual(SplitLayout.ratio(dragging: divider, by: 1000), 0.8792, "right limit rounds down so the second keeps ≥ 120")
        XCTAssertNil(SplitLayout.ratio(dragging: divider, by: 0.3), "sub-point motion never writes a ratio")
        for delta in stride(from: -370.0, through: 370.0, by: 37.0) {
            guard let ratio = SplitLayout.ratio(dragging: divider, by: CGFloat(delta)) else { continue }
            let dragged = SplitLayout.project(columns(ratio, .session(a), .session(b)), in: CGRect(x: 0, y: 0, width: 1000, height: 600))
            XCTAssertEqual(dragged.panes[0].frame.width, 497 + CGFloat(delta), "the projected pane follows the pointer exactly (delta \(delta))")
        }

        // A nested right subtree (B | C) needs 246pt: the root divider cannot squeeze it.
        let nested = SplitLayout.project(columns(0.5, .session(a), columns(0.5, .session(b), .session(c))), in: CGRect(x: 0, y: 0, width: 1000, height: 600))
        let rootDivider = try XCTUnwrap(nested.dividers.first { $0.path == "root" })
        XCTAssertEqual(rootDivider.minimumSecond, 246)
        let squeezed = try XCTUnwrap(SplitLayout.ratio(dragging: rootDivider, by: 1000))
        let squeezedFrames = frames(SplitLayout.project(columns(squeezed, .session(a), columns(0.5, .session(b), .session(c))), in: CGRect(x: 0, y: 0, width: 1000, height: 600)))
        XCTAssertEqual(try XCTUnwrap(squeezedFrames[c]).maxX - (try XCTUnwrap(squeezedFrames[b]).minX), 247,
                       "the right-limit ratio rounds down, leaving the subtree ≥ 246pt")

        // In a 1:1:1 chain either divider follows the pointer exactly, whatever the gaps inside the chain.
        let chain = try XCTUnwrap(WorkspaceLayoutNode.equalColumns([a, b, c].map(WorkspaceLayoutNode.session)))
        let stage = CGRect(x: 0, y: 0, width: 1000, height: 600)
        for divider in SplitLayout.project(chain, in: stage).dividers {
            for delta in stride(from: -200.0, through: 200.0, by: 25.0) {
                guard let ratio = SplitLayout.ratio(dragging: divider, by: CGFloat(delta)) else { continue }
                let dragged = divider.path == "root" ? columns(ratio, .session(a), columns(0.5, .session(b), .session(c)))
                                                     : columns(1 / 3, .session(a), columns(ratio, .session(b), .session(c)))
                let moved = try XCTUnwrap(SplitLayout.project(dragged, in: stage).dividers.first { $0.path == divider.path })
                XCTAssertEqual(moved.frame.minX, divider.frame.minX + CGFloat(delta), "\(divider.path) follows the pointer (delta \(delta))")
            }
        }

        // A stage too small for both minimums keeps the stored ratio instead of writing a distorted one.
        let cramped = SplitLayout.project(columns(0.5, .session(a), .session(b)), in: CGRect(x: 0, y: 0, width: 200, height: 600))
        XCTAssertNil(SplitLayout.ratio(dragging: try XCTUnwrap(cramped.dividers.first), by: 40))
    }
}
