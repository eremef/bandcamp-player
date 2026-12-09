import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, ExternalLink, Loader2, RotateCw, Search, Square } from 'lucide-react';
import type { DiscoveryPageTheme } from '../../shared/discovery-theme';
import type { BandcampSearchFilter } from '../../shared/discovery-url';
import { BANDCAMP_DISCOVER_URL, getBandcampSearchUrl, isBandcampResultsUrl } from '../../shared/discovery-url';
import { useStore } from '../store/store';
import styles from './DiscoveryView.module.css';

type BrowserState = { url: string; committedUrl: string | null; canGoBack: boolean; canGoForward: boolean; isLoading: boolean; error: string | null };

const SEARCH_FILTERS: { value: BandcampSearchFilter; label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'artistsAndLabels', label: 'Artists' },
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
    const lastResultsUrlRef = useRef<string>(BANDCAMP_DISCOVER_URL);
    const [browserReady, setBrowserReady] = useState(false);
    const [query, setQuery] = useState('');
    const [searchFilter, setSearchFilter] = useState<BandcampSearchFilter>('all');
    const [browser, setBrowser] = useState<BrowserState>({ url: BANDCAMP_DISCOVER_URL, committedUrl: null, canGoBack: false, canGoForward: false, isLoading: true, error: null });
    const [preview, setPreview] = useState<{ audible: boolean; viewId: string; episodeId?: string; outcome?: string } | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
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

    const updateBounds = useCallback(() => {
        const area = browserAreaRef.current;
        if (!area) return;
        if (isSettingsOpen) {
            void window.electron.discovery.setBounds({ x: 0, y: 0, width: 0, height: 0 });
            return;
        }
        const rect = area.getBoundingClientRect();
        void window.electron.discovery.setBounds({ x: rect.left, y: rect.top, width: rect.width, height: rect.height });
    }, [isSettingsOpen]);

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

    const navigate = (url: string) => {
        void window.electron.discovery.navigate(url).then((accepted) => {
            if (!accepted) setNotice('Could not open that Bandcamp page.');
            else setNotice(null);
        });
    };

    const submitSearch = (filter: BandcampSearchFilter = searchFilter) => {
        const url = getBandcampSearchUrl(query, filter);
        if (!url) return;
        setSearchFilter(filter);
        navigate(url);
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

    return (
        <section className={styles.root} aria-label="Bandcamp Discovery">
            <header className={styles.toolbar}>
                <div className={styles.headingRow}>
                    <div className={styles.heading}><h1>Discover</h1></div>
                    {browser.isLoading && <Loader2 className={styles.spinner} size={17} aria-label="Loading Bandcamp" />}
                </div>
                <div className={styles.controls}>
                    <search className={styles.searchArea} aria-label="Bandcamp search">
                        <form className={styles.searchForm} action="https://bandcamp.com/search" method="get" onSubmit={search}>
                            <label className={styles.srOnly} htmlFor="discovery-search">Search Bandcamp</label>
                            <Search size={16} aria-hidden="true" />
                            <input id="discovery-search" name="q" type="search" autoComplete="off" autoCorrect="off" autoCapitalize="none" spellCheck={false} value={query} onChange={(event) => { setQuery(event.target.value); setSearchFilter('all'); }} placeholder="Search Bandcamp" />
                        </form>
                        {query.trim() && <div className={styles.searchFilters} role="group" aria-label="Search result type">
                            <span className={styles.filterLabel}>Search</span>
                            {SEARCH_FILTERS.map(({ value, label }) => <button key={value} type="button" className={styles.filterButton} aria-pressed={searchFilter === value} onClick={() => submitSearch(value)}>{label}</button>)}
                        </div>}
                    </search>
                    <button type="button" className={styles.secondaryButton} onClick={() => navigate(BANDCAMP_DISCOVER_URL)}>Browse</button>
                    <button type="button" className={styles.iconButton} onClick={() => void window.electron.discovery.back()} disabled={!browser.canGoBack} aria-label="Back"><ArrowLeft size={16} /></button>
                    <button type="button" className={styles.iconButton} onClick={() => void window.electron.discovery.forward()} disabled={!browser.canGoForward} aria-label="Forward"><ArrowRight size={16} /></button>
                    <button type="button" className={styles.iconButton} onClick={() => void window.electron.discovery.reload()} aria-label="Reload"><RotateCw size={16} /></button>
                    <button type="button" className={styles.iconButton} onClick={() => void window.electron.discovery.openExternal(browser.url)} aria-label="Open current page in browser"><ExternalLink size={16} /></button>
                </div>
                {notice && <div className={styles.notice} role="status">{notice}{(preview?.outcome === 'unconfirmed' || preview?.outcome === 'changed') && <button onClick={() => void stopPreview()}><Square size={13} /> Stop Preview</button>}</div>}
                {browser.error && <div className={styles.error} role="alert">{browser.error}<button onClick={() => void window.electron.discovery.openExternal(browser.url)}>Open in browser</button><button onClick={() => void window.electron.discovery.reload()}>Retry</button>{browser.error.includes('stopped unexpectedly') && <button onClick={recoverLastResults}>Reopen last results</button>}</div>}
                {preview?.audible && preview.outcome === 'paused' && <div className={styles.previewStatus}>Bandcamp preview playing · Beta Player paused</div>}
            </header>
            <div className={styles.browserArea} ref={browserAreaRef} aria-label="Bandcamp results" />
        </section>
    );
}
