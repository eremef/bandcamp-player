import { randomBytes } from 'crypto';
import { Bonjour, type Service } from 'bonjour-service';

export class RemoteAdvertisement {
    private bonjour: Bonjour | null = null;
    private service: Service | null = null;

    start(address: string, port: number): void {
        this.stop();
        try {
            const bonjourOptions = { disableIPv6: true, interface: address };
            const bonjour = new Bonjour(bonjourOptions, () => {
                console.warn('[RemoteAdvertisement] Local discovery is unavailable.');
            });
            this.bonjour = bonjour;
            this.service = bonjour.publish({
                name: `Beta Player Remote ${randomBytes(4).toString('hex')}`,
                type: 'beta-remote',
                protocol: 'tcp',
                port,
                disableIPv6: true,
            });
            this.service.on('error', () => {
                console.warn('[RemoteAdvertisement] Local discovery is unavailable.');
            });
        } catch {
            console.warn('[RemoteAdvertisement] Local discovery is unavailable.');
            this.stop();
        }
    }

    stop(): void {
        const service = this.service;
        const bonjour = this.bonjour;
        this.service = null;
        this.bonjour = null;

        const destroy = () => {
            if (!bonjour) return;
            try {
                bonjour.destroy();
            } catch {
                console.warn('[RemoteAdvertisement] Could not close local discovery.');
            }
        };

        if (service?.stop) {
            try {
                service.stop(destroy);
                return;
            } catch {
                console.warn('[RemoteAdvertisement] Could not withdraw local discovery.');
            }
        }
        destroy();
    }
}
