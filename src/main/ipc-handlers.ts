import { IpcMain, BrowserWindow, app, shell, nativeTheme, dialog } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import * as fs from "fs/promises";
import * as dns from "dns";
import {
  AUTH_CHANNELS,
  COLLECTION_CHANNELS,
  PLAYER_CHANNELS,
  QUEUE_CHANNELS,
  PLAYLIST_CHANNELS,
  RADIO_CHANNELS,
  CACHE_CHANNELS,
  SCROBBLER_CHANNELS,
  SETTINGS_CHANNELS,
  WINDOW_CHANNELS,
  REMOTE_CHANNELS,
  SYSTEM_CHANNELS,
  UPDATE_CHANNELS,
  CAST_CHANNELS,
  DISCOVERY_CHANNELS,
} from "../shared/ipc-channels";
import type {
  Track,
  Album,
  Playlist,
  RepeatMode,
  RadioStation,
} from "../shared/types";
import { AuthService } from "./services/auth.service";
import { ScraperService } from "./services/scraper.service";
import { PlayerService } from "./services/player.service";
import { CacheService } from "./services/cache.service";
import { PlaylistService } from "./services/playlist.service";
import { ScrobblerService } from "./services/scrobbler.service";
import { RemoteControlService } from "./services/remote.service";
import { UpdaterService } from "./services/updater.service";
import { CastService } from "./services/cast.service";
import { Database } from "./database/database";
import { simulationService } from "./services/simulation.service";
import { remoteConfigService } from "../shared/remote-config.service";
import { getAutostart, setAutostart } from "./services/autostart.service";
import { loggerService } from "./services/logger";
import type { DiscoveryBrowserService } from "./services/discovery-browser.service";
import { searchBandcampAlbums, searchBandcampAll, searchBandcampArtists, searchBandcampTracks } from "./services/discovery-search.service";
import { isBandcampBrowseUrl } from "../shared/discovery-url";
import { isDiscoveryPageTheme } from "../shared/discovery-theme";

// ============================================================================
// Connectivity Helper
// ============================================================================

function checkInternetConnectivity(): Promise<boolean> {
  return new Promise((resolve) => {
    dns.lookup("bandcamp.com", (err) => {
      resolve(!err);
    });
  });
}

// ============================================================================
// IPC Handlers Registration
// ============================================================================

interface Services {
  authService: AuthService;
  scraperService: ScraperService;
  playerService: PlayerService;
  cacheService: CacheService;
  playlistService: PlaylistService;
  scrobblerService: ScrobblerService;
  remoteService: RemoteControlService;
  updaterService: UpdaterService;
  castService: CastService;
  database: Database;
  getMainWindow: () => BrowserWindow | null;
  getMiniPlayerWindow: () => BrowserWindow | null;
  toggleMiniPlayer: () => void;
  getDiscoveryBrowser: () => DiscoveryBrowserService | null;
  createDiscoveryBrowser: (initialUrl?: string) => DiscoveryBrowserService | null;
  destroyDiscoveryBrowser: () => void;
}

export function registerIpcHandlers(ipcMain: IpcMain, services: Services) {
  const {
    authService,
    scraperService,
    playerService,
    cacheService,
    playlistService,
    scrobblerService,
    remoteService,
    updaterService,
    castService,
    database,
    getMainWindow,
    getMiniPlayerWindow,
    toggleMiniPlayer,
    getDiscoveryBrowser,
    createDiscoveryBrowser,
    destroyDiscoveryBrowser,
  } = services;

  // Helper to send to all windows
  const broadcast = (channel: string, data: unknown) => {
    getMainWindow()?.webContents.send(channel, data);
    getMiniPlayerWindow()?.webContents.send(channel, data);
  };

  const isTrustedDiscoverySender = (event: IpcMainInvokeEvent) => {
    const mainWindow = getMainWindow();
    return !!mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame;
  };

  ipcMain.handle(DISCOVERY_CHANNELS.CREATE_BROWSER, (event, initialUrl: unknown) => {
    if (!isTrustedDiscoverySender(event)) return null;
    if (initialUrl !== undefined && !isBandcampBrowseUrl(initialUrl)) return null;
    return createDiscoveryBrowser(typeof initialUrl === 'string' ? initialUrl : undefined)?.id ?? null;
  });
  ipcMain.handle(DISCOVERY_CHANNELS.SET_THEME, (event, theme: unknown) => {
    if (!isTrustedDiscoverySender(event) || !isDiscoveryPageTheme(theme)) return false;
    return getDiscoveryBrowser()?.setTheme(theme) ?? false;
  });
  ipcMain.handle(DISCOVERY_CHANNELS.SET_BOUNDS, (event, bounds: unknown) => {
    if (!isTrustedDiscoverySender(event) || !bounds || typeof bounds !== 'object') return false;
    const rect = bounds as Record<string, unknown>;
    if (![rect.x, rect.y, rect.width, rect.height].every((value) => typeof value === 'number' && Number.isFinite(value))) return false;
    const { x, y, width, height } = rect as { x: number; y: number; width: number; height: number };
    if (Math.abs(x) > 20_000 || Math.abs(y) > 20_000 || width < 0 || height < 0 || width > 20_000 || height > 20_000) return false;
    getDiscoveryBrowser()?.setBounds({ x, y, width, height });
    return true;
  });
  ipcMain.handle(DISCOVERY_CHANNELS.NAVIGATE, (event, url: unknown) => {
    if (!isTrustedDiscoverySender(event)) return false;
    return getDiscoveryBrowser()?.navigate(url) ?? false;
  });
  ipcMain.handle(DISCOVERY_CHANNELS.BACK, (event) => {
    if (!isTrustedDiscoverySender(event)) return;
    getDiscoveryBrowser()?.back();
  });
  ipcMain.handle(DISCOVERY_CHANNELS.FORWARD, (event) => {
    if (!isTrustedDiscoverySender(event)) return;
    getDiscoveryBrowser()?.forward();
  });
  ipcMain.handle(DISCOVERY_CHANNELS.RELOAD, (event) => {
    if (!isTrustedDiscoverySender(event)) return;
    getDiscoveryBrowser()?.reload();
  });
  ipcMain.handle(DISCOVERY_CHANNELS.DESTROY_BROWSER, (event) => {
    if (!isTrustedDiscoverySender(event)) return;
    destroyDiscoveryBrowser();
  });
  ipcMain.handle(DISCOVERY_CHANNELS.OPEN_EXTERNAL, (event, url: unknown) => {
    if (!isTrustedDiscoverySender(event) || !isBandcampBrowseUrl(url)) return false;
    return shell.openExternal(url);
  });
  ipcMain.handle(DISCOVERY_CHANNELS.STOP_PREVIEW, async (event, viewId: unknown) => {
    const browser = getDiscoveryBrowser();
    if (!isTrustedDiscoverySender(event) || !browser || viewId !== browser.id) return false;
    const stopped = await browser.stopPreview();
    if (!stopped && getDiscoveryBrowser() === browser) destroyDiscoveryBrowser();
    return stopped;
  });
  ipcMain.handle(DISCOVERY_CHANNELS.SEARCH_ALBUMS, (event, query: unknown) => {
    if (!isTrustedDiscoverySender(event)) return [];
    return searchBandcampAlbums(query);
  });
  ipcMain.handle(DISCOVERY_CHANNELS.SEARCH_ARTISTS, (event, query: unknown) => {
    if (!isTrustedDiscoverySender(event)) return [];
    return searchBandcampArtists(query);
  });
  ipcMain.handle(DISCOVERY_CHANNELS.SEARCH_ALL, (event, query: unknown) => {
    if (!isTrustedDiscoverySender(event)) return [];
    return searchBandcampAll(query);
  });
  ipcMain.handle(DISCOVERY_CHANNELS.SEARCH_TRACKS, (event, query: unknown) => {
    if (!isTrustedDiscoverySender(event)) return [];
    return searchBandcampTracks(query);
  });
  // ---- Authentication ----
  ipcMain.handle(AUTH_CHANNELS.LOGIN, () => authService.login());
  ipcMain.handle(AUTH_CHANNELS.LOGOUT, () => authService.logout());
  ipcMain.handle(AUTH_CHANNELS.CHECK_SESSION, () => authService.checkSession());
  ipcMain.handle(AUTH_CHANNELS.GET_USER, () => authService.getUser());
  ipcMain.handle(AUTH_CHANNELS.REFRESH_USER, () => authService.refreshUser());

  // ---- Collection ----
  ipcMain.handle(COLLECTION_CHANNELS.FETCH, () =>
    scraperService.fetchCollection(),
  );
  ipcMain.handle(COLLECTION_CHANNELS.REFRESH, () =>
    scraperService.fetchCollection(true),
  );
  ipcMain.handle(
    COLLECTION_CHANNELS.GET_ALBUM,
    async (_, albumUrl: string, albumId?: string) =>
      scraperService.getAlbumDetails(albumUrl, albumId),
  );
  ipcMain.handle(COLLECTION_CHANNELS.SEARCH, (_, query: string) =>
    scraperService.searchCollection(query),
  );
  ipcMain.handle(COLLECTION_CHANNELS.GET_ARTISTS, () => {
    return database.getArtists(simulationService.shouldSimulate());
  });
  ipcMain.handle(COLLECTION_CHANNELS.CLEAR_SIMULATION, () => {
    database.clearSimulatedData();
  });

  // ---- Player ----
  ipcMain.handle(PLAYER_CHANNELS.PLAY, (_, track?: Track) =>
    playerService.play(track),
  );
  ipcMain.handle(PLAYER_CHANNELS.PAUSE, () => playerService.pause());
  ipcMain.handle(PLAYER_CHANNELS.TOGGLE_PLAY, () => playerService.togglePlay());
  ipcMain.handle(PLAYER_CHANNELS.STOP, () => playerService.stop());
  ipcMain.handle(PLAYER_CHANNELS.NEXT, () => playerService.next());
  ipcMain.handle(PLAYER_CHANNELS.PREVIOUS, () => playerService.previous());
  ipcMain.handle(PLAYER_CHANNELS.SEEK, (_, time: number) =>
    playerService.seek(time),
  );
  ipcMain.handle(PLAYER_CHANNELS.TRACK_ENDED, () => playerService.handleTrackEnd());
  ipcMain.handle(PLAYER_CHANNELS.REPORT_PLAYBACK_ERROR, (_, trackId?: string) =>
    playerService.reportPlaybackError(trackId),
  );
  ipcMain.handle(PLAYER_CHANNELS.SET_VOLUME, (_, volume: number) =>
    playerService.setVolume(volume),
  );
  ipcMain.handle(PLAYER_CHANNELS.TOGGLE_MUTE, () => playerService.toggleMute());
  ipcMain.handle(PLAYER_CHANNELS.SET_REPEAT, (_, mode: RepeatMode) =>
    playerService.setRepeat(mode),
  );
  ipcMain.handle(PLAYER_CHANNELS.TOGGLE_SHUFFLE, () =>
    playerService.toggleShuffle(),
  );
  ipcMain.handle(PLAYER_CHANNELS.GET_STATE, () => playerService.getState());
  ipcMain.handle(
    PLAYER_CHANNELS.UPDATE_TIME,
    (_, currentTime: number, duration: number) =>
      playerService.updateTime(currentTime, duration),
  );
  ipcMain.handle(
    PLAYER_CHANNELS.REPORT_PLAYBACK_STATUS,
    (_, trackId: string, confirmationId: string, isPlaying: boolean, position: number, failed = false) =>
      playerService.reportLocalPlaybackStatus(trackId, confirmationId, isPlaying, position, failed),
  );

  // Player events
  playerService.on("state-changed", (state) => {
    broadcast(PLAYER_CHANNELS.ON_STATE_CHANGED, state);
  });
  playerService.on("track-changed", (track) => {
    broadcast(PLAYER_CHANNELS.ON_TRACK_CHANGED, track);
  });
  playerService.on("time-update", (data) => {
    broadcast(PLAYER_CHANNELS.ON_TIME_UPDATE, data);
  });
  playerService.on("seek-command", (time) => {
    broadcast(PLAYER_CHANNELS.ON_SEEK, time);
  });

  // Collection events
  scraperService.on("collection-updated", (collection) => {
    broadcast(COLLECTION_CHANNELS.ON_UPDATED, collection);
  });

  // Lets the renderer show a "refreshing" hint even for background refreshes
  // it never asked for (periodic timer, staleness check).
  scraperService.on("collection-refresh-started", () => {
    broadcast(COLLECTION_CHANNELS.ON_REFRESH_STARTED, undefined);
  });

  scraperService.on("collection-refresh-finished", () => {
    broadcast(COLLECTION_CHANNELS.ON_REFRESH_FINISHED, undefined);
  });

  scraperService.on("radio-stations-updated", (stations) => {
    broadcast(RADIO_CHANNELS.ON_STATIONS_UPDATED, stations);
  });

  // ---- Queue ----
  ipcMain.handle(
    QUEUE_CHANNELS.ADD_TRACK,
    (_, track: Track, playNext?: boolean) =>
      playerService.addToQueue(track, "collection", playNext),
  );
  ipcMain.handle(
    QUEUE_CHANNELS.ADD_TRACKS,
    (_, tracks: Track[], playNext?: boolean) =>
      playerService.addTracksToQueue(tracks, "collection", playNext),
  );
  ipcMain.handle(
    QUEUE_CHANNELS.ADD_ALBUM,
    (_, album: Album, playNext?: boolean) => {
      playerService.addTracksToQueue(album.tracks, "collection", playNext);
    },
  );
  ipcMain.handle(QUEUE_CHANNELS.ADD_PLAYLIST, (_, playlist: Playlist) => {
    playerService.addTracksToQueue(playlist.tracks, "playlist");
  });
  ipcMain.handle(QUEUE_CHANNELS.REMOVE, (_, queueItemId: string) =>
    playerService.removeFromQueue(queueItemId),
  );
  ipcMain.handle(QUEUE_CHANNELS.CLEAR, (_, keepCurrent?: boolean) =>
    playerService.clearQueue(keepCurrent),
  );
  ipcMain.handle(
    QUEUE_CHANNELS.REORDER,
    (_, fromIndex: number, toIndex: number) =>
      playerService.reorderQueue(fromIndex, toIndex),
  );
  ipcMain.handle(QUEUE_CHANNELS.PLAY_INDEX, (_, index: number) =>
    playerService.playIndex(index),
  );
  ipcMain.handle(QUEUE_CHANNELS.GET_QUEUE, () => playerService.getQueue());

  playerService.on("queue-updated", (queue) => {
    broadcast(QUEUE_CHANNELS.ON_UPDATED, queue);
  });

  // Playlist events
  playlistService.on("playlists-changed", () => {
    broadcast(PLAYLIST_CHANNELS.ON_UPDATED, playlistService.getAll());
  });

  // ---- Playlists ----
  ipcMain.handle(PLAYLIST_CHANNELS.GET_ALL, () => playlistService.getAll());
  ipcMain.handle(PLAYLIST_CHANNELS.GET_BY_ID, (_, id: string) =>
    playlistService.getById(id),
  );
  ipcMain.handle(PLAYLIST_CHANNELS.CREATE, (_, input) =>
    playlistService.create(input),
  );
  ipcMain.handle(PLAYLIST_CHANNELS.UPDATE, (_, input) =>
    playlistService.update(input),
  );
  ipcMain.handle(PLAYLIST_CHANNELS.DELETE, (_, id: string) =>
    playlistService.delete(id),
  );
  ipcMain.handle(
    PLAYLIST_CHANNELS.ADD_TRACK,
    (_, playlistId: string, track: Track) =>
      playlistService.addTrack(playlistId, track),
  );
  ipcMain.handle(
    PLAYLIST_CHANNELS.ADD_TRACKS,
    (_, playlistId: string, tracks: Track[]) =>
      playlistService.addTracks(playlistId, tracks),
  );
  ipcMain.handle(
    PLAYLIST_CHANNELS.REMOVE_TRACK,
    (_, playlistId: string, trackId: string) =>
      playlistService.removeTrack(playlistId, trackId),
  );
  ipcMain.handle(
    PLAYLIST_CHANNELS.REORDER_TRACKS,
    (_, playlistId: string, from: number, to: number) =>
      playlistService.reorderTracks(playlistId, from, to),
  );
  ipcMain.handle(PLAYLIST_CHANNELS.GET_BANDCAMP_PLAYLISTS, () =>
    scraperService.fetchBandcampPlaylists()
  );
  ipcMain.handle(PLAYLIST_CHANNELS.GET_BANDCAMP_PLAYLIST_TRACKS, (_, playlistUrl: string) =>
    scraperService.fetchBandcampPlaylistTracks(playlistUrl)
  );

  ipcMain.handle(PLAYLIST_CHANNELS.EXPORT, async (_, playlistId: string) => {
    const playlist = playlistService.getById(playlistId);
    if (!playlist) throw new Error("Playlist not found");

    const exportData = {
      ...playlist,
      // We no longer strip streamUrl so playback has a valid URL before expiration
      tracks: playlist.tracks,
    };

    const { canceled, filePath } = await dialog.showSaveDialog({
      title: "Export Playlist",
      defaultPath: `${playlist.name.replace(/[^a-z0-9]/gi, "_").toLowerCase()}.json`,
      filters: [{ name: "JSON Files", extensions: ["json"] }],
    });

    if (canceled || !filePath) return false;

    await fs.writeFile(filePath, JSON.stringify(exportData, null, 2), "utf-8");
    return true;
  });

  ipcMain.handle(PLAYLIST_CHANNELS.IMPORT, async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: "Import Playlist",
      filters: [{ name: "JSON Files", extensions: ["json"] }],
      properties: ["openFile"],
    });

    if (canceled || filePaths.length === 0) {
      return null;
    }

    try {
      const content = await fs.readFile(filePaths[0], "utf-8");
      const importedData = JSON.parse(content) as Playlist;

      if (!importedData.name || !Array.isArray(importedData.tracks)) {
        throw new Error("Invalid playlist file format");
      }

      return importedData;
    } catch (error) {
      console.error("[Playlist Import] Failed to import playlist:", error);
      throw new Error("The selected file is not a valid playlist or an error occurred during import.");
    }
  });

  // ---- Radio ----
  ipcMain.handle(RADIO_CHANNELS.GET_STATIONS, () =>
    scraperService.getRadioStations(),
  );
  ipcMain.handle(RADIO_CHANNELS.REFRESH_STATIONS, () =>
    scraperService.getRadioStations(true),
  );
  ipcMain.handle(RADIO_CHANNELS.PLAY_STATION, (_, station: RadioStation) =>
    playerService.playStation(station),
  );
  ipcMain.handle(RADIO_CHANNELS.EXTRACT_TRACKS, (_, station: RadioStation, append?: boolean) =>
    playerService.extractRadioTracksToQueue(station, append),
  );
  ipcMain.handle(RADIO_CHANNELS.GET_STATION_TRACKS, (_, stationId: string) =>
    scraperService.getStationTracks(stationId),
  );
  ipcMain.handle(
    RADIO_CHANNELS.EXTRACT_TO_PLAYLIST,
    async (_, station: RadioStation, playlistId: string) => {
      const tracks = await scraperService.getStationTracks(station.id);
      if (tracks.length > 0) {
        playlistService.addTracks(playlistId, tracks);
      }
    }
  );
  ipcMain.handle(RADIO_CHANNELS.STOP, () => playerService.stopRadio());
  ipcMain.handle(RADIO_CHANNELS.GET_STATE, () => playerService.getRadioState());
  ipcMain.handle(
    RADIO_CHANNELS.ADD_TO_QUEUE,
    (_, station: RadioStation, playNext?: boolean) =>
      playerService.addStationToQueue(station, playNext),
  );
  ipcMain.handle(
    RADIO_CHANNELS.ADD_TO_PLAYLIST,
    async (_, playlistId: string, station: RadioStation) => {
      const placeholderTrack: Track = {
        id: `radio-${station.id}`,
        title: station.name,
        artist: station.description || "Bandcamp Radio",
        album: "Bandcamp Radio",
        duration: 0,
        artworkUrl: station.imageUrl || "",
        streamUrl: "",
        bandcampUrl: "",
        isCached: false,
        radioStationId: station.id,
      };
      playlistService.addTrack(playlistId, placeholderTrack);
    },
  );

  playerService.on("radio-state-changed", (state) => {
    broadcast(RADIO_CHANNELS.ON_STATE_CHANGED, state);
  });

  // ---- Cache ----
  ipcMain.handle(CACHE_CHANNELS.DOWNLOAD_TRACK, (_, track: Track) =>
    cacheService.downloadTrack(track),
  );
  ipcMain.handle(CACHE_CHANNELS.CANCEL_DOWNLOAD, (_, trackId: string) =>
    cacheService.cancelDownload(trackId),
  );
  ipcMain.handle(CACHE_CHANNELS.DELETE_TRACK, (_, trackId: string) =>
    cacheService.deleteTrack(trackId),
  );
  ipcMain.handle(CACHE_CHANNELS.CLEAR_CACHE, () => cacheService.clearCache());
  ipcMain.handle(CACHE_CHANNELS.GET_STATS, () => cacheService.getStats());
  ipcMain.handle(CACHE_CHANNELS.GET_CACHED_TRACKS, () =>
    cacheService.getCachedTracks(),
  );
  ipcMain.handle(CACHE_CHANNELS.IS_CACHED, (_, trackId: string) =>
    cacheService.isCached(trackId),
  );
  ipcMain.handle(CACHE_CHANNELS.DOWNLOAD_ALBUM, (_, album: Album) =>
    cacheService.downloadAlbum(album),
  );
  ipcMain.handle(CACHE_CHANNELS.DELETE_ALBUM, (_, albumId: string) =>
    cacheService.deleteAlbum(albumId),
  );
  ipcMain.handle(CACHE_CHANNELS.GET_CACHED_TRACKS_DETAILED, () =>
    cacheService.getCachedTracksWithDetails(),
  );
  ipcMain.handle(CACHE_CHANNELS.GET_CACHED_TRACKS_BY_ALBUM, (_, albumId: string) =>
    cacheService.getCachedTracksByAlbum(albumId),
  );

  cacheService.on("download-progress", (data) => {
    broadcast(CACHE_CHANNELS.ON_DOWNLOAD_PROGRESS, data);
  });
  cacheService.on("stats-updated", (stats) => {
    broadcast(CACHE_CHANNELS.ON_STATS_UPDATED, stats);
  });

  // ---- Scrobbler ----
  ipcMain.handle(SCROBBLER_CHANNELS.CONNECT, () => scrobblerService.connect());
  ipcMain.handle(SCROBBLER_CHANNELS.DISCONNECT, () =>
    scrobblerService.disconnect(),
  );
  ipcMain.handle(SCROBBLER_CHANNELS.GET_STATE, () =>
    scrobblerService.getState(),
  );

  scrobblerService.on("state-changed", (state) => {
    broadcast(SCROBBLER_CHANNELS.ON_STATE_CHANGED, state);
  });

  // ---- Settings ----
  const withAutostart = (settings: ReturnType<Database["getSettings"]>) => ({
    ...settings,
    startAtLogin: getAutostart(),
    startAtLoginAvailable: app.isPackaged && ["win32", "darwin", "linux"].includes(process.platform),
  });
  ipcMain.handle(SETTINGS_CHANNELS.GET, () => withAutostart(database.getSettings()));
  ipcMain.handle(SETTINGS_CHANNELS.SET, (_, settings) => {
    const storedSettings = { ...settings };
    if (typeof storedSettings.startAtLogin === "boolean") setAutostart(storedSettings.startAtLogin);
    delete storedSettings.startAtLogin;
    delete storedSettings.startAtLoginAvailable;
    const updated = withAutostart(database.setSettings(storedSettings));

    // Update Electron nativeTheme if theme changed
    if (settings.theme) {
      nativeTheme.themeSource = settings.theme === 'high-contrast' ? 'dark' : settings.theme;
    }

    // Emit event so main-process services (like DiscordService) can react
    playerService.emit("settings-changed", updated);

    broadcast(SETTINGS_CHANNELS.ON_CHANGED, updated);
    return updated;
  });
  ipcMain.handle(SETTINGS_CHANNELS.RESET, () => {
    // Reset would reinitialize default settings
    return database.getSettings();
  });

  // ---- Remote Control ----
  ipcMain.handle(REMOTE_CHANNELS.START, () => remoteService.start());
  ipcMain.handle(REMOTE_CHANNELS.STOP, () => remoteService.stop());
  ipcMain.handle(REMOTE_CHANNELS.GET_STATUS, () => remoteService.getStatus());
  ipcMain.handle(REMOTE_CHANNELS.GET_DEVICES, () =>
    remoteService.getConnectedDevices(),
  );
  ipcMain.handle(REMOTE_CHANNELS.DISCONNECT_DEVICE, (_, clientId: string) =>
    remoteService.disconnectDevice(clientId),
  );
  ipcMain.handle(REMOTE_CHANNELS.RENAME_DEVICE, (_, clientId: string, name: string) =>
    remoteService.renamePairedDevice(clientId, name),
  );
  ipcMain.handle(REMOTE_CHANNELS.CREATE_PAIRING_INVITE, () =>
    remoteService.createPairingInvite(),
  );
  ipcMain.handle(REMOTE_CHANNELS.GET_PAIRING_CERTIFICATE, () =>
    remoteService.getPairingCertificate(),
  );
  ipcMain.handle(REMOTE_CHANNELS.APPROVE_PAIRING, (_, requestId: string, name?: string) =>
    remoteService.approvePairing(requestId, name),
  );
  ipcMain.handle(REMOTE_CHANNELS.REJECT_PAIRING, (_, requestId: string) =>
    remoteService.rejectPairing(requestId),
  );

  remoteService.on("status-changed", (isRunning) => {
    broadcast(REMOTE_CHANNELS.ON_STATUS_CHANGED, isRunning);
  });
  remoteService.on("connections-changed", (count) => {
    broadcast(REMOTE_CHANNELS.ON_CONNECTIONS_CHANGED, count);
  });
  remoteService.on("pairing-requests-changed", (requests) => {
    broadcast(REMOTE_CHANNELS.ON_PAIRING_REQUESTS_CHANGED, requests);
  });
  remoteService.on("paired-devices-changed", (devices) => {
    broadcast(REMOTE_CHANNELS.ON_PAIRED_DEVICES_CHANGED, devices);
  });

  // ---- Chromecast ----
  ipcMain.handle(CAST_CHANNELS.START_DISCOVERY, () =>
    castService.startDiscovery(),
  );
  ipcMain.handle(CAST_CHANNELS.STOP_DISCOVERY, () =>
    castService.stopDiscovery(),
  );
  ipcMain.handle(CAST_CHANNELS.GET_DEVICES, () => castService.getDevices());
  ipcMain.handle(CAST_CHANNELS.CONNECT, (_, id: string) =>
    castService.connect(id),
  );
  ipcMain.handle(CAST_CHANNELS.DISCONNECT, () => castService.disconnect());

  castService.on("devices-updated", (devices) => {
    broadcast(CAST_CHANNELS.ON_DEVICES_UPDATED, devices);
  });
  castService.on("status-changed", (status) => {
    broadcast(CAST_CHANNELS.ON_STATUS_CHANGED, status);
  });

  // ---- Window ----
  ipcMain.handle(WINDOW_CHANNELS.MINIMIZE, () => {
    getMainWindow()?.minimize();
  });
  ipcMain.handle(WINDOW_CHANNELS.MAXIMIZE, () => {
    const win = getMainWindow();
    if (win?.isMaximized()) {
      win.unmaximize();
    } else {
      win?.maximize();
    }
  });
  ipcMain.handle(WINDOW_CHANNELS.CLOSE, () => {
    getMainWindow()?.close();
  });
  ipcMain.handle(WINDOW_CHANNELS.TOGGLE_MINI_PLAYER, () => {
    toggleMiniPlayer();
  });
  ipcMain.handle(WINDOW_CHANNELS.SET_ALWAYS_ON_TOP, (_, value: boolean) => {
    getMainWindow()?.setAlwaysOnTop(value);
    getMiniPlayerWindow()?.setAlwaysOnTop(value);
  });
  ipcMain.handle(
    WINDOW_CHANNELS.SET_TITLE_BAR_OVERLAY,
    (_, { color, symbolColor }: { color: string; symbolColor: string }) => {
      if (process.platform === "win32") {
        getMainWindow()?.setTitleBarOverlay({ color, symbolColor, height: 40 });
      }
    },
  );

  // ---- System ----
  ipcMain.handle(SYSTEM_CHANNELS.GET_APP_VERSION, () => app.getVersion());
  ipcMain.handle(SYSTEM_CHANNELS.OPEN_EXTERNAL, (_, url: string) =>
    shell.openExternal(url),
  );
  ipcMain.handle(SYSTEM_CHANNELS.SHOW_ITEM_IN_FOLDER, (_, path: string) =>
    shell.showItemInFolder(path),
  );
  ipcMain.handle(SYSTEM_CHANNELS.GET_REMOTE_CONFIG, () =>
    remoteConfigService.get(),
  );
  ipcMain.handle(SYSTEM_CHANNELS.REFRESH_REMOTE_CONFIG, () =>
    remoteConfigService.fetchLatestConfig(),
  );
  ipcMain.handle(SYSTEM_CHANNELS.CHECK_CONNECTIVITY, async () => {
    const isOnline = await checkInternetConnectivity();
    return { isOnline };
  });
  ipcMain.handle(
    SYSTEM_CHANNELS.WRITE_LOG,
    (_, level: string, message: string) => {
      loggerService.writeRendererLog(level, message);
    },
  );

  // ---- Updates ----
  ipcMain.handle(UPDATE_CHANNELS.CHECK, (_, isManual: boolean) =>
    updaterService.checkForUpdates(isManual),
  );
  ipcMain.handle(UPDATE_CHANNELS.DOWNLOAD, () => updaterService.downloadUpdate());
  ipcMain.handle(UPDATE_CHANNELS.INSTALL, () =>
    updaterService.quitAndInstall(),
  );

  updaterService.on(UPDATE_CHANNELS.ON_CHECKING, () =>
    broadcast(UPDATE_CHANNELS.ON_CHECKING, null),
  );
  updaterService.on(UPDATE_CHANNELS.ON_AVAILABLE, (info) =>
    broadcast(UPDATE_CHANNELS.ON_AVAILABLE, info),
  );
  updaterService.on(UPDATE_CHANNELS.ON_NOT_AVAILABLE, (info) =>
    broadcast(UPDATE_CHANNELS.ON_NOT_AVAILABLE, info),
  );
  updaterService.on(UPDATE_CHANNELS.ON_ERROR, (error) =>
    broadcast(UPDATE_CHANNELS.ON_ERROR, error),
  );
  updaterService.on(UPDATE_CHANNELS.ON_PROGRESS, (progress) =>
    broadcast(UPDATE_CHANNELS.ON_PROGRESS, progress),
  );
  updaterService.on(UPDATE_CHANNELS.ON_DOWNLOADED, (info) =>
    broadcast(UPDATE_CHANNELS.ON_DOWNLOADED, info),
  );
}
