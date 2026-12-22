import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { loadLegacySafeTarget, loadRecoveryRecord, saveRecoveryTarget, stopRecovery } from '../../services/remote-recovery-storage';

describe('remote recovery stop persistence', () => {
    beforeEach(async () => {
        await AsyncStorage.clear();
        jest.clearAllMocks();
        jest.mocked(SecureStore.getItemAsync).mockResolvedValue(null);
        jest.mocked(SecureStore.setItemAsync).mockResolvedValue(undefined);
        jest.mocked(SecureStore.deleteItemAsync).mockResolvedValue(undefined);
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('saves an independent stop marker and stopped preference', async () => {
        await AsyncStorage.setItem('remote_recovery_v1', JSON.stringify({
            version: 1,
            intent: 'enabled',
            target: { host: '192.168.1.4', port: 9999, mode: 'safe', credentialHost: '192.168.1.4', expectedDeviceId: null, ssid: null, network: null, prefixLength: null },
            reason: null,
        }));

        await stopRecovery();

        expect(SecureStore.setItemAsync).toHaveBeenCalledWith('remote_recovery_stopped_v1', '1');
        expect((await loadRecoveryRecord())?.intent).toBe('stopped');
    });

    it('keeps recovery stopped when the secure marker write fails but the preference write succeeds', async () => {
        jest.mocked(SecureStore.setItemAsync).mockRejectedValue(new Error('secure store unavailable'));

        await expect(stopRecovery()).rejects.toThrow('could not be verified for restart');
        expect((await loadRecoveryRecord())?.intent).toBe('stopped');
    });

    it('reports the restart risk when neither stop write succeeds', async () => {
        jest.mocked(SecureStore.setItemAsync).mockRejectedValue(new Error('secure store unavailable'));
        jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('storage unavailable'));

        await expect(stopRecovery()).rejects.toThrow('Restarting may restore');
    });

    it('still writes the secure stop marker when reading the preference fails', async () => {
        jest.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('storage read unavailable'));

        await stopRecovery();

        expect(SecureStore.setItemAsync).toHaveBeenCalledWith('remote_recovery_stopped_v1', '1');
        expect(AsyncStorage.setItem).toHaveBeenCalledWith('remote_recovery_v1', expect.stringContaining('"intent":"stopped"'));
    });

    it('keeps the secure stop marker authoritative when the preference write fails', async () => {
        await AsyncStorage.setItem('remote_recovery_v1', JSON.stringify({
            version: 1,
            intent: 'enabled',
            target: { host: '192.168.1.4', port: 9999, mode: 'safe', credentialHost: '192.168.1.4', expectedDeviceId: null, ssid: null, network: null, prefixLength: null },
            reason: null,
        }));
        jest.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('storage unavailable'));

        await expect(stopRecovery()).rejects.toThrow('connection details could not be updated');
        expect(SecureStore.setItemAsync).toHaveBeenCalledWith('remote_recovery_stopped_v1', '1');
        jest.mocked(SecureStore.getItemAsync).mockResolvedValueOnce('1');
        expect((await loadRecoveryRecord())?.intent).toBe('stopped');
    });

    it('stores the exact Unsafe binding only in SecureStore and reuses it on automatic recovery', async () => {
        const target = {
            host: '192.168.1.4',
            port: 9999,
            mode: 'unsafe' as const,
            credentialHost: '192.168.1.4',
            expectedDeviceId: null,
            ssid: ' Home WiFi ',
            network: '192.168.1.0',
            prefixLength: 24,
        };

        const saved = await saveRecoveryTarget(target);
        const raw = await AsyncStorage.getItem('remote_recovery_v1');
        const record = JSON.parse(raw!);
        const bindingKey = `remote_recovery_unsafe_v1_${saved.unsafeBindingRef}`;

        expect(record.target.ssid).toBeNull();
        expect(record.target.network).toBeNull();
        expect(record.target.prefixLength).toBeNull();
        expect(raw).not.toContain(' Home WiFi ');
        expect(SecureStore.setItemAsync).toHaveBeenCalledWith(bindingKey, JSON.stringify({
            ssid: ' Home WiFi ',
            network: '192.168.1.0',
            prefixLength: 24,
        }));

        const bindingWriteCount = (SecureStore.setItemAsync as jest.Mock).mock.calls.length;
        await saveRecoveryTarget({ ...saved, ssid: target.ssid, network: target.network, prefixLength: target.prefixLength });
        expect((SecureStore.setItemAsync as jest.Mock).mock.calls).toHaveLength(bindingWriteCount);

        jest.mocked(SecureStore.getItemAsync).mockImplementation(async key => {
            if (key === bindingKey) return JSON.stringify({ ssid: target.ssid, network: target.network, prefixLength: target.prefixLength });
            return null;
        });
        expect((await loadRecoveryRecord())?.target).toMatchObject({ ssid: target.ssid, network: target.network, prefixLength: 24 });
    });

    it('requires a valid Safe legacy credential before restoring a one-time target', async () => {
        jest.mocked(SecureStore.getItemAsync)
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce(JSON.stringify({ deviceId: 'device-a', token: 'token-a', caFingerprint: 'bad' }));

        await expect(loadLegacySafeTarget('192.168.1.4')).resolves.toBeNull();
        expect(SecureStore.setItemAsync).toHaveBeenCalledWith('remote_recovery_legacy_restore_v1', '1');
    });

    it('does not enable Unsafe recovery when a manual session has no valid network identity', async () => {
        await expect(saveRecoveryTarget({
            host: '192.168.1.4',
            port: 9999,
            mode: 'unsafe',
            credentialHost: '192.168.1.4',
            expectedDeviceId: null,
            ssid: null,
            network: null,
            prefixLength: null,
        })).rejects.toThrow('Wi-Fi identity is unavailable');
        expect(AsyncStorage.setItem).not.toHaveBeenCalledWith('remote_recovery_v1', expect.any(String));
    });
});
