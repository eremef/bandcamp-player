package xyz.eremef.discoverymedia

import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import com.facebook.react.bridge.ReactContext
import com.facebook.react.uimanager.UIManagerHelper
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.lang.ref.WeakReference
import org.json.JSONObject

class DiscoveryMediaModule : Module() {
    private data class Observation(
        val tag: Int,
        val visit: String,
        val generation: Int,
        val document: String,
        val view: WeakReference<WebView>,
        var source: String? = null,
        var position: Double = 0.0,
        var emittedState: String? = null,
    )

    private val handler = Handler(Looper.getMainLooper())
    private var active: Observation? = null

    override fun definition() = ModuleDefinition {
        Name("DiscoveryMedia")
        Events("previewObservation")

        AsyncFunction("startObservation") { tag: Int, visit: String, generation: Int ->
            active = null
            val context = appContext.reactContext as? ReactContext
            val root = context?.let { runCatching { UIManagerHelper.getUIManagerForReactTag(it, tag)?.resolveView(tag) }.getOrNull() }
            val webView = findWebView(root)
            val document = webView?.url
            if (webView != null && document != null && isBandcamp(document)) {
                val observation = Observation(tag, visit, generation, document, WeakReference(webView))
                active = observation
                sample(observation)
            }
        }.runOnQueue(Queues.MAIN)

        AsyncFunction("stopObservation") { tag: Int ->
            if (active?.tag == tag) active = null
        }.runOnQueue(Queues.MAIN)

        AsyncFunction("stopPreview") { tag: Int, promise: Promise ->
            val observation = active?.takeIf { it.tag == tag }
            val webView = observation?.view?.get()
            if (observation == null || webView == null || webView.url != observation.document) {
                promise.resolve("unconfirmed")
            } else {
                var settled = false
                fun finish(result: String) {
                    if (!settled) {
                        settled = true
                        promise.resolve(result)
                    }
                }
                handler.postDelayed({ finish("unconfirmed") }, 1_000)
                webView.evaluateJavascript(STOP_SCRIPT) { result ->
                    finish(if (result == "true" && webView.url == observation.document) "stopped" else "unconfirmed")
                }
            }
        }.runOnQueue(Queues.MAIN)

        OnDestroy { handler.post { active = null } }
    }

    private fun sample(observation: Observation) {
        if (active !== observation) return
        val webView = observation.view.get() ?: return
        if (webView.url != observation.document || !webView.isAttachedToWindow) return
        if (webView.isShown && webView.windowVisibility == View.VISIBLE) {
            webView.evaluateJavascript(SAMPLE_SCRIPT) { result ->
                if (active === observation && webView.url == observation.document && webView.isShown) {
                    runCatching { JSONObject(result) }.getOrNull()?.let { emitSample(observation, it) }
                }
            }
        }
        handler.postDelayed({ sample(observation) }, 250)
    }

    private fun emitSample(observation: Observation, sample: JSONObject) {
        val source = sample.optString("source").takeIf { it.isNotEmpty() } ?: return
        val position = sample.optDouble("position")
        if (!position.isFinite() || position < 0) return
        val paused = sample.optBoolean("paused")
        val ended = sample.optBoolean("ended")
        val muted = sample.optBoolean("muted")
        val ambiguous = sample.optBoolean("ambiguous")
        val playing = !ambiguous && !paused && !ended && !muted && observation.source == source && position > observation.position + 0.02
        observation.source = source
        observation.position = position
        val mediaId = source.hashCode().toString()
        val state = "$mediaId:$playing:$muted:$paused:$ended"
        if (observation.emittedState == state) return
        observation.emittedState = state
        sendEvent("previewObservation", mapOf(
            "visitId" to observation.visit,
            "documentGeneration" to observation.generation,
            "mediaId" to mediaId,
            "playing" to playing,
            "muted" to muted,
            "paused" to paused,
            "ended" to ended,
            "position" to position,
        ))
    }

    private fun findWebView(view: View?): WebView? {
        if (view is WebView) return view
        if (view is ViewGroup) {
            for (index in 0 until view.childCount) {
                findWebView(view.getChildAt(index))?.let { return it }
            }
        }
        return null
    }

    private fun isBandcamp(value: String?): Boolean {
        val uri = value?.let(Uri::parse) ?: return false
        val host = uri.host?.lowercase() ?: return false
        return uri.scheme == "https" && (uri.port == -1 || uri.port == 443) && uri.userInfo == null &&
            (host == "bandcamp.com" || host.endsWith(".bandcamp.com"))
    }

    companion object {
        private val FIND_MEDIA = """
            if (location.protocol !== 'https:' || !/(^|\.)bandcamp\.com$/.test(location.hostname)) return null;
            const key = Symbol.for('beta-player.discovery.audio');
            if (!window[key]) {
                const captured = new Set();
                const original = HTMLMediaElement.prototype.play;
                HTMLMediaElement.prototype.play = function (...args) {
                    if (this instanceof HTMLAudioElement) {
                        captured.delete(this);
                        captured.add(this);
                        if (captured.size > 4) captured.delete(captured.values().next().value);
                    }
                    return Reflect.apply(original, this, args);
                };
                window[key] = captured;
            }
            const candidates = [...new Set([...document.querySelectorAll('audio'), ...window[key]])].filter(media => {
                try {
                    const source = new URL(media.currentSrc);
                    return source.protocol === 'https:' && /(^|\.)bcbits\.com${'$'}/.test(source.hostname)
                        && source.pathname.startsWith('/stream/');
                } catch { return false; }
            });
        """.trimIndent()

        private val SAMPLE_SCRIPT = """
            (() => {
                $FIND_MEDIA
                const media = candidates.find(item => !item.paused && !item.ended)
                    || candidates.find(item => item.currentTime > 0);
                const active = [...new Set([...document.querySelectorAll('audio,video'), ...window[key]])].filter(item =>
                    !item.paused && !item.ended && !item.muted && item.volume > 0);
                return media ? {
                    source: new URL(media.currentSrc).pathname,
                    position: media.currentTime,
                    muted: media.muted || media.volume === 0,
                    paused: media.paused,
                    ended: media.ended,
                    ambiguous: active.some(item => item !== media),
                } : null;
            })();
        """.trimIndent()

        private val STOP_SCRIPT = """
            (() => {
                $FIND_MEDIA
                if (!candidates.length) return false;
                for (const media of candidates) media.pause();
                return candidates.every(media => media.paused);
            })();
        """.trimIndent()
    }
}
