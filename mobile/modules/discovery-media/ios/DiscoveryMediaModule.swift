import ExpoModulesCore
import UIKit
import WebKit

public final class DiscoveryMediaModule: Module {
    private final class Observation {
        let tag: Int
        let visit: String
        let generation: Int
        let document: URL
        weak var view: WKWebView?
        var source: String?
        var position: Double = 0
        var emittedState: String?

        init(tag: Int, visit: String, generation: Int, document: URL, view: WKWebView) {
            self.tag = tag
            self.visit = visit
            self.generation = generation
            self.document = document
            self.view = view
        }
    }

    @MainActor private var active: Observation?

    public func definition() -> ModuleDefinition {
        Name("DiscoveryMedia")
        Events("previewObservation")

        AsyncFunction("startObservation") { (tag: Int, visit: String, generation: Int, promise: Promise) in
            Task { @MainActor in
                self.active = nil
                if let root = self.appContext?.findView(withTag: tag, ofType: UIView.self),
                   let view = self.findWebView(root), let url = view.url, self.isBandcamp(url) {
                    let observation = Observation(tag: tag, visit: visit, generation: generation, document: url, view: view)
                    self.active = observation
                    self.sample(observation)
                }
                promise.resolve(nil)
            }
        }

        AsyncFunction("stopObservation") { (tag: Int, promise: Promise) in
            Task { @MainActor in
                if self.active?.tag == tag { self.active = nil }
                promise.resolve(nil)
            }
        }

        AsyncFunction("stopPreview") { (tag: Int, promise: Promise) in
            Task { @MainActor in
                guard let observation = self.active, observation.tag == tag,
                      let view = observation.view, view.url == observation.document else {
                    promise.resolve("unconfirmed")
                    return
                }
                var settled = false
                let finish: @MainActor (String) -> Void = { result in
                    guard !settled else { return }
                    settled = true
                    promise.resolve(result)
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) { finish("unconfirmed") }
                await view.pauseAllMediaPlayback()
                let state = await view.requestMediaPlaybackState()
                let stopped = view.url == observation.document && (state == .paused || state == .none)
                finish(stopped ? "stopped" : "unconfirmed")
            }
        }

        OnDestroy {
            Task { @MainActor in self.active = nil }
        }
    }

    @MainActor private func sample(_ observation: Observation) {
        guard active === observation, let view = observation.view, view.url == observation.document,
              view.window != nil else { return }
        Task { @MainActor [weak self, weak view] in
            guard let self, let view else { return }
            if !view.isHidden {
                let state = await view.requestMediaPlaybackState()
                if let sample = (try? await view.evaluateJavaScript(Self.sampleScript, contentWorld: .page)) as? [String: Any],
                   self.active === observation, view.url == observation.document, view.window != nil, !view.isHidden {
                    self.emitSample(observation, sample, nativePlaying: state == .playing)
                }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self, weak observation] in
                if let observation { self?.sample(observation) }
            }
        }
    }

    @MainActor private func emitSample(_ observation: Observation, _ sample: [String: Any], nativePlaying: Bool) {
        guard let source = sample["source"] as? String, let position = sample["position"] as? Double,
              position.isFinite, position >= 0 else { return }
        let paused = sample["paused"] as? Bool ?? false
        let ended = sample["ended"] as? Bool ?? false
        let muted = sample["muted"] as? Bool ?? false
        let ambiguous = sample["ambiguous"] as? Bool ?? false
        let playing = nativePlaying && !ambiguous && !paused && !ended && !muted && observation.source == source
            && position > observation.position + 0.02
        observation.source = source
        observation.position = position
        let mediaId = String(source.hashValue)
        let state = "\(mediaId):\(playing):\(muted):\(paused):\(ended)"
        guard observation.emittedState != state else { return }
        observation.emittedState = state
        sendEvent("previewObservation", [
            "visitId": observation.visit,
            "documentGeneration": observation.generation,
            "mediaId": mediaId,
            "playing": playing,
            "muted": muted,
            "paused": paused,
            "ended": ended,
            "position": position,
        ])
    }

    @MainActor private func findWebView(_ root: UIView) -> WKWebView? {
        if let view = root as? WKWebView { return view }
        for child in root.subviews {
            if let view = findWebView(child) { return view }
        }
        return nil
    }

    private func isBandcamp(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased() else { return false }
        return url.scheme == "https" && (url.port == nil || url.port == 443) && url.user == nil && url.password == nil
            && (host == "bandcamp.com" || host.hasSuffix(".bandcamp.com"))
    }

    private static let sampleScript = #"""
        (() => {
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
                    return source.protocol === 'https:' && /(^|\.)bcbits\.com$/.test(source.hostname)
                        && source.pathname.startsWith('/stream/');
                } catch { return false; }
            });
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
        """#
}
