import AppKit
import XCTest
@testable import CorralUI

@MainActor
final class ConversationComposerTests: XCTestCase {
    private func mount() -> (NSWindow, CorralConversationPaneView) {
        _ = NSApplication.shared
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 640, height: 480), styleMask: [.titled], backing: .buffered, defer: false)
        let pane = CorralConversationPaneView(frame: NSRect(x: 0, y: 0, width: 640, height: 480))
        window.contentView = pane
        pane.layoutSubtreeIfNeeded()
        pane.composer.apply(.init(ready: true, running: false))
        window.makeFirstResponder(pane.composer.editor)
        return (window, pane)
    }

    private func enter(_ window: NSWindow, shift: Bool = false, repeatKey: Bool = false) -> NSEvent {
        NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: shift ? [.shift] : [], timestamp: 0,
                        windowNumber: window.windowNumber, context: nil, characters: "\r", charactersIgnoringModifiers: "\r",
                        isARepeat: repeatKey, keyCode: 36)!
    }

    func testReturnSendsShiftReturnInsertsNewlineAndRepeatDoesNotResend() {
        let (window, pane) = mount()
        let composer = pane.composer
        var submitted: [String] = []
        composer.onSubmit = { submitted.append(composer.draft) }
        composer.editor.insertText("第一行", replacementRange: NSRange(location: NSNotFound, length: 0))
        composer.editor.keyDown(with: enter(window, shift: true))
        composer.editor.insertText("second line", replacementRange: NSRange(location: NSNotFound, length: 0))
        XCTAssertEqual(composer.draft, "第一行\nsecond line")
        XCTAssertTrue(submitted.isEmpty)
        composer.editor.keyDown(with: enter(window))
        composer.editor.keyDown(with: enter(window, repeatKey: true))
        XCTAssertEqual(submitted, ["第一行\nsecond line"])
    }

    func testMarkedTextNeverSendsAndStreamPresentationNeverReplacesComposition() {
        let (window, pane) = mount()
        let composer = pane.composer
        var sends = 0
        composer.onSubmit = { sends += 1 }
        composer.editor.setMarkedText("ni hao", selectedRange: NSRange(location: 6, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
        let marked = composer.editor.markedRange()
        let selected = composer.editor.selectedRange()
        composer.apply(.init(ready: true, running: false))
        pane.apply(.init(title: "stream", phase: .ready, rows: [.init(id: "a", revision: 1, kind: .assistant, text: "chunk")]))
        XCTAssertTrue(composer.editor.hasMarkedText())
        XCTAssertEqual(composer.editor.markedRange(), marked)
        XCTAssertEqual(composer.editor.selectedRange(), selected)
        composer.actionButton.performClick(nil)
        XCTAssertEqual(sends, 0)
        composer.editor.keyDown(with: enter(window))
        XCTAssertEqual(sends, 0, "IME commit Return must not become send")
        composer.editor.setSelectedRange(NSRange(location: 0, length: (composer.draft as NSString).length))
        composer.editor.insertText("你好", replacementRange: NSRange(location: 0, length: (composer.draft as NSString).length))
        XCTAssertFalse(composer.editor.hasMarkedText())
        composer.editor.keyDown(with: enter(window))
        XCTAssertEqual(sends, 1)
        XCTAssertEqual(composer.draft, "你好")
    }

    func testRunningEnterSteersAndSeparateStopKeepsDraft() {
        let (window, pane) = mount()
        let composer = pane.composer
        var sends = 0, aborts = 0
        composer.onSubmit = { sends += 1 }; composer.onAbort = { aborts += 1 }
        composer.restoreDraft("next turn")
        composer.apply(.init(ready: true, running: true))
        XCTAssertEqual(composer.actionButton.accessibilityLabel(), "发送中途指令")
        XCTAssertFalse(composer.stopButton.isHidden)
        composer.editor.keyDown(with: enter(window))
        XCTAssertEqual(sends, 1); XCTAssertEqual(aborts, 0)
        composer.stopButton.performClick(nil)
        XCTAssertEqual(aborts, 1); XCTAssertEqual(composer.draft, "next turn")
        composer.apply(.init(ready: true, running: true, stopping: true))
        composer.stopButton.performClick(nil)
        XCTAssertEqual(aborts, 1)
        composer.restoreDraft("")
        XCTAssertEqual(composer.actionButton.accessibilityLabel(), "停止生成")
        XCTAssertTrue(composer.stopButton.isHidden)
        composer.apply(.init(ready: true, running: false))
        XCTAssertEqual(composer.actionButton.accessibilityLabel(), "发送消息")
    }

    func testUnknownDisconnectedWhitespaceAndPendingInputsAreGated() {
        let (window, pane) = mount()
        let composer = pane.composer
        var sends = 0
        composer.onSubmit = { sends += 1 }
        for text in ["", " \n\t "] {
            composer.restoreDraft(text)
            XCTAssertFalse(composer.actionButton.isEnabled)
            composer.editor.keyDown(with: enter(window))
        }
        composer.restoreDraft("retained")
        for state in [CorralComposerState(), .init(ready: true, running: nil), .init(ready: true, running: false, sending: true)] {
            composer.apply(state)
            XCTAssertFalse(composer.actionButton.isEnabled)
            composer.editor.keyDown(with: enter(window))
            XCTAssertEqual(composer.draft, "retained")
        }
        XCTAssertEqual(sends, 0)
    }

    func testMultilineHeightIsBoundedAndTranscriptDoesNotOverlapComposer() {
        let (_, pane) = mount()
        let composer = pane.composer
        let emptyHeight = composer.preferredHeight
        composer.restoreDraft("one\ntwo\nthree\nfour")
        pane.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(composer.preferredHeight, emptyHeight)
        composer.restoreDraft(Array(repeating: "line", count: 60).joined(separator: "\n"))
        pane.layoutSubtreeIfNeeded()
        XCTAssertEqual(composer.preferredHeight, 206)
        XCTAssertLessThanOrEqual(pane.transcript.frame.maxY, composer.frame.minY)
        XCTAssertGreaterThan(composer.editor.bounds.height, composer.scrollView.contentView.bounds.height)
        XCTAssertTrue(composer.bounds.contains(composer.actionButton.frame))
        composer.restoreDraft("")
        pane.layoutSubtreeIfNeeded()
        XCTAssertEqual(composer.preferredHeight, emptyHeight)
    }

    func testAccessoryButtonsCompletionAndAttachmentOnlyInputUseTheRealComposer() {
        let (window, pane) = mount()
        let composer = pane.composer
        var opens: [String] = [], sends = 0, picked: [String] = []
        composer.onAttach = { opens.append("attach") }
        composer.attachButton.performClick(nil)
        XCTAssertEqual(opens, ["attach"])
        let accessories = composer.subviews.compactMap { $0 as? NSButton }.filter { !$0.isHidden }.compactMap { $0.accessibilityIdentifier() }
        XCTAssertFalse(accessories.contains("corral.composer.slash"), "typing / opens commands; the bar has no / button")
        XCTAssertFalse(accessories.contains("corral.composer.shortcuts"), "no emoji quick-command button")
        composer.onSubmit = { sends += 1 }
        composer.onChooseSuggestion = { entry in picked.append(entry.id); composer.restoreDraft(entry.text); composer.setSuggestions([], title: "", visible: false) }
        composer.restoreDraft("/re")
        composer.setSuggestions([.init(id: "review", title: "/review", detail: "native", text: "/review ")], title: "Commands", visible: true)
        composer.editor.keyDown(with: enter(window))
        XCTAssertEqual(picked, ["review"]); XCTAssertEqual(sends, 0); XCTAssertEqual(composer.draft, "/review ")
        composer.editor.keyDown(with: enter(window)); XCTAssertEqual(sends, 1)
        composer.restoreDraft("")
        composer.setAttachments([.init(url: URL(fileURLWithPath: "/private/image.png"), isImage: true)])
        XCTAssertTrue(composer.actionButton.isEnabled)
        composer.actionButton.performClick(nil); XCTAssertEqual(sends, 2)
        composer.setAttachments([]); XCTAssertFalse(composer.actionButton.isEnabled)
    }

    func testCompletionShelfKeepsInputAndSendVisibleInShortSplit() {
        let (_, pane) = mount(); pane.frame.size = NSSize(width: 320, height: 180)
        pane.composer.setSuggestions((0..<8).map { .init(id: String($0), title: "command", detail: "", text: "x") }, title: "Commands", visible: true)
        pane.layoutSubtreeIfNeeded()
        XCTAssertTrue(pane.composer.bounds.contains(pane.composer.actionButton.frame))
        XCTAssertGreaterThanOrEqual(pane.composer.scrollView.frame.height, 26)
        XCTAssertLessThanOrEqual(pane.transcript.frame.maxY, pane.composer.frame.minY)
    }

    func testNativeEditingReportsDraftAndStateUpdatesPreserveUndoSelection() {
        let (_, pane) = mount()
        let composer = pane.composer
        var edits: [String] = []
        composer.onDraftChange = { edits.append($0) }
        composer.editor.insertText("draft A", replacementRange: NSRange(location: NSNotFound, length: 0))
        composer.editor.setSelectedRange(NSRange(location: 2, length: 3))
        composer.apply(.init(ready: true, running: true))
        XCTAssertEqual(edits.last, "draft A")
        XCTAssertEqual(composer.editor.selectedRange(), NSRange(location: 2, length: 3))
        XCTAssertEqual(composer.draft, "draft A")
        XCTAssertTrue(composer.editor.undoManager?.canUndo == true)
    }

    func testInputCardSitsOnTheTranscriptReadingColumnAtAnyWidth() {
        let (window, pane) = mount()
        for width: CGFloat in [3000, 1200, 700, 420] {
            window.setContentSize(NSSize(width: width, height: 480)); pane.frame.size = NSSize(width: width, height: 480)
            pane.layoutSubtreeIfNeeded()
            let column = CorralConversationTranscriptView.readingColumn(width: width)
            let card = pane.composer.frame.insetBy(dx: CorralConversationComposer.cardInset, dy: 0)
            XCTAssertEqual(card.minX, column.x, accuracy: 0.5, "card left edge on the column at \(width)")
            XCTAssertEqual(card.width, column.width, accuracy: 0.5, "card as wide as the column at \(width)")
            XCTAssertTrue(pane.composer.bounds.contains(pane.composer.actionButton.frame))
            XCTAssertTrue(pane.composer.bounds.contains(pane.composer.attachButton.frame))
        }
        XCTAssertEqual(CorralConversationTranscriptView.readingColumn(width: 3000).width, CorralConversationTranscriptView.maximumColumn)
    }

    func testAttachButtonShowsHoverPressAndOpenPanelStates() {
        let (_, pane) = mount()
        let button = pane.composer.attachButton
        let idle = button.layer?.backgroundColor
        let crossing = { (type: NSEvent.EventType) in
            NSEvent.enterExitEvent(with: type, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: 0, context: nil, eventNumber: 0, trackingNumber: 0, userData: nil)!
        }
        button.mouseEntered(with: crossing(.mouseEntered))
        let hover = button.layer?.backgroundColor
        XCTAssertNotEqual(idle, hover, "hover fills the button")
        button.isActive = true
        XCTAssertNotEqual(button.layer?.backgroundColor, hover, "an open panel keeps the button lit")
        XCTAssertEqual(button.contentTintColor, CorralAestheticTokens.accent)
        button.isActive = false; button.mouseExited(with: crossing(.mouseExited))
        XCTAssertEqual(button.layer?.backgroundColor, idle)
    }

    /// The shelf paints in Corral's theme colours, never the system cell's: a dark appearance around a light pane
    /// used to draw every unselected command white on the light shelf.
    func testCompletionRowsUseTheThemeWhateverAppearanceThePaneInherits() throws {
        let previous = CorralAestheticTokens.themeMode
        defer { CorralAestheticTokens.themeMode = previous }
        for (theme, foreign) in [(CorralThemeMode.light, NSAppearance.Name.darkAqua), (.dark, .aqua)] {
            CorralAestheticTokens.themeMode = theme
            let (window, pane) = mount()
            window.appearance = NSAppearance(named: foreign)
            pane.refreshTheme()
            let composer = pane.composer
            composer.setSuggestions([.init(id: "clear", title: "/clear", detail: "Start a new session", text: "/clear "),
                                     .init(id: "compact", title: "/compact", detail: "", text: "/compact ")], title: "Commands", visible: true)
            pane.layoutSubtreeIfNeeded()
            let table = try XCTUnwrap(composer.subviews.compactMap { ($0 as? NSScrollView)?.documentView as? NSTableView }
                .first { $0.accessibilityIdentifier() == "corral.composer.suggestions" })
            func colours(_ row: Int) -> (title: String, detail: String?) {
                let label = table.view(atColumn: 0, row: row, makeIfNecessary: true)?.subviews.compactMap { $0 as? NSTextField }.first
                let text = label?.attributedStringValue ?? NSAttributedString()
                func hex(_ index: Int) -> String? {
                    guard index < text.length, let colour = (text.attribute(.foregroundColor, at: index, effectiveRange: nil) as? NSColor)?.usingColorSpace(.sRGB) else { return nil }
                    return String(format: "%02X%02X%02X%02X", Int(colour.redComponent * 255), Int(colour.greenComponent * 255), Int(colour.blueComponent * 255), Int(colour.alphaComponent * 255))
                }
                return (hex(0) ?? "none", text.string.contains("   ") ? hex(text.length - 1) : nil)
            }
            func hex(_ colour: NSColor) -> String {
                let c = colour.usingColorSpace(.sRGB)!
                return String(format: "%02X%02X%02X%02X", Int(c.redComponent * 255), Int(c.greenComponent * 255), Int(c.blueComponent * 255), Int(c.alphaComponent * 255))
            }
            let text = hex(CorralAestheticTokens.text), selected = hex(CorralAestheticTokens.choiceSelectedForeground)
            XCTAssertEqual(table.selectedRow, 0)
            XCTAssertTrue(table.rowView(atRow: 0, makeIfNecessary: true) is CorralCompletionRowView)
            XCTAssertEqual(colours(0).title, selected, "\(theme): the selected command uses the selected-choice foreground")
            XCTAssertEqual(colours(0).detail, hex(CorralAestheticTokens.choiceSelectedForeground.withAlphaComponent(0.72)))
            XCTAssertEqual(colours(1).title, text, "\(theme): an unselected command uses the theme's primary text")
            let down = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber,
                                        context: nil, characters: "\u{F701}", charactersIgnoringModifiers: "\u{F701}", isARepeat: false, keyCode: 125)!
            composer.editor.keyDown(with: down)
            XCTAssertEqual(table.selectedRow, 1)
            XCTAssertEqual(colours(0).title, text, "\(theme): leaving a row restores the primary text")
            XCTAssertEqual(colours(0).detail, hex(CorralAestheticTokens.textSecondary), "\(theme): descriptions use the secondary text")
            XCTAssertEqual(colours(1).title, selected)
            let heading = composer.subviews.compactMap { $0 as? NSTextField }.first { $0.stringValue == "Commands" }
            XCTAssertEqual(heading?.textColor.map(hex), hex(CorralAestheticTokens.textSecondary))
        }
    }
}
