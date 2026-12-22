import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import type { RecoveryRecord, RecoveryTarget } from './remote-recovery-model';
import { ipv4Network, isLanIpv4, parseRecoveryRecord } from './remote-recovery-model';

const RECORD_KEY = 'remote_recovery_v1';
const STOP_KEY = 'remote_recovery_stopped_v1';
const LEGACY_RESTORE_KEY = 'remote_recovery_legacy_restore_v1';
const UNSAFE_BINDING_PREFIX = 'remote_recovery_unsafe_v1_';
let writeQueue: Promise<void> = Promise.resolve();
let bindingSequence = 0;

function serializeWrite<T>(operation: () => Promise<T>): Promise<T> {
    const next = writeQueue.then(operation, operation);
    writeQueue = next.then(() => undefined, () => undefined);
    return next;
}

export async function loadRecoveryRecord(): Promise<RecoveryRecord | null> {
    const stopped = await SecureStore.getItemAsync(STOP_KEY);
    const raw = await AsyncStorage.getItem(RECORD_KEY);
    const record = parseRecoveryRecord(raw);
    if (stopped === '1') {
        return { version: 1, intent: 'stopped', target: record?.target || null, reason: null };
    }
    if (stopped === 'blocked') return record?.intent === 'blocked' ? record : { version: 1, intent: 'stopped', target: null, reason: 'Saved recovery state is incomplete.' };
    if (stopped !== null && stopped !== '0') return { version: 1, intent: 'stopped', target: null, reason: 'Saved recovery state is invalid.' };
    if (raw !== null && !record) return { version: 1, intent: 'stopped', target: null, reason: 'Saved recovery state is invalid.' };
    if (!record?.target || record.target.mode !== 'unsafe') return record;
    return { ...record, target: await loadUnsafeTarget(record.target, record, raw) };
}

export async function getStopPersistenceState(): Promise<{ secureStopped: boolean; asyncStopped: boolean }> {
    const [markerResult, recordResult] = await Promise.allSettled([
        SecureStore.getItemAsync(STOP_KEY),
        AsyncStorage.getItem(RECORD_KEY),
    ]);
    return {
        secureStopped: markerResult.status === 'fulfilled' && markerResult.value === '1',
        asyncStopped: recordResult.status === 'fulfilled' && parseRecoveryRecord(recordResult.value)?.intent === 'stopped',
    };
}

export async function loadLegacySafeTarget(host: string): Promise<RecoveryTarget | null> {
    if (!isLanIpv4(host)) return null;
    try {
        if (await SecureStore.getItemAsync(LEGACY_RESTORE_KEY) === '1') return null;
        await SecureStore.setItemAsync(LEGACY_RESTORE_KEY, '1');
        const key = `remote_pairing_${host.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        const raw = await SecureStore.getItemAsync(key);
        if (!raw) return null;
        const credentials: unknown = JSON.parse(raw);
        if (!credentials || typeof credentials !== 'object') return null;
        const values = credentials as Record<string, unknown>;
        if (typeof values.deviceId !== 'string' || !values.deviceId || typeof values.token !== 'string' || !values.token ||
            typeof values.caFingerprint !== 'string' || !/^(?:[a-f\d]{2}:?){32}$/i.test(values.caFingerprint)) return null;
        return { host, port: 9999, mode: 'safe', credentialHost: host, expectedDeviceId: values.deviceId, ssid: null, network: null, prefixLength: null, unsafeBindingRef: null };
    } catch {
        return null;
    }
}

export function saveRecoveryTarget(target: RecoveryTarget): Promise<RecoveryTarget> {
    return serializeWrite(async () => {
        const previous = parseRecoveryRecord(await AsyncStorage.getItem(RECORD_KEY))?.target;
        const persistedTarget = await persistableTarget(target);
        await AsyncStorage.setItem(RECORD_KEY, JSON.stringify({ version: 1, intent: 'enabled', target: persistedTarget, reason: null } satisfies RecoveryRecord));
        await SecureStore.deleteItemAsync(STOP_KEY);
        if (previous?.unsafeBindingRef && previous.unsafeBindingRef !== persistedTarget?.unsafeBindingRef) {
            await SecureStore.deleteItemAsync(`${UNSAFE_BINDING_PREFIX}${previous.unsafeBindingRef}`).catch(() => undefined);
        }
        return { ...target, unsafeBindingRef: persistedTarget.unsafeBindingRef || null };
    });
}

export function stopRecovery(target: RecoveryTarget | null = null): Promise<void> {
    return serializeWrite(async () => {
        let secureStopped = false;
        let asyncStopped = false;
        const previousRaw = await AsyncStorage.getItem(RECORD_KEY).catch(() => null);
        const previous = parseRecoveryRecord(previousRaw)?.target;
        const stoppedTarget = target ? {
            ...target,
            ssid: null,
            network: null,
            prefixLength: null,
            unsafeBindingRef: target.mode === 'unsafe' ? target.unsafeBindingRef || null : null,
        } : null;
        try {
            await SecureStore.setItemAsync(STOP_KEY, '1');
            secureStopped = true;
        } catch {
            secureStopped = false;
        }
        try {
            await AsyncStorage.setItem(RECORD_KEY, JSON.stringify({ version: 1, intent: 'stopped', target: stoppedTarget, reason: null } satisfies RecoveryRecord));
            asyncStopped = true;
        } catch {
            asyncStopped = false;
        }
        if (!secureStopped && !asyncStopped) throw new Error('Disconnect could not be saved. Restarting may restore the previous connection preference.');
        if (!secureStopped) throw new Error('Disconnect is saved for this app session, but could not be verified for restart. Retry saving Disconnect.');
        if (!asyncStopped) throw new Error('Disconnect is saved. Some connection details could not be updated. Retry saving Disconnect.');
        if (!stoppedTarget && previous?.unsafeBindingRef) {
            await SecureStore.deleteItemAsync(`${UNSAFE_BINDING_PREFIX}${previous.unsafeBindingRef}`).catch(() => undefined);
        }
    });
}

export function blockRecovery(target: RecoveryTarget, reason: string): Promise<void> {
    return serializeWrite(async () => {
        let secureBlocked = false;
        let asyncBlocked = false;
        try {
            await SecureStore.setItemAsync(STOP_KEY, 'blocked');
            secureBlocked = true;
        } catch {
            secureBlocked = false;
        }
        try {
            const persistedTarget = await persistableTarget(target);
            await AsyncStorage.setItem(RECORD_KEY, JSON.stringify({ version: 1, intent: 'blocked', target: persistedTarget, reason } satisfies RecoveryRecord));
            asyncBlocked = true;
        } catch {
            asyncBlocked = false;
        }
        if (!secureBlocked && !asyncBlocked) throw new Error('The blocked recovery state could not be saved.');
    });
}

async function loadUnsafeTarget(target: RecoveryTarget, record: RecoveryRecord, expectedRaw: string | null): Promise<RecoveryTarget> {
    if (target.unsafeBindingRef) {
        try {
            const raw = await SecureStore.getItemAsync(`${UNSAFE_BINDING_PREFIX}${target.unsafeBindingRef}`);
            const value: unknown = raw ? JSON.parse(raw) : null;
            if (value && typeof value === 'object') {
                const binding = value as Record<string, unknown>;
                if (typeof binding.ssid === 'string' && binding.ssid.length > 0 && isLanIpv4(binding.network) &&
                    Number.isInteger(binding.prefixLength) && (binding.prefixLength as number) >= 1 && (binding.prefixLength as number) <= 32 &&
                    ipv4Network(binding.network, binding.prefixLength as number) === binding.network) {
                    return { ...target, ssid: binding.ssid, network: binding.network, prefixLength: binding.prefixLength as number };
                }
            }
        } catch {
            return { ...target, ssid: null, network: null, prefixLength: null };
        }
        return { ...target, ssid: null, network: null, prefixLength: null };
    }
    if (!target.ssid || !target.network || target.prefixLength === null) return { ...target, ssid: null, network: null, prefixLength: null };
    const ref = makeBindingRef(target.host);
    const bindingKey = `${UNSAFE_BINDING_PREFIX}${ref}`;
    let migrated = false;
    try {
        await serializeWrite(async () => {
            if (await AsyncStorage.getItem(RECORD_KEY) !== expectedRaw) return;
            await SecureStore.setItemAsync(bindingKey, JSON.stringify({ ssid: target.ssid, network: target.network, prefixLength: target.prefixLength }));
            const nextTarget = stripUnsafeBinding({ ...target, unsafeBindingRef: ref });
            await AsyncStorage.setItem(RECORD_KEY, JSON.stringify({ ...record, target: nextTarget } satisfies RecoveryRecord));
            migrated = true;
        });
        if (!migrated) {
            await SecureStore.deleteItemAsync(bindingKey).catch(() => undefined);
            return { ...target, ssid: null, network: null, prefixLength: null };
        }
        return { ...target, unsafeBindingRef: ref };
    } catch {
        await SecureStore.deleteItemAsync(bindingKey).catch(() => undefined);
        return { ...target, ssid: null, network: null, prefixLength: null };
    }
}

async function persistableTarget(target: RecoveryTarget): Promise<RecoveryTarget> {
    if (target.mode === 'safe') return { ...target, ssid: null, network: null, prefixLength: null, unsafeBindingRef: null };
    if (target.unsafeBindingRef) return stripUnsafeBinding(target);
    if (!target.ssid || !target.network || target.prefixLength === null || !isLanIpv4(target.network) ||
        !Number.isInteger(target.prefixLength) || target.prefixLength < 1 || target.prefixLength > 32 ||
        ipv4Network(target.network, target.prefixLength) !== target.network) {
        throw new Error('Wi-Fi identity is unavailable. Reconnect after allowing network identity access to enable automatic recovery.');
    }
    const ref = makeBindingRef(target.host);
    await SecureStore.setItemAsync(`${UNSAFE_BINDING_PREFIX}${ref}`, JSON.stringify({
        ssid: target.ssid,
        network: target.network,
        prefixLength: target.prefixLength,
    }));
    return stripUnsafeBinding({ ...target, unsafeBindingRef: ref });
}

function stripUnsafeBinding(target: RecoveryTarget): RecoveryTarget {
    return { ...target, ssid: null, network: null, prefixLength: null };
}

function makeBindingRef(host: string): string {
    bindingSequence++;
    return `unsafe_${host.replace(/[^a-zA-Z0-9_-]/g, '_')}_${Date.now().toString(36)}_${bindingSequence.toString(36)}`;
}
