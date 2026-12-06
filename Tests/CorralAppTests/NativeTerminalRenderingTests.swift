import AppKit
@testable import CorralApp
@testable import SwiftTerm
import XCTest

@MainActor
final class NativeTerminalRenderingTests: XCTestCase {
    func testOnlyVisibleMouseTrackingTabsEnableWindowWidePointerDelivery() throws {
        guard #available(macOS 26, *) else { throw XCTSkip("Tahoe window-monitor fallback") }
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 480, height: 240),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.acceptsMouseMovedEvents = false
        let container = try XCTUnwrap(window.contentView)
        let panes = (0..<2).map { _ in CorralNativeTerminalView(frame: container.bounds,
            pasteboard: NSPasteboard(name: NSPasteboard.Name(UUID().uuidString))) }
        for pane in panes {
            container.addSubview(pane)
            pane.feedRemoteANSI(Array("\u{1b}[?1003h".utf8)[...])
        }
        panes[0].isHidden = true
        XCTAssertTrue(window.acceptsMouseMovedEvents, "the visible sibling still tracks")
        container.isHidden = true
        XCTAssertFalse(window.acceptsMouseMovedEvents, "no visible pane needs window-wide pointer events")
        panes[0].feedRemoteANSI(Array("\u{1b}[?1003l\u{1b}[?1003h".utf8)[...])
        XCTAssertFalse(window.acceptsMouseMovedEvents, "hidden engine mode changes must not register the monitor")
        container.isHidden = false
        XCTAssertTrue(window.acceptsMouseMovedEvents)
        panes[1].removeFromSuperview()
        XCTAssertFalse(window.acceptsMouseMovedEvents, "the other pane remains directly hidden")
        panes[0].isHidden = false
        XCTAssertTrue(window.acceptsMouseMovedEvents)
    }

    func testReleasedLinkIDsNeverAliasAndDoNotExhaustAfterUInt16Lifetime() throws {
        let held = try XCTUnwrap(TinyAtom.lookup(value: "retained"))
        defer { held.release() }
        let retired = try XCTUnwrap(TinyAtom.lookup(value: "retired"))
        retired.release()
        for _ in 0...Int(UInt16.max) {
            guard let transient = TinyAtom.lookup(value: "new") else { return XCTFail("released links exhausted the process-wide ID space") }
            transient.release()
        }
        XCTAssertNil(retired.target)
        XCTAssertEqual(held.target as? String, "retained")
        XCTAssertEqual(MemoryLayout<CharData>.stride, 24, "wider link IDs must not enlarge every scrollback cell")
    }

    func testLongScrollReclaimsRetiredGraphemesAndLinksWithoutChangingEitherScreen() throws {
        let view = CorralNativeTerminalView(frame: NSRect(x: 0, y: 0, width: 480, height: 240),
                                          pasteboard: NSPasteboard(name: .init(UUID().uuidString)))
        let term = view.getTerminal()
        func write(_ text: String) { view.feedRemoteANSI(Array(text.utf8)[...]) }
        func row(_ n: Int) -> String {
            "\u{1b}]8;;https://example.org/n/\(n)\u{7}\(Unicode.Scalar(0x4e00 + n)!)\u{301}🛰\u{1b}]8;;\u{7}\r\n"
        }
        func count(_ field: String) throws -> Int {
            let value = try XCTUnwrap(Mirror(reflecting: term).children.first { $0.label == field }?.value)
            return Mirror(reflecting: value).children.count
        }
        write(row(0))
        // Keep a lazy history row on the inactive screen throughout collection.
        let normal = term.buffer
        let original = normal.lines[0]
        let deferred = try XCTUnwrap(BufferLine.deferredReflowRows([original], sourceLengths: [original.count],
                                                                   newCols: original.count, lengths: [original.count])?.first)
        write("\u{1b}[?1049h")
        normal.lines.setDeferred(deferred, at: 0)
        write(row(1))
        let retired = term.buffer.lines[term.buffer.yBase + term.buffer.y - 1][0].payload
        XCTAssertNotNil(retired.target)
        let countRows = 6_000
        for first in stride(from: 2, through: countRows, by: 32) {
            write((first...min(first + 31, countRows)).map(row).joined())
        }
        func checkRow(_ buffer: SwiftTerm.Buffer, _ index: Int, _ n: Int) {
            let line = buffer.lines[index]
            XCTAssertEqual(term.getCharacter(for: line[0]), Character("\(Unicode.Scalar(0x4e00 + n)!)\u{301}"))
            XCTAssertEqual(line[0].getPayload() as? String, ";https://example.org/n/\(n)")
            XCTAssertEqual(term.getCharacter(for: line[2]), "🛰")
            XCTAssertEqual(line[2].getPayload() as? String, ";https://example.org/n/\(n)")
        }
        checkRow(term.buffer, term.buffer.yBase + term.buffer.y - 1, countRows)
        XCTAssertTrue(normal.lines.isDeferred(at: 0), "collection must not materialize history")
        write("\u{1b}[?1049l")
        checkRow(term.buffer, 0, 0)
        let graphemes = try count("indexToCharMap"), links = try count("payloadCodes")
        print("ASTRA_ROLL rows=\(countRows) liveGraphemeEntries=\(graphemes) livePayloadEntries=\(links) cellStride=\(MemoryLayout<CharData>.stride)")
        XCTAssertLessThan(graphemes, countRows / 2)
        XCTAssertLessThan(links, countRows / 2)
        XCTAssertNil(retired.target, "a link that rolled off both screens no longer owns its URL")
    }

    func testAttributedRowsUseImplicitASCIICellMapAndPreserveMulticodeUnitOffsets() throws {
        let view = CorralNativeTerminalView(frame: NSRect(x: 0, y: 0, width: 600, height: 240),
            pasteboard: NSPasteboard(name: NSPasteboard.Name(UUID().uuidString)))
        let terminal = view.getTerminal()
        func segment(_ text: String, columns: Int) throws -> ViewLineSegment {
            view.replaceSnapshot(Data(text.utf8))
            return try XCTUnwrap(view.buildAttributedString(row: 0, line: terminal.buffer.lines[0], cols: columns).segments.first)
        }
        let plain = try segment("AB\u{1b}[31mCD", columns: 4)
        XCTAssertEqual(plain.attributedString.string, "ABCD")
        XCTAssertNotEqual(plain.attributedString.attribute(.foregroundColor, at: 0, effectiveRange: nil) as? NSColor,
                          plain.attributedString.attribute(.foregroundColor, at: 2, effectiveRange: nil) as? NSColor)
        XCTAssertTrue(plain.utf16ToCellOrdinal.isEmpty, "one UTF-16 unit per cell needs no allocated ordinal table")
        XCTAssertEqual((0..<4).map(plain.cellOrdinal(forUTF16:)), [0, 1, 2, 3])
        XCTAssertEqual(plain.columnSpan, 4, "style batching must not change the segment's cell span")

        let combined = try segment("ABe\u{301}C", columns: 4)
        XCTAssertEqual(combined.attributedString.string, "ABe\u{301}C")
        XCTAssertEqual((0..<5).map(combined.cellOrdinal(forUTF16:)), [0, 1, 2, 2, 3])
        XCTAssertEqual(combined.columnSpan, 4)
    }

    func testHidingTerminalOrItsAncestorStopsBlinkTimerAndRevealResumesIt() throws {
        try XCTSkipIf(NSWorkspace.shared.accessibilityDisplayShouldReduceMotion, "blink disabled by system preference")
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 500, height: 240),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        let container = try XCTUnwrap(window.contentView)
        let view = CorralNativeTerminalView(frame: container.bounds,
            pasteboard: NSPasteboard(name: NSPasteboard.Name(UUID().uuidString)))
        container.addSubview(view)
        view.feedRemoteANSI(Array("\u{1b}[5mBLINK\u{1b}[0m".utf8)[...])
        view.textBlinkApplicationActive = true  // don't activate a user's window
        view.updateTextBlinkLifecycle()
        XCTAssertTrue(try XCTUnwrap(view.textBlinkTimer).isValid)
        for host in [view as NSView, container] {
            let timer = try XCTUnwrap(view.textBlinkTimer)
            host.isHidden = true
            XCTAssertFalse(timer.isValid, "already-running blink source must stop when hidden")
            view.updateTextBlinkLifecycle() // e.g. the app becomes active while this tab is hidden
            XCTAssertNil(view.textBlinkTimer)
            host.isHidden = false
            XCTAssertTrue(try XCTUnwrap(view.textBlinkTimer).isValid)
        }
    }

    func testObscuredAndMiniaturizedOutputDefersDisplayUntilVisibleWithoutBecomingKey() async throws {
        _ = NSApplication.shared
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.accessory)
        defer { NSApp.setActivationPolicy(policy) }
        let rect = NSRect(x: 160, y: 160, width: 360, height: 160)
        let window = NSWindow(contentRect: rect, styleMask: [.titled, .miniaturizable], backing: .buffered, defer: false)
        let cover = NSWindow(contentRect: rect.insetBy(dx: -32, dy: -60), styleMask: [.borderless], backing: .buffered, defer: false)
        cover.isOpaque = true
        cover.backgroundColor = .black
        window.level = .floating
        cover.level = .modalPanel
        window.collectionBehavior = [.canJoinAllSpaces]
        cover.collectionBehavior = [.canJoinAllSpaces]
        defer { cover.orderOut(nil); window.orderOut(nil) }
        let view = CorralNativeTerminalView(frame: rect, pasteboard: NSPasteboard(name: .init(UUID().uuidString)))
        window.contentView = view
        func wait(_ predicate: () -> Bool) async -> Bool {
            for _ in 0..<200 {
                while let event = NSApp.nextEvent(matching: [.appKitDefined, .applicationDefined, .systemDefined],
                                                  until: .distantPast, inMode: .default, dequeue: true) {
                    NSApp.sendEvent(event)
                }
                if predicate() { return true }
                try? await Task.sleep(for: .milliseconds(10))
            }
            return predicate()
        }
        func write(_ string: String) { view.feedRemoteANSI(Array(string.utf8)[...]) }
        window.orderFrontRegardless()
        let visible = await wait { window.occlusionState.contains(.visible) && !view.pendingDisplay }
        XCTAssertTrue(visible, "ordered=\(window.isVisible) occlusion=\(window.occlusionState.rawValue) pending=\(view.pendingDisplay)"); XCTAssertFalse(window.isKeyWindow)
        write("A")
        XCTAssertTrue(view.pendingDisplay, "non-key is not occluded")
        for index in 0..<2 {
            if index == 0 { cover.orderFrontRegardless() } else { window.miniaturize(nil) }
            let hidden = await wait { (index == 0 ? !window.occlusionState.contains(.visible) : window.isMiniaturized) && !view.pendingDisplay }
            XCTAssertTrue(hidden, "real WindowServer state changed")
            for _ in 0..<3 {
                write(index == 0 ? "B" : "C")
                XCTAssertFalse(view.pendingDisplay, "no display deadline from an invisible output burst")
                try await Task.sleep(for: .milliseconds(30))
            }
            if index == 0 { cover.orderOut(nil) } else { window.deminiaturize(nil) }
            let refreshed = await wait { window.occlusionState.contains(.visible) && view.getTerminal().getUpdateRange() == nil }
            XCTAssertTrue(refreshed, "the accumulated dirty range is painted on return without another PTY byte")
        }
        XCTAssertEqual(view.getTerminal().getLine(row: 0)?.translateToString(trimRight: true), "ABBBCCC")
    }

    func testHiddenTerminalParsesInOrderWithoutSchedulingPaintAndRefreshesOnReveal() async throws {
        let view = CorralNativeTerminalView(frame: CGRect(x: 0, y: 0, width: 600, height: 400),
            pasteboard: NSPasteboard(name: NSPasteboard.Name(UUID().uuidString)))
        view.isHidden = true
        try await Task.sleep(for: .milliseconds(40))
        XCTAssertFalse(view.pendingDisplay)
        view.replaceSnapshot(Data("HIDDEN-FIRST".utf8))
        view.feedRemoteANSI(Array("\r\nHIDDEN-SECOND".utf8)[...])
        XCTAssertTrue(view.getTerminal().getLine(row: 0)?.translateToString(trimRight: true).contains("HIDDEN-FIRST") == true)
        XCTAssertTrue(view.getTerminal().getLine(row: 1)?.translateToString(trimRight: true).contains("HIDDEN-SECOND") == true)
        XCTAssertFalse(view.pendingDisplay, "background streams must update their engine without scheduling a hidden paint/blink scan")
        view.isHidden = false
        XCTAssertTrue(view.pendingDisplay, "revealing the same terminal must refresh the accumulated screen")
        try await Task.sleep(for: .milliseconds(40))
    }
}
