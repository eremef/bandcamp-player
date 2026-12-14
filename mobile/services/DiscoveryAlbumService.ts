import type {
    DiscoveryAlbumAction,
    DiscoveryAlbumActionError,
    DiscoveryAlbumActionReply,
    DiscoveryAlbumActionResult,
    DiscoveryAlbumError,
    DiscoveryAlbumReply,
    DiscoveryAlbumResult,
} from '@shared/discovery-album';
import { DISCOVERY_ALBUM_CAPABILITY, DISCOVERY_ALBUM_TIMEOUT_MS } from '@shared/discovery-album';
import { normalizeBandcampAlbumUrl } from '@shared/discovery-url';
import { useStore } from '../store';
import { mobileScraperService } from './MobileScraperService';
import { webSocketService } from './WebSocketService';
import type { Album } from '@shared/types';

interface Pending<T> {
    connectionGeneration: number;
    resolve: (value: T) => void;
    timeout: ReturnType<typeof setTimeout>;
}

function makeRequestId(): string {
    return `discovery-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
}

function isAlbumReply(value: unknown): value is DiscoveryAlbumReply {
    if (!value || typeof value !== 'object') return false;
    const reply = value as Record<string, unknown>;
    if (typeof reply.requestId !== 'string') return false;
    if (reply.status === 'error') {
        return ['invalid-url', 'unavailable', 'load-failed', 'timed-out'].includes(String(reply.code));
    }
    if (reply.status !== 'ok' || !reply.album || typeof reply.album !== 'object') return false;
    const album = reply.album as Record<string, unknown>;
    return typeof album.id === 'string' && typeof album.title === 'string' && typeof album.artist === 'string' &&
        Array.isArray(album.tracks) && typeof album.trackCount === 'number' && typeof album.bandcampUrl === 'string';
}

function isActionReply(value: unknown): value is DiscoveryAlbumActionReply {
    if (!value || typeof value !== 'object') return false;
    const reply = value as Record<string, unknown>;
    return typeof reply.requestId === 'string' && (reply.status === 'ok' || (reply.status === 'error' && typeof reply.code === 'string'));
}

export class DiscoveryAlbumService {
    private details = new Map<string, Pending<DiscoveryAlbumResult>>();
    private actions = new Map<string, Pending<DiscoveryAlbumActionResult>>();
    private standaloneAttempt: AbortController | null = null;

    constructor() {
        webSocketService.on('discovery-album-details', (payload) => this.handleDetails(payload));
        webSocketService.on('discovery-album-action-result', (payload) => this.handleAction(payload));
        webSocketService.on('connection-status', (status) => {
            if (status !== 'connected') this.failAll('disconnected');
        });
        webSocketService.on('capabilities', (payload) => {
            if (!Array.isArray(payload?.capabilities) || !payload.capabilities.includes(DISCOVERY_ALBUM_CAPABILITY)) {
                this.failAll('unsupported-desktop');
            }
        });
    }

    async open(albumUrl: string): Promise<DiscoveryAlbumResult> {
        const normalizedUrl = normalizeBandcampAlbumUrl(albumUrl);
        if (!normalizedUrl) return { status: 'error', code: 'invalid-url' };

        const state = useStore.getState();
        if (state.mode === 'remote') {
            this.cancelStandaloneAttempt();
            if (state.connectionStatus !== 'connected' || !webSocketService.isConnected()) {
                return { status: 'error', code: 'disconnected' };
            }
            if (!webSocketService.hasCapability(DISCOVERY_ALBUM_CAPABILITY)) {
                return { status: 'error', code: 'unsupported-desktop' };
            }
            return this.requestDetails(normalizedUrl);
        }

        this.cancelStandaloneAttempt();
        const controller = new AbortController();
        const deadlineAt = Date.now() + DISCOVERY_ALBUM_TIMEOUT_MS;
        this.standaloneAttempt = controller;
        try {
            const album = await mobileScraperService.getDiscoveryAlbumDetails(normalizedUrl, { signal: controller.signal, deadlineAt });
            if (controller.signal.aborted) return { status: 'error', code: Date.now() >= deadlineAt ? 'timed-out' : 'load-failed' };
            if (!album) return { status: 'error', code: Date.now() >= deadlineAt ? 'timed-out' : 'unavailable' };
            const canonicalUrl = normalizeBandcampAlbumUrl(album.bandcampUrl);
            if (!canonicalUrl) return { status: 'error', code: 'load-failed' };
            const owned = useStore.getState().collection?.items.find((item) =>
                item.type === 'album' && (item.album?.id === album.id || item.id === album.id));
            const trustedAlbum = owned?.album;
            const current = useStore.getState();
            const tracks = trustedAlbum?.tracks || [];
            const playable = Boolean(trustedAlbum && tracks.length > 0 && tracks.some((track) =>
                Boolean(track.streamUrl) || current.cachedTrackIds.has(track.id)));
            return {
                status: 'ok',
                album: { ...album, bandcampUrl: canonicalUrl, ...(playable && trustedAlbum ? { tracks: trustedAlbum.tracks, trackCount: trustedAlbum.trackCount } : {}) },
                eligibility: playable ? 'native-playable' : 'metadata-only',
            };
        } catch {
            return { status: 'error', code: controller.signal.aborted && Date.now() >= deadlineAt ? 'timed-out' : 'load-failed' };
        } finally {
            if (this.standaloneAttempt === controller) this.standaloneAttempt = null;
        }
    }

    applyAction(albumUrl: string, action: DiscoveryAlbumAction, album?: Album): Promise<DiscoveryAlbumActionResult> {
        const normalizedUrl = normalizeBandcampAlbumUrl(albumUrl);
        if (!normalizedUrl) return Promise.resolve({ status: 'error', code: 'invalid-url' });
        if (useStore.getState().mode === 'standalone') return Promise.resolve(this.applyStandaloneAction(normalizedUrl, action, album));
        if (!webSocketService.isConnected()) return Promise.resolve({ status: 'error', code: 'disconnected' });
        if (!webSocketService.hasCapability(DISCOVERY_ALBUM_CAPABILITY)) {
            return Promise.resolve({ status: 'error', code: 'unsupported-desktop' });
        }
        const requestId = makeRequestId();
        const connectionGeneration = webSocketService.getConnectionGeneration();
        return new Promise((resolve) => {
            const timeout = setTimeout(() => {
                this.actions.delete(requestId);
                webSocketService.send('get-state');
                resolve({ status: 'error', code: 'timed-out' });
            }, DISCOVERY_ALBUM_TIMEOUT_MS);
            this.actions.set(requestId, { connectionGeneration, resolve, timeout });
            webSocketService.send('apply-discovery-album-action', { requestId, albumUrl: normalizedUrl, action });
        });
    }

    private applyStandaloneAction(albumUrl: string, action: DiscoveryAlbumAction, album?: Album): DiscoveryAlbumActionResult {
        const state = useStore.getState();
        const collectionItem = state.collection?.items.find((item) =>
            item.type === 'album' && (normalizeBandcampAlbumUrl(item.album?.bandcampUrl) === albumUrl || Boolean(album && item.album?.id === album.id)));
        const ownedAlbum = collectionItem?.album;
        if (!ownedAlbum || !ownedAlbum.tracks?.length) return { status: 'error', code: 'not-eligible' };
        const tracks = state.offlineMode
            ? ownedAlbum.tracks.filter((track) => state.cachedTrackIds.has(track.id))
            : ownedAlbum.tracks.filter((track) => Boolean(track.streamUrl) || state.cachedTrackIds.has(track.id));
        if (!tracks.length) return { status: 'error', code: 'not-eligible' };
        const playableAlbum = { ...ownedAlbum, bandcampUrl: albumUrl, tracks, trackCount: tracks.length };
        if (action === 'play-album') void state.playAlbum(albumUrl, playableAlbum);
        else state.addAlbumToQueue(albumUrl, action === 'play-next', tracks, ownedAlbum.artist);
        return { status: 'ok' };
    }

    cancelAll(): void {
        this.cancelStandaloneAttempt();
        this.failAll('disconnected');
    }

    private cancelStandaloneAttempt(): void {
        this.standaloneAttempt?.abort();
        this.standaloneAttempt = null;
    }

    private requestDetails(albumUrl: string): Promise<DiscoveryAlbumResult> {
        const requestId = makeRequestId();
        const connectionGeneration = webSocketService.getConnectionGeneration();
        return new Promise((resolve) => {
            const timeout = setTimeout(() => {
                this.details.delete(requestId);
                resolve({ status: 'error', code: 'timed-out' });
            }, DISCOVERY_ALBUM_TIMEOUT_MS);
            this.details.set(requestId, { connectionGeneration, resolve, timeout });
            webSocketService.send('get-discovery-album', { requestId, albumUrl });
        });
    }

    private handleDetails(payload: unknown): void {
        if (!payload || typeof payload !== 'object' || typeof (payload as Record<string, unknown>).requestId !== 'string') return;
        const requestId = (payload as Record<string, unknown>).requestId as string;
        const pending = this.details.get(requestId);
        if (!pending) return;
        if (pending.connectionGeneration !== webSocketService.getConnectionGeneration()) {
            this.settleDetails(requestId, { status: 'error', code: 'disconnected' });
            return;
        }
        if (!isAlbumReply(payload)) {
            this.settleDetails(requestId, { status: 'error', code: 'load-failed' });
            return;
        }
        if (payload.status === 'error') {
            this.settleDetails(requestId, payload);
            return;
        }
        const canonicalUrl = normalizeBandcampAlbumUrl(payload.album.bandcampUrl);
        if (!canonicalUrl) {
            this.settleDetails(requestId, { status: 'error', code: 'load-failed' });
            return;
        }
        this.settleDetails(requestId, {
            status: 'ok',
            album: { ...payload.album, bandcampUrl: canonicalUrl },
            eligibility: payload.eligibility === 'native-playable' ? 'native-playable' : 'metadata-only',
        });
    }

    private handleAction(payload: unknown): void {
        if (!payload || typeof payload !== 'object' || typeof (payload as Record<string, unknown>).requestId !== 'string') return;
        const requestId = (payload as Record<string, unknown>).requestId as string;
        const pending = this.actions.get(requestId);
        if (!pending) return;
        if (pending.connectionGeneration !== webSocketService.getConnectionGeneration()) {
            this.settleAction(requestId, { status: 'error', code: 'disconnected' });
            return;
        }
        if (!isActionReply(payload)) {
            this.settleAction(requestId, { status: 'error', code: 'load-failed' });
            return;
        }
        if (payload.status === 'ok') this.settleAction(requestId, { status: 'ok' });
        else this.settleAction(requestId, { status: 'error', code: payload.code as DiscoveryAlbumActionError });
    }

    private settleDetails(requestId: string, result: DiscoveryAlbumResult): void {
        const pending = this.details.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timeout);
        this.details.delete(requestId);
        pending.resolve(result);
    }

    private settleAction(requestId: string, result: DiscoveryAlbumActionResult): void {
        const pending = this.actions.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timeout);
        this.actions.delete(requestId);
        pending.resolve(result);
    }

    private failAll(code: Extract<DiscoveryAlbumError, 'disconnected' | 'unsupported-desktop'>): void {
        for (const [requestId] of this.details) this.settleDetails(requestId, { status: 'error', code });
        for (const [requestId] of this.actions) this.settleAction(requestId, { status: 'error', code });
    }
}

export const discoveryAlbumService = new DiscoveryAlbumService();
