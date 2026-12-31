import { describe, expect, it } from '@jest/globals';
import { ipv4Network, isLanIpv4, isRecoveryEligible, parseRecoveryRecord, recoveryEndpointKey, rotateRecoveryCandidates, type RecoveryTarget } from '../../services/remote-recovery-model';

const target: RecoveryTarget = {
    host: '192.168.10.12',
    port: 9999,
    mode: 'unsafe',
    credentialHost: '192.168.10.12',
    expectedDeviceId: null,
    ssid: 'Home',
    network: '192.168.10.0',
    prefixLength: 24,
};

describe('remote recovery eligibility', () => {
    it('accepts only private LAN IPv4 hosts', () => {
        expect(isLanIpv4('192.168.10.2')).toBe(true);
        expect(isLanIpv4('172.32.0.1')).toBe(false);
        expect(isLanIpv4('224.0.0.1')).toBe(false);
        expect(isLanIpv4('192.168.1.999')).toBe(false);
    });

    it('computes IPv4 network address from the exact prefix', () => {
        expect(ipv4Network('192.168.10.12', 24)).toBe('192.168.10.0');
        expect(ipv4Network('192.168.10.12', 16)).toBe('192.168.0.0');
        expect(ipv4Network('192.168.10.12', 33)).toBeNull();
    });

    it('requires both the selected Wi-Fi name and subnet in Unsafe mode', () => {
        const base = { connected: true, transport: 'wifi' as const, ssid: 'Home', ipv4: '192.168.10.20', prefixLength: 24, networkId: 'wifi-a' };
        expect(isRecoveryEligible(target, base)).toBe(true);
        expect(isRecoveryEligible(target, { ...base, networkId: 'wifi-mesh-b' })).toBe(true);
        expect(isRecoveryEligible(target, { ...base, ssid: 'Guest' })).toBe(false);
        expect(isRecoveryEligible(target, { ...base, ipv4: '192.168.11.20' })).toBe(false);
        expect(isRecoveryEligible(target, { ...base, ssid: null })).toBe(false);
        expect(isRecoveryEligible(target, { ...base, transport: 'cellular' })).toBe(false);
    });

    it('allows Safe recovery on any Wi-Fi but not cellular', () => {
        const safe = { ...target, mode: 'safe' as const };
        const base = { connected: true, transport: 'wifi' as const, ssid: null, ipv4: '10.0.0.20', prefixLength: 24, networkId: 'wifi-a' };
        expect(isRecoveryEligible(safe, base)).toBe(true);
        expect(isRecoveryEligible(safe, { ...base, networkId: null })).toBe(false);
        expect(isRecoveryEligible(safe, { ...base, transport: 'cellular' })).toBe(false);
    });

    it('rejects malformed or incomplete persisted targets', () => {
        expect(parseRecoveryRecord('{')).toBeNull();
        expect(parseRecoveryRecord(JSON.stringify({ version: 1, intent: 'enabled', target: { ...target, port: 70000 } }))).toBeNull();
        expect(parseRecoveryRecord(JSON.stringify({ version: 1, intent: 'stopped', target: null, reason: null }))?.intent).toBe('stopped');
    });

    it('rotates through bounded Safe discovery candidates in numeric address order', () => {
        const endpoints = ['192.168.10.2', '192.168.10.10', '192.168.10.3', '192.168.10.4', '192.168.10.5', '192.168.10.6', '192.168.10.7']
            .map(host => ({ browseId: 'browse', host, port: 9999, networkId: 'wifi-a' }));
        const excluded = new Set([recoveryEndpointKey('192.168.10.10', 9999)]);
        const first = rotateRecoveryCandidates(endpoints, '192.168.10.4', excluded, 0);
        const second = rotateRecoveryCandidates(endpoints, '192.168.10.4', excluded, first.nextCursor);

        expect(first.candidates.map(item => item.host)).toEqual(['192.168.10.2', '192.168.10.3', '192.168.10.5']);
        expect(second.candidates.map(item => item.host)).toEqual(['192.168.10.6', '192.168.10.7', '192.168.10.2']);
    });

    it('excludes a different CA by endpoint while allowing another port on that host', () => {
        const endpoints = [
            { browseId: 'browse', host: '192.168.10.2', port: 9999, networkId: 'wifi-a' },
            { browseId: 'browse', host: '192.168.10.2', port: 10000, networkId: 'wifi-a' },
        ];
        const rotation = rotateRecoveryCandidates(
            endpoints,
            '192.168.10.12',
            new Set([recoveryEndpointKey('192.168.10.2', 9999)]),
            0,
            3,
            9999,
        );

        expect(rotation.candidates.map(endpoint => endpoint.port)).toEqual([10000]);
    });
});
