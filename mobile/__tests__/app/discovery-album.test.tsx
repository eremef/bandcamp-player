import React from 'react';
import { fireEvent, render, screen, userEvent, act, waitFor } from '@testing-library/react-native';
import { useStore } from '../../store';
import DiscoverScreen from '../../app/discover';
import DiscoveryAlbumScreen from '../../app/discovery-album';
import { discoveryAlbumService } from '../../services/DiscoveryAlbumService';
import { discoveryTestAlbumReply, DISCOVERY_TEST_ALBUM, DISCOVERY_TEST_RESULTS } from '../../test-fixtures/discovery';

const mockPush = jest.fn();
const mockBack = jest.fn();
const mockUseLocalSearchParams = jest.fn();
const mockFocus = { current: null as (() => void | (() => void)) | null };
const mockBrowserProps = { current: null as Record<string, any> | null };
const mockBrowserHandle = {
    navigateTo: jest.fn(() => true),
    goBack: jest.fn(),
    goBackTo: jest.fn(async () => true),
    canGoBack: jest.fn(() => true),
    reload: jest.fn(),
    stopPreview: jest.fn(async () => 'stopped' as const),
};
jest.mock('expo-router', () => ({
    useRouter: () => ({ push: mockPush, back: mockBack }),
    useLocalSearchParams: () => mockUseLocalSearchParams(),
    useFocusEffect: (callback: () => void | (() => void)) => {
        mockFocus.current = callback;
    },
}));

jest.mock('../../components/discovery/DiscoveryBrowser', () => ({
    DiscoveryBrowser: (() => {
        const react = jest.requireActual('react') as typeof React;
        const { View } = jest.requireActual('react-native');
        return react.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
            mockBrowserProps.current = props;
            react.useImperativeHandle(ref, () => mockBrowserHandle);
            return react.createElement(View, { ...props, testID: 'discovery-browser' });
        });
    })(),
}));

jest.mock('../../services/DiscoveryPreviewPauseService', () => ({
    discoveryPreviewPauseService: { setActive: jest.fn(), observe: jest.fn() },
}));

jest.mock('../../services/DiscoveryAlbumService', () => ({
    discoveryAlbumService: { open: jest.fn(), applyAction: jest.fn(), cancelAll: jest.fn() },
}));

describe('Discovery album navigation', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockFocus.current = null;
        mockBrowserProps.current = null;
        mockBrowserHandle.goBackTo.mockResolvedValue(true);
        jest.mocked(discoveryAlbumService.open).mockResolvedValue({
            status: 'ok',
            eligibility: 'native-playable',
            album: {
                ...discoveryTestAlbumReply.album,
                trackCount: 2,
                tracks: [
                    { id: '601-1', title: 'First Signal', artist: 'Fixture Artist', album: 'Signal Path', duration: 120, artworkUrl: '', streamUrl: '', bandcampUrl: DISCOVERY_TEST_ALBUM, isCached: false },
                    { id: '601-2', title: 'Second Signal', artist: 'Fixture Artist', album: 'Signal Path', duration: 130, artworkUrl: '', streamUrl: '', bandcampUrl: DISCOVERY_TEST_ALBUM, isCached: false },
                ],
            },
        });
        jest.mocked(discoveryAlbumService.applyAction).mockResolvedValue({ status: 'ok' });
        mockUseLocalSearchParams.mockReturnValue({ url: DISCOVERY_TEST_ALBUM });
        useStore.setState({ mode: 'standalone' });
        global.requestAnimationFrame = ((callback: FrameRequestCallback) => {
            callback(0);
            return 0;
        }) as typeof global.requestAnimationFrame;
    });

    it.each([
        { route: 'direct', destinations: [DISCOVERY_TEST_RESULTS, DISCOVERY_TEST_ALBUM] },
        { route: 'multi-hop', destinations: [DISCOVERY_TEST_RESULTS, 'https://fixture.bandcamp.com/music', DISCOVERY_TEST_ALBUM] },
    ])('pushes album details and restores the same results anchor after a $route route', async ({ destinations }) => {
        const user = userEvent.setup();
        await render(<DiscoverScreen />);

        const browser = screen.getByTestId('discovery-browser');
        const focusEffect = mockFocus.current;
        expect(focusEffect).toBeTruthy();
        let mountCleanup: void | (() => void);
        await act(() => { mountCleanup = focusEffect?.(); });

        for (const destination of destinations) {
            await fireEvent(browser, 'onDestinationChange', destination);
        }

        await user.press(screen.getByRole('button', { name: 'Open album in Beta Player' }));
        expect(mockPush).toHaveBeenCalledWith({ pathname: '/discovery-album', params: { url: DISCOVERY_TEST_ALBUM } });

        await act(() => { mountCleanup?.(); });
        let returnCleanup: void | (() => void);
        await act(() => { returnCleanup = focusEffect?.(); });
        await waitFor(() => expect(mockBrowserHandle.goBackTo).toHaveBeenCalledWith(DISCOVERY_TEST_RESULTS));
        await act(() => { returnCleanup?.(); });
    });

    it('reopens the saved results address after WebView process loss and discloses possible position loss', async () => {
        await render(<DiscoverScreen />);
        const browser = screen.getByTestId('discovery-browser');
        await fireEvent(browser, 'onDestinationChange', DISCOVERY_TEST_RESULTS);
        await fireEvent(browser, 'onProcessLoss');

        expect(screen.getByText('Browser closed unexpectedly. Reopen last results? Scroll position may be lost.')).toBeOnTheScreen();
        await fireEvent.press(screen.getByText('Browser closed unexpectedly. Reopen last results? Scroll position may be lost.'));

        expect(mockBrowserProps.current?.initialUrl).toBe(DISCOVERY_TEST_RESULTS);
        expect(mockBrowserProps.current?.resetToken).toBe(1);
    });

    it('does not start playback until the listener explicitly requests it', async () => {
        const user = userEvent.setup();
        await render(<DiscoveryAlbumScreen />);

        expect(await screen.findByText('Signal Path')).toBeOnTheScreen();
        expect(discoveryAlbumService.applyAction).not.toHaveBeenCalled();

        await user.press(screen.getByRole('button', { name: 'Play album' }));
        expect(discoveryAlbumService.applyAction).toHaveBeenCalledWith(
            DISCOVERY_TEST_ALBUM,
            'play-album',
            expect.objectContaining({ title: 'Signal Path' }),
        );
        expect(mockBack).toHaveBeenCalled();
    });
});
