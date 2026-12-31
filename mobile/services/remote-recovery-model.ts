import type { RemoteSecurityMode } from './remote-security-mode';
import type { RemoteNetworkServiceEndpoint, RemoteNetworkSnapshot } from '../modules/remote-network';

export type RecoveryIntent = 'enabled' | 'stopped' | 'blocked';

export interface RecoveryTarget {
    host: string;
    port: number;
    mode: RemoteSecurityMode;
    credentialHost: string;
    expectedDeviceId: string | null;
    ssid: string | null;
    network: string | null;
    prefixLength: number | null;
    unsafeBindingRef?: string | null;
}

export interface RecoveryRecord {
    version: 1;
    intent: RecoveryIntent;
    target: RecoveryTarget | null;
    reason: string | null;
}

export type RecoveryStatus = 'idle' | 'ready' | 'waiting' | 'connecting' | 'searching' | 'blocked' | 'stopped';

export function parseRecoveryRecord(raw: string | null): RecoveryRecord | null {
    if (!raw) return null;
    try {
        const value: unknown = JSON.parse(raw);
        if (!value || typeof value !== 'object') return null;
        const record = value as Partial<RecoveryRecord>;
        if (record.version !== 1 || !['enabled', 'stopped', 'blocked'].includes(record.intent || '')) return null;
        if (record.target !== null && record.target !== undefined) {
            const target = record.target as Partial<RecoveryTarget>;
            if (!isLanIpv4(target.host) || !Number.isInteger(target.port) || (target.port as number) < 1 || (target.port as number) > 65535) return null;
            if (target.mode !== 'safe' && target.mode !== 'unsafe') return null;
            if (!isLanIpv4(target.credentialHost) || (target.expectedDeviceId !== null && typeof target.expectedDeviceId !== 'string')) return null;
            if ((target.ssid !== null && typeof target.ssid !== 'string') ||
                (target.network !== null && !isLanIpv4(target.network)) ||
                target.prefixLength === undefined || (target.prefixLength !== null &&
                    (!Number.isInteger(target.prefixLength) || target.prefixLength < 1 || target.prefixLength > 32))) return null;
            if (target.unsafeBindingRef !== undefined && target.unsafeBindingRef !== null &&
                (typeof target.unsafeBindingRef !== 'string' || !/^unsafe_[a-z0-9_-]+$/i.test(target.unsafeBindingRef))) return null;
            const hasUnsafeBinding = target.ssid !== null || target.network !== null || target.prefixLength !== null;
            if (hasUnsafeBinding && (typeof target.ssid !== 'string' || target.ssid.length === 0 || !target.network ||
                target.prefixLength === null || ipv4Network(target.network, target.prefixLength) !== target.network)) return null;
            if (target.mode === 'safe' && (hasUnsafeBinding || target.unsafeBindingRef)) return null;
        }
        return { version: 1, intent: record.intent as RecoveryIntent, target: record.target ? { ...record.target, unsafeBindingRef: record.target.unsafeBindingRef || null } : null, reason: typeof record.reason === 'string' ? record.reason : null };
    } catch {
        return null;
    }
}

export function isLanIpv4(value: unknown): value is string {
    if (typeof value !== 'string') return false;
    const parts = value.split('.');
    if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part))) return false;
    const octets = parts.map(Number);
    if (octets.some(part => part < 0 || part > 255) || octets[0] === 0 || octets[0] >= 224) return false;
    return octets[0] === 10 || octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31 || octets[0] === 192 && octets[1] === 168 || octets[0] === 169 && octets[1] === 254;
}

export function ipv4Network(ip: string, prefixLength: number): string | null {
    if (!isLanIpv4(ip) || !Number.isInteger(prefixLength) || prefixLength < 1 || prefixLength > 32) return null;
    const value = ip.split('.').map(Number).reduce((result, part) => (result << 8) | part, 0) >>> 0;
    const mask = (0xffffffff << (32 - prefixLength)) >>> 0;
    const network = (value & mask) >>> 0;
    return [network >>> 24, network >>> 16 & 255, network >>> 8 & 255, network & 255].join('.');
}

export function isRecoveryEligible(target: RecoveryTarget, current: RemoteNetworkSnapshot): boolean {
    if (!current.connected || current.transport !== 'wifi' || !isLanIpv4(current.ipv4)) return false;
    if (target.mode === 'safe') return typeof current.networkId === 'string' && current.networkId.length > 0;
    return !!current.ssid && current.ssid !== '<unknown ssid>' && target.ssid === current.ssid &&
        current.prefixLength !== null && current.prefixLength === target.prefixLength &&
        ipv4Network(current.ipv4, current.prefixLength) === target.network;
}

export function rotateRecoveryCandidates(
    endpoints: RemoteNetworkServiceEndpoint[],
    targetHost: string,
    excludedHosts: Set<string>,
    cursor: number,
    limit = 3,
    targetPort?: number,
): { candidates: RemoteNetworkServiceEndpoint[]; nextCursor: number } {
    const sorted = endpoints
        .filter(endpoint => !(endpoint.host === targetHost && (targetPort === undefined || endpoint.port === targetPort)) &&
            !excludedHosts.has(recoveryEndpointKey(endpoint.host, endpoint.port)) && isLanIpv4(endpoint.host) && endpoint.port >= 1 && endpoint.port <= 65535)
        .sort((left, right) => {
            const leftAddress = left.host.split('.').map(Number);
            const rightAddress = right.host.split('.').map(Number);
            for (let index = 0; index < 4; index++) {
                const difference = leftAddress[index] - rightAddress[index];
                if (difference) return difference;
            }
            return left.port - right.port;
        });
    if (sorted.length === 0) return { candidates: [], nextCursor: 0 };
    const start = ((cursor % sorted.length) + sorted.length) % sorted.length;
    const rotated = sorted.slice(start).concat(sorted.slice(0, start));
    const candidates = rotated.slice(0, Math.max(0, limit));
    return { candidates, nextCursor: (start + Math.max(1, candidates.length)) % sorted.length };
}

export function recoveryEndpointKey(host: string, port: number): string {
    return `${host}:${port}`;
}
