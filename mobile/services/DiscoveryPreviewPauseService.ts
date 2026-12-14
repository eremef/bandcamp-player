import type { DiscoveryPreviewGrant, DiscoveryPreviewOutcome, DiscoveryPreviewReply } from '@shared/discovery-preview';
import { classifyDiscoveryPreviewObservation, DISCOVERY_PREVIEW_CAPABILITY, DISCOVERY_PREVIEW_TIMEOUT_MS, getDiscoveryPreviewEpisodeKey } from '@shared/discovery-preview';
import { useStore } from '../store';
import type { DiscoveryPreviewObservation } from '../modules/discovery-media';
import DiscoveryMedia from '../modules/discovery-media';
import { mobilePlayerService } from './MobilePlayerService';
import { webSocketService } from './WebSocketService';

interface PendingAttempt {
    episodeKey: string;
    connectionGeneration: number;
    startedAt: number;
    trackId: string;
    expectedRevision: number;
    stage: 'prepare' | 'commit';
    resolve: (outcome: DiscoveryPreviewOutcome) => void;
    timeout: ReturnType<typeof setTimeout>;
}

function makeRequestId(): string {
    return `preview-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function isOutcome(value: unknown): value is DiscoveryPreviewOutcome {
    return value === 'paused' || value === 'already-idle' || value === 'changed' || value === 'unconfirmed';
}

export class DiscoveryPreviewPauseService {
    private active = false;
    private activeEpisodeKey: string | null = null;
    private handledEpisodeKeys = new Set<string>();
    private pending = new Map<string, PendingAttempt>();

    constructor() {
        webSocketService.on('discovery-preview-pause-grant', (payload) => this.handleGrant(payload));
        webSocketService.on('discovery-preview-pause-result', (payload) => this.handleResult(payload));
        webSocketService.on('connection-status', (status) => {
            if (status !== 'connected') this.finishAll('unconfirmed');
        });
        webSocketService.on('capabilities', (payload) => {
            if (!Array.isArray(payload?.capabilities) || !payload.capabilities.includes(DISCOVERY_PREVIEW_CAPABILITY)) {
                this.finishAll('unconfirmed');
            }
        });
    }

    setActive(active: boolean): void {
        this.active = active;
        if (!active) {
            this.activeEpisodeKey = null;
            this.finishAll('unconfirmed');
            return;
        }
    }

    async observe(observation: DiscoveryPreviewObservation): Promise<DiscoveryPreviewOutcome | null> {
        if (!this.active) return null;
        const transition = classifyDiscoveryPreviewObservation(observation);
        if (transition === 'inactive') return null;
        const episodeKey = getDiscoveryPreviewEpisodeKey(observation);
        if (transition === 'boundary') {
            this.handledEpisodeKeys.delete(episodeKey);
            if (this.activeEpisodeKey === episodeKey) this.activeEpisodeKey = null;
            return null;
        }
        if (this.handledEpisodeKeys.has(episodeKey)) return null;

        this.activeEpisodeKey = episodeKey;
        this.handledEpisodeKeys.add(episodeKey);
        if (this.handledEpisodeKeys.size > 256) this.handledEpisodeKeys.clear();
        this.cancelSuperseded(episodeKey);
        const state = useStore.getState();
        if (!state.currentTrack) return 'already-idle';
        if (state.mode === 'standalone') return mobilePlayerService.pauseForDiscoveryPreview(state.currentTrack.id);
        if (!state.isPlaying) return 'already-idle';
        return this.pausePaired(episodeKey, state.currentTrack.id, state.discoveryPlaybackRevision);
    }

    stopPreview(webViewTag: number): Promise<'stopped' | 'unconfirmed'> {
        if (!DiscoveryMedia) return Promise.resolve('unconfirmed');
        return DiscoveryMedia.stopPreview(webViewTag).catch(() => 'unconfirmed');
    }

    private pausePaired(episodeKey: string, trackId: string, revision: number | undefined): Promise<DiscoveryPreviewOutcome> {
        if (!webSocketService.isConnected() || !webSocketService.hasCapability(DISCOVERY_PREVIEW_CAPABILITY) ||
            !Number.isSafeInteger(revision) || (revision as number) < 0) return Promise.resolve('unconfirmed');
        const requestId = makeRequestId();
        const connectionGeneration = webSocketService.getConnectionGeneration();
        const startedAt = performance.now();
        return new Promise((resolve) => {
            const timeout = setTimeout(() => {
                this.pending.delete(requestId);
                webSocketService.send('get-state');
                resolve('unconfirmed');
            }, DISCOVERY_PREVIEW_TIMEOUT_MS);
            this.pending.set(requestId, {
                episodeKey,
                connectionGeneration,
                startedAt,
                trackId,
                expectedRevision: revision as number,
                stage: 'prepare',
                resolve,
                timeout,
            });
            webSocketService.send('prepare-discovery-preview-pause', {
                requestId,
                expectedTrackId: trackId,
                expectedRevision: revision,
            });
        });
    }

    private handleGrant(value: unknown): void {
        if (!value || typeof value !== 'object') return;
        const grant = value as DiscoveryPreviewGrant;
        if (typeof grant.requestId !== 'string') return;
        const pending = this.pending.get(grant.requestId);
        if (!pending || pending.stage !== 'prepare') return;
        const playerState = useStore.getState();
        if (!this.active || pending.connectionGeneration !== webSocketService.getConnectionGeneration() ||
            this.activeEpisodeKey !== pending.episodeKey || typeof grant.grantId !== 'string') {
            this.finish(grant.requestId, 'changed');
            return;
        }
        if (playerState.currentTrack?.id !== pending.trackId || playerState.discoveryPlaybackRevision !== pending.expectedRevision || !playerState.isPlaying) {
            this.finish(grant.requestId, 'changed');
            return;
        }
        const remainingMs = Math.min(3_000, Math.floor(DISCOVERY_PREVIEW_TIMEOUT_MS - (performance.now() - pending.startedAt)));
        if (remainingMs <= 0) {
            this.finish(grant.requestId, 'unconfirmed');
            return;
        }
        pending.stage = 'commit';
        webSocketService.send('pause-for-discovery-preview', {
            requestId: grant.requestId,
            grantId: grant.grantId,
            remainingMs,
        });
    }

    private handleResult(value: unknown): void {
        if (!value || typeof value !== 'object') return;
        const reply = value as DiscoveryPreviewReply;
        if (typeof reply.requestId !== 'string' || !this.pending.has(reply.requestId)) return;
        const pending = this.pending.get(reply.requestId);
        if (!pending || pending.connectionGeneration !== webSocketService.getConnectionGeneration()) {
            this.finish(reply.requestId, 'unconfirmed');
            return;
        }
        this.finish(reply.requestId, isOutcome(reply.outcome) ? reply.outcome : 'unconfirmed');
    }

    private cancelSuperseded(activeEpisodeKey: string): void {
        for (const [requestId, attempt] of this.pending) {
            if (attempt.episodeKey !== activeEpisodeKey) this.finish(requestId, 'changed');
        }
    }

    private finish(requestId: string, outcome: DiscoveryPreviewOutcome): void {
        const pending = this.pending.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timeout);
        this.pending.delete(requestId);
        pending.resolve(outcome);
    }

    private finishAll(outcome: DiscoveryPreviewOutcome): void {
        for (const requestId of this.pending.keys()) this.finish(requestId, outcome);
    }
}

export const discoveryPreviewPauseService = new DiscoveryPreviewPauseService();
