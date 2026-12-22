import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { DISCOVERY_PREVIEW_CAPABILITY, DISCOVERY_PREVIEW_TIMEOUT_MS } from '@shared/discovery-preview';
import type { DiscoveryPreviewObservation } from '../../modules/discovery-media';
import { useStore } from '../../store';
import { DiscoveryPreviewPauseService } from '../../services/DiscoveryPreviewPauseService';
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

const observation: DiscoveryPreviewObservation = {
    visitId: 'visit-1',
    documentGeneration: 3,
    mediaId: 'native-media-1',
    playing: true,
    muted: false,
    paused: false,
    ended: false,
    position: 4.2,
};

describe('DiscoveryPreviewPauseService', () => {
    beforeEach(() => {
        useStore.setState({
            mode: 'remote',
            connectionStatus: 'connected',
            currentTrack: { id: 'track-1' } as any,
            isPlaying: true,
            discoveryPlaybackRevision: 4,
        });
        send.mockClear();
        connected.mockReturnValue(true);
        supports.mockImplementation((capability) => capability === DISCOVERY_PREVIEW_CAPABILITY);
        generation.mockReturnValue(9);
        (webSocketService as any).activeAttemptId = 9;
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('sends one correlated prepare/commit for a qualified episode and accepts confirmation', async () => {
        const service = new DiscoveryPreviewPauseService();
        service.setActive(true);
        const result = service.observe(observation);
        const [prepareType, prepare] = send.mock.calls[0] as unknown as [string, { requestId: string; expectedTrackId: string; expectedRevision: number }];

        expect(prepareType).toBe('prepare-discovery-preview-pause');
        expect(prepare).toMatchObject({ expectedTrackId: 'track-1', expectedRevision: 4 });
        await expect(service.observe(observation)).resolves.toBeNull();
        expect(send).toHaveBeenCalledTimes(1);

        dispatch('discovery-preview-pause-grant', { requestId: prepare.requestId, grantId: 'grant-1' });
        expect(send.mock.calls[1]?.[0]).toBe('pause-for-discovery-preview');
        dispatch('discovery-preview-pause-result', { requestId: prepare.requestId, outcome: 'paused' });
        await expect(result).resolves.toBe('paused');
    });

    it('rejects a stale desktop playback revision before committing the grant', async () => {
        const service = new DiscoveryPreviewPauseService();
        service.setActive(true);
        const result = service.observe(observation);
        const request = send.mock.calls[0]?.[1] as { requestId: string };
        useStore.setState({ discoveryPlaybackRevision: 5 });
        dispatch('discovery-preview-pause-grant', { requestId: request.requestId, grantId: 'stale-grant' });

        await expect(result).resolves.toBe('changed');
        expect(send).toHaveBeenCalledTimes(1);
    });

    it('does not rearm on mute or a brief view blur, but rearms after a verified pause', async () => {
        const service = new DiscoveryPreviewPauseService();
        service.setActive(true);
        const first = service.observe(observation);
        const firstRequest = send.mock.calls[0]?.[1] as { requestId: string };
        dispatch('discovery-preview-pause-result', { requestId: firstRequest.requestId, outcome: 'paused' });
        await expect(first).resolves.toBe('paused');

        await expect(service.observe({ ...observation, muted: true, playing: false })).resolves.toBeNull();
        service.setActive(false);
        service.setActive(true);
        await expect(service.observe(observation)).resolves.toBeNull();
        expect(send).toHaveBeenCalledTimes(1);

        await service.observe({ ...observation, paused: true, playing: false });
        const second = service.observe(observation);
        expect(send).toHaveBeenCalledTimes(2);
        const secondRequest = send.mock.calls[1]?.[1] as { requestId: string };
        dispatch('discovery-preview-pause-result', { requestId: secondRequest.requestId, outcome: 'already-idle' });
        await expect(second).resolves.toBe('already-idle');
    });

    it('does not use a local pause when the connected desktop lacks the preview capability', async () => {
        supports.mockReturnValue(false);
        const service = new DiscoveryPreviewPauseService();
        service.setActive(true);

        await expect(service.observe(observation)).resolves.toBe('unconfirmed');
        expect(send).not.toHaveBeenCalled();
        expect(useStore.getState().isPlaying).toBe(true);
    });

    it('settles a pending preview pause on disconnect without committing a stale grant', async () => {
        const service = new DiscoveryPreviewPauseService();
        service.setActive(true);
        const pending = service.observe(observation);
        const request = send.mock.calls[0]?.[1] as { requestId: string };

        dispatch('connection-status', 'disconnected');
        dispatch('discovery-preview-pause-grant', { requestId: request.requestId, grantId: 'late-grant' });

        await expect(pending).resolves.toBe('unconfirmed');
        expect(send.mock.calls.map(([type]) => type)).toEqual(['prepare-discovery-preview-pause']);
    });

    it('does not retry or resume when desktop applied the pause but its acknowledgement was lost', async () => {
        jest.useFakeTimers();
        const service = new DiscoveryPreviewPauseService();
        service.setActive(true);
        const pending = service.observe(observation);
        const prepare = send.mock.calls[0]?.[1] as { requestId: string };

        dispatch('discovery-preview-pause-grant', { requestId: prepare.requestId, grantId: 'grant-applied' });
        useStore.setState({ isPlaying: false, discoveryPlaybackRevision: 5 });
        await jest.advanceTimersByTimeAsync(DISCOVERY_PREVIEW_TIMEOUT_MS);

        await expect(pending).resolves.toBe('unconfirmed');
        expect(send.mock.calls.map(([type]) => type)).toEqual([
            'prepare-discovery-preview-pause',
            'pause-for-discovery-preview',
            'get-state',
        ]);
        expect(useStore.getState().isPlaying).toBe(false);

        dispatch('discovery-preview-pause-result', { requestId: prepare.requestId, outcome: 'paused' });
        expect(send).toHaveBeenCalledTimes(3);
        expect(useStore.getState().isPlaying).toBe(false);
    });
});
