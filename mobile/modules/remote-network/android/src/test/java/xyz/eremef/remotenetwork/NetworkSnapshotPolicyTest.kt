package xyz.eremef.remotenetwork

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NetworkSnapshotPolicyTest {
    @Test
    fun normalizesQuotedSsidAndRejectsRedactedValues() {
        assertEquals("Home Wi-Fi", NetworkSnapshotPolicy.normalizeSsid("\"Home Wi-Fi\""))
        assertEquals(null, NetworkSnapshotPolicy.normalizeSsid("<unknown ssid>"))
        assertEquals(null, NetworkSnapshotPolicy.normalizeSsid("02:00:00:00:00:00"))
        assertEquals(null, NetworkSnapshotPolicy.normalizeSsid("   "))
    }

    @Test
    fun acceptsOnlyIpv4AddressesInsideTheCurrentPrefix() {
        assertTrue(NetworkSnapshotPolicy.isOnSubnet("192.168.10.90", "192.168.10.4", 24))
        assertFalse(NetworkSnapshotPolicy.isOnSubnet("192.168.11.20", "192.168.10.4", 24))
        assertFalse(NetworkSnapshotPolicy.isOnSubnet("192.168.10.90", null, 24))
        assertFalse(NetworkSnapshotPolicy.isOnSubnet("192.168.10.999", "192.168.10.4", 24))
        assertFalse(NetworkSnapshotPolicy.isOnSubnet("192.168.10.90", "192.168.10.4", 33))
    }

    @Test
    fun keepsLocalOnlyWifiEligibleWhenCellularIsTheInternetRoute() {
        val selected = NetworkSnapshotPolicy.selectWifiRoute(
            "cellular-1",
            listOf(
                NetworkSnapshotPolicy.RouteCandidate("cellular-1", false),
                NetworkSnapshotPolicy.RouteCandidate("wifi-local-only", true),
            ),
        )

        assertEquals("wifi-local-only", selected)
    }

    @Test
    fun defersWhenWifiRouteIsAmbiguous() {
        val selected = NetworkSnapshotPolicy.selectWifiRoute(
            "cellular-1",
            listOf(
                NetworkSnapshotPolicy.RouteCandidate("cellular-1", false),
                NetworkSnapshotPolicy.RouteCandidate("wifi-a", true),
                NetworkSnapshotPolicy.RouteCandidate("wifi-b", true),
            ),
        )

        assertNull(selected)
    }

    @Test
    fun requiresBothPermissionAndSystemLocationForWifiIdentity() {
        assertTrue(NetworkSnapshotPolicy.canReadWifiIdentity(permissionGranted = true, locationEnabled = true))
        assertFalse(NetworkSnapshotPolicy.canReadWifiIdentity(permissionGranted = false, locationEnabled = true))
        assertFalse(NetworkSnapshotPolicy.canReadWifiIdentity(permissionGranted = true, locationEnabled = false))
    }
}
