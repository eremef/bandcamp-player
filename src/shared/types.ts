/**
 * Core domain types for the Beta Player application
 */

// ============================================================================
// Track & Album Types
// ============================================================================

export interface Track {
  id: string;
  title: string;
  artist: string;
  artistId?: string;
  album: string;
  albumId?: string;
  duration: number; // in seconds
  trackNumber?: number;
  artworkUrl: string;
  streamUrl: string;
  bandcampUrl: string;
  isCached: boolean;
  cachedPath?: string;
  playlistEntryId?: string;
  radioStationId?: string; // For radio stations added to playlists - resolved lazily
  hasStream?: boolean;
  isPreorderTrack?: boolean;
}

export interface Album {
  id: string;
  title: string;
  artist: string;
  artistId?: string;
  artworkUrl: string;
  bandcampUrl: string;
  releaseDate?: string;
  tracks: Track[];
  trackCount: number;
  isPreorder?: boolean;
}

export interface Artist {
  id: string;
  name: string;
  bandcampUrl: string;
  imageUrl?: string;
}

// ============================================================================
// Collection Types
// ============================================================================

export interface CollectionItem {
  id: string;
  type: "album" | "track";
  source?: "collection" | "wishlist";
  isWishlist?: boolean;
  token?: string;
  album?: Album;
  track?: Track;
  purchaseDate?: string;
  index?: number;
}

export interface Collection {
  items: CollectionItem[];
  totalCount: number;
  lastUpdated: string;
  isSimulated?: boolean;
  offset?: number;
  limit?: number;
}

// ============================================================================
// Playlist Types
// ============================================================================

export interface Playlist {
  id: string;
  name: string;
  description?: string;
  tracks: Track[];
  trackCount: number;
  totalDuration: number; // in seconds
  artworkUrl?: string; // First track's artwork or custom
  createdAt: string;
  updatedAt: string;
  isBandcampPlaylist?: boolean; // Flag to indicate if it's a Bandcamp playlist (read-only)
  bandcampUrl?: string; // URL for the Bandcamp playlist
}

export interface PlaylistCreateInput {
  /** Optional caller-supplied id — used by the mobile sync flush so both devices share one id. */
  id?: string;
  name: string;
  description?: string;
}

export interface PlaylistUpdateInput {
  id: string;
  name?: string;
  description?: string;
}

// ============================================================================
// Queue Types
// ============================================================================

export interface QueueItem {
  id: string; // Unique queue item ID
  track: Track;
  source: "collection" | "playlist" | "radio" | "search";
  sourceId?: string; // Playlist ID if from playlist
  radioStation?: RadioStation; // Store radio station for lazy loading
}

export interface Queue {
  items: QueueItem[];
  currentIndex: number;
  shuffleOrder?: number[]; // Indices for shuffle mode
}

export interface DesktopQueueHandoffStatus {
  queueNonempty: boolean;
  hasActiveTrack: boolean;
  queueVersion: number;
  actionVersion: number;
}

export interface DesktopQueueSnapshot {
  queue: Queue;
  currentTrack: Track | null;
  currentIndex: number;
  position: number;
  duration: number;
  queueVersion?: number;
  actionVersion?: number;
  isPlaying?: boolean;
  isCasting?: boolean;
  playbackStatusKnown?: boolean;
}

// ============================================================================
// Player State Types
// ============================================================================

export type RepeatMode = "off" | "one" | "all";
export type Theme = "light" | "dark" | "system" | "high-contrast";

/** Direction(s) in which playlists are synced with mobile clients. Desktop is authoritative. */
export type PlaylistSyncMode =
  | "two-way"
  | "desktop-to-mobile"
  | "mobile-to-desktop"
  | "disabled";

export interface PlayerState {
  isPlaying: boolean;
  currentTrack: Track | null;
  currentTime: number;
  duration: number;
  volume: number; // 0-1
  isMuted: boolean;
  repeatMode: RepeatMode;
  isShuffled: boolean;
  queue: Queue;
  isCasting: boolean;
  playbackConfirmationId?: string;
  discoveryPlaybackRevision?: number;
  castDevice?: CastDevice;
  error?: string | null;
}

// ============================================================================
// Radio Types
// ============================================================================

export interface RadioStation {
  id: string;
  name: string;
  description?: string;
  longDescription?: string;
  imageCaption?: string;
  imageUrl?: string;
  streamUrl: string;
  date?: string;
  duration?: number;
}

export interface RadioState {
  isActive: boolean;
  currentStation: RadioStation | null;
  currentTrack: Track | null;
}

// ============================================================================
// Authentication Types
// ============================================================================

export interface BandcampUser {
  id: string;
  username: string;
  displayName?: string;
  avatarUrl?: string;
  profileUrl: string;
}

export interface AuthState {
  isAuthenticated: boolean;
  user: BandcampUser | null;
  sessionExpiry?: string;
}

// ============================================================================
// Last.fm Types
// ============================================================================

export interface LastfmUser {
  name: string;
  url: string;
  imageUrl?: string;
}

export interface LastfmState {
  isConnected: boolean;
  user: LastfmUser | null;
  sessionStatus?: "loading" | "disconnected" | "connected" | "reconnect-required" | "storage-error";
  deliveryStatus?: "idle" | "sending" | "offline" | "retrying" | "configuration-error";
  pendingCount?: number;
  legacyPendingCount?: number;
  lastAcceptedAt?: number;
  lastError?: string;
}

export interface ScrobbleData {
  artist: string;
  track: string;
  album?: string;
  duration?: number;
  timestamp: number;
}

// ============================================================================
// Settings Types
// ============================================================================

export type SortKey = "default" | "artist" | "album";
export type SortDirection = "asc" | "desc";
export type CollectionViewMode = "grid" | "list";
export type CoverSize = "small" | "medium" | "large";
export interface RemoteNetworkInterface {
  name: string;
  address: string;
}

export interface AppSettings {
  // Cache settings
  cacheEnabled: boolean;
  cacheMaxSizeGb: number;
  cacheLocation: string;
  downloadWifiOnly?: boolean;

  // Playback settings
  defaultVolume: number;
  crossfadeEnabled: boolean;
  crossfadeDuration: number; // in seconds, 0 = disabled

  // UI settings
  startMinimized: boolean;
  startAtLogin?: boolean;
  startAtLoginAvailable?: boolean;
  minimizeToTray: boolean;
  showNotifications: boolean;
  remoteEnabled: boolean;
  remoteSecurityMode: RemoteSecurityMode;
  remoteInterfaceName?: string;
  playlistSyncMode: PlaylistSyncMode;
  discordRpcEnabled: boolean;
  theme: Theme;
  swipeTabsEnabled?: boolean;
  allowBetaUpdates: boolean;

  // Collection settings
  deduplicateCollection: boolean;
  collectionSortKey: SortKey;
  collectionSortDirection: SortDirection;
  collectionFilterAlbums: boolean;
  collectionFilterTracks: boolean;
  collectionFilterWishlist: boolean;
  collectionFilterDownloaded: boolean;
  collectionViewMode: CollectionViewMode;
  collectionCoverSize: CoverSize;
  artistsViewMode: CollectionViewMode;
  artistsCoverSize: CoverSize;
  playlistsViewMode: CollectionViewMode;
  playlistsCoverSize: CoverSize;
  radioViewMode: CollectionViewMode;
  radioCoverSize: CoverSize;

  // Offline mode
  offlineMode: boolean;
  includeWishlistInCollection: boolean;

  // Scrobbling
  scrobblingEnabled: boolean;
  scrobbleThreshold: number; // percentage (0-100)

  // Last.fm credentials (encrypted)
  lastfmSessionKey?: string;
  lastfmApiKey?: string;
  lastfmApiSecret?: string;

  // Saved queue state
  savedQueue?: Queue;
  queueWidth?: number;
}

// ============================================================================
// Cache Types
// ============================================================================

export interface CacheEntry {
  trackId: string;
  albumId?: string;
  filePath: string;
  fileSize: number;
  cachedAt: string;
  lastAccessedAt: string;
  title?: string;
  artist?: string;
  album?: string;
  duration?: number;
  trackNumber?: number;
  artworkUrl?: string;
}

export interface CacheStats {
  totalSize: number; // in bytes
  trackCount: number;
  maxSize: number; // in bytes
  usagePercent: number;
}

// ============================================================================
// UI State Types
// ============================================================================

export type ViewType =
  | "discover"
  | "collection"
  | "playlists"
  | "playlist-detail"
  | "album-detail"
  | "artists"
  | "radio"
  | "radio-detail"
  | "settings"
  | "cache";

export interface UIState {
  currentView: ViewType;
  selectedPlaylistId?: string;
  isQueueVisible: boolean;
  isMiniPlayer: boolean;
  isLoading: boolean;
  searchQuery: string;
}

// ============================================================================
// Error Types
// ============================================================================

export interface AppError {
  code: string;
  message: string;
  details?: unknown;
}

// ============================================================================
// Chromecast Types
// ============================================================================

export interface CastDevice {
  id: string;
  name: string;
  host: string;
  friendlyName: string;
  type: string;
  status: "connected" | "disconnected" | "connecting";
}

export interface CastStatus {
  status: "connected" | "disconnected" | "connecting";
  device?: CastDevice;
}

// ============================================================================
// Remote Control Types
// ============================================================================

export interface RemoteClient {
  id: string;
  ip: string;
  userAgent: string;
  connectedAt: string;
  lastActiveAt: string;
  deviceInfo?: {
    platform: string;
    appVersion: string;
    device: string;
  };
  paired?: boolean;
  pairingId?: string;
  securityMode?: RemoteSecurityMode;
}

export type RemoteSecurityMode = "safe" | "unsafe";

export interface RemotePairingRecord {
  id: string;
  tokenHash: string;
  name: string;
  platform: string;
  appVersion: string;
  device: string;
  createdAt: string;
  lastConnectedAt: string | null;
}

export interface RemotePairedDevice {
  id: string;
  ip: string;
  name: string;
  platform: string;
  appVersion: string;
  device: string;
  createdAt: string;
  lastConnectedAt: string | null;
  online: boolean;
}

export interface RemotePairingRequest {
  id: string;
  name: string;
  platform: string;
  appVersion: string;
  device: string;
  ip: string;
  requestedAt: string;
}

export interface RemoteControlStatus {
  isRunning: boolean;
  port: number;
  ip: string;
  url: string;
  listeningAddress?: string;
  generation?: number;
  availableInterfaces?: RemoteNetworkInterface[];
  recommendedAddress?: string | null;
  recommendedInterfaceName?: string | null;
  connections: number;
  securityMode: RemoteSecurityMode;
  caFingerprint: string | null;
  pairingRequests: RemotePairingRequest[];
  error: string | null;
}

export interface RemotePairingInvite {
  code: string;
  expiresAt: string;
  caCertificate: string;
  caFingerprint: string;
}
