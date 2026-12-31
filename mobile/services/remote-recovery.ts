import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';
import { RemoteNetwork, type RemoteNetworkServiceEndpoint, type RemoteNetworkSnapshot } from '../modules/remote-network';
import { webSocketService, type RemoteConnectionOptions } from './WebSocketService';
import { observeRemoteNetwork, sampleRemoteNetwork } from './remote-environment';
import { blockRecovery, getStopPersistenceState, loadLegacySafeTarget, loadRecoveryRecord, saveRecoveryTarget, stopRecovery } from './remote-recovery-storage';
import { ipv4Network, isRecoveryEligible, recoveryEndpointKey, rotateRecoveryCandidates, type RecoveryRecord, type RecoveryStatus, type RecoveryTarget } from './remote-recovery-model';

type ConnectHandler = (host: string, options: RemoteConnectionOptions) => Promise<void>;
type ManualAttempt = { host: string; mode: 'safe' | 'unsafe'; port: number; credentialHost: string; expectedDeviceId: string | null };

const RETRY_DELAYS = [2000, 5000, 15000, 30000, 60000, 120000];
const DISCOVERY_INTERVAL = 300000;
const DISCOVERY_WINDOW = 15000;
const DISCOVERY_BROWSE_WINDOW = 5000;
const REMOTE_PLAYBACK_HINT_TTL = 600000;
const FOREGROUND_LIMIT = 15000;
const ATTEMPT_TIMEOUT = 10000;

export interface RemoteRecoverySnapshot {
    status: RecoveryStatus;
    message: string;
    targetHost: string | null;
    intent: RecoveryRecord['intent'] | null;
    stopPersistenceNeedsRepair: boolean;
}

export class RemoteRecoveryService {
    private connectHandler: ConnectHandler | null = null;
    private record: RecoveryRecord | null = null;
    private target: RecoveryTarget | null = null;
    private status: RecoveryStatus = 'idle';
    private message = '';
    private generation = 0;
    private attemptId = 0;
    private attemptTimer: ReturnType<typeof setTimeout> | null = null;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;
    private retryDueAt: number | null = null;
    private discoveryTimer: ReturnType<typeof setTimeout> | null = null;
    private searchTimer: ReturnType<typeof setTimeout> | null = null;
    private searchId: string | null = null;
    private candidates: RemoteNetworkServiceEndpoint[] = [];
    private candidateCursor = 0;
    private failureCount = 0;
    private eligibleFailureElapsed = 0;
    private eligibleFailureActiveSince: number | null = null;
    private nextSearchAtElapsed: number | null = null;
    private lastAutomaticStart = -Infinity;
    private connecting = false;
    private pendingManual: ManualAttempt | null = null;
    private started = false;
    private subscriptions: Array<() => void> = [];
    private lastNetwork: RemoteNetworkSnapshot | null = null;
    private currentHost = '';
    private currentPort = 9999;
    private activeCandidateAttempt = false;
    private finishBrowse: (() => void) | null = null;
    private appBackgrounded = false;
    private playbackMode: 'remote' | 'standalone' = 'remote';
    private playbackActive = false;
    private remoteLostAt: number | null = null;
    private remoteExpiryTimer: ReturnType<typeof setTimeout> | null = null;
    private stopPersistenceNeedsRepair = false;
    private initializePromise: Promise<void> | null = null;
    private initialized = false;
    private activeCandidateFinish: (() => void) | null = null;
    private searchSequence = 0;
    private excludedEndpoints = new Set<string>();
    private excludedNetworkKey: string | null = null;

    start(connect: ConnectHandler): void {
        this.connectHandler = connect;
        if (this.started) return;
        this.started = true;
        this.initialized = false;
        this.initializePromise = null;
        this.subscriptions.push(observeRemoteNetwork(snapshot => void this.onNetworkChange(snapshot)));
        this.subscriptions.push(webSocketService.on('connection-ready', payload => void this.onReady(payload)));
        this.subscriptions.push(webSocketService.on('connection-failed', payload => void this.onFailure(payload)));
        this.subscriptions.push(webSocketService.on('connection-status', (status: string, explicit?: boolean) => {
            if (status === 'disconnected' && explicit && !this.isStopping) {
                if (this.suppressNextExplicitFailure) this.suppressNextExplicitFailure = false;
                else void this.onTerminalDisconnect();
            }
            if (status === 'disconnected' && !explicit) {
                if (this.ignoreNextDisconnect) this.ignoreNextDisconnect = false;
                else void this.onDisconnected();
            }
        }));
        this.subscriptions.push(() => this.appStateSubscription?.remove());
        this.appStateSubscription = AppState.addEventListener('change', state => {
            this.appBackgrounded = state !== 'active';
            if (state === 'active') void this.onForeground();
            else if (!this.isPlaybackActive()) {
                this.pauseEligibleFailure();
                this.cancelRetry();
                this.cancelDiscovery();
            }
        });
        this.appBackgrounded = AppState.currentState === 'background' || AppState.currentState === 'inactive';
    }

    private appStateSubscription: { remove: () => void } | null = null;
    private isStopping = false;
    private suppressNextExplicitFailure = false;
    private manualSelectionPending = false;
    private ignoreNextDisconnect = false;

    async initialize(): Promise<void> {
        if (!this.started || this.initialized) return;
        if (this.initializePromise) return this.initializePromise;
        const operation = this.initializeOnce(this.generation);
        const generation = this.generation;
        this.initializePromise = operation;
        try {
            await operation;
        } finally {
            if (this.initializePromise === operation) this.initializePromise = null;
            if (this.started && generation === this.generation) this.initialized = true;
        }
    }

    private async initializeOnce(generation: number): Promise<void> {
        try {
        this.record = await loadRecoveryRecord();
        if (generation !== this.generation) return;
        this.target = this.record?.target || null;
        if (!this.record) {
            const lastIp = await AsyncStorage.getItem('last_ip');
            const mode = await AsyncStorage.getItem('remote_security_mode');
            if (generation !== this.generation) return;
            const legacyTarget = lastIp && mode !== 'unsafe' ? await loadLegacySafeTarget(lastIp) : null;
            if (generation !== this.generation) return;
            if (!legacyTarget) {
                this.setStatus('idle', '');
                return;
            }
            this.target = legacyTarget;
            this.record = { version: 1, intent: 'enabled', target: this.target, reason: null };
        }
        if (this.record.intent === 'stopped') {
            const stopState = await getStopPersistenceState();
            if (generation !== this.generation) return;
            this.stopPersistenceNeedsRepair = !stopState.secureStopped || !stopState.asyncStopped;
            this.setStatus('stopped', 'Automatic reconnection is off.');
            return;
        }
        if (this.record.intent === 'blocked') {
            this.setStatus('blocked', this.record.reason || 'Reconnect manually to continue.');
            return;
        }
        this.target = this.record.target;
        if (!this.target) {
            this.setStatus('idle', '');
            return;
        }
        this.failureCount = 0;
        const snapshot = await sampleRemoteNetwork();
        if (generation !== this.generation) return;
        this.lastNetwork = snapshot;
        if (this.eligible(snapshot)) this.resumeEligibleFailure();
        await this.attempt(snapshot);
        } catch {
            if (generation !== this.generation) return;
            this.record = { version: 1, intent: 'stopped', target: this.target, reason: 'Saved recovery state could not be read.' };
            this.stopPersistenceNeedsRepair = true;
            this.setStatus('stopped', 'Saved recovery settings could not be read. Automatic reconnection is off. Retry saving Disconnect.');
        }
    }

    async manualStarted(host: string, options: RemoteConnectionOptions = {}): Promise<void> {
        this.generation++;
        this.cancelScheduledWork();
        this.manualSelectionPending = false;
        this.excludedEndpoints.clear();
        this.excludedNetworkKey = null;
        this.candidateCursor = 0;
        this.resetEligibleFailure();
        this.pendingManual = {
            host,
            mode: options.mode || 'safe',
            port: options.port || 9999,
            credentialHost: options.credentialHost || host,
            expectedDeviceId: options.expectedDeviceId || null,
        };
        this.connecting = false;
        this.clearRemotePlaybackExpiry();
        this.remoteLostAt = null;
        this.setStatus('connecting', 'Connecting to the selected desktop…');
    }

    beginManualSelection(): void {
        this.generation++;
        this.cancelScheduledWork();
        this.clearRemotePlaybackExpiry();
        this.pauseEligibleFailure();
        this.pendingManual = null;
        this.manualSelectionPending = true;
        this.connecting = false;
        webSocketService.interrupt();
    }

    cancelManualSelection(): void {
        if (!this.manualSelectionPending) return;
        this.manualSelectionPending = false;
        if (this.target && this.record?.intent === 'enabled' && !webSocketService.isConnected()) {
            if (this.playbackMode === 'remote' && this.playbackActive && this.remoteLostAt !== null) this.scheduleRemotePlaybackExpiry();
            if (this.lastNetwork && this.eligible(this.lastNetwork)) this.resumeEligibleFailure();
            this.scheduleAfterFailure();
        }
    }

    updatePlayback(mode: 'remote' | 'standalone', playing: boolean): void {
        const wasActive = this.isPlaybackActive();
        this.playbackMode = mode;
        this.playbackActive = playing;
        const active = this.isPlaybackActive();
        if (mode === 'remote' && playing && this.remoteLostAt !== null) this.scheduleRemotePlaybackExpiry();
        else this.clearRemotePlaybackExpiry();
        if (this.appBackgrounded && wasActive && !active) {
            this.pauseEligibleFailure();
            this.cancelRetry();
            this.cancelDiscovery();
        } else if (this.appBackgrounded && !wasActive && active && this.target && this.record?.intent === 'enabled' && !webSocketService.isConnected()) {
            if (this.lastNetwork && this.eligible(this.lastNetwork)) this.resumeEligibleFailure();
            this.onForeground();
        }
    }

    async disconnectRemote(): Promise<void> {
        this.generation++;
        this.cancelScheduledWork();
        this.clearRemotePlaybackExpiry();
        this.pendingManual = null;
        this.connecting = false;
        this.isStopping = true;
        this.stopPersistenceNeedsRepair = true;
        webSocketService.disconnect();
        this.target = this.record?.target || this.target;
        this.record = { version: 1, intent: 'stopped', target: this.target, reason: null };
        this.setStatus('stopped', 'Automatic reconnection is off.');
        try {
            await stopRecovery(this.target);
            this.stopPersistenceNeedsRepair = false;
            this.record = { version: 1, intent: 'stopped', target: this.target, reason: null };
        } catch (error) {
            this.message = error instanceof Error ? error.message : 'Disconnect could not be saved.';
            this.notify();
            throw error;
        } finally {
            this.isStopping = false;
        }
    }

    async retryStopPersistence(): Promise<void> {
        const generation = this.generation;
        try {
            await stopRecovery(this.target);
            if (generation !== this.generation) return;
            this.stopPersistenceNeedsRepair = false;
            this.record = { version: 1, intent: 'stopped', target: this.target, reason: null };
            this.setStatus('stopped', 'Automatic reconnection is off.');
        } catch (error) {
            if (generation !== this.generation) return;
            this.stopPersistenceNeedsRepair = true;
            this.setStatus('stopped', error instanceof Error ? error.message : 'Disconnect could not be saved. Retry saving Disconnect.');
        }
    }

    async forgetTarget(host: string): Promise<void> {
        if (this.target?.host !== host && this.pendingManual?.host !== host) return;
        this.generation++;
        this.cancelScheduledWork();
        this.clearRemotePlaybackExpiry();
        this.pendingManual = null;
        this.connecting = false;
        this.isStopping = true;
        this.stopPersistenceNeedsRepair = true;
        webSocketService.disconnect();
        this.target = null;
        this.record = { version: 1, intent: 'stopped', target: null, reason: null };
        this.setStatus('stopped', 'The saved desktop was forgotten.');
        try {
            await stopRecovery();
            await AsyncStorage.removeItem('last_ip');
            this.stopPersistenceNeedsRepair = false;
        } catch (error) {
            this.stopPersistenceNeedsRepair = true;
            this.setStatus('stopped', error instanceof Error ? error.message : 'The desktop was forgotten for this session, but could not be saved for restart.');
        } finally {
            this.isStopping = false;
        }
    }

    private async onReady(payload: { host: string; mode: 'safe' | 'unsafe'; deviceId?: string | null; generation?: number }): Promise<void> {
        if (this.manualSelectionPending ||
            (payload.generation !== undefined && payload.generation !== webSocketService.getConnectionGeneration()) ||
            (this.pendingManual && this.pendingManual.host !== payload.host)) return;
        const generation = this.generation;
        const snapshot = await sampleRemoteNetwork();
        if (generation !== this.generation || this.manualSelectionPending) return;
        const manual = this.pendingManual;
        const oldTarget = this.target;
        const host = payload.host;
        const mode = payload.mode;
        const target: RecoveryTarget = {
            host,
            port: manual?.host === host ? manual.port : oldTarget?.port || 9999,
            mode,
            credentialHost: manual?.host === host ? host : oldTarget?.credentialHost || host,
            expectedDeviceId: payload.deviceId || manual?.expectedDeviceId || oldTarget?.expectedDeviceId || null,
            ssid: mode === 'unsafe' ? snapshot.ssid : null,
            network: mode === 'unsafe' && snapshot.ipv4 && snapshot.prefixLength !== null ? this.getNetwork(snapshot.ipv4, snapshot.prefixLength) : null,
            prefixLength: mode === 'unsafe' ? snapshot.prefixLength : null,
            unsafeBindingRef: mode === 'unsafe' && !manual ? oldTarget?.unsafeBindingRef || null : null,
        };
        this.target = target;
        this.pendingManual = null;
        this.currentHost = host;
        this.activeCandidateAttempt = false;
        this.clearRemotePlaybackExpiry();
        this.remoteLostAt = null;
        this.connecting = false;
        this.failureCount = 0;
        this.resetEligibleFailure();
        this.cancelScheduledWork();
        try {
            await saveRecoveryTarget(target);
            if (generation !== this.generation) return;
            await AsyncStorage.setItem('last_ip', host);
            await AsyncStorage.setItem('remote_security_mode', mode);
        } catch (error) {
            this.setStatus('ready', error instanceof Error ? error.message : 'Connection restored, but its recovery preference could not be saved.');
            return;
        }
        this.record = { version: 1, intent: 'enabled', target, reason: null };
        this.stopPersistenceNeedsRepair = false;
        this.setStatus('ready', mode === 'unsafe' && !target.ssid ? 'Connected. Allow Wi-Fi name access, then reconnect to enable automatic recovery.' : 'Connected to the desktop.');
    }

    private async onNetworkChange(snapshot: RemoteNetworkSnapshot): Promise<void> {
        const previous = this.lastNetwork;
        this.lastNetwork = snapshot;
        if (this.excludedNetworkKey !== snapshot.networkId) {
            this.excludedEndpoints.clear();
            this.excludedNetworkKey = snapshot.networkId;
            this.candidateCursor = 0;
        }
        if (this.appBackgrounded && !this.isPlaybackActive()) {
            this.pauseEligibleFailure();
            this.cancelRetry();
            this.cancelDiscovery();
            return;
        }
        if (!this.target || this.record?.intent !== 'enabled' || this.pendingManual) return;
        const wasEligible = previous ? this.eligible(previous) : false;
        const isEligible = this.eligible(snapshot);
        const changedNetwork = !!previous && (previous.networkId !== snapshot.networkId || previous.ipv4 !== snapshot.ipv4);
        if (changedNetwork && webSocketService.isConnected()) {
            const generation = this.generation;
            const responsive = await webSocketService.verifyCurrentState(3000);
            if (generation !== this.generation || this.manualSelectionPending) return;
            if (responsive) return;
            this.interruptCurrentConnection();
            this.connecting = false;
        }
        if (!isEligible) {
            this.pauseEligibleFailure();
            this.cancelRetry();
            this.cancelDiscovery();
            if (this.connecting && !this.pendingManual) {
                this.generation++;
                this.attemptId++;
                this.connecting = false;
                this.cancelAttemptTimer();
                this.interruptCurrentConnection();
            }
            this.setStatus('waiting', this.target.mode === 'unsafe' ? 'Waiting for the original Wi-Fi network.' : 'Waiting for Wi-Fi.');
            this.cancelRetry();
            return;
        }
        this.resumeEligibleFailure();
        if ((!wasEligible || changedNetwork) && isEligible) {
            this.cancelRetry();
            await this.attempt(snapshot);
        }
    }

    private async onForeground(): Promise<void> {
        if (this.record?.intent === 'stopped') {
            if (this.stopPersistenceNeedsRepair) await this.retryStopPersistence();
            return;
        }
        if (!this.target || this.record?.intent !== 'enabled' || this.pendingManual || this.connecting) return;
        const generation = this.generation;
        const snapshot = await sampleRemoteNetwork();
        if (generation !== this.generation || this.manualSelectionPending) return;
        this.lastNetwork = snapshot;
        if (!this.eligible(snapshot)) {
            this.pauseEligibleFailure();
            this.cancelRetry();
            this.cancelDiscovery();
            return;
        }
        this.resumeEligibleFailure();
        if (webSocketService.isConnected()) {
            if (await webSocketService.verifyCurrentState(5000)) {
                this.failureCount = 0;
                this.resetEligibleFailure();
                this.cancelRetry();
                this.cancelDiscovery();
                return;
            }
            if (generation !== this.generation || this.manualSelectionPending) return;
            this.interruptCurrentConnection();
            this.connecting = false;
        }
        const earliest = this.lastAutomaticStart + FOREGROUND_LIMIT;
        const delay = Math.max(0, earliest - this.now());
        if (delay === 0) {
            await this.attempt(snapshot);
        } else {
            this.scheduleRetry(delay, true);
        }
    }

    private async attempt(snapshot: RemoteNetworkSnapshot, candidate?: RemoteNetworkServiceEndpoint, timeoutMs = ATTEMPT_TIMEOUT): Promise<boolean> {
        if (!this.target || this.record?.intent !== 'enabled' || this.pendingManual || this.manualSelectionPending || this.connecting || !this.connectHandler) return false;
        const targetEndpoint = recoveryEndpointKey(this.target.host, this.target.port);
        if (!candidate && this.excludedNetworkKey === snapshot.networkId && this.excludedEndpoints.has(targetEndpoint)) {
            this.scheduleDiscovery(0);
            return false;
        }
        if (!this.eligible(snapshot)) {
            this.setStatus('waiting', this.target.mode === 'unsafe' ? 'Waiting for the original Wi-Fi network.' : 'Waiting for Wi-Fi.');
            return false;
        }
        this.connecting = true;
        this.activeCandidateAttempt = !!candidate;
        this.cancelRetry();
        const attemptGeneration = this.generation;
        const attemptId = ++this.attemptId;
        const endpoint = candidate?.host || this.target.host;
        const options: RemoteConnectionOptions = {
            mode: this.target.mode,
            port: candidate?.port || this.target.port,
            recovery: true,
            credentialHost: this.target.credentialHost,
            expectedDeviceId: this.target.expectedDeviceId || undefined,
            networkId: snapshot.networkId || undefined,
        };
        this.currentHost = endpoint;
        this.currentPort = options.port || this.target.port;
        this.lastAutomaticStart = this.now();
        this.setStatus(candidate ? 'searching' : 'connecting', candidate ? 'Checking a paired desktop…' : 'Reconnecting to the paired desktop…');
        this.cancelAttemptTimer();
        this.attemptTimer = setTimeout(() => {
            if (attemptId !== this.attemptId) return;
            const shouldScheduleRetry = !candidate && !this.searchId;
            this.expireAttempt(attemptId);
            if (shouldScheduleRetry) this.scheduleAfterFailure();
        }, timeoutMs);
        try {
            await this.connectHandler(endpoint, options);
            return true;
        } catch {
            if (attemptId !== this.attemptId) return false;
            this.connecting = false;
            this.activeCandidateAttempt = false;
            this.cancelAttemptTimer();
            if (!this.searchId) this.handleTransientFailure(attemptGeneration);
            return false;
        }
    }

    private async onDisconnected(): Promise<void> {
        if (this.manualSelectionPending) return;
        if (this.pendingManual) {
            this.pendingManual = null;
            if (this.record?.intent !== 'enabled') {
                this.setStatus(this.record?.intent === 'stopped' ? 'stopped' : 'idle', 'The selected desktop could not be reached.');
                return;
            }
        }
        if (!this.target || this.record?.intent !== 'enabled') return;
        if (this.playbackMode === 'remote' && this.playbackActive && this.remoteLostAt === null) {
            this.remoteLostAt = this.now();
            this.scheduleRemotePlaybackExpiry();
        }
        const wasCandidateAttempt = this.activeCandidateAttempt;
        this.activeCandidateAttempt = false;
        if (this.excludedNetworkKey === this.lastNetwork?.networkId &&
            this.excludedEndpoints.has(recoveryEndpointKey(this.currentHost, this.currentPort))) {
            if (!this.searchId) this.scheduleDiscovery(0);
            return;
        }
        this.connecting = false;
        this.cancelAttemptTimer();
        if (!wasCandidateAttempt && !this.searchId) this.scheduleAfterFailure();
    }

    private async onFailure(failure: { kind: string; message: string }): Promise<void> {
        if (this.manualSelectionPending) return;
        const wasCandidateAttempt = this.activeCandidateAttempt;
        this.connecting = false;
        this.cancelAttemptTimer();
        if (failure.kind === 'terminal') this.suppressNextExplicitFailure = true;
        if (this.pendingManual) {
            const failedHost = this.pendingManual.host;
            this.pendingManual = null;
            this.setStatus(this.record?.intent === 'stopped' ? 'stopped' : 'waiting', failure.message);
            if (failure.kind === 'terminal' && failedHost === this.target?.host && this.target && this.record?.intent === 'enabled') {
                this.record = { version: 1, intent: 'blocked', target: this.target, reason: failure.message };
                try {
                    await blockRecovery(this.target, failure.message);
                } catch {
                    this.setStatus('blocked', `${failure.message} Restarting may retry this desktop because the blocked state could not be saved.`);
                    return;
                }
                this.setStatus('blocked', failure.message);
            } else if (this.record?.intent === 'enabled') this.scheduleAfterFailure();
            return;
        }
        if (failure.kind === 'trust-mismatch' && this.target) {
            if (this.lastNetwork?.networkId) this.excludedNetworkKey = this.lastNetwork.networkId;
            this.excludedEndpoints.add(recoveryEndpointKey(this.currentHost, this.currentPort));
            this.setStatus('searching', 'Checking for the paired desktop on this Wi-Fi network…');
            if (!this.searchId) this.scheduleDiscovery(0);
            return;
        }
        if (failure.kind === 'terminal' && this.target && this.record?.intent === 'enabled') {
            this.generation++;
            this.record = { version: 1, intent: 'blocked', target: this.target, reason: failure.message };
            try {
                await blockRecovery(this.target, failure.message);
            } catch {
                this.setStatus('blocked', `${failure.message} Restarting may retry this desktop because the blocked state could not be saved.`);
                return;
            }
            this.setStatus('blocked', failure.message);
            return;
        }
        if (!wasCandidateAttempt && !this.searchId) this.scheduleAfterFailure();
    }

    private async onTerminalDisconnect(): Promise<void> {
        if (this.isStopping || this.manualSelectionPending) return;
        if (this.target && this.record?.intent === 'enabled') {
            const reason = 'The desktop ended the remote connection. Connect manually to continue.';
            this.record = { version: 1, intent: 'blocked', target: this.target, reason };
            try {
                await blockRecovery(this.target, reason);
            } catch {
                this.setStatus('blocked', `${reason} Restarting may retry this desktop because the blocked state could not be saved.`);
                return;
            }
            this.setStatus('blocked', reason);
        }
    }

    private handleTransientFailure(generation: number): void {
        if (generation !== this.generation) return;
        this.connecting = false;
        this.scheduleAfterFailure();
    }

    private scheduleAfterFailure(): void {
        if (!this.target || this.record?.intent !== 'enabled' || !this.lastNetwork || !this.eligible(this.lastNetwork)) return;
        this.resumeEligibleFailure();
        this.nextSearchAtElapsed ??= DISCOVERY_INTERVAL;
        this.failureCount++;
        const delay = RETRY_DELAYS[Math.min(this.failureCount - 1, RETRY_DELAYS.length - 1)];
        this.setStatus('waiting', `Connection lost. Retrying in ${Math.ceil(delay / 1000)} seconds.`);
        this.scheduleRetry(delay);
        this.scheduleDiscovery(Math.max(0, this.nextSearchAtElapsed - this.getEligibleFailureElapsed()));
    }

    private scheduleRetry(delay: number, foregroundAdvance = false): void {
        if (this.appBackgrounded && !this.isPlaybackActive()) return;
        const dueAt = this.now() + delay;
        if (this.retryTimer && this.retryDueAt !== null && this.retryDueAt <= dueAt) return;
        this.cancelRetry();
        this.retryDueAt = dueAt;
        const generation = this.generation;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.retryDueAt = null;
            if (this.appBackgrounded && !this.isPlaybackActive()) return;
            void sampleRemoteNetwork().then(snapshot => {
                if (generation !== this.generation || this.manualSelectionPending || (this.appBackgrounded && !this.isPlaybackActive())) return;
                this.lastNetwork = snapshot;
                void this.attempt(snapshot);
            });
        }, delay);
        if (!foregroundAdvance && this.discoveryTimer) return;
    }

    private scheduleDiscovery(delay: number): void {
        if (this.appBackgrounded && !this.isPlaybackActive()) return;
        if (!this.target || this.target.mode !== 'safe' || this.record?.intent !== 'enabled' || this.discoveryTimer || this.searchId) return;
        const generation = this.generation;
        this.discoveryTimer = setTimeout(() => {
            this.discoveryTimer = null;
            if (generation === this.generation && (!this.appBackgrounded || this.isPlaybackActive())) void this.runDiscovery(generation);
        }, delay);
    }

    private async runDiscovery(generation: number): Promise<void> {
        if (!this.target || this.target.mode !== 'safe' || this.record?.intent !== 'enabled' || !RemoteNetwork || this.manualSelectionPending ||
            (this.appBackgrounded && !this.isPlaybackActive())) return;
        const snapshot = await sampleRemoteNetwork();
        if (generation !== this.generation || !this.eligible(snapshot)) return;
        if (this.excludedNetworkKey !== snapshot.networkId) {
            this.excludedEndpoints.clear();
            this.excludedNetworkKey = snapshot.networkId;
            this.candidateCursor = 0;
        }
        const scheduledSearchAt = this.nextSearchAtElapsed;
        const lateBy = scheduledSearchAt === null ? 0 : Math.max(0, this.getEligibleFailureElapsed() - scheduledSearchAt);
        const windowEndsAt = this.now() + Math.max(0, DISCOVERY_WINDOW - lateBy);
        const id = `remote-recovery-${Math.floor(this.now())}-${++this.searchSequence}`;
        this.searchId = id;
        this.candidates = [];
        const subscription = RemoteNetwork.addListener('serviceFound', endpoint => {
            if (endpoint.browseId !== id || generation !== this.generation || !this.target || endpoint.networkId !== snapshot.networkId) return;
            if (endpoint.host === this.target.host && endpoint.port === this.target.port) return;
            if (this.excludedEndpoints.has(recoveryEndpointKey(endpoint.host, endpoint.port))) return;
            if (!this.candidates.some(item => item.host === endpoint.host && item.port === endpoint.port)) this.candidates.push(endpoint);
        });
        let browseFinished = false;
        let resolveBrowse: () => void = () => undefined;
        const finished = new Promise<void>(resolve => { resolveBrowse = resolve; });
        const finishBrowse = () => {
            if (browseFinished) return;
            browseFinished = true;
            resolveBrowse();
        };
        this.finishBrowse = finishBrowse;
        const finishedSubscription = RemoteNetwork.addListener('browseFinished', event => {
            if (event.browseId === id) finishBrowse();
        });
        const retryIsDueInWindow = windowEndsAt > this.now() && this.retryDueAt !== null && this.retryDueAt <= windowEndsAt;
        if (retryIsDueInWindow) this.cancelRetry();
        const browseTimeout = Math.max(0, Math.min(DISCOVERY_BROWSE_WINDOW, windowEndsAt - this.now()));
        this.searchTimer = setTimeout(finishBrowse, browseTimeout);
        let retryStarted = false;
        try {
            this.setStatus('searching', 'Looking for the paired desktop…');
            if (browseTimeout > 0) RemoteNetwork.startBrowse(id, browseTimeout);
            else finishBrowse();
            if (retryIsDueInWindow && !this.connecting && windowEndsAt > this.now()) {
                retryStarted = true;
                void this.attempt(snapshot, undefined, Math.min(ATTEMPT_TIMEOUT, windowEndsAt - this.now()));
            } else if (retryIsDueInWindow && this.connecting) {
                retryStarted = true;
            }
            await finished;
        } finally {
            subscription.remove();
            finishedSubscription.remove();
            if (this.finishBrowse === finishBrowse) this.finishBrowse = null;
            if (this.searchTimer) clearTimeout(this.searchTimer);
            this.searchTimer = null;
        }
        if (this.searchId !== id || generation !== this.generation || !this.target || this.record?.intent !== 'enabled' || this.manualSelectionPending) return;
        if (this.connecting) {
            const outcome = await this.waitForAttemptToSettle(generation, id, Math.max(0, windowEndsAt - this.now()));
            if (outcome === 'ready' || outcome === 'cancelled' || this.searchId !== id || generation !== this.generation) return;
        }

        let attemptsStarted = 0;
        for (let index = 0; index < 3; index++) {
            if (this.searchId !== id || generation !== this.generation || !this.target || this.record?.intent !== 'enabled' || this.manualSelectionPending) return;
            if (windowEndsAt <= this.now()) break;
            const current = await sampleRemoteNetwork();
            if (generation !== this.generation || !this.eligible(current) || current.networkId !== snapshot.networkId) break;
            const rotation = rotateRecoveryCandidates(this.candidates, this.target.host, this.excludedEndpoints, this.candidateCursor, 1, this.target.port);
            const candidate = rotation.candidates[0];
            if (!candidate || candidate.networkId !== current.networkId) break;
            const timeoutMs = Math.min(ATTEMPT_TIMEOUT, Math.floor((windowEndsAt - this.now()) / (3 - index)));
            if (timeoutMs <= 0) break;
            const result = await this.tryRecoveryCandidate(id, generation, current, candidate, rotation.nextCursor, timeoutMs);
            if (result === 'ready' || result === 'cancelled') return;
            if (result === 'started') {
                attemptsStarted++;
            }
        }

        if (this.searchId === id) this.searchId = null;
        if (this.target && this.record?.intent === 'enabled' && this.eligible(this.lastNetwork || snapshot)) {
            if (attemptsStarted > 0 || retryStarted) this.scheduleAfterFailure();
            this.nextSearchAtElapsed ??= DISCOVERY_INTERVAL;
            while (this.nextSearchAtElapsed <= this.getEligibleFailureElapsed()) this.nextSearchAtElapsed += DISCOVERY_INTERVAL;
            this.scheduleDiscovery(Math.max(0, this.nextSearchAtElapsed - this.getEligibleFailureElapsed()));
        }
    }

    private waitForAttemptToSettle(generation: number, searchId: string, timeoutMs: number): Promise<'ready' | 'settled' | 'cancelled'> {
        return new Promise(resolve => {
            let completed = false;
            let readyUnsubscribe: () => void = () => undefined;
            let failureUnsubscribe: () => void = () => undefined;
            let statusUnsubscribe: () => void = () => undefined;
            const finish = (result: 'ready' | 'settled' | 'cancelled') => {
                if (completed) return;
                completed = true;
                readyUnsubscribe();
                failureUnsubscribe();
                statusUnsubscribe();
                clearTimeout(timer);
                if (this.activeCandidateFinish === cancel) this.activeCandidateFinish = null;
                resolve(result);
            };
            const cancel = () => finish('cancelled');
            readyUnsubscribe = webSocketService.on('connection-ready', () => finish('ready'));
            failureUnsubscribe = webSocketService.on('connection-failed', () => finish('settled'));
            statusUnsubscribe = webSocketService.on('connection-status', status => {
                if (status === 'disconnected') finish('settled');
            });
            this.activeCandidateFinish = cancel;
            const attemptId = this.attemptId;
            const timer = setTimeout(() => {
                if (this.connecting) this.expireAttempt(attemptId);
                finish('settled');
            }, timeoutMs);
            if (generation !== this.generation || this.searchId !== searchId) finish('cancelled');
        });
    }

    private async tryRecoveryCandidate(
        searchId: string,
        generation: number,
        snapshot: RemoteNetworkSnapshot,
        candidate: RemoteNetworkServiceEndpoint,
        nextCursor: number,
        timeoutMs: number,
    ): Promise<'ready' | 'failed' | 'cancelled' | 'started'> {
        const resultHandlers: { finish?: (result: 'ready' | 'failed' | 'cancelled') => void } = {};
        const result = new Promise<'ready' | 'failed' | 'cancelled'>(resolve => {
            let completed = false;
            let readyUnsubscribe: () => void = () => undefined;
            let failureUnsubscribe: () => void = () => undefined;
            let statusUnsubscribe: () => void = () => undefined;
            const complete = (value: 'ready' | 'failed' | 'cancelled') => {
                if (completed) return;
                completed = true;
                readyUnsubscribe();
                failureUnsubscribe();
                statusUnsubscribe();
                clearTimeout(timer);
                if (this.activeCandidateFinish === cancel) this.activeCandidateFinish = null;
                resolve(value);
            };
            const cancel = () => complete('cancelled');
            readyUnsubscribe = webSocketService.on('connection-ready', () => complete('ready'));
            failureUnsubscribe = webSocketService.on('connection-failed', () => complete('failed'));
            statusUnsubscribe = webSocketService.on('connection-status', status => {
                if (status === 'disconnected') complete('failed');
            });
            this.activeCandidateFinish = cancel;
            resultHandlers.finish = complete;
            const timer = setTimeout(() => {
                if (this.connecting && this.currentHost === candidate.host && this.currentPort === candidate.port) {
                    this.expireAttempt(this.attemptId);
                }
                complete('failed');
            }, timeoutMs);
        });
        if (generation !== this.generation || this.searchId !== searchId || this.manualSelectionPending) {
            resultHandlers.finish?.('cancelled');
            return 'cancelled';
        }
        const previousAttemptId = this.attemptId;
        const startPromise = this.attempt(snapshot, candidate, timeoutMs);
        const didStart = this.attemptId !== previousAttemptId;
        if (didStart) this.candidateCursor = nextCursor;
        const startResult = await Promise.race([
            startPromise.then(started => ({ kind: 'start' as const, started })),
            result.then(outcome => ({ kind: 'result' as const, outcome })),
        ]);
        if (startResult.kind === 'result') {
            if (startResult.outcome === 'ready') return 'ready';
            if (startResult.outcome === 'cancelled' || generation !== this.generation || this.searchId !== searchId) return 'cancelled';
            return didStart ? 'started' : 'failed';
        }
        if (!startResult.started) {
            resultHandlers.finish?.('failed');
            return 'failed';
        }
        const outcome = await result;
        if (outcome === 'ready') return 'ready';
        if (outcome === 'cancelled' || generation !== this.generation || this.searchId !== searchId) return 'cancelled';
        return 'started';
    }

    private eligible(snapshot: RemoteNetworkSnapshot): boolean {
        return !!this.target && isRecoveryEligible(this.target, snapshot);
    }

    private pauseEligibleFailure(): void {
        if (this.eligibleFailureActiveSince === null) return;
        this.eligibleFailureElapsed += this.now() - this.eligibleFailureActiveSince;
        this.eligibleFailureActiveSince = null;
    }

    private resumeEligibleFailure(): void {
        if (this.eligibleFailureActiveSince === null) this.eligibleFailureActiveSince = this.now();
    }

    private getEligibleFailureElapsed(): number {
        return this.eligibleFailureElapsed + (this.eligibleFailureActiveSince === null ? 0 : this.now() - this.eligibleFailureActiveSince);
    }

    private resetEligibleFailure(): void {
        this.eligibleFailureElapsed = 0;
        this.eligibleFailureActiveSince = null;
        this.nextSearchAtElapsed = null;
    }

    private interruptCurrentConnection(): void {
        this.ignoreNextDisconnect = true;
        webSocketService.interrupt();
        this.ignoreNextDisconnect = false;
    }

    private isPlaybackActive(): boolean {
        if (!this.playbackActive) return false;
        if (this.playbackMode === 'standalone') return true;
        return this.remoteLostAt === null || this.now() - this.remoteLostAt < REMOTE_PLAYBACK_HINT_TTL;
    }

    private scheduleRemotePlaybackExpiry(): void {
        this.clearRemotePlaybackExpiry();
        if (this.remoteLostAt === null) return;
        const generation = this.generation;
        const delay = Math.max(0, this.remoteLostAt + REMOTE_PLAYBACK_HINT_TTL - this.now());
        this.remoteExpiryTimer = setTimeout(() => {
            this.remoteExpiryTimer = null;
            if (generation !== this.generation || !this.appBackgrounded || this.playbackMode !== 'remote' || !this.playbackActive) return;
            this.pauseEligibleFailure();
            if (this.connecting) this.expireAttempt(this.attemptId);
            this.cancelRetry();
            this.cancelDiscovery();
        }, delay);
    }

    private clearRemotePlaybackExpiry(): void {
        if (this.remoteExpiryTimer) clearTimeout(this.remoteExpiryTimer);
        this.remoteExpiryTimer = null;
    }

    private now(): number {
        return globalThis.performance?.now?.() ?? Date.now();
    }

    private getNetwork(ip: string, prefix: number): string | null {
        return ipv4Network(ip, prefix);
    }

    private cancelAttemptTimer(): void {
        if (this.attemptTimer) clearTimeout(this.attemptTimer);
        this.attemptTimer = null;
    }

    private expireAttempt(attemptId: number): void {
        if (attemptId !== this.attemptId) return;
        this.attemptId++;
        this.connecting = false;
        this.activeCandidateAttempt = false;
        this.cancelAttemptTimer();
        this.interruptCurrentConnection();
    }

    private cancelRetry(): void {
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = null;
        this.retryDueAt = null;
    }

    private cancelDiscovery(): void {
        if (this.discoveryTimer) clearTimeout(this.discoveryTimer);
        this.discoveryTimer = null;
        if (this.searchTimer) clearTimeout(this.searchTimer);
        this.searchTimer = null;
        this.activeCandidateFinish?.();
        this.activeCandidateFinish = null;
        this.finishBrowse?.();
        this.finishBrowse = null;
        if (this.searchId && RemoteNetwork) RemoteNetwork.cancelBrowse(this.searchId);
        this.searchId = null;
    }

    private cancelScheduledWork(): void {
        this.cancelAttemptTimer();
        this.cancelRetry();
        this.cancelDiscovery();
        this.attemptId++;
    }

    private setStatus(status: RecoveryStatus, message: string): void {
        this.status = status;
        this.message = message;
        this.notify();
    }

    private notify(): void {
        this.listeners.forEach(listener => listener(this.status, this.message));
    }

    private listeners = new Set<(status: RecoveryStatus, message: string) => void>();

    subscribe(listener: (status: RecoveryStatus, message: string) => void): () => void {
        this.listeners.add(listener);
        listener(this.status, this.message);
        return () => this.listeners.delete(listener);
    }

    getSnapshot(): RemoteRecoverySnapshot {
        return {
            status: this.status,
            message: this.message,
            targetHost: this.target?.host || null,
            intent: this.record?.intent || null,
            stopPersistenceNeedsRepair: this.stopPersistenceNeedsRepair,
        };
    }

    stop(): void {
        this.generation++;
        this.cancelScheduledWork();
        this.clearRemotePlaybackExpiry();
        this.subscriptions.forEach(cleanup => cleanup());
        this.subscriptions = [];
        this.started = false;
    }
}

export const remoteRecoveryService = new RemoteRecoveryService();
