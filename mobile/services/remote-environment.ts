import { AppState, Platform } from 'react-native';
import { RemoteNetwork, type RemoteNetworkSnapshot } from '../modules/remote-network';

const UNKNOWN: RemoteNetworkSnapshot = { connected: false, transport: 'unknown', ssid: null, ipv4: null, prefixLength: null, networkId: null };

export async function sampleRemoteNetwork(): Promise<RemoteNetworkSnapshot> {
    if (Platform.OS === 'web' || !RemoteNetwork) return UNKNOWN;
    try {
        return await RemoteNetwork.getSnapshot();
    } catch {
        return UNKNOWN;
    }
}

export function observeRemoteNetwork(onChange: (snapshot: RemoteNetworkSnapshot) => void): () => void {
    if (!RemoteNetwork) return () => undefined;
    const subscription = RemoteNetwork.addListener('linkChanged', onChange);
    return () => subscription.remove();
}

export function currentAppState(): 'active' | 'background' {
    return AppState.currentState === 'active' ? 'active' : 'background';
}
