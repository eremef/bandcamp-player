import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { PlayerService } from "./player.service";
import { CacheService } from "./cache.service";
import { ScrobblerService } from "./scrobbler.service";
import { ScraperService } from "./scraper.service";
import { CastService } from "./cast.service";
import { Database } from "../database/database";
import { Track } from "../../shared/types";
import { EventEmitter } from "events";

// Mock dependencies
vi.mock("./cache.service");
vi.mock("./scrobbler.service");
vi.mock("./scraper.service");
vi.mock("./cast.service");
vi.mock("../database/database");

// Mock electron
vi.mock("electron", () => ({
  powerSaveBlocker: {
    start: vi.fn().mockReturnValue(1),
    stop: vi.fn(),
    isStarted: vi.fn().mockReturnValue(true),
  },
}));

describe("PlayerService", () => {
  let playerService: PlayerService;
  let mockCacheService: any;
  let mockScrobblerService: any;
  let mockScraperService: any;
  let mockCastService: any;
  let mockDatabase: any;

  const mockTrack: Track = {
    id: "1",
    title: "Test Track",
    artist: "Test Artist",
    album: "Test Album",
    duration: 100,
    artworkUrl: "",
    streamUrl: "https://t4.bcbits.com/stream/test",
    bandcampUrl: "",
    isCached: false,
  };

  beforeEach(() => {
    // Setup mocks
    mockCacheService = {
      getCachedPath: vi.fn(),
      isCached: vi.fn().mockReturnValue(false),
    };
    mockScrobblerService = {
      updateNowPlaying: vi.fn(),
      scrobble: vi.fn(),
    };
    mockScraperService = {
      getStationStreamUrl: vi
        .fn()
        .mockResolvedValue({ streamUrl: "http://default.stream", duration: 0 }),
      getTrackStreamUrl: vi.fn().mockResolvedValue("http://default.stream"),
      getDiscoveryOwnedAlbum: vi.fn().mockReturnValue(null),
      getDiscoveryAlbumDetails: vi.fn(),
    };

    // Make cast service an EventEmitter for listener tests
    mockCastService = Object.assign(new EventEmitter(), {
      play: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      playAndWait: vi.fn().mockResolvedValue(true),
      pauseAndWait: vi.fn().mockResolvedValue(true),
      resumeAndWait: vi.fn().mockResolvedValue(true),
      waitForPlaybackState: vi.fn().mockResolvedValue({ playerState: "PLAYING", currentTime: 37 }),
      getActualPlaybackState: vi.fn().mockResolvedValue("PLAYING"),
      stop: vi.fn(),
      seek: vi.fn(),
      setVolume: vi.fn(),
      setMuted: vi.fn(),
      getConnectedDevice: vi.fn().mockReturnValue(null),
    });

    mockDatabase = {
      getSettings: vi.fn().mockReturnValue({ defaultVolume: 0.5 }),
      setSettings: vi.fn(),
    };

    playerService = new PlayerService(
      mockCacheService as unknown as CacheService,
      mockScrobblerService as unknown as ScrobblerService,
      mockScraperService as unknown as ScraperService,
      mockCastService as unknown as CastService,
      mockDatabase as unknown as Database,
    );

    vi.spyOn(console, "log").mockImplementation(() => { });
    vi.spyOn(console, "error").mockImplementation(() => { });
    vi.spyOn(console, "warn").mockImplementation(() => { });
  });

  it('publishes a new discovery playback revision after a seek', async () => {
    await playerService.play(mockTrack, true);
    const before = playerService.getDiscoveryPlaybackSnapshot();
    const publishedStates: any[] = [];
    playerService.on('state-changed', state => publishedStates.push(state));

    playerService.seek(42);

    const after = playerService.getDiscoveryPlaybackSnapshot();
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(playerService.getState().discoveryPlaybackRevision).toBe(after.revision);
    expect(publishedStates.at(-1)).toMatchObject({ discoveryPlaybackRevision: after.revision });
    await expect(playerService.pauseForDiscoveryPreview(mockTrack.id, before.revision)).resolves.toBe('changed');
    expect(playerService.getState()).toMatchObject({ isPlaying: true, currentTrack: { id: mockTrack.id } });
  });

  it('does not pause a changed output and keeps metadata-only album actions read-only', async () => {
    const track = { ...mockTrack };
    await playerService.play(track, true);
    const before = playerService.getDiscoveryPlaybackSnapshot();

    await expect(playerService.pauseForDiscoveryPreview(track.id, before.revision - 1)).resolves.toBe('changed');
    expect(playerService.getState()).toMatchObject({ isPlaying: true, currentTrack: { id: track.id } });
    expect(mockCastService.pauseAndWait).not.toHaveBeenCalled();

    mockCastService.emit('status-changed', { status: 'connected' });
    await new Promise(resolve => setTimeout(resolve, 0));
    const castingSnapshot = playerService.getDiscoveryPlaybackSnapshot();
    mockCastService.emit('status-changed', { status: 'disconnected' });
    await new Promise(resolve => setTimeout(resolve, 0));
    await expect(playerService.pauseForDiscoveryPreview(track.id, castingSnapshot.revision)).resolves.toBe('changed');
    expect(mockCastService.pauseAndWait).not.toHaveBeenCalled();

    mockScraperService.getDiscoveryAlbumDetails.mockResolvedValue({
      status: 'ok',
      album: { id: 'unowned', title: 'Unowned', tracks: [], trackCount: 0 },
      eligibility: 'metadata-only',
    });
    const queueBefore = playerService.getQueue();
    const action = await playerService.applyDiscoveryAlbumAction('https://artist.bandcamp.com/album/unowned', 'queue-album');

    expect(action).toEqual({ status: 'error', code: 'not-eligible' });
    expect(playerService.getQueue()).toEqual(queueBefore);
    expect(mockScraperService.getDiscoveryAlbumDetails).toHaveBeenCalledTimes(1);
  });

  it('dispatches one cast pause and confirms it within the remaining preview budget', async () => {
    const track = { ...mockTrack };
    await playerService.play(track, true);
    mockCastService.emit('status-changed', { status: 'connected' });
    await new Promise(resolve => setTimeout(resolve, 0));
    mockCastService.waitForPlaybackState.mockResolvedValue({ playerState: 'PAUSED' });
    const snapshot = playerService.getDiscoveryPlaybackSnapshot();

    await expect(playerService.pauseForDiscoveryPreview(track.id, snapshot.revision, 250)).resolves.toBe('paused');

    expect(mockCastService.pause).toHaveBeenCalledTimes(1);
    expect(mockCastService.pauseAndWait).not.toHaveBeenCalled();
    expect(mockCastService.waitForPlaybackState).toHaveBeenCalledWith('PAUSED', expect.any(Number));
    expect(playerService.getState()).toMatchObject({ isPlaying: false, currentTrack: { id: track.id } });
  });

  it('reports already-idle only after the current renderer confirms pause', async () => {
    const track = { ...mockTrack };
    await playerService.play(track, true);
    playerService.pause();
    const confirmationId = playerService.getState().playbackConfirmationId!;
    playerService.reportLocalPlaybackStatus(track.id, confirmationId, false, 12);
    const snapshot = playerService.getDiscoveryPlaybackSnapshot();

    await expect(playerService.pauseForDiscoveryPreview(track.id, snapshot.revision)).resolves.toBe('already-idle');
    expect(mockCastService.pause).not.toHaveBeenCalled();
    expect(playerService.getState()).toMatchObject({ isPlaying: false, currentTrack: { id: track.id }, currentTime: 12 });
  });

  it('confirms an active local preview pause while preserving position and queue', async () => {
    const track = { ...mockTrack };
    const queuedTrack = { ...mockTrack, id: 'queued-track', title: 'Queued Track' };
    await playerService.play(track, true);
    playerService.updateTime(42, 100);
    playerService.addToQueue(queuedTrack);
    const before = playerService.getDiscoveryPlaybackSnapshot();
    const queueBefore = playerService.getQueue();

    const pending = playerService.pauseForDiscoveryPreview(track.id, before.revision);
    await vi.waitFor(() => expect((playerService as any).localPlaybackWaiters.size).toBe(1));
    const pauseConfirmationId = playerService.getState().playbackConfirmationId!;
    playerService.reportLocalPlaybackStatus(track.id, pauseConfirmationId, false, 42);

    await expect(pending).resolves.toBe('paused');
    expect(playerService.getState()).toMatchObject({
      currentTrack: { id: track.id },
      currentTime: 42,
      isPlaying: false,
      queue: queueBefore,
    });
    expect(playerService.getQueue()).toEqual(queueBefore);
  });

  it('does not re-pause after an explicit resume while preview pause confirmation is pending', async () => {
    const track = { ...mockTrack };
    const queuedTrack = { ...mockTrack, id: 'queued-track', title: 'Queued Track' };
    await playerService.play(track, true);
    playerService.updateTime(42, 100);
    playerService.addToQueue(queuedTrack);
    const queueBefore = playerService.getQueue();
    const before = playerService.getDiscoveryPlaybackSnapshot();

    const pending = playerService.pauseForDiscoveryPreview(track.id, before.revision, 50);
    await vi.waitFor(() => expect((playerService as any).localPlaybackWaiters.size).toBe(1));
    const pauseConfirmationId = playerService.getState().playbackConfirmationId!;

    await playerService.play();
    const resumeConfirmationId = playerService.getState().playbackConfirmationId!;
    playerService.reportLocalPlaybackStatus(track.id, resumeConfirmationId, true, 42);
    playerService.reportLocalPlaybackStatus(track.id, pauseConfirmationId, false, 42);

    await expect(pending).resolves.toBe('changed');
    expect(playerService.getState()).toMatchObject({
      currentTrack: { id: track.id },
      currentTime: 42,
      isPlaying: true,
      queue: queueBefore,
    });
    expect(playerService.getQueue()).toEqual(queueBefore);
  });

  it('does not mutate playback or queue when Discovery action preparation expires', async () => {
    await playerService.play({ ...mockTrack }, true);
    const queueBefore = playerService.getQueue();
    const stateBefore = playerService.getState();
    const versionsBefore = playerService.getHandoffVersions();
    const ownedAlbum = {
      id: 'owned-album',
      title: 'Owned Album',
      artist: 'Artist',
      bandcampUrl: 'https://artist.bandcamp.com/album/owned-album',
      tracks: [{ ...mockTrack, id: 'owned-track', hasStream: true }],
      trackCount: 1,
    };
    mockScraperService.getDiscoveryOwnedAlbum.mockReturnValue(ownedAlbum);
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    mockScraperService.getDiscoveryAlbumDetails.mockImplementation(async () => {
      now += 25;
      return { status: 'ok', album: ownedAlbum, eligibility: 'metadata-only' };
    });

    const result = await playerService.applyDiscoveryAlbumAction(
      ownedAlbum.bandcampUrl,
      'play-album',
      now + 10,
    ).finally(() => clock.mockRestore());

    expect(result).toEqual({ status: 'error', code: 'timed-out' });
    expect(playerService.getQueue()).toEqual(queueBefore);
    expect(playerService.getState()).toMatchObject({
      currentTrack: stateBefore.currentTrack,
      currentTime: stateBefore.currentTime,
      isPlaying: stateBefore.isPlaying,
    });
    expect(mockScraperService.getDiscoveryAlbumDetails).toHaveBeenCalledTimes(1);
    expect(playerService.getHandoffVersions()).toEqual(versionsBefore);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('commits the exact duplicate queue occurrence after a fresh local playback acknowledgement', async () => {
    playerService.setRepeat('all');
    playerService.toggleShuffle();
    const versions = playerService.getHandoffVersions();
    const incoming = [
      { id: 'queue-1', track: { ...mockTrack }, source: 'collection' as const },
      { id: 'queue-2', track: { ...mockTrack }, source: 'playlist' as const },
    ];

    const transfer = playerService.replaceQueueForHandoff(incoming, 1, 37, versions.queueVersion, versions.actionVersion, true);
    await vi.waitFor(() => expect((playerService as any).localPlaybackWaiters.size).toBe(1));
    const confirmationId = playerService.getState().playbackConfirmationId!;
    playerService.reportLocalPlaybackStatus(mockTrack.id, confirmationId, true, 37);

    await expect(transfer).resolves.toMatchObject({ success: true });
    expect(playerService.getQueue()).toMatchObject({
      currentIndex: 1,
      items: [{ id: 'queue-1' }, { id: 'queue-2' }],
    });
    expect(playerService.getState()).toMatchObject({
      currentTrack: { id: mockTrack.id },
      currentTime: 37,
      isPlaying: true,
      repeatMode: 'all',
      isShuffled: true,
    });
  });

  it('still pauses when local output is briefly false but main playback remains active', async () => {
    await playerService.play(mockTrack, true);
    const versions = playerService.getHandoffVersions();
    const currentToken = playerService.getState().playbackConfirmationId!;
    playerService.reportLocalPlaybackStatus(mockTrack.id, currentToken, false, 12);

    const pause = playerService.pauseForQueueHandoff(mockTrack.id, versions.queueVersion, versions.actionVersion);
    await vi.waitFor(() => expect((playerService as any).localPlaybackWaiters.size).toBe(1));
    const pauseToken = playerService.getState().playbackConfirmationId!;
    playerService.reportLocalPlaybackStatus(mockTrack.id, pauseToken, false, 17);

    await expect(pause).resolves.toMatchObject({ success: true, wasPlaying: true, position: 17 });
  });

  it('requires a cast pause acknowledgement and restores the queue when cast start is not confirmed', async () => {
    await playerService.play(mockTrack, true);
    mockCastService.emit('status-changed', { status: 'connected' });
    await new Promise(resolve => setTimeout(resolve, 0));

    const versions = playerService.getHandoffVersions();
    mockCastService.getActualPlaybackState.mockResolvedValue('PLAYING');
    mockCastService.pauseAndWait.mockResolvedValue(true);
    const pause = await playerService.pauseForQueueHandoff(mockTrack.id, versions.queueVersion, versions.actionVersion);
    expect(pause).toMatchObject({ success: true, wasPlaying: true, trackId: mockTrack.id });

    mockCastService.waitForPlaybackState.mockResolvedValue(null);
    mockCastService.playAndWait.mockResolvedValue(true);
    const incomingTrack = {
      ...mockTrack,
      id: 'track-2',
      title: 'Track Two',
      streamUrl: 'https://t4.bcbits.com/stream/track-2',
    };
    const transferVersions = playerService.getHandoffVersions();
    const result = await playerService.replaceQueueForHandoff(
      [{ id: 'incoming-1', source: 'collection', track: incomingTrack }],
      0,
      37,
      transferVersions.queueVersion,
      transferVersions.actionVersion,
      true,
    );

    expect(result.success).toBe(false);
    expect(mockCastService.play).toHaveBeenCalledWith(incomingTrack, 37);
    expect(mockCastService.pauseAndWait).toHaveBeenCalledTimes(2);
    expect(playerService.getQueue().items).toMatchObject([{ track: { id: mockTrack.id } }]);
    expect(playerService.getState()).toMatchObject({ currentTrack: { id: mockTrack.id }, isPlaying: false });
  });

  describe("Cast Listeners", () => {
    it("should handle status-changed to connected", async () => {
      playerService.play(mockTrack);
      mockCastService.emit("status-changed", { status: "connected" });

      expect(playerService.getState().isCasting).toBe(true);
      expect(mockScraperService.getTrackStreamUrl).toHaveBeenCalledWith(
        mockTrack,
      );

      // Wait for promise resolution
      await new Promise((r) => setTimeout(r, 0));
      expect(mockCastService.play).toHaveBeenCalledWith(mockTrack, 0);
    });

    it("should handle failed track stream refresh on cast connect", async () => {
      playerService.play(mockTrack);
      mockScraperService.getTrackStreamUrl.mockRejectedValue(
        new Error("Network error"),
      );

      mockCastService.emit("status-changed", { status: "connected" });
      await new Promise((r) => setTimeout(r, 0));

      expect(mockCastService.play).toHaveBeenCalledWith(mockTrack, 0); // Play anyway with old URL
    });

    it("should handle finished event when casting", () => {
      playerService.play(mockTrack);
      mockCastService.emit("status-changed", { status: "connected" });

      vi.spyOn(playerService as any, "handleTrackEnd");
      mockCastService.emit("finished");

      expect((playerService as any).handleTrackEnd).toHaveBeenCalled();
    });

    it("should handle device-status event when casting", () => {
      mockCastService.emit("status-changed", { status: "connected" });
      mockCastService.emit("device-status", { currentTime: 50, duration: 200 });

      const state = playerService.getState();
      expect(state.currentTime).toBe(50);
      expect(state.duration).toBe(200);
    });

    it("should handle error event when casting", () => {
      playerService.play(mockTrack);
      mockCastService.emit("status-changed", { status: "connected" });

      mockCastService.emit("error", new Error("Cast Error"));

      const state = playerService.getState();
      expect(state.isPlaying).toBe(false);
      expect(state.isCasting).toBe(false);
      expect(state.error).toContain("Cast Error");
    });
  });

  describe("Playback Control", () => {
    it("should play a track directly and add it to the queue", async () => {
      await playerService.play(mockTrack);
      const state = playerService.getState();
      expect(state.isPlaying).toBe(true);
      expect(state.currentTrack).toEqual(mockTrack);
      expect(state.queue.items).toHaveLength(1);
      expect(state.queue.currentIndex).toBe(0);
      expect(mockScrobblerService.updateNowPlaying).toHaveBeenCalledWith(
        mockTrack,
      );
    });

    it("should resume playback if already playing a track", async () => {
      await playerService.play(mockTrack);
      playerService.pause();
      await playerService.play();
      expect(playerService.getState().isPlaying).toBe(true);
    });

    it("should play next from queue if clearQueueBefore is false", async () => {
      const track1 = { ...mockTrack, id: "1" };
      const track2 = { ...mockTrack, id: "2" };
      await playerService.play(track1, true);
      await playerService.play(track2, false);

      const state = playerService.getState();
      expect(state.queue.items).toHaveLength(2);
      expect(state.queue.currentIndex).toBe(1);
    });

    it("should refresh stream URL if track id starts with radio-", async () => {
      const radioTrack = { ...mockTrack, id: "radio-123", streamUrl: "old" };
      mockScraperService.getTrackStreamUrl.mockResolvedValue("new");

      await playerService.play(radioTrack);
      expect(mockScraperService.getTrackStreamUrl).toHaveBeenCalled();
      expect(playerService.getState().currentTrack?.streamUrl).toBe("new");
    });

    it("should handle updateNowPlaying error", async () => {
      mockScrobblerService.updateNowPlaying.mockImplementation(() => {
        throw new Error("Update err");
      });
      await playerService.play(mockTrack);
      expect(playerService.getState().isPlaying).toBe(true);
    });

    it("should warn when playing an empty queue", async () => {
      vi.spyOn(console, "warn");
      await playerService.play();
      expect(console.warn).toHaveBeenCalledWith(
        "[PlayerService] play called but nothing to play",
      );
    });

    it("should stop playback and clear state", async () => {
      await playerService.play(mockTrack);
      playerService.stop();
      const state = playerService.getState();
      expect(state.isPlaying).toBe(false);
      expect(state.currentTrack).toBeNull();
      expect(state.currentTime).toBe(0);
    });

    it("should attempt stream URL refresh on reportPlaybackError for non-cached track", async () => {
      const staleTrack = { ...mockTrack, id: "stale-1", streamUrl: "http://expired.stream/1" };
      await playerService.play(staleTrack, true);

      mockScraperService.getTrackStreamUrl.mockResolvedValue("http://fresh.stream/1");

      await playerService.reportPlaybackError("stale-1");

      expect(mockScraperService.getTrackStreamUrl).toHaveBeenCalledWith(staleTrack);
      expect(playerService.getState().currentTrack?.streamUrl).toBe("http://fresh.stream/1");
      expect(playerService.getState().isPlaying).toBe(true);
    });

    it("should auto-skip to next track if stream refresh fails on reportPlaybackError", async () => {
      vi.useFakeTimers();
      const track1 = { ...mockTrack, id: "t1", streamUrl: "http://expired.stream/1" };
      const track2 = { ...mockTrack, id: "t2", streamUrl: "http://valid.stream/2" };
      await playerService.play(track1, true);
      playerService.addToQueue(track2);

      mockScraperService.getTrackStreamUrl.mockRejectedValue(new Error("403 Forbidden"));

      await playerService.reportPlaybackError("t1");

      expect(playerService.getState().isPlaying).toBe(false);
      expect(playerService.getState().error).toContain("Stream URL expired");

      vi.advanceTimersByTime(1600);
      await vi.runAllTimersAsync();

      expect(playerService.getState().currentTrack?.id).toBe("t2");
      vi.useRealTimers();
    });
  });

  describe("Time Updates & Scrobbling", () => {
    it("should update time and fire scrobble if past threshold", async () => {
      await playerService.play(mockTrack);

      // Advance time manually to bypass actual time passage
      (playerService as any).scrobbleStartTime = Date.now() - 60000;

      playerService.updateTime(51, 100); // Past 50%

      expect(playerService.getState().currentTime).toBe(51);
      expect(mockScrobblerService.scrobble).toHaveBeenCalledWith(mockTrack);
    });

    it("should handle track end and play next", async () => {
      const track1 = { ...mockTrack, id: "1" };
      const track2 = { ...mockTrack, id: "2" };
      await playerService.play(track1, true);
      playerService.addToQueue(track2);

      playerService.updateTime(50, 100);
      playerService.handleTrackEnd();

      expect(playerService.getState().currentTrack?.id).toBe("2");
    });

    it("should repeat track on end if repeatMode is one", async () => {
      const track1 = { ...mockTrack, id: "1" };
      await playerService.play(track1, true);
      playerService.setRepeat("one");
      vi.spyOn(playerService, "seek");

      playerService.handleTrackEnd();

      expect(playerService.seek).toHaveBeenCalledWith(0);
      expect(playerService.getState().currentTrack?.id).toBe("1");
    });

    it("should seek to specific time", async () => {
      await playerService.play(mockTrack);
      playerService.updateTime(0, 100);
      playerService.seek(50);
      expect(playerService.getState().currentTime).toBe(50);
    });

    it("keeps finished playback timing when a late renderer update arrives", async () => {
      await playerService.play(mockTrack, true);
      await playerService.next();
      playerService.updateTime(42, Number.NaN);
      expect(playerService.getState()).toMatchObject({ currentTrack: null, currentTime: 0, duration: 0, isPlaying: false });
    });

    it("should not update local time from renderer if casting", () => {
      playerService.play(mockTrack);
      mockCastService.emit("status-changed", { status: "connected" });

      playerService.updateTime(10, 100);

      expect(playerService.getState().currentTime).toBe(0);
    });
  });

  describe("Queue Management", () => {
    it("should add multiple tracks to queue reverse order when playNext=true", () => {
      const tracks = [
        { ...mockTrack, id: "1" },
        { ...mockTrack, id: "2" },
        { ...mockTrack, id: "3" },
      ];
      // Prime queue
      playerService.addToQueue({ ...mockTrack, id: "0" });
      playerService.playIndex(0);

      playerService.addTracksToQueue(tracks, "collection", true);

      const q = playerService.getQueue().items;
      expect(q[1].track.id).toBe("1");
      expect(q[2].track.id).toBe("2");
      expect(q[3].track.id).toBe("3");
    });

    it("should remove currently playing track", async () => {
      playerService.addToQueue(mockTrack);
      playerService.playIndex(0);

      const qid = playerService.getQueue().items[0].id;
      playerService.removeFromQueue(qid);

      expect(playerService.getState().isPlaying).toBe(false);
      expect(playerService.getQueue().items).toHaveLength(0);
    });

    it("should handle previous correctly depending on time and queue", async () => {
      const track1 = { ...mockTrack, id: "1" };
      const track2 = { ...mockTrack, id: "2" };
      playerService.addToQueue(track1);
      playerService.addToQueue(track2);
      playerService.playIndex(1);

      // Time > 3 resets current track
      playerService.updateTime(5, 100);
      await playerService.previous();
      expect(playerService.getState().currentTime).toBe(0);
      expect(playerService.getState().currentTrack?.id).toBe("2");

      // Time < 3 goes to previous track
      playerService.updateTime(1, 100);
      await playerService.previous();
      expect(playerService.getState().currentTrack?.id).toBe("1");

      // Previous at 0 loops if repeat all
      playerService.setRepeat("all");
      await playerService.previous();
      expect(playerService.getState().currentTrack?.id).toBe("2");

      // Previous at 0 seeks to 0 if no repeat
      playerService.setRepeat("off");
      playerService.playIndex(0);
      await playerService.previous();
      expect(playerService.getState().currentTime).toBe(0);
    });

    it("should play next in shuffled order", async () => {
      const track1 = { ...mockTrack, id: "1" };
      const track2 = { ...mockTrack, id: "2" };
      const track3 = { ...mockTrack, id: "3" };

      playerService.addToQueue(track1);
      playerService.addToQueue(track2);
      playerService.addToQueue(track3);

      playerService.playIndex(0);

      // Force shuffle array
      (playerService as any).shuffleOrder = [0, 2, 1];
      playerService.toggleShuffle(); // Actually this toggles it and generates random.
      // So we just set it manually to test logic.
      (playerService as any).isShuffled = true;
      (playerService as any).shuffleOrder = [0, 2, 1];
      (playerService as any).currentIndex = 0;

      await playerService.next();
      expect(playerService.getState().currentTrack?.id).toBe("3");
    });

    it("should reorder invalid boundaries gracefully", () => {
      playerService.addToQueue(mockTrack);
      playerService.reorderQueue(-1, 0);
      playerService.reorderQueue(0, 5);
      expect(playerService.getQueue().items).toHaveLength(1);
    });
  });

  describe("Radio Functionality", () => {
    const mockStation: any = {
      id: 1,
      name: "Test Radio",
      streamUrl: "http://stream.url",
      duration: 100,
    };

    it("should play radio station", async () => {
      await playerService.playStation(mockStation);
      expect(playerService.getRadioState().isActive).toBe(true);
      expect(playerService.getState().isPlaying).toBe(true);
    });

    it("should stop radio", async () => {
      await playerService.playStation(mockStation);
      playerService.stopRadio();
      expect(playerService.getRadioState().isActive).toBe(false);
    });
  });

  describe("Offline Mode", () => {
    beforeEach(() => {
      mockDatabase.getSettings.mockReturnValue({
        defaultVolume: 0.5,
        offlineMode: true,
      });
    });

    it("play() in offline mode with non-cached track should set error and not start playing", async () => {
      mockCacheService.isCached.mockReturnValue(false);

      await playerService.play(mockTrack);

      const state = playerService.getState();
      expect(state.isPlaying).toBe(false);
      expect(state.error).toContain("Offline mode");
      expect(state.error).toContain(mockTrack.title);
    });

    it("play() in offline mode with cached track should play normally", async () => {
      mockCacheService.isCached.mockReturnValue(true);

      await playerService.play(mockTrack);

      const state = playerService.getState();
      expect(state.isPlaying).toBe(true);
      expect(state.currentTrack).toEqual(mockTrack);
      expect(state.error).toBeFalsy();
    });

    it("next() in offline mode should skip non-cached tracks and land on the next cached one", async () => {
      const track1 = { ...mockTrack, id: "1", title: "Track 1" };
      const track2 = { ...mockTrack, id: "2", title: "Track 2" };
      const track3 = { ...mockTrack, id: "3", title: "Track 3" };

      // Only track3 is cached
      mockCacheService.isCached.mockImplementation((id: string) => id === "3");

      playerService.addToQueue(track1);
      playerService.addToQueue(track2);
      playerService.addToQueue(track3);
      playerService.playIndex(0);

      await playerService.next();

      // Should have skipped track2 (not cached) and landed on track3
      expect(playerService.getState().currentTrack?.id).toBe("3");
    });
  });

  describe("Queue Navigation (next / previous)", () => {
    it("next() should advance to next track when streamUrl is empty (lazy resolution)", async () => {
      const track1 = { ...mockTrack, id: "1", title: "Track 1", streamUrl: "http://stream.1" };
      const track2 = { ...mockTrack, id: "2", title: "Track 2", streamUrl: "" };

      playerService.addToQueue(track1);
      playerService.addToQueue(track2);
      await playerService.playIndex(0);

      await playerService.next();

      expect(playerService.getState().currentTrack?.id).toBe("2");
      expect(playerService.getState().queue.currentIndex).toBe(1);
    });

    it("next() should skip tracks when hasStream is explicitly false", async () => {
      const track1 = { ...mockTrack, id: "1", title: "Track 1", streamUrl: "http://stream.1" };
      const track2 = { ...mockTrack, id: "2", title: "Track 2", streamUrl: "", hasStream: false };
      const track3 = { ...mockTrack, id: "3", title: "Track 3", streamUrl: "" };

      playerService.addToQueue(track1);
      playerService.addToQueue(track2);
      playerService.addToQueue(track3);
      await playerService.playIndex(0);

      await playerService.next();

      // Track 2 was skipped because hasStream is false
      expect(playerService.getState().currentTrack?.id).toBe("3");
      expect(playerService.getState().queue.currentIndex).toBe(2);
    });

    it("previous() should advance to previous track with lazy streamUrl and skip hasStream: false", async () => {
      const track1 = { ...mockTrack, id: "1", title: "Track 1", streamUrl: "" };
      const track2 = { ...mockTrack, id: "2", title: "Track 2", streamUrl: "", hasStream: false };
      const track3 = { ...mockTrack, id: "3", title: "Track 3", streamUrl: "http://stream.3" };

      playerService.addToQueue(track1);
      playerService.addToQueue(track2);
      playerService.addToQueue(track3);
      await playerService.playIndex(2);

      await playerService.previous();

      // Skipped track 2 (hasStream: false) and landed on track 1
      expect(playerService.getState().currentTrack?.id).toBe("1");
      expect(playerService.getState().queue.currentIndex).toBe(0);
    });
  });

  describe("Extras", () => {
    it("should set volume and toggle mute", async () => {
      vi.useFakeTimers();
      await playerService.setVolume(1.5); // Clamped to 1
      expect(playerService.getState().volume).toBe(1);

      playerService.toggleMute();
      expect(playerService.getState().isMuted).toBe(true);

      vi.advanceTimersByTime(3000);
      expect(mockDatabase.setSettings).toHaveBeenCalledWith({
        defaultVolume: 1,
      });
      vi.useRealTimers();
    });

    it("should get stream root based on cache", () => {
      mockCacheService.getCachedPath.mockReturnValue("/cached/file.mp3");
      (global as any).cacheServerPort = 12345;
      const url = playerService.getStreamUrl(mockTrack);
      expect(url).toBe("http://127.0.0.1:12345/cached/file.mp3");
    });
  });
});
