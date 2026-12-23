import { webSocketService } from '../../services/WebSocketService';
import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { PinnedWebSocket } from '../../modules/pinned-websocket';

jest.mock('../../modules/pinned-websocket', () => ({
    PinnedWebSocket: {
        connect: async () => true,
        send: () => true,
        close: () => undefined,
    },
    pinnedWebSocketEmitter: {
        addListener: () => ({ remove: () => undefined }),
    },
}));

// Mock WebSocket class
// Mock WebSocket class
class MockWebSocket {
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    static CONNECTING = 0;
    static onCreated: () => void = () => { };

    url: string;
    readyState: number = MockWebSocket.CONNECTING;
    onopen: () => void = () => { };
    onmessage: (event: any) => void = () => { };
    onclose: (event?: { code: number; reason: string }) => void = () => { };
    onerror: (err: any) => void = () => { };
    send: (data: string) => void = jest.fn();
    close: () => void = jest.fn();

    constructor(url: string) {
        this.url = url;
        MockWebSocket.onCreated();
        setTimeout(() => {
            this.readyState = MockWebSocket.OPEN;
            this.onopen();
        }, 10);
    }
}

describe('WebSocketService', () => {
    let originalWebSocket: any;
    let originalPlatform: string;

    const emptyState = () => ({
        isPlaying: false,
        currentTrack: null,
        currentTime: 0,
        duration: 0,
        volume: 1,
        isMuted: false,
        repeatMode: 'off',
        isShuffled: false,
        queue: { items: [], currentIndex: -1 },
        isCasting: false,
    });

    const connectUnsafe = async (port = 8080, receiveState = true) => {
        await webSocketService.connect('192.168.1.10', { mode: 'unsafe', port });
        jest.advanceTimersByTime(20);
        if (receiveState) {
            const socket = (webSocketService as any).ws as MockWebSocket;
            socket.onmessage({ data: JSON.stringify({ type: 'state-changed', payload: emptyState() }) });
        }
    };

    const flushPromises = async () => {
        for (let index = 0; index < 8; index++) await Promise.resolve();
    };

    beforeEach(async () => {
        await AsyncStorage.clear();
        jest.clearAllMocks();
        originalWebSocket = global.WebSocket;
        originalPlatform = Platform.OS;
        Platform.OS = 'web';
        (global as any).WebSocket = MockWebSocket;
        MockWebSocket.onCreated = () => { };
        (webSocketService as any).listeners = {};
        jest.useFakeTimers();
    });

    afterEach(() => {
        webSocketService.disconnect();
        (global as any).WebSocket = originalWebSocket;
        Platform.OS = originalPlatform as any;
        jest.useRealTimers();
    });

    it('should connect to the correct URL in explicitly selected unsafe mode', async () => {
        const statusSpy = jest.fn();
        webSocketService.on('connection-status', statusSpy);

        await connectUnsafe();

        expect((webSocketService as any).ws.url).toBe('ws://192.168.1.10:8080');
        expect(statusSpy).toHaveBeenCalledWith('connected');
    });

    it('does not report a live session until the desktop state snapshot arrives', async () => {
        const ready = jest.fn();
        webSocketService.on('connection-ready', ready);

        await connectUnsafe(8080, false);

        expect(webSocketService.isConnected()).toBe(false);
        expect(ready).not.toHaveBeenCalled();
        const socket = (webSocketService as any).ws as MockWebSocket;
        socket.onmessage({ data: JSON.stringify({ type: 'state-changed', payload: emptyState() }) });
        expect(webSocketService.isConnected()).toBe(true);
        expect(ready).toHaveBeenCalledWith(expect.objectContaining({ host: '192.168.1.10', mode: 'unsafe' }));
    });

    it('requests a fresh snapshot after a malformed queue and waits for a valid empty queue', async () => {
        const ready = jest.fn();
        webSocketService.on('connection-ready', ready);
        await connectUnsafe(8080, false);
        const socket = (webSocketService as any).ws as MockWebSocket;

        socket.onmessage({ data: JSON.stringify({ type: 'state-changed', payload: { isPlaying: false, currentTime: 0, duration: 0, queue: null } }) });
        expect(webSocketService.isConnected()).toBe(false);
        expect(socket.send).toHaveBeenCalledWith(JSON.stringify({ type: 'get-state' }));
        expect(ready).not.toHaveBeenCalled();

        socket.onmessage({ data: JSON.stringify({ type: 'state-changed', payload: emptyState() }) });
        expect(webSocketService.isConnected()).toBe(true);
        expect(ready).toHaveBeenCalledTimes(1);
    });

    it('connects after the desktop queue finishes and retains its tracks', async () => {
        const status = jest.fn();
        const state = jest.fn();
        webSocketService.on('connection-status', status);
        webSocketService.on('state-changed', state);
        await connectUnsafe(8080, false);
        const socket = (webSocketService as any).ws as MockWebSocket;
        const finishedState = {
            ...emptyState(),
            queue: { items: [{ id: 'item-1', track: { id: 'track-1' } }], currentIndex: 1 },
        };

        socket.onmessage({ data: JSON.stringify({ type: 'state-changed', payload: { ...finishedState, isPlaying: true } }) });
        expect(webSocketService.isConnected()).toBe(false);
        expect(state).not.toHaveBeenCalled();

        socket.onmessage({ data: JSON.stringify({ type: 'state-changed', payload: finishedState }) });
        expect(status).toHaveBeenLastCalledWith('connected');
        expect(state).toHaveBeenCalledWith(finishedState);
    });

    it('connects to a finished desktop queue with an unavailable duration', async () => {
        await connectUnsafe(8080, false);
        const socket = (webSocketService as any).ws as MockWebSocket;
        socket.onmessage({ data: JSON.stringify({ type: 'state-changed', payload: {
            ...emptyState(), duration: null,
            queue: { items: [{ id: 'item-1', track: { id: 'track-1' } }], currentIndex: 1 },
        } }) });
        expect(webSocketService.isConnected()).toBe(true);
    });

    it('buffers capabilities until a usable playback and queue snapshot arrives', async () => {
        const events: string[] = [];
        webSocketService.on('capabilities', () => events.push('capabilities'));
        webSocketService.on('state-changed', () => events.push('state'));
        webSocketService.on('connection-status', (status: string) => { if (status === 'connected') events.push(status); });
        await connectUnsafe(8080, false);
        const socket = (webSocketService as any).ws as MockWebSocket;

        socket.onmessage({ data: JSON.stringify({ type: 'capabilities', payload: { capabilities: ['queue-handoff-v1'] } }) });
        expect(events).toEqual([]);
        socket.onmessage({ data: JSON.stringify({ type: 'state-changed', payload: emptyState() }) });
        expect(events).toEqual(['state', 'connected', 'capabilities']);
    });

    it('can confirm a live desktop snapshot after the app returns to the foreground', async () => {
        await connectUnsafe();
        const wsInstance = (webSocketService as any).ws as MockWebSocket;
        const verified = webSocketService.verifyCurrentState();

        expect(wsInstance.send).toHaveBeenLastCalledWith(JSON.stringify({ type: 'get-state' }));
        wsInstance.onmessage({ data: JSON.stringify({ type: 'state-changed', payload: emptyState() }) });

        await expect(verified).resolves.toBe(true);
    });

    it('reports a silent state check timeout without queuing a command for replay', async () => {
        await connectUnsafe();
        const verified = webSocketService.verifyCurrentState(5000);

        await jest.advanceTimersByTimeAsync(5000);

        await expect(verified).resolves.toBe(false);
    });

    it('probes an unanswered playback command once and never replays it after a timeout', async () => {
        await connectUnsafe();
        const wsInstance = (webSocketService as any).ws as MockWebSocket;
        const status = jest.fn();
        webSocketService.on('connection-status', status);

        webSocketService.send('play');
        await jest.advanceTimersByTimeAsync(2000);
        expect(wsInstance.send).toHaveBeenCalledWith(JSON.stringify({ type: 'play' }));
        expect(wsInstance.send).toHaveBeenCalledWith(JSON.stringify({ type: 'get-state' }));
        await jest.advanceTimersByTimeAsync(3000);

        expect((wsInstance.send as jest.Mock).mock.calls.filter(([data]) => String(data).includes('"type":"play"'))).toHaveLength(1);
        expect(webSocketService.isConnected()).toBe(false);
        expect(status).toHaveBeenCalledWith('disconnected', false);
    });

    it('uses the restored in-app mode when connecting without options', async () => {
        await AsyncStorage.setItem('remote_security_mode', 'unsafe');

        await webSocketService.connect('192.168.1.10');
        jest.advanceTimersByTime(20);

        expect((webSocketService as any).ws.url).toBe('ws://192.168.1.10:9999');
    });

    it('passes the sampled Wi-Fi route to the native recovery transport', async () => {
        const nativeConnect = jest.spyOn(PinnedWebSocket as any, 'connect');
        Platform.OS = 'android';

        await webSocketService.connect('192.168.1.10', {
            mode: 'safe',
            caFingerprint: 'ab'.repeat(32),
            recovery: true,
            networkId: 'wifi-local-only',
        });

        expect(nativeConnect).toHaveBeenCalledWith(
            'wss://192.168.1.10:9999',
            'ab'.repeat(32),
            expect.any(Number),
            'wifi-local-only',
            true,
        );
        nativeConnect.mockRestore();
    });
    it('should send messages when connected', async () => {
        await connectUnsafe();

        // We need to get the instance of the mock websocket to inspect 'send' calls
        // Since it's private in the service, we can't get it directly without casting to any
        const wsInstance = (webSocketService as any).ws;
        expect(wsInstance).toBeDefined();

        webSocketService.send('test-event', { foo: 'bar' });
        expect(wsInstance.send).toHaveBeenCalledWith(JSON.stringify({ type: 'test-event', payload: { foo: 'bar' } }));
    });

    it('should handle incoming messages', async () => {
        await connectUnsafe();

        const handler = jest.fn();
        webSocketService.on('my-event', handler);

        const wsInstance = (webSocketService as any).ws;
        wsInstance.onmessage({ data: JSON.stringify({ type: 'my-event', payload: 'data' }) });

        expect(handler).toHaveBeenCalledWith('data');
    });

    it('should remove listeners correctly', () => {
        const handler = jest.fn();
        const unsubscribe = webSocketService.on('test', handler);

        // Should receive
        (webSocketService as any).emit('test', '1');
        expect(handler).toHaveBeenCalledWith('1');

        unsubscribe();

        // Should not receive
        (webSocketService as any).emit('test', '2');
        expect(handler).toHaveBeenCalledTimes(1);
    });

    it('leaves retry scheduling to the remote recovery service', async () => {
        const createSpy = jest.fn();
        MockWebSocket.onCreated = createSpy;
        await connectUnsafe();

        const wsInstance = (webSocketService as any).ws;

        // Simulate close
        wsInstance.onclose({ code: 1006, reason: 'network failure' });

        jest.advanceTimersByTime(5000);
        expect(createSpy).toHaveBeenCalledTimes(1);
    });

    it('should stop reconnect on explicit disconnect', async () => {
        await connectUnsafe();

        const wsInstance = (webSocketService as any).ws;
        // Simulate close
        wsInstance.onclose({ code: 1006, reason: 'network failure' });

        // Should trigger reconnect loop
        // We disconnect explicitly
        webSocketService.disconnect();

        // Create Spy
        const createSpy = jest.fn();
        MockWebSocket.onCreated = createSpy;

        jest.advanceTimersByTime(10000);
        expect(createSpy).not.toHaveBeenCalled();
    });

    it('should handle disconnect message from server', async () => {
        await connectUnsafe();

        const wsInstance = (webSocketService as any).ws;
        const closeSpy = jest.spyOn(wsInstance, 'close');

        const statusSpy = jest.fn();
        webSocketService.on('connection-status', statusSpy);

        // Simulate receiving disconnect message
        wsInstance.onmessage({ data: JSON.stringify({ type: 'disconnect' }) });

        // Verify socket closed
        expect(closeSpy).toHaveBeenCalled();

        // Verify reconnection is stopped
        const createSpy = jest.fn();
        MockWebSocket.onCreated = createSpy;

        jest.advanceTimersByTime(10000);
        expect(createSpy).not.toHaveBeenCalled();

        expect(statusSpy).toHaveBeenCalledWith('disconnected', true);
    });

    it('rejects remote hosts outside the LAN range', async () => {
        const errorSpy = jest.fn();
        webSocketService.on('connection-error', errorSpy);

        await webSocketService.connect('8.8.8.8', { mode: 'unsafe' });

        expect(errorSpy).toHaveBeenCalledWith('Enter the desktop IPv4 address on your local network.');
        expect((webSocketService as any).ws).toBeNull();
    });

    it('requires a certificate fingerprint before starting a safe connection', async () => {
        const errorSpy = jest.fn();
        webSocketService.on('connection-error', errorSpy);

        await webSocketService.connect('192.168.1.10', { mode: 'safe' });

        expect(errorSpy).toHaveBeenCalledWith('Scan the desktop pairing QR code or enter its certificate fingerprint first.');
        expect((webSocketService as any).ws).toBeNull();
    });

    it('uses WSS and sends a pairing request after the secure handshake begins', async () => {
        await webSocketService.connect('192.168.1.10', {
            mode: 'safe',
            pairingCode: 'A'.repeat(24),
            caFingerprint: 'ab'.repeat(32),
        });
        jest.advanceTimersByTime(20);

        const wsInstance = (webSocketService as any).ws;
        expect(wsInstance.url).toBe(`wss://192.168.1.10:9999`);
        wsInstance.onmessage({ data: JSON.stringify({ type: 'authentication-required' }) });

        expect(wsInstance.send).toHaveBeenCalledWith(expect.stringContaining('"type":"pair"'));
        expect(webSocketService.isConnected()).toBe(false);
    });

    it('stores approved pairing credentials and authenticates the connection', async () => {
        const statusSpy = jest.fn();
        webSocketService.on('connection-status', statusSpy);
        await webSocketService.connect('192.168.1.10', {
            mode: 'safe',
            pairingCode: 'A'.repeat(24),
            caFingerprint: 'ab'.repeat(32),
        });
        jest.advanceTimersByTime(20);

        const wsInstance = (webSocketService as any).ws;
        wsInstance.onmessage({ data: JSON.stringify({ type: 'authentication-required' }) });
        const credentials = {
            deviceId: 'paired-device',
            token: 'pairing-token',
            caFingerprint: 'ab'.repeat(32),
        };
        wsInstance.onmessage({ data: JSON.stringify({ type: 'paired', payload: credentials }) });
        wsInstance.onmessage({ data: JSON.stringify({ type: 'state-changed', payload: emptyState() }) });
        await flushPromises();

        expect(SecureStore.setItemAsync).toHaveBeenCalledWith(
            expect.stringContaining('remote_pairing_192_168_1_10'),
            JSON.stringify(credentials),
        );
        expect(statusSpy).toHaveBeenCalledWith('connected');
        expect(webSocketService.isConnected()).toBe(true);
        expect(wsInstance.send).toHaveBeenCalledWith(expect.stringContaining('"type":"identify"'));
    });

    it.each(['saved', 'failed', 'closed'])('keeps initial pairing messages behind secure storage: %s', async (outcome) => {
        let finishSave!: () => void;
        let failSave!: (error: Error) => void;
        const saving = new Promise<void>((resolve, reject) => {
            finishSave = resolve;
            failSave = reject;
        });
        (SecureStore.getItemAsync as any).mockResolvedValue(null);
        (SecureStore.setItemAsync as any).mockReturnValueOnce(saving);
        const events: string[] = [];
        const statusSpy = jest.fn((status: string) => events.push(status));
        webSocketService.on('connection-status', statusSpy);
        for (const type of ['capabilities', 'state-changed', 'queue-handoff-status']) {
            webSocketService.on(type, () => events.push(type));
        }
        await webSocketService.connect('192.168.1.10', {
            mode: 'safe', pairingCode: 'A'.repeat(24), caFingerprint: 'ab'.repeat(32),
        });
        jest.advanceTimersByTime(20);
        const ws = (webSocketService as any).ws;
        ws.onmessage({ data: JSON.stringify({ type: 'paired', payload: {
            deviceId: 'paired-device', token: 'token', caFingerprint: 'ab'.repeat(32),
        } }) });
        for (const type of ['capabilities', 'state-changed', 'queue-handoff-status']) {
            ws.onmessage({ data: JSON.stringify({ type, payload: type === 'state-changed' ? emptyState() : {} }) });
        }
        expect(events).toEqual(['connecting']);
        expect(webSocketService.isConnected()).toBe(false);
        if (outcome === 'closed') webSocketService.disconnect();
        if (outcome === 'failed') failSave(new Error('Storage unavailable'));
        else finishSave();
        await saving.catch(() => undefined);
        await flushPromises();
        if (outcome === 'saved') {
            expect(events).toEqual(['connecting', 'connecting', 'state-changed', 'connected', 'capabilities', 'queue-handoff-status']);
            expect(webSocketService.isConnected()).toBe(true);
        } else {
            expect(statusSpy).not.toHaveBeenCalledWith('connected');
            expect(events).not.toContain('capabilities');
            expect(webSocketService.isConnected()).toBe(false);
        }
    });

    it('authenticates with credentials saved from a previous pairing', async () => {
        const credentials = {
            deviceId: 'paired-device',
            token: 'pairing-token',
            caFingerprint: 'ab'.repeat(32),
        };
        (SecureStore.getItemAsync as any).mockResolvedValue(JSON.stringify(credentials));

        await webSocketService.connect('192.168.1.10', { mode: 'safe' });
        jest.advanceTimersByTime(20);
        const wsInstance = (webSocketService as any).ws;
        wsInstance.onmessage({ data: JSON.stringify({ type: 'authentication-required' }) });

        expect(wsInstance.send).toHaveBeenCalledWith(JSON.stringify({
            type: 'authenticate',
            payload: { deviceId: credentials.deviceId, token: credentials.token },
        }));
        expect(wsInstance.url).toBe('wss://192.168.1.10:9999');
    });

    it('never reads Safe pairing credentials during an Unsafe connection', async () => {
        await connectUnsafe();

        expect(SecureStore.getItemAsync).not.toHaveBeenCalledWith('remote_pairing_192_168_1_10');
        const wsInstance = (webSocketService as any).ws as MockWebSocket;
        wsInstance.onmessage({ data: JSON.stringify({ type: 'authentication-required' }) });
        expect(wsInstance.send).not.toHaveBeenCalledWith(expect.stringContaining('pairing-token'));
    });

    it('does not use or delete credentials with a different pin or expected device identity', async () => {
        const credentials = { deviceId: 'device-a', token: 'token-a', caFingerprint: 'ab'.repeat(32) };
        (SecureStore.getItemAsync as any).mockResolvedValue(JSON.stringify(credentials));

        await webSocketService.connect('192.168.1.10', {
            mode: 'safe',
            caFingerprint: 'cd'.repeat(32),
            expectedDeviceId: 'device-b',
        });
        jest.advanceTimersByTime(20);
        const wsInstance = (webSocketService as any).ws as MockWebSocket;
        wsInstance.onmessage({ data: JSON.stringify({ type: 'authentication-required' }) });

        expect(wsInstance.send).not.toHaveBeenCalledWith(expect.stringContaining('authenticate'));
        expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
        expect(webSocketService.isConnected()).toBe(false);
    });

    it('does not persist a pairing response from a different pinned desktop identity', async () => {
        await webSocketService.connect('192.168.1.10', {
            mode: 'safe',
            pairingCode: 'A'.repeat(24),
            caFingerprint: 'ab'.repeat(32),
            expectedDeviceId: 'device-a',
        });
        jest.advanceTimersByTime(20);
        const wsInstance = (webSocketService as any).ws as MockWebSocket;
        wsInstance.onmessage({ data: JSON.stringify({
            type: 'paired',
            payload: { deviceId: 'device-b', token: 'token-b', caFingerprint: 'ab'.repeat(32) },
        }) });

        expect(SecureStore.setItemAsync).not.toHaveBeenCalled();
        expect(webSocketService.isConnected()).toBe(false);
    });

    it('writes and revokes credentials only under the current Safe target reference', async () => {
        const credentials = { deviceId: 'device-a', token: 'token-a', caFingerprint: 'ab'.repeat(32) };
        (SecureStore.getItemAsync as any).mockResolvedValue(JSON.stringify(credentials));
        await webSocketService.connect('192.168.1.20', {
            mode: 'safe',
            caFingerprint: credentials.caFingerprint,
            credentialHost: '192.168.1.10',
            expectedDeviceId: credentials.deviceId,
        });
        expect((webSocketService as any).credentials).toEqual(credentials);
        jest.advanceTimersByTime(20);
        const wsInstance = (webSocketService as any).ws as MockWebSocket;
        wsInstance.onmessage({ data: JSON.stringify({ type: 'authentication-required' }) });
        wsInstance.onmessage({ data: JSON.stringify({ type: 'authenticated', payload: { deviceId: credentials.deviceId } }) });
        wsInstance.onclose({ code: 4001, reason: 'revoked' });
        expect((webSocketService as any).isExplicitlyClosed).toBe(true);
        await flushPromises();

        expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith('remote_pairing_192_168_1_10');
        expect(SecureStore.deleteItemAsync).not.toHaveBeenCalledWith('remote_pairing_192_168_1_20');
    });

    it('ignores callbacks from an older attempt after a manual replacement', async () => {
        await connectUnsafe();
        const oldSocket = (webSocketService as any).ws as MockWebSocket;
        const status = jest.fn();
        webSocketService.on('connection-status', status);
        await webSocketService.connect('192.168.1.11', { mode: 'unsafe' });

        oldSocket.onmessage({ data: JSON.stringify({ type: 'state-changed', payload: {} }) });
        oldSocket.onclose({ code: 1006, reason: 'late close' });
        expect(status).not.toHaveBeenCalledWith('connected');
        expect((webSocketService as any).host).toBe('192.168.1.11');
    });
});
