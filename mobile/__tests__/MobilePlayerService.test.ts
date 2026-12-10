import { mobilePlayerService } from '../services/MobilePlayerService';
import { nativePlayerAdapter as TrackPlayer, PlaybackState } from '../services/NitroPlayerAdapter';
import { useStore } from '../store';
import { mobileScraperService } from '../services/MobileScraperService';
import { mobileDatabase } from '../services/MobileDatabase';
import { mobileCacheService } from '../services/MobileCacheService';
import { addTrack, setupPlayer } from '../services/player';

jest.mock('../services/NitroPlayerAdapter', () => ({
    __esModule: true,
    nativePlayerAdapter: {
        setVolume: jest.fn().mockResolvedValue(undefined),
        play: jest.fn().mockResolvedValue(undefined),
        pause: jest.fn().mockResolvedValue(undefined),
        stop: jest.fn().mockResolvedValue(undefined),
        clear: jest.fn().mockResolvedValue(undefined),
        seekTo: jest.fn().mockResolvedValue(undefined),
        getPlaybackState: jest.fn().mockReturnValue('idle'),
        getNativePlayerState: jest.fn().mockResolvedValue({ currentState: 'paused', currentPosition: 0, currentTrack: null }),
        getQueue: jest.fn().mockReturnValue([]),
        getActiveMediaItemIndex: jest.fn().mockReturnValue(null),
        setMediaItem: jest.fn().mockResolvedValue(undefined),
        setMediaItems: jest.fn().mockResolvedValue(undefined),
        replaceMediaItem: jest.fn().mockResolvedValue(undefined),
        setRepeatMode: jest.fn().mockResolvedValue(undefined),
        skipToIndex: jest.fn().mockResolvedValue(undefined),
        removeMediaItems: jest.fn().mockResolvedValue(undefined),
        isPlaying: jest.fn().mockReturnValue(false),
        destroy: jest.fn().mockResolvedValue(undefined),
        getProgress: jest.fn().mockReturnValue({ cachedTrackIds: new Set(), offlineMode: false, saveQueue: jest.fn(), position: 0, duration: 0, buffered: 0 }),
    },
    PlaybackState: {
        Ready: 'ready',
        Playing: 'playing',
        Paused: 'paused',
        Stopped: 'stopped',
        Buffering: 'buffering',
        Error: 'error',
        None: 'none',
    },
    Event: {
        PlaybackState: 'playback-state',
        PlaybackError: 'playback-error',
        PlaybackQueueEnded: 'playback-queue-ended',
        PlaybackTrackChanged: 'playback-track-changed',
    },
    Capability: {
        Play: 0,
        PlayFromId: 1,
        PlayFromSearch: 2,
        Pause: 3,
        Stop: 4,
        SeekTo: 5,
        Skip: 6,
        SkipToNext: 7,
        SkipToPrevious: 8,
        JumpForward: 9,
        JumpBackward: 10,
        SetRating: 11,
        Like: 12,
        Dislike: 13,
        Bookmark: 14
    }
}));
jest.mock('../store');
jest.mock('../services/MobileScraperService');
jest.mock('../services/MobileDatabase');
jest.mock('../services/MobileCacheService', () => ({
    mobileCacheService: {
        getCachedUri: jest.fn().mockResolvedValue(null),
        onProgress: jest.fn(),
        onStatsUpdate: jest.fn(),
    },
}));
jest.mock('../services/player');

let mockNativeQueue: Array<{ mediaId: string; extraPayload?: Record<string, unknown> }> = [];
let mockActiveIndex: number | null = null;

function setMutableStoreState(initialState: Record<string, any>) {
    let state = initialState;
    (useStore.getState as jest.Mock).mockImplementation(() => state);
    (useStore.setState as jest.Mock).mockImplementation((update: Record<string, any> | ((current: any) => Record<string, any>)) => {
        state = { ...state, ...(typeof update === 'function' ? update(state) : update) };
    });
}

describe('MobilePlayerService', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
        jest.clearAllMocks();

        // Reset MobilePlayerService state (private property workaround)
        mobilePlayerService.prepareForModeChange();
        (mobilePlayerService as any).isInitialized = false;
        (mobilePlayerService as any).loadGeneration = 0;
        (mobilePlayerService as any).playbackReadyRevision = 0;
        (mobilePlayerService as any).userPlaybackActionRevision = 0;
        mockNativeQueue = [];
        mockActiveIndex = null;
        (TrackPlayer.getQueue as jest.Mock).mockImplementation(() => mockNativeQueue);
        (TrackPlayer.getActiveMediaItemIndex as jest.Mock).mockImplementation(() => mockActiveIndex);
        (TrackPlayer.getPlaybackState as jest.Mock).mockReturnValue('idle');
        (TrackPlayer.isPlaying as jest.Mock).mockReturnValue(false);
        (TrackPlayer.getProgress as jest.Mock).mockReturnValue({ position: 0, duration: 0, buffered: 0 });
        (TrackPlayer.setMediaItems as jest.Mock).mockImplementation((items, index) => {
            mockNativeQueue = items;
            mockActiveIndex = index;
        });

        // Default store mock
        (useStore.getState as jest.Mock).mockReturnValue({ cachedTrackIds: new Set(), offlineMode: false, saveQueue: jest.fn(),
            volume: 0.8,
            isPlaying: false,
            currentTrack: null,
            currentTime: 0,
            repeatMode: 'off',
            isShuffled: false,
            queue: { items: [], currentIndex: 0 },
        });

        (setupPlayer as jest.Mock).mockResolvedValue(true);
        (mobileCacheService.getCachedUri as jest.Mock).mockResolvedValue(null);
    });

    afterEach(() => {
        const progressInterval = (mobilePlayerService as any).progressInterval;
        if (progressInterval) clearInterval(progressInterval);
        (mobilePlayerService as any).progressInterval = undefined;
    });

    describe('setupPlayer', () => {
        it('should initialize and set volume', async () => {
            await mobilePlayerService.setupPlayer();
            expect(setupPlayer).toHaveBeenCalled();
            expect(TrackPlayer.setVolume).toHaveBeenCalledWith(0.8);
        });

        it('should skip if already initialized', async () => {
            (mobilePlayerService as any).isInitialized = true;
            await mobilePlayerService.setupPlayer();
            expect(setupPlayer).not.toHaveBeenCalled();
        });

        it('should skip setting volume if setup fails', async () => {
            (setupPlayer as jest.Mock).mockResolvedValueOnce(false);
            await mobilePlayerService.setupPlayer();
            expect(TrackPlayer.setVolume).not.toHaveBeenCalled();
        });
    });

    it('waits for the prepared native queue item to become ready before starting it', async () => {
        const track = { id: 'track-1', title: 'Track One' } as any;
        const queueItem = { id: 'queue-1', track };
        setMutableStoreState({
            mode: 'standalone',
            cachedTrackIds: new Set(),
            offlineMode: false,
            saveQueue: jest.fn().mockResolvedValue(undefined),
            volume: 0.7,
            isPlaying: false,
            userIntendedPause: true,
            currentTrack: track,
            currentTime: 0,
            repeatMode: 'off',
            isShuffled: false,
            queue: { items: [queueItem], currentIndex: 0 },
        });
        mockNativeQueue = [{ mediaId: 'queue-1' }];
        mockActiveIndex = 0;
        (TrackPlayer.getPlaybackState as jest.Mock).mockReturnValue('idle');
        (TrackPlayer.getProgress as jest.Mock).mockReturnValue({ position: 25, duration: 100, buffered: 0 });

        let started = false;
        const startPromise = mobilePlayerService.playPreparedTrack(track.id, 25).then(result => {
            started = true;
            return result;
        });
        await Promise.resolve();
        expect(started).toBe(false);
        expect(TrackPlayer.play).not.toHaveBeenCalled();

        (TrackPlayer.getPlaybackState as jest.Mock).mockReturnValue(PlaybackState.Ready);
        mobilePlayerService.handlePlaybackStateChanged(PlaybackState.Ready);

        await expect(startPromise).resolves.toBe(true);
        expect(TrackPlayer.seekTo).toHaveBeenCalledWith(25);
        expect(TrackPlayer.play).toHaveBeenCalledTimes(1);
    });

    it('samples the queue handoff position after the native pause acknowledgement', async () => {
        const track = { id: 'track-1', title: 'Track One' } as any;
        const queueItem = { id: 'queue-1', track };
        const order: string[] = [];
        setMutableStoreState({
            mode: 'standalone',
            cachedTrackIds: new Set(),
            offlineMode: false,
            saveQueue: jest.fn().mockResolvedValue(undefined),
            volume: 0.7,
            isPlaying: true,
            userIntendedPause: false,
            currentTrack: track,
            currentTime: 10,
            repeatMode: 'off',
            isShuffled: false,
            queue: { items: [queueItem], currentIndex: 0 },
        });
        (TrackPlayer.isPlaying as jest.Mock).mockReturnValueOnce(true).mockReturnValueOnce(false);
        (TrackPlayer.pause as jest.Mock).mockImplementation(async () => { order.push('pause-ack'); });
        (TrackPlayer.getProgress as jest.Mock).mockImplementation(() => {
            order.push('position');
            return { position: 27, duration: 100, buffered: 0 };
        });

        const result = await mobilePlayerService.pauseForQueueHandoff();

        expect(order).toEqual(['pause-ack', 'position']);
        expect(result).toEqual({
            trackId: 'track-1',
            queueItemId: 'queue-1',
            position: 27,
            wasPlaying: true,
            actionRevision: 0,
        });
    });

    it('pauses for handoff when store playback is active but native status is briefly stale', async () => {
        const track = { id: 'track-1', title: 'Track One' } as any;
        setMutableStoreState({
            mode: 'standalone',
            queue: { items: [{ id: 'queue-1', track }], currentIndex: 0 },
            currentTrack: track,
            currentTime: 10,
            isPlaying: true,
            saveQueue: jest.fn().mockResolvedValue(undefined),
        });
        (TrackPlayer.isPlaying as jest.Mock).mockReturnValue(false);
        (TrackPlayer.getProgress as jest.Mock).mockReturnValue({ position: 11, duration: 100 });

        const result = await mobilePlayerService.pauseForQueueHandoff();

        expect(TrackPlayer.pause).toHaveBeenCalledTimes(1);
        expect(result?.wasPlaying).toBe(true);
        expect(result?.position).toBe(11);
    });

    it('cancels native readiness waiters when the playback mode changes', async () => {
        const readyPromise = mobilePlayerService.waitForTrackReady('queue-1');

        mobilePlayerService.prepareForModeChange();

        await expect(readyPromise).resolves.toBe(false);
    });

    describe('controller connection recovery', () => {
        const track = {
            id: 't1',
            title: 'Track',
            artist: 'Artist',
            album: 'Album',
            streamUrl: 'https://example.com/track.mp3',
            duration: 120,
        };

        const createPlayerState = (mode: 'standalone' | 'remote', isPlaying: boolean) => ({
            mode,
            volume: 0.76,
            isPlaying,
            userIntendedPause: !isPlaying,
            currentTrack: track,
            currentTime: 45,
            duration: 120,
            repeatMode: 'off',
            cachedTrackIds: new Set<string>(),
            offlineMode: false,
            queue: { items: [{ id: 'q1', track }], currentIndex: 0 },
            saveQueue: jest.fn(),
        });

        it('restarts once, restores the saved resume position, and resumes only after Ready', async () => {
            setMutableStoreState(createPlayerState('standalone', true));
            let finishSetup!: (success: boolean) => void;
            (setupPlayer as jest.Mock).mockReturnValueOnce(new Promise<boolean>(resolve => {
                finishSetup = resolve;
            }));

            const recovery = mobilePlayerService.recoverControllerConnection();
            expect(mobilePlayerService.recoverControllerConnection()).toBe(recovery);
            finishSetup(true);
            await expect(recovery).resolves.toBe(true);

            expect(TrackPlayer.destroy).toHaveBeenCalledTimes(1);
            expect(TrackPlayer.setMediaItems).toHaveBeenCalledWith(
                expect.arrayContaining([
                    expect.objectContaining({ mediaId: '__beta_queue_previous__q1', extraPayload: expect.objectContaining({ remoteCommand: 'previous', queueIndex: 0 }) }),
                    expect.objectContaining({ mediaId: 'q1', url: track.streamUrl, extraPayload: { queueIndex: 0 } }),
                    expect.objectContaining({ mediaId: '__beta_queue_end__q1', extraPayload: expect.objectContaining({ remoteCommand: 'next', queueIndex: 0 }) }),
                ]),
                1,
            );
            expect(TrackPlayer.play).not.toHaveBeenCalled();

            useStore.setState({ isPlaying: false } as any);
            (TrackPlayer.getPlaybackState as jest.Mock).mockReturnValue(PlaybackState.Ready);
            mobilePlayerService.handlePlaybackStateChanged(PlaybackState.Ready);
            await new Promise(resolve => setTimeout(resolve, 0));

            expect(TrackPlayer.seekTo).toHaveBeenCalledWith(45);
            expect(TrackPlayer.play).toHaveBeenCalledTimes(1);
            expect(useStore.getState().isPlaying).toBe(true);
        });

        it('rebuilds the remote metadata queue muted and restores its pause state', async () => {
            const state = createPlayerState('remote', false);
            setMutableStoreState({ ...state, hostIp: '192.168.1.20' });

            await expect(mobilePlayerService.recoverControllerConnection()).resolves.toBe(true);

            expect(TrackPlayer.destroy).toHaveBeenCalledTimes(1);
            expect(TrackPlayer.setVolume).toHaveBeenCalledWith(0);
            expect(addTrack).toHaveBeenCalledWith(track, '192.168.1.20', state.queue.items, 0, expect.any(Function));
            const getStoreDuration = (addTrack as jest.Mock).mock.calls[0][4] as () => number;
            expect(getStoreDuration()).toBe(state.duration);
            expect(TrackPlayer.seekTo).toHaveBeenCalledWith(45);
            expect(TrackPlayer.pause).toHaveBeenCalled();
            expect(TrackPlayer.play).not.toHaveBeenCalled();
            expect(useStore.getState().volume).toBe(0.76);
        });

        it('bounds automatic retries, preserves the queue position, and retries after explicit Play', async () => {
            const state = createPlayerState('standalone', false);
            setMutableStoreState(state);

            await expect(mobilePlayerService.recoverControllerConnection()).resolves.toBe(true);
            await expect(mobilePlayerService.recoverControllerConnection()).resolves.toBe(false);

            expect(TrackPlayer.destroy).toHaveBeenCalledTimes(1);
            expect(useStore.getState().currentTime).toBe(45);
            expect(useStore.getState().queue).toEqual(state.queue);
            expect(useStore.getState().collectionError).toBe('The audio player could not reconnect. Try playback again.');
            expect(mobilePlayerService.getPositionForSnapshot(0)).toBe(45);

            await mobilePlayerService.play();

            expect(TrackPlayer.destroy).toHaveBeenCalledTimes(2);
            expect(useStore.getState().collectionError).toBeNull();
            expect(useStore.getState().userIntendedPause).toBe(false);

            (TrackPlayer.getPlaybackState as jest.Mock).mockReturnValue(PlaybackState.Ready);
            mobilePlayerService.handlePlaybackStateChanged(PlaybackState.Ready);
            await new Promise(resolve => setTimeout(resolve, 0));

            expect(TrackPlayer.seekTo).toHaveBeenLastCalledWith(45);
            expect(TrackPlayer.play).toHaveBeenCalledTimes(1);
        });
    });

    describe('playback controls', () => {
        it('confirms a Discovery preview pause from native readback and preserves the exact position', async () => {
            const track = { id: 'track-1', streamUrl: 'https://audio.example/track.mp3' };
            setMutableStoreState({
                mode: 'standalone',
                currentTrack: track,
                currentTime: 11,
                isPlaying: true,
                userIntendedPause: false,
                queue: { items: [{ id: 'queue-1', track }], currentIndex: 0 },
                saveQueue: jest.fn(),
            });
            (TrackPlayer.getProgress as jest.Mock).mockReturnValue({ position: 11, duration: 80, buffered: 11 });
            (TrackPlayer.getNativePlayerState as jest.Mock)
                .mockResolvedValueOnce({ currentState: 'playing', currentPosition: 11.25, currentTrack: { id: 'track-1' } })
                .mockResolvedValueOnce({ currentState: 'paused', currentPosition: 11.3, currentTrack: { id: 'track-1' } });

            await expect(mobilePlayerService.pauseForDiscoveryPreview('track-1')).resolves.toBe('paused');

            expect(TrackPlayer.pause).toHaveBeenCalledTimes(1);
            expect(useStore.getState()).toMatchObject({ isPlaying: false, userIntendedPause: true, currentTime: 11.3 });
            expect(useStore.getState().queue).toEqual({ items: [{ id: 'queue-1', track }], currentIndex: 0 });
        });

        it('clears audio-focus resume intent with an explicit native pause and leaves resume to the listener', async () => {
            const track = { id: 'track-focus', streamUrl: 'https://audio.example/focus.mp3' };
            const queue = { items: [{ id: 'queue-focus', track }], currentIndex: 0 };
            setMutableStoreState({
                mode: 'standalone',
                currentTrack: track,
                currentTime: 35,
                isPlaying: true,
                userIntendedPause: false,
                queue,
                saveQueue: jest.fn(),
            });
            (TrackPlayer.getProgress as jest.Mock).mockReturnValue({ position: 35, duration: 90, buffered: 35 });
            (TrackPlayer.getNativePlayerState as jest.Mock)
                .mockResolvedValueOnce({ currentState: 'paused', currentPosition: 35.25, currentTrack: { id: track.id } })
                .mockResolvedValueOnce({ currentState: 'playing', currentPosition: 35.4, currentTrack: { id: track.id } })
                .mockResolvedValueOnce({ currentState: 'paused', currentPosition: 35.5, currentTrack: { id: track.id } });

            await expect(mobilePlayerService.pauseForDiscoveryPreview(track.id)).resolves.toBe('paused');

            expect(TrackPlayer.pause).toHaveBeenCalledTimes(1);
            expect(TrackPlayer.play).not.toHaveBeenCalled();
            expect(useStore.getState()).toMatchObject({
                isPlaying: false,
                userIntendedPause: true,
                currentTime: 35.5,
                queue,
            });
        });

        it('returns unconfirmed when native readback stays playing after optimistic pause intent', async () => {
            jest.useFakeTimers();
            try {
                const track = { id: 'track-unconfirmed', streamUrl: 'https://audio.example/unconfirmed.mp3' };
                const queue = { items: [{ id: 'queue-unconfirmed', track }], currentIndex: 0 };
                setMutableStoreState({
                    mode: 'standalone',
                    currentTrack: track,
                    currentTime: 12,
                    isPlaying: true,
                    userIntendedPause: false,
                    queue,
                    saveQueue: jest.fn(),
                });
                (TrackPlayer.getProgress as jest.Mock).mockReturnValue({ position: 12, duration: 90, buffered: 12 });
                (TrackPlayer.getNativePlayerState as jest.Mock).mockResolvedValue({
                    currentState: 'playing',
                    currentPosition: 12,
                    currentTrack: { id: track.id },
                });

                const pending = mobilePlayerService.pauseForDiscoveryPreview(track.id);
                await jest.advanceTimersByTimeAsync(3_000);

                await expect(pending).resolves.toBe('unconfirmed');
                expect(TrackPlayer.pause).toHaveBeenCalledTimes(1);
                expect(TrackPlayer.play).not.toHaveBeenCalled();
                expect(useStore.getState()).toMatchObject({ isPlaying: false, userIntendedPause: true, queue });
            } finally {
                jest.useRealTimers();
            }
        });

        it('should pause playback', async () => {
            await mobilePlayerService.pause();
            expect(TrackPlayer.pause).toHaveBeenCalled();
            expect(useStore.setState).toHaveBeenCalledWith({ isPlaying: false });
        });

        it('should persist the exact native position when pausing', async () => {
            (TrackPlayer.getProgress as jest.Mock).mockReturnValue({ position: 37, duration: 100, buffered: 37 });

            await mobilePlayerService.pause();

            expect(useStore.setState).toHaveBeenCalledWith({ userIntendedPause: true, currentTime: 37 });
        });

        it('should stop playback', async () => {
            await mobilePlayerService.stop();
            expect(useStore.setState).toHaveBeenCalledWith({ isPlaying: false });
        });

        it('should seek to position', async () => {
            await mobilePlayerService.seek(45);
            expect(TrackPlayer.seekTo).toHaveBeenCalledWith(45);
            expect(useStore.setState).toHaveBeenCalledWith({ currentTime: 45 });
        });

        it('should set volume and persist it', async () => {
            await mobilePlayerService.setVolume(0.5);
            expect(TrackPlayer.setVolume).toHaveBeenCalledWith(0.5);
            expect(useStore.setState).toHaveBeenCalledWith({ volume: 0.5 });
            expect(mobileDatabase.setSetting).toHaveBeenCalledWith('standalone_volume', 0.5);
        });

        it('should toggle shuffle', async () => {
            await mobilePlayerService.toggleShuffle();
            expect(useStore.setState).toHaveBeenCalledWith({ isShuffled: true });
        });

        it('should set repeat mode', async () => {
            await mobilePlayerService.setRepeat('all');
            expect(useStore.setState).toHaveBeenCalledWith({ repeatMode: 'all' });
        });
    });

    describe('play() logic', () => {
        it('should resume if paused', async () => {
            const track = { id: 't1', title: 'T', streamUrl: 'url' };
            mockNativeQueue = [{ mediaId: 'q1' }];
            mockActiveIndex = 0;
            (useStore.getState as jest.Mock).mockReturnValue({
                mode: 'standalone',
                cachedTrackIds: new Set(),
                offlineMode: false,
                volume: 0.8,
                userIntendedPause: false,
                currentTrack: track,
                currentTime: 45,
                queue: { items: [{ id: 'q1', track }], currentIndex: 0 },
            });
            (TrackPlayer.isPlaying as jest.Mock).mockReturnValueOnce(false);
            (TrackPlayer.getPlaybackState as jest.Mock).mockReturnValueOnce(PlaybackState.Ready);
            await mobilePlayerService.play();
            expect(TrackPlayer.play).toHaveBeenCalled();
            expect(useStore.setState).toHaveBeenCalledWith({ isPlaying: true });
        });

        it('should replay current track if stopped', async () => {
            (TrackPlayer.isPlaying as jest.Mock).mockReturnValue(false);
            (TrackPlayer.getPlaybackState as jest.Mock).mockReturnValue('idle');
            const mockTrack = { id: 't1', title: 'T', streamUrl: 'url' };
            (useStore.getState as jest.Mock).mockReturnValue({ cachedTrackIds: new Set(), offlineMode: false, saveQueue: jest.fn(),
                volume: 0.5,
                currentTrack: mockTrack,
                queue: { items: [], currentIndex: 0 }
            });
            // mock queue empty because playTrack loads it
            (TrackPlayer.getQueue as jest.Mock).mockReturnValue([]);

            await mobilePlayerService.play();
            expect(TrackPlayer.setMediaItems).toHaveBeenCalled(); // via loadTrack
            expect(TrackPlayer.play).toHaveBeenCalled();
        });

        it('should reload an errored native queue from the saved position', async () => {
            (mobilePlayerService as any).isInitialized = true;
            (TrackPlayer.isPlaying as jest.Mock).mockReturnValue(false);
            (TrackPlayer.getPlaybackState as jest.Mock).mockReturnValue(PlaybackState.Error);
            mockNativeQueue = [{ mediaId: 'q1' }];
            mockActiveIndex = 0;
            const mockTrack = { id: 't1', title: 'T', streamUrl: 'url' };
            (useStore.getState as jest.Mock).mockReturnValue({
                mode: 'standalone',
                cachedTrackIds: new Set(),
                offlineMode: false,
                saveQueue: jest.fn(),
                userIntendedPause: false,
                volume: 0.5,
                currentTrack: mockTrack,
                currentTime: 45,
                queue: { items: [{ id: 'q1', track: mockTrack }], currentIndex: 0 },
            });
            const playTrackSpy = jest.spyOn(mobilePlayerService, 'playTrack').mockResolvedValue(undefined);

            await mobilePlayerService.play();

            expect(playTrackSpy).toHaveBeenCalledWith(mockTrack, 45);
            expect(TrackPlayer.play).not.toHaveBeenCalled();
            expect(TrackPlayer.setMediaItems).not.toHaveBeenCalled();
        });

        it('should play from queue if no current track', async () => {
            (TrackPlayer.isPlaying as jest.Mock).mockReturnValue(false);
            (TrackPlayer.getPlaybackState as jest.Mock).mockReturnValue('idle');
            const mockTrack = { id: 't1', title: 'T', streamUrl: 'url' };
            setMutableStoreState({ cachedTrackIds: new Set(), offlineMode: false, saveQueue: jest.fn(),
                mode: 'standalone',
                userIntendedPause: false,
                volume: 0.5,
                currentTrack: null,
                queue: { items: [{ track: mockTrack }], currentIndex: 0 }
            });
            (TrackPlayer.getQueue as jest.Mock).mockReturnValue([]);

            await mobilePlayerService.play();

            expect(TrackPlayer.setMediaItems).toHaveBeenCalled();
            expect(TrackPlayer.play).toHaveBeenCalled();
            expect(useStore.setState).toHaveBeenCalledWith(expect.objectContaining({ queue: { items: [{ track: mockTrack }], currentIndex: 0 } }));
        });
    });

    describe('next / previous navigation', () => {
        beforeEach(() => {
            const queueItems = [
                { track: { id: '1' } },
                { track: { id: '2' } },
                { track: { id: '3' } }
            ];
            (useStore.getState as jest.Mock).mockReturnValue({ cachedTrackIds: new Set(), offlineMode: false, saveQueue: jest.fn(),
                volume: 1,
                queue: { items: queueItems, currentIndex: 1 },
                repeatMode: 'off',
                isShuffled: false,
                currentTime: 0
            });
            (TrackPlayer.getQueue as jest.Mock).mockReturnValue([]);
        });

        it('should go to next track', async () => {
            // Mock loadTrack return true so it proceeds to play
            jest.spyOn(mobilePlayerService, 'loadTrack').mockResolvedValue(true);

            await mobilePlayerService.next();

            expect(mobilePlayerService.loadTrack).toHaveBeenCalledWith({ id: '3' }, 0, false); // next is index 2
        });

        it('should pick random next if shuffled', async () => {
            (useStore.getState as jest.Mock).mockReturnValue({ cachedTrackIds: new Set(), offlineMode: false, saveQueue: jest.fn(),
                volume: 1,
                queue: { items: [{ track: { id: '1' } }, { track: { id: '2' } }, { track: { id: '3' } }], currentIndex: 1 },
                repeatMode: 'off',
                isShuffled: true,
                currentTime: 0
            });
            jest.spyOn(mobilePlayerService, 'loadTrack').mockResolvedValue(true);
            jest.spyOn(Math, 'random').mockReturnValue(0.99); // index 2

            await mobilePlayerService.next();

            expect(mobilePlayerService.loadTrack).toHaveBeenCalled();
        });

        it('should stop if at end of queue', async () => {
            (useStore.getState as jest.Mock).mockReturnValue({ cachedTrackIds: new Set(), offlineMode: false, saveQueue: jest.fn(),
                volume: 1,
                queue: { items: [{ track: { id: '1' } }, { track: { id: '2' } }], currentIndex: 1 },
                repeatMode: 'off',
                isShuffled: false,
                currentTime: 0
            });
            const stopSpy = jest.spyOn(mobilePlayerService, 'stop').mockImplementation(async () => {});

            await mobilePlayerService.next();

            expect(stopSpy).toHaveBeenCalled();
        });

        it('should loop to start if at end and repeat all', async () => {
            (useStore.getState as jest.Mock).mockReturnValue({ cachedTrackIds: new Set(), offlineMode: false, saveQueue: jest.fn(),
                queue: { items: [{ track: { id: '1' } }, { track: { id: '2' } }], currentIndex: 1 },
                repeatMode: 'all',
                isShuffled: false,
            });
            jest.spyOn(mobilePlayerService, 'playQueueIndex').mockResolvedValue();

            await mobilePlayerService.next();

            expect(mobilePlayerService.playQueueIndex).toHaveBeenCalledWith(0);
        });

        it('should go to previous track or beginning if current time > 3', async () => {
            (useStore.getState as jest.Mock).mockReturnValue({ cachedTrackIds: new Set(), offlineMode: false, saveQueue: jest.fn(),
                currentTime: 5,
                queue: { items: [{ track: { id: '1' } }, { track: { id: '2' } }], currentIndex: 1 }
            });
            const seekSpy = jest.spyOn(mobilePlayerService, 'seek').mockImplementation(async () => {});

            await mobilePlayerService.previous();

            expect(seekSpy).toHaveBeenCalledWith(0);
        });

        it('should go to actual previous track if time <= 3', async () => {
            jest.spyOn(mobilePlayerService, 'playQueueIndex').mockResolvedValue();
            await mobilePlayerService.previous();
            expect(mobilePlayerService.playQueueIndex).toHaveBeenCalledWith(0);
        });

        it('should loop back to end if at start and repeat all', async () => {
            (useStore.getState as jest.Mock).mockReturnValue({ cachedTrackIds: new Set(), offlineMode: false, saveQueue: jest.fn(),
                currentTime: 0,
                queue: { items: [{ track: { id: '1' } }, { track: { id: '2' } }], currentIndex: 0 },
                repeatMode: 'all'
            });
            jest.spyOn(mobilePlayerService, 'playQueueIndex').mockResolvedValue();

            await mobilePlayerService.previous();

            expect(mobilePlayerService.playQueueIndex).toHaveBeenCalledWith(1);
        });
    });

    describe('handleTrackEnd', () => {
        it('should seek to 0 and play if repeat mode is one', async () => {
            (useStore.getState as jest.Mock).mockReturnValueOnce({
                repeatMode: 'one',
                currentTrack: { id: 't1' }
            });

            await mobilePlayerService.handleTrackEnd();

            expect(TrackPlayer.seekTo).toHaveBeenCalledWith(0);
            expect(TrackPlayer.play).toHaveBeenCalled();
        });

        it('should call next if repeat mode is off', async () => {
            (useStore.getState as jest.Mock).mockReturnValueOnce({
                repeatMode: 'off',
                currentTrack: { id: 't1' }
            });
            const nextSpy = jest.spyOn(mobilePlayerService, 'next').mockResolvedValue();

            await mobilePlayerService.handleTrackEnd();

            expect(nextSpy).toHaveBeenCalled();
        });
    });

    describe('loadTrack', () => {
        beforeEach(() => {
            mockNativeQueue = [];
            mockActiveIndex = null;
            (mobileScraperService.getAlbumDetails as jest.Mock).mockReset().mockResolvedValue({ tracks: [] });
            (mobileScraperService.getStationStreamUrl as jest.Mock).mockReset().mockResolvedValue(null);
        });

        it('should load track if streamUrl exists', async () => {
            const track = { id: '1', title: 'T', streamUrl: 'url', duration: 100 };
            (useStore.getState as jest.Mock).mockReturnValue({ cachedTrackIds: new Set(), offlineMode: false, saveQueue: jest.fn(), queue: { items: [{ id: '1', track: track as any, source: 'album' }], currentIndex: 0 } });

            const success = await mobilePlayerService.loadTrack(track as any);

            expect(success).toBe(true);
            expect(TrackPlayer.setMediaItems).toHaveBeenCalledWith(
                expect.arrayContaining([
                    expect.objectContaining({ mediaId: '__beta_queue_previous__1', extraPayload: expect.objectContaining({ remoteCommand: 'previous', queueIndex: 0 }) }),
                    expect.objectContaining({ mediaId: '1', url: 'url', duration: 100, extraPayload: { queueIndex: 0 } }),
                    expect.objectContaining({ mediaId: '__beta_queue_end__1', extraPayload: expect.objectContaining({ remoteCommand: 'next', queueIndex: 0 }) }),
                ]),
                1
            );
            expect(useStore.setState).toHaveBeenCalledWith(expect.objectContaining({
                currentTrack: expect.objectContaining({ streamUrl: 'url' })
            }));
        });

        it('should wait for the matching native item to become ready before seeking to initialPosition', async () => {
            const track = { id: '1', streamUrl: 'url' };
            (useStore.getState as jest.Mock).mockReturnValue({
                mode: 'standalone',
                cachedTrackIds: new Set(),
                offlineMode: false,
                saveQueue: jest.fn(),
                queue: { items: [{ id: 'q1', track: track as any, source: 'album' }], currentIndex: 0 },
            });

            await mobilePlayerService.loadTrack(track as any, 50);

            expect(TrackPlayer.seekTo).not.toHaveBeenCalled();
            expect(mobilePlayerService.getPositionForSnapshot(0)).toBe(50);
            (TrackPlayer.getPlaybackState as jest.Mock).mockReturnValue(PlaybackState.Ready);
            mobilePlayerService.handlePlaybackStateChanged(PlaybackState.Ready);
            expect(TrackPlayer.seekTo).toHaveBeenCalledWith(50);
            expect(mobilePlayerService.getPositionForSnapshot(0)).toBe(50);
            (TrackPlayer.getProgress as jest.Mock).mockReturnValue({ position: 50, duration: 100, buffered: 50 });
            expect(mobilePlayerService.getPositionForSnapshot(50)).toBe(50);
            expect(mobilePlayerService.getPositionForSnapshot(51)).toBe(51);
        });

        it('ignores intermediate transitions and preserves the saved position across a repeated load of the same track', async () => {
            let resolveFirstAlbum!: (value: { tracks: Array<{ title: string; streamUrl: string }> }) => void;
            const firstAlbum = new Promise<{ tracks: Array<{ title: string; streamUrl: string }> }>(resolve => {
                resolveFirstAlbum = resolve;
            });
            const firstTrack = { id: 't2', title: 'Two', bandcampUrl: 'https://album' };
            const secondTrack = { ...firstTrack, streamUrl: 'fresh-url' };
            (useStore.getState as jest.Mock).mockReturnValue({
                mode: 'standalone',
                cachedTrackIds: new Set(),
                offlineMode: false,
                saveQueue: jest.fn(),
                queue: {
                    items: [
                        { id: 'q1', track: { id: 't1' } as any, source: 'album' },
                        { id: 'q2', track: secondTrack as any, source: 'album' },
                    ],
                    currentIndex: 1,
                },
            });
            (mobileScraperService.getAlbumDetails as jest.Mock).mockReturnValueOnce(firstAlbum);

            const firstLoad = mobilePlayerService.loadTrack(firstTrack as any, 45);
            const secondLoad = mobilePlayerService.loadTrack(secondTrack as any, 45);
            await expect(secondLoad).resolves.toBe(true);
            resolveFirstAlbum({ tracks: [{ title: 'Two', streamUrl: 'stale-url' }] });
            await expect(firstLoad).resolves.toBe(false);

            expect(TrackPlayer.setMediaItems).toHaveBeenCalledTimes(1);
            expect(TrackPlayer.setMediaItems).toHaveBeenCalledWith(
                expect.arrayContaining([
                    expect.objectContaining({ mediaId: '__beta_queue_previous__q1', extraPayload: expect.objectContaining({ remoteCommand: 'previous', queueIndex: 0 }) }),
                    expect.objectContaining({ mediaId: 'q1', extraPayload: { queueIndex: 0 } }),
                    expect.objectContaining({ mediaId: 'q2', url: 'fresh-url', extraPayload: { queueIndex: 1 } }),
                    expect.objectContaining({ mediaId: '__beta_queue_end__q2', extraPayload: expect.objectContaining({ remoteCommand: 'next', queueIndex: 1 }) }),
                ]),
                2
            );
            expect(mobilePlayerService.isLoadingTrack).toBe(false);
            expect(mobilePlayerService.isNativeTransitionCurrent(2, 'q2')).toBe(true);
            expect(mobilePlayerService.getPositionForSnapshot(0)).toBe(45);
            expect(mobilePlayerService.handleNativeMediaItemTransition(1, 'q1')).toBe(true);
            expect(mobilePlayerService.isNativeTransitionCurrent(1, 'q1')).toBe(false);
            expect(TrackPlayer.seekTo).not.toHaveBeenCalled();

            (TrackPlayer.getPlaybackState as jest.Mock).mockReturnValue(PlaybackState.Ready);
            mobilePlayerService.handlePlaybackStateChanged(PlaybackState.Ready);
            expect(TrackPlayer.seekTo).toHaveBeenCalledWith(45);
            expect(mobilePlayerService.isNativeTransitionCurrent(1, 'q1')).toBe(false);

            mockNativeQueue.splice(mockNativeQueue.length - 1, 0, { mediaId: 'q3' });
            mockActiveIndex = 3;
            expect(mobilePlayerService.handleNativeMediaItemTransition(3, 'q3')).toBe(false);
            expect(mobilePlayerService.getPositionForSnapshot(0)).toBe(0);

            mockNativeQueue = [];
            mockActiveIndex = null;
            expect(mobilePlayerService.isNativeTransitionCurrent(1, 'q1')).toBe(false);
        });

        it('queues a Play press until the matching resume seek is applied', async () => {
            (mobilePlayerService as any).isInitialized = true;
            const track = { id: 't1', title: 'One', streamUrl: 'url' };
            setMutableStoreState({
                mode: 'standalone',
                cachedTrackIds: new Set(),
                offlineMode: false,
                saveQueue: jest.fn(),
                userIntendedPause: true,
                volume: 0.8,
                currentTrack: track,
                currentTime: 45,
                queue: { items: [{ id: 'q1', track }], currentIndex: 0 },
            });
            (TrackPlayer.getPlaybackState as jest.Mock).mockReturnValue(PlaybackState.Buffering);

            await mobilePlayerService.loadTrack(track as any, 45);
            const playPromise = mobilePlayerService.play();
            await Promise.resolve();

            expect(TrackPlayer.play).not.toHaveBeenCalled();
            expect(useStore.getState().isPlaying).toBeUndefined();
            expect(TrackPlayer.seekTo).not.toHaveBeenCalled();

            (TrackPlayer.getPlaybackState as jest.Mock).mockReturnValue(PlaybackState.Ready);
            mobilePlayerService.handlePlaybackStateChanged(PlaybackState.Ready);
            await playPromise;

            expect(TrackPlayer.seekTo).toHaveBeenCalledWith(45);
            expect(TrackPlayer.play).toHaveBeenCalledTimes(1);
            expect(useStore.getState().isPlaying).toBe(true);
            expect((TrackPlayer.seekTo as jest.Mock).mock.invocationCallOrder[0])
                .toBeLessThan((TrackPlayer.play as jest.Mock).mock.invocationCallOrder[0]);
        });

        it('preserves a user seek made while the restored item is preparing', async () => {
            (mobilePlayerService as any).isInitialized = true;
            const track = { id: 't1', title: 'One', streamUrl: 'url' };
            (useStore.getState as jest.Mock).mockReturnValue({
                mode: 'standalone',
                cachedTrackIds: new Set(),
                offlineMode: false,
                saveQueue: jest.fn(),
                userIntendedPause: true,
                volume: 0.8,
                currentTrack: track,
                currentTime: 45,
                queue: { items: [{ id: 'q1', track }], currentIndex: 0 },
            });

            await mobilePlayerService.loadTrack(track as any, 45);
            mobilePlayerService.seek(90);
            expect(TrackPlayer.seekTo).not.toHaveBeenCalled();

            (TrackPlayer.getPlaybackState as jest.Mock).mockReturnValue(PlaybackState.Ready);
            mobilePlayerService.handlePlaybackStateChanged(PlaybackState.Ready);
            expect(TrackPlayer.seekTo).toHaveBeenCalledWith(90);
            expect(mobilePlayerService.getPositionForSnapshot(0)).toBe(90);
        });

        it('does not let a pending Play resume after Pause or Stop', async () => {
            (mobilePlayerService as any).isInitialized = true;
            const track = { id: 't1', title: 'One', streamUrl: 'url' };
            let currentState = {
                mode: 'standalone',
                cachedTrackIds: new Set<string>(),
                offlineMode: false,
                saveQueue: jest.fn(),
                userIntendedPause: true,
                volume: 0.8,
                currentTrack: track,
                currentTime: 45,
                queue: { items: [{ id: 'q1', track }], currentIndex: 0 },
            };
            (useStore.getState as jest.Mock).mockImplementation(() => currentState);

            await mobilePlayerService.loadTrack(track as any, 45);
            const playPromise = mobilePlayerService.play();
            await Promise.resolve();
            currentState = { ...currentState, userIntendedPause: true };
            await mobilePlayerService.pause();
            (TrackPlayer.getPlaybackState as jest.Mock).mockReturnValue(PlaybackState.Ready);
            mobilePlayerService.handlePlaybackStateChanged(PlaybackState.Ready);
            await playPromise;
            expect(TrackPlayer.play).not.toHaveBeenCalled();

            await mobilePlayerService.loadTrack(track as any, 45);
            const stoppedPlayPromise = mobilePlayerService.play();
            await Promise.resolve();
            await mobilePlayerService.stop();
            await stoppedPlayPromise;
            expect(TrackPlayer.play).not.toHaveBeenCalled();
        });

        it('should discard a standalone load that finishes after switching to remote mode', async () => {
            let resolveAlbum!: (value: { tracks: Array<{ title: string; streamUrl: string }> }) => void;
            const albumPromise = new Promise<{ tracks: Array<{ title: string; streamUrl: string }> }>(resolve => {
                resolveAlbum = resolve;
            });
            let mode: 'standalone' | 'remote' = 'standalone';
            const track = { id: '1', title: 'T', bandcampUrl: 'https://album' };
            (useStore.getState as jest.Mock).mockImplementation(() => ({
                mode,
                cachedTrackIds: new Set(),
                offlineMode: false,
                saveQueue: jest.fn(),
                queue: { items: [{ id: '1', track: track as any, source: 'album' }], currentIndex: 0 },
            }));
            (mobileScraperService.getAlbumDetails as jest.Mock).mockReturnValueOnce(albumPromise);

            const loadPromise = mobilePlayerService.loadTrack(track as any);
            mode = 'remote';
            resolveAlbum({ tracks: [{ title: 'T', streamUrl: 'url' }] });

            await expect(loadPromise).resolves.toBe(false);
            expect(useStore.setState).not.toHaveBeenCalledWith(expect.objectContaining({ currentTrack: expect.anything() }));

            (useStore.getState as jest.Mock).mockReturnValue({
                cachedTrackIds: new Set(),
                offlineMode: false,
                saveQueue: jest.fn(),
                volume: 0.8,
                isPlaying: false,
                currentTrack: null,
                currentTime: 0,
                repeatMode: 'off',
                isShuffled: false,
                queue: { items: [], currentIndex: 0 },
            });
        });

        it('should fetch stream url for radio show', async () => {
            const track = { id: 'r1', title: 'Radio', bandcampUrl: 'https://bandcamp.com?show=50' };
            (useStore.getState as jest.Mock).mockReturnValue({ cachedTrackIds: new Set(), offlineMode: false, saveQueue: jest.fn(), queue: { items: [{ id: 'r1', track: track as any, source: 'radio' }], currentIndex: 0 } });

            (mobileScraperService.getStationStreamUrl as jest.Mock).mockResolvedValueOnce({ streamUrl: 'radio_url', duration: 7200 });

            const success = await mobilePlayerService.loadTrack(track as any);

            expect(success).toBe(true);
            expect(mobileScraperService.getStationStreamUrl).toHaveBeenCalledWith('50');
            expect(TrackPlayer.setMediaItems).toHaveBeenCalledWith(
                expect.arrayContaining([
                    expect.objectContaining({ mediaId: '__beta_queue_previous__r1', extraPayload: expect.objectContaining({ remoteCommand: 'previous', queueIndex: 0 }) }),
                    expect.objectContaining({ url: 'radio_url', extraPayload: { queueIndex: 0 } }),
                    expect.objectContaining({ mediaId: '__beta_queue_end__r1', extraPayload: expect.objectContaining({ remoteCommand: 'next', queueIndex: 0 }) }),
                ]),
                1
            );
        });

        it('should fetch album details to find stream url', async () => {
            const track = { id: 't1', title: 'Song 1', bandcampUrl: 'https://album' };
            (useStore.getState as jest.Mock).mockReturnValue({ cachedTrackIds: new Set(), offlineMode: false, saveQueue: jest.fn(), queue: { items: [{ id: 't1', track: track as any, source: 'album' }], currentIndex: 0 } });

            (mobileScraperService.getAlbumDetails as jest.Mock).mockResolvedValueOnce({
                tracks: [{ title: 'Song 1', streamUrl: 'album_stream' }]
            });

            const success = await mobilePlayerService.loadTrack(track as any);

            expect(success).toBe(true);
            expect(TrackPlayer.setMediaItems).toHaveBeenCalledWith(
                expect.arrayContaining([
                    expect.objectContaining({ mediaId: '__beta_queue_previous__t1', extraPayload: expect.objectContaining({ remoteCommand: 'previous', queueIndex: 0 }) }),
                    expect.objectContaining({ url: 'album_stream', extraPayload: { queueIndex: 0 } }),
                    expect.objectContaining({ mediaId: '__beta_queue_end__t1', extraPayload: expect.objectContaining({ remoteCommand: 'next', queueIndex: 0 }) }),
                ]),
                1
            );
        });

        it('should fall back to single track if name mismatch but only 1 track', async () => {
            const track = { id: 't1', title: 'Unknown', bandcampUrl: 'https://album' };
            (useStore.getState as jest.Mock).mockReturnValue({ cachedTrackIds: new Set(), offlineMode: false, saveQueue: jest.fn(), queue: { items: [{ id: 't1', track: track as any, source: 'album' }], currentIndex: 0 } });

            (mobileScraperService.getAlbumDetails as jest.Mock).mockResolvedValueOnce({
                tracks: [{ title: 'Actual Name', streamUrl: 'fallback_stream' }]
            });

            const success = await mobilePlayerService.loadTrack(track as any);

            expect(success).toBe(true);
            expect(TrackPlayer.setMediaItems).toHaveBeenCalledWith(
                expect.arrayContaining([
                    expect.objectContaining({ mediaId: '__beta_queue_previous__t1', extraPayload: expect.objectContaining({ remoteCommand: 'previous', queueIndex: 0 }) }),
                    expect.objectContaining({ url: 'fallback_stream', extraPayload: { queueIndex: 0 } }),
                    expect.objectContaining({ mediaId: '__beta_queue_end__t1', extraPayload: expect.objectContaining({ remoteCommand: 'next', queueIndex: 0 }) }),
                ]),
                1
            );
        });

        it('should fail and set error if stream not found', async () => {
            const track = { id: 't1', title: 'Broken' };

            const success = await mobilePlayerService.loadTrack(track as any);

            expect(success).toBe(false);
            expect(useStore.setState).toHaveBeenCalledWith({ collectionError: '"Broken" is unreleased (pre-order track)' });
        });

        it('should fail and set error on exception', async () => {
            const previousTrack = { id: 'previous', title: 'Previous', streamUrl: 'previous-url' };
            const track = { id: 't1', title: 'Fail', streamUrl: 'url' };
            setMutableStoreState({
                cachedTrackIds: new Set(),
                offlineMode: false,
                saveQueue: jest.fn(),
                volume: 0.8,
                isPlaying: true,
                currentTrack: previousTrack,
                currentTime: 24,
                duration: 100,
                collectionError: null,
                repeatMode: 'off',
                isShuffled: false,
                queue: {
                    items: [
                        { id: 'queue-previous', track: previousTrack, source: 'album' },
                        { id: 'queue-fail', track, source: 'album' },
                    ],
                    currentIndex: 1,
                },
            });
            mockNativeQueue = [{ mediaId: 'queue-previous', extraPayload: { queueIndex: 0 } }];
            mockActiveIndex = 0;
            (TrackPlayer.setMediaItems as jest.Mock).mockImplementationOnce(() => { throw new Error('Crash'); });

            const success = await mobilePlayerService.loadTrack(track as any);
            const state = useStore.getState();

            expect(success).toBe(false);
            expect(state.currentTrack).toBe(previousTrack);
            expect(state.currentTime).toBe(24);
            expect(state.queue.currentIndex).toBe(1);
            expect(state.collectionError).toBe('Failed to load track.');
            expect(mockNativeQueue).toEqual([{ mediaId: 'queue-previous', extraPayload: { queueIndex: 0 } }]);
        });

        it('should abort if current track in queue does not match track being loaded', async () => {
            const track = { id: 't1', title: 'T', streamUrl: 'url', duration: 100 };
            (useStore.getState as jest.Mock).mockReturnValue({
                cachedTrackIds: new Set(),
                offlineMode: false,
                saveQueue: jest.fn(),
                queue: {
                    items: [
                        { id: 't1', track: track as any, source: 'album' },
                        { id: 't2', track: { id: 't2', title: 'T2' } as any, source: 'album' }
                    ],
                    currentIndex: 1
                }
            });

            const success = await mobilePlayerService.loadTrack(track as any);

            expect(success).toBe(false);
            expect(TrackPlayer.setMediaItems).not.toHaveBeenCalled();
        });

        it('should load track directly if queue is empty', async () => {
            const track = { id: 't-empty', title: 'Single Track', streamUrl: 'url', duration: 200 };
            (useStore.getState as jest.Mock).mockReturnValue({
                cachedTrackIds: new Set(),
                offlineMode: false,
                saveQueue: jest.fn(),
                queue: { items: [], currentIndex: -1 }
            });

            const success = await mobilePlayerService.loadTrack(track as any);

            expect(success).toBe(true);
            expect(TrackPlayer.setMediaItems).toHaveBeenCalledWith(
                [
                    expect.objectContaining({ mediaId: '__beta_queue_previous__t-empty', extraPayload: expect.objectContaining({ remoteCommand: 'previous', queueIndex: 0 }) }),
                    expect.objectContaining({ mediaId: 't-empty', url: 'url', title: 'Single Track', artist: 'Unknown Artist', duration: 200, extraPayload: { queueIndex: 0 } }),
                    expect.objectContaining({ mediaId: '__beta_queue_end__t-empty', url: 'url', extraPayload: expect.objectContaining({ remoteCommand: 'next', queueIndex: 0 }) }),
                ],
                1
            );
        });

    });

    describe('lazy URL resolution', () => {
        function setResolverState(options: { offlineMode?: boolean; cached?: boolean; mode?: 'standalone' | 'remote' } = {}) {
            const track = {
                id: 'track-1',
                title: 'Track One',
                artist: 'Artist',
                album: 'Album',
                bandcampUrl: 'https://artist.bandcamp.com/album/album',
                streamUrl: '',
            };
            const queueItem = { id: 'queue-1', track, source: 'album' };
            setMutableStoreState({
                mode: options.mode || 'standalone',
                cachedTrackIds: options.cached ? new Set(['track-1']) : new Set(),
                offlineMode: options.offlineMode || false,
                saveQueue: jest.fn(),
                volume: 0.8,
                isPlaying: true,
                currentTrack: track,
                currentTime: 10,
                duration: 90,
                repeatMode: 'off',
                isShuffled: false,
                queue: { items: [queueItem], currentIndex: 0 },
            });
            mockNativeQueue = [{ mediaId: 'queue-1', extraPayload: { queueIndex: 0 } }];
            mockActiveIndex = 0;
            return { track, queueItem };
        }

        it('resolves Bandcamp URLs and updates the matching native and app queue item', async () => {
            const { track } = setResolverState();
            (mobileScraperService.getAlbumDetails as jest.Mock).mockResolvedValueOnce({
                tracks: [{ id: 'track-1', title: 'Track One', streamUrl: 'https://audio.example/track-1.mp3' }],
            });

            await mobilePlayerService.handleTracksNeedUpdate([{ id: 'queue-1' }]);

            expect(TrackPlayer.replaceMediaItem).toHaveBeenCalledWith(0, expect.objectContaining({
                mediaId: 'queue-1',
                url: 'https://audio.example/track-1.mp3',
            }));
            expect(useStore.getState().queue.items[0].track.streamUrl).toBe('https://audio.example/track-1.mp3');
            expect(useStore.getState().currentTrack?.streamUrl).toBe('https://audio.example/track-1.mp3');
            expect(track.streamUrl).toBe('');
        });

        it('uses cached audio in offline mode and does not scrape Bandcamp', async () => {
            setResolverState({ offlineMode: true, cached: true });
            (mobileCacheService.getCachedUri as jest.Mock).mockResolvedValueOnce('file:///cache/track-1.mp3');

            await mobilePlayerService.handleTracksNeedUpdate([{ id: 'queue-1' }]);

            expect(TrackPlayer.replaceMediaItem).toHaveBeenCalledWith(0, expect.objectContaining({
                url: 'file:///cache/track-1.mp3',
            }));
            expect(mobileScraperService.getAlbumDetails).not.toHaveBeenCalled();
        });

        it('leaves uncached tracks untouched while offline', async () => {
            setResolverState({ offlineMode: true });

            await mobilePlayerService.handleTracksNeedUpdate([{ id: 'queue-1' }]);

            expect(mobileCacheService.getCachedUri).not.toHaveBeenCalled();
            expect(mobileScraperService.getAlbumDetails).not.toHaveBeenCalled();
            expect(TrackPlayer.replaceMediaItem).not.toHaveBeenCalled();
        });

        it('ignores an asynchronous URL result after mode changes', async () => {
            setResolverState();
            let resolveDetails!: (value: { tracks: Array<{ title: string; streamUrl: string }> }) => void;
            (mobileScraperService.getAlbumDetails as jest.Mock).mockReturnValueOnce(new Promise(resolve => {
                resolveDetails = resolve;
            }));

            const resolution = mobilePlayerService.handleTracksNeedUpdate([{ id: 'queue-1' }]);
            useStore.setState({ mode: 'remote' } as any);
            resolveDetails({ tracks: [{ title: 'Track One', streamUrl: 'https://audio.example/stale.mp3' }] });
            await resolution;

            expect(TrackPlayer.replaceMediaItem).not.toHaveBeenCalled();
            expect(useStore.getState().queue.items[0].track.streamUrl).toBe('');
        });

        it('marks an unresolved active track unavailable and skips through app queue logic', async () => {
            const { track } = setResolverState();
            (mobileScraperService.getAlbumDetails as jest.Mock).mockResolvedValueOnce(null);
            const nextSpy = jest.spyOn(mobilePlayerService, 'next').mockResolvedValue(undefined);

            await mobilePlayerService.handleTracksNeedUpdate([{ id: 'queue-1' }]);

            expect(useStore.getState().queue.items[0].track.hasStream).toBe(false);
            expect(useStore.getState().collectionError).toContain(track.title);
            expect(nextSpy).toHaveBeenCalledTimes(1);
            expect(TrackPlayer.replaceMediaItem).not.toHaveBeenCalled();
        });
    });
});
