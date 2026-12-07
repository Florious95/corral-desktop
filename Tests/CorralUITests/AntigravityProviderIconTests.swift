import AppKit
import CorralContracts
import CorralServices
@testable import CorralUI
import XCTest

/// Antigravity CLI shows Antigravity Variant 2 (the official one-color path, its canvas cropped to the glyph), tinted
/// like the other monochrome marks, and a live Tab re-tints it in place as its status and the theme change.
@MainActor
final class AntigravityProviderIconTests: XCTestCase {
    /// The official path, 300 characters: one move, six absolute cubics, closed.
    private static let path = "M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125C51.4352 28.125 57.9977 110.625 27.0602 140.625C15.8102 151.875 27.9977 154.688 35.4977 149.062C64.5602 129.375 62.6852 94.6875 89.8727 94.6875C117.06 94.6875 115.185 129.375 144.248 149.062Z"
    private var theme = CorralAestheticTokens.themeMode

    override func setUp() async throws { _ = NSApplication.shared; theme = CorralAestheticTokens.themeMode }
    override func tearDown() async throws { CorralAestheticTokens.themeMode = theme }

    /// Every slot draws the Variant 2 silhouette, not the circled-letter fallback; other providers and unknown ones
    /// draw what they drew before.
    func testEverySlotDrawsTheVariantTwoGlyphAndOthersKeepTheirs() throws {
        for (wire, size) in [("antigravity", 15), ("Antigravity", 16), (" antigravity ", 18), ("antigravity", 20)] as [(String, CGFloat)] {
            let icon = CorralProviderIconView(provider: wire, size: size, active: true)
            XCTAssertEqual(icon.provider, "antigravity")
            XCTAssertEqual(icon.accessibilityLabel(), "Antigravity")
            let image = try XCTUnwrap(icon.image)
            XCTAssertTrue(image.isTemplate, "a template mark the slot tints")
            XCTAssertFalse(Self.isFallback(image), "\(size)pt draws the asset, not the circled A")
            let (drawn, reference) = (Self.mask(of: image, pixels: Int(size) * 2), Self.referenceMask(pixels: Int(size) * 2))
            XCTAssertGreaterThan(Self.overlap(drawn, reference), 0.95, "\(size)pt draws the Variant 2 silhouette")
        }
        for provider in ["agy", "antigravity-cli", "zz-unknown"] {
            XCTAssertTrue(Self.isFallback(try XCTUnwrap(CorralProviderIconView(provider: provider).image)), "\(provider) keeps the fallback")
        }
        for provider in ["claude_code", "codex", "copilot", "grok", "cursor", "pi"] {
            let image = try XCTUnwrap(CorralProviderIconView(provider: provider).image)
            XCTAssertFalse(Self.isFallback(image), provider)
            XCTAssertLessThan(Self.overlap(Self.mask(of: image, pixels: 36), Self.referenceMask(pixels: 36)), 0.8, "\(provider) is not Antigravity")
        }
    }

    /// The `text` tint, at full strength when working or blocked and at the idle opacity otherwise, in Light and Dark.
    func testTheMarkTakesTheTextTintAndTheIdleOpacityOfEachTheme() throws {
        for (mode, rgb, idle) in [(CorralThemeMode.light, 0x3A3835, 0.40), (.dark, 0xE5E7EB, 0.65)] as [(CorralThemeMode, Int, CGFloat)] {
            CorralAestheticTokens.themeMode = mode
            for (active, alpha) in [(false, idle), (true, 1)] {
                let icon = CorralProviderIconView(provider: "antigravity", size: 18, active: active)
                XCTAssertEqual(Self.rgb(icon.contentTintColor), rgb, "\(mode)")
                XCTAssertEqual(icon.alphaValue, alpha, accuracy: 0.001, "\(mode), active \(active)")
                XCTAssertTrue(Self.near(Self.inkColor(icon), rgb), "\(mode): the drawn ink is the tint, not the source #202124")
            }
        }
    }

    /// The same Tab, never rebuilt, follows `.unknown ↔ .working ↔ .blocked ↔ .idle` and Light ↔ Dark in place,
    /// pinned or not, as a Pi Tab already did with its own mark; a terminal Tab without a provider keeps its own icon.
    func testALiveTabRetintsItsMarkInPlaceAsItsStatusAndTheThemeChange() throws {
        let tab = CorralTab(title: "Antigravity", status: .unknown, provider: "antigravity")
        let pinned = CorralTab(title: "Pinned", status: .unknown, isPinned: true, provider: "antigravity")
        let pi = CorralTab(title: "Pi", status: .unknown, provider: "pi")
        let terminal = CorralTab(title: "Terminal")
        let workspace = CorralWorkspaceView(tabs: [pinned, tab, pi, terminal])
        workspace.frame = NSRect(x: 0, y: 0, width: 1200, height: 700)
        workspace.setTheme(.light)
        workspace.layoutSubtreeIfNeeded()
        let bar = workspace.tabBar
        func item(_ tab: CorralTab) throws -> NSView {
            try XCTUnwrap(descendants(of: bar).first { $0.accessibilityIdentifier() == "corral.tab" && $0.accessibilityLabel() == tab.title })
        }
        func mark(_ tab: CorralTab) throws -> CorralProviderIconView {
            try XCTUnwrap(descendants(of: try item(tab)).compactMap { $0 as? CorralProviderIconView }.first)
        }
        let live = [tab, pinned, pi]
        let items = try live.map { ObjectIdentifier(try item($0)) }, marks = try live.map(mark)
        for mark in marks {
            XCTAssertEqual(mark.frame.size, NSSize(width: 15, height: 15))
            XCTAssertFalse(Self.isFallback(try XCTUnwrap(mark.image)))
        }
        func expect(_ alpha: CGFloat, _ rgb: Int, _ context: String) throws {
            XCTAssertEqual(try live.map { ObjectIdentifier(try item($0)) }, items, "the Tabs are not rebuilt (\(context))")
            XCTAssertTrue(try zip(live.map(mark), marks).allSatisfy { $0 === $1 }, "nor are their marks (\(context))")
            for mark in marks {
                XCTAssertEqual(mark.alphaValue, alpha, accuracy: 0.001, context)
                XCTAssertEqual(Self.rgb(mark.contentTintColor), rgb, context)
            }
        }
        try expect(0.40, 0x3A3835, "light, unknown")
        for (status, alpha) in [(CorralStatusIndicatorView.Status.working, 1.0), (.blocked, 1.0), (.idle, 0.40), (.working, 1.0), (.unknown, 0.40)] as [(CorralStatusIndicatorView.Status, CGFloat)] {
            live.forEach { $0.status = status }
            bar.setTabs(workspace.tabs, selectedTabID: tab.id)
            try expect(alpha, 0x3A3835, "light, \(status)")
        }
        workspace.setTheme(.dark)
        try expect(0.65, 0xE5E7EB, "dark, unknown")
        live.forEach { $0.status = .working }
        bar.setTabs(workspace.tabs, selectedTabID: tab.id)
        try expect(1, 0xE5E7EB, "dark, working")
        workspace.setTheme(.light)
        try expect(1, 0x3A3835, "light again, working")
        let terminalIcon = try XCTUnwrap(descendants(of: try item(terminal)).compactMap { $0 as? NSImageView }.first { $0.accessibilityLabel() == "终端" })
        XCTAssertEqual(Self.rgb(terminalIcon.contentTintColor), 0x8A867E, "the terminal icon follows the theme too")
        workspace.setTheme(.dark)
        XCTAssertEqual(Self.rgb(terminalIcon.contentTintColor), 0x9DAABB)
    }

    /// Agents rows mount the 18pt Variant 2 mark with its AX name, in one column or two, in its Space or Favorites.
    func testAgentsRowsMountTheVariantTwoMarkInEveryListLayout() throws {
        let workspace = CorralWorkspaceView(tabs: [CorralTab(title: "Home")])
        workspace.frame = NSRect(x: 0, y: 0, width: 1400, height: 800)
        let sidebar = workspace.sidebar, space = CorralSidebarSpace(name: "Antigravity workspace")
        sidebar.setSpaces([space])
        sidebar.setAgents([CorralSidebarAgent(name: "agy session", status: .unknown, provider: "antigravity", spaceID: space.id, isFavorite: true, sessionID: SessionID("agy")),
                           CorralSidebarAgent(name: "pi session", status: .working, provider: "pi", spaceID: space.id, sessionID: SessionID("pi"))])
        for (layout, listed) in [(SidebarLayout.singleColumn, space.id), (.twoColumn, space.id), (.singleColumn, CorralSidebarSpace.favoritesID), (.twoColumn, CorralSidebarSpace.favoritesID)] {
            workspace.setSidebarLayout(layout)
            sidebar.selectSpace(id: listed)
            workspace.layoutSubtreeIfNeeded()
            let row = try XCTUnwrap(sidebar.agents.firstIndex { $0.sessionID == SessionID("agy") }, "\(layout), \(listed)")
            let cell = try XCTUnwrap(sidebar.agentsTable.view(atColumn: 0, row: row, makeIfNecessary: true))
            let icon = try XCTUnwrap(descendants(of: cell).compactMap { $0 as? CorralProviderIconView }.first)
            XCTAssertEqual(icon.accessibilityLabel(), "Antigravity")
            XCTAssertEqual(icon.fittingSize, NSSize(width: 18, height: 18))
            XCTAssertEqual(icon.alphaValue, CorralAestheticTokens.providerIdleOpacity, accuracy: 0.001, "unknown is idle")
            XCTAssertFalse(Self.isFallback(try XCTUnwrap(icon.image)), "\(layout), \(listed)")
        }
    }

    /// The New Agent tile keeps its own colouring: the artwork as drawn in Light, `#F7F7F7` in Dark.
    func testTheNewAgentTileDrawsTheMarkInItsOwnColours() throws {
        for (mode, ink) in [(CorralThemeMode.light, 0x202124), (.dark, 0xF7F7F7)] {
            CorralAestheticTokens.themeMode = mode
            let tile = CorralProviderTileButton(launcher: CorralAgentLauncher(provider: "antigravity", displayName: "Antigravity", supportsBypass: false),
                                                target: self, action: #selector(NSObject.description))
            tile.frame = NSRect(x: 0, y: 0, width: 96, height: 58.7)
            let image = try XCTUnwrap(tile.image)
            XCTAssertFalse(Self.isFallback(image))
            XCTAssertGreaterThan(Self.overlap(Self.mask(of: image, pixels: 40), Self.referenceMask(pixels: 40)), 0.95)
            // At 4x, so the 20pt mark has solid pixels to read.
            let rep = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(tile.bounds.width * 4), pixelsHigh: Int(tile.bounds.height * 4),
                                                     bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                                                     bytesPerRow: 0, bitsPerPixel: 0))
            rep.size = tile.bounds.size
            tile.cacheDisplay(in: tile.bounds, to: rep)
            let scale: CGFloat = 4
            // The tile's own 20pt icon box, in its flipped bounds.
            let box = try XCTUnwrap(tile.cell?.imageRect(forBounds: tile.bounds))
            XCTAssertEqual(box.size, NSSize(width: 20, height: 20))
            let rows = Int(box.minY * scale)..<Int(box.maxY * scale), columns = Int(box.minX * scale)..<Int(box.maxX * scale)
            var solid: [NSColor] = []
            for y in rows {
                for x in columns {
                    if let color = rep.colorAt(x: x, y: y)?.usingColorSpace(.sRGB), color.alphaComponent > 0.99 { solid.append(color) }
                }
            }
            XCTAssertGreaterThan(solid.count, 100, "\(mode): the mark is drawn in the icon box")
            XCTAssertTrue(solid.allSatisfy { Self.near($0, ink) }, "\(mode): the tile draws the mark in \(String(ink, radix: 16)), not \(solid.first.map { String(Self.rgb($0), radix: 16) } ?? "-")")
        }
    }

    // MARK: - Glyph

    private static func isFallback(_ image: NSImage) -> Bool { image.representations.contains { $0 is NSCustomImageRep } }

    private static func bitmap(_ pixels: Int, draw: () -> Void) -> NSBitmapImageRep {
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels, bitsPerSample: 8, samplesPerPixel: 4,
                                   hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        draw()
        NSGraphicsContext.restoreGraphicsState()
        return rep
    }

    private static func alphas(_ rep: NSBitmapImageRep) -> [CGFloat] {
        (0..<rep.pixelsHigh).flatMap { y in (0..<rep.pixelsWide).map { x in rep.colorAt(x: x, y: y)?.alphaComponent ?? 0 } }
    }

    private static func mask(of image: NSImage, pixels: Int) -> [CGFloat] {
        alphas(bitmap(pixels) { image.draw(in: NSRect(x: 0, y: 0, width: pixels, height: pixels)) })
    }

    /// The path parsed here, independently of the asset: shifted by the viewBox origin, scaled by `pixels / 134.334`, and
    /// flipped once from SVG's y-down into the bitmap's y-up space.
    private static func referenceMask(pixels: Int) -> [CGFloat] {
        let scale = CGFloat(pixels) / 134.334
        let numbers = path.split(whereSeparator: { "MCZ ".contains($0) }).compactMap { Double($0) }.map { CGFloat($0) }
        func point(_ i: Int) -> NSPoint { NSPoint(x: (numbers[i] - 22.5) * scale, y: CGFloat(pixels) - (numbers[i + 1] - 22.833) * scale) }
        let glyph = NSBezierPath()
        glyph.move(to: point(0))
        for i in stride(from: 2, to: numbers.count, by: 6) { glyph.curve(to: point(i + 4), controlPoint1: point(i), controlPoint2: point(i + 2)) }
        glyph.close()
        return alphas(bitmap(pixels) { NSColor.black.setFill(); glyph.fill() })
    }

    /// Intersection over union of the two masks' covered pixels.
    private static func overlap(_ a: [CGFloat], _ b: [CGFloat]) -> Double {
        let both = zip(a, b).filter { $0 > 0.5 && $1 > 0.5 }.count, either = zip(a, b).filter { $0 > 0.5 || $1 > 0.5 }.count
        return either == 0 ? 0 : Double(both) / Double(either)
    }

    /// The colour the view itself draws where the glyph is solid (its opacity, asserted on its own, set aside).
    private static func inkColor(_ icon: NSImageView) -> NSColor? {
        let alpha = icon.alphaValue
        defer { icon.alphaValue = alpha }
        icon.alphaValue = 1
        icon.frame = NSRect(x: 0, y: 0, width: 36, height: 36)
        guard let rep = icon.bitmapImageRepForCachingDisplay(in: icon.bounds) else { return nil }
        icon.cacheDisplay(in: icon.bounds, to: rep)
        let solid = (0..<rep.pixelsHigh).flatMap { y in (0..<rep.pixelsWide).compactMap { rep.colorAt(x: $0, y: y)?.usingColorSpace(.sRGB) } }
            .filter { $0.alphaComponent > 0.99 }
        guard !solid.isEmpty else { return nil }
        let n = CGFloat(solid.count)
        return NSColor(srgbRed: solid.map(\.redComponent).reduce(0, +) / n, green: solid.map(\.greenComponent).reduce(0, +) / n,
                       blue: solid.map(\.blueComponent).reduce(0, +) / n, alpha: 1)
    }

    private static func near(_ color: NSColor?, _ rgb: Int) -> Bool {
        guard let color = color?.usingColorSpace(.sRGB) else { return false }
        return zip([color.redComponent, color.greenComponent, color.blueComponent], [16, 8, 0]).allSatisfy { abs($0 * 255 - CGFloat((rgb >> $1) & 255)) <= 2 }
    }

    private static func rgb(_ color: NSColor?) -> Int {
        guard let color = color?.usingColorSpace(.sRGB) else { return -1 }
        return [color.redComponent, color.greenComponent, color.blueComponent].reduce(0) { $0 << 8 | Int(($1 * 255).rounded()) }
    }

    private func descendants(of view: NSView) -> [NSView] { view.subviews.flatMap { [$0] + descendants(of: $0) } }
}
