import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { Alert } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import * as Clipboard from 'expo-clipboard';
import DiscoverScreen from '../../app/discover';

const mockNavigate = jest.fn();
const mockPush = jest.fn();

jest.mock('expo-router', () => ({ useFocusEffect: jest.fn(), useRouter: () => ({ push: mockPush, back: jest.fn() }) }));
jest.mock('expo-web-browser', () => ({ openBrowserAsync: jest.fn() }));
jest.mock('expo-clipboard', () => ({ getStringAsync: jest.fn() }));
jest.mock('../../services/DiscoveryPreviewPauseService', () => ({ discoveryPreviewPauseService: { setActive: jest.fn() } }));
jest.mock('../../components/discovery/DiscoveryBrowser', () => ({
    DiscoveryBrowser: (() => {
        const react = jest.requireActual('react') as typeof React;
        const { View } = jest.requireActual('react-native');
        return react.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
            react.useImperativeHandle(ref, () => ({ navigateTo: mockNavigate }));
            return react.createElement(View, { ...props, testID: 'discovery-browser' });
        });
    })(),
}));

describe('Discover screen', () => {
    beforeEach(() => jest.clearAllMocks());

    it('opens the public browser and submits encoded album-only searches', async () => {
        await render(<DiscoverScreen />);
        expect(screen.getByTestId('discovery-browser').props.initialUrl).toBe('https://bandcamp.com/discover');
        await fireEvent.press(screen.getByRole('button', { name: 'Search' }));
        expect(mockNavigate).not.toHaveBeenCalled();
        await fireEvent.changeText(screen.getByLabelText('Search Bandcamp'), ' Björk / Vespertine ');
        await fireEvent.press(screen.getByRole('button', { name: 'Albums' }));
        expect(mockNavigate).toHaveBeenLastCalledWith('https://bandcamp.com/search?q=Bj%C3%B6rk%20%2F%20Vespertine&item_type=a');
        await fireEvent.press(screen.getByRole('button', { name: 'Browse' }));
        expect(mockNavigate).toHaveBeenLastCalledWith('https://bandcamp.com/discover');
    });

    it('hands off the current vetted destination to the system browser', async () => {
        await render(<DiscoverScreen />);
        await fireEvent.changeText(screen.getByLabelText('Search Bandcamp'), 'artist');
        await fireEvent.press(screen.getByRole('button', { name: 'Search' }));
        await fireEvent.press(screen.getByRole('button', { name: 'Open in browser' }));
        expect(WebBrowser.openBrowserAsync).toHaveBeenCalledWith('https://bandcamp.com/search?q=artist');
        expect(mockPush).not.toHaveBeenCalled();
    });

    it('retries the failed results URL and opens a pasted album without changing player state', async () => {
        const results = 'https://bandcamp.com/discover/ambient+drone';
        const album = 'https://fixture.bandcamp.com/album/signal-path';
        jest.mocked(Clipboard.getStringAsync).mockResolvedValue(`${album}?from=discover`);
        await render(<DiscoverScreen />);

        await fireEvent(screen.getByTestId('discovery-browser'), 'onFailure', results);
        expect(screen.getByText('Bandcamp could not load this page.')).toBeTruthy();
        await fireEvent.press(screen.getByText('Retry'));
        expect(mockNavigate).toHaveBeenLastCalledWith(results);

        await fireEvent.press(screen.getByRole('button', { name: 'Paste Bandcamp link' }));
        expect(mockPush).toHaveBeenCalledWith({ pathname: '/discovery-album', params: { url: album } });
    });

    it('can revise a successful search and rejects a pasted non-album URL', async () => {
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
        try {
            jest.mocked(Clipboard.getStringAsync).mockResolvedValue('https://bandcamp.com/discover');
            await render(<DiscoverScreen />);
            await fireEvent(screen.getByTestId('discovery-browser'), 'onDestinationChange', 'https://bandcamp.com/search?q=no%20matches');
            expect(screen.queryByText('Bandcamp could not load this page.')).toBeNull();
            await fireEvent.changeText(screen.getByLabelText('Search Bandcamp'), 'another query');
            await fireEvent.press(screen.getByRole('button', { name: 'Search' }));
            expect(mockNavigate).toHaveBeenLastCalledWith('https://bandcamp.com/search?q=another%20query');
            await fireEvent.press(screen.getByRole('button', { name: 'Paste Bandcamp link' }));
            expect(alert).toHaveBeenCalledWith('Unsupported Bandcamp link', expect.any(String));
            expect(mockPush).not.toHaveBeenCalled();
        } finally {
            alert.mockRestore();
        }
    });
});
