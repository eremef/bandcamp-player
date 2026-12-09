import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';
import DiscoverScreen from '../../app/discover';

const mockNavigate = jest.fn(() => true);
const mockStopPreview = jest.fn<Promise<'stopped' | 'unconfirmed'>, []>();
const mockBrowserHandle = {
    navigateTo: mockNavigate,
    goBack: jest.fn(),
    goBackTo: jest.fn(async () => true),
    canGoBack: jest.fn(() => true),
    reload: jest.fn(),
    stopPreview: mockStopPreview,
};

jest.mock('expo-router', () => ({ useFocusEffect: jest.fn(), useRouter: () => ({ push: jest.fn(), back: jest.fn() }) }));
jest.mock('expo-clipboard', () => ({ getStringAsync: jest.fn() }));
jest.mock('expo-web-browser', () => ({ openBrowserAsync: jest.fn() }));
jest.mock('../../services/DiscoveryPreviewPauseService', () => ({
    discoveryPreviewPauseService: { observe: jest.fn(), setActive: jest.fn() },
}));
jest.mock('../../components/discovery/DiscoveryBrowser', () => ({
    DiscoveryBrowser: (() => {
        const ReactModule = jest.requireActual('react') as typeof React;
        const { View } = jest.requireActual('react-native');
        return ReactModule.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
            ReactModule.useImperativeHandle(ref, () => mockBrowserHandle);
            return ReactModule.createElement(View, { ...props, testID: 'discovery-browser' });
        });
    })(),
}));

const mockObserve = jest.requireMock('../../services/DiscoveryPreviewPauseService').discoveryPreviewPauseService.observe as jest.Mock;

const baseObservation = {
    visitId: 'discover-visit-1',
    documentGeneration: 1,
    mediaId: 'media-1',
    playing: true,
    muted: false,
    paused: false,
    ended: false,
    position: 4.2,
};

describe('Discover embedded preview recovery', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockNavigate.mockReturnValue(true);
        mockStopPreview.mockResolvedValue('stopped');
        mockObserve.mockResolvedValue(null);
    });

    it.each([
        ['failed start', { ...baseObservation, playing: false, paused: true }],
        ['muted start', { ...baseObservation, muted: true }],
    ])('does not show a pause warning for a %s', async (_label, observation) => {
        await render(<DiscoverScreen />);

        await fireEvent(screen.getByTestId('discovery-browser'), 'onPreviewObservation', observation);

        expect(mockObserve).toHaveBeenCalledWith(observation);
        expect(screen.queryByRole('alert')).toBeNull();
        expect(screen.queryByRole('button', { name: 'Stop Preview' })).toBeNull();
    });

    it('shows Stop Preview after an unconfirmed pause and recovers the saved results address when stop fails', async () => {
        const resultsUrl = 'https://bandcamp.com/discover/ambient+drone';
        mockObserve.mockResolvedValueOnce('unconfirmed');
        mockStopPreview.mockResolvedValueOnce('unconfirmed');
        await render(<DiscoverScreen />);

        await fireEvent(screen.getByTestId('discovery-browser'), 'onDestinationChange', resultsUrl);
        await fireEvent(screen.getByTestId('discovery-browser'), 'onPreviewObservation', baseObservation);

        expect(await screen.findByText(/Beta Player could not confirm the pause/)).toBeOnTheScreen();
        await fireEvent.press(screen.getByText('Stop Preview'));

        expect(screen.getByText(/position may be lost/i)).toBeOnTheScreen();
        expect(screen.getByTestId('discovery-browser').props.initialUrl).toBe(resultsUrl);
        expect(screen.getByTestId('discovery-browser').props.resetToken).toBe(1);
    });
});
