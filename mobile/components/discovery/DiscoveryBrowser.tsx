import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ComponentRef } from 'react';
import { findNodeHandle, View } from 'react-native';
import { WebView, type WebViewNavigation, type WebViewProps } from 'react-native-webview';
import { isBandcampBrowseUrl } from '@shared/discovery-url';
import { getDiscoveryArtistSiteThemeCss, getDiscoverySearchThemeCss, isDiscoveryPageTheme, type DiscoveryPageTheme } from '@shared/discovery-theme';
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

const MOBILE_ARTIST_SITE_THEME_CSS = `
#customHeaderWrapper,
.band-navbar-wrapper,
#band-navbar,
#bio-container,
#band-name-location,
#pgBd .label-band-selector-container,
#pgBd .leftMiddleColumns,
#pgBd .rightColumn,
#pgBd .label-band-selector .bands-menu,
#pgBd .label-band-selector .bands-menu .menu-artistpic,
#pgBd .label-band-selector .tabs,
#pgBd .label-band-selector .tabs > li {
    color: var(--beta-search-text) !important;
    background-color: var(--beta-search-surface) !important;
    border-color: var(--beta-search-border) !important;
    background-image: none !important;
}

#band-navbar a,
#band-navbar a * {
    color: var(--beta-search-link) !important;
}

#band-navbar a.active,
#band-navbar a:hover {
    color: var(--beta-search-accent) !important;
    border-color: var(--beta-search-accent) !important;
}

#bio-container #band-name-location .title {
    color: var(--beta-search-text) !important;
}

#bio-container #band-name-location .location,
#bio-container .secondaryText {
    color: var(--beta-search-muted-text) !important;
}

#bio-container #following-actions button,
#bio-container .follow-unfollow {
    color: var(--beta-search-text) !important;
    background-color: var(--beta-search-surface-raised) !important;
    border-color: var(--beta-search-border-strong) !important;
}

#menubar .show-hide-onscroll.fixed-show {
    color: var(--beta-search-text) !important;
    background-color: var(--beta-search-surface) !important;
    border-color: var(--beta-search-border) !important;
    background-image: none !important;
}

#menubar svg use {
    fill: var(--beta-search-text) !important;
    stroke: var(--beta-search-text) !important;
}

#p-tralbum-page,
#p-tralbum-page .page-wrapper {
    color: var(--beta-search-text) !important;
    background-color: var(--beta-search-background) !important;
    background-image: none !important;
}

#p-tralbum-page *,
#p-tralbum-page *::before,
#p-tralbum-page *::after {
    color: var(--beta-search-text) !important;
}

#p-tralbum-page .secondaryText,
#p-tralbum-page .location,
#p-tralbum-page .tralbum-metadata,
#p-tralbum-page .attribution,
#p-tralbum-page .tralbum-credits,
#p-tralbum-page .tralbum-tags {
    color: var(--beta-search-muted-text) !important;
}

#p-tralbum-page a,
#p-tralbum-page a * {
    color: var(--beta-search-link) !important;
}

#p-tralbum-page .carousel,
#p-tralbum-page h2.sticky,
#p-tralbum-page #artist-profile,
#p-tralbum-page #recommendations-footer,
#p-tralbum-page #sticky-player,
#p-tralbum-page .recommended-album-innards,
#p-tralbum-page .recommended-album-footer {
    color: var(--beta-search-text) !important;
    background-color: var(--beta-search-surface) !important;
    border-color: var(--beta-search-border) !important;
    background-image: none !important;
}

#p-tralbum-page .expando-moreless,
#p-tralbum-page .expando-btn {
    color: var(--beta-search-link) !important;
    background-color: var(--beta-search-surface-raised) !important;
    border-color: var(--beta-search-border-strong) !important;
}

#p-tralbum-page .purchase-btn {
    color: var(--beta-search-text-on-accent) !important;
    background-color: var(--beta-search-accent) !important;
    border-color: var(--beta-search-accent) !important;
}

#p-tralbum-page .share-icon use,
#p-tralbum-page .goto-icon use,
#p-tralbum-page .item-icon use,
#p-tralbum-page .check-icon use {
    fill: var(--beta-search-muted-text) !important;
    stroke: var(--beta-search-muted-text) !important;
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

function isBandcampArtistSiteUrl(value: string): boolean {
    if (!isBandcampBrowseUrl(value)) return false;
    try {
        const hostname = new URL(value).hostname.toLowerCase();
        return hostname.endsWith('.bandcamp.com') && hostname !== 'www.bandcamp.com';
    } catch {
        return false;
    }
}

function isBandcampThemedUrl(value: string): boolean {
    return isBandcampSearchUrl(value) || isBandcampArtistSiteUrl(value);
}

function normalizeNavigationUrl(value: string): string | null {
    if (!isBandcampBrowseUrl(value)) return null;
    try {
        const url = new URL(value);
        url.hash = '';
        url.pathname = url.pathname.replace(/\/+$/u, '') || '/';
        return url.href;
    } catch {
        return null;
    }
}

function areNavigationUrlsEqual(left: string, right: string): boolean {
    const normalizedLeft = normalizeNavigationUrl(left);
    return normalizedLeft !== null && normalizedLeft === normalizeNavigationUrl(right);
}

function isSameBandcampSite(left: string, right: string): boolean {
    if (!isBandcampBrowseUrl(left) || !isBandcampBrowseUrl(right)) return false;
    try {
        const getSiteHost = (value: string) => {
            const hostname = new URL(value).hostname.toLowerCase();
            return hostname === 'www.bandcamp.com' ? 'bandcamp.com' : hostname;
        };
        return getSiteHost(left) === getSiteHost(right);
    } catch {
        return false;
    }
}

function isExpectedBandcampRedirect(url: string, requestedUrl: string): boolean {
    if (!isSameBandcampSite(url, requestedUrl)) return false;
    try {
        const getPath = (value: string) => new URL(value).pathname.replace(/\/+$/u, '') || '/';
        const requestedPath = getPath(requestedUrl);
        const redirectedPath = getPath(url);
        return redirectedPath === requestedPath || (requestedPath === '/' && redirectedPath === '/music');
    } catch {
        return false;
    }
}

function getPageThemeCss(url: string, theme: DiscoveryPageTheme): string {
    return isBandcampSearchUrl(url)
        ? getDiscoverySearchThemeCss(theme) + MOBILE_SEARCH_FILTER_CSS
        : getDiscoveryArtistSiteThemeCss(theme) + MOBILE_ARTIST_SITE_THEME_CSS;
}

function getPageThemeScript(url: string, theme: DiscoveryPageTheme): string {
    const css = JSON.stringify(getPageThemeCss(url, theme));
    const styleId = JSON.stringify(MOBILE_SEARCH_THEME_STYLE_ID);
    return "(() => {"
        + " const styleId = " + styleId + ";"
        + " let style = document.getElementById(styleId);"
        + " if (!style) {"
        + " style = document.createElement('style');"
        + " style.id = styleId;"
        + " (document.head || document.documentElement).appendChild(style);"
        + " }"
        + " style.textContent = " + css + ";"
        + " return true;"
        + "})(); true;";
}

function getPageThemeBeforeContentLoadedScript(theme: DiscoveryPageTheme): string {
    const searchCss = JSON.stringify(getDiscoverySearchThemeCss(theme) + MOBILE_SEARCH_FILTER_CSS);
    const artistCss = JSON.stringify(getDiscoveryArtistSiteThemeCss(theme) + MOBILE_ARTIST_SITE_THEME_CSS);
    const styleId = JSON.stringify(MOBILE_SEARCH_THEME_STYLE_ID);
    return "(() => {"
        + " let url; try { url = new URL(window.location.href); } catch { return true; }"
        + " const hostname = url.hostname.toLowerCase();"
        + " const pathname = url.pathname.replace(/\\/+$/, '') || '/';"
        + " const isSearch = (hostname === 'bandcamp.com' || hostname === 'www.bandcamp.com') && pathname === '/search';"
        + " const isArtistSite = hostname.endsWith('.bandcamp.com') && hostname !== 'www.bandcamp.com';"
        + " const css = isSearch ? " + searchCss + " : (isArtistSite ? " + artistCss + " : null);"
        + " if (css === null) return true;"
        + " const styleId = " + styleId + ";"
        + " let style = document.getElementById(styleId);"
        + " if (!style) { style = document.createElement('style'); style.id = styleId; }"
        + " (document.head || document.documentElement).appendChild(style);"
        + " style.textContent = css;"
        + " return true;"
        + "})(); true;";
}

const CLEAR_SEARCH_THEME_SCRIPT = `(() => {
    document.getElementById('${MOBILE_SEARCH_THEME_STYLE_ID}')?.remove();
    return true;
})(); true;`;

export interface DiscoveryBrowserHandle {
    navigateTo: (url: string) => boolean;
    goBack: () => void;
    goBackTo: (url: string) => Promise<boolean>;
    goForward: () => void;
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

    const isExpectedPendingNavigationUrl = useCallback((url: string) => {
        if (!isBandcampBrowseUrl(url)) return false;
        if (areNavigationUrlsEqual(url, attemptedUrl.current)) return true;
        if (!pendingNavigation.current || !isExpectedBandcampRedirect(url, attemptedUrl.current)) return false;
        if (committedUrlRef.current && areNavigationUrlsEqual(url, committedUrlRef.current)) return false;
        attemptedUrl.current = url;
        return true;
    }, []);

    useEffect(() => {
        previewCallback.current = onPreviewObservation;
    }, [onPreviewObservation]);

    const applyPageTheme = useCallback((url: string) => {
        if (!webView.current) return;
        const script = pageTheme && isDiscoveryPageTheme(pageTheme) && isBandcampThemedUrl(url)
            ? getPageThemeScript(url, pageTheme)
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
        if (pendingNavigation.current && !isExpectedPendingNavigationUrl(state.url)) return;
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
    }, [isExpectedPendingNavigationUrl, onDestinationChange, onLoadingChange, resetToken]);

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
        goForward: () => webView.current?.goForward(),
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
        if (!isBandcampBrowseUrl(url)) return;
        if (pendingNavigation.current) {
            if (!isExpectedPendingNavigationUrl(url)) return;
        } else if (!areNavigationUrlsEqual(url, attemptedUrl.current) && !areNavigationUrlsEqual(url, currentUrl.current)) {
            return;
        }
        const failedUrl = url;
        if (isBandcampBrowseUrl(failedUrl)) onFailure?.(failedUrl);
        pendingNavigation.current = false;
        onLoadingChange?.(false);
    }, [active, isExpectedPendingNavigationUrl, onFailure, onLoadingChange, resetToken]);

    const handleNavigationError = useCallback((event: { nativeEvent: { url: string; code?: number; description?: string } }) => {
        if (resetToken !== previousResetToken.current || event.nativeEvent.code === -999 || !active) return;
        const { url } = event.nativeEvent;
        if (pendingNavigation.current) {
            if (!isExpectedPendingNavigationUrl(url)) return;
        } else if (!areNavigationUrlsEqual(url, attemptedUrl.current) && !areNavigationUrlsEqual(url, currentUrl.current)) {
            return;
        }
        handleError(event);
    }, [active, handleError, isExpectedPendingNavigationUrl, resetToken]);

    return (
        <View ref={hostView} collapsable={false} style={{ flex: 1 }}>
            <WebView<object>
                key={resetToken}
                ref={webView}
                source={{ uri: isBandcampBrowseUrl(initialUrl) ? initialUrl : 'https://bandcamp.com/discover' }}
                style={{ flex: 1, backgroundColor: pageTheme?.background }}
                injectedJavaScriptBeforeContentLoaded={pageTheme && isDiscoveryPageTheme(pageTheme)
                    ? getPageThemeBeforeContentLoadedScript(pageTheme)
                    : undefined}
                injectedJavaScriptBeforeContentLoadedForMainFrameOnly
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
                    if (!isBandcampBrowseUrl(loadedUrl) || (pendingNavigation.current && !isExpectedPendingNavigationUrl(loadedUrl))) return;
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
