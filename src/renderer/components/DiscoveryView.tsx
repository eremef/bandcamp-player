import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, ExternalLink, Loader2, RotateCw, Search, Square } from 'lucide-react';
import type { DiscoveryPageTheme } from '../../shared/discovery-theme';
import type { BandcampSearchFilter } from '../../shared/discovery-url';
import type { DiscoveryAlbumSearchResult, DiscoveryAllSearchResult, DiscoveryArtistSearchResult, DiscoveryTrackSearchResult } from '../../shared/discovery-search';
import { BANDCAMP_DISCOVER_URL, getBandcampSearchUrl, isBandcampResultsUrl } from '../../shared/discovery-url';
import { useStore } from '../store/store';
import styles from './DiscoveryView.module.css';

type BrowserState = { url: string; committedUrl: string | null; canGoBack: boolean; canGoForward: boolean; isLoading: boolean; error: string | null };
type AlbumSearchState = { query: string; status: 'loading' | 'results'; results: DiscoveryAlbumSearchResult[] };
type DesktopSearchFilter = 'all' | 'artists' | 'albums' | 'labels' | 'tracks';
type CatalogSearchFilter = Exclude<DesktopSearchFilter, 'albums'>;
type CatalogSearchResult = { id: string; category: string; title: string; subtitle: string; url: string; imageUrl: string | null };
type CatalogSearchState = { query: string; filter: CatalogSearchFilter; status: 'loading' | 'results'; results: CatalogSearchResult[] };

const SEARCH_FILTERS: { value: DesktopSearchFilter; label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'artists', label: 'Artists' },
    { value: 'labels', label: 'Labels' },
    { value: 'albums', label: 'Albums' },
    { value: 'tracks', label: 'Tracks' },
];

function getDiscoveryPageTheme(): DiscoveryPageTheme {
    const root = document.documentElement;
    const styles = getComputedStyle(root);
    const getColor = (name: string, fallback: string) => styles.getPropertyValue(name).trim() || fallback;
    const themeAttribute = root.getAttribute('data-theme');
    const mode: DiscoveryPageTheme['mode'] = themeAttribute === 'light' || themeAttribute === 'high-contrast' ? themeAttribute : 'dark';
    const isBandcampDark = mode === 'dark';
    const getThemeColor = (name: string, fallback: string, darkValue: string) => isBandcampDark ? darkValue : getColor(name, fallback);

    return {
        mode,
        colorScheme: mode === 'light' ? 'light' : 'dark',
        background: getThemeColor('--bg-primary', '#0a0a0a', '#222222'),
        surface: getThemeColor('--bg-secondary', '#141414', '#222222'),
        surfaceRaised: getThemeColor('--bg-tertiary', '#1e1e1e', 'rgba(255, 255, 255, 0.08)'),
        text: getThemeColor('--text-primary', '#ffffff', '#e0e0e0'),
        mutedText: getThemeColor('--text-secondary', '#a0a0a0', '#aaaaaa'),
        link: getThemeColor('--text-link', '#1da0c3', '#69afc1'),
        accent: getThemeColor('--accent-primary', '#1da0c3', '#2a7487'),
        accentHover: getThemeColor('--accent-hover', '#22b8e0', '#3e8798'),
        textOnAccent: getThemeColor('--text-on-accent', '#ffffff', '#ffffff'),
        border: getThemeColor('--border-default', 'rgba(255, 255, 255, 0.1)', 'rgba(255, 255, 255, 0.18)'),
        borderSubtle: getThemeColor('--border-subtle', 'rgba(255, 255, 255, 0.06)', 'rgba(255, 255, 255, 0.1)'),
        borderStrong: getThemeColor('--border-strong', 'rgba(255, 255, 255, 0.2)', 'rgba(255, 255, 255, 0.32)'),
    };
}

export function DiscoveryView() {
    const browserAreaRef = useRef<HTMLDivElement>(null);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const albumFilterButtonRef = useRef<HTMLButtonElement>(null);
    const albumSearchHeadingRef = useRef<HTMLHeadingElement>(null);
    const catalogSearchHeadingRef = useRef<HTMLHeadingElement>(null);
    const albumSearchRequestIdRef = useRef(0);
    const catalogSearchRequestIdRef = useRef(0);
    const lastResultsUrlRef = useRef<string>(BANDCAMP_DISCOVER_URL);
    const [browserReady, setBrowserReady] = useState(false);
    const [query, setQuery] = useState('');
    const [searchFilter, setSearchFilter] = useState<DesktopSearchFilter>('all');
    const [browser, setBrowser] = useState<BrowserState>({ url: BANDCAMP_DISCOVER_URL, committedUrl: null, canGoBack: false, canGoForward: false, isLoading: true, error: null });
    const [preview, setPreview] = useState<{ audible: boolean; viewId: string; episodeId?: string; outcome?: string } | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [albumSearch, setAlbumSearch] = useState<AlbumSearchState | null>(null);
    const [catalogSearch, setCatalogSearch] = useState<CatalogSearchState | null>(null);
    const isSettingsOpen = useStore((state) => state.isSettingsOpen);

    useEffect(() => {
        const unsubscribeState = window.electron.discovery.onBrowserState((state) => {
            if (state.committedUrl && isBandcampResultsUrl(state.committedUrl)) lastResultsUrlRef.current = state.committedUrl;
            setBrowser(state);
        });
        const unsubscribePreview = window.electron.discovery.onPreviewAudio((value) => {
            setPreview((current) => value.ended ? null : ({
                audible: value.audible,
                viewId: value.viewId,
                episodeId: value.episodeId,
                outcome: value.outcome ?? (value.episodeId && current?.episodeId !== value.episodeId ? undefined : current?.outcome),
            }));
            if (value.outcome === 'unconfirmed' || value.outcome === 'changed') setNotice('Beta Player may still be playing. Stop the Bandcamp preview if needed.');
        });
        void window.electron.discovery.createBrowser().then((id) => setBrowserReady(id !== null)).catch(() => setBrowserReady(false));
        return () => {
            albumSearchRequestIdRef.current += 1;
            catalogSearchRequestIdRef.current += 1;
            unsubscribeState();
            unsubscribePreview();
            void window.electron.discovery.setBounds({ x: 0, y: 0, width: 0, height: 0 });
            void window.electron.discovery.destroyBrowser();
        };
    }, []);

    useEffect(() => {
        if (!browserReady) return;
        const updateTheme = () => {
            void window.electron.discovery.setTheme(getDiscoveryPageTheme());
        };
        const observer = new MutationObserver(updateTheme);
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
        updateTheme();
        return () => {
            observer.disconnect();
        };
    }, [browserReady]);

    useEffect(() => {
        if (!albumSearch) return;
        const frame = requestAnimationFrame(() => albumSearchHeadingRef.current?.focus());
        return () => cancelAnimationFrame(frame);
    }, [albumSearch]);

    useEffect(() => {
        if (!catalogSearch) return;
        const frame = requestAnimationFrame(() => catalogSearchHeadingRef.current?.focus());
        return () => cancelAnimationFrame(frame);
    }, [catalogSearch]);

    const updateBounds = useCallback(() => {
        const area = browserAreaRef.current;
        if (!area) return;
        if (isSettingsOpen || albumSearch || catalogSearch) {
            void window.electron.discovery.setBounds({ x: 0, y: 0, width: 0, height: 0 });
            return;
        }
        const rect = area.getBoundingClientRect();
        void window.electron.discovery.setBounds({ x: rect.left, y: rect.top, width: rect.width, height: rect.height });
    }, [albumSearch, catalogSearch, isSettingsOpen]);

    useEffect(() => {
        const area = browserAreaRef.current;
        if (!area) return;
        const observer = new ResizeObserver(updateBounds);
        observer.observe(area);
        window.addEventListener('resize', updateBounds);
        updateBounds();
        return () => {
            observer.disconnect();
            window.removeEventListener('resize', updateBounds);
        };
    }, [updateBounds]);

    const navigate = (url: string, noticeOnSuccess: string | null = null) => {
        albumSearchRequestIdRef.current += 1;
        catalogSearchRequestIdRef.current += 1;
        setAlbumSearch(null);
        setCatalogSearch(null);
        void window.electron.discovery.navigate(url).then((accepted) => {
            if (!accepted) setNotice('Could not open that Bandcamp page.');
            else setNotice(noticeOnSuccess);
        });
    };

    const fallbackToBandcampAlbumSearch = (term: string, message: string) => {
        const url = getBandcampSearchUrl(term, 'albums');
        if (!url) {
            setAlbumSearch(null);
            setNotice('Could not search that album title.');
            return;
        }
        setSearchFilter('albums');
        navigate(url, message);
    };

    const searchAlbums = async (term: string) => {
        const requestId = ++albumSearchRequestIdRef.current;
        catalogSearchRequestIdRef.current += 1;
        setCatalogSearch(null);
        void window.electron.discovery.setBounds({ x: 0, y: 0, width: 0, height: 0 });
        setSearchFilter('albums');
        setNotice(null);
        setAlbumSearch({ query: term, status: 'loading', results: [] });

        try {
            const results = await window.electron.discovery.searchAlbums(term);
            if (requestId !== albumSearchRequestIdRef.current) return;
            if (results.length === 0) {
                fallbackToBandcampAlbumSearch(term, 'No album-title matches came back; showing Bandcamp’s standard album search.');
                return;
            }
            setAlbumSearch({ query: term, status: 'results', results });
        } catch {
            if (requestId !== albumSearchRequestIdRef.current) return;
            fallbackToBandcampAlbumSearch(term, 'Album lookup is unavailable; showing Bandcamp’s standard album search.');
        }
    };

    const fallbackToBandcampCatalogSearch = (term: string, filter: CatalogSearchFilter, message: string) => {
        const bandcampFilter: BandcampSearchFilter = filter === 'artists' || filter === 'labels' ? 'artistsAndLabels' : filter;
        const url = getBandcampSearchUrl(term, bandcampFilter);
        if (!url) {
            setCatalogSearch(null);
            setNotice('Could not search that Bandcamp term.');
            return;
        }
        setSearchFilter(filter);
        navigate(url, message);
    };

    const searchCatalog = async (term: string, filter: CatalogSearchFilter) => {
        const requestId = ++catalogSearchRequestIdRef.current;
        albumSearchRequestIdRef.current += 1;
        void window.electron.discovery.setBounds({ x: 0, y: 0, width: 0, height: 0 });
        setAlbumSearch(null);
        setSearchFilter(filter);
        setNotice(null);
        setCatalogSearch({ query: term, filter, status: 'loading', results: [] });

        try {
            let results: CatalogSearchResult[];
            if (filter === 'all') {
                results = (await window.electron.discovery.searchAll(term)).map((item: DiscoveryAllSearchResult) => ({
                    id: item.id,
                    category: item.category[0].toUpperCase() + item.category.slice(1),
                    title: item.title,
                    subtitle: item.subtitle,
                    url: item.url,
                    imageUrl: item.imageUrl,
                }));
            } else if (filter === 'artists') {
                results = (await window.electron.discovery.searchArtists(term))
                    .filter((artist: DiscoveryArtistSearchResult) => !artist.isLabel)
                    .map((artist: DiscoveryArtistSearchResult) => ({
                        id: artist.id,
                        category: 'Artist',
                        title: artist.name,
                        subtitle: artist.location ?? '',
                        url: artist.url,
                        imageUrl: artist.imageUrl,
                    }));
            } else if (filter === 'labels') {
                results = (await window.electron.discovery.searchArtists(term))
                    .filter((artist: DiscoveryArtistSearchResult) => artist.isLabel)
                    .map((artist: DiscoveryArtistSearchResult) => ({
                        id: artist.id,
                        category: 'Label',
                        title: artist.name,
                        subtitle: artist.location ?? '',
                        url: artist.url,
                        imageUrl: artist.imageUrl,
                    }));
            } else {
                results = (await window.electron.discovery.searchTracks(term)).map((track: DiscoveryTrackSearchResult) => ({
                    id: track.id,
                    category: 'Track',
                    title: track.title,
                    subtitle: [track.artist, track.album].filter(Boolean).join(' · '),
                    url: track.url,
                    imageUrl: track.imageUrl,
                }));
            }

            if (requestId !== catalogSearchRequestIdRef.current) return;
            if (results.length === 0) {
                fallbackToBandcampCatalogSearch(term, filter, filter === 'artists' || filter === 'labels'
                    ? 'No direct matches came back; showing Bandcamp’s combined artist and label search.'
                    : 'No direct matches came back; showing Bandcamp’s standard search.');
                return;
            }
            setCatalogSearch({ query: term, filter, status: 'results', results });
        } catch {
            if (requestId !== catalogSearchRequestIdRef.current) return;
            fallbackToBandcampCatalogSearch(term, filter, filter === 'artists' || filter === 'labels'
                ? 'Direct lookup is unavailable; showing Bandcamp’s combined artist and label search.'
                : 'Direct lookup is unavailable; showing Bandcamp’s standard search.');
        }
    };

    const submitSearch = (filter: DesktopSearchFilter = searchFilter) => {
        const term = query.trim();
        if (!term) return;
        setSearchFilter(filter);
        if (filter === 'albums') {
            catalogSearchRequestIdRef.current += 1;
            setCatalogSearch(null);
            void searchAlbums(term);
            return;
        }
        if (filter === 'all' || filter === 'artists' || filter === 'labels' || filter === 'tracks') {
            void searchCatalog(term, filter);
            return;
        }
        const url = getBandcampSearchUrl(term, filter);
        if (url) navigate(url);
    };

    const closeAlbumSearch = () => {
        albumSearchRequestIdRef.current += 1;
        setAlbumSearch(null);
        requestAnimationFrame(() => albumFilterButtonRef.current?.focus());
    };

    const closeCatalogSearch = () => {
        catalogSearchRequestIdRef.current += 1;
        setCatalogSearch(null);
        requestAnimationFrame(() => searchInputRef.current?.focus());
    };

    const search = (event: React.FormEvent) => {
        event.preventDefault();
        submitSearch();
    };

    const stopPreview = async () => {
        if (!preview) return;
        const stopped = await window.electron.discovery.stopPreview(preview.viewId);
        if (stopped) {
            setNotice('The Bandcamp preview was stopped. Beta Player stays paused until you resume it.');
            return;
        }

        const resultsUrl = lastResultsUrlRef.current;
        setBrowserReady(false);
        setPreview(null);
        const nextBrowserId = await window.electron.discovery.createBrowser(resultsUrl).catch(() => null);
        if (nextBrowserId) {
            setBrowserReady(true);
            requestAnimationFrame(updateBounds);
            setNotice('The preview could not be confirmed, so its playback view was closed and results reopened. Scroll position may be lost.');
        } else {
            setNotice('The preview could not be confirmed, and results could not be reopened. Scroll position may be lost.');
        }
    };

    const recoverLastResults = () => {
        setNotice('Reopening the last results address. Scroll position may be lost.');
        void window.electron.discovery.navigate(lastResultsUrlRef.current).then((accepted) => {
            if (!accepted) setNotice('Could not reopen the saved Bandcamp results address.');
        });
    };

    const hasCustomSearchResults = albumSearch !== null || catalogSearch !== null;
    const isCustomSearchLoading = albumSearch?.status === 'loading' || catalogSearch?.status === 'loading';

    return (
        <section className={styles.root} aria-label="Bandcamp Discovery">
            <header className={styles.toolbar}>
                <div className={styles.controls}>
                    <button type="button" className={styles.secondaryButton} onClick={() => { setSearchFilter('all'); navigate(BANDCAMP_DISCOVER_URL); }}>Discover</button>
                    {(hasCustomSearchResults ? isCustomSearchLoading : browser.isLoading) && <Loader2 className={styles.spinner} size={17} aria-label={albumSearch ? 'Searching album titles' : catalogSearch ? 'Searching Bandcamp catalog' : 'Loading Bandcamp'} />}
                    <search className={styles.searchArea} aria-label="Bandcamp search">
                        <form className={styles.searchForm} action="https://bandcamp.com/search" method="get" onSubmit={search}>
                            <label className={styles.srOnly} htmlFor="discovery-search">Search Bandcamp</label>
                            <Search size={16} aria-hidden="true" />
                            <input ref={searchInputRef} id="discovery-search" name="q" type="search" autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} value={query} onChange={(event) => {
                                albumSearchRequestIdRef.current += 1;
                                catalogSearchRequestIdRef.current += 1;
                                setAlbumSearch(null);
                                setCatalogSearch(null);
                                setNotice(null);
                                setQuery(event.target.value);
                                setSearchFilter('all');
                            }} placeholder="Search Bandcamp" />
                        </form>
                        {query.trim() && <div className={styles.searchFilters} role="group" aria-label="Search result type">
                            <span className={styles.filterLabel}>Search</span>
                            {SEARCH_FILTERS.map(({ value, label }) => <button key={value} ref={value === 'albums' ? albumFilterButtonRef : undefined} type="button" className={styles.filterButton} aria-pressed={searchFilter === value} onClick={() => submitSearch(value)}>{label}</button>)}
                        </div>}
                    </search>

                    <button type="button" className={styles.iconButton} onClick={() => albumSearch ? closeAlbumSearch() : catalogSearch ? closeCatalogSearch() : void window.electron.discovery.back()} disabled={!hasCustomSearchResults && !browser.canGoBack} aria-label={hasCustomSearchResults ? 'Return to Bandcamp page' : 'Back'}><ArrowLeft size={16} /></button>
                    <button type="button" className={styles.iconButton} onClick={() => void window.electron.discovery.forward()} disabled={hasCustomSearchResults || !browser.canGoForward} aria-label="Forward"><ArrowRight size={16} /></button>
                    <button type="button" className={styles.iconButton} onClick={() => albumSearch ? void searchAlbums(albumSearch.query) : catalogSearch ? void searchCatalog(catalogSearch.query, catalogSearch.filter) : void window.electron.discovery.reload()} disabled={isCustomSearchLoading} aria-label={albumSearch ? 'Refresh album results' : catalogSearch ? 'Refresh search results' : 'Reload'}><RotateCw size={16} /></button>
                    <button type="button" className={styles.iconButton} onClick={() => void window.electron.discovery.openExternal(browser.url)} disabled={hasCustomSearchResults} aria-label="Open current page in browser"><ExternalLink size={16} /></button>
                </div>
                {notice && <div className={styles.notice} role="status">{notice}{(preview?.outcome === 'unconfirmed' || preview?.outcome === 'changed') && <button onClick={() => void stopPreview()}><Square size={13} /> Stop Preview</button>}</div>}
                {browser.error && !hasCustomSearchResults && <div className={styles.error} role="alert">{browser.error}<button onClick={() => void window.electron.discovery.openExternal(browser.url)}>Open in browser</button><button onClick={() => void window.electron.discovery.reload()}>Retry</button>{browser.error.includes('stopped unexpectedly') && <button onClick={recoverLastResults}>Reopen last results</button>}</div>}
                {preview?.audible && preview.outcome === 'paused' && <div className={styles.previewStatus}>Bandcamp preview playing · Beta Player paused</div>}
            </header>
            <div className={styles.browserArea} ref={browserAreaRef} aria-label="Bandcamp results">
                {albumSearch && <section className={styles.albumSearchResults} aria-labelledby="discovery-album-results-heading" aria-busy={albumSearch.status === 'loading'}>
                    <div className={styles.albumSearchHeader}>
                        <h2 id="discovery-album-results-heading" ref={albumSearchHeadingRef} tabIndex={-1}>
                            {albumSearch.status === 'loading' ? `Searching album titles for “${albumSearch.query}”` : `Album matches for “${albumSearch.query}”`}
                        </h2>
                        <button type="button" className={styles.secondaryButton} onClick={closeAlbumSearch}>Return to page</button>
                    </div>
                    {albumSearch.status === 'loading'
                        ? <div className={styles.albumSearchLoading} role="status">Searching Bandcamp album titles…</div>
                        : <ul className={styles.albumSearchResultsList}>
                            {albumSearch.results.map((album) => <li key={album.id}>
                                <button type="button" className={styles.albumSearchResult} onClick={() => navigate(album.url)}>
                                    {album.imageUrl
                                        ? <img className={styles.albumSearchArtwork} src={album.imageUrl} alt="" width={72} height={72} loading="lazy" onError={(event) => { event.currentTarget.hidden = true; }} />
                                        : <span className={styles.albumSearchArtworkPlaceholder} aria-hidden="true" />}
                                    <span className={styles.albumSearchText}>
                                        <span className={styles.albumSearchTitle}>{album.title}</span>
                                        <span className={styles.albumSearchArtist}>{album.artist}</span>
                                    </span>
                                </button>
                            </li>)}
                        </ul>}
                </section>}
                {catalogSearch && <section className={styles.catalogSearchResults} aria-labelledby="discovery-catalog-results-heading" aria-busy={catalogSearch.status === 'loading'}>
                    <div className={styles.catalogSearchHeader}>
                        <h2 id="discovery-catalog-results-heading" ref={catalogSearchHeadingRef} tabIndex={-1}>
                            {catalogSearch.status === 'loading'
                                ? 'Searching ' + (catalogSearch.filter === 'all' ? 'Bandcamp' : catalogSearch.filter === 'artists' ? 'artists' : catalogSearch.filter === 'labels' ? 'labels' : 'tracks') + ' for “' + catalogSearch.query + '”'
                                : (catalogSearch.filter === 'all' ? 'Bandcamp' : catalogSearch.filter === 'artists' ? 'Artist' : catalogSearch.filter === 'labels' ? 'Label' : 'Track') + ' matches for “' + catalogSearch.query + '”'}
                        </h2>

                        <button type="button" className={styles.secondaryButton} onClick={closeCatalogSearch}>Return to page</button>
                    </div>
                    {catalogSearch.status === 'loading'
                        ? <div className={styles.catalogSearchLoading} role="status">Searching Bandcamp…</div>
                        : <ul className={styles.catalogSearchResultsList}>
                            {catalogSearch.results.map((result) => <li key={result.id}>
                                <button type="button" className={styles.catalogSearchResult} onClick={() => navigate(result.url)}>
                                    {result.imageUrl
                                        ? <img className={styles.catalogSearchArtwork} src={result.imageUrl} alt="" width={72} height={72} loading="lazy" onError={(event) => { event.currentTarget.hidden = true; }} />
                                        : <span className={styles.catalogSearchArtworkPlaceholder} aria-hidden="true" />}
                                    <span className={styles.catalogSearchText}>
                                        <span className={styles.catalogSearchCategory}>{result.category}</span><span className={styles.catalogSearchTitle}>{result.title}</span>
                                        <span className={styles.catalogSearchSubtitle}>{result.subtitle}</span>
                                    </span>
                                </button>
                            </li>)}
                        </ul>}
                </section>}
            </div>
        </section>
    );
}
