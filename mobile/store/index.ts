import type { PlayerState, Collection, CollectionItem, Playlist, RadioStation, Track, QueueItem, Artist, Theme, BandcampUser, Album, LastfmState, SortKey, SortDirection, PlaylistSyncMode, DesktopQueueSnapshot, Queue } from '@shared/types';
import { dedupeCollectionItems } from '@shared/utils/collection-utils';
import { create } from 'zustand';
import { fromUint8Array } from 'js-base64';
import { webSocketService } from '../services/WebSocketService';
import type { RemoteConnectionOptions } from '../services/WebSocketService';
import { remoteRecoveryService } from '../services/remote-recovery';

const runAfterInteractions = (callback: () => void) => {
    if (typeof requestIdleCallback !== 'undefined') {
        requestIdleCallback(callback);
    } else {
        setTimeout(callback, 100);
    }
};

type QueueHandoffDirection = 'import' | 'export';
type QueueHandoffStatus = 'idle' | 'awaiting-confirmation' | 'running' | 'error';
type QueueHandoffResult = 'confirmation-required' | 'completed' | 'empty' | 'failed' | 'cancelled';

interface QueueHandoffSnapshot extends DesktopQueueSnapshot {
    queueVersion: number;
    actionVersion: number;
    isPlaying: boolean;
    isCasting: boolean;
    hasActiveTrack: boolean;
}

interface QueueHandoffRequest {
    event: string;
    resolve: (payload: any) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
}

const QUEUE_HANDOFF_MAX_BYTES = 8 * 1024 * 1024;
const QUEUE_HANDOFF_CHUNK_BYTES = 700 * 1024;
const queueHandoffRequests = new Map<string, QueueHandoffRequest>();
let queueHandoffGeneration = 0;
let queueHandoffRequestId = 0;
let queueHandoffCapabilityTimeout: ReturnType<typeof setTimeout> | null = null;
let desktopQueueHandoffStatusSupported = false;
let pendingVerifiedRecoveryHost: string | null = null;
let pendingQueueHandoffConfirmation: {
    direction: QueueHandoffDirection;
    phoneQueueSignature: string;
    phoneTrackId: string | null;
    phoneActionRevision: number;
    desktopQueueSignature: string;
} | null = null;

function createQueueHandoffRequestId(): string {
    queueHandoffRequestId++;
    return `handoff-${Date.now()}-${queueHandoffRequestId}`;
}

function requestQueueHandoffResponse(
    type: string,
    payload: Record<string, unknown>,
    responseEvent: string,
    timeoutMs = 8000,
): Promise<any> {
    if (!webSocketService.isConnected()) return Promise.reject(new Error('The desktop is disconnected.'));
    const requestId = typeof payload.requestId === 'string' ? payload.requestId : createQueueHandoffRequestId();
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            queueHandoffRequests.delete(requestId);
            reject(new Error('The desktop did not respond. Try again.'));
        }, timeoutMs);
        queueHandoffRequests.set(requestId, { event: responseEvent, resolve, reject, timeout });
        webSocketService.send(type, { ...payload, requestId });
    });
}

function cancelQueueHandoffRequests(message: string): void {
    for (const [requestId, request] of queueHandoffRequests) {
        clearTimeout(request.timeout);
        queueHandoffRequests.delete(requestId);
        request.reject(new Error(message));
    }
}

async function requestQueueHandoffSnapshot(): Promise<QueueHandoffSnapshot> {
    const response: { snapshot: QueueHandoffSnapshot } = await requestQueueHandoffResponse(
        'request-desktop-queue-handoff-snapshot',
        { requestId: createQueueHandoffRequestId() },
        'desktop-queue-snapshot',
    );
    return response.snapshot;
}

interface StagedDesktopQueueTransfer {
    transferId: string;
    commitSent: boolean;
    commitFailed: boolean;
    commit: (position: number) => Promise<void>;
    abort: () => void;
}

type DesktopTransferStatus = 'succeeded' | 'failed' | 'unknown';

let pendingExportOutcome: {
    transferId: string;
    phoneQueueSignature: string;
    pauseSnapshot: { trackId: string; queueItemId: string; position: number; wasPlaying: boolean; actionRevision: number } | null;
    attempts: number;
} | null = null;

async function getDesktopTransferStatus(transferId: string): Promise<DesktopTransferStatus> {
    if (!webSocketService.isConnected()) return 'unknown';
    try {
        const response = await requestQueueHandoffResponse(
            'request-desktop-queue-transfer-status',
            { transferId },
            'desktop-queue-transfer-status',
            3000,
        );
        if (response?.transferId !== transferId || response.status !== 'completed') return 'unknown';
        return response.result?.success === true ? 'succeeded' : 'failed';
    } catch {
        return 'unknown';
    }
}

interface SerializedDesktopQueueTransfer {
    chunks: string[];
    totalBytes: number;
}

async function stageMobileQueueOnDesktop(
    transfer: SerializedDesktopQueueTransfer,
    expectedDestination: QueueHandoffSnapshot,
    isSourceCurrent: () => boolean,
): Promise<StagedDesktopQueueTransfer> {
    const requestId = createQueueHandoffRequestId();
    const transferId = createQueueHandoffRequestId();
    let transferStarted = false;

    try {
        if (!isSourceCurrent()) throw new Error('The phone queue changed during the transfer.');
        const ready = await requestQueueHandoffResponse(
            'begin-desktop-queue-transfer',
            {
                requestId,
                transferId,
                totalBytes: transfer.totalBytes,
                chunkCount: transfer.chunks.length,
                expectedQueueVersion: expectedDestination.queueVersion,
                expectedActionVersion: expectedDestination.actionVersion,
            },
            'desktop-queue-transfer-ready',
        );
        if (!ready?.success || ready.transferId !== transferId) {
            throw new Error(ready?.reason || 'The desktop could not prepare the queue transfer.');
        }
        transferStarted = true;

        for (let index = 0; index < transfer.chunks.length; index++) {
            if (!isSourceCurrent()) throw new Error('The phone queue changed during the transfer.');
            const ack = await requestQueueHandoffResponse(
                'desktop-queue-transfer-chunk',
                { requestId, transferId, index, data: transfer.chunks[index] },
                'desktop-queue-transfer-chunk-ack',
            );
            if (!ack?.success || ack.index !== index || ack.transferId !== transferId) {
                throw new Error(ack?.reason || 'The desktop could not receive the queue transfer.');
            }
        }

        if (!isSourceCurrent()) throw new Error('The phone queue changed during the transfer.');
        const prepared = await requestQueueHandoffResponse(
            'prepare-desktop-queue-transfer',
            { requestId, transferId },
            'desktop-queue-transfer-prepared',
            30000,
        );
        if (!prepared?.success || prepared.transferId !== transferId) {
            throw new Error(prepared?.reason || 'The desktop could not prepare the transferred queue.');
        }
        if (!isSourceCurrent()) throw new Error('The phone queue changed during the transfer.');

        const staged: StagedDesktopQueueTransfer = {
            transferId,
            commitSent: false,
            commitFailed: false,
            commit: async (position: number) => {
                if (!isSourceCurrent()) throw new Error('The phone queue changed during the transfer.');
                staged.commitSent = true;
                const result = await requestQueueHandoffResponse(
                    'commit-desktop-queue-transfer',
                    { requestId, transferId, position },
                    'desktop-queue-transfer-result',
                );
                transferStarted = false;
                if (result?.success === false && result.transferId === transferId) staged.commitFailed = true;
                if (!result?.success || result.transferId !== transferId) {
                    throw new Error(result?.reason || 'The desktop could not start the transferred queue.');
                }
            },
            abort: () => {
                if (!transferStarted || staged.commitSent || !webSocketService.isConnected()) return;
                webSocketService.send('abort-desktop-queue-transfer', { requestId, transferId });
                transferStarted = false;
            },
        };
        return staged;
    } catch (error) {
        if (transferStarted && webSocketService.isConnected()) {
            webSocketService.send('abort-desktop-queue-transfer', { requestId, transferId });
        }
        throw error;
    }
}

function encodeUtf8(value: string): Uint8Array {
    const encoded = unescape(encodeURIComponent(value));
    const bytes = new Uint8Array(encoded.length);
    for (let index = 0; index < encoded.length; index++) bytes[index] = encoded.charCodeAt(index);
    return bytes;
}

function sanitizeDesktopTrack(track: any): Track | null {
    if (!track || typeof track.id !== 'string' || !track.id || typeof track.title !== 'string') return null;
    return {
        ...track,
        artist: typeof track.artist === 'string' ? track.artist : 'Unknown Artist',
        album: typeof track.album === 'string' ? track.album : '',
        artworkUrl: typeof track.artworkUrl === 'string' ? track.artworkUrl : '',
        bandcampUrl: typeof track.bandcampUrl === 'string' ? track.bandcampUrl : '',
        streamUrl: '',
        isCached: false,
        cachedPath: undefined,
    } as Track;
}

function normalizeDesktopQueueSnapshot(value: unknown): DesktopQueueSnapshot | null {
    if (!value || typeof value !== 'object') return null;
    const snapshot = value as any;
    if (!snapshot.queue || !Array.isArray(snapshot.queue.items)) return null;
    const items: QueueItem[] = [];
    for (const item of snapshot.queue.items) {
        const track = sanitizeDesktopTrack(item?.track);
        if (!track || typeof item.id !== 'string' || !item.id) return null;
        const radioStation = item.radioStation ? { ...item.radioStation, streamUrl: '' } : undefined;
        items.push({
            id: item.id,
            track,
            source: ['collection', 'playlist', 'radio', 'search'].includes(item.source) ? item.source : 'search',
            ...(typeof item.sourceId === 'string' ? { sourceId: item.sourceId } : {}),
            ...(radioStation ? { radioStation } : {}),
        } as QueueItem);
    }
    const currentTrack = sanitizeDesktopTrack(snapshot.currentTrack);
    if (items.length === 0) {
        return { queue: { items, currentIndex: -1 }, currentTrack: null, currentIndex: -1, position: 0, duration: 0 };
    }

    let currentIndex = Number.isInteger(snapshot.currentIndex) ? snapshot.currentIndex : snapshot.queue.currentIndex;
    if (!currentTrack) {
        if (snapshot.currentTrack != null || !Number.isInteger(currentIndex) || currentIndex < -1 || currentIndex > items.length) {
            return null;
        }
        const position = Number.isFinite(snapshot.position) ? Math.max(0, snapshot.position) : 0;
        const duration = Number.isFinite(snapshot.duration) ? Math.max(0, snapshot.duration) : 0;
        return {
            queue: { items, currentIndex },
            currentTrack: null,
            currentIndex,
            position,
            duration,
        };
    }
    if (!Number.isInteger(currentIndex) || currentIndex < 0 || currentIndex >= items.length) {
        currentIndex = items.findIndex(item => item.track.id === currentTrack.id);
    }
    if (currentIndex < 0 || currentIndex >= items.length) return null;
    if (currentTrack && currentTrack.id !== items[currentIndex].track.id) {
        const matchingIndex = items.findIndex(item => item.track.id === currentTrack.id);
        if (matchingIndex < 0) return null;
        currentIndex = matchingIndex;
    }

    const position = Number.isFinite(snapshot.position) ? Math.max(0, snapshot.position) : 0;
    const duration = Number.isFinite(snapshot.duration) ? Math.max(0, snapshot.duration) : items[currentIndex].track.duration || 0;
    return {
        queue: { items, currentIndex },
        currentTrack: currentTrack && currentTrack.id === items[currentIndex].track.id ? currentTrack : items[currentIndex].track,
        currentIndex,
        position,
        duration,
    };
}

function desktopQueueSignature(snapshot: DesktopQueueSnapshot): string {
    return JSON.stringify({
        currentIndex: snapshot.currentIndex,
        currentTrackId: snapshot.currentTrack?.id,
        items: snapshot.queue.items.map(item => ({
            id: item.id,
            source: item.source,
            sourceId: item.sourceId,
            radioStationId: item.radioStation?.id,
            trackId: item.track.id,
            title: item.track.title,
            artist: item.track.artist,
            album: item.track.album,
            artworkUrl: item.track.artworkUrl,
            bandcampUrl: item.track.bandcampUrl,
            duration: item.track.duration,
        })),
    });
}

function normalizeQueueHandoffSnapshot(value: unknown): QueueHandoffSnapshot | null {
    if (!value || typeof value !== 'object') return null;
    const raw = value as any;
    const snapshot = normalizeDesktopQueueSnapshot(raw);
    if (!snapshot || !Number.isSafeInteger(raw.queueVersion) || !Number.isSafeInteger(raw.actionVersion) ||
        typeof raw.isPlaying !== 'boolean') return null;
    return {
        ...snapshot,
        queueVersion: raw.queueVersion,
        actionVersion: raw.actionVersion,
        isPlaying: raw.isPlaying,
        isCasting: raw.isCasting === true,
        hasActiveTrack: hasRawActiveDesktopTrack(raw),
    };
}

function normalizeUsableRemoteSnapshot(value: unknown): DesktopQueueSnapshot | null {
    if (!value || typeof value !== 'object') return null;
    const raw = value as Record<string, unknown>;
    const snapshot = normalizeDesktopQueueSnapshot(raw);
    if (!snapshot || typeof raw.isPlaying !== 'boolean' ||
        typeof raw.currentTime !== 'number' || !Number.isFinite(raw.currentTime) ||
        ((raw.currentTrack != null || raw.isPlaying || raw.duration !== null) &&
            (typeof raw.duration !== 'number' || !Number.isFinite(raw.duration)))) return null;
    if (snapshot.queue.items.length === 0 && (raw.currentTrack != null || raw.isPlaying)) return null;
    if (raw.currentTrack == null && raw.isPlaying) return null;
    return snapshot;
}

function hasRawActiveDesktopTrack(snapshot: any): boolean {
    if (!snapshot?.queue || !Array.isArray(snapshot.queue.items)) return false;
    const index = Number.isInteger(snapshot.currentIndex) ? snapshot.currentIndex : snapshot.queue.currentIndex;
    const item = snapshot.queue.items[index];
    return !!item?.track?.id && typeof snapshot.currentTrack?.id === 'string' && snapshot.currentTrack.id === item.track.id;
}

function queueHandoffSignature(queue: Queue): string {
    return JSON.stringify({
        currentIndex: queue.currentIndex,
        items: queue.items.map(item => ({
            id: item.id,
            trackId: item.track.id,
            title: item.track.title,
            artist: item.track.artist,
            album: item.track.album,
            bandcampUrl: item.track.bandcampUrl,
            duration: item.track.duration,
            source: item.source,
            sourceId: item.sourceId,
            radioStationId: item.radioStation?.id,
        })),
    });
}

function desktopHandoffRevisionSignature(snapshot: QueueHandoffSnapshot): string {
    return `${desktopQueueSignature(snapshot)}|${snapshot.queueVersion}|${snapshot.actionVersion}`;
}

function sanitizeMobileQueueForDesktop(queue: Queue): Queue {
    return {
        items: queue.items.map(item => ({
            ...item,
            track: {
                ...item.track,
                streamUrl: '',
                isCached: false,
                cachedPath: undefined,
            },
            ...(item.radioStation ? { radioStation: { ...item.radioStation, streamUrl: '' } } : {}),
        })),
        currentIndex: queue.currentIndex,
    };
}

function serializeDesktopQueueTransfer(queue: Queue): SerializedDesktopQueueTransfer {
    const body = JSON.stringify(sanitizeMobileQueueForDesktop(queue));
    const bytes = encodeUtf8(body);
    if (bytes.byteLength > QUEUE_HANDOFF_MAX_BYTES) {
        throw new Error('This queue is too large to transfer (8 MiB maximum).');
    }
    const chunks: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += QUEUE_HANDOFF_CHUNK_BYTES) {
        chunks.push(fromUint8Array(bytes.subarray(offset, Math.min(offset + QUEUE_HANDOFF_CHUNK_BYTES, bytes.length))));
    }
    return { chunks: chunks.length > 0 ? chunks : [''], totalBytes: bytes.byteLength };
}
import { DiscoveryService } from '../services/discovery.service';
import { AppState as RNAppState, ToastAndroid } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { nativePlayerAdapter as TrackPlayer, PlaybackState } from '../services/NitroPlayerAdapter';
import { addTrack } from '../services/player';
// import { mobilePlayerService } from '../services/MobilePlayerService';

interface AppState extends PlayerState {
    // Connection State
    connectionStatus: 'disconnected' | 'connected' | 'connecting';
    desktopSocketConnected: boolean;
    desktopQueueAvailability: 'unknown' | 'empty' | 'nonempty';
    desktopQueueAvailabilityRevision: number;
    desktopQueueHandoffAvailable: boolean;
    desktopQueueHandoffCapabilityChecked: boolean;
    desktopQueueCurrentTrackAvailable: boolean;
    queueHandoff: { status: QueueHandoffStatus; direction: QueueHandoffDirection | null; message: string | null };
    mode: 'remote' | 'standalone';
    hostIp: string;
    auth: { isAuthenticated: boolean; user: BandcampUser | null };
    skipAutoLogin: boolean;
    storeInitialized: boolean;
    ignoreRemoteIntentsUntil: number;

    // Cache State
    cachedTrackIds: Set<string>;
    cachedAlbumIds: Set<string>;
    activeDownloads: Record<string, { progress: number, totalBytesExpected: number, totalBytesWritten: number }>;
    downloadWifiOnly: boolean;
    offlineMode: boolean;

    refreshCacheState: () => Promise<void>;
    downloadTrack: (track: Track) => Promise<void>;
    removeTrackFromCache: (trackId: string) => Promise<void>;
    downloadAlbum: (albumUrl: string, album?: Album) => Promise<void>;
    removeAlbumFromCache: (albumId: string) => Promise<void>;
    clearCache: () => Promise<void>;
    setOfflineMode: (offline: boolean) => Promise<void>;
    toggleDownloadWifiOnly: () => Promise<void>;
    cacheSize: number;
    cacheSizeLimit: number;
    setCacheSizeLimit: (limit: number) => Promise<void>;

    // Data Caches
    collection: Collection | null;
    playlists: Playlist[];
    bandcampPlaylists: Playlist[];
    isLoadingBandcampPlaylists: boolean;
    fetchBandcampPlaylists: () => Promise<void>;
    radioStations: RadioStation[];
    artists: Artist[];
    artistCollection: Collection | null;
    isArtistCollectionLoading: boolean;
    collectionError: string | null;

    // Actions
    recentIps: string[];

    // Actions
    setHostIp: (ip: string) => Promise<void>;
    restoreStandaloneState: () => Promise<void>;
    setMode: (mode: 'remote' | 'standalone') => Promise<void>;
    loginBandcamp: () => Promise<void>;
    logoutBandcamp: () => Promise<void>;
    connect: (ip?: string, options?: RemoteConnectionOptions) => Promise<void>;
    disconnect: () => Promise<void>;
    disconnectRemote: () => Promise<void>;
    autoConnect: () => Promise<void>;
    startScan: (options?: RemoteConnectionOptions) => Promise<void>;
    removeRecentIp: (ip: string) => Promise<void>;

    isScanning: boolean;

    // Playback Actions
    play: () => void;
    pause: () => void;
    next: () => void;
    previous: () => void;
    seek: (time: number) => void;
    setVolume: (vol: number) => void;
    toggleShuffle: () => void;
    setRepeat: (mode: 'off' | 'one' | 'all') => void;

    // Play Actions
    playTrack: (track: Track) => Promise<void>;
    playAlbum: (albumUrl: string, album?: Album) => Promise<void>;
    playPlaylist: (playlistId: string) => void;
    playStation: (station: RadioStation) => void;
    extractRadioTracksToQueue: (station: RadioStation, append?: boolean) => void;
    addStationToQueue: (station: RadioStation, playNext?: boolean) => void;
    addStationToPlaylist: (playlistId: string, station: RadioStation) => Promise<void>;
    extractRadioToPlaylist: (playlistId: string, station: RadioStation) => Promise<void>;
    addTrackToQueue: (track: Track, playNext?: boolean) => Promise<void>;
    addAlbumToQueue: (albumUrl: string, playNext?: boolean, tracks?: Track[], knownArtist?: string) => void;
    addTrackToPlaylist: (playlistId: string, track: Track) => Promise<void>;
    addAlbumToPlaylist: (playlistId: string, albumUrl: string, album?: Album) => Promise<void>;
    removeTrackFromPlaylist: (playlistId: string, trackId: string) => void;
    reorderPlaylistTracks: (playlistId: string, fromIndex: number, toIndex: number) => void;
    fetchPlaylistDetails: (id: string) => Promise<Playlist | undefined>;

    // Playlists Playback Actions
    playPlaylistNext: (id: string) => void;
    addPlaylistToQueue: (id: string) => void;

    // Queue Actions
    playQueueIndex: (index: number) => void;
    syncNativeTransition: (index: number) => void;
    removeFromQueue: (id: string) => void;
    reorderQueue: (fromIndex: number, toIndex: number, newItemsData?: QueueItem[]) => void;
    clearQueue: (keepTrack?: boolean) => void;
    importDesktopQueue: (pauseDesktop: boolean, confirmed?: boolean) => Promise<QueueHandoffResult>;
    exportQueueToDesktop: (pausePhone: boolean, confirmed?: boolean) => Promise<QueueHandoffResult>;
    cancelQueueHandoff: () => void;

    // Playlist Actions
    createPlaylist: (name: string, description?: string) => void;
    renamePlaylist: (id: string, name: string, description?: string) => void;
    deletePlaylist: (id: string) => void;
    importPlaylist: () => Promise<void>;
    exportPlaylist: (id: string) => Promise<void>;

    // Refresh Actions
    refreshCollection: (reset?: boolean, query?: string, forceServerRefresh?: boolean) => void;
    loadMoreCollection: () => void;
    refreshPlaylists: () => void;
    /** Record a playlist edit for replay on the desktop, and flush it now if connected. */
    queuePlaylistOp: (type: string, payload: any) => void;
    syncPlaylists: () => Promise<void>;
    /** Phone-side on/off switch; can only reduce what the desktop's mode allows. */
    playlistSyncEnabled: boolean;
    /** The desktop's mode, mirrored for display and for the edit gates while offline. */
    playlistSyncMode: PlaylistSyncMode;
    togglePlaylistSync: () => Promise<void>;
    canPushPlaylists: () => boolean;
    canEditPlaylists: () => boolean;
    alertPlaylistsReadOnly: () => void;
    refreshRadio: () => void;
    refreshQueue: () => void;
    refreshArtists: () => void;
    refreshArtistCollection: (artistId: string, artistName?: string) => void;
    getArtistsBulkItems: (artistNames: string[]) => Promise<CollectionItem[]>;

    // Pagination State
    collectionOffset: number;
    hasMoreCollection: boolean;
    isCollectionLoading: boolean;
    searchQuery: string;
    radioSearchQuery: string;
    setRadioSearchQuery: (query: string) => void;
    collectionLoadingStatus: string | null;
    // Simulation Mode
    isSimulationMode: boolean;
    toggleSimulationMode: () => Promise<void>;

    // Theme State
    theme: Theme;
    setTheme: (theme: Theme) => Promise<void>;

    // Silent Refresh
    isSilentRefreshing: boolean;

    // Scrobbler State
    lastfmState: LastfmState;
    scrobblingEnabled: boolean;
    disconnectLastfm: () => Promise<void>;
    toggleScrobbling: () => Promise<void>;

    // Persistence Helpers
    saveQueue: () => Promise<void>;

    // Spontaneous playback prevention
    userIntendedPause: boolean;

    // Wishlist Setting
    includeWishlistInCollection: boolean;
    toggleIncludeWishlistInCollection: () => Promise<void>;

    // Sort & Dedupe State
    collectionSortKey: SortKey;
    collectionSortDirection: SortDirection;
    collectionFilterAlbums: boolean;
    collectionFilterTracks: boolean;
    collectionFilterWishlist: boolean;
    collectionFilterDownloaded: boolean;
    dedupeEnabled: boolean;
    setCollectionSortKey: (key: SortKey) => Promise<void>;
    setCollectionSortDirection: (direction: SortDirection) => Promise<void>;
    setCollectionFilterAlbums: (show: boolean) => Promise<void>;
    setCollectionFilterTracks: (show: boolean) => Promise<void>;
    setCollectionFilterWishlist: (show: boolean) => Promise<void>;
    setCollectionFilterDownloaded: (show: boolean) => Promise<void>;
    setDedupeEnabled: (enabled: boolean) => Promise<void>;

    // Crossfade Settings
    crossfadeEnabled: boolean;
    crossfadeDuration: number;
    setCrossfadeEnabled: (enabled: boolean) => Promise<void>;
    setCrossfadeDuration: (duration: number) => Promise<void>;

    // Floating Player Settings
    floatingPlayerEnabled: boolean;
    isFloatingPlayerLocked: boolean;
    toggleFloatingPlayer: () => Promise<void>;
    toggleFloatingPlayerLock: () => Promise<void>;
    swipeTabsEnabled: boolean;
    setSwipeTabsEnabled: (enabled: boolean) => Promise<void>;
}

const initialState: Omit<PlayerState, 'queue'> & { skipAutoLogin: boolean, userIntendedPause: boolean } = {
    isPlaying: false,
    currentTrack: null,
    currentTime: 0,
    duration: 0,
    volume: 1,
    isMuted: false,
    repeatMode: 'off',
    isShuffled: false,
    isCasting: false,
    skipAutoLogin: false,
    userIntendedPause: true,
};

export const useStore = create<AppState>((set, get) => ({
    ...initialState,
    queue: { items: [], currentIndex: -1 },
    connectionStatus: 'disconnected',
    desktopSocketConnected: false,
    desktopQueueAvailability: 'unknown',
    desktopQueueAvailabilityRevision: 0,
    desktopQueueHandoffAvailable: false,
    desktopQueueHandoffCapabilityChecked: false,
    desktopQueueCurrentTrackAvailable: false,
    queueHandoff: { status: 'idle', direction: null, message: null },
    storeInitialized: false,
    ignoreRemoteIntentsUntil: 0,

    // Cache Init
    cachedTrackIds: new Set<string>(),
    cachedAlbumIds: new Set<string>(),
    activeDownloads: {},
    downloadWifiOnly: true,
    offlineMode: false,
    cacheSize: 0,
    cacheSizeLimit: 2,
    setCacheSizeLimit: async (limit: number) => {
        set({ cacheSizeLimit: limit });
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('cacheMaxSizeGb', limit);
    },

    mode: 'remote',
    hostIp: '',
    auth: { isAuthenticated: false, user: null },
    recentIps: [],
    collection: null,
    playlists: [],
    bandcampPlaylists: [],
    isLoadingBandcampPlaylists: false,
    radioStations: [],
    artists: [],
    isScanning: false,
    collectionOffset: 0,
    hasMoreCollection: true,
    isCollectionLoading: false,
    artistCollection: null,
    isArtistCollectionLoading: false,
    collectionError: null,
    searchQuery: '',
    radioSearchQuery: '',
    setRadioSearchQuery: (query) => set({ radioSearchQuery: query }),
    collectionLoadingStatus: null,
    theme: 'system',
    includeWishlistInCollection: false,
    collectionSortKey: 'default',
    collectionSortDirection: 'asc',
    collectionFilterAlbums: true,
    collectionFilterTracks: true,
    collectionFilterWishlist: true,
    collectionFilterDownloaded: false,
    dedupeEnabled: true,
    crossfadeEnabled: false,
    crossfadeDuration: 3,
    floatingPlayerEnabled: true,
    isFloatingPlayerLocked: false,
    swipeTabsEnabled: true,
    playlistSyncEnabled: true,
    playlistSyncMode: 'two-way' as PlaylistSyncMode,
    setTheme: async (theme: Theme) => {
        await AsyncStorage.setItem('app_theme', theme);
        set({ theme });
    },

    isSimulationMode: false,
    isSilentRefreshing: false,
    lastfmState: { isConnected: false, user: null },
    scrobblingEnabled: true,

    disconnectLastfm: async () => {
        const { mobileScrobblerService } = require('../services/MobileScrobblerService');
        await mobileScrobblerService.disconnect();
    },

    toggleScrobbling: async () => {
        const newValue = !get().scrobblingEnabled;
        set({ scrobblingEnabled: newValue });
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('scrobblingEnabled', newValue);
        const { mobileScrobblerService } = require('../services/MobileScrobblerService');
        await mobileScrobblerService.handleScrobblingPreferenceChanged(newValue);
    },
    togglePlaylistSync: async () => {
        const newValue = !get().playlistSyncEnabled;
        set({ playlistSyncEnabled: newValue });
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('playlistSyncEnabled', newValue);
    },
    canPushPlaylists: () => {
        const { playlistSyncEnabled, playlistSyncMode } = get();
        return playlistSyncEnabled && (playlistSyncMode === 'two-way' || playlistSyncMode === 'mobile-to-desktop');
    },
    // The desktop owns the playlists in `desktop-to-mobile`; the phone's own switch being
    // off makes them purely local again, so editing is allowed.
    alertPlaylistsReadOnly: () => {
        const { Alert } = require('react-native');
        Alert.alert('Playlist sync', 'Playlists are managed on the desktop while sync mode is Desktop \u2192 Mobile.');
    },
    canEditPlaylists: () => {
        const { playlistSyncEnabled, playlistSyncMode } = get();
        return !playlistSyncEnabled || playlistSyncMode !== 'desktop-to-mobile';
    },
    toggleFloatingPlayer: async () => {
        const newValue = !get().floatingPlayerEnabled;
        set({ floatingPlayerEnabled: newValue });
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('floatingPlayerEnabled', newValue);
    },
    toggleFloatingPlayerLock: async () => {
        const newValue = !get().isFloatingPlayerLocked;
        set({ isFloatingPlayerLocked: newValue });
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('isFloatingPlayerLocked', newValue);
    },
    setSwipeTabsEnabled: async (enabled) => {
        set({ swipeTabsEnabled: enabled });
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('swipeTabsEnabled', enabled);
    },
    toggleSimulationMode: async () => {
        const newValue = !get().isSimulationMode;
        await AsyncStorage.setItem('is_simulation_mode', newValue ? 'true' : 'false');
        set({ isSimulationMode: newValue });

        // Force a fresh collection refresh to generate/load simulation data
        await get().refreshCollection(true, '', true);
    },

    setHostIp: async (ip: string) => {
        set({ hostIp: ip });
    },

    refreshCacheState: async () => {
        const { mobileCacheService } = require('../services/MobileCacheService');
        const stats = await mobileCacheService.getStats();
        set({
            cachedTrackIds: stats.cachedTrackIds,
            cachedAlbumIds: stats.cachedAlbumIds,
            cacheSize: stats.totalSize || 0,
        });
    },

    toggleDownloadWifiOnly: async () => {
        const newValue = !get().downloadWifiOnly;
        set({ downloadWifiOnly: newValue });
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('downloadWifiOnly', newValue);
    },

    downloadTrack: async (track: Track) => {
        const { mobileCacheService } = require('../services/MobileCacheService');
        const { mobileScraperService } = require('../services/MobileScraperService');
        try {
            let trackToDownload = track;
            if (!trackToDownload.streamUrl && trackToDownload.bandcampUrl) {
                console.log("downloading: starts for track");
                const albumDetails = await mobileScraperService.getAlbumDetails(trackToDownload.bandcampUrl);
                if (albumDetails && albumDetails.tracks) {
                    const foundTrack = albumDetails.tracks.find((t: any) =>
                        String(t.id) === String(track.id) ||
                        t.title.toLowerCase() === track.title.toLowerCase()
                    );

                    if (foundTrack && foundTrack.streamUrl) {
                        trackToDownload = { ...trackToDownload, streamUrl: foundTrack.streamUrl };
                    } else if (albumDetails.tracks.length === 1 && albumDetails.tracks[0].streamUrl) {
                        trackToDownload = { ...trackToDownload, streamUrl: albumDetails.tracks[0].streamUrl };
                    }
                }
            }

            console.log(`[MobileStore] Starting download for track ${track.id} (streamUrl: ${trackToDownload.streamUrl ? 'present' : 'missing'})`);

            set(state => ({
                activeDownloads: {
                    ...state.activeDownloads,
                    [track.id]: { progress: 0, totalBytesExpected: 1, totalBytesWritten: 0 }
                }
            }));

            try {
                await mobileCacheService.downloadTrack(trackToDownload);
            } catch (err) {
                console.error(`[MobileStore] Failed to download track ${track.id}:`, err);
            } finally {
                // Ensure the active download state is cleared if the cache service returned early or failed
                // (if it succeeded, the progress emitter usually handles the cleanup after 1 second, but this is a safe fallback if it never reached 100%)
                const currentDownloads = get().activeDownloads;
                if (currentDownloads[track.id] && currentDownloads[track.id].progress < 100) {
                    set(state => {
                        const next = { ...state.activeDownloads };
                        delete next[track.id];
                        return { activeDownloads: next };
                    });
                }
            }
        } catch (err: any) {
            console.warn(`[MobileStore] Failed to download track ${track.id}:`, err);
            if (err?.message === "Wi-Fi is required for downloading") {
                ToastAndroid.show("Wi-Fi only downloads is on. If you want to download anyway, switch it off in settings.", ToastAndroid.LONG);
            }
        }
        await get().refreshCacheState();
    },

    removeTrackFromCache: async (trackId: string) => {
        const { mobileCacheService } = require('../services/MobileCacheService');
        await mobileCacheService.removeTrack(trackId);
        await get().refreshCacheState();
    },

    downloadAlbum: async (albumUrl: string, album?: Album) => {
        const { mobileCacheService } = require('../services/MobileCacheService');
        const { mobileScraperService } = require('../services/MobileScraperService');
        const albumIdMatch = albumUrl.match(/album=([0-9]+)/) || albumUrl.match(/id=([0-9]+)/);
        const resolvedAlbumId = album?.id || (albumIdMatch ? albumIdMatch[1] : 'unknown');

        try {
            let albumData = album;
            if (!albumData || !albumData.tracks || albumData.tracks.length === 0) {
                albumData = await mobileScraperService.getAlbumDetails(albumUrl);
            }
            if (albumData && albumData.tracks) {
                const albumArtist = (albumData.artist && albumData.artist !== 'Unknown Artist') ? albumData.artist : 'Unknown Artist';

                set(state => ({
                    activeDownloads: {
                        ...state.activeDownloads,
                        [`album-${resolvedAlbumId}`]: { progress: 0, totalBytesExpected: 1, totalBytesWritten: 0 }
                    }
                }));

                const enhancedAlbum = {
                    ...albumData,
                    tracks: albumData.tracks.map(t => ({
                        ...t,
                        artist: (t.artist && t.artist !== 'Unknown Artist') ? t.artist : albumArtist
                    }))
                };

                await mobileCacheService.downloadAlbum(enhancedAlbum);
            }
        } catch (e: any) {
            console.warn('[MobileStore] Failed to download album:', e);
            if (e?.message === "Wi-Fi is required for downloading") {
                ToastAndroid.show("Wi-Fi only downloads is on. If you want to download anyway, switch it off in settings.", ToastAndroid.LONG);
            }
        } finally {
            set(state => {
                const nextDownloads = { ...state.activeDownloads };
                delete nextDownloads[`album-${resolvedAlbumId}`];
                return { activeDownloads: nextDownloads };
            });
            await get().refreshCacheState();
        }
    },

    removeAlbumFromCache: async (albumId: string) => {
        const { mobileCacheService } = require('../services/MobileCacheService');
        await mobileCacheService.removeAlbum(albumId);
        await get().refreshCacheState();
    },

    clearCache: async () => {
        const { mobileCacheService } = require('../services/MobileCacheService');
        await mobileCacheService.clearCache();
        await get().refreshCacheState();
    },

    setOfflineMode: async (offline: boolean) => {
        set({ offlineMode: offline });
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('offlineMode', offline);
    },

    restoreStandaloneState: async () => {
        // Restore standalone queue
        let restoredQueue = { items: [] as QueueItem[], currentIndex: -1 };
        let restoredTrack = null as Track | null;
        let restoredDuration = 0;
        let restoredTime = 0;

        const savedQueueJson = await AsyncStorage.getItem('standalone_queue');
        if (savedQueueJson) {
            try {
                const parsed = JSON.parse(savedQueueJson);
                if (parsed?.items?.length > 0) {
                    parsed.items.forEach((item: any) => {
                        if (item.track) {
                            item.track.streamUrl = '';
                        }
                    });
                    restoredQueue = parsed;
                    restoredTrack = parsed.items[parsed.currentIndex]?.track || null;
                    restoredDuration = restoredTrack?.duration || 0;
                    restoredTime = typeof parsed.currentTime === 'number' ? parsed.currentTime : 0;
                }
            } catch (e) {
                console.error('[MobileStore] Failed to parse standalone queue:', e);
            }
        }

        // Restore persisted volume from DB
        const { mobileDatabase } = require('../services/MobileDatabase');
        const settings = await mobileDatabase.getSettings();
        const restoredVolume = typeof settings.standalone_volume === 'number' ? settings.standalone_volume : 1;

        if (get().mode !== 'standalone') return;

        // Atomic set: restored playback state
        set({
            mode: 'standalone',
            ...initialState,
            volume: restoredVolume,
            queue: restoredQueue,
            currentTrack: restoredTrack,
            duration: restoredDuration,
            currentTime: restoredTime,
            isPlaying: false,
            userIntendedPause: true,
            skipAutoLogin: false,
            scrobblingEnabled: settings.scrobblingEnabled !== false,
            includeWishlistInCollection: settings.includeWishlistInCollection === true,
            collectionSortKey: settings.collection_sort_key || 'default',
            collectionSortDirection: settings.collection_sort_direction || 'asc',
            collectionFilterAlbums: settings.collection_filter_albums !== false,
            collectionFilterTracks: settings.collection_filter_tracks !== false,
            collectionFilterWishlist: settings.collectionFilterWishlist !== false,
            collectionFilterDownloaded: settings.collectionFilterDownloaded === true,
            dedupeEnabled: settings.dedupe_enabled !== false,
            crossfadeEnabled: settings.crossfadeEnabled === true,
            crossfadeDuration: typeof settings.crossfadeDuration === 'number' ? settings.crossfadeDuration : 2,
            floatingPlayerEnabled: settings.floatingPlayerEnabled !== false,
            isFloatingPlayerLocked: settings.isFloatingPlayerLocked === true,
            swipeTabsEnabled: settings.swipeTabsEnabled !== false,
            playlistSyncEnabled: settings.playlistSyncEnabled !== false,
            playlistSyncMode: settings.playlistSyncMode ?? 'two-way',
            downloadWifiOnly: settings.downloadWifiOnly !== false,
            cacheSizeLimit: typeof settings.cacheMaxSizeGb === 'number' ? settings.cacheMaxSizeGb : 2
        });

        // Ensure TrackPlayer volume is restored (might have been set to 0 in remote mode)
        const { mobilePlayerService } = require('../services/MobilePlayerService');
        await mobilePlayerService.setVolume(restoredVolume);

        if (get().mode !== 'standalone') return;

        // Load track into player without playing if restored
        if (restoredTrack) {
            await mobilePlayerService.loadTrack(restoredTrack, restoredTime);
        }

        if (get().mode !== 'standalone') return;

        // Restore auth
        const { mobileAuthService } = require('../services/MobileAuthService');
        const authState = await mobileAuthService.checkSession();
        if (get().mode === 'standalone' && authState.isAuthenticated) {
            set({ auth: authState, connectionStatus: 'connected' });
        }

        // Restore simulation mode
        const simMode = await AsyncStorage.getItem('is_simulation_mode');
        if (get().mode === 'standalone') {
            set({ isSimulationMode: simMode === 'true' });
        }

        // Data refresh — defer to after UI interactions complete for immediate responsiveness
        // Using requestIdleCallback ensures the UI is rendered first
        if (authState.isAuthenticated) {
            runAfterInteractions(() => {
                get().refreshCollection(true);
                setTimeout(() => {
                    get().refreshPlaylists();
                    get().refreshRadio();
                }, 200);
            });
        } else {
            // Even if not authenticated, we can refresh radio as it doesn't require session
            runAfterInteractions(() => {
                get().refreshRadio();
            });
        }
    },

    setMode: async (mode) => {
        const currentMode = get().mode;
        if (currentMode === mode) return;
        const desktopConnected = webSocketService.isConnected();
        pendingExportOutcome = null;
        if (!desktopConnected) {
            desktopQueueHandoffStatusSupported = false;
            if (queueHandoffCapabilityTimeout) clearTimeout(queueHandoffCapabilityTimeout);
            queueHandoffCapabilityTimeout = null;
        }
        queueHandoffGeneration++;
        pendingQueueHandoffConfirmation = null;
        cancelQueueHandoffRequests('The app mode changed.');
        if (get().queueHandoff.status === 'running' && get().queueHandoff.direction === 'import') {
            const { mobilePlayerService } = require('../services/MobilePlayerService');
            mobilePlayerService.cancelPendingLoad?.();
        }
        set({
            desktopQueueAvailability: 'unknown',
            desktopQueueAvailabilityRevision: get().desktopQueueAvailabilityRevision +
                (get().desktopQueueAvailability === 'unknown' ? 0 : 1),
            ...(!desktopConnected ? {
                desktopQueueHandoffAvailable: false,
                desktopQueueHandoffCapabilityChecked: false,
            } : {}),
            desktopQueueCurrentTrackAvailable: false,
            queueHandoff: { status: 'idle', direction: null, message: null },
            desktopSocketConnected: desktopConnected,
        });

        // ── STEP 1: Snapshot before any mutations ──
        // Capture everything we need BEFORE stop() or set() modifies anything

        if (currentMode === 'standalone') {
            try {
                const progress = TrackPlayer.getProgress();
                if (typeof progress.position === 'number' && Number.isFinite(progress.position)) {
                    const { mobilePlayerService } = require('../services/MobilePlayerService');
                    set({ currentTime: mobilePlayerService.getPositionForSnapshot(progress.position) });
                }
            } catch {
                // Keep the last polled position if the native player is unavailable.
            }

            // Save standalone playback snapshot to AsyncStorage
            await get().saveQueue();
        }

        // ── STEP 2: Stop local audio without touching store state ──
        // Don't call mobilePlayerService.stop() — it sets currentTrack: null.
        // Just stop the audio engine directly. The store will be updated by
        // the target mode's restoration logic.
        // Reset TrackPlayer for BOTH directions:
        // - standalone→remote: clear standalone playback
        // - remote→standalone: clear remote track to prevent progress bleed
        const { mobilePlayerService } = require('../services/MobilePlayerService');
        mobilePlayerService.prepareForModeChange();
        if (mode === 'standalone') set({ mode });
        await TrackPlayer.pause();
        await TrackPlayer.clear();

        if (mode === 'remote') {
            await TrackPlayer.setVolume(0);
        }

        // ── STEP 3: Atomic state transition ──
        await AsyncStorage.setItem('app_mode', mode);

        // Set mode early so WebSocket event guards (e.g. state-changed)
        // block remote updates during the async transition below
        set({ mode });
        syncDesktopStateSubscription();

        if (mode === 'standalone') {
            await get().restoreStandaloneState();
        } else {
            // Remote mode: only reset data collections, NOT playback state.
            // The server will provide playback state via state-changed event.
            const isActuallyConnected = webSocketService.isConnected();

            set({
                mode: 'remote',
                desktopQueueAvailability: 'unknown',
                collection: null,
                // playlists deliberately NOT cleared: the mirror is the read source in
                // both modes, so there is no per-mode playlist dataset any more.
                radioStations: [],
                artists: [],
                collectionOffset: 0,
                hasMoreCollection: true,
                isCollectionLoading: false,
                // When switching from standalone → remote without an existing connection,
                // skip auto-login so the connect screen shows the manual Connect button
                // instead of auto-connecting (which would cause a navigation loop).
                skipAutoLogin: !isActuallyConnected,
            });

            if (isActuallyConnected) {
                // Defer refresh to after UI interactions complete for immediate responsiveness
                runAfterInteractions(() => {
                    get().refreshCollection(false);
                    get().refreshPlaylists();
                    get().refreshRadio();
                    get().refreshArtists();
                    get().refreshQueue();
                });
            } else {
                // Not connected — the connect screen will handle connection
                // via its autoConnect effect when the UI navigates there
                set({ connectionStatus: 'disconnected' });
            }
        }

        const { mobileScrobblerService } = require('../services/MobileScrobblerService');
        await mobileScrobblerService.handleModeChanged(mode);
    },

    loginBandcamp: async () => {
        // Placeholder for Phase 2
        console.log('Login logic to be implemented in Phase 2');
    },

    logoutBandcamp: async () => {
        const { mobileAuthService } = require('../services/MobileAuthService');
        await mobileAuthService.logout();
        const { mobilePlayerService } = require('../services/MobilePlayerService');
        mobilePlayerService.stop();
        await AsyncStorage.removeItem('standalone_queue');
        set({
            auth: { isAuthenticated: false, user: null },
            connectionStatus: 'disconnected',
            ...initialState,
            queue: { items: [], currentIndex: -1 }
        });
    },

    connect: async (manualIp?: string, options?: RemoteConnectionOptions) => {
        const ip = manualIp || get().hostIp;
        if (!ip) return;
        resetRemotePlaybackGuards();
        const isRecoveryAttempt = options?.recovery === true;
        pendingVerifiedRecoveryHost = isRecoveryAttempt ? ip : null;
        if (!options?.recovery) void remoteRecoveryService.manualStarted(ip, options);
        desktopQueueHandoffStatusSupported = false;
        queueHandoffGeneration++;
        pendingQueueHandoffConfirmation = null;
        cancelQueueHandoffRequests('The desktop connection changed.');
        if (queueHandoffCapabilityTimeout) clearTimeout(queueHandoffCapabilityTimeout);
        queueHandoffCapabilityTimeout = null;


        // Add to recent IPs if not exists or move to top
        const currentState = get();
        const newRecents = isRecoveryAttempt
            ? currentState.recentIps
            : [ip, ...currentState.recentIps.filter(i => i !== ip)].slice(0, 3);

        set({
            ...(isRecoveryAttempt ? {} : { hostIp: ip, recentIps: newRecents }),
            ...(currentState.mode === 'remote' ? { connectionStatus: 'connecting' as const } : {}),
            desktopSocketConnected: false,
            desktopQueueAvailability: 'unknown',
            desktopQueueAvailabilityRevision: get().desktopQueueAvailabilityRevision +
                (get().desktopQueueAvailability === 'unknown' ? 0 : 1),
            desktopQueueHandoffAvailable: false,
            desktopQueueHandoffCapabilityChecked: false,
            desktopQueueCurrentTrackAvailable: false,
            queueHandoff: { status: 'idle', direction: null, message: null },
            skipAutoLogin: false,
        });
        const recentWrite = isRecoveryAttempt
            ? Promise.resolve()
            : AsyncStorage.setItem('recent_ips', JSON.stringify(newRecents)).catch(() => {
                console.warn('Could not save recent desktop addresses.');
            });
        await Promise.all([webSocketService.connect(ip, options), recentWrite]);
    },

    disconnect: async () => {
        if (get().mode === 'remote') {
            await get().disconnectRemote();
            return;
        }
        resetRemotePlaybackGuards();
        desktopQueueHandoffStatusSupported = false;
        const { mode } = get();
        queueHandoffGeneration++;
        pendingQueueHandoffConfirmation = null;
        cancelQueueHandoffRequests('The desktop connection was lost.');
        if (queueHandoffCapabilityTimeout) clearTimeout(queueHandoffCapabilityTimeout);
        queueHandoffCapabilityTimeout = null;
        set({
            queueHandoff: { status: 'idle', direction: null, message: null },
            desktopQueueHandoffAvailable: false,
            desktopQueueHandoffCapabilityChecked: false,
            desktopQueueCurrentTrackAvailable: false,
        });

        if (mode === 'remote') {
            webSocketService.disconnect();
            await AsyncStorage.removeItem('last_ip'); // Clear last IP to prevent auto-connect loop
        } else if (mode === 'standalone') {
            // Save queue before clearing it from active state
            await get().saveQueue();
        }

        const { mobilePlayerService } = require('../services/MobilePlayerService');
        mobilePlayerService.stop();

        set({
            connectionStatus: 'disconnected',
            hostIp: mode === 'standalone' ? get().hostIp : '',
            ...initialState,
            mode, // Preserve current mode
            queue: { items: [], currentIndex: -1 },
            skipAutoLogin: true
        });
    },

    disconnectRemote: async () => {
        resetRemotePlaybackGuards();
        await remoteRecoveryService.disconnectRemote().catch(() => {
            console.warn('Could not confirm saved remote disconnect.');
        });
        desktopQueueHandoffStatusSupported = false;
        queueHandoffGeneration++;
        pendingQueueHandoffConfirmation = null;
        cancelQueueHandoffRequests('Remote control was disconnected.');
        if (queueHandoffCapabilityTimeout) clearTimeout(queueHandoffCapabilityTimeout);
        queueHandoffCapabilityTimeout = null;
        const mode = get().mode;
        set({
            desktopSocketConnected: false,
            desktopQueueAvailability: 'unknown',
            desktopQueueHandoffAvailable: false,
            desktopQueueHandoffCapabilityChecked: false,
            desktopQueueCurrentTrackAvailable: false,
            queueHandoff: { status: 'idle', direction: null, message: null },
            ...(mode === 'remote' ? { connectionStatus: 'disconnected' as const, skipAutoLogin: true } : {}),
        });
    },

    autoConnect: async () => {
        if (get().connectionStatus === 'connected' || get().connectionStatus === 'connecting') {
            return;
        }

        const recentsJson = await AsyncStorage.getItem('recent_ips');
        const recentIps = recentsJson ? JSON.parse(recentsJson) : [];
        const savedTheme = await AsyncStorage.getItem('app_theme') as Theme || 'system';
        const isSimulationMode = await AsyncStorage.getItem('is_simulation_mode') === 'true';

        const savedMode = await AsyncStorage.getItem('app_mode') as 'remote' | 'standalone' || 'remote';
        const { mobileDatabase } = require('../services/MobileDatabase');
        const { mobileAuthService } = require('../services/MobileAuthService');

        const settings = await mobileDatabase.getSettings();
        const volume = typeof settings.standalone_volume === 'number' ? settings.standalone_volume : 1;

        // Check auth status early
        const authStatus = await mobileAuthService.checkSession();

        // Restore settings
        set({
            scrobblingEnabled: settings.scrobblingEnabled !== false,
            includeWishlistInCollection: settings.includeWishlistInCollection === true,
            collectionSortKey: settings.collection_sort_key || 'default',
            collectionSortDirection: settings.collection_sort_direction || 'asc',
            dedupeEnabled: settings.dedupe_enabled !== false,
            crossfadeEnabled: settings.crossfadeEnabled === true,
            crossfadeDuration: typeof settings.crossfadeDuration === 'number' ? settings.crossfadeDuration : 2,
            floatingPlayerEnabled: settings.floatingPlayerEnabled !== false,
            isFloatingPlayerLocked: settings.isFloatingPlayerLocked === true,
            swipeTabsEnabled: settings.swipeTabsEnabled !== false,
            playlistSyncEnabled: settings.playlistSyncEnabled !== false,
            playlistSyncMode: settings.playlistSyncMode ?? 'two-way',
            downloadWifiOnly: settings.downloadWifiOnly !== false,
            cacheSizeLimit: typeof settings.cacheMaxSizeGb === 'number' ? settings.cacheMaxSizeGb : 2
        });

        // Restore scrobbler state
        const { mobileScrobblerService } = require('../services/MobileScrobblerService');
        await mobileScrobblerService.loadSession();
        const lastfmState = mobileScrobblerService.getState();

        set({ recentIps, theme: savedTheme, mode: savedMode, volume, isSimulationMode, auth: authStatus, lastfmState });

        // Always attempt connection to last known IP if available,
        // so remote state is tracked even in standalone mode.
        if (!get().skipAutoLogin) {
            await remoteRecoveryService.initialize();
        }

        if (savedMode === 'standalone' && !get().skipAutoLogin) {
            const { mobilePlayerService } = require('../services/MobilePlayerService');

            // Set listener for queue changes (automatic track advancement)
            if (!mobilePlayerService.onQueueChange) {
                mobilePlayerService.onQueueChange = () => {
                    get().saveQueue();
                };
            }

            await get().restoreStandaloneState();
        }

        set({ storeInitialized: true, ignoreRemoteIntentsUntil: Date.now() + 1500 });
    },

    saveQueue: async () => {
        if (get().mode === 'standalone') {
            const { queue, currentTime, userIntendedPause } = get();
            await AsyncStorage.setItem('standalone_queue', JSON.stringify({ ...queue, currentTime, userIntendedPause }));
        }
    },

    startScan: async (options) => {
        if (get().isScanning) return;
        remoteRecoveryService.beginManualSelection();
        set({ isScanning: true });

        try {
            const ip = await DiscoveryService.scanNetwork((progress) => {
                // Could expose progress if needed
                console.log(`Scan progress: ${Math.round(progress * 100)}%`);
            });

            if (ip) {
                console.log('Discovery found a desktop.');
                await get().connect(ip, options);
            }
        } finally {
            set({ isScanning: false });
            remoteRecoveryService.cancelManualSelection();
        }
    },

    removeRecentIp: async (ip: string) => {
        const currentRecents = get().recentIps;
        const newRecents = currentRecents.filter(i => i !== ip);
        await remoteRecoveryService.forgetTarget(ip);
        await AsyncStorage.setItem('recent_ips', JSON.stringify(newRecents));
        if (get().hostIp === ip) {
            set({ recentIps: newRecents, hostIp: '', ...(get().mode === 'remote' ? { connectionStatus: 'disconnected' as const, desktopSocketConnected: false } : {}) });
        } else {
            set({ recentIps: newRecents });
        }
    },

    play: () => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        set({ userIntendedPause: false });
        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('play');
        } else {
            const { mobilePlayerService } = require('../services/MobilePlayerService');
            mobilePlayerService.play();
        }
    },
    pause: () => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('pause');
        } else {
            const { mobilePlayerService } = require('../services/MobilePlayerService');
            mobilePlayerService.pause();
        }
    },
    next: () => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('next');
        } else {
            const { mobilePlayerService } = require('../services/MobilePlayerService');
            mobilePlayerService.next();
        }
    },
    previous: () => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('previous');
        } else {
            const { mobilePlayerService } = require('../services/MobilePlayerService');
            mobilePlayerService.previous();
        }
    },
    seek: (time) => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            const { currentTrack, queue, duration, hostIp } = get();
            if (!Number.isFinite(time)) return;
            const position = Math.max(0, duration > 0 ? Math.min(time, duration) : time);
            const mediaId = queue.items[queue.currentIndex]?.id ?? currentTrack?.id;
            pendingRemoteSeek = { position, mediaId, hostIp, expiresAt: Date.now() + 2000 };
            webSocketService.send('seek', time);
        } else {
            const { mobilePlayerService } = require('../services/MobilePlayerService');
            mobilePlayerService.seek(time);
        }
    },
    setVolume: (vol) => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('set-volume', vol);
        } else {
            const { mobilePlayerService } = require('../services/MobilePlayerService');
            mobilePlayerService.setVolume(vol);
        }
    },
    toggleShuffle: async () => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('toggle-shuffle');
        } else {
            const { mobilePlayerService } = require('../services/MobilePlayerService');
            await mobilePlayerService.toggleShuffle();
        }
    },
    setRepeat: async (mode) => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('set-repeat', mode);
        } else {
            const { mobilePlayerService } = require('../services/MobilePlayerService');
            await mobilePlayerService.setRepeat(mode);
        }
    },

    playTrack: async (track) => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().offlineMode && !get().cachedTrackIds.has(track.id)) {
            const { Alert } = require('react-native');
            Alert.alert('Offline Mode', 'Cannot play non-downloaded tracks in offline mode.');
            return;
        }

        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            // Optimistic update
            set({
                currentTrack: track,
                isPlaying: true
            });
            webSocketService.send('play-track', track);
        } else {
            console.log(`[MobileStore] playTrack standalone: ${track.title}`);

            let trackToPlay = track;

            // If artist is 'Unknown Artist', try to fetch details
            if (track.artist === 'Unknown Artist' && track.bandcampUrl) {
                try {
                    const { mobileScraperService } = require('../services/MobileScraperService');
                    const albumDetails = await mobileScraperService.getAlbumDetails(track.bandcampUrl);
                    if (albumDetails) {
                        const foundTrack = (albumDetails.tracks || []).find((t: { id: any; title: string; }) =>
                            String(t.id) === String(track.id) || t.title === track.title
                        );
                        if (foundTrack) {
                            trackToPlay = {
                                ...track,
                                ...foundTrack,
                                artist: (foundTrack.artist && foundTrack.artist !== 'Unknown Artist') ? foundTrack.artist : (albumDetails.artist || track.artist)
                            };
                        } else if (albumDetails.artist && albumDetails.artist !== 'Unknown Artist') {
                            trackToPlay = { ...track, artist: albumDetails.artist };
                        }
                    }
                } catch (e) {
                    console.warn('[MobileStore] Failed to fetch track details for playback:', e);
                }
            }

            const queueItem: QueueItem = {
                id: `track-${trackToPlay.id}-${Date.now()}`,
                track: trackToPlay,
                source: 'collection'
            };

            set({
                queue: {
                    items: [queueItem],
                    currentIndex: 0
                },
                currentTrack: trackToPlay,
                isPlaying: true
            });

            const { mobilePlayerService } = require('../services/MobilePlayerService');
            mobilePlayerService.playQueueIndex(0);
            get().saveQueue();
        }
    },
    playAlbum: async (url, album) => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('play-album', url);
        } else {
            console.log(`[MobileStore] playAlbum standalone: ${url}`);

            const handleAlbumData = (albumData: any) => {
                if (albumData && albumData.tracks && albumData.tracks.length > 0) {
                    console.log(`[MobileStore] Album details loaded: ${albumData.title} (${albumData.tracks.length} tracks)`);

                    const albumArtist = (albumData.artist && albumData.artist !== 'Unknown Artist') ? albumData.artist : '';

                    const cachedTrackIds = get().cachedTrackIds;
                    const offlineMode = get().offlineMode;
                    const validTracks = offlineMode
                        ? albumData.tracks.filter((t: any) => cachedTrackIds.has(t.id))
                        : albumData.tracks;

                    if (validTracks.length === 0) {
                        const { Alert } = require('react-native');
                        Alert.alert('Offline Mode', 'Cannot play non-downloaded albums in offline mode.');
                        set({ isCollectionLoading: false });
                        return;
                    }

                    const queueItems: QueueItem[] = validTracks.map((track: any, i: number) => {
                        const trackArtist = (track.artist && track.artist !== 'Unknown Artist') ? track.artist : (albumArtist || 'Unknown Artist');
                        return {
                            id: `album-${albumData.id}-${Date.now()}-${i}`,
                            track: { ...track, artist: trackArtist },
                            source: 'collection'
                        };
                    });

                    set({
                        queue: {
                            items: queueItems,
                            currentIndex: 0
                        },
                        currentTrack: queueItems[0].track,
                        isPlaying: true,
                        isCollectionLoading: false,
                        collectionError: null
                    });
                    get().saveQueue();

                    // Play the first track
                    const { mobilePlayerService } = require('../services/MobilePlayerService');
                    mobilePlayerService.playQueueIndex(0);
                } else {
                    console.warn('[MobileStore] No tracks found in album details');
                    set({ isCollectionLoading: false, collectionError: 'No tracks found in this album.' });
                }
            };

            if (album && album.tracks && album.tracks.length > 0) {
                handleAlbumData(album);
            } else {
                const { mobileScraperService } = require('../services/MobileScraperService');
                set({ isCollectionLoading: true, collectionError: null });

                mobileScraperService.getAlbumDetails(url)
                    .then(handleAlbumData)
                    .catch((err: any) => {
                        console.error('[MobileStore] Play Album Error:', err);
                        set({ isCollectionLoading: false, collectionError: 'Failed to load album details.' });
                    });
            }
        }
    },
    playPlaylist: async (id) => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            const bcPlaylist = get().bandcampPlaylists.find(p => p.id === id);
            if (bcPlaylist && bcPlaylist.bandcampUrl) {
                webSocketService.send('play-bandcamp-playlist', bcPlaylist.bandcampUrl);
            } else {
                webSocketService.send('play-playlist', id);
            }
        } else {
            let playlist = get().playlists.find(p => p.id === id);

            if (!playlist) {
                playlist = get().bandcampPlaylists.find(p => p.id === id);

                if (playlist && playlist.tracks.length === 0 && playlist.bandcampUrl) {
                    // Fetch tracks for bandcamp playlist on demand
                    const { mobileScraperService } = require('../services/MobileScraperService');
                    const tracks = await mobileScraperService.fetchBandcampPlaylistTracks(playlist.bandcampUrl);

                    if (tracks && tracks.length > 0) {
                        playlist = { ...playlist, tracks };
                        // Update in store
                        set((state) => ({
                            bandcampPlaylists: state.bandcampPlaylists.map(p => p.id === id ? playlist! : p)
                        }));
                    } else {
                        const { Alert } = require('react-native');
                        Alert.alert('Error', 'Failed to load tracks for this playlist.');
                        return;
                    }
                }
            }

            if (!playlist || playlist.tracks.length === 0) return;

            const cachedTrackIds = get().cachedTrackIds;
            const offlineMode = get().offlineMode;
            const validTracks = offlineMode
                ? playlist.tracks.filter(t => cachedTrackIds.has(t.id))
                : playlist.tracks;

            if (validTracks.length === 0) {
                if (offlineMode) {
                    const { Alert } = require('react-native');
                    Alert.alert('Offline Mode', 'No downloaded tracks in this playlist.');
                }
                return;
            }

            const queueItems: QueueItem[] = validTracks.map((track, i) => ({
                id: `playlist-${id}-${Date.now()}-${i}`,
                track,
                source: 'playlist'
            }));

            set({
                queue: {
                    items: queueItems,
                    currentIndex: 0
                },
                currentTrack: playlist.tracks[0],
                isPlaying: true
            });

            const { mobilePlayerService } = require('../services/MobilePlayerService');
            mobilePlayerService.playQueueIndex(0);
            get().saveQueue();
        }
    },
    playStation: (station) => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().offlineMode) {
            const { Alert } = require('react-native');
            Alert.alert('Offline Mode', 'Cannot play radio stations in offline mode.');
            return;
        }

        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('play-station', station);
        } else {
            console.log(`[MobileStore] playStation standalone: ${station.name}`);
            const { mobileScraperService } = require('../services/MobileScraperService');
            const { mobilePlayerService } = require('../services/MobilePlayerService');
            set({ isCollectionLoading: true, collectionError: null });

            mobileScraperService.getStationStreamUrl(station.id)
                .then(({ streamUrl, duration }: { streamUrl: string; duration: number }) => {
                    const stationTrack: Track = {
                        id: `station-${station.id}`,
                        title: station.name,
                        artist: station.description || 'Bandcamp Radio',
                        artworkUrl: station.imageUrl || '',
                        streamUrl,
                        duration,
                        bandcampUrl: `https://bandcamp.com/?show=${station.id}`,
                        album: 'Bandcamp Radio',
                        isCached: false
                    };

                    const queueItem: QueueItem = {
                        id: `queue-${station.id}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
                        track: stationTrack,
                        source: 'radio'
                    };

                    set({
                        queue: {
                            items: [queueItem],
                            currentIndex: 0
                        },
                        currentTrack: stationTrack,
                        isPlaying: true,
                        isCollectionLoading: false
                    });
                    get().saveQueue();

                    mobilePlayerService.playQueueIndex(0);
                })
                .catch((err: any) => {
                    console.error('[MobileStore] Play Station Error:', err);
                    set({ isCollectionLoading: false, collectionError: 'Failed to load station stream.' });
                });
        }
    },
    extractRadioTracksToQueue: (station, append = false) => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().offlineMode) {
            const { Alert } = require('react-native');
            Alert.alert('Offline Mode', 'Cannot extract radio tracks in offline mode.');
            return;
        }

        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('extract-radio-tracks', { station, append });
        } else {
            console.log(`[MobileStore] extractRadioTracksToQueue standalone: ${station.name}`);
            const { mobileScraperService } = require('../services/MobileScraperService');
            const { mobilePlayerService } = require('../services/MobilePlayerService');
            if (!append) set({ isCollectionLoading: true, collectionError: null });

            mobileScraperService.getStationTracks(station.id)
                .then((tracks: Track[]) => {
                    if (!tracks || tracks.length === 0) {
                        if (!append) set({ isCollectionLoading: false, collectionError: 'No tracks found in station.' });
                        return;
                    }

                    const queueItems: QueueItem[] = tracks.map(track => ({
                        id: `queue-${station.id}-${track.id}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
                        track: track,
                        source: 'radio'
                    }));

                    if (append) {
                        const currentQueue = get().queue;
                        set({
                            queue: {
                                ...currentQueue,
                                items: [...currentQueue.items, ...queueItems]
                            }
                        });
                        get().saveQueue();
                    } else {
                        set({
                            queue: {
                                items: queueItems,
                                currentIndex: 0
                            },
                            currentTrack: queueItems[0].track,
                            isPlaying: true,
                            isCollectionLoading: false
                        });
                        get().saveQueue();
                        mobilePlayerService.playQueueIndex(0);
                    }
                })
                .catch((err: any) => {
                    console.error('[MobileStore] Extract Station Tracks Error:', err);
                    if (!append) set({ isCollectionLoading: false, collectionError: 'Failed to extract station tracks.' });
                });
        }
    },
    addStationToQueue: (station, playNext) => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().offlineMode) {
            const { Alert } = require('react-native');
            Alert.alert('Offline Mode', 'Cannot add radio stations to queue in offline mode.');
            return;
        }

        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            // In remote mode, skip optimistic update — desktop echo via state-changed is authoritative
            webSocketService.send('add-station-to-queue', { station, playNext });
            return;
        }

        // Standalone mode: local queue update
        const { queue } = get();
        const stationTrack: Track = {
            id: `station-${station.id || Date.now()}`,
            title: station.name,
            artist: station.description || 'Bandcamp Radio',
            artworkUrl: station.imageUrl || '',
            streamUrl: '',  // resolved lazily via bandcampUrl when played
            duration: station.duration || 0,
            bandcampUrl: `https://bandcamp.com/?show=${station.id}`,
            album: 'Bandcamp Radio',
            isCached: false
        };

        const newItem: QueueItem = {
            id: `queue-${Date.now()}-${Math.random().toString(36).slice(2)}`,
            track: stationTrack,
            source: 'radio'
        };

        const newItems = [...queue.items];
        if (playNext) {
            newItems.splice(queue.currentIndex + 1, 0, newItem);
        } else {
            newItems.push(newItem);
        }

        set({
            queue: {
                ...queue,
                items: newItems
            }
        });
        get().saveQueue();
        // Auto-play when the queue was empty: play the first item directly so that
        // subsequent addStationToQueue calls in the same tick are not wiped out by
        // playStation() replacing the entire queue asynchronously.
        if (queue.items.length === 0) {
            get().playQueueIndex(0);
        }
    },
    addStationToPlaylist: async (playlistId, station) => {
        if (!get().canEditPlaylists()) { get().alertPlaylistsReadOnly(); return; }
        if (get().mode === 'remote' && get().connectionStatus === 'connected' && get().canPushPlaylists()) {
            webSocketService.send('add-station-to-playlist', { playlistId, station });
        } else {
            const { mobileDatabase } = require('../services/MobileDatabase');

            // Store with empty streamUrl; resolved lazily via bandcampUrl by loadTrack when played
            const stationTrack: Track = {
                id: `station-${station.id}`,
                title: station.name,
                artist: station.description || 'Bandcamp Radio',
                artworkUrl: station.imageUrl || '',
                streamUrl: '',
                duration: station.duration || 0,
                bandcampUrl: `https://bandcamp.com/?show=${station.id}`,
                album: 'Bandcamp Radio',
                isCached: false
            };
            const entryId = await mobileDatabase.addTrackToPlaylist(playlistId, stationTrack);
            get().queuePlaylistOp('add-track-to-playlist', {
                playlistId,
                tracks: [{ entryId, track: stationTrack }]
            });
            get().refreshPlaylists();
        }
    },
    extractRadioToPlaylist: async (playlistId, station) => {
        if (!get().canEditPlaylists()) { get().alertPlaylistsReadOnly(); return; }
        if (get().mode === 'remote' && get().connectionStatus === 'connected' && get().canPushPlaylists()) {
            webSocketService.send('extract-radio-to-playlist', { playlistId, station });
        } else {
            const { mobileScraperService } = require('../services/MobileScraperService');
            const { mobileDatabase } = require('../services/MobileDatabase');

            try {
                const tracks = await mobileScraperService.getStationTracks(station.id);
                if (tracks && tracks.length > 0) {
                    const entries = [];
                    for (const track of tracks) {
                        entries.push({ entryId: await mobileDatabase.addTrackToPlaylist(playlistId, track), track });
                    }
                    // One bulk op: the tracks are already resolved here, so replaying it never
                    // makes the desktop scrape on the flush path.
                    get().queuePlaylistOp('add-track-to-playlist', { playlistId, tracks: entries });
                    get().refreshPlaylists();
                }
            } catch (error) {
                console.error(`[MobileStore] Failed to extract radio to playlist:`, error);
            }
        }
    },

    addTrackToQueue: async (track, playNext) => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().offlineMode && !get().cachedTrackIds.has(track.id)) {
            const { Alert } = require('react-native');
            Alert.alert('Offline Mode', 'Cannot add non-downloaded tracks to queue in offline mode.');
            return;
        }

        let trackToAdd = track;

        // If artist is 'Unknown Artist', try to fetch full details
        if (get().mode !== 'remote' && track.artist === 'Unknown Artist' && track.bandcampUrl) {
            try {
                const { mobileScraperService } = require('../services/MobileScraperService');
                const albumDetails = await mobileScraperService.getAlbumDetails(track.bandcampUrl);
                if (albumDetails) {
                    const foundTrack = (albumDetails.tracks || []).find((t: { id: any; title: string; }) =>
                        String(t.id) === String(track.id) || t.title === track.title
                    );
                    if (foundTrack) {
                        trackToAdd = {
                            ...track,
                            ...foundTrack,
                            artist: (foundTrack.artist && foundTrack.artist !== 'Unknown Artist') ? foundTrack.artist : (albumDetails.artist || track.artist)
                        };
                    } else if (albumDetails.artist && albumDetails.artist !== 'Unknown Artist') {
                        trackToAdd = { ...track, artist: albumDetails.artist };
                    }
                }
            } catch (e) {
                console.warn('[MobileStore] Failed to fetch track details for queue:', e);
            }
        }

        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            // In remote mode, skip optimistic update — desktop echo via state-changed is authoritative
            webSocketService.send('add-track-to-queue', { track: trackToAdd, playNext });
        } else {
            // Standalone: update local queue
            const { queue } = get();
            const newItem: QueueItem = {
                id: `queue-${Date.now()}-${Math.random().toString(36).slice(2)}`,
                track: trackToAdd,
                source: 'collection'
            };

            const newItems = [...queue.items];

            if (playNext) {
                newItems.splice(queue.currentIndex + 1, 0, newItem);
            } else {
                newItems.push(newItem);
            }

            set({
                queue: {
                    ...queue,
                    items: newItems
                }
            });
            get().saveQueue();
        }
    },
    addAlbumToQueue: (albumUrl, playNext, tracks, knownArtist) => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        console.log(`[MobileStore] addAlbumToQueue called. URL: ${albumUrl}, PlayNext: ${playNext}, Tracks: ${tracks?.length}`);

        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            // In remote mode, skip optimistic update — desktop echo via state-changed is authoritative
            webSocketService.send('add-album-to-queue', { albumUrl, playNext, tracks });
            return;
        }

        // Standalone mode: local queue update
        if (tracks && tracks.length > 0) {
            const cachedTrackIds = get().cachedTrackIds;
            const offlineMode = get().offlineMode;
            const validTracks = offlineMode
                ? tracks.filter(t => cachedTrackIds.has(t.id))
                : tracks;

            if (validTracks.length === 0) {
                if (offlineMode) {
                    const { Alert } = require('react-native');
                    Alert.alert('Offline Mode', 'Cannot add non-downloaded albums to queue in offline mode.');
                }
                return;
            }

            const { queue } = get();
            console.log('[MobileStore] Current queue length:', queue.items.length);

            const artists = validTracks.map(t => t.artist).filter(a => a && a !== 'Unknown Artist');
            const fallbackArtist = knownArtist || 'Unknown Artist';
            const commonArtist = artists.length > 0 ? artists[0] : fallbackArtist;

            const newQueueItems: QueueItem[] = validTracks.map((track) => ({
                id: `queue-${Date.now()}-${Math.random().toString(36).slice(2)}`,
                track: {
                    ...track,
                    artist: (track.artist && track.artist !== 'Unknown Artist') ? track.artist : commonArtist
                },
                source: 'collection'
            }));

            const newItems = [...queue.items];

            if (playNext) {
                newItems.splice(queue.currentIndex + 1, 0, ...newQueueItems);
            } else {
                newItems.push(...newQueueItems);
            }

            console.log('[MobileStore] New queue length:', newItems.length);

            set({
                queue: {
                    ...queue,
                    items: newItems
                }
            });

            console.log('[MobileStore] Added album to queue locally');
            const { mobilePlayerService } = require('../services/MobilePlayerService');
            const currentQueue = get().queue;
            console.log(`[MobileStore] Checking auto-play. Queue len: ${currentQueue.items.length}, Tracks added: ${tracks?.length}`);

            if (currentQueue.items.length === (tracks?.length || 0)) {
                console.log('[MobileStore] Queue was empty, auto-playing index 0');
                mobilePlayerService.playQueueIndex(0).then(() => get().saveQueue());
            } else {
                get().saveQueue();
            }
        } else {
            console.warn('[MobileStore] addAlbumToQueue called without tracks! Fetching...', albumUrl);
            const { mobileScraperService } = require('../services/MobileScraperService');
            mobileScraperService.getAlbumDetails(albumUrl)
                .then((album: any) => {
                    if (album && album.tracks && album.tracks.length > 0) {
                        const finalArtist =
                            (album.artist && album.artist !== 'Unknown Artist') ? album.artist :
                                (knownArtist && knownArtist !== 'Unknown Artist') ? knownArtist :
                                    album.artist || knownArtist || 'Unknown Artist';
                        const resolvedTracks = album.tracks.map((t: Track) => ({
                            ...t,
                            artist: (t.artist && t.artist !== 'Unknown Artist') ? t.artist : finalArtist
                        }));
                        get().addAlbumToQueue(albumUrl, playNext, resolvedTracks, finalArtist);
                    } else {
                        set({ collectionError: 'Failed to load tracks for queue' });
                    }
                })
                .catch((err: any) => {
                    console.error('Failed to fetch album for queue:', err);
                    set({ collectionError: 'Failed to fetch album for queue' });
                });
        }
    },
    addTrackToPlaylist: async (playlistId, track) => {
        if (!get().canEditPlaylists()) { get().alertPlaylistsReadOnly(); return; }
        if (get().mode === 'remote' && get().connectionStatus === 'connected' && get().canPushPlaylists()) {
            webSocketService.send('add-track-to-playlist', { playlistId, track });
        } else {
            const { mobileDatabase } = require('../services/MobileDatabase');
            const { mobileScraperService } = require('../services/MobileScraperService');

            let trackToSave = track;

            // If track duration is 0 OR artist is 'Unknown Artist', try to fetch full details
            if ((track.duration === 0 || track.artist === 'Unknown Artist') && track.bandcampUrl) {
                try {
                    const albumDetails = await mobileScraperService.getAlbumDetails(track.bandcampUrl);
                    if (albumDetails && albumDetails.tracks) {
                        const fullTrack = albumDetails.tracks.find((t: { id: any; title: string; }) => String(t.id) === String(track.id) || t.title === track.title);
                        if (fullTrack) {
                            trackToSave = {
                                ...track,
                                ...fullTrack,
                                artist: (fullTrack.artist && fullTrack.artist !== 'Unknown Artist') ? fullTrack.artist : (albumDetails.artist || track.artist)
                            };
                        } else if (albumDetails.artist && albumDetails.artist !== 'Unknown Artist') {
                            trackToSave = { ...track, artist: albumDetails.artist };
                        }
                    }
                } catch (e) {
                    console.warn('[MobileStore] Failed to fetch track details for playlist:', e);
                }
            }

            const entryId = await mobileDatabase.addTrackToPlaylist(playlistId, trackToSave);
            get().queuePlaylistOp('add-track-to-playlist', {
                playlistId,
                tracks: [{ entryId, track: trackToSave }]
            });
            get().refreshPlaylists();
        }
    },
    removeTrackFromPlaylist: (playlistId, trackId) => {
        if (!get().canEditPlaylists()) { get().alertPlaylistsReadOnly(); return; }
        if (get().mode === 'remote' && get().connectionStatus === 'connected' && get().canPushPlaylists()) {
            webSocketService.send('remove-track-from-playlist', { playlistId, trackId });
        } else {
            const { mobileDatabase } = require('../services/MobileDatabase');
            mobileDatabase.removeTrackFromPlaylist(playlistId, trackId).then(() => {
                get().queuePlaylistOp('remove-track-from-playlist', { playlistId, trackId });
                get().refreshPlaylists();
            });
        }
    },
    reorderPlaylistTracks: (playlistId, fromIndex, toIndex) => {
        if (!get().canEditPlaylists()) { get().alertPlaylistsReadOnly(); return; }
        const state = get();
        if (state.mode === 'remote' && state.connectionStatus === 'connected' && state.canPushPlaylists()) {
            const playlist = state.playlists.find(p => p.id === playlistId);
            if (playlist && playlist.tracks) {
                const newTracks = [...playlist.tracks];
                const [moved] = newTracks.splice(fromIndex, 1);
                newTracks.splice(toIndex, 0, moved);

                const updatedPlaylists = state.playlists.map(p =>
                    p.id === playlistId ? { ...p, tracks: newTracks } : p
                );
                set({ playlists: updatedPlaylists });
            }
            webSocketService.send('reorder-playlist-tracks', { playlistId, from: fromIndex, to: toIndex });
        } else {
            const { mobileDatabase } = require('../services/MobileDatabase');
            mobileDatabase.reorderPlaylistTracks(playlistId, fromIndex, toIndex)
                .then(() => mobileDatabase.getPlaylistEntryIds(playlistId))
                .then((orderedEntryIds: string[]) => {
                    // Absolute order, not the index pair: by the time an offline reorder is
                    // replayed the desktop's indices may mean something else entirely.
                    get().queuePlaylistOp('reorder-playlist-tracks', { playlistId, orderedEntryIds });
                    get().refreshPlaylists();
                });
        }
    },
    fetchPlaylistDetails: async (id) => {
        const state = get();
        if (state.mode === 'remote' && state.connectionStatus === 'connected') {
            const isBandcamp = state.bandcampPlaylists.some(p => p.id === id);

            if (isBandcamp) {
                const bcPlaylist = state.bandcampPlaylists.find(p => p.id === id);
                if (!bcPlaylist || !bcPlaylist.bandcampUrl) return undefined;

                const fetchedTracks = await new Promise<Track[] | undefined>((resolve) => {
                    const timeout = setTimeout(() => {
                        resolve(undefined);
                        cleanup();
                    }, 5000);

                    const cleanup = webSocketService.on('bandcamp-playlist-tracks-data', (data: { url: string, tracks: Track[] }) => {
                        if (data && data.url === bcPlaylist.bandcampUrl) {
                            clearTimeout(timeout);
                            cleanup();
                            resolve(data.tracks);
                        }
                    });
                    webSocketService.send('get-bandcamp-playlist-tracks', bcPlaylist.bandcampUrl);
                });

                if (fetchedTracks) {
                    const updatedPlaylist = { ...bcPlaylist, tracks: fetchedTracks };
                    set((s) => ({
                        bandcampPlaylists: s.bandcampPlaylists.map(p => p.id === id ? updatedPlaylist : p)
                    }));
                    return updatedPlaylist;
                }
                return undefined;
            } else {
                const fetchedPlaylist = await new Promise<Playlist | undefined>((resolve) => {
                    const timeout = setTimeout(() => {
                        resolve(undefined);
                        cleanup();
                    }, 5000);

                    const cleanup = webSocketService.on('export-playlist-data', (data: Playlist) => {
                        if (data && data.id === id) {
                            clearTimeout(timeout);
                            cleanup();
                            resolve(data);
                        }
                    });
                    webSocketService.send('get-playlist-for-export', id);
                });

                if (fetchedPlaylist) {
                    // Update the playlist in the store so it has tracks using the latest state
                    set((s) => {
                        const exists = s.playlists.some(p => p.id === id);
                        if (exists) {
                            return { playlists: s.playlists.map(p => p.id === id ? fetchedPlaylist : p) };
                        } else {
                            return { playlists: [...s.playlists, fetchedPlaylist] };
                        }
                    });
                    return fetchedPlaylist;
                }
            }
        }

        let playlist = get().playlists.find(p => p.id === id);
        if (!playlist) {
            playlist = get().bandcampPlaylists.find(p => p.id === id);
        }
        return playlist;
    },
    addAlbumToPlaylist: async (playlistId, albumUrl, album) => {
        if (!get().canEditPlaylists()) { get().alertPlaylistsReadOnly(); return; }
        if (get().mode === 'remote' && get().connectionStatus === 'connected' && get().canPushPlaylists()) {
            webSocketService.send('add-album-to-playlist', { playlistId, albumUrl });
        } else {
            const { mobileScraperService } = require('../services/MobileScraperService');
            const { mobileDatabase } = require('../services/MobileDatabase');
            try {
                const albumData = album || await mobileScraperService.getAlbumDetails(albumUrl);
                if (albumData && albumData.tracks) {
                    const albumArtist = (albumData.artist && albumData.artist !== 'Unknown Artist') ? albumData.artist : 'Unknown Artist';

                    const entries = [];
                    for (const track of albumData.tracks) {
                        const trackToSave = {
                            ...track,
                            artist: (track.artist && track.artist !== 'Unknown Artist') ? track.artist : albumArtist
                        };
                        entries.push({
                            entryId: await mobileDatabase.addTrackToPlaylist(playlistId, trackToSave),
                            track: trackToSave
                        });
                    }
                    get().queuePlaylistOp('add-track-to-playlist', { playlistId, tracks: entries });
                    get().refreshPlaylists();
                }
            } catch (e) {
                console.error('[MobileStore] Failed to add album to playlist:', e);
            }
        }
    },
    playQueueIndex: (index) => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('play-queue-index', index);
        } else {
            const { mobilePlayerService } = require('../services/MobilePlayerService');
            mobilePlayerService.playQueueIndex(index);
            get().saveQueue();
        }
    },
    syncNativeTransition: (index) => {
        const { queue } = get();
        if (index >= 0 && index < queue.items.length) {
            const item = queue.items[index];
            set({
                queue: { ...queue, currentIndex: index },
                currentTrack: item.track,
                duration: item.track.duration,
                currentTime: 0,
                collectionError: null
            });
            get().saveQueue();
        }
    },
    reorderQueue: (fromIndex, toIndex, newItemsData) => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        const { queue } = get();
        if (fromIndex < 0 || fromIndex >= queue.items.length) return;
        if (toIndex < 0 || toIndex >= queue.items.length) return;
        if (fromIndex === toIndex && !newItemsData) return;

        lastReorderTime = Date.now();

        const newItems = newItemsData ? [...newItemsData] : [...queue.items];
        if (!newItemsData) {
            const [movedItem] = newItems.splice(fromIndex, 1);
            newItems.splice(toIndex, 0, movedItem);
        }

        // Adjust currentIndex (mirrors desktop PlayerService.reorderQueue)
        let newCurrentIndex = queue.currentIndex;
        if (fromIndex === queue.currentIndex) {
            newCurrentIndex = toIndex;
        } else if (fromIndex < queue.currentIndex && toIndex >= queue.currentIndex) {
            newCurrentIndex--;
        } else if (fromIndex > queue.currentIndex && toIndex <= queue.currentIndex) {
            newCurrentIndex++;
        }

        set({
            queue: {
                ...queue,
                items: newItems,
                currentIndex: newCurrentIndex
            }
        });
        get().saveQueue();

        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('reorder-queue', { from: fromIndex, to: toIndex });
        }
    },
    removeFromQueue: (id) => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        const { queue } = get();
        const index = queue.items.findIndex(item => item.id === id);
        if (index === -1) return;

        const newItems = [...queue.items];
        newItems.splice(index, 1);

        let newIndex = queue.currentIndex;
        if (index < queue.currentIndex) {
            newIndex--;
        } else if (index === queue.currentIndex) {
            if (newItems.length === 0) {
                newIndex = -1;
            } else {
                newIndex = Math.min(newIndex, newItems.length - 1);
            }
        }

        set({
            queue: {
                ...queue,
                items: newItems,
                currentIndex: newIndex
            }
        });
        get().saveQueue();

        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('remove-from-queue', id);
        } else {
            // Local state is already updated optimistically above.
            if (index === queue.currentIndex) {
                const { mobilePlayerService } = require('../services/MobilePlayerService');
                if (newItems.length > 0) {
                    mobilePlayerService.playQueueIndex(newIndex);
                } else {
                    mobilePlayerService.stop();
                }
            }
        }
    },
    clearQueue: (keepTrack?: boolean) => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            // In remote mode, skip local state mutation — desktop echo via state-changed is authoritative
            webSocketService.send('clear-queue', { keepTrack });
            return;
        }

        // Standalone mode: clear local queue, keep current track
        const { queue } = get();
        let newItems: QueueItem[] = [];
        let newIndex = 0;

        if (keepTrack && queue.currentIndex >= 0 && queue.currentIndex < queue.items.length) {
            newItems = [queue.items[queue.currentIndex]];
            newIndex = 0;
        }

        set({
            queue: {
                ...queue,
                items: newItems,
                currentIndex: newIndex
            }
        });
        get().saveQueue();

        // If the queue is now empty, stop playback and clear the player
        if (newItems.length === 0) {
            const { mobilePlayerService } = require('../services/MobilePlayerService');
            mobilePlayerService.stop();
        }
    },
    playPlaylistNext: (id) => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('play-playlist-next', id);
        } else {
            const playlist = get().playlists.find(p => p.id === id);
            if (playlist && playlist.tracks.length > 0) {
                // Standalone mode: we loop through and insert after currentIndex
                const { queue } = get();
                const newItems = [...queue.items];
                const insertIndex = queue.items.length === 0 ? 0 : queue.currentIndex + 1;

                const newQueueItems: QueueItem[] = playlist.tracks.map(track => ({
                    id: `${track.id}-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
                    track,
                    source: 'playlist'
                }));

                newItems.splice(insertIndex, 0, ...newQueueItems);
                set({ queue: { ...queue, items: newItems } });
                get().saveQueue();
            }
        }
    },
    addPlaylistToQueue: (id) => {
        if (get().mode === 'remote' && get().connectionStatus !== 'connected') return;
        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('add-playlist-to-queue', id);
        } else {
            const playlist = get().playlists.find(p => p.id === id);
            if (playlist && playlist.tracks.length > 0) {
                const { queue } = get();
                const newQueueItems: QueueItem[] = playlist.tracks.map(track => ({
                    id: `${track.id}-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
                    track,
                    source: 'playlist'
                }));
                set({ queue: { ...queue, items: [...queue.items, ...newQueueItems] } });
                get().saveQueue();
            }
        }
    },
    createPlaylist: (name, description) => {
        if (!get().canEditPlaylists()) { get().alertPlaylistsReadOnly(); return; }
        if (get().mode === 'remote' && get().connectionStatus === 'connected' && get().canPushPlaylists()) {
            webSocketService.send('create-playlist', { name, description });
        } else {
            const { mobileDatabase } = require('../services/MobileDatabase');
            mobileDatabase.createPlaylist(name).then((playlist: Playlist) => {
                get().queuePlaylistOp('create-playlist', { id: playlist.id, name });
                get().refreshPlaylists();
            });
        }
    },
    renamePlaylist: (id, name, description) => {
        if (!get().canEditPlaylists()) { get().alertPlaylistsReadOnly(); return; }
        if (get().mode === 'remote' && get().connectionStatus === 'connected' && get().canPushPlaylists()) {
            webSocketService.send('update-playlist', { id, name, description });
        } else {
            const { mobileDatabase } = require('../services/MobileDatabase');
            mobileDatabase.renamePlaylist(id, name).then(() => {
                get().queuePlaylistOp('update-playlist', { id, name });
                get().refreshPlaylists();
            });
        }
    },
    deletePlaylist: (id) => {
        if (!get().canEditPlaylists()) { get().alertPlaylistsReadOnly(); return; }
        if (get().mode === 'remote' && get().connectionStatus === 'connected' && get().canPushPlaylists()) {
            webSocketService.send('delete-playlist', id);
        } else {
            const { mobileDatabase } = require('../services/MobileDatabase');
            mobileDatabase.deletePlaylist(id).then(() => {
                get().queuePlaylistOp('delete-playlist', id);
                get().refreshPlaylists();
            });
        }
    },

    importPlaylist: async () => {
        if (!get().canEditPlaylists()) { get().alertPlaylistsReadOnly(); return; }
        try {
            const DocumentPicker = require('expo-document-picker');
            const { File } = require('expo-file-system');

            const result = await DocumentPicker.getDocumentAsync({
                type: 'application/json',
                copyToCacheDirectory: true,
            });

            if (result.canceled || !result.assets || result.assets.length === 0) {
                return;
            }

            const fileUri = result.assets[0].uri;
            const file = new File(fileUri);
            const fileContent = await file.text();
            const playlist = JSON.parse(fileContent);

            if (!playlist.name) {
                throw new Error('Invalid playlist format');
            }

            if (get().mode === 'remote' && get().connectionStatus === 'connected' && get().canPushPlaylists()) {
                webSocketService.send('import-playlist', playlist);
            } else {
                const { mobileDatabase } = require('../services/MobileDatabase');
                const newId: string = await mobileDatabase.importPlaylist(playlist);
                get().queuePlaylistOp('create-playlist', { id: newId, name: playlist.name });
                const entryIds: string[] = await mobileDatabase.getPlaylistEntryIds(newId);
                if (entryIds.length > 0) {
                    get().queuePlaylistOp('add-track-to-playlist', {
                        playlistId: newId,
                        tracks: playlist.tracks.map((track: Track, i: number) => ({ entryId: entryIds[i], track }))
                    });
                }
                get().refreshPlaylists();
            }
        } catch (error) {
            console.error('Error importing playlist:', error);
            const { Alert } = require('react-native');
            Alert.alert('Error', 'Failed to import playlist');
        }
    },

    exportPlaylist: async (id: string) => {
        try {
            const state = get();
            let playlist = state.playlists.find(p => p.id === id);

            if (!playlist) {
                throw new Error('Playlist not found');
            }

            // In remote mode, fetch the full playlist (with tracks) from the desktop
            if (state.mode === 'remote' && state.connectionStatus === 'connected') {
                const fetchedPlaylist = await new Promise<Playlist | undefined>((resolve) => {
                    const timeout = setTimeout(() => {
                        resolve(undefined);
                        cleanup();
                    }, 5000);

                    const cleanup = webSocketService.on('export-playlist-data', (data: Playlist) => {
                        if (data && data.id === id) {
                            clearTimeout(timeout);
                            cleanup();
                            resolve(data);
                        }
                    });
                    webSocketService.send('get-playlist-for-export', id);
                });

                if (!fetchedPlaylist) {
                    throw new Error('Failed to fetch full playlist from desktop');
                }
                playlist = fetchedPlaylist;
            }


            const { Platform, Alert } = require('react-native');
            const safeName = playlist.name.replace(/[^a-z0-9]/gi, '_').toLowerCase();

            const exportData = {
                ...playlist,
                // We no longer strip streamUrl so playback has a valid URL before expiration
                tracks: playlist.tracks,
            };

            const jsonContent = JSON.stringify(exportData, null, 2);

            if (Platform.OS === 'android') {
                const { Directory } = require('expo-file-system');

                try {
                    const destDir = await Directory.pickDirectoryAsync();
                    if (destDir) {
                        const file = destDir.createFile(`${safeName}_playlist.json`, 'application/json');
                        await file.write(jsonContent);
                        Alert.alert('Success', 'Playlist saved to device');
                    }
                } catch (error) {
                    console.log('Error or cancelled picking directory', error);
                }
            } else {
                const { File, Paths } = require('expo-file-system');
                const Sharing = require('expo-sharing');

                const file = new File(Paths.cache, `${safeName}_playlist.json`);
                await file.create();
                await file.write(jsonContent);

                if (await Sharing.isAvailableAsync()) {
                    await Sharing.shareAsync(file.uri, {
                        mimeType: 'application/json',
                        dialogTitle: 'Export Playlist'
                    });
                } else {
                    Alert.alert('Error', 'Sharing is not available on this device');
                }
            }
        } catch (error) {
            console.error('Error exporting playlist:', error);
            const { Alert } = require('react-native');
            Alert.alert('Error', 'Failed to export playlist');
        }
    },

    refreshCollection: (reset = false, query = '', forceServerRefresh = false) => {
        if (reset) {
            set({
                collection: forceServerRefresh ? null : get().collection, // Clear collection if forced refresh to show loading screen
                collectionOffset: 0,
                hasMoreCollection: true,
                searchQuery: query, // Update query state on reset/search
                isCollectionLoading: true,
                collectionError: null,
                collectionLoadingStatus: null // Reset status on new refresh
            });
            if (get().mode === 'remote' && get().connectionStatus === 'connected') {
                webSocketService.send('get-collection', {
                    forceRefresh: forceServerRefresh,
                    offset: 0,
                    limit: 50,
                    query,
                    sortKey: get().collectionSortKey,
                    sortDirection: get().collectionSortDirection,
                    includeWishlist: get().includeWishlistInCollection,
                    dedupeEnabled: get().dedupeEnabled,
                    filterAlbums: get().collectionFilterAlbums,
                    filterTracks: get().collectionFilterTracks,
                    filterWishlist: get().collectionFilterWishlist
                });
                if (forceServerRefresh) {
                    webSocketService.send('get-artists');
                }
                return Promise.resolve();
            } else {
                const { mobileDatabase } = require('../services/MobileDatabase');
                const { mobileScraperService } = require('../services/MobileScraperService');

                const fetchLogic = async () => {
                    const onProgress = (msg: string) => {
                        set({ collectionLoadingStatus: msg || null });
                    };

                    onProgress('Connecting...');

                    const { user } = get().auth;
                    if (!user) {
                        console.log('[MobileStore] Skipping collection fetch: user not authenticated');
                        set({ isCollectionLoading: false });
                        return;
                    }

                    if (forceServerRefresh) {
                        await mobileScraperService.fetchCollection(true, get().isSimulationMode, onProgress);
                    }

                    const includeWishlist = get().includeWishlistInCollection;
                    const sortKey = get().collectionSortKey;
                    const sortDirection = get().collectionSortDirection;
                    const filterAlbums = get().collectionFilterAlbums;
                    const filterTracks = get().collectionFilterTracks;
                    const filterWishlist = get().collectionFilterWishlist;

                    const filterDownloaded = get().collectionFilterDownloaded;

                    let items = await mobileDatabase.getCollectionGranular(user.id, 0, 50, query, includeWishlist, sortKey, sortDirection, filterAlbums, filterTracks, filterWishlist, filterDownloaded);
                    let totalCount = await mobileDatabase.getCollectionTotalCount(user.id, query, includeWishlist, filterAlbums, filterTracks, filterWishlist, filterDownloaded);

                    // Fresh start detection: if DB is truly empty (ignoring filters) and no search query, fetch from scraper
                    // We check unfiltered count to avoid infinite loop when all filters are unchecked
                    const unfilteredCount = await mobileDatabase.getCollectionTotalCount(user.id, '', true, true, true, true);
                    if (unfilteredCount === 0 && !query && !forceServerRefresh) {
                        console.log('[MobileStore] Collection empty, performing initial fetch...');
                        await mobileScraperService.fetchCollection(false, get().isSimulationMode, onProgress);
                        items = await mobileDatabase.getCollectionGranular(user.id, 0, 50, query, includeWishlist, sortKey, sortDirection, filterAlbums, filterTracks, filterWishlist, filterDownloaded);
                        totalCount = await mobileDatabase.getCollectionTotalCount(user.id, query, includeWishlist, filterAlbums, filterTracks, filterWishlist, filterDownloaded);
                    }

                    let finalItems = items;
                    if (get().dedupeEnabled) {
                        finalItems = dedupeCollectionItems(items);
                    }

                    set({
                        collection: {
                            items: finalItems,
                            totalCount,
                            lastUpdated: new Date().toISOString(),
                            isSimulated: get().isSimulationMode
                        },
                        isCollectionLoading: false,
                        collectionOffset: items.length,
                        hasMoreCollection: items.length < totalCount
                    });

                    get().refreshArtists();
                    get().refreshCacheState();
                    get().fetchBandcampPlaylists();
                };

                return fetchLogic().catch(err => {
                    console.error('Fetch collection error:', err);
                    if (err.message === 'User not authenticated' || (err.response && err.response.status === 401) || String(err).includes('401')) {
                        console.log('[MobileStore] Authentication error detected, triggering silent refresh');
                        set({ isSilentRefreshing: true, isCollectionLoading: false });
                    } else {
                        set({ isCollectionLoading: false, collectionError: 'Failed to load collection.' });
                    }
                });
            }
        } else {
            // Loading more or non-reset refresh
            set({ isCollectionLoading: true });
            const { searchQuery } = get();
            if (get().mode === 'remote' && get().connectionStatus === 'connected') {
                webSocketService.send('get-collection', {
                    forceRefresh: forceServerRefresh,
                    query: searchQuery,
                    offset: get().collectionOffset,
                    limit: 50,
                    sortKey: get().collectionSortKey,
                    sortDirection: get().collectionSortDirection,
                    includeWishlist: get().includeWishlistInCollection,
                    dedupeEnabled: get().dedupeEnabled,
                    filterAlbums: get().collectionFilterAlbums,
                    filterTracks: get().collectionFilterTracks,
                    filterWishlist: get().collectionFilterWishlist
                });
                return Promise.resolve();
            } else {
                return get().loadMoreCollection();
            }
        }
    },

    loadMoreCollection: () => {
        const { collectionOffset, hasMoreCollection, isCollectionLoading, searchQuery, collection } = get();
        if (!hasMoreCollection || isCollectionLoading) return Promise.resolve();

        set({ isCollectionLoading: true });

        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('get-collection', {
                forceRefresh: false,
                offset: collectionOffset,
                limit: 50,
                query: searchQuery,
                sortKey: get().collectionSortKey,
                sortDirection: get().collectionSortDirection,
                includeWishlist: get().includeWishlistInCollection,
                dedupeEnabled: get().dedupeEnabled,
                filterAlbums: get().collectionFilterAlbums,
                filterTracks: get().collectionFilterTracks,
                filterWishlist: get().collectionFilterWishlist
            });
            return Promise.resolve();
        } else {
            const { mobileDatabase } = require('../services/MobileDatabase');
            const { user } = get().auth;
            if (!user || !collection) {
                set({ isCollectionLoading: false });
                return Promise.resolve();
            }

            const includeWishlist = get().includeWishlistInCollection;
            const sortKey = get().collectionSortKey;
            const sortDirection = get().collectionSortDirection;
            const filterAlbums = get().collectionFilterAlbums;
            const filterTracks = get().collectionFilterTracks;
            const filterWishlist = get().collectionFilterWishlist;
            const filterDownloaded = get().collectionFilterDownloaded;

            return mobileDatabase.getCollectionGranular(user.id, collectionOffset, 50, searchQuery, includeWishlist, sortKey, sortDirection, filterAlbums, filterTracks, filterWishlist, filterDownloaded)
                .then((newItems: CollectionItem[]) => {
                    const updatedItems = [...collection.items, ...newItems];
                    let finalItems = Array.from(new Map(updatedItems.map(item => [item.id, item])).values());

                    if (get().dedupeEnabled) {
                        finalItems = dedupeCollectionItems(finalItems);
                    }

                    set({
                        collection: {
                            ...collection,
                            items: finalItems
                        },
                        collectionOffset: collectionOffset + newItems.length,
                        hasMoreCollection: finalItems.length < collection.totalCount,
                        isCollectionLoading: false
                    });
                })
                .catch((err: any) => {
                    console.error('[MobileStore] loadMore error:', err);
                    set({ isCollectionLoading: false });
                });
        }
    },

    refreshPlaylists: () => {
        // The mirror is the read source in both modes, so the list renders offline and
        // without waiting on the socket.
        const { mobileDatabase } = require('../services/MobileDatabase');
        mobileDatabase.getAllPlaylists().then((playlists: Playlist[]) => set({ playlists }));

        // Sync is keyed on the socket, not the mode: standalone keeps a background
        // connection, and the mirror has to track the desktop there too.
        if (webSocketService.isConnected()) get().syncPlaylists();

        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('get-bandcamp-playlists');
            set({ isLoadingBandcampPlaylists: true });
        } else {
            get().fetchBandcampPlaylists();
        }
    },

    queuePlaylistOp: (type, payload) => {
        // The single enqueue chokepoint: nothing accumulates in a mode that cannot push.
        if (!get().canPushPlaylists()) return;
        const { mobileDatabase } = require('../services/MobileDatabase');
        mobileDatabase.enqueuePlaylistOp(type, payload)
            .then(() => {
                // Flush immediately when the desktop is reachable; otherwise it waits for
                // the next connect. Never triggered by an inbound broadcast (that would
                // amplify: every host mutation broadcasts to every client).
                if (webSocketService.isConnected()) return get().syncPlaylists();
            })
            .catch((e: any) => console.error('[MobileStore] Failed to queue playlist op:', e));
    },

    syncPlaylists: async () => {
        const { playlistSyncService } = require('../services/PlaylistSyncService');
        const { mobileDatabase } = require('../services/MobileDatabase');
        await playlistSyncService.sync();
        set({
            playlists: await mobileDatabase.getAllPlaylists(),
            playlistSyncMode: playlistSyncService.getMode(),
        });

        const dropped = playlistSyncService.getDroppedCount();
        if (dropped > 0) {
            const { Alert } = require('react-native');
            Alert.alert(
                'Playlist sync',
                `${dropped} offline change${dropped === 1 ? '' : 's'} could not be applied — the playlist no longer exists on the desktop.`
            );
        }
    },

    fetchBandcampPlaylists: async () => {
        if (get().isLoadingBandcampPlaylists) return;
        set({ isLoadingBandcampPlaylists: true });
        try {
            const { mobileScraperService } = require('../services/MobileScraperService');
            const bandcampPlaylists = await mobileScraperService.fetchBandcampPlaylists();

            // Fetch tracks for each playlist automatically
            const playlistsWithTracks = [];
            for (const p of bandcampPlaylists) {
                if (p.bandcampUrl) {
                    const tracks = await mobileScraperService.fetchBandcampPlaylistTracks(p.bandcampUrl);
                    playlistsWithTracks.push({ ...p, tracks });
                } else {
                    playlistsWithTracks.push(p);
                }
            }

            set({ bandcampPlaylists: playlistsWithTracks, isLoadingBandcampPlaylists: false });
        } catch (error) {
            console.error('[MobileStore] Failed to fetch Bandcamp playlists', error);
            set({ isLoadingBandcampPlaylists: false });
        }
    },
    refreshRadio: () => {
        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('get-radio-stations');
        } else {
            const { mobileScraperService } = require('../services/MobileScraperService');
            mobileScraperService.getRadioStations().then((stations: RadioStation[]) => set({ radioStations: stations }));
        }
    },
    refreshQueue: () => {
        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('get-state');
        } else {
            // Local queue is already managed in store state
        }
    },
    cancelQueueHandoff: () => {
        queueHandoffGeneration++;
        pendingQueueHandoffConfirmation = null;
        pendingExportOutcome = null;
        cancelQueueHandoffRequests('The queue transfer was cancelled.');
        const state = get();
        if (state.queueHandoff.status === 'running' && state.queueHandoff.direction === 'import') {
            const { mobilePlayerService } = require('../services/MobilePlayerService');
            mobilePlayerService.cancelPendingLoad?.();
        }
        if (state.queueHandoff.status !== 'running') {
            set({ queueHandoff: { status: 'idle', direction: null, message: null } });
        }
    },
    importDesktopQueue: async (pauseDesktop, confirmed = false): Promise<QueueHandoffResult> => {
        if (get().queueHandoff.status === 'running') return 'failed';
        const generation = ++queueHandoffGeneration;
        const before = get();
        const { mobilePlayerService } = require('../services/MobilePlayerService');
        const phoneSignatureBefore = queueHandoffSignature(before.queue);
        const phoneActionRevision = mobilePlayerService.getPlaybackActionRevision?.() ?? 0;
        const phoneTrackIdBefore = before.queue.items[before.queue.currentIndex]?.track.id || before.currentTrack?.id || null;
        const isCurrent = () => generation === queueHandoffGeneration && get().mode === 'standalone' &&
            get().desktopSocketConnected && webSocketService.isConnected() && get().desktopQueueHandoffAvailable;
        let awaitingConfirmation = false;
        let desktopPause: { requestId: string; actionVersion: number; trackId: string; position: number; wasPlaying: boolean } | null = null;
        let rollbackState: {
            queue: Queue;
            currentTrack: Track | null;
            currentTime: number;
            duration: number;
            isPlaying: boolean;
            userIntendedPause: boolean;
            repeatMode: AppState['repeatMode'];
            isShuffled: boolean;
        } | null = null;
        let stagedQueueSignature = '';

        const rollbackPhone = async () => {
            if (!rollbackState || get().mode !== 'standalone' ||
                mobilePlayerService.getPlaybackActionRevision?.() !== phoneActionRevision ||
                queueHandoffSignature(get().queue) !== stagedQueueSignature) return;

            try { await TrackPlayer.pause(); } catch { mobilePlayerService.cancelPendingLoad?.(); }
            if (get().mode !== 'standalone' ||
                mobilePlayerService.getPlaybackActionRevision?.() !== phoneActionRevision ||
                queueHandoffSignature(get().queue) !== stagedQueueSignature) return;

            const latest = get();
            set({
                queue: rollbackState.queue,
                currentTrack: rollbackState.currentTrack,
                currentTime: rollbackState.currentTime,
                duration: rollbackState.duration,
                isPlaying: false,
                userIntendedPause: rollbackState.userIntendedPause,
                repeatMode: latest.repeatMode,
                isShuffled: latest.isShuffled,
                collectionError: null,
            });
            if (rollbackState.currentTrack) {
                const loaded = await mobilePlayerService.loadTrack(rollbackState.currentTrack, rollbackState.currentTime);
                const mediaId = rollbackState.queue.items[rollbackState.queue.currentIndex]?.id || rollbackState.currentTrack.id;
                const ready = loaded && (!mobilePlayerService.waitForTrackReady ||
                    await mobilePlayerService.waitForTrackReady(mediaId));
                if (ready && mobilePlayerService.waitForResumeReady) await mobilePlayerService.waitForResumeReady();
                if (get().mode !== 'standalone' ||
                    mobilePlayerService.getPlaybackActionRevision?.() !== phoneActionRevision ||
                    queueHandoffSignature(get().queue) !== queueHandoffSignature(rollbackState.queue)) return;
                if (rollbackState.isPlaying && ready) {
                    const latestSettings = get();
                    await TrackPlayer.setRepeatMode(latestSettings.repeatMode as any);
                    await TrackPlayer.setVolume(latestSettings.volume);
                    await TrackPlayer.play();
                    set({ isPlaying: true, userIntendedPause: false });
                } else {
                    await TrackPlayer.pause();
                    set({ isPlaying: false, userIntendedPause: rollbackState.userIntendedPause });
                }
            } else {
                await TrackPlayer.clear();
            }
            await get().saveQueue();
        };

        const rollbackDesktop = async () => {
            if (!desktopPause || !webSocketService.isConnected()) return;
            try {
                await requestQueueHandoffResponse(
                    'request-desktop-queue-resume',
                    {
                        requestId: desktopPause.requestId,
                        expectedActionVersion: desktopPause.actionVersion,
                        expectedTrackId: desktopPause.trackId,
                        position: desktopPause.position,
                        wasPlaying: desktopPause.wasPlaying,
                    },
                    'desktop-queue-resume-result',
                    3000,
                );
            } catch {
                return;
            }
        };

        set({ queueHandoff: { status: 'running', direction: 'import', message: null } });
        try {
            if (before.mode !== 'standalone' || !before.desktopSocketConnected || !webSocketService.isConnected() ||
                !before.desktopQueueHandoffAvailable || !before.desktopQueueCurrentTrackAvailable) {
                throw new Error('Connect to a compatible desktop with an active track to import its queue.');
            }
            const firstSnapshot = await requestQueueHandoffSnapshot();
            if (!isCurrent()) return 'cancelled';
            if (firstSnapshot.queue.items.length === 0) throw new Error('The desktop queue is empty.');
            if (!firstSnapshot.hasActiveTrack) throw new Error('The desktop has no active queue track to import.');

            const pending = pendingQueueHandoffConfirmation;
            const targetSignature = queueHandoffSignature(before.queue);
            const sourceSignature = desktopHandoffRevisionSignature(firstSnapshot);
            const confirmationMatches = !!pending && pending.direction === 'import' &&
                pending.phoneQueueSignature === targetSignature && pending.phoneTrackId === phoneTrackIdBefore &&
                pending.phoneActionRevision === phoneActionRevision && pending.desktopQueueSignature === sourceSignature;
            if (before.queue.items.length > 0 && (!confirmed || !confirmationMatches)) {
                pendingQueueHandoffConfirmation = {
                    direction: 'import', phoneQueueSignature: targetSignature,
                    phoneTrackId: phoneTrackIdBefore, phoneActionRevision, desktopQueueSignature: sourceSignature,
                };
                awaitingConfirmation = true;
                return 'confirmation-required';
            }
            pendingQueueHandoffConfirmation = null;
            if (queueHandoffSignature(get().queue) !== phoneSignatureBefore ||
                (mobilePlayerService.getPlaybackActionRevision?.() ?? 0) !== phoneActionRevision) {
                throw new Error('The phone queue changed. Review the transfer and try again.');
            }

            const snapshot = firstSnapshot;

            const currentPhone = get();
            if (!isCurrent() || queueHandoffSignature(currentPhone.queue) !== phoneSignatureBefore ||
                (mobilePlayerService.getPlaybackActionRevision?.() ?? 0) !== phoneActionRevision) {
                throw new Error('The phone queue changed during the transfer.');
            }
            let phonePosition = currentPhone.currentTime;
            try {
                const nativePosition = TrackPlayer.getProgress().position;
                if (Number.isFinite(nativePosition)) phonePosition = mobilePlayerService.getPositionForSnapshot(nativePosition);
            } catch { phonePosition = currentPhone.currentTime; }
            rollbackState = {
                queue: currentPhone.queue,
                currentTrack: currentPhone.currentTrack,
                currentTime: Number.isFinite(phonePosition) ? Math.max(0, phonePosition) : 0,
                duration: currentPhone.duration,
                isPlaying: currentPhone.isPlaying,
                userIntendedPause: currentPhone.userIntendedPause,
                repeatMode: currentPhone.repeatMode,
                isShuffled: currentPhone.isShuffled,
            };

            stagedQueueSignature = phoneSignatureBefore;
            await TrackPlayer.pause();
            if (!isCurrent()) throw new Error('The desktop connection changed.');
            stagedQueueSignature = queueHandoffSignature(snapshot.queue);
            const settings = get();
            set({
                queue: snapshot.queue,
                currentTrack: snapshot.currentTrack,
                currentTime: snapshot.position,
                duration: snapshot.duration,
                isPlaying: false,
                userIntendedPause: true,
                repeatMode: settings.repeatMode,
                isShuffled: settings.isShuffled,
                collectionError: null,
            });

            const initialItem = snapshot.queue.items[snapshot.currentIndex];
            if (!initialItem || !snapshot.currentTrack) throw new Error('The desktop current track is unavailable.');
            const loaded = await mobilePlayerService.loadTrack(initialItem.track, snapshot.position, true);
            if (!isCurrent()) throw new Error('The desktop connection changed.');
            if (!loaded) throw new Error(get().collectionError || `Could not prepare "${initialItem.track.title}" on this phone.`);
            if (mobilePlayerService.waitForTrackReady && !await mobilePlayerService.waitForTrackReady(initialItem.id)) {
                throw new Error('The phone could not prepare the desktop track. Try again.');
            }
            if (mobilePlayerService.waitForResumeReady && !await mobilePlayerService.waitForResumeReady()) {
                throw new Error('The phone could not seek to the desktop position. Try again.');
            }
            if (queueHandoffSignature(get().queue) !== stagedQueueSignature ||
                (mobilePlayerService.getPlaybackActionRevision?.() ?? 0) !== phoneActionRevision) {
                throw new Error('The phone playback changed during the transfer.');
            }

            let latestSnapshot = firstSnapshot;
            let finalPosition = firstSnapshot.position;
            if (pauseDesktop) {
                const pauseRequestId = createQueueHandoffRequestId();
                const pause = await requestQueueHandoffResponse(
                    'request-desktop-queue-pause',
                    {
                        requestId: pauseRequestId,
                        expectedTrackId: firstSnapshot.currentTrack?.id,
                        expectedQueueVersion: firstSnapshot.queueVersion,
                        expectedActionVersion: firstSnapshot.actionVersion,
                    },
                    'desktop-queue-paused',
                );
                if (!pause?.success || pause.trackId !== firstSnapshot.currentTrack?.id ||
                    pause.queueVersion !== firstSnapshot.queueVersion || !Number.isFinite(pause.position) ||
                    !Number.isSafeInteger(pause.actionVersion)) {
                    throw new Error(pause?.reason || 'The desktop changed before it could pause for the transfer.');
                }
                desktopPause = {
                    requestId: pauseRequestId,
                    actionVersion: pause.actionVersion,
                    trackId: pause.trackId,
                    position: Math.max(0, pause.position),
                    wasPlaying: pause.wasPlaying === true,
                };
                latestSnapshot = { ...firstSnapshot, position: desktopPause.position, actionVersion: desktopPause.actionVersion, isPlaying: false };
                finalPosition = desktopPause.position;
            } else {
                latestSnapshot = await requestQueueHandoffSnapshot();
                if (!isCurrent()) throw new Error('The desktop connection changed.');
                if (latestSnapshot.queueVersion !== firstSnapshot.queueVersion ||
                    latestSnapshot.actionVersion !== firstSnapshot.actionVersion ||
                    desktopQueueSignature(latestSnapshot) !== desktopQueueSignature(firstSnapshot) ||
                    !latestSnapshot.hasActiveTrack) {
                    throw new Error('The desktop queue changed during the transfer. Try again.');
                }
                finalPosition = latestSnapshot.position;
            }

            const finalItem = latestSnapshot.queue.items[latestSnapshot.currentIndex];
            const latestPhoneState = get();
            if (!finalItem || latestPhoneState.queue.items[latestSnapshot.currentIndex]?.id !== finalItem.id ||
                mobilePlayerService.getPlaybackActionRevision?.() !== phoneActionRevision) {
                throw new Error('The phone playback changed during the transfer.');
            }
            set({ currentTime: finalPosition, duration: latestSnapshot.duration || finalItem.track.duration || 0 });
            const started = await mobilePlayerService.playPreparedTrack(finalItem.track.id, finalPosition);
            if (!started) throw new Error('The phone could not start the transferred queue.');
            if (desktopPause && !webSocketService.isConnected()) {
                throw new Error('The desktop connection changed before the transfer was confirmed.');
            }
            if (desktopPause && !desktopPause.wasPlaying) desktopPause = null;
            if (desktopPause) {
                let completion: any;
                try {
                    completion = await requestQueueHandoffResponse(
                        'complete-desktop-queue-pause',
                        { requestId: desktopPause.requestId, expectedActionVersion: desktopPause.actionVersion },
                        'desktop-queue-handoff-completed',
                        3000,
                    );
                } catch {
                    completion = await requestQueueHandoffResponse(
                        'complete-desktop-queue-pause',
                        { requestId: desktopPause.requestId, expectedActionVersion: desktopPause.actionVersion },
                        'desktop-queue-handoff-completed',
                        3000,
                    );
                }
                if (!completion?.success) throw new Error('The desktop could not confirm the pause for this transfer.');
                desktopPause = null;
            }
            set({ isPlaying: true, userIntendedPause: false, currentTime: finalPosition });
            set({ queueHandoff: { status: 'idle', direction: null, message: null } });
            return 'completed';
        } catch (error) {
            const cancelled = generation !== queueHandoffGeneration || get().mode !== 'standalone' ||
                !get().desktopSocketConnected || !webSocketService.isConnected();
            if (stagedQueueSignature) await rollbackPhone().catch(() => undefined);
            if (desktopPause) await rollbackDesktop();
            if (!cancelled) {
                const message = error instanceof Error ? error.message : 'Could not import the desktop queue.';
                set({ queueHandoff: { status: 'error', direction: 'import', message } });
            } else if (get().mode === 'standalone') {
                set({ queueHandoff: { status: 'idle', direction: null, message: null } });
            }
            return cancelled ? 'cancelled' : 'failed';
        } finally {
            if (generation === queueHandoffGeneration && !awaitingConfirmation && get().queueHandoff.status !== 'error') {
                set({ queueHandoff: { status: 'idle', direction: null, message: null } });
            } else if (generation === queueHandoffGeneration && awaitingConfirmation) {
                set({ queueHandoff: { status: 'awaiting-confirmation', direction: 'import', message: null } });
            }
        }
    },
    exportQueueToDesktop: async (pausePhone, confirmed = false): Promise<QueueHandoffResult> => {
        if (get().queueHandoff.status === 'running') return 'failed';
        if (pendingExportOutcome) {
            set({ queueHandoff: { status: 'error', direction: 'export', message: 'Desktop playback is still unconfirmed. Check the desktop before starting another transfer.' } });
            return 'failed';
        }
        const generation = ++queueHandoffGeneration;
        const before = get();
        const { mobilePlayerService } = require('../services/MobilePlayerService');
        const phoneSignatureBefore = queueHandoffSignature(before.queue);
        const phoneActionRevision = mobilePlayerService.getPlaybackActionRevision?.() ?? 0;
        const phoneTrackId = before.queue.items[before.queue.currentIndex]?.track.id;
        const isCurrent = () => generation === queueHandoffGeneration && get().mode === 'standalone' &&
            get().desktopSocketConnected && webSocketService.isConnected() && get().desktopQueueHandoffAvailable;
        let awaitingConfirmation = false;
        let pauseSnapshot: Awaited<ReturnType<typeof mobilePlayerService.pauseForQueueHandoff>> = null;
        let stagedTransfer: StagedDesktopQueueTransfer | null = null;

        set({ queueHandoff: { status: 'running', direction: 'export', message: null } });
        try {
            if (before.mode !== 'standalone' || !before.desktopSocketConnected || !webSocketService.isConnected() ||
                !before.desktopQueueHandoffAvailable) {
                throw new Error('Connect to a compatible desktop before exporting the queue.');
            }
            const currentItem = before.queue.items[before.queue.currentIndex];
            if (!currentItem || !phoneTrackId || before.currentTrack?.id !== phoneTrackId) {
                throw new Error('Start a track from the phone queue before exporting.');
            }
            if (mobilePlayerService.isNativeQueueItemActive && !mobilePlayerService.isNativeQueueItemActive(currentItem.id)) {
                throw new Error('The phone has no active queue track to export.');
            }
            let phonePosition = before.currentTime;
            try {
                const nativePosition = TrackPlayer.getProgress().position;
                if (Number.isFinite(nativePosition)) phonePosition = mobilePlayerService.getPositionForSnapshot(nativePosition);
            } catch { phonePosition = before.currentTime; }
            const desktopSnapshot = await requestQueueHandoffSnapshot();
            if (!isCurrent()) return 'cancelled';
            const pending = pendingQueueHandoffConfirmation;
            const targetSignature = desktopHandoffRevisionSignature(desktopSnapshot);
            const confirmationMatches = !!pending && pending.direction === 'export' &&
                pending.phoneQueueSignature === phoneSignatureBefore && pending.phoneTrackId === phoneTrackId &&
                pending.phoneActionRevision === phoneActionRevision && pending.desktopQueueSignature === targetSignature;
            if (desktopSnapshot.queue.items.length > 0 && (!confirmed || !confirmationMatches)) {
                pendingQueueHandoffConfirmation = {
                    direction: 'export', phoneQueueSignature: phoneSignatureBefore,
                    phoneTrackId, phoneActionRevision, desktopQueueSignature: targetSignature,
                };
                awaitingConfirmation = true;
                return 'confirmation-required';
            }
            pendingQueueHandoffConfirmation = null;
            if (!isCurrent() || queueHandoffSignature(get().queue) !== phoneSignatureBefore ||
                (mobilePlayerService.getPlaybackActionRevision?.() ?? 0) !== phoneActionRevision) {
                throw new Error('The phone queue changed during the transfer.');
            }

            const transfer = serializeDesktopQueueTransfer(before.queue);
            const transferIsCurrent = () => isCurrent() && queueHandoffSignature(get().queue) === phoneSignatureBefore &&
                mobilePlayerService.getPlaybackActionRevision?.() === (pauseSnapshot?.actionRevision ?? phoneActionRevision);
            stagedTransfer = await stageMobileQueueOnDesktop(transfer, desktopSnapshot, transferIsCurrent);
            if (!transferIsCurrent()) throw new Error('The phone queue changed during the transfer.');

            if (pausePhone) {
                pauseSnapshot = await mobilePlayerService.pauseForQueueHandoff();
                if (!pauseSnapshot || pauseSnapshot.trackId !== phoneTrackId ||
                    pauseSnapshot.queueItemId !== currentItem.id) {
                    throw new Error('The phone could not pause at the current track position.');
                }
                phonePosition = pauseSnapshot.position;
            } else {
                try {
                    const nativePosition = TrackPlayer.getProgress().position;
                    if (Number.isFinite(nativePosition)) phonePosition = mobilePlayerService.getPositionForSnapshot(nativePosition);
                } catch { phonePosition = get().currentTime; }
            }

            if (!transferIsCurrent()) {
                throw new Error('The phone queue changed during the transfer.');
            }
            await stagedTransfer.commit(phonePosition);
            stagedTransfer = null;
            pendingQueueHandoffConfirmation = null;
            return 'completed';
        } catch (error) {
            const cancelled = generation !== queueHandoffGeneration || get().mode !== 'standalone' ||
                !get().desktopSocketConnected || !webSocketService.isConnected();
            const commitSent = stagedTransfer?.commitSent === true;
            const transferId = stagedTransfer?.transferId;
            stagedTransfer?.abort();
            const outcome = commitSent && transferId && !stagedTransfer?.commitFailed
                ? await getDesktopTransferStatus(transferId)
                : 'failed';
            if (outcome === 'succeeded') return 'completed';
            if (outcome === 'unknown' && transferId) {
                pendingExportOutcome = {
                    transferId,
                    phoneQueueSignature: phoneSignatureBefore,
                    pauseSnapshot,
                    attempts: 0,
                };
                if (get().mode === 'standalone') {
                    set({ queueHandoff: {
                        status: 'error',
                        direction: 'export',
                        message: pauseSnapshot
                            ? 'Desktop playback could not be confirmed. The phone remains paused; check the desktop before resuming here.'
                            : 'Desktop playback could not be confirmed. Check the desktop before starting another transfer.',
                    } });
                }
                if (webSocketService.isConnected()) void reconcilePendingExportOutcome();
                return 'failed';
            }
            if (pauseSnapshot && get().mode === 'standalone' && queueHandoffSignature(get().queue) === phoneSignatureBefore &&
                mobilePlayerService.getPlaybackActionRevision?.() === pauseSnapshot.actionRevision) {
                await mobilePlayerService.restoreQueueHandoffPlayback(pauseSnapshot).catch(() => false);
            }
            if (!cancelled) {
                const message = error instanceof Error ? error.message : 'Could not export the phone queue.';
                set({ queueHandoff: { status: 'error', direction: 'export', message } });
            } else if (get().mode === 'standalone') {
                set({ queueHandoff: { status: 'idle', direction: null, message: null } });
            }
            return cancelled ? 'cancelled' : 'failed';
        } finally {
            if (generation === queueHandoffGeneration && !awaitingConfirmation && get().queueHandoff.status !== 'error') {
                set({ queueHandoff: { status: 'idle', direction: null, message: null } });
            } else if (generation === queueHandoffGeneration && awaitingConfirmation) {
                set({ queueHandoff: { status: 'awaiting-confirmation', direction: 'export', message: null } });
            }
        }
    },
    refreshArtists: () => {
        if (get().mode === 'remote' && get().connectionStatus === 'connected') {
            webSocketService.send('get-artists');
        } else {
            const { user } = get().auth;
            if (!user) return;
            const { mobileDatabase } = require('../services/MobileDatabase');
            mobileDatabase.getArtists(user.id, get().includeWishlistInCollection)
                .then((artists: any[]) => {
                    console.log(`[MobileStore] Loaded ${artists.length} artists from DB`);
                    const mappedArtists: Artist[] = artists.map(a => ({
                        id: a.id,
                        name: a.name,
                        bandcampUrl: a.url,
                        imageUrl: a.image_url
                    }));
                    set({ artists: mappedArtists });
                })
                .catch((err: any) => console.error('[MobileStore] Failed to load artists:', err));
        }
    },
    refreshArtistCollection: (artistId: string, artistName?: string) => {
        const { mode, connectionStatus, offlineMode, auth } = get();
        if (mode === 'remote' && connectionStatus === 'connected') {
            set({ isArtistCollectionLoading: true });
            webSocketService.send('get-artist-collection', artistId);
            return;
        }

        if (!auth.isAuthenticated) {
            console.log('[MobileStore] Skipping artist collection fetch: user not authenticated');
            set({ isArtistCollectionLoading: false });
            return;
        }
        set({ isArtistCollectionLoading: true });
        if (offlineMode) {
            if (!auth.user) {
                set({ isArtistCollectionLoading: false });
                return;
            }
            const { mobileDatabase } = require('../services/MobileDatabase');
            const resolvedArtistName = artistName || get().artists.find(artist => artist.id === artistId)?.name;
            mobileDatabase.getCollectionByArtistNames(auth.user.id, resolvedArtistName ? [resolvedArtistName] : [])
                .then((items: CollectionItem[]) => set({
                    artistCollection: {
                        items,
                        totalCount: items.length,
                        lastUpdated: new Date().toISOString()
                    },
                    isArtistCollectionLoading: false
                }))
                .catch((err: any) => {
                    console.error('[MobileStore] Failed to load cached artist collection:', err);
                    set({ isArtistCollectionLoading: false });
                });
        } else {
            const { mobileScraperService } = require('../services/MobileScraperService');
            mobileScraperService.fetchCollection(false)
                .then((collection: any) => {
                    const items = collection.items || [];
                    const includeWishlist = get().includeWishlistInCollection;
                    const artistItems = items.filter((item: any) => {
                        const data = item.type === 'album' ? item.album : item.track;
                        const artistMatch = data && (data.artistId === artistId || data.artist.toLowerCase().replace(/[^a-z0-9]/g, '-') === artistId.replace('name-', ''));
                        return artistMatch && (!item.isWishlist || includeWishlist);
                    });
                    set({
                        artistCollection: {
                            items: artistItems,
                            totalCount: artistItems.length,
                            lastUpdated: new Date().toISOString()
                        },
                        isArtistCollectionLoading: false
                    });
                })
                .catch((err: any) => {
                    console.error('[MobileStore] Failed to load artist collection:', err);
                    set({ isArtistCollectionLoading: false });
                });
        }
    },
    getArtistsBulkItems: async (artistNames: string[]): Promise<CollectionItem[]> => {
        if (artistNames.length === 0) return [];
        const { mode, connectionStatus, collection, auth } = get();
        if (mode === 'remote' && connectionStatus === 'connected') {
            let itemsToFilter: CollectionItem[] = [];

            // Use existing collection if it has sufficient items (more than typical 50 limit)
            if (collection?.items && collection.items.length > 50) {
                itemsToFilter = collection.items;
            } else {
                // Fetch full collection (empty payload = returns all items)
                itemsToFilter = await new Promise<CollectionItem[]>((resolve, reject) => {
                    const timeout = setTimeout(() => reject(new Error('Collection fetch timeout')), 30000);
                    const handler = (data: Collection) => {
                        clearTimeout(timeout);
                        webSocketService.off('collection-data', handler);
                        resolve(data?.items || []);
                    };
                    webSocketService.on('collection-data', handler);
                    webSocketService.send('get-collection', {
                        forceRefresh: false,
                        offset: 0,
                        limit: 10000, // Large limit to get everything for filtering
                        query: '',
                        sortKey: 'default',
                        sortDirection: 'asc',
                        includeWishlist: true, // Get everything
                        dedupeEnabled: false // Don't dedupe before local filtering
                    });
                });
            }

            const nameSet = new Set(artistNames.map(n => n.toLowerCase()));
            return itemsToFilter.filter(item => {
                const artist = (item.type === 'album' ? item.album?.artist : item.track?.artist) || '';
                const artistMatches = nameSet.has(artist.toLowerCase());
                if (!artistMatches) return false;

                // Respect global wishlist toggle
                if (item.isWishlist && !get().includeWishlistInCollection) return false;

                return true;
            });
        } else {
            if (!auth.user) return [];
            const { mobileDatabase } = require('../services/MobileDatabase');
            return mobileDatabase.getCollectionByArtistNames(auth.user.id, artistNames);
        }
    },

    toggleIncludeWishlistInCollection: async () => {
        const newValue = !get().includeWishlistInCollection;
        set({ includeWishlistInCollection: newValue });
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('includeWishlistInCollection', newValue);

        if (!newValue) {
            set({ collectionFilterWishlist: true });
            await mobileDatabase.setSetting('collectionFilterWishlist', true);
        }

        // Refresh collection to reflect wishlist visibility
        get().refreshCollection(true, '', true);
    },

    setCollectionSortKey: async (key) => {
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('collection_sort_key', key);
        set({ collectionSortKey: key });
        get().refreshCollection(true);
    },

    setCollectionSortDirection: async (direction) => {
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('collection_sort_direction', direction);
        set({ collectionSortDirection: direction });
        get().refreshCollection(true);
    },

    setCollectionFilterAlbums: async (show) => {
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('collection_filter_albums', show);
        set({ collectionFilterAlbums: show });
        get().refreshCollection(true);
    },

    setCollectionFilterTracks: async (show) => {
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('collection_filter_tracks', show);
        set({ collectionFilterTracks: show });
        get().refreshCollection(true);
    },

    setCollectionFilterWishlist: async (show) => {
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('collection_filter_wishlist', show);
        set({ collectionFilterWishlist: show });
        get().refreshCollection(true);
    },

    setCollectionFilterDownloaded: async (show) => {
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('collectionFilterDownloaded', show);
        set({ collectionFilterDownloaded: show });
        get().refreshCollection(true);
    },

    setDedupeEnabled: async (enabled) => {
        set({ dedupeEnabled: enabled });
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('dedupe_enabled', enabled);
        get().refreshCollection(true);
    },
    setCrossfadeEnabled: async (enabled) => {
        set({ crossfadeEnabled: enabled });
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('crossfadeEnabled', enabled);
    },
    setCrossfadeDuration: async (duration) => {
        const { mobileDatabase } = require('../services/MobileDatabase');
        await mobileDatabase.setSetting('crossfadeDuration', duration);
        set({ crossfadeDuration: duration });
    }
}));

// Initialize Listeners
let isRemoteTrackLoading = false;
type RemoteSeekTarget = { position: number; mediaId?: string; hostIp: string };
let pendingRemoteSeek: (RemoteSeekTarget & { expiresAt: number }) | undefined;
let isRemoteMirrorSeeking = false;
let queuedRemoteMirrorSeek: RemoteSeekTarget | undefined;
let lastRemoteMirrorSeek: (RemoteSeekTarget & { startedAt: number }) | undefined;
let remoteMirrorGeneration = 0;
let lastReorderTime = 0;
const REMOTE_MIRROR_SEEK_INTERVAL_MS = 2000;

function resetRemotePlaybackGuards(): void {
    remoteMirrorGeneration++;
    pendingRemoteSeek = undefined;
    queuedRemoteMirrorSeek = undefined;
    lastRemoteMirrorSeek = undefined;
    isRemoteMirrorSeeking = false;
    lastReorderTime = 0;
}

async function syncRemoteMirrorPosition(target: RemoteSeekTarget): Promise<void> {
    const generation = remoteMirrorGeneration;
    if (isRemoteMirrorSeeking) {
        queuedRemoteMirrorSeek = target;
        return;
    }

    isRemoteMirrorSeeking = true;
    try {
        let next: RemoteSeekTarget | undefined = target;
        while (next) {
            if (generation !== remoteMirrorGeneration) break;
            const current = useStore.getState();
            const mediaId = current.queue.items[current.queue.currentIndex]?.id ?? current.currentTrack?.id;
            if (current.mode !== 'remote' || !current.storeInitialized || current.hostIp !== next.hostIp ||
                mediaId !== next.mediaId || isRemoteTrackLoading) break;
            lastRemoteMirrorSeek = { ...next, startedAt: Date.now() };
            try {
                await TrackPlayer.seekTo(next.position);
            } catch {
                console.warn('[RemoteMode] Failed to seek mirrored playback.');
            }
            if (generation !== remoteMirrorGeneration) break;
            next = queuedRemoteMirrorSeek;
            queuedRemoteMirrorSeek = undefined;
        }
    } finally {
        if (generation === remoteMirrorGeneration) isRemoteMirrorSeeking = false;
    }
}

async function reconcilePendingExportOutcome(): Promise<void> {
    const pending = pendingExportOutcome;
    if (!pending || !webSocketService.isConnected() || useStore.getState().mode !== 'standalone') return;
    const outcome = await getDesktopTransferStatus(pending.transferId);
    if (pendingExportOutcome !== pending || useStore.getState().mode !== 'standalone') return;
    if (outcome === 'unknown') {
        if (pending.attempts++ < 4 && webSocketService.isConnected()) {
            setTimeout(() => {
                if (pendingExportOutcome === pending) void reconcilePendingExportOutcome();
            }, 2000);
        }
        return;
    }
    pendingExportOutcome = null;
    if (outcome === 'succeeded') {
        useStore.setState({ queueHandoff: { status: 'idle', direction: null, message: null } });
        return;
    }
    if (pending.pauseSnapshot && queueHandoffSignature(useStore.getState().queue) === pending.phoneQueueSignature) {
        const { mobilePlayerService } = require('../services/MobilePlayerService');
        await mobilePlayerService.restoreQueueHandoffPlayback(pending.pauseSnapshot).catch(() => false);
    }
    useStore.setState({ queueHandoff: {
        status: 'error',
        direction: 'export',
        message: 'The desktop could not start the transferred queue. Phone playback was restored when possible.',
    } });
}

function clearPendingQueueHandoffConfirmation() {
    pendingQueueHandoffConfirmation = null;
    if (useStore.getState().queueHandoff.status === 'awaiting-confirmation') {
        useStore.setState({ queueHandoff: { status: 'idle', direction: null, message: null } });
    }
}

useStore.subscribe((state) => {
    const pending = pendingQueueHandoffConfirmation;
    if (!pending || state.queueHandoff.status !== 'awaiting-confirmation') return;
    const { mobilePlayerService } = require('../services/MobilePlayerService');
    const trackId = state.queue.items[state.queue.currentIndex]?.track.id || state.currentTrack?.id || null;
    if (state.mode !== 'standalone' || !state.desktopSocketConnected || !webSocketService.isConnected() ||
        !state.desktopQueueHandoffAvailable || queueHandoffSignature(state.queue) !== pending.phoneQueueSignature ||
        trackId !== pending.phoneTrackId ||
        (mobilePlayerService.getPlaybackActionRevision?.() ?? 0) !== pending.phoneActionRevision) {
        clearPendingQueueHandoffConfirmation();
    }
});

function updateDesktopQueueAvailability(
    availability: AppState['desktopQueueAvailability'],
    extra: Partial<AppState> = {},
) {
    const current = useStore.getState();
    useStore.setState({
        ...extra,
        desktopQueueAvailability: availability,
        desktopQueueAvailabilityRevision: current.desktopQueueAvailabilityRevision +
            (current.desktopQueueAvailability === availability ? 0 : 1),
    });
}

function syncDesktopStateSubscription(): void {
    if (!webSocketService.isConnected()) return;
    const { mode } = useStore.getState();
    if (desktopQueueHandoffStatusSupported) {
        webSocketService.send('set-state-subscription', { mode });
    } else if (mode === 'standalone') {
        webSocketService.send('get-state');
    }
}

function applyDesktopQueueHandoffStatus(payload: unknown): void {
    if (!payload || typeof payload !== 'object' || !desktopQueueHandoffStatusSupported ||
        !webSocketService.isConnected() || !useStore.getState().desktopSocketConnected) return;
    const status = payload as Record<string, unknown>;
    if (typeof status.queueNonempty !== 'boolean' || typeof status.hasActiveTrack !== 'boolean' ||
        (status.hasActiveTrack && !status.queueNonempty) || !Number.isSafeInteger(status.queueVersion) ||
        !Number.isSafeInteger(status.actionVersion) || (status.queueVersion as number) < 0 ||
        (status.actionVersion as number) < 0) return;
    updateDesktopQueueAvailability(status.queueNonempty ? 'nonempty' : 'empty', {
        desktopQueueCurrentTrackAvailable: status.hasActiveTrack,
    });
    const pending = pendingQueueHandoffConfirmation;
    if (pending && !pending.desktopQueueSignature.endsWith(`|${status.queueVersion}|${status.actionVersion}`)) {
        clearPendingQueueHandoffConfirmation();
    }
}

webSocketService.on('queue-handoff-status', applyDesktopQueueHandoffStatus);

webSocketService.on('connection-ready', (payload: { host?: string }) => {
    const host = payload?.host;
    if (!host || pendingVerifiedRecoveryHost !== host) return;
    pendingVerifiedRecoveryHost = null;
    const recentIps = [host, ...useStore.getState().recentIps.filter(ip => ip !== host)].slice(0, 3);
    useStore.setState({ hostIp: host, recentIps });
    void AsyncStorage.setItem('recent_ips', JSON.stringify(recentIps)).catch(() => {
        console.warn('Could not save recent desktop addresses.');
    });
});

webSocketService.on('connection-status', (status, isExplicit) => {
    const { mode, connectionStatus: currentStatus } = useStore.getState();
    desktopQueueHandoffStatusSupported = false;

    if (status === 'connected' && webSocketService.isConnected()) {
        if (queueHandoffCapabilityTimeout) clearTimeout(queueHandoffCapabilityTimeout);
        updateDesktopQueueAvailability('unknown', {
            desktopSocketConnected: true,
            desktopQueueHandoffAvailable: false,
            desktopQueueHandoffCapabilityChecked: false,
            desktopQueueCurrentTrackAvailable: false,
        });
        queueHandoffCapabilityTimeout = setTimeout(() => {
            queueHandoffCapabilityTimeout = null;
            if (useStore.getState().desktopSocketConnected && !useStore.getState().desktopQueueHandoffCapabilityChecked) {
                useStore.setState({ desktopQueueHandoffCapabilityChecked: true });
                syncDesktopStateSubscription();
            }
        }, 3000);
        if (pendingExportOutcome) void reconcilePendingExportOutcome();
    } else {
        pendingVerifiedRecoveryHost = null;
        if (queueHandoffCapabilityTimeout) clearTimeout(queueHandoffCapabilityTimeout);
        queueHandoffCapabilityTimeout = null;
        queueHandoffGeneration++;
        pendingQueueHandoffConfirmation = null;
        cancelQueueHandoffRequests('The desktop connection was lost.');
        const handoffState = useStore.getState();
        if (handoffState.queueHandoff.status === 'running' && handoffState.queueHandoff.direction === 'import') {
            const { mobilePlayerService } = require('../services/MobilePlayerService');
            mobilePlayerService.cancelPendingLoad?.();
        }
        useStore.setState({
            ...(handoffState.queueHandoff.status === 'running'
                ? {}
                : { queueHandoff: { status: 'idle' as const, direction: null, message: null } }),
            desktopQueueHandoffAvailable: false,
            desktopQueueHandoffCapabilityChecked: false,
            desktopQueueCurrentTrackAvailable: false,
        });
        updateDesktopQueueAvailability('unknown', {
            desktopSocketConnected: false,
        });
    }

    // In standalone mode, we don't want background WebSocket drops 
    // to overwrite our 'connected' state unless it's an explicit disconnect.
    if (mode === 'standalone' && status === 'disconnected' && !isExplicit) {
        return;
    }

    if (mode === 'remote' && currentStatus !== status) {
        useStore.setState({ connectionStatus: status });
    }

    if (mode === 'remote' && status === 'disconnected' && isExplicit) {
        // Clear last_ip to prevent auto-reconnect loop on app focus/restart
        AsyncStorage.removeItem('last_ip');
    }

    // Flush the outbox and re-pull the mirror on every socket open, standalone included.
    if (status === 'connected') {
        useStore.getState().syncPlaylists();
    }

    if (status === 'connected' && useStore.getState().mode === 'remote') {
        // Request initial data - reset to 0 but use cache if available
        useStore.getState().refreshCollection(false);
        useStore.getState().refreshPlaylists();
        webSocketService.send('get-bandcamp-playlists');
        webSocketService.send('get-radio-stations');
        webSocketService.send('get-artists');
    }
});

webSocketService.on('state-changed', async (payload: Partial<PlayerState>) => {
    const snapshot = normalizeUsableRemoteSnapshot(payload);
    if (!snapshot) {
        if (webSocketService.isConnected()) webSocketService.send('get-state');
        return;
    }
    payload = {
        ...payload,
        queue: snapshot.queue,
        currentTrack: snapshot.currentTrack,
        currentTime: snapshot.position,
        duration: snapshot.duration,
    };
    const state = useStore.getState();
    if (state.mode === 'standalone') {
        if (payload.queue && Array.isArray(payload.queue.items)) {
            const rawSnapshot = {
                queue: payload.queue,
                currentTrack: payload.currentTrack,
                currentIndex: payload.queue.currentIndex,
                position: payload.currentTime,
                duration: payload.duration,
            };
            updateDesktopQueueAvailability(payload.queue.items.length > 0 ? 'nonempty' : 'empty', {
                desktopQueueCurrentTrackAvailable: hasRawActiveDesktopTrack(rawSnapshot),
            });
            const pending = pendingQueueHandoffConfirmation;
            if (pending) {
                const normalized = normalizeDesktopQueueSnapshot(rawSnapshot);
                const latestSignature = normalized ? desktopQueueSignature(normalized) : '';
                const expectedSignature = pending.desktopQueueSignature.replace(/\|\d+\|\d+$/, '');
                if (!normalized || latestSignature !== expectedSignature ||
                    (pending.direction === 'import' && !hasRawActiveDesktopTrack(rawSnapshot))) {
                    pendingQueueHandoffConfirmation = null;
                    useStore.setState({ queueHandoff: { status: 'idle', direction: null, message: null } });
                }
            }
        }
        return;
    }
    if (state.mode !== 'remote' || !state.storeInitialized) return;
    const currentState = useStore.getState();
    const prevTrackId = currentState.currentTrack?.id;

    if (payload.queue && payload.queue.items) {
        const isRecentReorder = Date.now() - lastReorderTime < 2500;
        const currentItems = currentState.queue.items;
        const incomingItems = payload.queue.items;

        let isIdenticalSequence = currentItems.length === incomingItems.length;
        if (isIdenticalSequence) {
            for (let i = 0; i < currentItems.length; i++) {
                const cTrack = currentItems[i]?.track;
                const iTrack = incomingItems[i]?.track;
                if ((cTrack?.id && iTrack?.id && cTrack.id !== iTrack.id) ||
                    (cTrack?.streamUrl && iTrack?.streamUrl && cTrack.streamUrl !== iTrack.streamUrl) ||
                    (cTrack?.title && iTrack?.title && cTrack.title !== iTrack.title)) {
                    isIdenticalSequence = false;
                    break;
                }
            }
        }

        if (isIdenticalSequence || (isRecentReorder && currentItems.length === incomingItems.length)) {
            payload = {
                ...payload,
                queue: {
                    ...payload.queue,
                    items: currentItems
                }
            };
        }
    }

    useStore.setState(payload);

    // Sync with TrackPlayer
    try {
        const trackChanged = payload.currentTrack && (
            payload.currentTrack.id !== prevTrackId ||
            payload.currentTrack.streamUrl !== currentState.currentTrack?.streamUrl
        );

        if (trackChanged) {
            if (isRemoteTrackLoading) {
                console.log('[RemoteMode] Track changed while loading — skipping duplicate load');
                return;
            }
            isRemoteTrackLoading = true;
            try {
                // Get the newly updated state, not the old currentState
                const newState = useStore.getState();
                await addTrack(
                    payload.currentTrack!,
                    newState.hostIp,
                    newState.queue.items,
                    newState.queue.currentIndex,
                    () => useStore.getState().duration,
                );
            } finally {
                isRemoteTrackLoading = false;
            }
            if (useStore.getState().mode !== 'remote') return;
            const { currentTrack, currentTime, hostIp, mode, queue } = useStore.getState();
            if (mode === 'remote' && currentTrack?.id === payload.currentTrack?.id &&
                Math.abs(TrackPlayer.getProgress().position - currentTime) > 2) {
                const mediaId = queue.items[queue.currentIndex]?.id ?? currentTrack?.id;
                await syncRemoteMirrorPosition({ position: currentTime, mediaId, hostIp });
            }
        }

        if (useStore.getState().mode !== 'remote') return;
        const { isPlaying } = useStore.getState();
        if (isPlaying) {
            const playbackState = TrackPlayer.getPlaybackState();
            const isDead = playbackState === PlaybackState.Idle || playbackState === PlaybackState.Error || playbackState === PlaybackState.Ended;
            const isBackground = RNAppState.currentState !== 'active';

            if (isDead && isBackground) {
                console.log('[RemoteMode] Ignoring play command from desktop: app is in background and foreground service is dead');
            } else {
                void TrackPlayer.play().catch(() => {
                    console.warn('[RemoteMode] Failed to resume mirrored playback.');
                });
            }
        } else {
            void TrackPlayer.pause().catch(() => {
                console.warn('[RemoteMode] Failed to pause mirrored playback.');
            });
        }
    } catch {
        console.error('Failed to sync TrackPlayer state.');
    }
});

webSocketService.on('desktop-queue-snapshot', (payload) => {
    if (!payload || typeof payload.requestId !== 'string') return;
    const handoffRequest = queueHandoffRequests.get(payload.requestId);
    if (handoffRequest?.event === 'desktop-queue-snapshot') {
        clearTimeout(handoffRequest.timeout);
        queueHandoffRequests.delete(payload.requestId);
        const snapshot = normalizeQueueHandoffSnapshot(payload.snapshot);
        if (snapshot) {
            updateDesktopQueueAvailability(snapshot.queue.items.length > 0 ? 'nonempty' : 'empty', {
                desktopQueueCurrentTrackAvailable: snapshot.hasActiveTrack,
            });
            handoffRequest.resolve({ ...payload, snapshot });
        } else {
            handoffRequest.reject(new Error('The desktop returned an invalid queue snapshot.'));
        }
    }
});

for (const responseEvent of [
    'desktop-queue-paused',
    'desktop-queue-resume-result',
    'desktop-queue-handoff-completed',
    'desktop-queue-transfer-ready',
    'desktop-queue-transfer-chunk-ack',
    'desktop-queue-transfer-prepared',
    'desktop-queue-transfer-result',
    'desktop-queue-transfer-status',
]) {
    webSocketService.on(responseEvent, (payload) => {
        if (!payload || typeof payload.requestId !== 'string') return;
        const request = queueHandoffRequests.get(payload.requestId);
        if (!request || request.event !== responseEvent) return;
        clearTimeout(request.timeout);
        queueHandoffRequests.delete(payload.requestId);
        request.resolve(payload);
    });
}

webSocketService.on('capabilities', (payload) => {
    const available = Array.isArray(payload?.capabilities) && payload.capabilities.includes('queue-handoff-v1');
    const statusSupported = available && payload.capabilities.includes('queue-handoff-status-v1');
    const subscriptionChanged = statusSupported !== desktopQueueHandoffStatusSupported;
    desktopQueueHandoffStatusSupported = statusSupported;
    const current = useStore.getState();
    if (queueHandoffCapabilityTimeout) clearTimeout(queueHandoffCapabilityTimeout);
    queueHandoffCapabilityTimeout = null;
    if (available !== current.desktopQueueHandoffAvailable) {
        queueHandoffGeneration++;
        pendingQueueHandoffConfirmation = null;
        cancelQueueHandoffRequests('Desktop queue transfer capability changed.');
    }
    useStore.setState({
        desktopQueueHandoffAvailable: available,
        desktopQueueHandoffCapabilityChecked: true,
        ...(current.queueHandoff.status === 'running'
            ? {}
            : { queueHandoff: { status: 'idle' as const, direction: null, message: null } }),
    });
    if (statusSupported) applyDesktopQueueHandoffStatus(payload.queueHandoffStatus);
    if (subscriptionChanged || !current.desktopQueueHandoffCapabilityChecked || available !== current.desktopQueueHandoffAvailable) {
        syncDesktopStateSubscription();
    }
});

webSocketService.on('collection-data', (collectionData) => {
    if (useStore.getState().mode !== 'remote') return;
    const currentStore = useStore.getState();
    const isReset = collectionData.offset === 0;

    let newItems = [];
    if (isReset || !currentStore.collection) {
        newItems = collectionData.items;
    } else {
        // Append
        newItems = [...currentStore.collection.items, ...collectionData.items];
    }

    // De-dupe by ID just in case
    const uniqueItems = Array.from(new Map(newItems.map((item: { id: any; }) => [item.id, item])).values());

    useStore.setState({
        collection: {
            ...collectionData,
            items: uniqueItems,
            // If totalCount is available, use it to check hasMore. 
            // If not, rely on whether we got fewer items than limit?
            // Desktop sends totalCount which is TOTAL in DB.
            // But we can check if new items length < limit.
            // Or checks offset + length >= totalCount
        },
        collectionOffset: (collectionData.offset || 0) + collectionData.items.length,
        hasMoreCollection: (collectionData.offset || 0) + collectionData.items.length < collectionData.totalCount,
        isCollectionLoading: false
    });
});


// A pull hint, not data: the payload has no tracks, and PlaylistSyncService drops the
// hint outright while a cycle is in flight (that cycle ends with a pull anyway). Never
// used to trigger a flush — the host broadcasts this to every client on every mutation.
webSocketService.on('playlists-data', () => {
    useStore.getState().syncPlaylists();
});

webSocketService.on('bandcamp-playlists-data', (bandcampPlaylists) => {
    if (useStore.getState().mode !== 'remote') return;
    useStore.setState({ bandcampPlaylists, isLoadingBandcampPlaylists: false });
});

webSocketService.on('radio-data', (radioStations) => {
    if (useStore.getState().mode !== 'remote') return;
    useStore.setState({ radioStations });
});

webSocketService.on('artists-data', (artists) => {
    if (useStore.getState().mode !== 'remote') return;
    useStore.setState({ artists });
});

webSocketService.on('artist-collection-data', (artistCollection) => {
    if (useStore.getState().mode !== 'remote') return;
    useStore.setState({ artistCollection, isArtistCollectionLoading: false });
});

// Mobile Scraper Events
// The actions handle the state setting directly via promise handling rather than event listeners.

webSocketService.on('time-update', async (payload) => {
    const state = useStore.getState();
    if (state.mode !== 'remote' || !state.storeInitialized) return;

    const position = payload.currentTime;
    if (position === undefined) {
        useStore.setState(payload);
        return;
    }

    const now = Date.now();
    const mediaId = state.queue.items[state.queue.currentIndex]?.id ?? state.currentTrack?.id;
    const hostIp = state.hostIp;
    const pending = pendingRemoteSeek;
    const confirmsSeek = pending !== undefined && pending.mediaId === mediaId && pending.hostIp === hostIp &&
        now <= pending.expiresAt && Math.abs(position - pending.position) < 0.5;
    if (pending && (confirmsSeek || now > pending.expiresAt || pending.mediaId !== mediaId || pending.hostIp !== hostIp)) {
        pendingRemoteSeek = undefined;
    }

    const positionChange = position - state.currentTime;
    if (!confirmsSeek && positionChange < 0 && positionChange > -2) {
        if (payload.duration !== undefined) useStore.setState({ duration: payload.duration });
        return;
    }
    useStore.setState(payload);

    if (isRemoteTrackLoading) return;
    const isPositionJump = Math.abs(positionChange) >= 2;
    if (isRemoteMirrorSeeking && !confirmsSeek && !isPositionJump) return;
    if (!confirmsSeek && !isPositionJump &&
        (TrackPlayer.getPlaybackState() === PlaybackState.Buffering ||
            (lastRemoteMirrorSeek && lastRemoteMirrorSeek.mediaId === mediaId && lastRemoteMirrorSeek.hostIp === hostIp &&
                now - lastRemoteMirrorSeek.startedAt < REMOTE_MIRROR_SEEK_INTERVAL_MS))) return;
    if (!isRemoteMirrorSeeking && Math.abs(TrackPlayer.getProgress().position - position) <= (confirmsSeek ? 0.1 : 2)) return;

    await syncRemoteMirrorPosition({ position, mediaId, hostIp });
});

const { mobileCacheService: cacheSvc } = require('../services/MobileCacheService');

cacheSvc.onProgress((data: any) => {
    const { trackId, albumId, progress, total, completed } = data;

    useStore.setState((state) => {
        const nextActive = { ...state.activeDownloads };

        if (trackId && progress !== undefined) {
            nextActive[trackId] = { progress, totalBytesExpected: total || 1, totalBytesWritten: (progress / 100) * (total || 1) };
        }

        if (albumId && total && completed !== undefined) {
            const overallProgress = (completed / total) * 100;
            nextActive[`album-${albumId}`] = { progress: overallProgress, totalBytesExpected: 1, totalBytesWritten: overallProgress / 100 };
        }

        return { activeDownloads: nextActive };
    });

    if (trackId && progress >= 100) {
        setTimeout(() => {
            useStore.setState((state) => {
                const next = { ...state.activeDownloads };
                delete next[trackId];
                if (albumId && completed === total) {
                    delete next[`album-${albumId}`];
                }
                return { activeDownloads: next };
            });
        }, 1000);
    }
});

cacheSvc.onStatsUpdate((stats: any) => {
    useStore.setState({
        cachedTrackIds: stats.cachedTrackIds,
        cachedAlbumIds: stats.cachedAlbumIds,
    });
});
