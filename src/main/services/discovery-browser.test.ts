import type { BrowserWindow } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electronMocks = vi.hoisted(() => ({
    views: [] as any[],
    permissionRequestHandler: undefined as ((...args: any[]) => void) | undefined,
    permissionCheckHandler: undefined as ((...args: any[]) => boolean) | undefined,
    willDownloadHandler: undefined as ((...args: any[]) => void) | undefined,
    openExternal: vi.fn(),
    bandcampSession: undefined as any,
    bandcampPartition: undefined as string | undefined,
}));

vi.mock('electron', () => {
    const bandcampSession = {
        setPermissionRequestHandler: vi.fn((handler: (...args: any[]) => void) => {
            electronMocks.permissionRequestHandler = handler;
        }),
        setPermissionCheckHandler: vi.fn((handler: (...args: any[]) => boolean) => {
            electronMocks.permissionCheckHandler = handler;
        }),
        on: vi.fn((event: string, handler: (...args: any[]) => void) => {
            if (event === 'will-download') electronMocks.willDownloadHandler = handler;
        }),
    };
    electronMocks.bandcampSession = bandcampSession;

    class MockWebContentsView {
        readonly webContents: any;
        bounds: any;

        constructor(readonly options: any) {
            const handlers = new Map<string, (...args: any[]) => void>();
            this.webContents = {
                handlers,
                on: vi.fn((event: string, handler: (...args: any[]) => void) => handlers.set(event, handler)),
                setWindowOpenHandler: vi.fn((handler: (details: unknown) => unknown) => {
                    this.webContents.windowOpenHandler = handler;
                }),
                windowOpenHandler: undefined as ((details: unknown) => unknown) | undefined,
                isDestroyed: vi.fn(() => false),
                close: vi.fn(),
                loadURL: vi.fn().mockResolvedValue(undefined),
                getURL: vi.fn(() => 'https://bandcamp.com/discover'),
                canGoBack: vi.fn(() => false),
                canGoForward: vi.fn(() => false),
                isLoading: vi.fn(() => false),
                goBack: vi.fn(),
                goForward: vi.fn(),
                reload: vi.fn(),
                executeJavaScript: vi.fn().mockResolvedValue(false),
                isCurrentlyAudible: vi.fn(() => false),
            };
            electronMocks.views.push(this);
        }

        setBounds(bounds: unknown): void {
            this.bounds = bounds;
        }
    }

    return {
        WebContentsView: MockWebContentsView,
        session: {
            fromPartition: vi.fn((partition: string) => {
                electronMocks.bandcampPartition = partition;
                return bandcampSession;
            }),
        },
        shell: { openExternal: electronMocks.openExternal },
        app: { isPackaged: false, getVersion: vi.fn(() => 'test') },
        nativeTheme: { themeSource: 'system', on: vi.fn() },
        dialog: {
            showSaveDialog: vi.fn().mockResolvedValue({ canceled: true }),
            showOpenDialog: vi.fn().mockResolvedValue({ canceled: true, filePaths: [] }),
        },
    };
});

interface MockView {
    options: { webPreferences: Record<string, unknown> };
    bounds: { x: number; y: number; width: number; height: number };
    webContents: {
        handlers: Map<string, (...args: any[]) => void>;
        windowOpenHandler: (details: unknown) => unknown;
        isDestroyed: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
        loadURL: ReturnType<typeof vi.fn>;
        getURL: ReturnType<typeof vi.fn>;
        canGoBack: ReturnType<typeof vi.fn>;
        canGoForward: ReturnType<typeof vi.fn>;
        isLoading: ReturnType<typeof vi.fn>;
        goBack: ReturnType<typeof vi.fn>;
        goForward: ReturnType<typeof vi.fn>;
        reload: ReturnType<typeof vi.fn>;
        executeJavaScript: ReturnType<typeof vi.fn>;
        isCurrentlyAudible: ReturnType<typeof vi.fn>;
    };
}

function createOwner(): BrowserWindow {
    return {
        contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
        getContentBounds: vi.fn(() => ({ width: 640, height: 480 })),
        isDestroyed: vi.fn(() => false),
    } as unknown as BrowserWindow;
}

function getEvent(view: MockView, name: string): (...args: any[]) => void {
    const handler = view.webContents.handlers.get(name);
    if (!handler) throw new Error(`Missing WebContents event handler: ${name}`);
    return handler;
}

function mediaObservation(
    episodeId: string,
    currentTime: number,
    source = 'https://t4.bcbits.com/stream/discovery-preview.wav',
    overrides: Partial<{ paused: boolean; ended: boolean; muted: boolean; volume: number; readyState: number }> = {},
) {
    return {
        index: 0,
        episodeId,
        source,
        paused: false,
        ended: false,
        muted: false,
        volume: 1,
        currentTime,
        readyState: 4,
        ...overrides,
    };
}

async function createBrowser() {
    const { DiscoveryBrowserService } = await import('./discovery-browser.service');
    const onState = vi.fn();
    const onPreviewAudio = vi.fn();
    const browser = new DiscoveryBrowserService(createOwner(), onState, onPreviewAudio);
    return { browser, onState, onPreviewAudio, view: electronMocks.views.at(-1) as MockView };
}

beforeEach(() => {
    vi.resetModules();
    electronMocks.views.length = 0;
    electronMocks.permissionRequestHandler = undefined;
    electronMocks.permissionCheckHandler = undefined;
    electronMocks.willDownloadHandler = undefined;
    electronMocks.bandcampPartition = undefined;
    electronMocks.openExternal.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
    vi.useRealTimers();
});

describe('DiscoveryBrowserService', () => {
    it('uses the app Bandcamp session and rejects unsupported navigation and popups', async () => {
        const { browser, onState, view } = await createBrowser();

        expect(view.options.webPreferences).toMatchObject({
            session: electronMocks.bandcampSession,
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            webSecurity: true,
            allowRunningInsecureContent: false,
            autoplayPolicy: 'user-gesture-required',
        });
        expect(electronMocks.bandcampPartition).toBe('persist:bandcamp-account');
        expect(view.webContents.loadURL).toHaveBeenCalledWith('https://bandcamp.com/discover');
        expect(view.webContents.windowOpenHandler({ url: 'https://bandcamp.com/album/example' })).toEqual({ action: 'deny' });

        const preventDefault = vi.fn();
        getEvent(view, 'will-navigate')({ preventDefault }, 'https://example.com/album');
        expect(preventDefault).toHaveBeenCalledOnce();
        expect(onState).toHaveBeenLastCalledWith(expect.objectContaining({
            error: expect.stringContaining('outside Bandcamp'),
        }));

        const allowedNavigation = { preventDefault: vi.fn() };
        getEvent(view, 'will-navigate')(allowedNavigation, 'https://bandcamp.com/tag/ambient');
        expect(allowedNavigation.preventDefault).not.toHaveBeenCalled();

        const blockedRedirect = { preventDefault: vi.fn() };
        getEvent(view, 'will-redirect')(blockedRedirect, 'https://example.com/', false, true);
        expect(blockedRedirect.preventDefault).toHaveBeenCalledOnce();

        const subframeRedirect = { preventDefault: vi.fn() };
        getEvent(view, 'will-redirect')(subframeRedirect, 'https://example.com/frame', false, false);
        expect(subframeRedirect.preventDefault).not.toHaveBeenCalled();
        browser.destroy();
    });

    it('denies session permission requests, permission checks, and downloads', async () => {
        const { browser } = await createBrowser();
        const permissionCallback = vi.fn();
        const permissionHandler = electronMocks.permissionRequestHandler;
        const permissionCheck = electronMocks.permissionCheckHandler;
        const willDownload = electronMocks.willDownloadHandler;
        expect(permissionHandler).toBeDefined();
        expect(permissionCheck).toBeDefined();
        expect(willDownload).toBeDefined();

        permissionHandler?.({}, 'media', permissionCallback);
        expect(permissionCallback).toHaveBeenCalledWith(false);
        expect(permissionCheck?.('https://bandcamp.com', 'media')).toBe(false);

        const cancel = vi.fn();
        willDownload?.({}, { cancel });
        expect(cancel).toHaveBeenCalledOnce();
        browser.destroy();
    });

    it('publishes committed full and same-document results separately from a failed destination', async () => {
        const { browser, onState, view } = await createBrowser();
        const searchUrl = 'https://bandcamp.com/search?q=ambient';
        const filteredUrl = 'https://bandcamp.com/discover/ambient+drone';
        const failedUrl = 'https://bandcamp.com/search?q=offline';

        view.webContents.getURL.mockReturnValue(searchUrl);
        expect(browser.navigate(searchUrl)).toBe(true);
        getEvent(view, 'did-navigate')({}, searchUrl);
        expect(onState).toHaveBeenLastCalledWith(expect.objectContaining({ url: searchUrl, committedUrl: searchUrl }));

        view.webContents.getURL.mockReturnValue(filteredUrl);
        getEvent(view, 'did-navigate-in-page')({}, filteredUrl, true);
        expect(onState).toHaveBeenLastCalledWith(expect.objectContaining({ url: filteredUrl, committedUrl: filteredUrl }));

        const stateCalls = onState.mock.calls.length;
        getEvent(view, 'did-navigate-in-page')({}, 'https://bandcamp.com/discover/embedded-frame', false);
        expect(onState).toHaveBeenCalledTimes(stateCalls);

        view.webContents.getURL.mockReturnValue(failedUrl);
        expect(browser.navigate(failedUrl)).toBe(true);
        expect(onState).toHaveBeenLastCalledWith(expect.objectContaining({ url: failedUrl, committedUrl: filteredUrl }));
        getEvent(view, 'did-fail-load')({}, -2, 'network error', failedUrl, true);
        expect(onState).toHaveBeenLastCalledWith(expect.objectContaining({
            url: failedUrl,
            committedUrl: filteredUrl,
            error: expect.stringContaining('Bandcamp could not load this page'),
        }));

        browser.destroy();
    });

    it('does not qualify audio from a hidden or superseded document', async () => {
        vi.useFakeTimers();
        const { browser, onPreviewAudio, view } = await createBrowser();

        browser.setBounds({ x: 0, y: 0, width: 0, height: 0 });
        getEvent(view, 'audio-state-changed')({ audible: true });
        expect(view.webContents.executeJavaScript).not.toHaveBeenCalled();

        browser.setBounds({ x: 0, y: 0, width: 400, height: 300 });
        const initialObservation: { resolve?: (value: unknown) => void } = {};
        view.webContents.executeJavaScript.mockReturnValueOnce(new Promise((resolve) => {
            initialObservation.resolve = resolve;
        }));
        view.webContents.isCurrentlyAudible.mockReturnValue(true);
        getEvent(view, 'audio-state-changed')({ audible: true });
        await Promise.resolve();

        getEvent(view, 'did-start-navigation')({}, 'https://bandcamp.com/album/signal-path', false, true);
        initialObservation.resolve?.([mediaObservation('media-old:0', 1)]);
        await vi.advanceTimersByTimeAsync(200);

        expect(onPreviewAudio.mock.calls.some(([state]) => state.audible)).toBe(false);
        browser.destroy();
    });

    it('qualifies advancing Bandcamp media once per episode and rearms for a fresh episode', async () => {
        vi.useFakeTimers();
        const { browser, onPreviewAudio, view } = await createBrowser();
        browser.setBounds({ x: 0, y: 0, width: 400, height: 300 });
        view.webContents.isCurrentlyAudible.mockReturnValue(true);
        let reads = 0;
        let episodeId = 'media-one:0';
        view.webContents.executeJavaScript.mockImplementation(async () => {
            reads += 1;
            return [mediaObservation(episodeId, reads % 2 === 1 ? 1 : 1.2)];
        });

        getEvent(view, 'audio-state-changed')({ audible: true });
        await vi.advanceTimersByTimeAsync(200);
        expect(onPreviewAudio.mock.calls.filter(([state]) => state.audible)).toHaveLength(1);

        getEvent(view, 'audio-state-changed')({ audible: false });
        reads = 0;
        getEvent(view, 'media-started-playing')({});
        await vi.advanceTimersByTimeAsync(200);
        expect(onPreviewAudio.mock.calls.filter(([state]) => state.audible)).toHaveLength(1);

        expect(browser.navigate('https://bandcamp.com/discover/new')).toBe(true);
        getEvent(view, 'did-start-navigation')({}, 'https://bandcamp.com/discover/new', false, true);
        expect(onPreviewAudio).toHaveBeenLastCalledWith({ audible: false, ended: true, episodeId: 'media-one:0', viewId: browser.id });

        episodeId = 'media-two:0';
        reads = 0;
        getEvent(view, 'media-started-playing')({});
        await vi.advanceTimersByTimeAsync(200);

        expect(onPreviewAudio.mock.calls.filter(([state]) => state.audible)).toHaveLength(2);
        expect(onPreviewAudio.mock.calls.filter(([state]) => state.audible).map(([state]) => state.episodeId)).toEqual([
            'media-one:0',
            'media-two:0',
        ]);

        view.webContents.executeJavaScript.mockResolvedValue(true);
        view.webContents.isCurrentlyAudible.mockReturnValue(false);
        await expect(browser.stopPreview()).resolves.toBe(true);
        expect(onPreviewAudio).toHaveBeenLastCalledWith({
            audible: false,
            ended: true,
            episodeId: 'media-two:0',
            viewId: browser.id,
        });
        browser.destroy();
    });

    it('rearms the same media only after a verified pause boundary', async () => {
        vi.useFakeTimers();
        const { browser, onPreviewAudio, view } = await createBrowser();
        browser.setBounds({ x: 0, y: 0, width: 400, height: 300 });
        view.webContents.isCurrentlyAudible.mockReturnValue(true);
        let reads = 0;
        let paused = false;
        let episodeId = 'same-source:0';
        view.webContents.executeJavaScript.mockImplementation(async () => {
            reads += 1;
            return [mediaObservation(episodeId, 1 + reads * 0.1, undefined, { paused })];
        });

        getEvent(view, 'audio-state-changed')({ audible: true });
        await vi.advanceTimersByTimeAsync(200);
        expect(onPreviewAudio.mock.calls.filter(([state]) => state.audible)).toHaveLength(1);

        getEvent(view, 'audio-state-changed')({ audible: false });
        reads = 0;
        getEvent(view, 'media-started-playing')({});
        await vi.advanceTimersByTimeAsync(200);
        expect(onPreviewAudio.mock.calls.filter(([state]) => state.audible)).toHaveLength(1);

        paused = true;
        await vi.advanceTimersByTimeAsync(400);
        expect(onPreviewAudio).toHaveBeenLastCalledWith({
            audible: false,
            ended: true,
            episodeId: 'same-source:0',
            viewId: browser.id,
        });

        paused = false;
        episodeId = 'same-source:1';
        reads = 0;
        getEvent(view, 'media-started-playing')({});
        await vi.advanceTimersByTimeAsync(200);
        expect(onPreviewAudio.mock.calls.filter(([state]) => state.audible).map(([state]) => state.episodeId)).toEqual([
            'same-source:0',
            'same-source:1',
        ]);
        browser.destroy();
    });

    it('rejects muted and unrelated media even when the WebContents is audible', async () => {
        vi.useFakeTimers();
        const { browser, onPreviewAudio, view } = await createBrowser();
        browser.setBounds({ x: 0, y: 0, width: 400, height: 300 });
        view.webContents.isCurrentlyAudible.mockReturnValue(true);
        let reads = 0;
        view.webContents.executeJavaScript.mockImplementation(async () => {
            reads += 1;
            return [mediaObservation('external:0', reads, 'https://example.com/audio.wav')];
        });
        getEvent(view, 'audio-state-changed')({ audible: true });
        await vi.advanceTimersByTimeAsync(1_600);
        expect(onPreviewAudio.mock.calls.some(([state]) => state.audible)).toBe(false);

        reads = 0;
        view.webContents.executeJavaScript.mockImplementation(async () => {
            reads += 1;
            return [mediaObservation('muted:0', reads, undefined, { muted: true })];
        });
        getEvent(view, 'audio-state-changed')({ audible: true });
        await vi.advanceTimersByTimeAsync(1_600);
        expect(onPreviewAudio.mock.calls.some(([state]) => state.audible)).toBe(false);

        reads = 0;
        view.webContents.isCurrentlyAudible.mockReturnValue(false);
        view.webContents.executeJavaScript.mockImplementation(async () => {
            reads += 1;
            return [mediaObservation('inaudible:0', reads)];
        });
        getEvent(view, 'media-started-playing')({});
        await vi.advanceTimersByTimeAsync(1_600);
        expect(onPreviewAudio.mock.calls.some(([state]) => state.audible)).toBe(false);
        browser.destroy();
    });

    it('stops preview media and reports when the view remains audible', async () => {
        const { browser, onPreviewAudio, view } = await createBrowser();
        view.webContents.executeJavaScript.mockResolvedValue(true);
        view.webContents.isCurrentlyAudible.mockReturnValue(false);

        await expect(browser.stopPreview()).resolves.toBe(true);
        expect(view.webContents.executeJavaScript).toHaveBeenCalledWith(expect.any(String), true);
        expect(onPreviewAudio).not.toHaveBeenCalled();

        view.webContents.isCurrentlyAudible.mockReturnValue(true);
        await expect(browser.stopPreview()).resolves.toBe(false);
        expect(view.webContents.close).toHaveBeenCalledOnce();
        browser.destroy();
    });

    it('ignores stale full-navigation commits and failures after a newer destination is requested', async () => {
        const { browser, onState, view } = await createBrowser();
        const previousUrl = 'https://bandcamp.com/search?q=previous';
        const activeUrl = 'https://bandcamp.com/search?q=active';
        view.webContents.getURL.mockReturnValue(activeUrl);

        expect(browser.navigate(previousUrl)).toBe(true);
        expect(browser.navigate(activeUrl)).toBe(true);
        const callsBeforeStaleEvents = onState.mock.calls.length;

        getEvent(view, 'did-start-navigation')({}, previousUrl, false, true);
        getEvent(view, 'did-navigate')({}, previousUrl);
        getEvent(view, 'did-fail-load')({}, -2, 'network error', previousUrl, true);
        expect(onState).toHaveBeenCalledTimes(callsBeforeStaleEvents);

        getEvent(view, 'did-navigate')({}, activeUrl);
        expect(onState).toHaveBeenLastCalledWith(expect.objectContaining({ url: activeUrl, committedUrl: activeUrl, error: null }));
        browser.destroy();
    });

    it('clips bounds to the owner, supports hide and show, and ignores invalid bounds', async () => {
        const owner = createOwner();
        const { DiscoveryBrowserService } = await import('./discovery-browser.service');
        const browser = new DiscoveryBrowserService(owner, vi.fn(), vi.fn());
        const view = electronMocks.views.at(-1) as MockView;

        browser.setBounds({ x: -20, y: 450, width: 100, height: 100 });
        expect(view.bounds).toEqual({ x: 0, y: 450, width: 100, height: 30 });

        browser.setBounds({ x: 610, y: 10, width: 100, height: 40 });
        expect(view.bounds).toEqual({ x: 610, y: 10, width: 30, height: 40 });

        browser.setBounds({ x: 0, y: 0, width: 0, height: 0 });
        expect(view.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 });
        browser.setBounds({ x: 12, y: 24, width: 300, height: 200 });
        expect(view.bounds).toEqual({ x: 12, y: 24, width: 300, height: 200 });

        const previousBounds = view.bounds;
        browser.setBounds({ x: 1, y: 2, width: Number.NaN, height: 10 });
        browser.setBounds({ x: 1, y: 2, width: -1, height: 10 });
        expect(view.bounds).toBe(previousBounds);
        browser.destroy();
    });

    it('keeps re-entered visits separate and ignores events after disposal', async () => {
        const owner = createOwner();
        const { DiscoveryBrowserService } = await import('./discovery-browser.service');
        const firstState = vi.fn();
        const secondState = vi.fn();
        const first = new DiscoveryBrowserService(owner, firstState, vi.fn());
        const firstView = electronMocks.views.at(-1) as MockView;
        const second = new DiscoveryBrowserService(owner, secondState, vi.fn());
        const secondView = electronMocks.views.at(-1) as MockView;

        expect(second.id).not.toBe(first.id);
        expect(owner.contentView.addChildView).toHaveBeenCalledTimes(2);

        first.destroy();
        first.destroy();
        const firstStateCallsAtClose = firstState.mock.calls.length;
        getEvent(firstView, 'did-navigate')({}, 'https://bandcamp.com/tag/ambient');
        getEvent(firstView, 'render-process-gone')({}, { reason: 'crashed' });
        expect(firstState).toHaveBeenCalledTimes(firstStateCallsAtClose);
        expect(firstView.webContents.close).toHaveBeenCalledOnce();
        expect(owner.contentView.removeChildView).toHaveBeenCalledTimes(1);

        expect(second.navigate('https://bandcamp.com/tag/drone')).toBe(true);
        expect(secondView.webContents.loadURL).toHaveBeenLastCalledWith('https://bandcamp.com/tag/drone');
        expect(first.navigate('https://bandcamp.com/tag/noise')).toBe(false);
        second.destroy();
    });

    it('can recreate a fresh view at a saved Search results address', async () => {
        const owner = createOwner();
        const { DiscoveryBrowserService } = await import('./discovery-browser.service');
        const savedResultsUrl = 'https://bandcamp.com/search?q=ambient';
        const browser = new DiscoveryBrowserService(owner, vi.fn(), vi.fn(), savedResultsUrl);
        const view = electronMocks.views.at(-1) as MockView;

        expect(browser.id).toBeTruthy();
        expect(view.webContents.loadURL).toHaveBeenCalledWith(savedResultsUrl);
        browser.destroy();
    });

    it('opens only approved Bandcamp destinations in the system browser from the trusted app frame', async () => {
        const { registerIpcHandlers } = await import('../ipc-handlers');
        const { DISCOVERY_CHANNELS } = await import('../../shared/ipc-channels');
        const handlers = new Map<string, (...args: any[]) => any>();
        const ipcMain = { handle: vi.fn((channel: string, handler: (...args: any[]) => any) => handlers.set(channel, handler)) };
        const mainFrame = {};
        const webContents = { mainFrame, send: vi.fn(), id: 11 };
        const mainWindow = { webContents, isDestroyed: vi.fn(() => false) };
        const noOpService = new Proxy({}, { get: () => vi.fn() });
        const services = {
            authService: noOpService,
            scraperService: noOpService,
            playerService: noOpService,
            cacheService: noOpService,
            playlistService: noOpService,
            scrobblerService: noOpService,
            remoteService: noOpService,
            updaterService: noOpService,
            castService: noOpService,
            database: noOpService,
            getMainWindow: () => mainWindow,
            getMiniPlayerWindow: () => null,
            toggleMiniPlayer: vi.fn(),
            getDiscoveryBrowser: () => null,
            createDiscoveryBrowser: vi.fn(),
            destroyDiscoveryBrowser: vi.fn(),
        };

        registerIpcHandlers(ipcMain as any, services as any);

        const openExternal = handlers.get(DISCOVERY_CHANNELS.OPEN_EXTERNAL);
        expect(openExternal).toBeDefined();
        await expect(openExternal?.({ sender: webContents, senderFrame: mainFrame }, 'https://bandcamp.com/discover')).resolves.toBeUndefined();
        expect(electronMocks.openExternal).toHaveBeenCalledWith('https://bandcamp.com/discover');

        expect(await openExternal?.({ sender: webContents, senderFrame: {} }, 'https://bandcamp.com/album/example')).toBe(false);
        expect(await openExternal?.({ sender: webContents, senderFrame: mainFrame }, 'https://example.com/')).toBe(false);
        expect(electronMocks.openExternal).toHaveBeenCalledOnce();
    });

});
