import React from 'react';
import { fireEvent, render, screen, userEvent } from '@testing-library/react-native';
import * as WebBrowser from 'expo-web-browser';
import DiscoverScreen from '../../app/discover';

const mockNavigate = jest.fn();

jest.mock('expo-router', () => ({ useFocusEffect: jest.fn(), useRouter: () => ({ push: jest.fn(), back: jest.fn() }) }));
jest.mock('expo-web-browser', () => ({ openBrowserAsync: jest.fn() }));
jest.mock('expo-clipboard', () => ({ getStringAsync: jest.fn() }));
jest.mock('../../services/DiscoveryPreviewPauseService', () => ({ discoveryPreviewPauseService: { setActive: jest.fn() } }));
jest.mock('../../components/discovery/DiscoveryBrowser', () => ({
    DiscoveryBrowser: (() => {
        const ReactModule = jest.requireActual('react') as typeof React;
        const { View } = jest.requireActual('react-native');
        return ReactModule.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
            ReactModule.useImperativeHandle(ref, () => ({ navigateTo: mockNavigate }));
            return ReactModule.createElement(View, { ...props, testID: 'discovery-browser' });
        });
    })(),
}));

describe('Discover browse', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockNavigate.mockReturnValue(true);
        jest.mocked(WebBrowser.openBrowserAsync).mockResolvedValue({ type: 'opened' } as Awaited<ReturnType<typeof WebBrowser.openBrowserAsync>>);
    });

    it('opens the public Discover page and uses a committed filter destination for browser fallback', async () => {
        const user = userEvent.setup();
        const filterUrl = 'https://bandcamp.com/discover/ambient+drone';
        await render(<DiscoverScreen />);

        expect(screen.getByTestId('discovery-browser').props.initialUrl).toBe('https://bandcamp.com/discover');
        await user.press(screen.getByRole('button', { name: 'Discover' }));
        expect(mockNavigate).toHaveBeenLastCalledWith('https://bandcamp.com/discover');

        await fireEvent(screen.getByTestId('discovery-browser'), 'onDestinationChange', filterUrl);
        expect(screen.getByTestId('discovery-browser').props.initialUrl).toBe(filterUrl);
        await user.press(screen.getByRole('button', { name: 'Open in browser' }));
        expect(WebBrowser.openBrowserAsync).toHaveBeenLastCalledWith(filterUrl);
    });

    it('keeps empty results in the browser and reports failed navigation separately', async () => {
        const user = userEvent.setup();
        const emptyResultsUrl = 'https://bandcamp.com/search?q=no%20matches';
        const failedUrl = 'https://bandcamp.com/search?q=fixture%20failure';
        await render(<DiscoverScreen />);

        await fireEvent(screen.getByTestId('discovery-browser'), 'onDestinationChange', emptyResultsUrl);
        expect(screen.getByTestId('discovery-browser').props.initialUrl).toBe(emptyResultsUrl);
        expect(screen.queryByText('Bandcamp could not load this page.')).not.toBeOnTheScreen();

        await fireEvent(screen.getByTestId('discovery-browser'), 'onFailure', failedUrl);
        expect(screen.getByText('Bandcamp could not load this page.')).toBeOnTheScreen();
        await user.press(screen.getByText('Retry'));
        expect(mockNavigate).toHaveBeenLastCalledWith(failedUrl);
    });
});
