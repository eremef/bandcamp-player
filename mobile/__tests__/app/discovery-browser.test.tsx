import React from 'react';
import { act, render } from '@testing-library/react-native';
import { DiscoveryBrowser, type DiscoveryBrowserHandle } from '../../components/discovery/DiscoveryBrowser';
import type { DiscoveryPreviewObservation } from '../../modules/discovery-media';

const mockGoBack = jest.fn();
const mockGoForward = jest.fn();

jest.mock('react-native-webview', () => ({
    WebView: (() => {
        const { View } = jest.requireActual('react-native') as typeof import('react-native');
        const ReactModule = jest.requireActual('react') as typeof React;
        return ReactModule.forwardRef((props: Record<string, unknown>, ref: React.Ref<unknown>) => {
            ReactModule.useImperativeHandle(ref, () => ({
                goBack: mockGoBack,
                goForward: mockGoForward,
                reload: jest.fn(),
                injectJavaScript: jest.fn(),
            }));
            return ReactModule.createElement(View, { testID: 'discovery-webview', ...props });
        });
    })(),
}));

jest.mock('../../modules/discovery-media', () => ({
    __esModule: true,
    default: (() => {
        type MockObservation = {
            visitId: string;
            documentGeneration: number;
            mediaId: string;
            playing: boolean;
            muted: boolean;
            paused: boolean;
            ended: boolean;
            position: number;
        };
        const listeners = new Set<(mockObservation: MockObservation) => void>();
        return {
            addListener: jest.fn((_mockEvent: string, mockListener: (mockObservation: MockObservation) => void) => {
                listeners.add(mockListener);
                return { remove: jest.fn(() => listeners.delete(mockListener)) };
            }),
            startObservation: jest.fn().mockResolvedValue(undefined),
            stopObservation: jest.fn().mockResolvedValue(undefined),
            stopPreview: jest.fn().mockResolvedValue('stopped'),
            emitPreviewObservation: (mockObservation: MockObservation) => {
                for (const mockListener of listeners) mockListener(mockObservation);
            },
            listenerSnapshot: () => [...listeners],
            clearListeners: () => listeners.clear(),
        };
    })(),
}));

const mockDiscoveryMedia = (jest.requireMock('../../modules/discovery-media') as {
    default: {
        addListener: jest.Mock;
        startObservation: jest.Mock;
        stopObservation: jest.Mock;
        stopPreview: jest.Mock;
        emitPreviewObservation: (observation: DiscoveryPreviewObservation) => void;
        listenerSnapshot: () => Array<(observation: DiscoveryPreviewObservation) => void>;
        clearListeners: () => void;
    };
}).default;

describe('DiscoveryBrowser', () => {
    beforeEach(() => {
        mockGoBack.mockClear();
        mockGoForward.mockClear();
        mockDiscoveryMedia.addListener.mockClear();
        mockDiscoveryMedia.startObservation.mockClear();
        mockDiscoveryMedia.stopObservation.mockClear();
        mockDiscoveryMedia.stopPreview.mockClear();
        mockDiscoveryMedia.clearListeners();
    });

    it('loads only a validated Bandcamp first source and rejects unsupported top-level destinations', async () => {
        const { getByTestId } = await render(
            <DiscoveryBrowser initialUrl="https://evil.example/" visitId="visit-1" />,
        );
        const webview = getByTestId('discovery-webview');

        expect(webview.props.source.uri).toBe('https://bandcamp.com/discover');
        expect(webview.props.originWhitelist).toEqual(['*']);
        expect(webview.props.onShouldStartLoadWithRequest({ url: 'https://evil.example/', isTopFrame: true })).toBe(false);
        expect(webview.props.onShouldStartLoadWithRequest({ url: 'https://evil.example/frame', isTopFrame: false })).toBe(false);
        expect(webview.props.onShouldStartLoadWithRequest({ url: 'https://bandcamp.com/images/logo.png', isTopFrame: false })).toBe(true);
        expect(webview.props.onShouldStartLoadWithRequest({ url: 'javascript:alert(1)', isTopFrame: true })).toBe(false);
    });

    it('exposes WebView forward navigation through the browser handle', async () => {
        const ref = React.createRef<DiscoveryBrowserHandle>();
        await render(
            <DiscoveryBrowser ref={ref} initialUrl="https://bandcamp.com/discover" visitId="visit-forward" />,
        );

        await act(async () => {
            ref.current?.goForward();
        });

        expect(mockGoForward).toHaveBeenCalledTimes(1);
    });

    it('allows Bandcamp browsing and validates popup destinations before app navigation', async () => {
        const loading = jest.fn();
        const { getByTestId } = await render(
            <DiscoveryBrowser initialUrl="https://bandcamp.com/discover" visitId="visit-2" onLoadingChange={loading} />,
        );
        const webview = getByTestId('discovery-webview');

        expect(webview.props.onShouldStartLoadWithRequest({ url: 'https://artist.bandcamp.com/album/signal-path', isTopFrame: true })).toBe(true);
        loading.mockClear();
        webview.props.onOpenWindow({ nativeEvent: { targetUrl: 'https://evil.example/' } });
        expect(loading).not.toHaveBeenCalled();
        webview.props.onOpenWindow({ nativeEvent: { targetUrl: 'https://artist.bandcamp.com/album/signal-path' } });
        expect(loading).toHaveBeenCalledWith(true);
    });

    it('does not turn a failed subresource into a page failure', async () => {
        const failure = jest.fn();
        const { getByTestId } = await render(
            <DiscoveryBrowser initialUrl="https://bandcamp.com/discover" visitId="visit-3" onFailure={failure} />,
        );
        const webview = getByTestId('discovery-webview');

        webview.props.onHttpError({ nativeEvent: { url: 'https://f4.bcbits.com/img/a.jpg', code: 404 } });
        expect(failure).not.toHaveBeenCalled();
        webview.props.onError({ nativeEvent: { url: 'https://bandcamp.com/discover', code: -2 } });
        expect(failure).toHaveBeenCalledWith('https://bandcamp.com/discover');
    });

    it('ignores stale commits and failures after a newer destination has been requested', async () => {
        const anchor = 'https://bandcamp.com/search?q=ambient';
        const stale = 'https://fixture.bandcamp.com/artist/old';
        const current = 'https://fixture.bandcamp.com/album/signal-path';
        const failure = jest.fn();
        const destinationChange = jest.fn();
        const { getByTestId } = await render(
            <DiscoveryBrowser
                initialUrl={anchor}
                visitId="visit-stale"
                onFailure={failure}
                onDestinationChange={destinationChange}
            />,
        );
        const webview = getByTestId('discovery-webview');

        webview.props.onShouldStartLoadWithRequest({ url: stale, isTopFrame: true });
        webview.props.onShouldStartLoadWithRequest({ url: current, isTopFrame: true });
        destinationChange.mockClear();

        await act(async () => {
            webview.props.onNavigationStateChange({ url: stale, canGoBack: true, loading: false });
            webview.props.onError({ nativeEvent: { url: stale, code: -2 } });
        });

        expect(destinationChange).not.toHaveBeenCalledWith(stale);
        expect(failure).not.toHaveBeenCalledWith(stale);
    });

    it('accepts a same-site redirect from an artist root to its music page', async () => {
        const destinationChange = jest.fn();
        const { getByTestId } = await render(
            <DiscoveryBrowser
                initialUrl="https://bandcamp.com/discover"
                visitId="visit-redirect"
                onDestinationChange={destinationChange}
            />,
        );
        const webview = getByTestId('discovery-webview');

        expect(webview.props.onShouldStartLoadWithRequest({ url: 'https://fixture.bandcamp.com/', isTopFrame: true })).toBe(true);
        await act(async () => {
            webview.props.onNavigationStateChange({ url: 'https://fixture.bandcamp.com/music', canGoBack: true, loading: false });
        });

        expect(destinationChange).toHaveBeenCalledWith('https://fixture.bandcamp.com/music');
    });

    it('resets navigation state on re-entry and ignores a commit from the previous WebView generation', async () => {
        const anchor = 'https://bandcamp.com/search?q=ambient';
        const ref = React.createRef<DiscoveryBrowserHandle>();
        const destinationChange = jest.fn();
        const { getByTestId, rerender } = await render(
            <DiscoveryBrowser ref={ref} initialUrl={anchor} visitId="visit-reset" resetToken={0} onDestinationChange={destinationChange} />,
        );
        const webview = getByTestId('discovery-webview');
        await act(async () => {
            webview.props.onNavigationStateChange({ url: anchor, canGoBack: true, loading: false });
        });
        expect(ref.current?.canGoBack()).toBe(true);

        await rerender(
            <DiscoveryBrowser ref={ref} initialUrl={anchor} visitId="visit-reset" resetToken={1} onDestinationChange={destinationChange} />,
        );
        destinationChange.mockClear();
        expect(ref.current?.canGoBack()).toBe(false);

        await act(async () => {
            webview.props.onNavigationStateChange({ url: 'https://fixture.bandcamp.com/artist/stale', canGoBack: true, loading: false });
        });
        expect(destinationChange).not.toHaveBeenCalled();
    });

    it('scopes preview observations to the active visit and document and removes the listener on disposal', async () => {
        const onPreviewObservation = jest.fn();
        const { unmount } = await render(
            <DiscoveryBrowser initialUrl="https://bandcamp.com/discover" visitId="visit-media" onPreviewObservation={onPreviewObservation} />,
        );
        const observation: DiscoveryPreviewObservation = {
            visitId: 'visit-media',
            documentGeneration: 0,
            mediaId: 'media-1',
            playing: true,
            muted: false,
            paused: false,
            ended: false,
            position: 1.5,
        };

        expect(mockDiscoveryMedia.addListener).toHaveBeenCalled();

        mockDiscoveryMedia.emitPreviewObservation({ ...observation, visitId: 'old-visit' });
        mockDiscoveryMedia.emitPreviewObservation({ ...observation, documentGeneration: 1 });
        expect(onPreviewObservation).not.toHaveBeenCalled();

        mockDiscoveryMedia.emitPreviewObservation(observation);
        expect(onPreviewObservation).toHaveBeenCalledWith(observation);

        await act(async () => {
            unmount();
        });
        expect(mockDiscoveryMedia.listenerSnapshot()).toHaveLength(0);
    });

    it('surfaces WebView process loss so the caller can recover the saved results address', async () => {
        const onProcessLoss = jest.fn();
        const { getByTestId } = await render(
            <DiscoveryBrowser initialUrl="https://bandcamp.com/discover" visitId="visit-loss" onProcessLoss={onProcessLoss} />,
        );
        const webview = getByTestId('discovery-webview');

        webview.props.onContentProcessDidTerminate();
        webview.props.onRenderProcessGone();

        expect(onProcessLoss).toHaveBeenCalledTimes(2);
    });

    it('walks back through intermediate Bandcamp pages until the saved results address commits', async () => {
        const anchor = 'https://bandcamp.com/search?q=ambient';
        const ref = React.createRef<DiscoveryBrowserHandle>();
        const { getByTestId } = await render(
            <DiscoveryBrowser ref={ref} initialUrl={anchor} visitId="visit-4" />,
        );
        const webview = getByTestId('discovery-webview');
        await act(async () => {
            webview.props.onNavigationStateChange({ url: anchor, canGoBack: false, loading: false });
            webview.props.onNavigationStateChange({ url: 'https://artist.bandcamp.com/', canGoBack: true, loading: false });
            webview.props.onNavigationStateChange({ url: 'https://artist.bandcamp.com/album/signal-path', canGoBack: true, loading: false });
        });

        const traversal = ref.current!.goBackTo(anchor);
        await act(async () => {
            setTimeout(() => webview.props.onNavigationStateChange({
            url: 'https://artist.bandcamp.com/', canGoBack: true, loading: false,
            }), 25);
            setTimeout(() => webview.props.onNavigationStateChange({
            url: anchor, canGoBack: false, loading: false,
            }), 110);
            await expect(traversal).resolves.toBe(true);
        });
        expect(mockGoBack).toHaveBeenCalledTimes(2);
    });
});
