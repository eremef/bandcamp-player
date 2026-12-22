import { act, fireEvent, render } from '@testing-library/react-native';
import SettingsScreen from '../../app/settings';

const mockRouter = {
    back: jest.fn(),
    replace: jest.fn(),
    push: jest.fn(),
};

const mockStore = {
    mode: 'standalone',
    hostIp: '',
    desktopSocketConnected: false,
    disconnectRemote: jest.fn().mockResolvedValue(undefined),
    isSimulationMode: false,
    toggleSimulationMode: jest.fn(),
    lastfmState: {
        sessionStatus: 'logged-out',
        isConnected: false,
        deliveryStatus: 'idle',
        pendingCount: 0,
    },
    scrobblingEnabled: false,
    disconnectLastfm: jest.fn(),
    toggleScrobbling: jest.fn(),
    includeWishlistInCollection: false,
    toggleIncludeWishlistInCollection: jest.fn(),
    dedupeEnabled: false,
    setDedupeEnabled: jest.fn(),
    crossfadeEnabled: false,
    setCrossfadeEnabled: jest.fn(),
    crossfadeDuration: 0,
    setCrossfadeDuration: jest.fn(),
    theme: 'system',
    setTheme: jest.fn(),
    offlineMode: false,
    setOfflineMode: jest.fn(),
    downloadWifiOnly: true,
    toggleDownloadWifiOnly: jest.fn(),
    cacheSize: 0,
    cacheSizeLimit: 1024,
    setCacheSizeLimit: jest.fn(),
    clearCache: jest.fn(),
    floatingPlayerEnabled: false,
    toggleFloatingPlayer: jest.fn(),
    swipeTabsEnabled: true,
    setSwipeTabsEnabled: jest.fn(),
    playlistSyncEnabled: false,
    playlistSyncMode: 'two-way',
    togglePlaylistSync: jest.fn(),
};

type MockRecoverySnapshot = {
    status: 'idle' | 'ready' | 'waiting' | 'connecting' | 'searching' | 'blocked' | 'stopped';
    message: string;
    targetHost: string | null;
    intent: 'enabled' | 'stopped' | 'blocked' | null;
    stopPersistenceNeedsRepair: boolean;
};
let mockRecoverySnapshot: MockRecoverySnapshot = {
    status: 'waiting',
    message: 'Reconnecting to the paired desktop…',
    targetHost: null,
    intent: 'enabled',
    stopPersistenceNeedsRepair: false,
};
const mockRecoveryListeners = new Set<() => void>();
const mockRetryStopPersistence = jest.fn();

jest.mock('../../store', () => ({
    useStore: jest.fn(() => mockStore),
}));

jest.mock('../../services/remote-recovery', () => ({
    remoteRecoveryService: {
        getSnapshot: () => mockRecoverySnapshot,
        subscribe: (listener: () => void) => {
            mockRecoveryListeners.add(listener);
            listener();
            return () => mockRecoveryListeners.delete(listener);
        },
        retryStopPersistence: (...args: unknown[]) => mockRetryStopPersistence(...args),
    },
}));

jest.mock('expo-router', () => ({
    useRouter: () => mockRouter,
}));

jest.mock('../../theme', () => ({
    useTheme: () => ({
        accent: '#0896af',
        background: '#121212',
        card: '#222222',
        border: '#333333',
        input: '#1e1e1e',
        text: '#ffffff',
        textSecondary: '#aaaaaa',
    }),
}));

jest.mock('@shared/remote-config.service', () => ({
    remoteConfigService: { fetchLatestConfig: jest.fn(), get: () => ({ version: 'test' }) },
}));

describe('remote settings controls', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockRecoveryListeners.clear();
        mockStore.mode = 'standalone';
        mockStore.hostIp = '';
        mockStore.desktopSocketConnected = false;
        mockRecoverySnapshot = {
            status: 'waiting',
            message: 'Reconnecting to the paired desktop…',
            targetHost: null,
            intent: 'enabled',
            stopPersistenceNeedsRepair: false,
        };
    });

    it('keeps remote Disconnect and manual Connect accessible during recovery in Standalone', async () => {
        const screen = await render(<SettingsScreen />);

        expect(screen.getByText('Reconnecting to the paired desktop…')).toBeTruthy();
        await act(async () => fireEvent.press(screen.getByLabelText('Disconnect remote desktop')));
        expect(mockStore.disconnectRemote).toHaveBeenCalledTimes(1);

        await act(async () => fireEvent.press(screen.getByLabelText('Connect to a desktop manually')));
        expect(mockRouter.replace).toHaveBeenCalledWith('/');
    });

    it('shows stopped status and a Retry action when saving Disconnect needs repair', async () => {
        mockRecoverySnapshot = {
            status: 'stopped',
            message: '',
            targetHost: '192.168.1.40',
            intent: 'stopped',
            stopPersistenceNeedsRepair: true,
        };
        const screen = await render(<SettingsScreen />);

        expect(screen.getByText('Target desktop 192.168.1.40')).toBeTruthy();
        expect(screen.getByText(/Remote recovery is stopped/)).toBeTruthy();
        expect(screen.getByText(/Secure Mode advertises a local LAN service/)).toBeTruthy();
        await act(async () => fireEvent.press(screen.getByLabelText('Retry saving remote disconnect')));
        expect(mockRetryStopPersistence).toHaveBeenCalledTimes(1);
    });
});
