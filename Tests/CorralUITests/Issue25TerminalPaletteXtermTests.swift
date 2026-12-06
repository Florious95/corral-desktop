import AppKit
@testable import CorralApp
@testable import SwiftTerm
import XCTest

@MainActor
final class Issue25TerminalPaletteXtermTests: XCTestCase {
    func testNativeTerminalConfiguresXterm256PaletteStrategy() {
        let terminal = CorralNativeTerminalView(frame: .zero).getTerminal()

        switch terminal.ansi256PaletteStrategy {
        case .xterm:
            break
        case .base16Lab, .base16LabHarmonious:
            XCTFail("CorralNativeTerminalView must use SwiftTerm's standard xterm 256-color palette")
        }
    }

    func testNativeTerminalUsesStandardXtermColorAtIndex174() {
        let terminal = CorralNativeTerminalView(frame: .zero).getTerminal()
        let color = terminal.ansiColors[174]
        let actualRGB = [UInt8(color.red / 257), UInt8(color.green / 257), UInt8(color.blue / 257)]

        XCTAssertEqual(actualRGB, [215, 135, 135], "xterm color 174 must be #D78787, not the base16Lab-tinted #CB97A3")
    }

    /// Claude Code's default dark theme paints code and prompts with 38;5;231 (pure white).
    func testLightThemeKeepsWhiteForegroundsReadableWithoutTouchingBackgroundsOrPalette() throws {
        let view = CorralNativeTerminalView(frame: NSRect(x: 0, y: 0, width: 400, height: 200))
        view.applyTerminalTheme(isDark: false)
        view.feed(text: "\u{1B}[38;5;231mW\u{1B}[0m\u{1B}[37mS\u{1B}[0m\u{1B}[47;30mC\u{1B}[0m\u{1B}[31mR\u{1B}[0m")
        let line = try XCTUnwrap(view.getTerminal().getLine(row: 0))
        func colors(_ column: Int) throws -> (fg: NSColor, bg: NSColor) {
            let attributes = try XCTUnwrap(view.getAttributes(line[column].attribute, withUrl: false))
            return (try XCTUnwrap(attributes[.foregroundColor] as? NSColor), try XCTUnwrap(attributes[.backgroundColor] as? NSColor))
        }
        for column in [0, 1] {
            let cell = try colors(column)
            XCTAssertGreaterThanOrEqual(contrast(cell.fg, cell.bg), 4.5, "white text on the light stage must be readable (column \(column))")
        }
        XCTAssertEqual(hex(try colors(2).bg), "#fbfaf8", "SGR 47 cards keep the light palette background")
        XCTAssertEqual(hex(try colors(3).fg), "#8c2438", "readable light palette colors are not adjusted")

        view.applyTerminalTheme(isDark: true)
        XCTAssertEqual(hex(try colors(0).fg), "#ffffff", "the dark theme renders xterm white unchanged")
    }

    /// CLIs paint dispatched messages on a light 48;2;244;244;240 card that the dark stage draws dark.
    func testCardBackgroundFollowsThemeSwitchesForContentAlreadyOnScreen() throws {
        let view = CorralNativeTerminalView(frame: NSRect(x: 0, y: 0, width: 400, height: 200))
        view.applyTerminalTheme(isDark: true)
        view.replaceSnapshot(Data("\u{1B}[48;2;244;244;240mA\u{1B}[48;2;245;244;240mB\u{1B}[0m".utf8))
        view.feedRemoteANSI(Array("\u{1B}[48;2;244;244;".utf8)[...])
        view.feedRemoteANSI(Array("240mC".utf8)[...])
        let line = try XCTUnwrap(view.getTerminal().getLine(row: 0))
        func background(_ column: Int) throws -> String {
            let attributes = try XCTUnwrap(view.getAttributes(line[column].attribute, withUrl: false))
            return hex(try XCTUnwrap(attributes[.backgroundColor] as? NSColor))
        }
        XCTAssertEqual(try background(0), "#282f39")
        XCTAssertEqual(try background(1), "#f5f4f0", "only the exact card color is remapped")
        XCTAssertEqual(try background(2), "#282f39", "a card SGR split across deltas")

        view.applyTerminalTheme(isDark: false)
        XCTAssertEqual(try background(0), "#f4f4f0", "cards written on the dark stage turn light with it")
        XCTAssertEqual(try background(2), "#f4f4f0")
        view.feedRemoteANSI(Array("D".utf8)[...])
        view.applyTerminalTheme(isDark: true)
        XCTAssertEqual(try background(3), "#282f39", "and cards written on the light stage turn dark with it")
    }

    /// Pi's cc-dark theme paints dispatched messages (and successful tools) #1E1E2E, pending/failed tools and
    /// custom messages in their own dark tones; the light stage draws each as its cc-light pair.
    func testPiDarkThemeCardsAreDrawnLightOnTheLightStageAndFollowThemeSwitches() throws {
        let view = CorralNativeTerminalView(frame: NSRect(x: 0, y: 0, width: 800, height: 200))
        view.applyTerminalTheme(isDark: false)
        // Verbatim output of Pi's UserMessageComponent under cc-dark at width 40.
        let card = "\u{1B}]133;A\u{07}\u{1B}[48;2;30;30;46m" + String(repeating: " ", count: 40) + "\u{1B}[49m\n"
            + "\u{1B}[48;2;30;30;46m \u{1B}[38;2;245;245;245mTeam Agent message from leader:\u{1B}[39m        \u{1B}[49m"
        view.replaceSnapshot(Data(card.utf8))
        // Live deltas split inside an SGR: tool pending, tool error and custom message cards, a near miss, and cc-light's own card.
        let live = Array("\r\n\u{1B}[48;2;27;25;36mP\u{1B}[48;2;42;27;34mE\u{1B}[48;2;33;28;48mC\u{1B}[48;2;30;30;47mU\u{1B}[48;2;240;238;244mL\u{1B}[0m".utf8)
        view.feedRemoteANSI(live[..<12])
        view.feedRemoteANSI(live[12...])
        func colors(_ row: Int, _ column: Int) throws -> (fg: NSColor, bg: NSColor) {
            let line = try XCTUnwrap(view.getTerminal().getLine(row: row))
            let attributes = try XCTUnwrap(view.getAttributes(line[column].attribute, withUrl: false))
            return (try XCTUnwrap(attributes[.foregroundColor] as? NSColor), try XCTUnwrap(attributes[.backgroundColor] as? NSColor))
        }

        XCTAssertEqual(hex(try colors(0, 0).bg), "#f0eef4", "the snapshot's card is drawn as cc-light's user message")
        let text = try colors(1, 1)
        XCTAssertEqual(hex(text.bg), "#f0eef4")
        XCTAssertGreaterThanOrEqual(contrast(text.fg, text.bg), 4.5, "cc-dark's white message text stays readable on the light card")
        XCTAssertEqual(try (0..<5).map { hex(try colors(2, $0).bg) }, ["#f1f3f9", "#fceff1", "#f4effa", "#1e1e2f", "#f0eef4"],
                       "every known card maps to its pair; other colors draw as written")

        view.applyTerminalTheme(isDark: true)
        XCTAssertEqual(hex(try colors(0, 0).bg), "#1e1e2e", "the dark stage keeps Pi's dark card")
        XCTAssertEqual(hex(try colors(1, 1).fg), "#f5f5f5")
        view.applyTerminalTheme(isDark: false)
        XCTAssertEqual(hex(try colors(1, 1).bg), "#f0eef4", "and the same cells turn light again")
    }

    private func hex(_ color: NSColor) -> String {
        let rgb = color.usingColorSpace(.sRGB)!
        return String(format: "#%02x%02x%02x", Int((rgb.redComponent * 255).rounded()), Int((rgb.greenComponent * 255).rounded()), Int((rgb.blueComponent * 255).rounded()))
    }

    private func contrast(_ first: NSColor, _ second: NSColor) -> Double {
        func luminance(_ color: NSColor) -> Double {
            let rgb = color.usingColorSpace(.sRGB)!
            func linear(_ value: CGFloat) -> Double { value <= 0.04045 ? value / 12.92 : pow((value + 0.055) / 1.055, 2.4) }
            return 0.2126 * linear(rgb.redComponent) + 0.7152 * linear(rgb.greenComponent) + 0.0722 * linear(rgb.blueComponent)
        }
        let values = [luminance(first), luminance(second)].sorted(by: >)
        return (values[0] + 0.05) / (values[1] + 0.05)
    }
}
