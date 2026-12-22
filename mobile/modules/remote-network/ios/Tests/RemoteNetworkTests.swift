import XCTest
@testable import RemoteNetwork

final class RemoteNetworkTests: XCTestCase {
    func testPrefixLengthAcceptsContiguousMasks() {
        XCTAssertEqual(RemoteIPv4.prefixLength(mask: 0xFFFFFF00), 24)
        XCTAssertEqual(RemoteIPv4.prefixLength(mask: 0xFFFF0000), 16)
        XCTAssertEqual(RemoteIPv4.prefixLength(mask: 0xFFFFFFFE), 31)
        XCTAssertEqual(RemoteIPv4.prefixLength(mask: 0xFFFFFFFC), 30)
        XCTAssertEqual(RemoteIPv4.prefixLength(mask: 0xFFFFFFFF), 32)
        XCTAssertEqual(RemoteIPv4.prefixLength(mask: 0), 0)
    }

    func testPrefixLengthRejectsNonContiguousMasks() {
        XCTAssertNil(RemoteIPv4.prefixLength(mask: 0xFF00FF00))
        XCTAssertNil(RemoteIPv4.prefixLength(mask: 0xFFFFFF01))
    }

    func testUniqueWifiInterfaceRejectsAmbiguousPaths() {
        XCTAssertEqual(RemoteNetworkRoute.uniqueWifiInterfaceName(["en0"]), "en0")
        XCTAssertNil(RemoteNetworkRoute.uniqueWifiInterfaceName([]))
        XCTAssertNil(RemoteNetworkRoute.uniqueWifiInterfaceName(["en0", "en1"]))
    }

    func testBrowseResultsAreRejectedAfterRouteChanges() {
        XCTAssertTrue(RemoteNetworkRoute.isCurrentBrowse(
            connected: true,
            usesWifi: true,
            interfaceName: "en0",
            networkFingerprint: "en0:192.168.1.4/24",
            expectedInterfaceName: "en0",
            expectedNetworkFingerprint: "en0:192.168.1.4/24",
        ))
        XCTAssertFalse(RemoteNetworkRoute.isCurrentBrowse(
            connected: false,
            usesWifi: true,
            interfaceName: "en0",
            networkFingerprint: "en0:192.168.1.4/24",
            expectedInterfaceName: "en0",
            expectedNetworkFingerprint: "en0:192.168.1.4/24",
        ))
        XCTAssertFalse(RemoteNetworkRoute.isCurrentBrowse(
            connected: true,
            usesWifi: false,
            interfaceName: "en0",
            networkFingerprint: "en0:192.168.1.4/24",
            expectedInterfaceName: "en0",
            expectedNetworkFingerprint: "en0:192.168.1.4/24",
        ))
        XCTAssertFalse(RemoteNetworkRoute.isCurrentBrowse(
            connected: true,
            usesWifi: true,
            interfaceName: "en0",
            networkFingerprint: "en0:192.168.2.4/24",
            expectedInterfaceName: "en0",
            expectedNetworkFingerprint: "en0:192.168.1.4/24",
        ))
    }

    func testUsableIPv4RejectsLoopbackAndMulticast() {
        XCTAssertTrue(RemoteIPv4.isUsable("192.168.1.42"))
        XCTAssertTrue(RemoteIPv4.isUsable("169.254.2.3"))
        XCTAssertFalse(RemoteIPv4.isUsable("127.0.0.1"))
        XCTAssertFalse(RemoteIPv4.isUsable("224.0.0.1"))
        XCTAssertFalse(RemoteIPv4.isUsable("0.0.0.0"))
        XCTAssertFalse(RemoteIPv4.isUsable("192.168.1"))
        XCTAssertFalse(RemoteIPv4.isUsable("localhost"))
    }
}
