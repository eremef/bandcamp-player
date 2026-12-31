/** @vitest-environment node */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemoteAdvertisement } from './remote-advertisement';

const state = vi.hoisted(() => ({
    published: [] as Array<{ options: unknown; service: any }>,
    bonjourOptions: [] as unknown[],
    destroyed: 0,
    failPublish: false,
}));

vi.mock('bonjour-service', async () => {
    const { EventEmitter } = await import('events');
    return {
        Bonjour: class {
            constructor(options: unknown) {
                state.bonjourOptions.push(options);
            }

            publish(options: unknown) {
                if (state.failPublish) throw new Error('mDNS unavailable');
                const service = new EventEmitter() as any;
                service.stop = vi.fn((callback?: () => void) => callback?.());
                state.published.push({ options, service });
                return service;
            }

            destroy() {
                state.destroyed++;
            }
        },
    };
});

describe('RemoteAdvertisement', () => {
    beforeEach(() => {
        state.published.length = 0;
        state.bonjourOptions.length = 0;
        state.destroyed = 0;
        state.failPublish = false;
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('publishes the Safe remote service without pairing or account data', () => {
        const advertisement = new RemoteAdvertisement();
        advertisement.start('192.168.1.20', 9999);

        expect(state.published).toHaveLength(1);
        expect(state.bonjourOptions[0]).toMatchObject({
            interface: '192.168.1.20',
            disableIPv6: true,
        });
        expect(state.published[0].options).toMatchObject({
            type: 'beta-remote',
            protocol: 'tcp',
            port: 9999,
            disableIPv6: true,
        });
        expect(JSON.stringify(state.published[0].options)).not.toMatch(/token|pairing|fingerprint|account/i);
    });

    it('withdraws the previous advertisement before refreshing it', () => {
        const advertisement = new RemoteAdvertisement();
        advertisement.start('192.168.1.20', 9999);
        const previous = state.published[0].service;
        advertisement.start('192.168.1.21', 9999);

        expect(previous.stop).toHaveBeenCalledOnce();
        expect(state.destroyed).toBe(1);
        expect(state.published).toHaveLength(2);

        advertisement.stop();
        expect(state.published[1].service.stop).toHaveBeenCalledOnce();
        expect(state.destroyed).toBe(2);
    });

    it('keeps discovery failures isolated and safe to stop', () => {
        state.failPublish = true;
        const advertisement = new RemoteAdvertisement();

        expect(() => advertisement.start('192.168.1.20', 9999)).not.toThrow();
        expect(state.published).toHaveLength(0);
        expect(state.destroyed).toBe(1);
        expect(() => advertisement.stop()).not.toThrow();
    });
});
