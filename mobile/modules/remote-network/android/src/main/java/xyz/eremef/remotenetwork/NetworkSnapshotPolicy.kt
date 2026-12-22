package xyz.eremef.remotenetwork

internal object NetworkSnapshotPolicy {
    data class RouteCandidate(val networkId: String, val isWifi: Boolean)

    fun normalizeSsid(raw: String?): String? {
        val ssid = raw?.trim()?.removeSurrounding("\"")?.trim() ?: return null
        if (ssid.isEmpty() || ssid.equals("<unknown ssid>", ignoreCase = true) || ssid == "02:00:00:00:00:00") return null
        return ssid
    }

    fun isOnSubnet(candidateIp: String, localIp: String?, prefixLength: Int?): Boolean {
        val prefix = prefixLength ?: return false
        if (prefix !in 0..32) return false
        val local = localIp?.let(::parseIpv4) ?: return false
        val candidate = parseIpv4(candidateIp) ?: return false
        val mask = if (prefix == 0) 0L else (0xffffffffL shl (32 - prefix)) and 0xffffffffL
        return local.and(mask) == candidate.and(mask)
    }

    fun selectWifiRoute(activeNetworkId: String?, candidates: List<RouteCandidate>): String? {
        val wifi = candidates.filter { it.isWifi }
        return wifi.firstOrNull { it.networkId == activeNetworkId }?.networkId ?: wifi.singleOrNull()?.networkId
    }

    fun canReadWifiIdentity(permissionGranted: Boolean, locationEnabled: Boolean): Boolean = permissionGranted && locationEnabled

    private fun parseIpv4(value: String): Long? {
        val parts = value.split('.')
        if (parts.size != 4) return null
        var result = 0L
        for (part in parts) {
            val octet = part.toIntOrNull()?.takeIf { it in 0..255 } ?: return null
            result = (result shl 8) or octet.toLong()
        }
        return result
    }
}
