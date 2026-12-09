import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ComponentRef } from 'react';
import { findNodeHandle, View } from 'react-native';
import { WebView, type WebViewNavigation, type WebViewProps } from 'react-native-webview';
import { isBandcampBrowseUrl } from '@shared/discovery-url';
import { getDiscoverySearchThemeCss, isDiscoveryPageTheme, type DiscoveryPageTheme } from '@shared/discovery-theme';
import DiscoveryMedia, { type DiscoveryPreviewObservation } from '../../modules/discovery-media';

const MOBILE_SEARCH_THEME_STYLE_ID = '__beta_player_mobile_search_theme__';
const MOBILE_SEARCH_FILTER_CSS = `
#search-filters .filter-link {
    color: var(--beta-search-text) !important;
    background-color: var(--beta-search-surface-raised) !important;
    border-color: var(--beta-search-border) !important;
}

#search-filters .filter-link--active {
    color: var(--beta-search-text-on-accent) !important;
    background-color: var(--beta-search-accent) !important;
    border-color: var(--beta-search-accent) !important;
}

.searchresult {
    color: var(--beta-search-text) !important;
    background-color: var(--beta-search-surface) !important;
}
`;

function isBandcampSearchUrl(value: string): boolean {
    if (!isBandcampBrowseUrl(value)) return false;
    try {
        const url = new URL(value);
        return ['bandcamp.com', 'www.bandcamp.com'].includes(url.hostname.toLowerCase()) &&
            url.pathname.replace(/\/$/u, '') === '/search';
    } catch {
        return false;
    }
}

function getSearchThemeScript(theme: DiscoveryPageTheme): string {
    const css = JSON.stringify(`${getDiscoverySearchThemeCss(theme)}${MOBILE_SEARCH_FILTER_CSS}`);
    const styleId = JSON.stringify(MOBILE_SEARCH_THEME_STYLE_ID);
    return `(() => {
        const styleId = ${styleId};
        let style = document.getElementById(styleId);
        if (!style) {
            style = document.createElement('style');
            style.id = styleId;
            (document.head || document.documentElement).appendChild(style);
        }
        style.textContent = ${css};
        return true;
    })(); true;`;
}

const CLEAR_SEARCH_THEME_SCRIPT = `(() => {
    document.getElementById('${MOBILE_SEARCH_THEME_STYLE_ID}')?.remove();
    return true;
})(); true;`;

export interface DiscoveryBrowserHandle {
    navigateTo: (url: string) => boolean;
    goBack: () => void;
    goBackTo: (url: string) => Promise<boolean>;
    canGoBack: () => boolean;
    reload: () => void;
    stopPreview: () => Promise<'stopped' | 'unconfirmed'>;
}

interface DiscoveryBrowserProps {
    initialUrl: string;
    active?: boolean;
    onDestinationChange?: (url: string) => void;
    onLoadingChange?: (loading: boolean) => void;
    onFailure?: (url: string) => void;
    onProcessLoss?: () => void;
    visitId: string;
    onPreviewObservation?: (observation: DiscoveryPreviewObservation) => void;
    resetToken?: number;
    pageTheme?: DiscoveryPageTheme;
}

export const DiscoveryBrowser = forwardRef<DiscoveryBrowserHandle, DiscoveryBrowserProps>(function DiscoveryBrowser({
    initialUrl,
    active = true,
    onDestinationChange,
    onLoadingChange,
    onFailure,
    onProcessLoss,
    visitId,
    onPreviewObservation,
    resetToken = 0,
    pageTheme,
}, ref) {
    const webView = useRef<WebView<object>>(null);
    const hostView = useRef<ComponentRef<typeof View>>(null);
    const currentUrl = useRef(initialUrl);
    const attemptedUrl = useRef(initialUrl);
    const documentGeneration = useRef(0);
    const destinationRef = useRef(initialUrl);
    const previewCallback = useRef(onPreviewObservation);
    const [committedGeneration, setCommittedGeneration] = useState(0);
    const [committedUrl, setCommittedUrl] = useState<string | null>(null);
    const committedUrlRef = useRef<string | null>(null);
    const canGoBackRef = useRef(false);
    const previousResetToken = useRef(resetToken);
    const pendingNavigation = useRef(false);

    useEffect(() => {
        previewCallback.current = onPreviewObservation;
    }, [onPreviewObservation]);

    const applyPageTheme = useCallback((url: string) => {
        if (!webView.current) return;
        const script = pageTheme && isDiscoveryPageTheme(pageTheme) && isBandcampSearchUrl(url)
            ? getSearchThemeScript(pageTheme)
            : CLEAR_SEARCH_THEME_SCRIPT;
        webView.current.injectJavaScript(script);
    }, [pageTheme]);

    useEffect(() => {
        if (resetToken !== previousResetToken.current || !committedUrl ||
            committedGeneration !== documentGeneration.current || !webView.current) return;
        applyPageTheme(committedUrl);
    }, [applyPageTheme, committedGeneration, committedUrl, resetToken]);

    useLayoutEffect(() => {
        if (previousResetToken.current === resetToken) return;
        previousResetToken.current = resetToken;
        currentUrl.current = initialUrl;
        attemptedUrl.current = initialUrl;
        destinationRef.current = initialUrl;
        committedUrlRef.current = null;
        canGoBackRef.current = false;
        pendingNavigation.current = true;
        documentGeneration.current += 1;
    }, [initialUrl, resetToken]);

    const navigateTo = useCallback((url: string) => {
        if (resetToken !== previousResetToken.current) return false;
        if (!isBandcampBrowseUrl(url)) return false;
        attemptedUrl.current = url;
        destinationRef.current = url;
        pendingNavigation.current = true;
        onLoadingChange?.(true);
        webView.current?.injectJavaScript(`window.location.href = ${JSON.stringify(url)}; true;`);
        currentUrl.current = url;
        return true;
    }, [onLoadingChange, resetToken]);

    const handleShouldStart = useCallback<NonNullable<WebViewProps['onShouldStartLoadWithRequest']>>((request) => {
        if (resetToken !== previousResetToken.current) return false;
        if (!isBandcampBrowseUrl(request.url)) return false;
        if (request.isTopFrame === false) return true;
        attemptedUrl.current = request.url;
        pendingNavigation.current = true;
        setCommittedUrl(null);
        documentGeneration.current += 1;
        if (DiscoveryMedia && webView.current) {
            const tag = hostView.current ? findNodeHandle(hostView.current) : null;
            if (tag != null) void DiscoveryMedia.stopObservation(tag).catch(() => undefined);
        }
        onLoadingChange?.(true);
        return true;
    }, [onLoadingChange, resetToken]);

    const handleNavigationChange = useCallback((state: WebViewNavigation) => {
        if (resetToken !== previousResetToken.current) return;
        if (!isBandcampBrowseUrl(state.url)) return;
        if (pendingNavigation.current && state.url !== attemptedUrl.current) return;
        currentUrl.current = state.url;
        destinationRef.current = state.url;
        canGoBackRef.current = state.canGoBack;
        if (!state.loading) {
            pendingNavigation.current = false;
            committedUrlRef.current = state.url;
            setCommittedGeneration(documentGeneration.current);
            setCommittedUrl(state.url);
            onLoadingChange?.(false);
            onDestinationChange?.(state.url);
        }
    }, [onDestinationChange, onLoadingChange, resetToken]);

    const stopPreview = useCallback(async () => {
        const tag = hostView.current ? findNodeHandle(hostView.current) : null;
        if (!DiscoveryMedia || tag == null) return 'unconfirmed' as const;
        return DiscoveryMedia.stopPreview(tag).catch(() => 'unconfirmed' as const);
    }, []);

    const goBackTo = useCallback(async (url: string) => {
        if (resetToken !== previousResetToken.current) return false;
        if (!isBandcampBrowseUrl(url)) return false;
        const deadline = Date.now() + 5_000;
        for (let step = 0; step < 12 && Date.now() < deadline; step += 1) {
            if (committedUrlRef.current === url) return true;
            if (!canGoBackRef.current || !webView.current) return false;
            const previousUrl = committedUrlRef.current;
            webView.current.goBack();
            while (Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 75));
                const nextUrl = committedUrlRef.current;
                if (nextUrl && nextUrl !== previousUrl) break;
            }
            if (committedUrlRef.current === previousUrl) return false;
        }
        return committedUrlRef.current === url;
    }, [resetToken]);

    useImperativeHandle(ref, () => ({
        navigateTo,
        goBack: () => webView.current?.goBack(),
        goBackTo,
        canGoBack: () => canGoBackRef.current,
        reload: () => webView.current?.reload(),
        stopPreview,
    }), [goBackTo, navigateTo, stopPreview]);

    useEffect(() => {
        if (!DiscoveryMedia) return;
        const subscription = DiscoveryMedia.addListener('previewObservation', (observation) => {
            if (observation.visitId !== visitId || observation.documentGeneration !== documentGeneration.current) return;
            previewCallback.current?.(observation);
        });
        return () => subscription.remove();
    }, [visitId]);

    useEffect(() => {
        const media = DiscoveryMedia;
        if (!active || !media || !webView.current || !hostView.current || !committedUrl ||
            committedGeneration !== documentGeneration.current || !isBandcampBrowseUrl(committedUrl)) return;
        const tag = findNodeHandle(hostView.current);
        if (tag == null) return;
        void media.startObservation(tag, visitId, committedGeneration).catch(() => undefined);
        return () => {
            void media.stopObservation(tag).catch(() => undefined);
        };
    }, [active, committedGeneration, committedUrl, visitId]);

    const handleError = useCallback((event: { nativeEvent: { url: string; code?: number; description?: string } }) => {
        if (resetToken !== previousResetToken.current) return;
        const { url, code } = event.nativeEvent;
        if (code === -999 || !active) return;
        if (!isBandcampBrowseUrl(url) || (url !== attemptedUrl.current && url !== currentUrl.current)) return;
        const failedUrl = url;
        if (isBandcampBrowseUrl(failedUrl)) onFailure?.(failedUrl);
        pendingNavigation.current = false;
        onLoadingChange?.(false);
    }, [active, onFailure, onLoadingChange, resetToken]);

    const handleNavigationError = useCallback((event: { nativeEvent: { url: string; code?: number; description?: string } }) => {
        if (resetToken !== previousResetToken.current || event.nativeEvent.code === -999 || !active) return;
        if (event.nativeEvent.url !== attemptedUrl.current && event.nativeEvent.url !== currentUrl.current) return;
        handleError(event);
    }, [active, handleError, resetToken]);

    return (
        <View ref={hostView} collapsable={false} style={{ flex: 1 }}>
            <WebView<object>
                key={resetToken}
                ref={webView}
                source={{ uri: isBandcampBrowseUrl(initialUrl) ? initialUrl : 'https://bandcamp.com/discover' }}
                style={{ flex: 1, backgroundColor: pageTheme?.background }}
                originWhitelist={['*']}
                javaScriptEnabled
                domStorageEnabled
                sharedCookiesEnabled
                thirdPartyCookiesEnabled
                setSupportMultipleWindows={false}
                onShouldStartLoadWithRequest={handleShouldStart}
                onNavigationStateChange={handleNavigationChange}
                onLoadEnd={(event) => {
                    if (resetToken !== previousResetToken.current) return;
                    const loadedUrl = event.nativeEvent.url;
                    if (!isBandcampBrowseUrl(loadedUrl) || (pendingNavigation.current && loadedUrl !== attemptedUrl.current)) return;
                    pendingNavigation.current = false;
                    currentUrl.current = loadedUrl;
                    destinationRef.current = loadedUrl;
                    committedUrlRef.current = loadedUrl;
                    setCommittedGeneration(documentGeneration.current);
                    setCommittedUrl(loadedUrl);
                    applyPageTheme(loadedUrl);
                }}
                onError={handleError}
                onHttpError={handleNavigationError}
                onOpenWindow={(event) => {
                    if (resetToken !== previousResetToken.current) return;
                    const targetUrl = event.nativeEvent.targetUrl;
                    if (isBandcampBrowseUrl(targetUrl)) navigateTo(targetUrl);
                }}
                onContentProcessDidTerminate={() => onProcessLoss?.()}
                onRenderProcessGone={() => onProcessLoss?.()}
                allowsBackForwardNavigationGestures
                mediaPlaybackRequiresUserAction
                allowsInlineMediaPlayback
                allowsFullscreenVideo={false}
                mixedContentMode="never"
                onFileDownload={() => undefined}
            />
        </View>
    );
});
