package xyz.eremef.pinnedwebsocket

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.net.InetAddress
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager
import java.util.concurrent.TimeUnit

class PinnedWebSocketModule : Module() {
    private var webSocket: WebSocket? = null
    private var client: OkHttpClient? = null
    private val socketLock = Any()
    @Volatile private var activeAttemptId: Long? = null
    @Volatile private var latestAttemptId: Long = 0
    private var connectivityManager: ConnectivityManager? = null

    override fun definition() = ModuleDefinition {
        Name("PinnedWebSocket")
        Events("onOpen", "onMessage", "onClose", "onError")

        AsyncFunction("connect") { url: String, caFingerprint: String?, attemptId: Long, networkId: String?, recovery: Boolean ->
            val previous = synchronized(socketLock) {
                if (attemptId <= latestAttemptId) return@AsyncFunction false
                latestAttemptId = attemptId
                activeAttemptId = attemptId
                val old = webSocket to client
                webSocket = null
                client = null
                old
            }
            val previousSocket = previous.first
            previousSocket?.close(1000, "Replaced")
            previous.second?.dispatcher?.cancelAll()

            val boundNetwork = if (recovery) {
                val expectedNetworkId = networkId?.takeIf { it.isNotBlank() } ?: return@AsyncFunction false
                currentWifiNetwork(expectedNetworkId) ?: return@AsyncFunction false
            } else null

            val builder = OkHttpClient.Builder()
                .retryOnConnectionFailure(false)
                .pingInterval(25, TimeUnit.SECONDS)

            if (boundNetwork != null) {
                builder.socketFactory(boundNetwork.socketFactory)
                builder.dns(object : Dns {
                    override fun lookup(hostname: String): List<InetAddress> = boundNetwork.getAllByName(hostname).toList()
                })
            }

            if (url.startsWith("wss://", ignoreCase = true)) {
                val fingerprint = caFingerprint?.replace(":", "")?.replace(" ", "")?.lowercase()
                    ?: throw IllegalArgumentException("A pinned desktop certificate is required for safe connections")
                if (!fingerprint.matches(Regex("[0-9a-f]{64}"))) {
                    throw IllegalArgumentException("The desktop certificate fingerprint is invalid")
                }
                val trustManager = createPinnedTrustManager(fingerprint)
                val sslContext = SSLContext.getInstance("TLS")
                sslContext.init(null, arrayOf<TrustManager>(trustManager), SecureRandom())
                builder.sslSocketFactory(sslContext.socketFactory, trustManager)
            } else if (!url.startsWith("ws://", ignoreCase = true)) {
                throw IllegalArgumentException("Unsupported remote connection protocol")
            }

            val nextClient = builder.build()
            val request = Request.Builder().url(url).build()
            if (recovery && currentWifiNetwork(networkId.orEmpty()) != boundNetwork) return@AsyncFunction false
            val nextSocket = nextClient.newWebSocket(request, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (activeAttemptId != attemptId) return
                    sendEvent("onOpen", mapOf("attemptId" to attemptId))
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (activeAttemptId != attemptId) return
                    sendEvent("onMessage", mapOf("attemptId" to attemptId, "data" to text))
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(code, reason)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    if (activeAttemptId != attemptId) return
                    sendEvent("onClose", mapOf("attemptId" to attemptId, "code" to code, "reason" to reason))
                }

                override fun onFailure(webSocket: WebSocket, error: Throwable, response: Response?) {
                    if (activeAttemptId != attemptId) return
                    val messages = generateSequence(error) { it.cause }.mapNotNull { it.message }.toList()
                    val pinMismatch = messages.any { it.contains("does not match the paired host", ignoreCase = true) }
                    val trustFailure = messages.any { it.contains("certificate", ignoreCase = true) || it.contains("TLS", ignoreCase = true) }
                    val message = if (pinMismatch) "The paired desktop certificate does not match." else "Remote connection failed."
                    val kind = if (pinMismatch) "trust-mismatch" else if (trustFailure) "trust-failure" else "transport"
                    sendEvent("onError", mapOf("attemptId" to attemptId, "message" to message, "kind" to kind))
                    sendEvent("onClose", mapOf("attemptId" to attemptId, "code" to 1006, "reason" to "Connection failed"))
                }
            })
            synchronized(socketLock) {
                if (activeAttemptId != attemptId) {
                    nextSocket.cancel()
                    nextClient.dispatcher.cancelAll()
                    return@AsyncFunction false
                }
                webSocket = nextSocket
                client = nextClient
            }
            true
        }

        Function("send") { data: String, attemptId: Long ->
            val current = synchronized(socketLock) { if (activeAttemptId == attemptId) webSocket else null }
            current?.send(data) ?: false
        }

        Function("close") { attemptId: Long ->
            val previous = synchronized(socketLock) {
                if (activeAttemptId != attemptId) return@Function
                activeAttemptId = null
                val old = webSocket to client
                webSocket = null
                client = null
                old
            }
            previous.first?.close(1000, "Client closed")
            previous.second?.dispatcher?.cancelAll()
        }

        OnCreate {
            connectivityManager = appContext.reactContext?.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        }

        OnDestroy {
            val previous = synchronized(socketLock) {
                activeAttemptId = null
                val old = webSocket to client
                webSocket = null
                client = null
                old
            }
            previous.first?.cancel()
            previous.second?.dispatcher?.cancelAll()
        }
    }

    private fun createPinnedTrustManager(expectedFingerprint: String): X509TrustManager {
        return object : X509TrustManager {
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

            override fun checkClientTrusted(chain: Array<out X509Certificate>, authType: String) {
                throw CertificateException("Client certificates are not accepted")
            }

            override fun checkServerTrusted(chain: Array<out X509Certificate>, authType: String) {
                if (chain.isEmpty()) throw CertificateException("The desktop sent no certificate")
                chain.forEach { it.checkValidity() }
                val pinnedIndex = chain.indexOfFirst { certificate ->
                    sha256(certificate.encoded) == expectedFingerprint
                }
                if (pinnedIndex < 0) throw CertificateException("The desktop certificate does not match the paired host")

                for (index in 0 until pinnedIndex) {
                    val child = chain[index]
                    val issuer = chain[index + 1]
                    if (child.issuerX500Principal != issuer.subjectX500Principal) {
                        throw CertificateException("The desktop certificate chain is invalid")
                    }
                    child.verify(issuer.publicKey)
                }

                val pinnedAuthority = chain[pinnedIndex]
                if (pinnedAuthority.basicConstraints < 0 || pinnedAuthority.keyUsage?.getOrNull(5) != true) {
                    throw CertificateException("The pinned desktop certificate is not a certificate authority")
                }
                val leaf = chain.first()
                if (leaf.basicConstraints >= 0 || leaf.extendedKeyUsage?.contains("1.3.6.1.5.5.7.3.1") != true) {
                    throw CertificateException("The desktop certificate is not valid for a remote server")
                }
                if (pinnedAuthority.subjectX500Principal == pinnedAuthority.issuerX500Principal) {
                    pinnedAuthority.verify(pinnedAuthority.publicKey)
                }
            }
        }
    }

    private fun sha256(data: ByteArray): String = MessageDigest.getInstance("SHA-256")
        .digest(data)
        .joinToString("") { byte -> "%02x".format(byte) }

    private fun currentWifiNetwork(expectedNetworkId: String): Network? {
        val manager = connectivityManager ?: return null
        val networks = try { manager.allNetworks.toList() } catch (_: RuntimeException) { return null }
        val wifiNetworks = networks.filter { network ->
            try {
                manager.getNetworkCapabilities(network)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true &&
                    manager.getLinkProperties(network) != null
            } catch (_: RuntimeException) {
                false
            }
        }
        val active = try { manager.activeNetwork } catch (_: RuntimeException) { null }
        val selected = wifiNetworks.firstOrNull { it == active } ?: wifiNetworks.singleOrNull()
        return selected?.takeIf { it.networkHandle.toString() == expectedNetworkId }
    }
}
