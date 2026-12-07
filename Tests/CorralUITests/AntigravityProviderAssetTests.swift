import CryptoKit
@testable import CorralUI
import XCTest

/// The Antigravity asset is antigravity-variant-2.svg byte for byte: the official 300-character path, no stroke, the
/// source fill, and the canvas cropped to the glyph.
final class AntigravityProviderAssetTests: XCTestCase {
    private static let path = "M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125C51.4352 28.125 57.9977 110.625 27.0602 140.625C15.8102 151.875 27.9977 154.688 35.4977 149.062C64.5602 129.375 62.6852 94.6875 89.8727 94.6875C117.06 94.6875 115.185 129.375 144.248 149.062Z"

    func testTheAssetIsVariantTwoVerbatim() throws {
        let data = try XCTUnwrap(Data(base64Encoded: CorralProviderAssetData.antigravitySVG))
        XCTAssertEqual(SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined(),
                       "36b0bcbc2734add6243f44a90215b870c7911e6958a0ab038f2d0b0ab21482fd", "the 411 bytes of antigravity-variant-2.svg")
        let svg = try XCTUnwrap(String(data: data, encoding: .utf8))
        XCTAssertEqual(Self.path.count, 300)
        XCTAssertTrue(svg.contains("d=\"\(Self.path)\""))
        XCTAssertTrue(svg.contains("viewBox=\"22.5 22.833 134.334 134.334\""))
        XCTAssertTrue(svg.contains("fill=\"#202124\""))
        XCTAssertFalse(svg.contains("stroke"))
    }
}
