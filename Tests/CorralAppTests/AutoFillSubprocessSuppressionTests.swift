import AppKit
import XCTest
@preconcurrency import SwiftTerm
@testable import CorralApp

@MainActor
final class AutoFillSubprocessSuppressionTests: XCTestCase {
    func testTerminalTextInputClientDeclaresNoAutofillContentType() throws {
        let terminal = CorralNativeTerminalView(frame: NSRect(x: 0, y: 0, width: 800, height: 480))
        let textContent = terminal as? NSTextContent
        XCTAssertNotNil(textContent, "The terminal input client must explicitly expose NSTextContent.contentType for AutoFill suppression")
        XCTAssertNil(textContent?.contentType, "A terminal stream is not a password, credential, or form field")
    }
}
