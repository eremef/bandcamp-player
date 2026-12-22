import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { RemoteRecoveryService } from '../../services/remote-recovery';
import * as environment from '../../services/remote-environment';
import { webSocketService } from '../../services/WebSocketService';
import type { RemoteConnectionOptions } from '../../services/WebSocketService';
import { RemoteNetwork } from '../../modules/remote-network';

jest.mock('../../modules/remote-network', () => ({
    RemoteNetwork: {
        addListener: jest.fn(),
        startBrowse: jest.fn(),
        cancelBrowse: jest.fn(),
    },
}));

const target = {
    host: '192.168.10.12',
    port: 9999,
    mode: 'safe' as const,
    credentialHost: '192.168.10.12',
    expectedDeviceId: 'phone-id',
    ssid: null,
    network: null,
    prefixLength: null,
};

const wifi = {
    connected: true,
    transport: 'wifi' as const,
    ssid: 'Home',
    ipv4: '192.168.10.20',
    prefixLength: 24,
    networkId: 'wifi-1',
};

const remoteNetwork = RemoteNetwork as unknown as {
    addListener: jest.Mock;
    startBrowse: jest.Mock;
    cancelBrowse: jest.Mock;
};
const remoteNetworkListeners: Record<string, Set<(event: any) => void>> = {
    linkChanged: new Set(),
    serviceFound: new Set(),
    browseFinished: new Set(),
};

const emitRemoteNetwork = (event: string, payload: any): void => {
    remoteNetworkListeners[event]?.forEach(listener => listener(payload));
};

describe('remote recovery controller', () => {
    let controller: RemoteRecoveryService;

    beforeEach(async () => {
        jest.useFakeTimers();
        jest.clearAllMocks();
        await AsyncStorage.clear();
        jest.mocked(SecureStore.getItemAsync).mockResolvedValue(null);
        jest.mocked(SecureStore.setItemAsync).mockResolvedValue(undefined);
        jest.mocked(SecureStore.deleteItemAsync).mockResolvedValue(undefined);
        jest.spyOn(environment, 'sampleRemoteNetwork').mockResolvedValue(wifi);
        Object.values(remoteNetworkListeners).forEach(listeners => listeners.clear());
        remoteNetwork.addListener.mockImplementation((event: unknown, listener: unknown) => {
            const eventName = String(event);
            const listenerFunction = listener as (event: any) => void;
            remoteNetworkListeners[eventName].add(listenerFunction);
            return { remove: () => { remoteNetworkListeners[eventName].delete(listenerFunction); } };
        });
        remoteNetwork.startBrowse.mockReset();
        remoteNetwork.cancelBrowse.mockReset();
        await AsyncStorage.setItem('remote_recovery_v1', JSON.stringify({ version: 1, intent: 'enabled', target, reason: null }));
        controller = new RemoteRecoveryService();
    });

    afterEach(() => {
        controller.stop();
        webSocketService.disconnect();
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    it('retries temporary connection loss with the specified initial delay', async () => {
        const connect = jest.fn(async (_host: string, _options: RemoteConnectionOptions) => undefined);
        controller.start(connect);
        const statuses: string[] = [];
        controller.subscribe(status => statuses.push(status));
        await controller.initialize();
        expect(connect).toHaveBeenCalledTimes(1);

        (webSocketService as any).emit('connection-failed', { kind: 'transient', message: 'Temporary loss' });
        await Promise.resolve();
        expect(statuses[statuses.length - 1]).toBe('waiting');
        expect((controller as any).retryTimer).not.toBeNull();
        await jest.advanceTimersByTimeAsync(1999);
        expect(connect).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(1);
        expect((controller as any).retryTimer).toBeNull();
        expect(connect).toHaveBeenCalledTimes(2);
        expect(connect).toHaveBeenLastCalledWith(target.host, expect.objectContaining({ recovery: true, mode: 'safe' }));
    });

    it('keeps the ordinary retry deadline when a foreground cooldown would delay it', async () => {
        const connect = jest.fn(async (_host: string, _options: RemoteConnectionOptions) => undefined);
        controller.start(connect);
        await controller.initialize();
        const now = (controller as any).now();
        (webSocketService as any).emit('connection-failed', { kind: 'transient', message: 'Temporary loss' });
        await Promise.resolve();
        await jest.advanceTimersByTimeAsync(1000);

        await (controller as any).onForeground();
        expect((controller as any).retryDueAt).toBe(now + 2000);
        await jest.advanceTimersByTimeAsync(1000);

        expect(connect).toHaveBeenCalledTimes(2);
    });

    it('runs the due retry and candidate verification inside one fifteen-second search window', async () => {
        const connect = jest.fn(async (_host: string, _options: RemoteConnectionOptions) => {
            if (connect.mock.calls.length === 1) {
                (webSocketService as any).emit('connection-failed', { kind: 'transient', message: 'Temporary loss' });
            }
        });
        controller.start(connect);
        await controller.initialize();
        const now = (controller as any).now();
        (controller as any).nextSearchAtElapsed = (controller as any).getEligibleFailureElapsed();
        (controller as any).retryDueAt = now + 8000;
        const generation = (controller as any).generation;

        const search = (controller as any).runDiscovery(generation) as Promise<void>;
        for (let index = 0; index < 8; index++) await Promise.resolve();
        expect(remoteNetwork.startBrowse).toHaveBeenCalledTimes(1);
        const browseId = remoteNetwork.startBrowse.mock.calls[0][0];
        for (const host of ['192.168.10.16', '192.168.10.13', '192.168.10.15', '192.168.10.14']) {
            emitRemoteNetwork('serviceFound', { browseId, host, port: 9999, networkId: wifi.networkId });
        }
        emitRemoteNetwork('serviceFound', { browseId, host: '192.168.10.17', port: 9999, networkId: 'other-wifi' });
        emitRemoteNetwork('serviceFound', { browseId, host: target.host, port: target.port, networkId: wifi.networkId });

        await jest.advanceTimersByTimeAsync(15000);
        await search;

        const attemptedHosts = connect.mock.calls.map(([host]) => host);
        expect(attemptedHosts).toEqual([
            target.host,
            target.host,
            '192.168.10.13',
            '192.168.10.14',
            '192.168.10.15',
        ]);
        expect((controller as any).searchId).toBeNull();
        expect((controller as any).candidateCursor).toBe(3);
    });

    it('never schedules Safe service browsing for an Unsafe target', async () => {
        const connect = jest.fn(async (_host: string, _options: RemoteConnectionOptions) => undefined);
        controller.start(connect);
        await controller.initialize();
        (controller as any).target = {
            ...target,
            mode: 'unsafe',
            ssid: 'Home',
            network: '192.168.10.0',
            prefixLength: 24,
        };
        (controller as any).record = { version: 1, intent: 'enabled', target: (controller as any).target, reason: null };

        (controller as any).scheduleDiscovery(0);
        await jest.advanceTimersByTimeAsync(0);

        expect((controller as any).discoveryTimer).toBeNull();
        expect(remoteNetwork.startBrowse).not.toHaveBeenCalled();
    });

    it('keeps the instantaneous retry budget to ten attempts across ten minutes', async () => {
        const connect = jest.fn(async (_host: string, _options: RemoteConnectionOptions) => undefined);
        controller.start(connect);
        await controller.initialize();
        const delays = [2000, 5000, 15000, 30000, 60000, 120000, 120000, 120000, 120000];

        for (const delay of delays) {
            (webSocketService as any).emit('connection-failed', { kind: 'transient', message: 'Temporary loss' });
            await Promise.resolve();
            await jest.advanceTimersByTimeAsync(delay);
        }

        expect(connect).toHaveBeenCalledTimes(10);
        await jest.advanceTimersByTimeAsync(8000);
        expect(connect).toHaveBeenCalledTimes(10);
    });

    it('keeps explicit Disconnect in force after network and retry events', async () => {
        const connect = jest.fn(async () => undefined);
        controller.start(connect);
        await controller.initialize();
        await controller.disconnectRemote();

        (webSocketService as any).emit('connection-failed', { kind: 'transient', message: 'Late failure' });
        await jest.advanceTimersByTimeAsync(600000);

        expect(connect).toHaveBeenCalledTimes(1);
        expect((await AsyncStorage.getItem('remote_recovery_v1'))).toContain('"intent":"stopped"');
    });

    it('repairs a partial stop write on foreground return', async () => {
        const connect = jest.fn(async (_host: string, _options: RemoteConnectionOptions) => undefined);
        controller.start(connect);
        await controller.initialize();
        jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('preference write failed'));

        await expect(controller.disconnectRemote()).rejects.toThrow('could not be updated');
        expect(controller.getSnapshot().stopPersistenceNeedsRepair).toBe(true);

        await (controller as any).onForeground();

        expect(controller.getSnapshot().stopPersistenceNeedsRepair).toBe(false);
        expect((await AsyncStorage.getItem('remote_recovery_v1'))).toContain('"intent":"stopped"');
        expect(connect).toHaveBeenCalledTimes(1);
    });

    it('restores the prior recovery target when a manual selection fails', async () => {
        const connect = jest.fn(async (_host: string, _options: RemoteConnectionOptions) => undefined);
        controller.start(connect);
        await controller.initialize();
        await controller.manualStarted('192.168.10.30', { mode: 'safe' });

        (webSocketService as any).emit('connection-failed', { kind: 'transient', message: 'Selected desktop is unavailable' });
        await jest.advanceTimersByTimeAsync(2000);

        expect(connect).toHaveBeenCalledTimes(2);
        expect(connect).toHaveBeenLastCalledWith(target.host, expect.objectContaining({ recovery: true }));
    });

    it('resamples the exact Wi-Fi identity after a successful manual Unsafe connection', async () => {
        const connect = jest.fn(async (_host: string, _options: RemoteConnectionOptions) => undefined);
        controller.start(connect);
        await controller.initialize();
        await controller.manualStarted('192.168.10.30', { mode: 'unsafe' });

        (webSocketService as any).emit('connection-ready', {
            host: '192.168.10.30',
            mode: 'unsafe',
            deviceId: 'phone-id',
        });
        for (let index = 0; index < 8; index++) await Promise.resolve();

        expect((controller as any).target).toMatchObject({
            host: '192.168.10.30',
            mode: 'unsafe',
            ssid: 'Home',
            network: '192.168.10.0',
            prefixLength: 24,
        });
    });

    it('ignores a delayed ready event for the previous target during manual selection', async () => {
        const connect = jest.fn(async (_host: string, _options: RemoteConnectionOptions) => undefined);
        controller.start(connect);
        await controller.initialize();
        await controller.manualStarted('192.168.10.30', { mode: 'safe' });

        (webSocketService as any).emit('connection-ready', {
            host: target.host,
            mode: 'safe',
            deviceId: target.expectedDeviceId,
        });
        await Promise.resolve();

        expect(controller.getSnapshot().targetHost).toBe(target.host);
        expect(controller.getSnapshot().status).toBe('connecting');
        expect(connect).toHaveBeenCalledTimes(1);
    });

    it('cancels a recovery socket and suppresses its disconnect during a manual scan', async () => {
        const connect = jest.fn(async (_host: string, _options: RemoteConnectionOptions) => undefined);
        controller.start(connect);
        await controller.initialize();

        controller.beginManualSelection();
        (webSocketService as any).emit('connection-failed', { kind: 'transient', message: 'late recovery error' });
        await jest.advanceTimersByTimeAsync(600000);

        expect(controller.getSnapshot().status).not.toBe('waiting');
        expect(connect).toHaveBeenCalledTimes(1);
        controller.cancelManualSelection();
    });

    it('keeps a responsive desktop session when the network snapshot changes', async () => {
        const connect = jest.fn(async (_host: string, _options: RemoteConnectionOptions) => undefined);
        controller.start(connect);
        await controller.initialize();
        (webSocketService as any).activeAttemptId = 99;
        (webSocketService as any).isAuthenticated = true;
        (webSocketService as any).hasFreshState = true;

        const check = (controller as any).onNetworkChange({ ...wifi, ipv4: '192.168.10.21' });
        (webSocketService as any).emit('state-changed', { currentTrack: null });
        await check;

        expect(connect).toHaveBeenCalledTimes(1);
        expect(webSocketService.isConnected()).toBe(true);
    });

    it('stops background retries and searches when the Remote playback hint expires', async () => {
        const connect = jest.fn(async (_host: string, _options: RemoteConnectionOptions) => undefined);
        controller.start(connect);
        await controller.initialize();
        controller.updatePlayback('remote', true);
        (controller as any).appBackgrounded = true;
        (webSocketService as any).emit('connection-status', 'disconnected', false);

        expect((controller as any).remoteLostAt).toBe((controller as any).now());
        expect((controller as any).remoteExpiryTimer).not.toBeNull();
        await jest.advanceTimersByTimeAsync(600000);

        const attemptsAfterExpiry = connect.mock.calls.length;
        expect((controller as any).remoteExpiryTimer).toBeNull();
        expect((controller as any).retryTimer).toBeNull();
        expect((controller as any).discoveryTimer).toBeNull();
        expect((controller as any).connecting).toBe(false);

        await jest.advanceTimersByTimeAsync(600000);
        expect(connect).toHaveBeenCalledTimes(attemptsAfterExpiry);
    });

    it('stops recovery when the saved desktop is forgotten', async () => {
        const connect = jest.fn(async (_host: string, _options: RemoteConnectionOptions) => undefined);
        controller.start(connect);
        await controller.initialize();
        await controller.forgetTarget(target.host);

        await jest.advanceTimersByTimeAsync(600000);

        expect(connect).toHaveBeenCalledTimes(1);
        expect((await AsyncStorage.getItem('remote_recovery_v1'))).toContain('"intent":"stopped"');
    });
});
