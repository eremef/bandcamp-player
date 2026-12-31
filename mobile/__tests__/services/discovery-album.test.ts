import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { DISCOVERY_ALBUM_CAPABILITY, DISCOVERY_ALBUM_TIMEOUT_MS, type DiscoveryAlbumReply } from '@shared/discovery-album';
import { DISCOVERY_TEST_ALBUM, DISCOVERY_TEST_REDIRECT, discoveryTestAlbumReply } from '../../test-fixtures/discovery';
import { useStore } from '../../store';
import { DiscoveryAlbumService } from '../../services/DiscoveryAlbumService';
import { mobileScraperService } from '../../services/MobileScraperService';
import { webSocketService } from '../../services/WebSocketService';

const send = jest.spyOn(webSocketService, 'send');
const connected = jest.spyOn(webSocketService, 'isConnected');
const supports = jest.spyOn(webSocketService, 'hasCapability');
const generation = jest.spyOn(webSocketService, 'getConnectionGeneration');
const dispatch = (type: string, payload: unknown) => {
    (webSocketService as unknown as { handleRawMessage: (raw: string, attemptId: number) => void }).handleRawMessage(
        JSON.stringify({ type, payload }),
        (webSocketService as any).activeAttemptId,
    );
};
const successfulDiscoveryTestAlbumReply = discoveryTestAlbumReply as Extract<DiscoveryAlbumReply, { status: 'ok' }>;

describe('DiscoveryAlbumService paired handoff', () => {
    beforeEach(() => {
        useStore.setState({
            mode: 'remote',
            connectionStatus: 'connected',
            collection: null,
            cachedTrackIds: new Set<string>(),
            queue: { items: [], currentIndex: -1 },
            currentTrack: null,
            currentTime: 0,
            isPlaying: false,
        });
        send.mockClear();
        connected.mockReturnValue(true);
        supports.mockImplementation((capability) => capability === DISCOVERY_ALBUM_CAPABILITY);
        generation.mockReturnValue(7);
        (webSocketService as any).activeAttemptId = 7;
    });

    it('sends a fresh correlated detail request and accepts only its canonical reply', async () => {
        const service = new DiscoveryAlbumService();
        const pending = service.open(`${DISCOVERY_TEST_ALBUM}?from=discover#album`);
        const [type, payload] = send.mock.calls[0] as unknown as [string, { requestId: string; albumUrl: string }];

        expect(type).toBe('get-discovery-album');
        expect(payload.albumUrl).toBe(DISCOVERY_TEST_ALBUM);
        dispatch('discovery-album-details', { ...discoveryTestAlbumReply, requestId: 'stale-request' });
        dispatch('discovery-album-details', { ...discoveryTestAlbumReply, requestId: payload.requestId });

        await expect(pending).resolves.toMatchObject({
            status: 'ok',
            eligibility: 'metadata-only',
            album: { id: '601', bandcampUrl: DISCOVERY_TEST_ALBUM },
        });
    });

    it('retries the same release with a new identity and ignores a late first reply', async () => {
        const service = new DiscoveryAlbumService();
        const firstAttempt = service.open(DISCOVERY_TEST_ALBUM);
        const firstRequest = send.mock.calls[0]?.[1] as { requestId: string };
        dispatch('discovery-album-details', { requestId: firstRequest.requestId, status: 'error', code: 'unavailable' });
        await expect(firstAttempt).resolves.toMatchObject({ status: 'error', code: 'unavailable' });

        const retry = service.open(DISCOVERY_TEST_ALBUM);
        const retryRequest = send.mock.calls[1]?.[1] as { requestId: string };
        expect(retryRequest.requestId).not.toBe(firstRequest.requestId);
        let retrySettled = false;
        const observedRetry = retry.then((result) => {
            retrySettled = true;
            return result;
        });

        dispatch('discovery-album-details', {
            ...discoveryTestAlbumReply,
            requestId: firstRequest.requestId,
            album: { ...successfulDiscoveryTestAlbumReply.album, bandcampUrl: DISCOVERY_TEST_REDIRECT },
        });
        await Promise.resolve();
        expect(retrySettled).toBe(false);

        dispatch('discovery-album-details', {
            ...discoveryTestAlbumReply,
            requestId: retryRequest.requestId,
            album: { ...successfulDiscoveryTestAlbumReply.album, bandcampUrl: DISCOVERY_TEST_ALBUM },
        });
        await expect(observedRetry).resolves.toMatchObject({
            status: 'ok',
            album: { bandcampUrl: DISCOVERY_TEST_ALBUM },
        });
    });

    it('settles timed-out requests and ignores late replies while a same-link retry is pending', async () => {
        jest.useFakeTimers();
        try {
            const service = new DiscoveryAlbumService();
            const expired = service.open(DISCOVERY_TEST_ALBUM);
            const expiredRequest = send.mock.calls[0]?.[1] as { requestId: string };
            await jest.advanceTimersByTimeAsync(DISCOVERY_ALBUM_TIMEOUT_MS);
            await expect(expired).resolves.toEqual({ status: 'error', code: 'timed-out' });

            const retry = service.open(DISCOVERY_TEST_ALBUM);
            const retryRequest = send.mock.calls[1]?.[1] as { requestId: string };
            let retrySettled = false;
            const observedRetry = retry.then((result) => {
                retrySettled = true;
                return result;
            });
            dispatch('discovery-album-details', {
                ...discoveryTestAlbumReply,
                requestId: expiredRequest.requestId,
            });
            await Promise.resolve();
            expect(retrySettled).toBe(false);

            dispatch('discovery-album-details', {
                ...discoveryTestAlbumReply,
                requestId: retryRequest.requestId,
            });
            await expect(observedRetry).resolves.toMatchObject({ status: 'ok' });
        } finally {
            jest.useRealTimers();
        }
    });

    it('settles a malformed canonical reply as a load failure and ignores a later valid duplicate', async () => {
        const service = new DiscoveryAlbumService();
        const pending = service.open(DISCOVERY_TEST_ALBUM);
        const request = send.mock.calls[0]?.[1] as { requestId: string };
        const malformedReply = {
            ...discoveryTestAlbumReply,
            requestId: request.requestId,
            album: { ...successfulDiscoveryTestAlbumReply.album, bandcampUrl: 'https://outside.example/album/release' },
        };

        dispatch('discovery-album-details', malformedReply);
        await expect(pending).resolves.toEqual({ status: 'error', code: 'load-failed' });
        dispatch('discovery-album-details', { ...discoveryTestAlbumReply, requestId: request.requestId });
        expect(send).toHaveBeenCalledTimes(1);
    });

    it('rejects invalid URLs before sending a request', async () => {
        const service = new DiscoveryAlbumService();
        await expect(service.open('https://bandcamp.com/track/not-an-album')).resolves.toEqual({
            status: 'error',
            code: 'invalid-url',
        });
        expect(send).not.toHaveBeenCalled();
    });

    it('offers the older-desktop outcome when the capability is absent', async () => {
        supports.mockReturnValue(false);
        const service = new DiscoveryAlbumService();
        await expect(service.open(DISCOVERY_TEST_ALBUM)).resolves.toEqual({
            status: 'error',
            code: 'unsupported-desktop',
        });
        expect(send).not.toHaveBeenCalled();
    });

    it('settles a pending request when the desktop drops album capability', async () => {
        const service = new DiscoveryAlbumService();
        const pending = service.open(DISCOVERY_TEST_ALBUM);
        (webSocketService as unknown as { emit: (type: string, payload: unknown) => void }).emit('capabilities', { capabilities: ['discovery-preview-pause-v1'] });

        await expect(pending).resolves.toEqual({ status: 'error', code: 'unsupported-desktop' });
    });

    it('settles outstanding details promptly after disconnection', async () => {
        const service = new DiscoveryAlbumService();
        const pending = service.open(DISCOVERY_TEST_ALBUM);
        dispatch('connection-status', 'disconnected');
        await expect(pending).resolves.toEqual({ status: 'error', code: 'disconnected' });
    });

    it('correlates an explicit player action and returns a desktop refusal', async () => {
        const service = new DiscoveryAlbumService();
        const pending = service.applyAction(DISCOVERY_TEST_ALBUM, 'play-album');
        const [type, payload] = send.mock.calls[0] as unknown as [string, { requestId: string; action: string }];

        expect(type).toBe('apply-discovery-album-action');
        expect(payload.action).toBe('play-album');
        dispatch('discovery-album-action-result', { requestId: payload.requestId, status: 'error', code: 'not-eligible' });

        await expect(pending).resolves.toEqual({ status: 'error', code: 'not-eligible' });
    });

    it('keeps standalone partial owned releases read-only and metadata-only', async () => {
        const canonicalUrl = DISCOVERY_TEST_ALBUM;
        const partialOwnedAlbum = {
            id: '601',
            title: 'Signal Path',
            artist: 'Fixture Artist',
            artworkUrl: '',
            bandcampUrl: canonicalUrl,
            trackCount: 1,
            tracks: [{ id: '1', title: 'First Signal', artist: 'Fixture Artist', album: 'Signal Path', albumId: '601', duration: 100, artworkUrl: '', streamUrl: '', bandcampUrl: canonicalUrl, isCached: false }],
        };
        const collection = {
            items: [{ id: '601', type: 'album', album: { ...partialOwnedAlbum, tracks: [{ ...partialOwnedAlbum.tracks[0], streamUrl: '' }] } }],
        };
        const queue = { items: [{ id: 'q1', track: { id: 'current-track' }, source: 'collection' }], currentIndex: 0 };
        const currentTrack = { id: 'current-track', title: 'Still Playing' };
        useStore.setState({ mode: 'standalone', collection, cachedTrackIds: new Set<string>(), queue, currentTrack, currentTime: 42, isPlaying: true } as never);
        const load = jest.spyOn(mobileScraperService, 'getDiscoveryAlbumDetails').mockResolvedValue(partialOwnedAlbum);

        try {
            const result = await new DiscoveryAlbumService().open(canonicalUrl);

            expect(result).toMatchObject({ status: 'ok', eligibility: 'metadata-only', album: { bandcampUrl: canonicalUrl } });
            expect(useStore.getState().collection).toBe(collection);
            expect(useStore.getState().queue).toEqual(queue);
            expect(useStore.getState().currentTrack).toBe(currentTrack);
            expect(useStore.getState().currentTime).toBe(42);
            expect(useStore.getState().isPlaying).toBe(true);
            expect(send).not.toHaveBeenCalled();
        } finally {
            load.mockRestore();
        }
    });

    it('refuses standalone playback after eligibility is revoked without changing playback or queue', async () => {
        const canonicalUrl = DISCOVERY_TEST_ALBUM;
        const playableTrack = { id: '1', title: 'First Signal', artist: 'Fixture Artist', album: 'Signal Path', albumId: '601', duration: 100, artworkUrl: '', streamUrl: 'https://audio.example/stream.mp3', bandcampUrl: canonicalUrl, isCached: false };
        const album = { id: '601', title: 'Signal Path', artist: 'Fixture Artist', artworkUrl: '', bandcampUrl: canonicalUrl, trackCount: 1, tracks: [playableTrack] };
        const collection = { items: [{ id: '601', type: 'album', album }] };
        const queue = { items: [{ id: 'q1', track: { id: 'current-track' }, source: 'collection' }], currentIndex: 0 };
        const currentTrack = { id: 'current-track', title: 'Still Playing' };
        useStore.setState({ mode: 'standalone', collection, cachedTrackIds: new Set<string>(), queue, currentTrack, currentTime: 42, isPlaying: true } as never);
        const load = jest.spyOn(mobileScraperService, 'getDiscoveryAlbumDetails').mockResolvedValue(album);

        try {
            const service = new DiscoveryAlbumService();
            const details = await service.open(canonicalUrl);
            expect(details).toMatchObject({ status: 'ok', eligibility: 'native-playable' });

            useStore.setState({ collection: { items: [] } } as never);
            await expect(service.applyAction(canonicalUrl, 'play-album', details.status === 'ok' ? details.album : undefined)).resolves.toEqual({
                status: 'error',
                code: 'not-eligible',
            });
            expect(useStore.getState().queue).toEqual(queue);
            expect(useStore.getState().currentTrack).toBe(currentTrack);
            expect(useStore.getState().currentTime).toBe(42);
            expect(useStore.getState().isPlaying).toBe(true);
            expect(send).not.toHaveBeenCalled();
        } finally {
            load.mockRestore();
        }
    });

    it('aborts a superseded standalone details fetch before accepting the next selection', async () => {
        useStore.setState({ mode: 'standalone', connectionStatus: 'disconnected', collection: null });
        const signal = { current: undefined as AbortSignal | undefined };
        const album = { ...discoveryTestAlbumReply.album, tracks: [], trackCount: 0 };
        const scraper = jest.spyOn(mobileScraperService, 'getDiscoveryAlbumDetails')
            .mockImplementationOnce((_url, options) => new Promise((resolve) => {
                signal.current = options?.signal;
                options?.signal?.addEventListener('abort', () => resolve(null), { once: true });
            }))
            .mockResolvedValueOnce(album);

        try {
            const service = new DiscoveryAlbumService();
            const first = service.open(DISCOVERY_TEST_ALBUM);
            const second = service.open(DISCOVERY_TEST_ALBUM);

            await expect(first).resolves.toEqual({ status: 'error', code: 'load-failed' });
            await expect(second).resolves.toMatchObject({ status: 'ok', eligibility: 'metadata-only', album: { id: '601' } });
            expect(signal.current?.aborted).toBe(true);
        } finally {
            scraper.mockRestore();
        }
    });
});
