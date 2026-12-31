import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core';

export type RemoteNetworkTransport = 'wifi' | 'cellular' | 'other' | 'none' | 'unknown';

export interface RemoteNetworkSnapshot {
    connected: boolean;
    transport: RemoteNetworkTransport;
    ssid: string | null;
    ipv4: string | null;
    prefixLength: number | null;
    networkId: string | null;
}

export interface RemoteNetworkServiceEndpoint {
    browseId: string;
    host: string;
    port: number;
    networkId: string | null;
}

interface RemoteNetworkModuleType {
    getSnapshot(): Promise<RemoteNetworkSnapshot>;
    startBrowse(browseId: string, timeoutMs: number): void;
    cancelBrowse(browseId: string): void;
    requestWifiIdentityPermission?(): Promise<boolean>;
    addListener(event: 'linkChanged', listener: (event: RemoteNetworkSnapshot) => void): EventSubscription;
    addListener(event: 'serviceFound', listener: (event: RemoteNetworkServiceEndpoint) => void): EventSubscription;
    addListener(event: 'browseFinished', listener: (event: { browseId: string }) => void): EventSubscription;
}

export const RemoteNetwork = requireOptionalNativeModule<RemoteNetworkModuleType>('RemoteNetwork');
