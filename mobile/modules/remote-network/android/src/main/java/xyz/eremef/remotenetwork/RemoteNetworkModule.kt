package xyz.eremef.remotenetwork

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.LinkAddress
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.functions.Queues
import java.net.Inet4Address
import java.util.ArrayDeque

class RemoteNetworkModule : Module() {
    private data class Snapshot(
        val connected: Boolean,
        val transport: String,
        val ssid: String?,
        val ipv4: String?,
        val prefixLength: Int?,
        val networkId: String?,
    ) {
        fun asMap(): Map<String, Any?> = mapOf(
            "connected" to connected,
            "transport" to transport,
            "ssid" to ssid,
            "ipv4" to ipv4,
            "prefixLength" to prefixLength,
            "networkId" to networkId,
        )
    }

    private data class Browse(
        val id: String,
        val networkId: String,
        val manager: NsdManager,
        val listener: NsdManager.DiscoveryListener,
        val timeout: Runnable,
        val pending: ArrayDeque<NsdServiceInfo> = ArrayDeque(),
        var resolving: Boolean = false,
        var stopped: Boolean = false,
    )

    private val handler = Handler(Looper.getMainLooper())
    private var connectivityManager: ConnectivityManager? = null
    private var wifiManager: WifiManager? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var lastSnapshot: Snapshot? = null
    private var activeBrowse: Browse? = null

    override fun definition() = ModuleDefinition {
        Name("RemoteNetwork")
        Events("linkChanged", "serviceFound", "browseFinished")

        AsyncFunction("getSnapshot") {
            snapshot().asMap()
        }

        AsyncFunction("startBrowse") { browseId: String, timeoutMs: Int ->
            startBrowse(browseId, timeoutMs)
        }.runOnQueue(Queues.MAIN)

        AsyncFunction("cancelBrowse") { browseId: String ->
            cancelBrowse(browseId)
        }.runOnQueue(Queues.MAIN)

        OnStartObserving {
            startObserving()
        }

        OnStopObserving {
            stopObserving()
        }

        OnCreate {
            appContext.reactContext?.let { context ->
                connectivityManager = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
                wifiManager = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            }
        }

        OnDestroy {
            stopObserving()
            activeBrowse?.let { finishBrowse(it, emit = false) }
            activeBrowse = null
        }
    }

    private fun startObserving() {
        if (networkCallback != null) return
        val manager = connectivityManager ?: return
        val request = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
            .build()
        val callback = createNetworkCallback(Build.VERSION.SDK_INT >= Build.VERSION_CODES.S)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                manager.registerNetworkCallback(request, callback, handler)
            } else {
                manager.registerNetworkCallback(request, callback)
            }
            networkCallback = callback
            emitSnapshotIfChanged(force = true)
        } catch (_: RuntimeException) {
            networkCallback = null
        }
    }

    private fun createNetworkCallback(includeLocationInfo: Boolean): ConnectivityManager.NetworkCallback {
        if (includeLocationInfo) {
            return object : ConnectivityManager.NetworkCallback(ConnectivityManager.NetworkCallback.FLAG_INCLUDE_LOCATION_INFO) {
                override fun onAvailable(network: Network) = dispatchSnapshotIfChanged()
                override fun onLost(network: Network) = dispatchSnapshotIfChanged()
                override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) = dispatchSnapshotIfChanged()
                override fun onLinkPropertiesChanged(network: Network, linkProperties: android.net.LinkProperties) = dispatchSnapshotIfChanged()
            }
        }
        return object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = dispatchSnapshotIfChanged()
            override fun onLost(network: Network) = dispatchSnapshotIfChanged()
            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) = dispatchSnapshotIfChanged()
            override fun onLinkPropertiesChanged(network: Network, linkProperties: android.net.LinkProperties) = dispatchSnapshotIfChanged()
        }
    }

    private fun stopObserving() {
        val callback = networkCallback ?: return
        networkCallback = null
        try {
            connectivityManager?.unregisterNetworkCallback(callback)
        } catch (_: RuntimeException) {
            Unit
        }
    }

    private fun snapshot(): Snapshot {
        val manager = connectivityManager ?: return Snapshot(false, "unknown", null, null, null, null)
        val networks = try {
            manager.allNetworks.toList()
        } catch (_: RuntimeException) {
            emptyList()
        }
        val candidates = networks.mapNotNull { network ->
            val capabilities = try { manager.getNetworkCapabilities(network) } catch (_: RuntimeException) { null }
            val linkProperties = try { manager.getLinkProperties(network) } catch (_: RuntimeException) { null }
            if (capabilities == null || linkProperties == null) return@mapNotNull null
            Triple(network, capabilities, linkProperties)
        }
        val active = try { manager.activeNetwork } catch (_: RuntimeException) { null }
        val activeId = active?.networkHandle?.toString()
        val wifiId = NetworkSnapshotPolicy.selectWifiRoute(
            activeId,
            candidates.map { (network, capabilities, _) ->
                NetworkSnapshotPolicy.RouteCandidate(
                    network.networkHandle.toString(),
                    capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI),
                )
            },
        )
        val wifi = candidates.firstOrNull { it.first.networkHandle.toString() == wifiId }
        if (wifi != null) {
            val address = wifi.third.linkAddresses.firstOrNull { it.address is Inet4Address }
                ?.toRecoveryRange()
            return Snapshot(
                connected = true,
                transport = "wifi",
                ssid = readSsid(wifi.first),
                ipv4 = address?.first,
                prefixLength = address?.second,
                networkId = wifi.first.networkHandle.toString(),
            )
        }
        val activeCapabilities = candidates.firstOrNull { it.first == active }?.second
        val transport = when {
            activeCapabilities == null -> "none"
            activeCapabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            else -> "other"
        }
        return Snapshot(connected = activeCapabilities != null, transport = transport, ssid = null, ipv4 = null, prefixLength = null, networkId = null)
    }

    private fun readSsid(network: Network): String? {
        if (!canReadWifiIdentity()) return null
        val manager = connectivityManager ?: return null
        val info = try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                manager.getNetworkCapabilities(network)?.transportInfo as? WifiInfo
            } else {
                @Suppress("DEPRECATION")
                wifiManager?.connectionInfo
            }
        } catch (_: SecurityException) {
            null
        } ?: return null
        return NetworkSnapshotPolicy.normalizeSsid(info.ssid)
    }

    private fun canReadWifiIdentity(): Boolean {
        val context = appContext.reactContext ?: return false
        val permissionGranted = context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val locationEnabled = try {
            val locationManager = context.getSystemService(Context.LOCATION_SERVICE) as? android.location.LocationManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                locationManager?.isLocationEnabled ?: false
            } else {
                locationManager?.isProviderEnabled(android.location.LocationManager.NETWORK_PROVIDER) == true ||
                    locationManager?.isProviderEnabled(android.location.LocationManager.GPS_PROVIDER) == true
            }
        } catch (_: RuntimeException) {
            false
        }
        return NetworkSnapshotPolicy.canReadWifiIdentity(permissionGranted, locationEnabled)
    }

    private fun LinkAddress.toRecoveryRange(): Pair<String, Int>? {
        val address = address as? Inet4Address ?: return null
        val prefix = prefixLength
        if (prefix !in 0..32) return null
        val ip = address.hostAddress ?: return null
        if (ip.isBlank()) return null
        return ip to prefix
    }

    private fun emitSnapshotIfChanged(force: Boolean = false) {
        val current = snapshot()
        if (!force && current == lastSnapshot) return
        lastSnapshot = current
        sendEvent("linkChanged", current.asMap())
    }

    private fun dispatchSnapshotIfChanged() {
        handler.post { emitSnapshotIfChanged() }
    }

    private fun startBrowse(browseId: String, timeoutMs: Int) {
        activeBrowse?.let { finishBrowse(it) }
        val context = appContext.reactContext
        if (context == null) {
            sendEvent("browseFinished", mapOf("browseId" to browseId))
            return
        }
        val manager = context.getSystemService(Context.NSD_SERVICE) as? NsdManager
        if (manager == null) {
            sendEvent("browseFinished", mapOf("browseId" to browseId))
            return
        }
        val sampled = snapshot()
        if (!sampled.connected || sampled.transport != "wifi" || sampled.networkId == null) {
            sendEvent("browseFinished", mapOf("browseId" to browseId))
            return
        }
        val timeout = Runnable {
            activeBrowse?.takeIf { it.id == browseId }?.let { finishBrowse(it) }
        }
        lateinit var browse: Browse
        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(serviceType: String) = Unit
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
                activeBrowse?.takeIf { it.id == browseId }?.let { finishBrowse(it) }
            }
            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) = Unit
            override fun onDiscoveryStopped(serviceType: String) = Unit
            override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                if (!isCurrent(browse)) return
                if (serviceInfo.serviceType.trimEnd('.').equals(SERVICE_TYPE.trimEnd('.'), ignoreCase = true) &&
                    browse.pending.none { it.serviceName == serviceInfo.serviceName }) {
                    browse.pending.addLast(serviceInfo)
                    resolveNext(browse)
                }
            }
            override fun onServiceLost(serviceInfo: NsdServiceInfo) = Unit
        }
        browse = Browse(browseId, sampled.networkId, manager, listener, timeout)
        activeBrowse = browse
        handler.postDelayed(timeout, timeoutMs.coerceIn(1, MAX_BROWSE_MS).toLong())
        try {
            manager.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
        } catch (_: RuntimeException) {
            finishBrowse(browse)
        }
    }

    private fun resolveNext(browse: Browse) {
        if (!isCurrent(browse) || browse.resolving || browse.pending.isEmpty()) return
        val item = browse.pending.removeFirst()
        browse.resolving = true
        try {
            @Suppress("DEPRECATION")
            browse.manager.resolveService(item, object : NsdManager.ResolveListener {
                override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                    if (!isCurrent(browse)) return
                    browse.resolving = false
                    resolveNext(browse)
                }
                override fun onServiceResolved(serviceInfo: NsdServiceInfo) {
                    if (!isCurrent(browse)) return
                    browse.resolving = false
                    val host = resolvedIpv4(serviceInfo)
                    val port = serviceInfo.port
                    val current = snapshot()
                    if (host != null && port in 1..65535 && current.networkId == browse.networkId && isOnCurrentSubnet(host, current)) {
                        sendEvent("serviceFound", mapOf(
                            "browseId" to browse.id,
                            "host" to host,
                            "port" to port,
                            "networkId" to browse.networkId,
                        ))
                    }
                    resolveNext(browse)
                }
            })
        } catch (_: RuntimeException) {
            browse.resolving = false
            resolveNext(browse)
        }
    }

    private fun resolvedIpv4(serviceInfo: NsdServiceInfo): String? {
        val addresses = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            serviceInfo.hostAddresses
        } else {
            @Suppress("DEPRECATION")
            listOfNotNull(serviceInfo.host)
        }
        return addresses.firstOrNull { it is Inet4Address }?.hostAddress
    }

    private fun isOnCurrentSubnet(host: String, current: Snapshot): Boolean {
        return NetworkSnapshotPolicy.isOnSubnet(host, current.ipv4, current.prefixLength)
    }

    private fun cancelBrowse(browseId: String) {
        activeBrowse?.takeIf { it.id == browseId }?.let { finishBrowse(it) }
    }

    private fun isCurrent(browse: Browse): Boolean = activeBrowse === browse && !browse.stopped

    private fun finishBrowse(browse: Browse, emit: Boolean = true) {
        if (browse.stopped) return
        browse.stopped = true
        handler.removeCallbacks(browse.timeout)
        if (activeBrowse === browse) activeBrowse = null
        browse.pending.clear()
        try {
            browse.manager.stopServiceDiscovery(browse.listener)
        } catch (_: RuntimeException) {
            Unit
        }
        if (emit) sendEvent("browseFinished", mapOf("browseId" to browse.id))
    }

    private companion object {
        const val SERVICE_TYPE = "_beta-remote._tcp."
        const val MAX_BROWSE_MS = 5_000
    }
}
