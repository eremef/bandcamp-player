import * as SecureStore from 'expo-secure-store';
import * as Device from 'expo-device';
import { Platform } from 'react-native';
import Constants from 'expo-constants';
import { PinnedWebSocket, pinnedWebSocketEmitter } from '../modules/pinned-websocket';
import { loadRemoteSecurityMode, saveRemoteSecurityMode } from './remote-security-mode';
import type { RemoteSecurityMode } from './remote-security-mode';

type MessageHandler = (...args: any[]) => void;

interface PairingCredentials {
    deviceId: string;
    token: string;
    caFingerprint: string;
}

interface PendingStateCheck {
    attemptId: number;
    timer: ReturnType<typeof setTimeout>;
    unsubscribe: () => void;
    finish: (received: boolean) => void;
}

export interface RemoteConnectionOptions {
    mode?: RemoteSecurityMode;
    pairingCode?: string;
    caFingerprint?: string;
    port?: number;
    recovery?: boolean;
    credentialHost?: string;
    expectedDeviceId?: string;
    networkId?: string;
}

const getCredentialKey = (host: string) => `remote_pairing_${host.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
const STATEFUL_CONTROL_TYPES = new Set(['play', 'pause', 'next', 'previous', 'seek', 'toggle-shuffle', 'set-repeat']);

class WebSocketService {
    private ws: WebSocket | null = null;
    private url: string | null = null;
    private host: string | null = null;
    private mode: RemoteSecurityMode = 'safe';
    private pairingCode: string | null = null;
    private caFingerprint: string | null = null;
    private credentials: PairingCredentials | null = null;
    private listeners: Record<string, MessageHandler[]> = {};
    private isExplicitlyClosed = false;
    private socketOpen = false;
    private isAuthenticated = false;
    private hasFreshState = false;
    private expectedDeviceId: string | null = null;
    private authenticatedDeviceId: string | null = null;
    private credentialHost: string | null = null;
    private connectionGeneration = 0;
    private capabilities = new Set<string>();
    private pendingInitialMessages = new Map<string, unknown>();
    private initialStateRequestedAttemptId: number | null = null;
    private pendingPairing: Map<string, unknown> | null = null;
    private nativeSubscriptions: Array<{ remove: () => void }> = [];
    private activeAttemptId: number | null = null;
    private pendingStateChecks = new Set<PendingStateCheck>();
    private revokedAttemptId: number | null = null;
    private credentialWriteQueue: Promise<void> = Promise.resolve();
    private controlProbeTimer: ReturnType<typeof setTimeout> | null = null;

    constructor() {
        if (pinnedWebSocketEmitter) {
            this.nativeSubscriptions = [
                pinnedWebSocketEmitter.addListener('onOpen', event => this.handleOpen(event.attemptId)),
                pinnedWebSocketEmitter.addListener('onMessage', event => this.handleRawMessage(event.data, event.attemptId)),
                pinnedWebSocketEmitter.addListener('onClose', event => this.handleClose(event.code, event.reason, event.attemptId)),
                pinnedWebSocketEmitter.addListener('onError', event => this.handleError(event.message, event.kind, event.attemptId)),
            ];
        }
    }

    async connect(host: string, optionsOrPort: RemoteConnectionOptions | number = {}): Promise<void> {
        this.closeSocket();
        const generation = this.connectionGeneration;
        this.isExplicitlyClosed = true;
        const normalizedHost = host.replace(/^https?:\/\//i, '').replace(/\/$/, '').trim();
        if (!isLanRemoteHost(normalizedHost)) {
            this.failClosed('Enter the desktop IPv4 address on your local network.');
            return;
        }
        const options = typeof optionsOrPort === 'number' ? { port: optionsOrPort } : optionsOrPort;
        const mode = options.mode ?? await loadRemoteSecurityMode();
        if (generation !== this.connectionGeneration) return;
        this.host = normalizedHost;
        this.credentialHost = options.credentialHost || normalizedHost;
        this.expectedDeviceId = options.expectedDeviceId || null;
        this.authenticatedDeviceId = null;
        this.hasFreshState = false;
        this.pendingInitialMessages.clear();
        this.initialStateRequestedAttemptId = null;
        this.mode = mode;
        await saveRemoteSecurityMode(this.mode);
        if (generation !== this.connectionGeneration) return;
        this.pairingCode = options.pairingCode?.trim() || null;
        this.caFingerprint = options.caFingerprint ? normalizeFingerprint(options.caFingerprint) : null;
        this.isAuthenticated = false;
        this.socketOpen = false;

        this.credentials = null;
        if (this.mode === 'safe') {
            try {
                const serializedCredentials = await SecureStore.getItemAsync(getCredentialKey(this.credentialHost));
                if (generation !== this.connectionGeneration) return;
                const stored = parsePairingCredentials(serializedCredentials);
                if (stored && (!this.caFingerprint || normalizeFingerprint(stored.caFingerprint) === this.caFingerprint) &&
                    (!this.expectedDeviceId || stored.deviceId === this.expectedDeviceId)) {
                    this.credentials = stored;
                    this.expectedDeviceId ||= stored.deviceId;
                    this.caFingerprint ||= normalizeFingerprint(stored.caFingerprint);
                }
            } catch {
                this.credentials = null;
            }
        }
        if (generation !== this.connectionGeneration) return;

        if (this.mode === 'safe' && !this.caFingerprint) {
            this.failClosed('Scan the desktop pairing QR code or enter its certificate fingerprint first.');
            return;
        }

        const port = options.port ?? 9999;
        const protocol = this.mode === 'safe' ? 'wss' : 'ws';
        this.url = `${protocol}://${normalizedHost}:${port}`;
        this.isExplicitlyClosed = false;
        this.activeAttemptId = generation;
        this.openSocket(generation, options);
    }

    private openSocket(attemptId: number, options: RemoteConnectionOptions): void {
        if (!this.url) return;
        if (this.activeAttemptId !== attemptId) return;

        if (Platform.OS !== 'web') {
            if (!PinnedWebSocket || !pinnedWebSocketEmitter) {
                this.failClosed('The secure mobile transport is missing. Update or reinstall the mobile app.');
                return;
            }
            void PinnedWebSocket.connect(
                this.url,
                this.mode === 'safe' ? this.caFingerprint : null,
                attemptId,
                options.networkId || null,
                options.recovery === true,
            ).catch((error: unknown) => {
                if (this.activeAttemptId !== attemptId) return;
                this.failClosed(error instanceof Error ? error.message : 'Could not connect securely.');
            });
            return;
        }

        if (this.mode === 'safe' && !this.caFingerprint) {
            this.failClosed('Pair this browser with the desktop before connecting.');
            return;
        }
        const socket = new WebSocket(this.url);
        this.ws = socket;
        socket.onopen = () => {
            if (this.ws !== socket || this.activeAttemptId !== attemptId) return;
            this.handleOpen(attemptId);
        };
        socket.onmessage = (event) => {
            if (this.ws === socket && this.activeAttemptId === attemptId) this.handleRawMessage(String(event.data), attemptId);
        };
        socket.onclose = (event) => {
            if (this.ws === socket && this.activeAttemptId === attemptId) this.handleClose(event.code, event.reason, attemptId);
        };
        socket.onerror = () => {
            if (this.ws === socket && this.activeAttemptId === attemptId) {
                this.handleError('Connection failed. Check the address and certificate trust.', 'transport', attemptId);
            }
        };
    }

    private handleOpen(attemptId: number): void {
        if (this.activeAttemptId !== attemptId) return;
        this.socketOpen = true;
        if (this.mode === 'unsafe') {
            this.isAuthenticated = true;
            this.emit('connection-status', 'connecting');
            this.sendIdentify();
        } else {
            this.emit('connection-status', 'connecting');
        }
    }

    private handleRawMessage(raw: string, attemptId: number): void {
        if (this.activeAttemptId !== attemptId) return;
        try {
            const message = JSON.parse(raw) as { type?: unknown; payload?: unknown };
            if (typeof message.type !== 'string') return;
            const type = message.type;
            const payload = message.payload;
            if (type === 'state-changed') this.cancelControlProbe();
            if (type === 'authentication-required') {
                if (this.credentials) {
                    this.send('authenticate', {
                        deviceId: this.credentials.deviceId,
                        token: this.credentials.token,
                    });
                } else if (this.pairingCode && this.caFingerprint) {
                    this.send('pair', {
                        code: this.pairingCode,
                        deviceInfo: this.getDeviceInfo(),
                    });
                } else {
                    this.failClosed('This device is not paired with the desktop yet.');
                }
                return;
            }
            if (type === 'authenticated') {
                if (this.pendingPairing) return;
                const authenticatedPayload = payload && typeof payload === 'object' ? payload as Record<string, unknown> : null;
                const deviceId = typeof authenticatedPayload?.deviceId === 'string' ? authenticatedPayload.deviceId : null;
                if (this.mode !== 'safe' || !deviceId || (this.expectedDeviceId && deviceId !== this.expectedDeviceId) ||
                    (this.credentials && deviceId !== this.credentials.deviceId)) {
                    this.failClosed('The paired desktop identity changed. Connect to the chosen desktop again.', 'terminal');
                    return;
                }
                this.isAuthenticated = true;
                this.authenticatedDeviceId = deviceId;
                this.emit('connection-status', 'connecting');
                this.sendIdentify();
                return;
            }
            if (type === 'paired') {
                void this.savePairing(payload, attemptId);
                return;
            }
            if (type === 'authentication-failed') {
                if (this.mode === 'safe' && this.pairingCode && this.socketOpen) {
                    void this.retryPairingAfterAuthenticationFailure(attemptId);
                    return;
                }
                void this.clearActiveCredentials();
                this.failClosed('This pairing was revoked. Pair the device again from the desktop.');
                return;
            }
            if (type === 'pairing-failed' || type === 'pairing-rejected') {
                const errorPayload = payload && typeof payload === 'object' ? payload as Record<string, unknown> : null;
                this.failClosed(typeof errorPayload?.message === 'string' ? errorPayload.message : 'The desktop rejected this pairing request.');
                return;
            }
            if (type === 'disconnect') {
                this.isExplicitlyClosed = true;
                this.closeSocket(attemptId);
                this.emit('connection-status', 'disconnected', true);
                return;
            }
            if (['capabilities', 'state-changed', 'queue-handoff-status'].includes(type) &&
                this.mode === 'safe' && !this.isAuthenticated) {
                this.pendingPairing?.set(type, payload);
                return;
            }
            if (type === 'capabilities') {
                const capabilitiesPayload = payload && typeof payload === 'object' ? payload as Record<string, unknown> : null;
                this.capabilities = new Set(Array.isArray(capabilitiesPayload?.capabilities)
                    ? capabilitiesPayload.capabilities.filter((value: unknown): value is string => typeof value === 'string')
                    : []);
                if (!this.hasFreshState) {
                    this.pendingInitialMessages.set(type, payload);
                    return;
                }
            }
            if (type === 'queue-handoff-status' && !this.hasFreshState) {
                this.pendingInitialMessages.set(type, payload);
                return;
            }
            if (type === 'state-changed') {
                if (!this.isAuthenticated) return;
                if (!isUsableRemoteSnapshot(payload)) {
                    if (!this.hasFreshState && this.initialStateRequestedAttemptId !== attemptId) {
                        this.initialStateRequestedAttemptId = attemptId;
                        this.send('get-state');
                    }
                    return;
                }
                if (!this.hasFreshState) {
                    this.hasFreshState = true;
                    this.initialStateRequestedAttemptId = null;
                    this.emit('state-changed', payload);
                    this.emit('connection-ready', {
                        host: this.host,
                        mode: this.mode,
                        deviceId: this.authenticatedDeviceId,
                        generation: this.connectionGeneration,
                    });
                    this.emit('connection-status', 'connected');
                    for (const initialType of ['capabilities', 'queue-handoff-status']) {
                        if (this.pendingInitialMessages.has(initialType)) this.emit(initialType, this.pendingInitialMessages.get(initialType));
                    }
                    this.pendingInitialMessages.clear();
                    return;
                }
                this.emit('state-changed', payload);
                return;
            }
            this.emit(type, payload);
        } catch {
            console.error('Failed to parse remote message.');
        }
    }

    private async savePairing(rawPayload: unknown, attemptId: number): Promise<void> {
        const payload = parsePairingCredentials(rawPayload);
        const fingerprint = payload ? normalizeFingerprint(payload.caFingerprint) : null;
        if (!this.host || this.mode !== 'safe' || !payload || !fingerprint ||
            (this.caFingerprint && fingerprint !== this.caFingerprint) ||
            (this.expectedDeviceId && payload.deviceId !== this.expectedDeviceId)) {
            this.failClosed('The desktop returned an incomplete pairing response.');
            return;
        }
        if (this.pendingPairing) return;
        const generation = this.connectionGeneration;
        const host = this.host;
        const credentialHost = this.credentialHost;
        if (!credentialHost || this.activeAttemptId !== attemptId) return;
        const messages = new Map<string, unknown>();
        this.pendingPairing = messages;
        try {
            await this.serializeCredentialMutation(() => {
                if (generation !== this.connectionGeneration || this.activeAttemptId !== attemptId || this.credentialHost !== credentialHost) return;
                return SecureStore.setItemAsync(getCredentialKey(credentialHost), JSON.stringify({ ...payload, caFingerprint: fingerprint }));
            });
            if (generation !== this.connectionGeneration || this.activeAttemptId !== attemptId || !this.socketOpen || this.isExplicitlyClosed) return;
            this.pendingPairing = null;
            this.credentials = { ...payload, caFingerprint: fingerprint };
            this.expectedDeviceId = payload.deviceId;
            this.caFingerprint = fingerprint;
            this.isAuthenticated = true;
            this.authenticatedDeviceId = payload.deviceId;
            this.emit('connection-status', 'connecting');
            this.sendIdentify();
            for (const type of ['capabilities', 'state-changed', 'queue-handoff-status']) {
                if (generation !== this.connectionGeneration || !this.isAuthenticated) return;
                if (messages.has(type)) {
                    this.handleRawMessage(JSON.stringify({ type, payload: messages.get(type) }), attemptId);
                }
            }
            this.emit('paired-device', { host });
        } catch {
            if (generation === this.connectionGeneration) {
                this.failClosed('The pairing token could not be saved in secure storage.');
            }
        }
    }

    private async clearActiveCredentials(): Promise<void> {
        if (this.mode !== 'safe' || !this.credentialHost || !this.credentials ||
            (this.expectedDeviceId && this.credentials.deviceId !== this.expectedDeviceId) ||
            (this.caFingerprint && normalizeFingerprint(this.credentials.caFingerprint) !== this.caFingerprint)) return;
        const credentialHost = this.credentialHost;
        const credentials = this.credentials;
        const key = getCredentialKey(credentialHost);
        const deleted = await this.serializeCredentialMutation(async () => {
            if (this.credentialHost !== credentialHost || this.credentials !== credentials) return false;
            const current = await SecureStore.getItemAsync(key).catch(() => null);
            if (this.credentialHost !== credentialHost || this.credentials !== credentials) return false;
            const stored = parsePairingCredentials(current);
            if (!stored || stored.deviceId !== credentials.deviceId || stored.token !== credentials.token ||
                normalizeFingerprint(stored.caFingerprint) !== normalizeFingerprint(credentials.caFingerprint)) return false;
            await SecureStore.deleteItemAsync(key);
            return true;
        }).catch(() => false);
        if (deleted && this.credentials === credentials) this.credentials = null;
    }

    private async retryPairingAfterAuthenticationFailure(attemptId: number): Promise<void> {
        const generation = this.connectionGeneration;
        await this.clearActiveCredentials();
        if (generation !== this.connectionGeneration || this.activeAttemptId !== attemptId || !this.socketOpen || !this.pairingCode) return;
        this.credentials = null;
        this.send('pair', {
            code: this.pairingCode,
            deviceInfo: this.getDeviceInfo(),
        });
    }

    private serializeCredentialMutation<T>(operation: () => Promise<T> | T): Promise<T> {
        const next = this.credentialWriteQueue.then(operation, operation);
        this.credentialWriteQueue = next.then(() => undefined, () => undefined);
        return next;
    }

    private handleError(message: string, kind: 'trust-mismatch' | 'trust-failure' | 'transport' | undefined, attemptId: number): void {
        if (this.activeAttemptId !== attemptId) return;
        this.emit('connection-error', message);
        if (this.mode === 'safe' && (kind === 'trust-mismatch' || /certificate does not match the paired host/i.test(message))) {
            this.isExplicitlyClosed = true;
            this.closeSocket(attemptId);
            this.emit('connection-failed', { kind: 'trust-mismatch', message });
            this.emit('connection-status', 'disconnected', false);
        }
    }

    private handleClose(code: number, _reason: string, attemptId: number): void {
        if (this.activeAttemptId !== attemptId) return;
        this.connectionGeneration++;
        this.activeAttemptId = null;
        this.capabilities.clear();
        this.pendingPairing = null;
        this.pendingInitialMessages.clear();
        this.initialStateRequestedAttemptId = null;
        this.socketOpen = false;
        if (this.isExplicitlyClosed) return;
        if (code === 4001) {
            if (this.revokedAttemptId !== attemptId) {
                this.revokedAttemptId = attemptId;
                void this.clearActiveCredentials();
            }
            this.failClosed('This pairing was revoked. Pair the device again from the desktop.', 'terminal');
            return;
        }
        this.emit('connection-status', 'disconnected', false);
        this.isAuthenticated = false;
        this.hasFreshState = false;
    }

    private failClosed(message: string, kind: 'terminal' | 'invalid' = 'terminal'): void {
        this.isExplicitlyClosed = true;
        const attemptId = this.activeAttemptId;
        if (attemptId !== null) this.closeSocket(attemptId);
        else this.closeSocket();
        this.emit('connection-error', message);
        this.emit('connection-failed', { kind, message });
        this.emit('connection-status', 'disconnected', true);
    }

    private getDeviceInfo() {
        const deviceName = Device.deviceName?.trim() || Device.modelName?.trim();
        return {
            platform: Platform.OS,
            appVersion: Constants.expoConfig?.version || 'unknown',
            device: deviceName || (Platform.OS === 'android' ? 'Android device' : Platform.OS === 'ios' ? 'iPhone or iPad' : 'Web browser'),
        };
    }

    private sendIdentify(): void {
        this.send('identify', this.getDeviceInfo());
    }

    send(type: string, payload?: any): void {
        const data = JSON.stringify({ type, payload });
        if (Platform.OS !== 'web') {
            if (this.socketOpen && this.activeAttemptId !== null) {
                const sent = PinnedWebSocket?.send(data, this.activeAttemptId);
                if (sent === false) {
                    this.interrupt();
                    return;
                }
            }
            if (STATEFUL_CONTROL_TYPES.has(type) && this.isConnected() && this.activeAttemptId !== null) {
                this.scheduleControlProbe(this.activeAttemptId);
            }
            return;
        }
        if (this.ws?.readyState === WebSocket.OPEN) {
            this.ws.send(data);
            if (STATEFUL_CONTROL_TYPES.has(type) && this.isConnected() && this.activeAttemptId !== null) {
                this.scheduleControlProbe(this.activeAttemptId);
            }
        } else if (STATEFUL_CONTROL_TYPES.has(type) && this.isConnected()) {
            this.interrupt();
        }
    }

    private scheduleControlProbe(attemptId: number): void {
        this.cancelControlProbe();
        this.controlProbeTimer = setTimeout(() => {
            this.controlProbeTimer = null;
            if (this.activeAttemptId !== attemptId || !this.isConnected()) return;
            void this.verifyCurrentState(3000).then(received => {
                if (!received && this.activeAttemptId === attemptId) this.interrupt();
            });
        }, 2000);
    }

    private cancelControlProbe(): void {
        if (this.controlProbeTimer) clearTimeout(this.controlProbeTimer);
        this.controlProbeTimer = null;
    }

    isConnected(): boolean {
        return this.isAuthenticated && this.hasFreshState;
    }

    getConnectionGeneration(): number {
        return this.connectionGeneration;
    }

    verifyCurrentState(timeoutMs = 5000): Promise<boolean> {
        const attemptId = this.activeAttemptId;
        if (!this.isConnected() || attemptId === null) return Promise.resolve(false);
        return new Promise(resolve => {
            let complete = false;
            let unsubscribe: () => void = () => undefined;
            let check: PendingStateCheck | null = null;
            const finish = (received: boolean) => {
                if (complete) return;
                complete = true;
                clearTimeout(timer);
                unsubscribe();
                if (check) this.pendingStateChecks.delete(check);
                resolve(received);
            };
            unsubscribe = this.on('state-changed', () => {
                if (this.activeAttemptId === attemptId) finish(true);
            });
            const timer = setTimeout(() => finish(false), timeoutMs);
            check = { attemptId, timer, unsubscribe, finish };
            this.pendingStateChecks.add(check);
            this.send('get-state');
        });
    }

    hasCapability(capability: string): boolean {
        return this.isConnected() && this.capabilities.has(capability);
    }

    on(type: string, handler: MessageHandler) {
        if (!this.listeners[type]) this.listeners[type] = [];
        this.listeners[type].push(handler);
        return () => this.off(type, handler);
    }

    off(type: string, handler: MessageHandler): void {
        if (!this.listeners[type]) return;
        this.listeners[type] = this.listeners[type].filter((listener) => listener !== handler);
    }

    private emit(type: string, ...args: any[]): void {
        this.listeners[type]?.forEach((handler) => handler(...args));
    }

    private closeSocket(attemptId?: number): void {
        if (attemptId !== undefined && this.activeAttemptId !== attemptId) return;
        const previousAttemptId = this.activeAttemptId;
        this.connectionGeneration++;
        this.activeAttemptId = null;
        this.cancelControlProbe();
        this.capabilities.clear();
        this.pendingPairing = null;
        this.pendingInitialMessages.clear();
        this.initialStateRequestedAttemptId = null;
        this.hasFreshState = false;
        this.isAuthenticated = false;
        for (const check of this.pendingStateChecks) {
            clearTimeout(check.timer);
            check.unsubscribe();
            check.finish(false);
        }
        this.pendingStateChecks.clear();
        if (Platform.OS !== 'web') {
            if (previousAttemptId !== null) PinnedWebSocket?.close(previousAttemptId);
        } else if (this.ws) {
            this.ws.close();
            this.ws = null;
        }
        this.socketOpen = false;
    }

    disconnect(): void {
        this.isExplicitlyClosed = true;
        this.isAuthenticated = false;
        this.closeSocket();
        this.emit('connection-status', 'disconnected', true);
    }

    interrupt(): void {
        this.isExplicitlyClosed = true;
        this.closeSocket();
        this.emit('connection-status', 'disconnected', false);
    }
}

function normalizeFingerprint(value: string): string {
    return value.replace(/:/g, '').toLowerCase();
}

function parsePairingCredentials(value: unknown): PairingCredentials | null {
    let candidate: unknown = value;
    if (typeof value === 'string') {
        try {
            candidate = JSON.parse(value);
        } catch {
            return null;
        }
    }
    if (!candidate || typeof candidate !== 'object') return null;
    const record = candidate as Record<string, unknown>;
    if (typeof record.deviceId !== 'string' || record.deviceId.length === 0 ||
        typeof record.token !== 'string' || record.token.length === 0 ||
        typeof record.caFingerprint !== 'string' || !/^(?:[a-f\d]{2}:?){32}$/i.test(record.caFingerprint)) return null;
    return { deviceId: record.deviceId, token: record.token, caFingerprint: record.caFingerprint };
}

function isUsableRemoteSnapshot(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const snapshot = value as Record<string, unknown>;
    const finished = snapshot.currentTrack == null && snapshot.isPlaying === false;
    if (typeof snapshot.isPlaying !== 'boolean' ||
        typeof snapshot.currentTime !== 'number' || !Number.isFinite(snapshot.currentTime) ||
        ((!finished || snapshot.duration !== null) &&
            (typeof snapshot.duration !== 'number' || !Number.isFinite(snapshot.duration)))) return false;
    if (!snapshot.queue || typeof snapshot.queue !== 'object') return false;
    const queue = snapshot.queue as Record<string, unknown>;
    if (!Array.isArray(queue.items) || !Number.isInteger(queue.currentIndex)) return false;
    const items = queue.items as unknown[];
    if (items.some(item => !item || typeof item !== 'object' ||
        !((item as Record<string, unknown>).track && typeof (item as Record<string, unknown>).track === 'object') ||
        typeof ((item as Record<string, unknown>).track as Record<string, unknown>)?.id !== 'string')) return false;
    if (items.length === 0) return queue.currentIndex === -1 && snapshot.currentTrack == null && !snapshot.isPlaying;
    if (snapshot.currentTrack == null) {
        return !snapshot.isPlaying && (queue.currentIndex === -1 || queue.currentIndex === items.length);
    }
    if ((queue.currentIndex as number) < -1 || (queue.currentIndex as number) >= items.length) return false;
    if (typeof snapshot.currentTrack !== 'object') return false;
    const currentTrackId = (snapshot.currentTrack as Record<string, unknown>).id;
    if (typeof currentTrackId !== 'string' || !currentTrackId) return false;
    return items.some(item => ((item as Record<string, unknown>).track as Record<string, unknown>).id === currentTrackId);
}

function isLanRemoteHost(host: string): boolean {
    if (host === 'localhost' || host === '127.0.0.1') return true;
    const octets = host.split('.').map(Number);
    if (octets.length !== 4 || octets.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return false;
    return octets[0] === 10 ||
        (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
        (octets[0] === 192 && octets[1] === 168) ||
        (octets[0] === 169 && octets[1] === 254);
}

export const webSocketService = new WebSocketService();
