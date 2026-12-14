import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from '../store/store';
import { DiscoveryView } from './DiscoveryView';

describe('DiscoveryView', () => {
    let browserStateHandler: ((state: { url: string; committedUrl: string | null; canGoBack: boolean; canGoForward: boolean; isLoading: boolean; error: string | null }) => void) | null;
    const discovery = {
        createBrowser: vi.fn(async () => 'visit-id'),
        setTheme: vi.fn(async () => true),
        setBounds: vi.fn(async () => true),
        navigate: vi.fn(async () => true),
        back: vi.fn(async () => undefined),
        forward: vi.fn(async () => undefined),
        reload: vi.fn(async () => undefined),
        destroyBrowser: vi.fn(async () => undefined),
        openExternal: vi.fn(async () => undefined),
        stopPreview: vi.fn(async () => true),
        onBrowserState: vi.fn((callback) => { browserStateHandler = callback; return vi.fn(); }),
        onPreviewAudio: vi.fn(() => vi.fn()),
    };

    beforeEach(() => {
        vi.clearAllMocks();
        useStore.setState({ currentView: 'discover', viewHistory: [], selectedAlbum: null, albumDetailSourceView: null });
        browserStateHandler = null;
        Object.assign(window.electron, { discovery });
        vi.stubGlobal('ResizeObserver', class {
            observe() { }
            disconnect() { }
        });
    });

    it('submits encoded non-empty search terms and keeps whitespace-only searches in place', async () => {
        const user = userEvent.setup();
        render(<DiscoveryView />);

        const searchField = await screen.findByRole('searchbox', { name: 'Search Bandcamp' });
        await user.type(searchField, 'Björk / Vespertine');
        await user.keyboard('{Enter}');
        expect(discovery.navigate).toHaveBeenLastCalledWith('https://bandcamp.com/search?q=Bj%C3%B6rk%20%2F%20Vespertine');

        await user.clear(searchField);
        await user.type(searchField, '   ');
        await user.keyboard('{Enter}');
        expect(discovery.navigate).toHaveBeenCalledTimes(1);
    });

    it('filters searches by result type', async () => {
        const user = userEvent.setup({ delay: 0 });
        render(<DiscoveryView />);

        const searchField = await screen.findByRole('searchbox', { name: 'Search Bandcamp' });
        await user.type(searchField, 'Signal Path');

        await user.click(screen.getByRole('button', { name: 'Artists' }));
        expect(discovery.navigate).toHaveBeenLastCalledWith('https://bandcamp.com/search?q=Signal%20Path&item_type=b');
        await user.click(screen.getByRole('button', { name: 'Albums' }));
        expect(discovery.navigate).toHaveBeenLastCalledWith('https://bandcamp.com/search?q=Signal%20Path&item_type=a');
        await user.click(screen.getByRole('button', { name: 'Tracks' }));
        expect(discovery.navigate).toHaveBeenLastCalledWith('https://bandcamp.com/search?q=Signal%20Path&item_type=t');
    });

    it('keeps the last committed results address available after browsing an artist or album', async () => {
        render(<DiscoveryView />);
        await waitFor(() => expect(browserStateHandler).toBeTruthy());

        act(() => browserStateHandler?.({
            url: 'https://bandcamp.com/search?q=ambient',
            committedUrl: 'https://bandcamp.com/search?q=ambient',
            canGoBack: true,
            canGoForward: false,
            isLoading: false,
            error: null,
        }));
        act(() => browserStateHandler?.({
            url: 'https://kinggizzard.bandcamp.com/music',
            committedUrl: 'https://kinggizzard.bandcamp.com/music',
            canGoBack: true,
            canGoForward: false,
            isLoading: false,
            error: null,
        }));
        act(() => browserStateHandler?.({
            url: 'https://fixture.bandcamp.com/album/signal-path',
            committedUrl: 'https://fixture.bandcamp.com/album/signal-path',
            canGoBack: false,
            canGoForward: false,
            isLoading: false,
            error: 'The Bandcamp view stopped unexpectedly. Reopen the last results address; its scroll position may be lost.',
        }));

        fireEvent.click(await screen.findByRole('button', { name: 'Reopen last results' }));
        await waitFor(() => expect(discovery.navigate).toHaveBeenLastCalledWith('https://bandcamp.com/search?q=ambient'));
    });
});
