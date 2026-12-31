import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { PermissionsAndroid } from 'react-native';
import ConnectScreen from '../../app/index';

const mockStore = {
    connect: jest.fn(),
    disconnectRemote: jest.fn().mockResolvedValue(undefined),
    setHostIp: jest.fn(),
    hostIp: '',
    connectionStatus: 'disconnected',
    recentIps: [] as string[],
    autoConnect: jest.fn().mockResolvedValue(undefined),
    removeRecentIp: jest.fn(),
    startScan: jest.fn(),
    isScanning: false,
    mode: 'remote',
    setMode: jest.fn(),
    auth: { isAuthenticated: false, user: null },
    currentTrack: null,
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
    message: 'Waiting for Wi-Fi.',
    targetHost: null,
    intent: 'enabled',
    stopPersistenceNeedsRepair: false,
};
const mockRecoveryListeners = new Set<() => void>();
const mockWebSocketHandlers = new Map<string, (...args: unknown[]) => void>();
const mockRetryStopPersistence = jest.fn();

jest.mock('../../store', () => ({
    useStore: Object.assign(jest.fn(() => mockStore), { getState: () => mockStore }),
}));

jest.mock('../../services/WebSocketService', () => ({
    webSocketService: {
        on: jest.fn((event: string, handler: (...args: unknown[]) => void) => {
            mockWebSocketHandlers.set(event, handler);
            return () => mockWebSocketHandlers.delete(event);
        }),
        isConnected: jest.fn(() => false),
    },
}));

jest.mock('../../services/remote-recovery', () => ({
    remoteRecoveryService: {
        beginManualSelection: jest.fn(),
        cancelManualSelection: jest.fn(),
        getSnapshot: () => mockRecoverySnapshot,
        subscribe: (listener: () => void) => {
            mockRecoveryListeners.add(listener);
            listener();
            return () => mockRecoveryListeners.delete(listener);
        },
        retryStopPersistence: (...args: unknown[]) => mockRetryStopPersistence(...args),
    },
}));

jest.mock('../../modules/remote-network', () => ({ RemoteNetwork: {} }));

jest.mock('expo-router', () => ({
    useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
}));

jest.mock('react-native-safe-area-context', () => ({
    useSafeAreaInsets: () => ({ top: 0, bottom: 0 }),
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

describe('remote connection status controls', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockRecoveryListeners.clear();
        mockWebSocketHandlers.clear();
        mockStore.hostIp = '';
        mockStore.connectionStatus = 'disconnected';
        mockRecoverySnapshot = {
            status: 'waiting',
            message: 'Waiting for Wi-Fi.',
            targetHost: null,
            intent: 'enabled',
            stopPersistenceNeedsRepair: false,
        };
    });

    it('keeps Disconnect and manual connection available while waiting without a host IP', async () => {
        const screen = await render(<ConnectScreen />);

        const disconnect = await waitFor(() => screen.getByLabelText('Disconnect remote desktop'));
        expect(disconnect).toBeTruthy();
        expect(await waitFor(() => screen.getByText('Waiting for Wi-Fi.'))).toBeTruthy();

        await act(async () => fireEvent.press(disconnect));
        expect(mockStore.disconnectRemote).toHaveBeenCalledTimes(1);

        await act(async () => fireEvent.press(screen.getByLabelText('Connect to a desktop manually')));
        expect(screen.getByPlaceholderText('Pairing code or paired desktop IP')).toBeTruthy();
    });

    it('shows the saved target, stopped state and durable save retry', async () => {
        mockRecoverySnapshot = {
            status: 'stopped',
            message: 'Disconnect could not be saved.',
            targetHost: '192.168.1.40',
            intent: 'stopped',
            stopPersistenceNeedsRepair: true,
        };
        const screen = await render(<ConnectScreen />);

        expect(await waitFor(() => screen.getByText('Target desktop: 192.168.1.40'))).toBeTruthy();
        expect(screen.getByText('Disconnected. Automatic reconnection is off.')).toBeTruthy();
        await act(async () => fireEvent.press(screen.getByLabelText('Retry saving remote disconnect')));
        expect(mockRetryStopPersistence).toHaveBeenCalledTimes(1);
    });

    it('does not request Wi-Fi identity permission while automatic recovery is waiting', async () => {
        const requestPermission = jest.spyOn(PermissionsAndroid, 'request').mockResolvedValue('granted' as never);

        await render(<ConnectScreen />);

        expect(requestPermission).not.toHaveBeenCalled();
        requestPermission.mockRestore();
    });

    it.each(['connecting', 'searching', 'waiting'] as const)('shows recovery controls and target during %s without hostIp', async (status) => {
        mockRecoverySnapshot = {
            status,
            message: 'Recovery is active.',
            targetHost: '192.168.1.40',
            intent: 'enabled',
            stopPersistenceNeedsRepair: false,
        };
        const screen = await render(<ConnectScreen />);

        expect(await waitFor(() => screen.getByText('Target desktop: 192.168.1.40'))).toBeTruthy();
        expect(screen.getByLabelText('Disconnect remote desktop')).toBeTruthy();
        expect(screen.getByLabelText('Connect to a desktop manually')).toBeTruthy();
    });

    it('updates the accessible connection status as recovery stops and manual connection is restored', async () => {
        const screen = await render(<ConnectScreen />);

        expect(await waitFor(() => screen.getByText('Waiting for Wi-Fi.'))).toBeTruthy();
        mockRecoverySnapshot = {
            status: 'connecting',
            message: 'Reconnecting to the paired desktop…',
            targetHost: '192.168.1.40',
            intent: 'enabled',
            stopPersistenceNeedsRepair: false,
        };
        await act(async () => mockRecoveryListeners.forEach(listener => listener()));

        expect(screen.getByText('Reconnecting to the paired desktop…')).toBeTruthy();
        expect(screen.getByLabelText('Disconnect remote desktop')).toBeTruthy();

        mockRecoverySnapshot = {
            status: 'stopped',
            message: 'Automatic reconnection is off.',
            targetHost: '192.168.1.40',
            intent: 'stopped',
            stopPersistenceNeedsRepair: false,
        };
        await act(async () => mockRecoveryListeners.forEach(listener => listener()));

        expect(screen.getByText('Disconnected. Automatic reconnection is off.')).toBeTruthy();
        expect(screen.getByLabelText('Connect to a desktop manually')).toBeTruthy();
    });

    it('suppresses an automatic transport error from the manual error area', async () => {
        const screen = await render(<ConnectScreen />);
        await waitFor(() => expect(mockWebSocketHandlers.has('connection-error')).toBe(true));

        await act(async () => mockWebSocketHandlers.get('connection-error')?.('Stale automatic socket failure'));
        expect(screen.queryByText('Stale automatic socket failure')).toBeNull();
    });
});
