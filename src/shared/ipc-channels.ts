/**
 * IPC Channel names for communication between main and renderer processes
 * Using constants ensures type safety and prevents typos
 */

// ============================================================================
// Authentication Channels
// ============================================================================

export const AUTH_CHANNELS = {
  LOGIN: "auth:login",
  LOGOUT: "auth:logout",
  CHECK_SESSION: "auth:check-session",
  GET_USER: "auth:get-user",
  REFRESH_USER: "auth:refresh-user",
  ON_AUTH_CHANGED: "auth:on-changed",
} as const;

// ============================================================================
// Collection Channels
// ============================================================================

export const COLLECTION_CHANNELS = {
  FETCH: "collection:fetch",
  REFRESH: "collection:refresh",
  GET_ALBUM: "collection:get-album",
  GET_TRACK: "collection:get-track",
  SEARCH: "collection:search",
  GET_ARTISTS: "collection:get-artists",
  CLEAR_SIMULATION: "collection:clear-simulation",
  ON_UPDATED: "collection:on-updated",
  ON_REFRESH_STARTED: "collection:on-refresh-started",
  ON_REFRESH_FINISHED: "collection:on-refresh-finished",
} as const;

// ============================================================================
// Player Channels
// ============================================================================

export const PLAYER_CHANNELS = {
  PLAY: "player:play",
  PAUSE: "player:pause",
  TOGGLE_PLAY: "player:toggle-play",
  STOP: "player:stop",
  NEXT: "player:next",
  PREVIOUS: "player:previous",
  SEEK: "player:seek",
  SET_VOLUME: "player:set-volume",
  TOGGLE_MUTE: "player:toggle-mute",
  SET_REPEAT: "player:set-repeat",
  TOGGLE_SHUFFLE: "player:toggle-shuffle",
  GET_STATE: "player:get-state",
  ON_STATE_CHANGED: "player:on-state-changed",
  ON_TRACK_CHANGED: "player:on-track-changed",
  ON_TIME_UPDATE: "player:on-time-update",
  UPDATE_TIME: "player:update-time",
  REPORT_PLAYBACK_STATUS: "player:report-playback-status",
  ON_SEEK: "player:on-seek", // Command from main to renderer to seek audio
  TRACK_ENDED: "player:track-ended",
  REPORT_PLAYBACK_ERROR: "player:report-playback-error",
} as const;

// ============================================================================
// Queue Channels
// ============================================================================

export const QUEUE_CHANNELS = {
  ADD_TRACK: "queue:add-track",
  ADD_TRACKS: "queue:add-tracks",
  ADD_ALBUM: "queue:add-album",
  ADD_PLAYLIST: "queue:add-playlist",
  REMOVE: "queue:remove",
  CLEAR: "queue:clear",
  REORDER: "queue:reorder",
  PLAY_INDEX: "queue:play-index",
  GET_QUEUE: "queue:get",
  ON_UPDATED: "queue:on-updated",
} as const;

// ============================================================================
// Playlist Channels
// ============================================================================

export const PLAYLIST_CHANNELS = {
  GET_ALL: "playlist:get-all",
  GET_BY_ID: "playlist:get-by-id",
  CREATE: "playlist:create",
  UPDATE: "playlist:update",
  DELETE: "playlist:delete",
  ADD_TRACK: "playlist:add-track",
  ADD_TRACKS: "playlist:add-tracks",
  REMOVE_TRACK: "playlist:remove-track",
  REORDER_TRACKS: "playlist:reorder-tracks",
  ON_UPDATED: "playlist:on-updated",
  GET_BANDCAMP_PLAYLISTS: "playlist:get-bandcamp-playlists",
  GET_BANDCAMP_PLAYLIST_TRACKS: "playlist:get-bandcamp-playlist-tracks",
  EXPORT: "playlist:export",
  IMPORT: "playlist:import",
} as const;

// ============================================================================
// Radio Channels
// ============================================================================

export const RADIO_CHANNELS = {
  GET_STATIONS: "radio:get-stations",
  REFRESH_STATIONS: "radio:refresh-stations",
  PLAY_STATION: "radio:play-station",
  STOP: "radio:stop",
  GET_STATE: "radio:get-state",
  ON_STATE_CHANGED: "radio:on-state-changed",
  ADD_TO_QUEUE: "radio:add-to-queue",
  ADD_TO_PLAYLIST: "radio:add-to-playlist",
  ON_STATIONS_UPDATED: "radio:on-stations-updated",
  EXTRACT_TRACKS: "radio:extract-tracks",
  EXTRACT_TO_PLAYLIST: "radio:extract-to-playlist",
  GET_STATION_TRACKS: "radio:get-station-tracks",
} as const;

// ============================================================================
// Cache Channels
// ============================================================================

export const CACHE_CHANNELS = {
  DOWNLOAD_TRACK: "cache:download-track",
  CANCEL_DOWNLOAD: "cache:cancel-download",
  DELETE_TRACK: "cache:delete-track",
  CLEAR_CACHE: "cache:clear",
  GET_STATS: "cache:get-stats",
  GET_CACHED_TRACKS: "cache:get-cached-tracks",
  IS_CACHED: "cache:is-cached",
  DOWNLOAD_ALBUM: "cache:download-album",
  DELETE_ALBUM: "cache:delete-album",
  GET_CACHED_TRACKS_DETAILED: "cache:get-cached-tracks-detailed",
  GET_CACHED_TRACKS_BY_ALBUM: "cache:get-cached-tracks-by-album",
  ON_DOWNLOAD_PROGRESS: "cache:on-download-progress",
  ON_STATS_UPDATED: "cache:on-stats-updated",
} as const;

// ============================================================================
// Scrobbler Channels
// ============================================================================

export const SCROBBLER_CHANNELS = {
  CONNECT: "scrobbler:connect",
  DISCONNECT: "scrobbler:disconnect",
  GET_STATE: "scrobbler:get-state",
  ON_STATE_CHANGED: "scrobbler:on-state-changed",
} as const;

// ============================================================================
// Settings Channels
// ============================================================================

export const SETTINGS_CHANNELS = {
  GET: "settings:get",
  SET: "settings:set",
  RESET: "settings:reset",
  ON_CHANGED: "settings:on-changed",
} as const;

// ============================================================================
// Window Channels
// ============================================================================

export const WINDOW_CHANNELS = {
  MINIMIZE: "window:minimize",
  MAXIMIZE: "window:maximize",
  CLOSE: "window:close",
  TOGGLE_MINI_PLAYER: "window:toggle-mini-player",
  SET_ALWAYS_ON_TOP: "window:set-always-on-top",
  GET_STATE: "window:get-state",
  ON_STATE_CHANGED: "window:on-state-changed",
  SET_TITLE_BAR_OVERLAY: "window:set-title-bar-overlay",
} as const;

// ============================================================================
// Remote Control Channels
// ============================================================================

export const REMOTE_CHANNELS = {
  START: "remote:start",
  STOP: "remote:stop",
  GET_STATUS: "remote:get-status",
  ON_STATUS_CHANGED: "remote:on-status-changed",
  ON_CONNECTIONS_CHANGED: "remote:on-connections-changed",
  GET_DEVICES: "remote:get-devices",
  DISCONNECT_DEVICE: "remote:disconnect-device",
  RENAME_DEVICE: "remote:rename-device",
  CREATE_PAIRING_INVITE: "remote:create-pairing-invite",
  GET_PAIRING_CERTIFICATE: "remote:get-pairing-certificate",
  APPROVE_PAIRING: "remote:approve-pairing",
  REJECT_PAIRING: "remote:reject-pairing",
  ON_PAIRING_REQUESTS_CHANGED: "remote:on-pairing-requests-changed",
  ON_PAIRED_DEVICES_CHANGED: "remote:on-paired-devices-changed",
} as const;

// ============================================================================
// System Channels
// ============================================================================

export const SYSTEM_CHANNELS = {
  GET_APP_VERSION: "system:get-app-version",
  OPEN_EXTERNAL: "system:open-external",
  SHOW_ITEM_IN_FOLDER: "system:show-item-in-folder",
  GET_REMOTE_CONFIG: "system:get-remote-config",
  REFRESH_REMOTE_CONFIG: "system:refresh-remote-config",
  CHECK_CONNECTIVITY: "system:check-connectivity",
  ON_CONNECTIVITY_CHANGED: "system:on-connectivity-changed",
  WRITE_LOG: "system:write-log",
} as const;

// ============================================================================
// Update Channels
// ============================================================================

export const UPDATE_CHANNELS = {
  CHECK: "update:check",
  DOWNLOAD: "update:download",
  INSTALL: "update:install",
  ON_CHECKING: "update:on-checking",
  ON_AVAILABLE: "update:on-available",
  ON_NOT_AVAILABLE: "update:on-not-available",
  ON_ERROR: "update:on-error",
  ON_PROGRESS: "update:on-progress",
  ON_DOWNLOADED: "update:on-downloaded",
} as const;

// Chromecast Channels
// ============================================================================

export const CAST_CHANNELS = {
  START_DISCOVERY: "cast:start-discovery",
  STOP_DISCOVERY: "cast:stop-discovery",
  GET_DEVICES: "cast:get-devices",
  CONNECT: "cast:connect",
  DISCONNECT: "cast:disconnect",
  ON_DEVICES_UPDATED: "cast:on-devices-updated",
  ON_STATUS_CHANGED: "cast:on-status-changed",
} as const;

export const DISCOVERY_CHANNELS = {
  CREATE_BROWSER: "discovery:create-browser",
  SET_BOUNDS: "discovery:set-bounds",
  SET_THEME: "discovery:set-theme",
  NAVIGATE: "discovery:navigate",
  BACK: "discovery:back",
  FORWARD: "discovery:forward",
  RELOAD: "discovery:reload",
  DESTROY_BROWSER: "discovery:destroy-browser",
  OPEN_EXTERNAL: "discovery:open-external",
  STOP_PREVIEW: "discovery:stop-preview",
  ON_BROWSER_STATE: "discovery:on-browser-state",
  ON_PREVIEW_AUDIO: "discovery:on-preview-audio",
  SEARCH_ALBUMS: "discovery:search-albums",
  SEARCH_ARTISTS: "discovery:search-artists",
  SEARCH_TRACKS: "discovery:search-tracks",
  SEARCH_ALL: "discovery:search-all",
} as const;

// ============================================================================
// All Channels (for type inference)
// ============================================================================

export const IPC_CHANNELS = {
  ...AUTH_CHANNELS,
  ...COLLECTION_CHANNELS,
  ...PLAYER_CHANNELS,
  ...QUEUE_CHANNELS,
  ...PLAYLIST_CHANNELS,
  ...RADIO_CHANNELS,
  ...CACHE_CHANNELS,
  ...SCROBBLER_CHANNELS,
  ...SETTINGS_CHANNELS,
  ...WINDOW_CHANNELS,
  ...REMOTE_CHANNELS,
  ...SYSTEM_CHANNELS,
  ...UPDATE_CHANNELS,
  ...CAST_CHANNELS,
  ...DISCOVERY_CHANNELS,
} as const;

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];
