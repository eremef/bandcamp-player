import { WebContentsView, type BrowserWindow, type Rectangle } from 'electron';
import { randomUUID } from 'crypto';
import { BANDCAMP_DISCOVER_URL, isBandcampBrowseUrl } from '../../shared/discovery-url';
import type { DiscoveryPageTheme } from '../../shared/discovery-theme';
import { getBandcampAccountSession } from './bandcamp-session';

export interface DiscoveryBrowserState {
    url: string;
    committedUrl: string | null;
    canGoBack: boolean;
    canGoForward: boolean;
    isLoading: boolean;
    error: string | null;
}

interface MediaObservation {
    index: number;
    episodeId: string;
    source: string;
    paused: boolean;
    ended: boolean;
    muted: boolean;
    volume: number;
    currentTime: number;
    readyState: number;
}

interface PreviewAudioState {
    audible: boolean;
    viewId: string;
    episodeId?: string;
    ended?: boolean;
}

const MEDIA_OBSERVER_KEY = '__betaPlayerDiscoveryMedia';
const INSTALL_MEDIA_OBSERVER = `(() => {
    const key = '${MEDIA_OBSERVER_KEY}';
    if (window[key]) return;
    const media = new Map();
    let nextId = 1;
    const originalPlay = HTMLMediaElement.prototype.play;
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
        configurable: true,
        writable: true,
        value: function (...args) {
            let record = media.get(this);
            const source = this.currentSrc || this.src || '';
            if (!record) record = { id: nextId++, generation: 0, source, ended: false };
            else if (record.source !== source || record.ended) record = { ...record, generation: record.generation + 1, source, ended: false };
            media.set(this, record);
            return originalPlay.apply(this, args);
        },
    });
    Object.defineProperty(window, key, { configurable: false, enumerable: false, value: media });
})()`;
const READ_MEDIA_OBSERVATION = `(() => {
    const key = '${MEDIA_OBSERVER_KEY}';
    const media = window[key] ?? new Map();
    let nextId = 1;
    for (const item of media.keys()) nextId = Math.max(nextId, (media.get(item)?.id ?? 0) + 1);
    document.querySelectorAll('audio,video').forEach((item) => {
        if (!media.has(item)) media.set(item, { id: nextId++, generation: 0, source: item.currentSrc || item.src || '', ended: false });
    });
    return [...media.keys()].map((item, index) => {
        const record = media.get(item);
        if (item.ended) record.ended = true;
        return ({
        index,
        episodeId: String(record.id) + ':' + String(record.generation),
        source: item.currentSrc || item.src || '',
        paused: item.paused,
        ended: item.ended,
        muted: item.muted,
        volume: item.volume,
        currentTime: item.currentTime,
        readyState: item.readyState,
        });
    });
})()`;
const STOP_MEDIA = `(() => {
    const key = '${MEDIA_OBSERVER_KEY}';
    const records = window[key] ?? new Map();
    const media = new Set(records.keys());
    document.querySelectorAll('audio,video').forEach((item) => media.add(item));
    for (const item of media) { item.pause(); try { item.currentTime = 0; } catch {} const record = records.get(item); if (record) record.ended = true; }
    return media.size > 0 && [...media].every((item) => item.paused && (item.currentTime === 0 || !Number.isFinite(item.currentTime)));
})()`;

export class DiscoveryBrowserService {
    private readonly view: WebContentsView;
    private readonly viewId = randomUUID();
    private bounds: Rectangle = { x: 0, y: 0, width: 0, height: 0 };
    private currentUrl = BANDCAMP_DISCOVER_URL;
    private committedUrl: string | null = null;
    private pendingNavigationUrl: string | null = null;
    private pageTheme: DiscoveryPageTheme | null = null;
    private searchThemeCssKey: string | null = null;
    private searchThemeRevision = 0;
    private error: string | null = null;
    private documentGeneration = 0;
    private activeMediaEpisodes = new Set<string>();
    private monitorTimer: ReturnType<typeof setInterval> | null = null;
    private destroyed = false;
    private onState: (state: DiscoveryBrowserState) => void;
    private onPreviewAudio: (state: PreviewAudioState) => void;

    constructor(
        private readonly owner: BrowserWindow,
        onState: (state: DiscoveryBrowserState) => void,
        onPreviewAudio: (state: PreviewAudioState) => void,
        initialUrl = BANDCAMP_DISCOVER_URL,
    ) {
        this.onState = onState;
        this.onPreviewAudio = onPreviewAudio;
        const bandcampSession = getBandcampAccountSession();
        this.view = new WebContentsView({
            webPreferences: {
                session: bandcampSession,
                nodeIntegration: false,
                contextIsolation: true,
                sandbox: true,
                webSecurity: true,
                allowRunningInsecureContent: false,
                autoplayPolicy: 'user-gesture-required',
            },
        });
        this.owner.contentView.addChildView(this.view);
        this.view.setBounds(this.bounds);
        this.view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        this.view.webContents.on('will-navigate', (event, url) => {
            if (!isBandcampBrowseUrl(url)) {
                event.preventDefault();
                this.error = 'That destination is outside Bandcamp. Open it in your browser if you want to continue.';
                this.publish();
                return;
            }
            this.pendingNavigationUrl = url;
        });
        this.view.webContents.on('will-redirect', (event, url, _isInPlace, isMainFrame) => {
            if (!isMainFrame) return;
            if (!isBandcampBrowseUrl(url)) {
                event.preventDefault();
                this.error = 'Bandcamp redirected to an unsupported destination.';
                this.publish();
                return;
            }
            this.pendingNavigationUrl = url;
        });
        this.view.webContents.on('did-navigate', (_event, url) => {
            if (this.pendingNavigationUrl && url !== this.pendingNavigationUrl) return;
            this.pendingNavigationUrl = null;
            this.currentUrl = url;
            this.committedUrl = url;
            this.error = null;
            this.publish();
        });
        this.view.webContents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
            if (!isMainFrame) return;
            if (this.pendingNavigationUrl && url !== this.pendingNavigationUrl) return;
            this.pendingNavigationUrl = null;
            this.currentUrl = url;
            this.committedUrl = url;
            this.publish();
            if (this.isBandcampSearchUrl(url)) void this.applySearchTheme();
            else void this.clearSearchTheme();
        });
        this.view.webContents.on('did-start-loading', () => this.publish());
        this.view.webContents.on('did-stop-loading', () => this.publish());
        this.view.webContents.on('did-start-navigation', (_event, url, isInPlace, isMainFrame) => {
            if (!isMainFrame) return;
            if (this.pendingNavigationUrl && url !== this.pendingNavigationUrl) return;
            this.pendingNavigationUrl = url;
            if (!isInPlace) {
                this.documentGeneration += 1;
                this.endActiveMediaEpisodes();
                void this.clearSearchTheme();
            }
        });
        this.view.webContents.on('dom-ready', () => {
            void this.applySearchTheme();
        });
        this.view.webContents.on('did-finish-load', () => {
            void this.view.webContents.executeJavaScript(INSTALL_MEDIA_OBSERVER, true).catch(() => undefined);
        });
        this.view.webContents.on('did-fail-load', (_event, errorCode, _errorDescription, validatedURL, isMainFrame) => {
            if (!isMainFrame || errorCode === -3) return;
            if (this.pendingNavigationUrl && validatedURL !== this.pendingNavigationUrl) return;
            this.pendingNavigationUrl = null;
            if (isBandcampBrowseUrl(validatedURL)) this.currentUrl = validatedURL;
            this.error = 'Bandcamp could not load this page.';
            this.publish();
        });
        this.view.webContents.on('audio-state-changed', (event) => {
            if (!event.audible) this.onPreviewAudio({ audible: false, viewId: this.viewId });
            else void this.confirmPreviewPlayback();
        });
        this.view.webContents.on('media-started-playing', () => {
            this.publish();
            void this.confirmPreviewPlayback();
        });
        this.view.webContents.on('render-process-gone', () => {
            this.error = 'The Bandcamp view stopped unexpectedly. Reopen the last results address; its scroll position may be lost.';
            this.endActiveMediaEpisodes();
            this.publish();
        });
        void this.navigate(initialUrl);
    }

    get id(): string {
        return this.viewId;
    }

    async setTheme(theme: DiscoveryPageTheme): Promise<boolean> {
        if (this.destroyed || this.view.webContents.isDestroyed()) return false;
        this.pageTheme = theme;
        return this.applySearchTheme();
    }

    setBounds(bounds: Rectangle): void {
        if (this.destroyed || this.view.webContents.isDestroyed()) return;
        if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) || bounds.width < 0 || bounds.height < 0) return;
        const windowBounds = this.owner.getContentBounds();
        const x = Math.max(0, Math.min(windowBounds.width, Math.floor(bounds.x)));
        const y = Math.max(0, Math.min(windowBounds.height, Math.floor(bounds.y)));
        const width = Math.max(0, Math.min(windowBounds.width - x, Math.floor(bounds.width)));
        const height = Math.max(0, Math.min(windowBounds.height - y, Math.floor(bounds.height)));
        this.bounds = { x, y, width, height };
        this.view.setBounds(this.bounds);
    }

    navigate(url: unknown): boolean {
        if (this.destroyed || this.view.webContents.isDestroyed() || !isBandcampBrowseUrl(url)) return false;
        this.error = null;
        this.currentUrl = url;
        this.pendingNavigationUrl = url;
        void this.view.webContents.loadURL(url).catch(() => {
            if (this.destroyed || this.view.webContents.isDestroyed() || this.currentUrl !== url || this.error !== null) return;
            this.error = 'Bandcamp could not load this page.';
            this.publish();
        });
        this.publish();
        return true;
    }

    back(): void {
        if (this.destroyed || this.view.webContents.isDestroyed()) return;
        if (this.view.webContents.canGoBack()) this.view.webContents.goBack();
    }

    forward(): void {
        if (this.destroyed || this.view.webContents.isDestroyed()) return;
        if (this.view.webContents.canGoForward()) this.view.webContents.goForward();
    }

    reload(): void {
        if (this.destroyed || this.view.webContents.isDestroyed()) return;
        this.error = null;
        this.pendingNavigationUrl = this.currentUrl;
        this.view.webContents.reload();
    }

    async stopPreview(): Promise<boolean> {
        if (this.destroyed || this.view.webContents.isDestroyed()) return false;
        const stopped = await this.view.webContents.executeJavaScript(STOP_MEDIA, true).catch(() => false);
        if (!stopped) {
            this.destroy();
            return false;
        }
        for (let attempt = 0; attempt < 4; attempt += 1) {
            if (!this.view.webContents.isCurrentlyAudible()) {
                this.endActiveMediaEpisodes();
                return true;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        this.destroy();
        return false;
    }

    destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;
        this.onPreviewAudio({ audible: false, viewId: this.viewId });
        this.endActiveMediaEpisodes();
        if (!this.owner.isDestroyed()) this.owner.contentView.removeChildView(this.view);
        if (!this.view.webContents.isDestroyed()) this.view.webContents.close();
    }

    private publish(): void {
        if (this.destroyed || this.view.webContents.isDestroyed()) return;
        const url = this.view.webContents.getURL();
        if (isBandcampBrowseUrl(url)) this.currentUrl = url;
        this.onState({
            url: this.currentUrl,
            committedUrl: this.committedUrl,
            canGoBack: this.view.webContents.canGoBack(),
            canGoForward: this.view.webContents.canGoForward(),
            isLoading: this.view.webContents.isLoading(),
            error: this.error,
        });
    }

    private isBandcampSearchUrl(value: string): boolean {
        try {
            const url = new URL(value);
            return ['bandcamp.com', 'www.bandcamp.com'].includes(url.hostname.toLowerCase()) && url.pathname.replace(/\/$/u, '') === '/search';
        } catch {
            return false;
        }
    }

    private async clearSearchTheme(): Promise<void> {
        this.searchThemeRevision += 1;
        const key = this.searchThemeCssKey;
        this.searchThemeCssKey = null;
        if (key && !this.view.webContents.isDestroyed()) {
            await this.view.webContents.removeInsertedCSS(key).catch(() => undefined);
        }
    }

    private async applySearchTheme(): Promise<boolean> {
        const revision = ++this.searchThemeRevision;
        const previousKey = this.searchThemeCssKey;
        this.searchThemeCssKey = null;
        if (previousKey && !this.view.webContents.isDestroyed()) {
            await this.view.webContents.removeInsertedCSS(previousKey).catch(() => undefined);
        }
        if (revision !== this.searchThemeRevision || this.destroyed || this.view.webContents.isDestroyed()) return false;
        if (!this.pageTheme || !this.isBandcampSearchUrl(this.view.webContents.getURL())) return true;

        const key = await this.view.webContents.insertCSS(this.getSearchThemeCss(this.pageTheme)).catch(() => null);
        if (!key) return false;
        if (revision !== this.searchThemeRevision || this.destroyed || this.view.webContents.isDestroyed()) {
            await this.view.webContents.removeInsertedCSS(key).catch(() => undefined);
            return false;
        }
        this.searchThemeCssKey = key;
        return true;
    }

    private getSearchThemeCss(theme: DiscoveryPageTheme): string {
        return `
:root {
    color-scheme: ${theme.colorScheme} !important;
    --beta-search-background: ${theme.background};
    --beta-search-surface: ${theme.surface};
    --beta-search-surface-raised: ${theme.surfaceRaised};
    --beta-search-text: ${theme.text};
    --beta-search-muted-text: ${theme.mutedText};
    --beta-search-link: ${theme.link};
    --beta-search-accent: ${theme.accent};
    --beta-search-accent-hover: ${theme.accentHover};
    --beta-search-text-on-accent: ${theme.textOnAccent};
    --beta-search-border: ${theme.border};
    --beta-search-border-subtle: ${theme.borderSubtle};
    --beta-search-border-strong: ${theme.borderStrong};
}

html,
body,
#propOpenWrapper,
#centerWrapper,
#pgBd,
#content,
.search {
    color-scheme: ${theme.colorScheme} !important;
    color: var(--beta-search-text) !important;
    background-color: var(--beta-search-background) !important;
}

.menu-bar-wrapper {
    color: var(--beta-search-text) !important;
    background-color: var(--beta-search-surface) !important;
    border-color: var(--beta-search-border) !important;
}

menu-bar {
    color-scheme: ${theme.colorScheme} !important;
    --page-background-color: var(--beta-search-surface) !important;
    --page-text-color: var(--beta-search-text) !important;
    --page-text-color-secondary: var(--beta-search-muted-text) !important;
    --default-background-color: var(--beta-search-surface) !important;
    --default-foreground-color: var(--beta-search-text) !important;
    --menubar-background-color: var(--beta-search-surface) !important;
    --menubar-search-input-background-color: var(--beta-search-surface-raised) !important;
    --menubar-border-color: var(--beta-search-border) !important;
    --border-color: var(--beta-search-border) !important;
    --border-color-strong: var(--beta-search-border-strong) !important;
    --border-color-subtle: var(--beta-search-border-subtle) !important;
    --bc-link-color: var(--beta-search-link) !important;
    --input-background-color: var(--beta-search-surface-raised) !important;
    --g-button-background-color: var(--beta-search-surface-raised) !important;
    --g-button-text-color: var(--beta-search-text) !important;
    --g-chip-selected-background-color: var(--beta-search-accent) !important;
    --g-chip-selected-text-color: var(--beta-search-text-on-accent) !important;
    --g-chip-background-color: var(--beta-search-surface-raised) !important;
    --g-chip-text-color: var(--beta-search-text) !important;
    --g-chip-border-color: var(--beta-search-border) !important;
}

#searchwidget .searchbox {
    color: var(--beta-search-text) !important;
    background-color: var(--beta-search-surface-raised) !important;
    border-color: var(--beta-search-border-strong) !important;
}

#searchwidget .searchbox::placeholder {
    color: var(--beta-search-muted-text) !important;
}

#searchwidget .searchbutton {
    color: var(--beta-search-text-on-accent) !important;
    background-color: var(--beta-search-accent) !important;
    border-color: var(--beta-search-accent) !important;
}

#search-filters {
    border-color: var(--beta-search-border) !important;
}

#search-filters .filter-link {
    color: var(--beta-search-muted-text) !important;
}

#search-filters .filter-link--active {
    color: var(--beta-search-text) !important;
    border-color: var(--beta-search-accent) !important;
}

#centerWrapper a {
    color: var(--beta-search-link) !important;
}

#centerWrapper a:hover {
    color: var(--beta-search-accent-hover) !important;
}

.searchresult {
    border-color: var(--beta-search-border-subtle) !important;
}

.searchresult .result-info,
.searchresult .itemtype,
.searchresult .genre,
.searchresult .tags,
.rightcol {
    color: var(--beta-search-muted-text) !important;
}
`;
    }

    private async confirmPreviewPlayback(): Promise<void> {
        if (this.bounds.width <= 0 || this.bounds.height <= 0 || this.view.webContents.isDestroyed()) return;
        const documentGeneration = this.documentGeneration;
        const readObservations = async (): Promise<MediaObservation[]> => {
            try {
                const result: unknown = await this.view.webContents.executeJavaScript(READ_MEDIA_OBSERVATION, true);
                return Array.isArray(result) ? result as MediaObservation[] : [];
            } catch {
                return [];
            }
        };
        let previous = await readObservations();
        for (let attempt = 0; attempt < 8; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 200));
            if (this.view.webContents.isDestroyed() || this.bounds.width <= 0 || this.bounds.height <= 0 || documentGeneration !== this.documentGeneration) return;
            const current = await readObservations();
            const advancedBandcampMedia = current.find((item) => {
                let approvedMediaHost = false;
                try {
                    const mediaHost = new URL(item.source).hostname.toLowerCase();
                    approvedMediaHost = mediaHost === 'bcbits.com' || mediaHost.endsWith('.bcbits.com');
                } catch {
                    approvedMediaHost = false;
                }
                const prior = previous.find((entry) => entry.index === item.index);
                return approvedMediaHost && item.paused === false && item.ended === false && item.muted === false && typeof item.volume === 'number' && item.volume > 0 && typeof item.readyState === 'number' && item.readyState >= 2 && typeof item.currentTime === 'number' && typeof prior?.currentTime === 'number' && item.currentTime > prior.currentTime + 0.04;
            });
            const hasAmbiguousMedia = advancedBandcampMedia && current.some((item) =>
                item.episodeId !== advancedBandcampMedia.episodeId && item.paused === false && item.ended === false &&
                item.muted === false && typeof item.volume === 'number' && item.volume > 0,
            );
            if (advancedBandcampMedia && !hasAmbiguousMedia && this.view.webContents.isCurrentlyAudible()) {
                const isNewEpisode = !this.activeMediaEpisodes.has(advancedBandcampMedia.episodeId);
                this.activeMediaEpisodes.add(advancedBandcampMedia.episodeId);
                if (isNewEpisode) this.onPreviewAudio({ audible: true, episodeId: advancedBandcampMedia.episodeId, viewId: this.viewId });
                this.startMediaMonitor(documentGeneration);
                return;
            }
            previous = current;
        }
    }

    private startMediaMonitor(documentGeneration: number): void {
        if (this.monitorTimer || this.view.webContents.isDestroyed()) return;
        this.monitorTimer = setInterval(() => {
            if (this.view.webContents.isDestroyed() || documentGeneration !== this.documentGeneration) {
                this.endActiveMediaEpisodes();
                return;
            }
            void this.view.webContents.executeJavaScript(READ_MEDIA_OBSERVATION, true).then((value: unknown) => {
                if (!Array.isArray(value)) return;
                const observations = value as MediaObservation[];
                for (const episodeId of [...this.activeMediaEpisodes]) {
                    const media = observations.find((item) => item.episodeId === episodeId);
                    if (media?.ended) this.endMediaEpisode(episodeId);
                }
            }).catch(() => undefined);
        }, 400);
    }

    private endMediaEpisode(episodeId: string): void {
        if (!this.activeMediaEpisodes.delete(episodeId)) return;
        this.onPreviewAudio({ audible: false, ended: true, episodeId, viewId: this.viewId });
        if (this.activeMediaEpisodes.size === 0 && this.monitorTimer) {
            clearInterval(this.monitorTimer);
            this.monitorTimer = null;
        }
    }

    private endActiveMediaEpisodes(): void {
        for (const episodeId of [...this.activeMediaEpisodes]) this.endMediaEpisode(episodeId);
        if (this.monitorTimer) clearInterval(this.monitorTimer);
        this.monitorTimer = null;
    }
}
