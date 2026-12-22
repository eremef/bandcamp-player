/** @vitest-environment node */
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { RemoteControlService } from './remote.service';
import { ScraperService } from './scraper.service';
import { AuthService } from './auth.service';
import { Database } from '../database/database';
import { EventEmitter } from 'events';
import * as http from 'http';
import * as https from 'https';
import * as dgram from 'dgram';
import { WebSocketServer } from 'ws';
import * as fs from 'fs';
import * as os from 'os';
import { performance } from 'perf_hooks';


// Mock dependencies
vi.mock('./player.service');
vi.mock('./scraper.service');
vi.mock('./playlist.service');
vi.mock('./auth.service');
vi.mock('../database/database');
vi.mock('fs');
vi.mock('dgram', () => ({
    createSocket: vi.fn(() => ({
        once: vi.fn(),
        connect: vi.fn((_port, _address, onConnect) => onConnect?.()),
        address: vi.fn(() => ({ address: '192.168.1.10', family: 'IPv4', port: 49152 })),
        close: vi.fn(),
    })),
}));

vi.mock('os', () => ({
    networkInterfaces: vi.fn()
}));

// Mock HTTP to capture the handler
vi.mock('http', () => {
    const createServer = vi.fn().mockImplementation((handler) => ({
        listen: vi.fn((_p, _h, cb) => {
            (createServer as any)._lastHandler = handler;
            cb?.();
        }),
        close: vi.fn((cb) => cb?.()),
        on: vi.fn(),
        once: vi.fn(),
        off: vi.fn(),
    }));
    return {
        default: { createServer },
        createServer,
        IncomingMessage: class { },
        ServerResponse: class {
            writeHead = vi.fn().mockReturnThis();
            end = vi.fn().mockReturnThis();
        },
    };
});

vi.mock('https', () => {
    const createServer = vi.fn().mockImplementation((_options, handler) => ({
        listen: vi.fn((_p, _h, cb) => {
            (createServer as any)._lastHandler = handler;
            cb?.();
        }),
        close: vi.fn((cb) => cb?.()),
        on: vi.fn(),
        once: vi.fn(),
        off: vi.fn(),
    }));
    return { default: { createServer }, createServer };
});

vi.mock('./remote-tls.service', () => ({
    RemoteTlsService: class {
        getMaterial = vi.fn().mockResolvedValue({
            key: 'private-key',
            cert: 'server-certificate',
            caCertificate: 'ca-certificate',
            caFingerprint: 'fingerprint',
        });
        getCaCertificate = vi.fn().mockReturnValue('ca-certificate');
    },
}));

const advertisementState = vi.hoisted(() => ({ instances: [] as Array<{ start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }> }));

vi.mock('./remote-advertisement', () => ({
    RemoteAdvertisement: class {
        start = vi.fn();
        stop = vi.fn();

        constructor() {
            advertisementState.instances.push(this);
        }
    },
}));

vi.mock('ws', async () => {
    const { EventEmitter } = await import('events');
    const wss = new EventEmitter() as any;
    wss.clients = new Set();
    wss.on('connection', (ws: any) => {
        wss.clients.add(ws);
        ws.on('close', () => wss.clients.delete(ws));
    });
    wss.close = vi.fn((callback) => { wss.clients.clear(); callback?.(); });

    return {
        WebSocketServer: function () { return wss; },
        WebSocket: { OPEN: 1 }
    };
});

describe('RemoteControlService', () => {
    let remoteService: RemoteControlService;
    let mockPlayerService: any;
    let mockScraperService: any;
    let mockPlaylistService: any;
    let mockAuthService: any;
    let mockDatabase: any;
    let mockWss: any;
    let savedPairings: any[];

    beforeEach(() => {
        advertisementState.instances.length = 0;
        vi.mocked(dgram.createSocket).mockImplementation(() => ({
            once: vi.fn(),
            connect: vi.fn((_port: number, _address: string, callback?: () => void) => callback?.()),
            address: vi.fn(() => ({ address: '192.168.1.10', family: 'IPv4', port: 49152 })),
            close: vi.fn(),
        }) as any);
        // Setup service mocks
        mockPlayerService = new EventEmitter() as any;
        Object.assign(mockPlayerService, {
            off: vi.fn(),
            getState: vi.fn().mockReturnValue({ isPlaying: false, currentTime: 0, duration: 0, volume: 1 }),
            getHandoffVersions: vi.fn().mockReturnValue({ queueVersion: 0, actionVersion: 0 }),
            getDiscoveryPlaybackSnapshot: vi.fn().mockReturnValue({ trackId: 'track-1', revision: 1, isPlaying: true, isCasting: false }),
            pauseForDiscoveryPreview: vi.fn().mockResolvedValue('paused'),
            getDiscoveryAlbumEligibility: vi.fn().mockReturnValue('native-playable'),
            applyDiscoveryAlbumAction: vi.fn().mockResolvedValue({ status: 'ok' }),
            markHandoffAction: vi.fn(),
            getActualLocalPlaybackStatus: vi.fn().mockReturnValue(null),
            getActualCastPlaybackState: vi.fn().mockResolvedValue(null),
            prepareQueueForHandoff: vi.fn().mockImplementation(async (items, _index, queueVersion, actionVersion) => ({
                success: true, items, queueVersion, actionVersion,
            })),
            replaceQueueForHandoff: vi.fn().mockResolvedValue({ success: true, queueVersion: 1, actionVersion: 1 }),
            pauseForQueueHandoff: vi.fn().mockResolvedValue({
                success: true, trackId: 'track-1', position: 18, queueVersion: 0, actionVersion: 1, wasPlaying: true,
            }),
            resumeForQueueHandoff: vi.fn().mockResolvedValue(true),
            play: vi.fn(),
            pause: vi.fn(),
            next: vi.fn(),
            previous: vi.fn(),
            seek: vi.fn(),
            setVolume: vi.fn(),
            toggleShuffle: vi.fn(),
            setRepeat: vi.fn(),
            playIndex: vi.fn(),
            removeFromQueue: vi.fn(),
            addToQueue: vi.fn(),
            addTracksToQueue: vi.fn(),
            clearQueue: vi.fn(),
            toggleMute: vi.fn(),
            playStation: vi.fn(),
            addStationToQueue: vi.fn(),
            stationToTrack: vi.fn(),
        });

        mockScraperService = {
            getAlbumDetails: vi.fn(),
            getDiscoveryAlbumDetails: vi.fn(),
            fetchCollection: vi.fn().mockResolvedValue({ items: [], totalCount: 0 }),
            getRadioStations: vi.fn().mockResolvedValue([]),
        } as unknown as ScraperService;

        mockPlaylistService = new EventEmitter() as any;
        Object.assign(mockPlaylistService, {
            off: vi.fn(),
            getAll: vi.fn().mockReturnValue([]),
            getById: vi.fn(),
            create: vi.fn(),
            update: vi.fn(),
            delete: vi.fn(),
            addTrack: vi.fn(),
            addTracks: vi.fn(),
            setTrackOrder: vi.fn(),
            reorderTracks: vi.fn(),
        });

        mockAuthService = {
            getUser: vi.fn().mockReturnValue({ isAuthenticated: true }),
        } as unknown as AuthService;

        savedPairings = [];
        mockDatabase = {
            getArtists: vi.fn().mockReturnValue([]),
            getSettings: vi.fn().mockReturnValue({ playlistSyncMode: 'two-way', remoteSecurityMode: 'unsafe' }),
            getRemotePairings: vi.fn(() => savedPairings),
            getRemotePairing: vi.fn((id: string) => savedPairings.find(pairing => pairing.id === id)),
            saveRemotePairing: vi.fn((pairing) => savedPairings.push(pairing)),
            updateRemotePairingLastConnected: vi.fn(),
            revokeRemotePairing: vi.fn((id: string) => {
                const count = savedPairings.length;
                savedPairings = savedPairings.filter(pairing => pairing.id !== id);
                return savedPairings.length < count;
            }),
        } as unknown as Database;

        // Get the mock WSS instance
        mockWss = new (WebSocketServer as any)();
        mockWss.removeAllListeners();
        mockWss.clients.clear();

        // Mock networkInterfaces
        vi.mocked(os.networkInterfaces).mockReturnValue({
            eth0: [{ family: 'IPv4', internal: false, address: '192.168.1.10' } as any]
        });

        remoteService = new RemoteControlService(
            mockPlayerService,
            mockScraperService,
            mockPlaylistService,
            mockAuthService,
            mockDatabase
        );
    });

    afterEach(async () => {
        await remoteService.stop();
        vi.clearAllMocks();
    });

    describe('Lifecycle & Infrastructure', () => {
        it('should start the server', async () => {
            await remoteService.start();
            expect(remoteService.getStatus().isRunning).toBe(true);
            const server = (http.createServer as any).mock.results.at(-1).value;
            expect(server.listen).toHaveBeenCalledWith(9999, '192.168.1.10', expect.any(Function));
            expect(remoteService.getStatus().recommendedAddress).toBe('192.168.1.10');
            expect(advertisementState.instances[0].start).not.toHaveBeenCalled();
        });

        it('binds to the selected network interface and advertises its address', async () => {
            vi.mocked(os.networkInterfaces).mockReturnValue({
                eth0: [{ family: 'IPv4', internal: false, address: '192.168.1.10' } as any],
                wlan0: [{ family: 'IPv4', internal: false, address: '192.168.1.20' } as any],
            });
            mockDatabase.getSettings.mockReturnValue({
                remoteSecurityMode: 'safe',
                remoteInterfaceName: 'wlan0',
            });

            await remoteService.start();

            expect(advertisementState.instances[0].start).toHaveBeenCalledWith('192.168.1.20', 9999);

            const server = (https.createServer as any).mock.results.at(-1).value;
            expect(server.listen).toHaveBeenCalledWith(9999, '192.168.1.20', expect.any(Function));
            expect(remoteService.getStatus()).toMatchObject({
                ip: '192.168.1.20',
                url: 'https://192.168.1.20:9999',
                listeningAddress: '192.168.1.20',
                availableInterfaces: [
                    { name: 'eth0', address: '192.168.1.10' },
                    { name: 'wlan0', address: '192.168.1.20' },
                ],
            });
        });

        it('fails instead of silently falling back when the selected interface is unavailable', async () => {
            vi.mocked(os.networkInterfaces).mockReturnValue({
                eth0: [{ family: 'IPv4', internal: false, address: '192.168.1.10' } as any],
                wlan0: [{ family: 'IPv4', internal: false, address: '192.168.1.20' } as any],
            });
            mockDatabase.getSettings.mockReturnValue({
                remoteSecurityMode: 'unsafe',
                remoteInterfaceName: 'missing-adapter',
            });

            await expect(remoteService.start()).rejects.toThrow('The selected network interface is unavailable');
            expect(remoteService.getStatus().isRunning).toBe(false);
            expect(remoteService.getStatus().error).toContain('The selected network interface is unavailable');
        });

        it('should stop the server', async () => {
            await remoteService.start();
            await remoteService.stop();
            expect(remoteService.getStatus().isRunning).toBe(false);
            expect(advertisementState.instances[0].stop).toHaveBeenCalled();
        });

        it('refreshes TLS coverage and the advertisement after interface addresses change', async () => {
            mockDatabase.getSettings.mockReturnValue({ remoteSecurityMode: 'safe', remoteInterfaceName: 'eth0' });
            vi.mocked(os.networkInterfaces).mockReturnValue({
                eth0: [{ family: 'IPv4', internal: false, address: '192.168.1.10' } as any],
                wlan0: [{ family: 'IPv4', internal: false, address: '192.168.1.20' } as any],
            });
            await remoteService.start();
            const server = (https.createServer as any).mock.results.at(-1).value;
            server.setSecureContext = vi.fn();
            vi.mocked(os.networkInterfaces).mockReturnValue({
                eth0: [{ family: 'IPv4', internal: false, address: '192.168.1.10' } as any],
                wlan0: [{ family: 'IPv4', internal: false, address: '192.168.1.21' } as any],
            });

            await (remoteService as any).refreshNetworkState();

            expect(server.setSecureContext).toHaveBeenCalledWith({
                key: 'private-key',
                cert: 'server-certificate',
                minVersion: 'TLSv1.2',
            });
            expect(advertisementState.instances[0].start).toHaveBeenCalledTimes(2);
            expect(advertisementState.instances[0].start).toHaveBeenLastCalledWith('192.168.1.10', 9999);
        });

        it('withdraws discovery while the selected interface is absent and restores it when available', async () => {
            mockDatabase.getSettings.mockReturnValue({ remoteSecurityMode: 'safe', remoteInterfaceName: 'eth0' });
            vi.mocked(os.networkInterfaces).mockReturnValue({
                eth0: [{ family: 'IPv4', internal: false, address: '192.168.1.10' } as any],
            });
            await remoteService.start();
            const advertisement = advertisementState.instances[0];

            vi.mocked(os.networkInterfaces).mockReturnValue({});
            await (remoteService as any).refreshNetworkState();

            expect(advertisement.stop).toHaveBeenCalledOnce();
            expect(remoteService.getStatus()).toMatchObject({
                ip: '',
                availableInterfaces: [],
                error: 'Remote network interface is temporarily unavailable.',
            });

            vi.mocked(os.networkInterfaces).mockReturnValue({
                eth0: [{ family: 'IPv4', internal: false, address: '192.168.1.10' } as any],
            });
            await (remoteService as any).refreshNetworkState();

            expect(advertisement.start).toHaveBeenCalledTimes(2);
            expect(advertisement.start).toHaveBeenLastCalledWith('192.168.1.10', 9999);
            expect(remoteService.getStatus()).toMatchObject({ ip: '192.168.1.10', error: null });
        });

        it('ignores a delayed interface sample after stop has begun', async () => {
            mockDatabase.getSettings.mockReturnValue({ remoteSecurityMode: 'safe', remoteInterfaceName: 'eth0' });
            await remoteService.start();
            const advertisement = advertisementState.instances[0];
            const pendingRoute: { finish: (() => void) | null } = { finish: null };
            const routeSocket = {
                once: vi.fn(),
                connect: vi.fn((_port: number, _address: string, callback?: () => void) => {
                    pendingRoute.finish = () => callback?.();
                }),
                address: vi.fn(() => ({ address: '192.168.1.10', family: 'IPv4', port: 49152 })),
                close: vi.fn(),
            };
            vi.mocked(dgram.createSocket).mockReturnValue(routeSocket as any);

            const refresh = (remoteService as any).refreshNetworkState();
            await remoteService.stop();
            pendingRoute.finish?.();
            await refresh;

            expect(remoteService.getStatus().isRunning).toBe(false);
            expect(advertisement.start).toHaveBeenCalledOnce();
            expect(advertisement.stop).toHaveBeenCalledOnce();
        });

        it('serializes overlapping network refreshes and applies the newest interface sample', async () => {
            mockDatabase.getSettings.mockReturnValue({ remoteSecurityMode: 'safe', remoteInterfaceName: 'eth0' });
            vi.mocked(os.networkInterfaces).mockReturnValue({
                eth0: [{ family: 'IPv4', internal: false, address: '192.168.1.10' } as any],
                wlan0: [{ family: 'IPv4', internal: false, address: '192.168.1.20' } as any],
            });
            await remoteService.start();
            const server = (https.createServer as any).mock.results.at(-1).value;
            server.setSecureContext = vi.fn();

            const makeConfig = (wirelessAddress: string) => ({
                listenAddress: '192.168.1.10',
                listenInterfaceName: 'eth0',
                advertisedAddress: '192.168.1.10',
                interfaces: [
                    { name: 'eth0', address: '192.168.1.10', isInternal: false },
                    { name: 'wlan0', address: wirelessAddress, isInternal: false },
                ],
                allowedHostAddresses: ['192.168.1.10'],
                recommendedInterface: { name: 'eth0', address: '192.168.1.10', isInternal: false },
            });
            const deferredFirst: { finish: ((config: ReturnType<typeof makeConfig>) => void) | null } = { finish: null };
            let markFirstEntered: (() => void) | null = null;
            const firstEntered = new Promise<void>(resolve => { markFirstEntered = resolve; });
            const resolveSpy = vi.spyOn(remoteService as any, 'resolveListenConfiguration');
            resolveSpy
                .mockImplementationOnce(() => {
                    markFirstEntered?.();
                    return new Promise(resolve => { deferredFirst.finish = resolve; });
                })
                .mockImplementationOnce(async () => makeConfig('192.168.1.22'));

            const firstRefresh = (remoteService as any).refreshNetworkState() as Promise<void>;
            await firstEntered;
            const overlappingRefresh = (remoteService as any).refreshNetworkState() as Promise<void>;
            expect(overlappingRefresh).toBe(firstRefresh);
            deferredFirst.finish?.(makeConfig('192.168.1.21'));
            await firstRefresh;

            expect(resolveSpy).toHaveBeenCalledTimes(2);
            expect((remoteService as any).tlsService.getMaterial).toHaveBeenLastCalledWith(['192.168.1.10', '192.168.1.22']);
            expect(advertisementState.instances[0].start).toHaveBeenLastCalledWith('192.168.1.10', 9999);
            expect(remoteService.getStatus().error).toBeNull();
        });

        it('should handle icon conversion to SVG', () => {
            // @ts-expect-error private method
            const svg = remoteService.iconToSvg([['circle', { cx: '12', cy: '12', r: '10' }]]);
            expect(svg).toContain('<circle cx="12" cy="12" r="10"></circle>');
        });
    });

    describe('Message Handling', () => {
        let mockWs: any;

        beforeEach(async () => {
            await remoteService.start();
            mockWs = new EventEmitter();
            mockWs.send = vi.fn();
            mockWs.close = vi.fn();
            mockWs.terminate = vi.fn();
            mockWs.readyState = 1;
            mockWss.emit('connection', mockWs, { socket: { remoteAddress: '127.0.0.1' }, headers: { 'user-agent': 'Test' } });
        });

        const sendMessage = async (type: string, payload?: any) => {
            mockWs.emit('message', JSON.stringify({ type, payload }));
            await new Promise(resolve => setTimeout(resolve, 0));
        };

        it('advertises initial eligibility before the full state and preserves legacy clients', async () => {
            const initial = mockWs.send.mock.calls.map(([data]: [string]) => JSON.parse(data));
            expect(initial[0]).toMatchObject({ type: 'capabilities', payload: {
                capabilities: ['queue-handoff-v1', 'queue-handoff-status-v1', 'discovery-album-details-v1', 'discovery-preview-pause-v1'],
                queueHandoffStatus: { queueNonempty: false, hasActiveTrack: false, queueVersion: 0, actionVersion: 0 },
                discoveryPlaybackRevision: 1,
            } });
            expect(initial[1].type).toBe('state-changed');
            const legacyWs = new EventEmitter() as any;
            Object.assign(legacyWs, { send: vi.fn(), close: vi.fn(), readyState: 1 });
            mockWss.emit('connection', legacyWs, { socket: { remoteAddress: '127.0.0.1' }, headers: {} });
            const state = { queue: { items: [{ id: 'q1', track: { id: 't1', title: 'Track' } }], currentIndex: 0 }, currentTrack: { id: 't1' } };
            mockPlayerService.getState.mockReturnValue(state);
            mockPlayerService.getHandoffVersions.mockReturnValue({ queueVersion: 4, actionVersion: 9 });
            mockWs.send.mockClear();
            legacyWs.send.mockClear();
            await sendMessage('set-state-subscription', { mode: 'standalone' });
            expect(JSON.parse(mockWs.send.mock.calls[0][0])).toEqual({ type: 'queue-handoff-status', payload: {
                queueNonempty: true, hasActiveTrack: true, queueVersion: 4, actionVersion: 9,
            } });
            mockWs.send.mockClear();
            mockPlayerService.emit('state-changed', state);
            expect(mockWs.send.mock.calls).toHaveLength(1);
            expect(JSON.parse(mockWs.send.mock.calls[0][0]).type).toBe('queue-handoff-status');
            expect(JSON.parse(legacyWs.send.mock.calls[0][0])).toEqual({ type: 'state-changed', payload: state });
            await sendMessage('set-state-subscription', { mode: 'remote' });
            mockWs.send.mockClear();
            mockPlayerService.emit('state-changed', state);
            expect(JSON.parse(mockWs.send.mock.calls[0][0])).toEqual({ type: 'state-changed', payload: state });
        });

        it('rejects invalid and unauthenticated state subscriptions', async () => {
            const clientId = Array.from((remoteService as any).clients.keys())[0];
            const client = (remoteService as any).clients.get(clientId);
            await sendMessage('set-state-subscription', { mode: 'invalid' });
            expect(client.stateSubscription).toBeUndefined();
            client.authenticated = false;
            mockWs.send.mockClear();
            await (remoteService as any).handleMessage(mockWs, { type: 'set-state-subscription', payload: { mode: 'standalone' } }, clientId);
            expect(client.stateSubscription).toBeUndefined();
            expect(mockWs.send).not.toHaveBeenCalled();
        });

        it('scopes Discovery album results to the requesting authenticated socket and rejects unsafe links', async () => {
            const clientId = Array.from((remoteService as any).clients.keys())[0];
            const otherWs = new EventEmitter() as any;
            Object.assign(otherWs, { send: vi.fn(), close: vi.fn(), terminate: vi.fn(), readyState: 1 });
            mockWss.emit('connection', otherWs, { socket: { remoteAddress: '127.0.0.1' }, headers: { 'user-agent': 'Other' } });
            const otherClientId = Array.from((remoteService as any).clients.entries() as Iterable<[string, any]>)
                .find(([, client]: [string, any]) => client.ws === otherWs)?.[0];
            expect(otherClientId).toBeTruthy();

            const album = {
                id: 'release-1',
                title: 'Release',
                artist: 'Artist',
                artworkUrl: '',
                bandcampUrl: 'https://artist.bandcamp.com/album/release',
                tracks: [],
                trackCount: 0,
            };
            mockScraperService.getDiscoveryAlbumDetails.mockResolvedValue({ status: 'ok', album, eligibility: 'metadata-only' });
            mockWs.send.mockClear();
            otherWs.send.mockClear();

            await (remoteService as any).handleMessage(mockWs, {
                type: 'get-discovery-album',
                payload: { requestId: 'album-request-1', albumUrl: `${album.bandcampUrl}?from=discover` },
            }, clientId);

            expect(mockWs.send.mock.calls.map(([data]: [string]) => JSON.parse(data)).at(-1)).toEqual({
                type: 'discovery-album-details',
                payload: {
                    requestId: 'album-request-1',
                    status: 'ok',
                    album,
                    eligibility: 'native-playable',
                },
            });
            expect(otherWs.send).not.toHaveBeenCalled();
            expect(mockPlayerService.getDiscoveryAlbumEligibility).toHaveBeenCalledWith(album);
            expect(mockScraperService.getAlbumDetails).not.toHaveBeenCalled();
            expect(mockPlayerService.addTracksToQueue).not.toHaveBeenCalled();
            expect(mockPlayerService.clearQueue).not.toHaveBeenCalled();

            mockWs.send.mockClear();
            await (remoteService as any).handleMessage(mockWs, {
                type: 'get-discovery-album',
                payload: { requestId: 'album-request-2', albumUrl: 'https://outside.example/album/release' },
            }, clientId);
            expect(mockWs.send.mock.calls.map(([data]: [string]) => JSON.parse(data)).at(-1)).toEqual({
                type: 'discovery-album-details',
                payload: { requestId: 'album-request-2', status: 'error', code: 'invalid-url' },
            });
            expect(mockScraperService.getDiscoveryAlbumDetails).toHaveBeenCalledTimes(1);
        });

        it('returns unavailable details and paired action refusals only to the requesting socket', async () => {
            const clientId = Array.from((remoteService as any).clients.keys())[0];
            const otherWs = new EventEmitter() as any;
            Object.assign(otherWs, { send: vi.fn(), close: vi.fn(), terminate: vi.fn(), readyState: 1 });
            mockWss.emit('connection', otherWs, { socket: { remoteAddress: '127.0.0.1' }, headers: { 'user-agent': 'Other' } });
            const otherClientId = Array.from((remoteService as any).clients.entries() as Iterable<[string, any]>)
                .find(([, client]) => client.ws === otherWs)?.[0];
            expect(otherClientId).toBeTruthy();
            mockWs.send.mockClear();
            otherWs.send.mockClear();
            mockScraperService.getDiscoveryAlbumDetails.mockResolvedValue({ status: 'error', code: 'unavailable' });

            await (remoteService as any).handleMessage(mockWs, {
                type: 'get-discovery-album',
                payload: { requestId: 'album-unavailable', albumUrl: 'https://artist.bandcamp.com/album/gone' },
            }, clientId);

            expect(mockWs.send.mock.calls.map(([data]: [string]) => JSON.parse(data)).at(-1)).toEqual({
                type: 'discovery-album-details',
                payload: { requestId: 'album-unavailable', status: 'error', code: 'unavailable' },
            });
            expect(otherWs.send).not.toHaveBeenCalled();
            expect(mockPlayerService.getDiscoveryAlbumEligibility).not.toHaveBeenCalled();

            mockWs.send.mockClear();
            mockPlayerService.applyDiscoveryAlbumAction.mockResolvedValue({ status: 'error', code: 'not-eligible' });
            const startedAt = Date.now();
            await (remoteService as any).handleMessage(mockWs, {
                type: 'apply-discovery-album-action',
                payload: {
                    requestId: 'album-refused',
                    albumUrl: 'https://artist.bandcamp.com/album/gone',
                    action: 'queue-album',
                },
            }, clientId);

            expect(mockPlayerService.applyDiscoveryAlbumAction).toHaveBeenCalledWith(
                'https://artist.bandcamp.com/album/gone',
                'queue-album',
                expect.any(Number),
            );
            const deadlineAt = mockPlayerService.applyDiscoveryAlbumAction.mock.calls[0][2];
            expect(deadlineAt).toBeGreaterThanOrEqual(startedAt + 19_000);
            expect(deadlineAt).toBeLessThanOrEqual(Date.now() + 20_000);
            expect(mockWs.send.mock.calls.map(([data]: [string]) => JSON.parse(data)).at(-1)).toEqual({
                type: 'discovery-album-action-result',
                payload: { requestId: 'album-refused', status: 'error', code: 'not-eligible' },
            });
            expect(otherWs.send).not.toHaveBeenCalled();
            expect(mockPlayerService.addTracksToQueue).not.toHaveBeenCalled();
            expect(mockPlayerService.clearQueue).not.toHaveBeenCalled();
            expect(mockScraperService.getAlbumDetails).not.toHaveBeenCalled();
        });

        it('grants preview pause only for the current revision and consumes the grant once', async () => {
            const clientId = Array.from((remoteService as any).clients.keys())[0];
            mockWs.send.mockClear();
            await (remoteService as any).handleMessage(mockWs, {
                type: 'prepare-discovery-preview-pause',
                payload: { requestId: 'preview-1', expectedTrackId: 'track-1', expectedRevision: 1 },
            }, clientId);
            const grantMessage = mockWs.send.mock.calls.map(([data]: [string]) => JSON.parse(data))
                .find((message: any) => message.type === 'discovery-preview-pause-grant');
            expect(grantMessage?.payload.requestId).toBe('preview-1');
            expect(grantMessage?.payload.grantId).toBeTruthy();

            await (remoteService as any).handleMessage(mockWs, {
                type: 'pause-for-discovery-preview',
                payload: { requestId: 'preview-1', grantId: grantMessage.payload.grantId, remainingMs: 3000 },
            }, clientId);
            expect(mockPlayerService.pauseForDiscoveryPreview).toHaveBeenCalledWith('track-1', 1, expect.any(Number));
            expect(mockPlayerService.pauseForDiscoveryPreview.mock.calls[0][2]).toBeLessThanOrEqual(3000);
            expect(mockPlayerService.pauseForDiscoveryPreview.mock.calls[0][2]).toBeGreaterThan(0);
            expect(mockWs.send.mock.calls.map(([data]: [string]) => JSON.parse(data)).at(-1)).toEqual({
                type: 'discovery-preview-pause-result', payload: { requestId: 'preview-1', outcome: 'paused' },
            });

            await (remoteService as any).handleMessage(mockWs, {
                type: 'pause-for-discovery-preview',
                payload: { requestId: 'preview-1', grantId: grantMessage.payload.grantId, remainingMs: 3000 },
            }, clientId);
            expect(mockPlayerService.pauseForDiscoveryPreview).toHaveBeenCalledTimes(1);
        });

        it('rejects an expired preview grant without dispatching pause', async () => {
            const clientId = Array.from((remoteService as any).clients.keys())[0];
            mockWs.send.mockClear();
            await (remoteService as any).handleMessage(mockWs, {
                type: 'prepare-discovery-preview-pause',
                payload: { requestId: 'preview-expired', expectedTrackId: 'track-1', expectedRevision: 1 },
            }, clientId);
            const grantMessage = mockWs.send.mock.calls.map(([data]: [string]) => JSON.parse(data))
                .find((message: any) => message.type === 'discovery-preview-pause-grant');
            const key = `${clientId}:${grantMessage.payload.grantId}`;
            (remoteService as any).discoveryPreviewGrants.get(key).issuedAt = performance.now() - 4_000;

            await (remoteService as any).handleMessage(mockWs, {
                type: 'pause-for-discovery-preview',
                payload: { requestId: 'preview-expired', grantId: grantMessage.payload.grantId, remainingMs: 3000 },
            }, clientId);

            expect(mockPlayerService.pauseForDiscoveryPreview).not.toHaveBeenCalled();
            expect(mockWs.send.mock.calls.map(([data]: [string]) => JSON.parse(data)).at(-1)).toEqual({
                type: 'discovery-preview-pause-result', payload: { requestId: 'preview-expired', outcome: 'changed' },
            });
        });

        it('accepts a fresh post-seek revision and acknowledges only the requesting client', async () => {
            const clientId = Array.from((remoteService as any).clients.keys())[0];
            const otherWs = new EventEmitter() as any;
            Object.assign(otherWs, { send: vi.fn(), close: vi.fn(), terminate: vi.fn(), readyState: 1 });
            mockWss.emit('connection', otherWs, { socket: { remoteAddress: '127.0.0.1' }, headers: { 'user-agent': 'Other' } });
            mockPlayerService.getDiscoveryPlaybackSnapshot.mockReturnValue({ trackId: 'track-1', revision: 2, isPlaying: true, isCasting: false });
            mockPlayerService.emit('state-changed', { discoveryPlaybackRevision: 2 });
            mockWs.send.mockClear();
            otherWs.send.mockClear();

            await (remoteService as any).handleMessage(mockWs, {
                type: 'prepare-discovery-preview-pause',
                payload: { requestId: 'preview-after-seek-current', expectedTrackId: 'track-1', expectedRevision: 2 },
            }, clientId);
            const grant = mockWs.send.mock.calls.map(([data]: [string]) => JSON.parse(data))
                .find((message: any) => message.type === 'discovery-preview-pause-grant');

            await (remoteService as any).handleMessage(mockWs, {
                type: 'pause-for-discovery-preview',
                payload: { requestId: 'preview-after-seek-current', grantId: grant.payload.grantId, remainingMs: 2500 },
            }, clientId);

            expect(mockPlayerService.pauseForDiscoveryPreview).toHaveBeenCalledWith('track-1', 2, expect.any(Number));
            expect(mockWs.send.mock.calls.map(([data]: [string]) => JSON.parse(data)).at(-1)).toEqual({
                type: 'discovery-preview-pause-result',
                payload: { requestId: 'preview-after-seek-current', outcome: 'paused' },
            });
            expect(otherWs.send).not.toHaveBeenCalled();
        });

        it('does not retry or report a stale acknowledgement after a timely pause was applied', async () => {
            const clientId = Array.from((remoteService as any).clients.keys())[0];
            const pauseCompletion: { resolve?: (outcome: 'paused') => void } = {};
            mockPlayerService.pauseForDiscoveryPreview.mockImplementation(() => new Promise((resolve) => {
                pauseCompletion.resolve = resolve;
            }));
            mockWs.send.mockClear();

            await (remoteService as any).handleMessage(mockWs, {
                type: 'prepare-discovery-preview-pause',
                payload: { requestId: 'preview-lost-ack', expectedTrackId: 'track-1', expectedRevision: 1 },
            }, clientId);
            const grant = mockWs.send.mock.calls.map(([data]: [string]) => JSON.parse(data))
                .find((message: any) => message.type === 'discovery-preview-pause-grant');
            mockWs.send.mockClear();

            const commit = (remoteService as any).handleMessage(mockWs, {
                type: 'pause-for-discovery-preview',
                payload: { requestId: 'preview-lost-ack', grantId: grant.payload.grantId, remainingMs: 2500 },
            }, clientId);
            expect(mockPlayerService.pauseForDiscoveryPreview).toHaveBeenCalledOnce();
            mockWs.readyState = 3;
            pauseCompletion.resolve?.('paused');
            await commit;

            expect(mockPlayerService.pauseForDiscoveryPreview).toHaveBeenCalledOnce();
            expect(mockPlayerService.play).not.toHaveBeenCalled();
            expect(mockPlayerService.resumeForQueueHandoff).not.toHaveBeenCalled();
            expect(mockWs.send).not.toHaveBeenCalledWith(expect.stringContaining('discovery-preview-pause-result'));
        });

        it('invalidates a prepared pause after a seek revision and scopes its result to that client', async () => {
            const clientId = Array.from((remoteService as any).clients.keys())[0];
            const otherWs = new EventEmitter() as any;
            Object.assign(otherWs, { send: vi.fn(), close: vi.fn(), terminate: vi.fn(), readyState: 1 });
            mockWss.emit('connection', otherWs, { socket: { remoteAddress: '127.0.0.1' }, headers: { 'user-agent': 'Other' } });
            mockWs.send.mockClear();
            otherWs.send.mockClear();
            await (remoteService as any).handleMessage(mockWs, {
                type: 'prepare-discovery-preview-pause',
                payload: { requestId: 'preview-after-seek', expectedTrackId: 'track-1', expectedRevision: 1 },
            }, clientId);
            const grantMessage = mockWs.send.mock.calls.map(([data]: [string]) => JSON.parse(data))
                .find((message: any) => message.type === 'discovery-preview-pause-grant');
            expect(grantMessage?.payload.grantId).toBeTruthy();

            mockPlayerService.getDiscoveryPlaybackSnapshot.mockReturnValue({ trackId: 'track-1', revision: 2, isPlaying: true, isCasting: false });
            mockPlayerService.emit('state-changed', { discoveryPlaybackRevision: 2 });
            expect((remoteService as any).discoveryPreviewGrants.size).toBe(0);
            mockWs.send.mockClear();
            otherWs.send.mockClear();

            await (remoteService as any).handleMessage(mockWs, {
                type: 'pause-for-discovery-preview',
                payload: { requestId: 'preview-after-seek', grantId: grantMessage.payload.grantId, remainingMs: 2500 },
            }, clientId);

            expect(mockPlayerService.pauseForDiscoveryPreview).not.toHaveBeenCalled();
            expect(mockWs.send.mock.calls.map(([data]: [string]) => JSON.parse(data)).at(-1)).toEqual({
                type: 'discovery-preview-pause-result',
                payload: { requestId: 'preview-after-seek', outcome: 'unconfirmed' },
            });
            expect(otherWs.send).not.toHaveBeenCalled();
        });

        it('should handle get-collection', async () => {
            mockAuthService.getUser.mockReturnValue({ isAuthenticated: true });
            mockScraperService.fetchCollection.mockResolvedValue({ items: [], totalCount: 0 });
            await sendMessage('get-collection', { offset: 0, limit: 10 });
            expect(mockScraperService.fetchCollection).toHaveBeenCalled();
            expect(mockWs.send).toHaveBeenCalledWith(expect.stringContaining('collection-data'));
        });

        it('should handle get-artist-collection', async () => {
            mockScraperService.fetchCollection.mockResolvedValue({ items: [{ type: 'album', album: { artistId: 'a1' } }] });
            await sendMessage('get-artist-collection', 'a1');
            expect(mockWs.send).toHaveBeenCalledWith(expect.stringContaining('artist-collection-data'));
        });

        it('returns a request-id matched desktop queue continuation snapshot to the requesting client', async () => {
            const desktopState = {
                isPlaying: false,
                currentTrack: { id: 't2', title: 'Track Two' },
                currentTime: 37,
                duration: 180,
                queue: {
                    items: [
                        { id: 'q1', track: { id: 't1' }, source: 'collection' },
                        { id: 'q2', track: { id: 't2' }, source: 'playlist' },
                    ],
                    currentIndex: 1,
                },
            };
            mockPlayerService.getState.mockReturnValue(desktopState);
            const priorStateBroadcasts = mockWs.send.mock.calls.filter((call: [string]) => call[0].includes('state-changed')).length;

            await sendMessage('request-desktop-queue-continuation', { requestId: 'continue-request-1' });

            expect(mockWs.send).toHaveBeenCalledWith(JSON.stringify({
                type: 'desktop-queue-snapshot',
                payload: {
                    requestId: 'continue-request-1',
                    snapshot: {
                        queue: desktopState.queue,
                        currentTrack: desktopState.currentTrack,
                        currentIndex: 1,
                        position: 37,
                        duration: 180,
                    },
                },
            }));
            expect(mockWs.send.mock.calls.filter((call: [string]) => call[0].includes('state-changed'))).toHaveLength(priorStateBroadcasts);
        });

        it('receives a base64 queue transfer through prepare and atomic commit', async () => {
            const track = {
                id: 'track-1',
                title: 'Track One',
                artist: 'Artist',
                album: '',
                duration: 90,
                artworkUrl: 'file:///mobile/cache/cover.jpg',
                streamUrl: 'file:///mobile/cache/track.mp3',
                bandcampUrl: 'https://artist.bandcamp.com/track/track-one',
                isCached: true,
                cachedPath: '/mobile/cache/track.mp3',
            };
            const queueDocument = {
                items: [
                    {
                        id: 'queue-item-1',
                        source: 'radio',
                        sourceId: 'station-1',
                        radioStation: {
                            id: 'station-1',
                            name: 'Station One',
                            streamUrl: 'file:///mobile/radio.mp3',
                            imageUrl: 'https://f4.bcbits.com/img/cover.jpg',
                        },
                        track: { ...track, radioStationId: 'station-1' },
                    },
                    { id: 'queue-item-2', source: 'playlist', sourceId: 'playlist-1', track },
                ],
                currentIndex: 1,
            };
            const bytes = Buffer.from(JSON.stringify(queueDocument), 'utf8');
            const requestId = 'handoff-request-1';
            const transferId = 'handoff-transfer-1';

            await sendMessage('begin-desktop-queue-transfer', {
                requestId,
                transferId,
                totalBytes: bytes.length,
                chunkCount: 1,
                expectedQueueVersion: 0,
                expectedActionVersion: 0,
            });
            await sendMessage('desktop-queue-transfer-chunk', {
                requestId,
                transferId,
                index: 0,
                data: bytes.toString('base64'),
            });
            await sendMessage('prepare-desktop-queue-transfer', { requestId, transferId });

            const preparedItems = mockPlayerService.prepareQueueForHandoff.mock.calls[0][0];
            expect(preparedItems).toHaveLength(2);
            expect(preparedItems[0]).toMatchObject({
                id: 'queue-item-1',
                source: 'radio',
                sourceId: 'station-1',
                track: { id: 'track-1', streamUrl: '', artworkUrl: '', isCached: false },
                radioStation: { id: 'station-1', streamUrl: '', imageUrl: 'https://f4.bcbits.com/img/cover.jpg' },
            });
            expect(preparedItems[1]).toMatchObject({
                id: 'queue-item-2',
                source: 'playlist',
                sourceId: 'playlist-1',
                track: { id: 'track-1', bandcampUrl: 'https://artist.bandcamp.com/track/track-one' },
            });
            expect(preparedItems[0].track.cachedPath).toBeUndefined();
            expect(mockPlayerService.replaceQueueForHandoff).not.toHaveBeenCalled();

            const originalSend = mockWs.send;
            mockWs.send = vi.fn((data: string) => {
                if (JSON.parse(data).type !== 'desktop-queue-transfer-result') originalSend(data);
            });
            await sendMessage('commit-desktop-queue-transfer', { requestId, transferId, position: 42.5 });

            expect(mockPlayerService.replaceQueueForHandoff).toHaveBeenCalledWith(preparedItems, 1, 42.5, 0, 0, true);
            expect(originalSend.mock.calls.some((call: [string]) => call[0].includes('desktop-queue-transfer-result'))).toBe(false);
            mockWs.send = originalSend;

            await sendMessage('request-desktop-queue-transfer-status', {
                requestId: 'status-request-1',
                transferId,
            });
            expect(mockWs.send).toHaveBeenCalledWith(JSON.stringify({
                type: 'desktop-queue-transfer-status',
                payload: {
                    requestId: 'status-request-1',
                    transferId,
                    status: 'completed',
                    result: { success: true, queueVersion: 1, actionVersion: 1 },
                },
            }));

            await sendMessage('commit-desktop-queue-transfer', { requestId, transferId, position: 42.5 });
            expect(mockPlayerService.replaceQueueForHandoff).toHaveBeenCalledTimes(1);
            expect(mockWs.send).toHaveBeenCalledWith(JSON.stringify({
                type: 'desktop-queue-transfer-result',
                payload: { requestId, transferId, success: true, queueVersion: 1, actionVersion: 1 },
            }));
        });

        it('keeps transfer outcomes from different paired owners separate', () => {
            const service = remoteService as any;
            const first = { ownerId: 'paired:first', requestId: 'request-1', transferId: 'shared-id' };
            const second = { ownerId: 'paired:second', requestId: 'request-2', transferId: 'shared-id' };

            service.storeQueueTransferOutcome(first, 'completed', { success: true });
            service.storeQueueTransferOutcome(second, 'completed', { success: false });

            const firstOutcome = service.queueTransferOutcomes.get(service.queueTransferOutcomeKey(first.ownerId, first.transferId));
            const secondOutcome = service.queueTransferOutcomes.get(service.queueTransferOutcomeKey(second.ownerId, second.transferId));
            expect(firstOutcome?.result?.success).toBe(true);
            expect(secondOutcome?.result?.success).toBe(false);
            expect(service.queueTransferOutcomes.size).toBe(2);
            clearTimeout(firstOutcome.timeout);
            clearTimeout(secondOutcome.timeout);
            service.queueTransferOutcomes.clear();
        });

        it('rejects a second client pause while another queue handoff lease is active', async () => {
            const firstRequest = {
                requestId: 'pause-request-1',
                expectedTrackId: 'track-1',
                expectedQueueVersion: 0,
                expectedActionVersion: 0,
            };
            await sendMessage('request-desktop-queue-pause', firstRequest);

            const secondWs = new EventEmitter() as any;
            secondWs.send = vi.fn();
            secondWs.close = vi.fn();
            secondWs.terminate = vi.fn();
            secondWs.readyState = 1;
            mockWss.emit('connection', secondWs, { socket: { remoteAddress: '127.0.0.1' }, headers: { 'user-agent': 'Second device' } });
            secondWs.emit('message', JSON.stringify({
                type: 'request-desktop-queue-pause',
                payload: { ...firstRequest, requestId: 'pause-request-2' },
            }));
            await new Promise(resolve => setTimeout(resolve, 0));

            expect(mockPlayerService.pauseForQueueHandoff).toHaveBeenCalledTimes(1);
            expect(secondWs.send).toHaveBeenCalledWith(JSON.stringify({
                type: 'desktop-queue-paused',
                payload: {
                    requestId: 'pause-request-2',
                    success: false,
                    reason: 'Another queue handoff is already in progress.',
                },
            }));
        });

        it('resumes the desktop when a pause lease expires without phone completion', async () => {
            vi.useFakeTimers();
            const clientId = Array.from((remoteService as any).clients.keys())[0];

            await (remoteService as any).handleQueueHandoffPause(mockWs, clientId, {
                requestId: 'pause-expiring',
                expectedTrackId: 'track-1',
                expectedQueueVersion: 0,
                expectedActionVersion: 0,
            });
            await vi.advanceTimersByTimeAsync(20_000);

            expect(mockPlayerService.resumeForQueueHandoff).toHaveBeenCalledWith('track-1', 1, 18, true);
            await (remoteService as any).handleQueueHandoffComplete(mockWs, clientId, {
                requestId: 'pause-expiring',
                expectedActionVersion: 1,
            });
            expect(mockWs.send).toHaveBeenCalledWith(JSON.stringify({
                type: 'desktop-queue-handoff-completed',
                payload: { requestId: 'pause-expiring', success: false },
            }));
            vi.useRealTimers();
        });

        it('should handle playlist CRUD', async () => {
            await sendMessage('create-playlist', { name: 'P1' });
            expect(mockPlaylistService.create).toHaveBeenCalled();

            await sendMessage('update-playlist', { id: '1', name: 'P2' });
            expect(mockPlaylistService.update).toHaveBeenCalled();

            await sendMessage('delete-playlist', '1');
            expect(mockPlaylistService.delete).toHaveBeenCalled();

            await sendMessage('get-playlists');
            expect(mockPlaylistService.getAll).toHaveBeenCalled();
            expect(mockWs.send).toHaveBeenCalledWith(expect.stringContaining('playlists-data'));
        });

        // The desktop owns the sync mode: an older mobile build pushes unconditionally, and
        // the desktop auto-updates while the phone does not.
        describe('playlist sync mode', () => {
            const identify = () => sendMessage('identify', { platform: 'android', device: 'Pixel', appVersion: '1.0' });

            it('reports the mode on request', async () => {
                mockDatabase.getSettings.mockReturnValue({ playlistSyncMode: 'mobile-to-desktop' });
                await sendMessage('get-playlist-sync-mode');
                expect(mockWs.send).toHaveBeenCalledWith(
                    JSON.stringify({ type: 'playlist-sync-mode', payload: 'mobile-to-desktop' })
                );
            });

            it('defaults to two-way when the setting is absent', async () => {
                mockDatabase.getSettings.mockReturnValue(null);
                await sendMessage('get-playlist-sync-mode');
                expect(mockWs.send).toHaveBeenCalledWith(
                    JSON.stringify({ type: 'playlist-sync-mode', payload: 'two-way' })
                );
            });

            it('drops a mutating message from an identified client in desktop-to-mobile', async () => {
                mockDatabase.getSettings.mockReturnValue({ playlistSyncMode: 'desktop-to-mobile' });
                await identify();

                await sendMessage('create-playlist', { name: 'P1' });

                expect(mockPlaylistService.create).not.toHaveBeenCalled();
            });

            it('drops a mutating message when sync is disabled', async () => {
                mockDatabase.getSettings.mockReturnValue({ playlistSyncMode: 'disabled' });
                await identify();

                await sendMessage('delete-playlist', 'p1');

                expect(mockPlaylistService.delete).not.toHaveBeenCalled();
            });

            // The guard keys on deviceInfo, which only `identify` sets — client.js never
            // sends it, so the browser remote keeps full editing in every mode.
            it('still applies the same message from the web remote', async () => {
                mockDatabase.getSettings.mockReturnValue({ playlistSyncMode: 'desktop-to-mobile' });

                await sendMessage('create-playlist', { name: 'P1' });

                expect(mockPlaylistService.create).toHaveBeenCalled();
            });

            it('never blocks reads', async () => {
                mockDatabase.getSettings.mockReturnValue({ playlistSyncMode: 'disabled' });
                await identify();

                await sendMessage('get-playlists');

                expect(mockPlaylistService.getAll).toHaveBeenCalled();
            });

            it('lets a mobile client through in two-way mode', async () => {
                await identify();

                await sendMessage('create-playlist', { name: 'P1' });

                expect(mockPlaylistService.create).toHaveBeenCalled();
            });
        });

        // Sync-support: the mobile flush replays edits with the ids they were given while
        // offline, so both devices end up keyed on the same identity.
        describe('playlist sync passthrough', () => {
            // A file import must stay a copy: an exported file carries its original ids.
            it('ignores ids in an imported playlist file', async () => {
                await sendMessage('import-playlist', { id: 'exported-id', name: 'Imported', tracks: [] });
                expect(mockPlaylistService.create).toHaveBeenCalledWith(
                    expect.not.objectContaining({ id: 'exported-id' })
                );
            });

            it('honours a caller-supplied playlist id on create', async () => {
                await sendMessage('create-playlist', { id: 'X', name: 'P1' });
                expect(mockPlaylistService.create).toHaveBeenCalledWith(
                    expect.objectContaining({ id: 'X', name: 'P1' })
                );
            });

            it('honours a caller-supplied entry id on add-track-to-playlist', async () => {
                await sendMessage('add-track-to-playlist', {
                    playlistId: 'p1',
                    entryId: 'e1',
                    track: { id: 't1', streamUrl: 'url' },
                });
                expect(mockPlaylistService.addTrack).toHaveBeenCalledWith('p1', expect.anything(), 'e1');
            });

            it('adds a bulk tracks[] batch without resolving through the scraper', async () => {
                await sendMessage('add-track-to-playlist', {
                    playlistId: 'p1',
                    tracks: [
                        { entryId: 'e1', track: { id: 't1' } },
                        { entryId: 'e2', track: { id: 't2' } },
                    ],
                });
                expect(mockPlaylistService.addTrack).toHaveBeenCalledTimes(2);
                // The flush path must never hit the network: interleaving is what breaks order.
                expect(mockScraperService.getAlbumDetails).not.toHaveBeenCalled();
            });

            it('uses orderedEntryIds when present and the index pair otherwise', async () => {
                await sendMessage('reorder-playlist-tracks', { playlistId: 'p1', orderedEntryIds: ['e2', 'e1'] });
                expect(mockPlaylistService.setTrackOrder).toHaveBeenCalledWith('p1', ['e2', 'e1']);

                await sendMessage('reorder-playlist-tracks', { playlistId: 'p1', from: 0, to: 1 });
                expect(mockPlaylistService.reorderTracks).toHaveBeenCalledWith('p1', 0, 1);
            });
        });

        it('should handle track/album queueing', async () => {
            mockScraperService.getAlbumDetails.mockResolvedValue({ tracks: [{ id: 't1', streamUrl: 'url' }] });

            await sendMessage('play-track', { bandcampUrl: 'https://artist.bandcamp.com/track/item' });
            expect(mockPlayerService.addToQueue).toHaveBeenCalled();

            await sendMessage('add-album-to-queue', { albumUrl: 'https://artist.bandcamp.com/album/item' });
            expect(mockPlayerService.addTracksToQueue).toHaveBeenCalled();

            await sendMessage('get-album', 'https://artist.bandcamp.com/album/item');
            expect(mockScraperService.getAlbumDetails).toHaveBeenCalledWith('https://artist.bandcamp.com/album/item');
            expect(mockWs.send).toHaveBeenCalledWith(expect.stringContaining('album-details'));
        });

        it('should handle station actions', async () => {
            await sendMessage('play-station', 's1');
            expect(mockPlayerService.playStation).toHaveBeenCalledWith('s1');

            await sendMessage('add-station-to-queue', { station: 's1', playNext: true });
            expect(mockPlayerService.addStationToQueue).toHaveBeenCalledWith('s1', true);

            mockPlayerService.stationToTrack.mockResolvedValue({ id: 't1' });
            await sendMessage('add-station-to-playlist', { station: 's1', playlistId: 'p1' });
            expect(mockPlaylistService.addTrack).toHaveBeenCalled();

            await sendMessage('get-radio-stations');
            expect(mockScraperService.getRadioStations).toHaveBeenCalled();
        });

        it('should handle secondary controls', async () => {
            await sendMessage('play-queue-index', 5);
            expect(mockPlayerService.playIndex).toHaveBeenCalledWith(5);

            await sendMessage('remove-from-queue', 't1');
            expect(mockPlayerService.removeFromQueue).toHaveBeenCalledWith('t1');

            await sendMessage('set-repeat', 'one');
            expect(mockPlayerService.setRepeat).toHaveBeenCalledWith('one');

            await sendMessage('get-state');
            expect(mockWs.send).toHaveBeenCalledWith(expect.stringContaining('state-changed'));

            await sendMessage('get-artists');
            expect(mockDatabase.getArtists).toHaveBeenCalled();
            expect(mockWs.send).toHaveBeenCalledWith(expect.stringContaining('artists-data'));
        });

        it('should log warning for unknown message type', async () => {
            const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => { });
            await sendMessage('unknown-type' as any);
            expect(consoleSpy).toHaveBeenCalledWith('[RemoteService] Ignored an unknown message type.');
            consoleSpy.mockRestore();
        });

        it('should handle broadcast stringify error', async () => {
            const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => { });
            const circularObj: any = {};
            circularObj.self = circularObj;

            remoteService['handleStateChanged'](circularObj);

            expect(consoleSpy).toHaveBeenCalledWith('[RemoteService] Error preparing remote update.');
            consoleSpy.mockRestore();
            (mockPlayerService.getState as any).mockReturnValue({ isPlaying: false, currentTrack: null });
        });

        it('should handle client send error during broadcast', () => {
            const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => { });

            // client.send throws error
            mockWs.send.mockImplementationOnce(() => { throw new Error('Send failed'); });

            // Trigger broadcast
            remoteService['handleStateChanged']({});

            expect(consoleSpy).toHaveBeenCalledWith('[RemoteService] Error sending remote update.');
            consoleSpy.mockRestore();
        });
    });

    describe('Device Management', () => {
        it('should list and disconnect device', async () => {
            await remoteService.start();
            const mockWs = new EventEmitter() as any;
            mockWs.send = vi.fn((_data, cb) => cb && cb());
            mockWs.close = vi.fn();
            mockWs.readyState = 1;

            mockWss.emit('connection', mockWs, { socket: { remoteAddress: '127.0.0.1' }, headers: { 'user-agent': 'Test' } });

            const devices = remoteService.getConnectedDevices();
            expect(devices.length).toBe(1);
            expect(devices[0].ip).toBe('127.0.0.1');

            remoteService.disconnectDevice(devices[0].id);
            expect(mockWs.close).toHaveBeenCalled();
        });
    });

    describe('Safe LAN pairing', () => {
        const connect = async (address = '192.168.1.25') => {
            const ws = new EventEmitter() as any;
            ws.send = vi.fn();
            ws.close = vi.fn();
            ws.terminate = vi.fn();
            ws.readyState = 1;
            mockWss.emit('connection', ws, {
                socket: { remoteAddress: address },
                headers: { host: '192.168.1.10:9999', 'user-agent': 'Test remote' },
            });
            await new Promise(resolve => setTimeout(resolve, 0));
            return ws;
        };

        const sendMessage = async (ws: any, type: string, payload?: any) => {
            ws.emit('message', JSON.stringify({ type, payload }));
            await new Promise(resolve => setTimeout(resolve, 0));
        };

        beforeEach(async () => {
            mockDatabase.getSettings.mockReturnValue({ remoteSecurityMode: 'safe', playlistSyncMode: 'two-way' });
            await remoteService.start();
        });

        it('starts TLS with the local certificate and restricts the pairing certificate route to the LAN host', () => {
            expect(remoteService.getStatus()).toMatchObject({
                securityMode: 'safe',
                url: 'https://192.168.1.10:9999',
                caFingerprint: 'fingerprint',
            });
            expect(https.createServer).toHaveBeenCalledWith(
                expect.objectContaining({ key: 'private-key', cert: 'server-certificate', minVersion: 'TLSv1.2' }),
                expect.any(Function),
            );

            const handler = (https.createServer as any)._lastHandler;
            const deniedResponse = { writeHead: vi.fn(), end: vi.fn() };
            handler({ socket: { remoteAddress: '192.168.1.25' }, url: '/pairing-ca.crt', method: 'GET', headers: { host: 'attacker.example:9999' } }, deniedResponse);
            expect(deniedResponse.writeHead).toHaveBeenCalledWith(403);

            const allowedResponse = { writeHead: vi.fn(), end: vi.fn() };
            handler({ socket: { remoteAddress: '192.168.1.25' }, url: '/pairing-ca.crt', method: 'GET', headers: { host: '192.168.1.10:9999' } }, allowedResponse);
            expect(allowedResponse.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({
                'Content-Type': 'application/x-x509-ca-cert',
                'Cache-Control': 'no-store',
            }));
            expect(allowedResponse.end).toHaveBeenCalledWith('ca-certificate');

            const externalClientResponse = { writeHead: vi.fn(), end: vi.fn() };
            handler({
                socket: { remoteAddress: '8.8.8.8' },
                url: '/pairing-ca.crt',
                method: 'GET',
                headers: { host: '192.168.1.10:9999' },
            }, externalClientResponse);
            expect(externalClientResponse.writeHead).toHaveBeenCalledWith(403);
        });

        it('requires authentication before remote commands can run', async () => {
            const ws = await connect();
            expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: 'authentication-required', payload: null }));

            await sendMessage(ws, 'pause');

            expect(mockPlayerService.pause).not.toHaveBeenCalled();
            expect(remoteService.getStatus().connections).toBe(0);
        });

        it('approves a valid pairing request and persists a hashed token', async () => {
            const invite = remoteService.createPairingInvite();
            const ws = await connect();

            await sendMessage(ws, 'pair', {
                code: invite.code,
                deviceInfo: { platform: 'android', appVersion: '2.0', device: 'Pixel' },
            });

            const request = remoteService.getPairingRequests()[0];
            expect(request).toMatchObject({ name: 'Pixel', platform: 'android', device: 'Pixel', ip: '192.168.1.25' });
            expect(remoteService.approvePairing(request.id)).toBe(true);

            const pairedMessage = ws.send.mock.calls
                .map(([data]: [string]) => JSON.parse(data))
                .find((message: any) => message.type === 'paired');
            expect(pairedMessage.payload).toMatchObject({ deviceId: expect.any(String), caFingerprint: 'fingerprint' });
            expect(pairedMessage.payload.token).toEqual(expect.any(String));
            expect(savedPairings[0]).toMatchObject({ id: pairedMessage.payload.deviceId, name: 'Pixel' });
            expect(savedPairings[0].tokenHash).not.toBe(pairedMessage.payload.token);
            expect(remoteService.getStatus().connections).toBe(1);
        });

        it('authenticates a previously paired client and updates last-connected time', async () => {
            const invite = remoteService.createPairingInvite();
            const firstWs = await connect();
            await sendMessage(firstWs, 'pair', {
                code: invite.code,
                deviceInfo: { platform: 'ios', appVersion: '2.0', device: 'Phone' },
            });
            const requestId = remoteService.getPairingRequests()[0].id;
            remoteService.approvePairing(requestId);
            const pairedMessage = firstWs.send.mock.calls
                .map(([data]: [string]) => JSON.parse(data))
                .find((message: any) => message.type === 'paired');

            const reconnectingWs = await connect();
            await sendMessage(reconnectingWs, 'authenticate', {
                deviceId: pairedMessage.payload.deviceId,
                token: pairedMessage.payload.token,
            });

            expect(mockDatabase.updateRemotePairingLastConnected).toHaveBeenCalledWith(
                pairedMessage.payload.deviceId,
                expect.any(String),
            );
            expect(reconnectingWs.send).toHaveBeenCalledWith(expect.stringContaining('"type":"authenticated"'));
            expect(remoteService.getStatus().connections).toBe(2);
        });

        it('rejects an invalid invite code without creating a pairing request', async () => {
            remoteService.createPairingInvite();
            const ws = await connect();

            await sendMessage(ws, 'pair', { code: 'A'.repeat(24) });

            expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('"type":"pairing-failed"'));
            expect(remoteService.getPairingRequests()).toHaveLength(0);
            expect(savedPairings).toHaveLength(0);
        });
    });

    describe('HTTP Server', () => {
        it('should serve files', async () => {
            await remoteService.start();
            const handler = (http.createServer as any)._lastHandler;
            expect(typeof handler).toBe('function');

            const res = { writeHead: vi.fn().mockReturnThis(), end: vi.fn().mockReturnThis() } as any;

            // Mock fs.readFile for index
            (fs.readFile as any).mockImplementation((_p: string, _opts: any, cb: any) => cb(null, 'html /* ICONS_INJECTION */'));
            handler({ socket: { remoteAddress: '192.168.1.25' }, url: '/', method: 'GET', headers: { host: '192.168.1.10:9999' } }, res);
            expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));

            res.writeHead.mockClear();
            // Mock fs.readFile for static
            (fs.readFile as any).mockImplementation((_p: string, cb: any) => cb(null, 'js'));
            handler({ socket: { remoteAddress: '192.168.1.25' }, url: '/client.js', method: 'GET', headers: { host: '192.168.1.10:9999' } }, res);
            expect(res.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Content-Type': 'application/javascript' }));

            // Not found
            handler({ socket: { remoteAddress: '192.168.1.25' }, url: '/404', method: 'GET', headers: { host: '192.168.1.10:9999' } }, res);
            expect(res.writeHead).toHaveBeenCalledWith(404);
        });

        it('should handle 500 when index.html read fails', async () => {
            await remoteService.start();
            const handler = (http.createServer as any)._lastHandler;
            const res = { writeHead: vi.fn().mockReturnThis(), end: vi.fn().mockReturnThis() } as any;

            // Mock fs.readFile to fail
            (fs.readFile as any).mockImplementationOnce((_p: string, _opts: any, cb: any) => cb(new Error('Test Error')));
            handler({ socket: { remoteAddress: '192.168.1.25' }, url: '/', method: 'GET', headers: { host: '192.168.1.10:9999' } }, res);
            expect(res.writeHead).toHaveBeenCalledWith(500);
            expect(res.end).toHaveBeenCalledWith('Error loading remote interface');
        });

        it('should handle static file read errors', async () => {
            await remoteService.start();
            const handler = (http.createServer as any)._lastHandler;
            const res = { writeHead: vi.fn().mockReturnThis(), end: vi.fn().mockReturnThis() } as any;

            // Mock fs.readFile to fail
            (fs.readFile as any).mockImplementationOnce((_p: string, cb: any) => cb(new Error('Test Error')));
            handler({ socket: { remoteAddress: '192.168.1.25' }, url: '/styles.css', method: 'GET', headers: { host: '192.168.1.10:9999' } }, res);
            expect(res.writeHead).toHaveBeenCalledWith(404);
            expect(res.end).toHaveBeenCalledWith();
        });

        it('should resolve assets path correctly in DEV mode', async () => {
            const originalEnv = process.env.NODE_ENV;
            process.env.NODE_ENV = 'development';
            (fs.existsSync as any).mockImplementation((p: string) => p.includes('src/assets/remote') || p.includes('src\\assets\\remote'));

            await remoteService.start();
            const handler = (http.createServer as any)._lastHandler;
            const res = { writeHead: vi.fn().mockReturnThis(), end: vi.fn().mockReturnThis() } as any;
            (fs.readFile as any).mockImplementation((_p: string, _opts: any, cb: any) => cb(null, 'html'));
            handler({ socket: { remoteAddress: '192.168.1.25' }, url: '/', method: 'GET', headers: { host: '192.168.1.10:9999' } }, res);
            expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));

            process.env.NODE_ENV = originalEnv;
        });

        it('should resolve assets path correctly in PROD mode', async () => {
            const originalEnv = process.env.NODE_ENV;
            process.env.NODE_ENV = 'production';
            (fs.existsSync as any).mockImplementation((p: string) => p.includes('assets') && !p.includes('src'));

            await remoteService.start();
            const handler = (http.createServer as any)._lastHandler;
            const res = { writeHead: vi.fn().mockReturnThis(), end: vi.fn().mockReturnThis() } as any;
            (fs.readFile as any).mockImplementation((_p: string, _opts: any, cb: any) => cb(null, 'html'));
            handler({ socket: { remoteAddress: '192.168.1.25' }, url: '/', method: 'GET', headers: { host: '192.168.1.10:9999' } }, res);
            expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));

            process.env.NODE_ENV = originalEnv;
        });

        it('should fallback to PROD mode path when index.html not found anywhere', async () => {
            const originalEnv = process.env.NODE_ENV;
            process.env.NODE_ENV = 'production';
            (fs.existsSync as any).mockReturnValue(false);

            await remoteService.start();
            const handler = (http.createServer as any)._lastHandler;
            const res = { writeHead: vi.fn().mockReturnThis(), end: vi.fn().mockReturnThis() } as any;
            (fs.readFile as any).mockImplementation((_p: string, _opts: any, cb: any) => cb(null, 'html'));
            handler({ socket: { remoteAddress: '192.168.1.25' }, url: '/', method: 'GET', headers: { host: '192.168.1.10:9999' } }, res);
            expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));

            process.env.NODE_ENV = originalEnv;
        });
    });
});
