import { useCallback, useId, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, BackHandler, FlatList, Image, Pressable, ScrollView, Text, TextInput, useColorScheme, View } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { ArrowLeft, ArrowRight, ExternalLink, RotateCw, Search, X } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BANDCAMP_DISCOVER_URL, getBandcampSearchUrl, isBandcampBrowseUrl, isBandcampResultsUrl } from '@shared/discovery-url';
import type { DiscoveryPageTheme } from '@shared/discovery-theme';
import { searchBandcampAll, searchBandcampAlbums, searchBandcampArtists, searchBandcampTracks } from '@shared/discovery-search';
import type { DiscoveryAlbumSearchResult, DiscoveryAllSearchResult, DiscoveryArtistSearchResult, DiscoveryTrackSearchResult } from '@shared/discovery-search';
import type { BandcampSearchFilter } from '@shared/discovery-url';
import { DiscoveryBrowser, type DiscoveryBrowserHandle } from '../components/discovery/DiscoveryBrowser';
import { discoveryPreviewPauseService } from '../services/DiscoveryPreviewPauseService';
import type { DiscoveryPreviewObservation } from '../modules/discovery-media';
import { useStore } from '../store';
import { useTheme } from '../theme';

type MobileSearchFilter = 'all' | 'artists' | 'albums' | 'labels' | 'tracks';
type MobileSearchResult = { id: string; category: string; title: string; subtitle: string; url: string; imageUrl: string | null };
type MobileCatalogSearch = { query: string; filter: MobileSearchFilter; status: 'loading' | 'results'; results: MobileSearchResult[] };

const SEARCH_FILTERS: { value: MobileSearchFilter; label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'artists', label: 'Artists' },
    { value: 'labels', label: 'Labels' },    
    { value: 'albums', label: 'Albums' },
    { value: 'tracks', label: 'Tracks' },
];
export default function DiscoverScreen() {
    const colors = useTheme();
    const themePreference = useStore((state) => state.theme);
    const systemColorScheme = useColorScheme();
    const insets = useSafeAreaInsets();
    const router = useRouter();
    const browser = useRef<DiscoveryBrowserHandle>(null);
    const catalogSearchRef = useRef<MobileCatalogSearch | null>(null);
    const catalogSearchRequestIdRef = useRef(0);
    const catalogSearchAbortRef = useRef<AbortController | null>(null);
    const [query, setQuery] = useState('');
    const [searchFilter, setSearchFilter] = useState<MobileSearchFilter>('all');
    const [catalogSearch, setCatalogSearch] = useState<MobileCatalogSearch | null>(null);
    const [catalogNotice, setCatalogNotice] = useState('');
    const [destination, setDestination] = useState(BANDCAMP_DISCOVER_URL);
    const [loading, setLoading] = useState(true);
    const [failedUrl, setFailedUrl] = useState<string | null>(null);
    const [lost, setLost] = useState(false);
    const [browserGeneration, setBrowserGeneration] = useState(0);
    const [focused, setFocused] = useState(true);
    const [previewWarning, setPreviewWarning] = useState('');
    const visitId = `discover-${useId()}`;
    const resultsAnchor = useRef(BANDCAMP_DISCOVER_URL);
    const pageTheme = useMemo<DiscoveryPageTheme>(() => {
        const mode: DiscoveryPageTheme['mode'] = themePreference === 'high-contrast'
            ? 'high-contrast'
            : themePreference === 'system'
                ? (systemColorScheme === 'light' ? 'light' : 'dark')
                : themePreference;

        return {
            mode,
            colorScheme: mode === 'light' ? 'light' : 'dark',
            background: colors.background,
            surface: colors.header,
            surfaceRaised: colors.input,
            text: colors.text,
            mutedText: colors.textSecondary,
            link: mode === 'high-contrast' ? '#00ffff' : mode === 'light' ? '#0077cc' : '#69afc1',
            accent: colors.accent,
            accentHover: colors.accent,
            textOnAccent: mode === 'high-contrast' ? '#000000' : '#ffffff',
            border: colors.border,
            borderSubtle: colors.border,
            borderStrong: colors.border,
        };
    }, [colors, systemColorScheme, themePreference]);

    const setCatalogSearchState = useCallback((next: MobileCatalogSearch | null) => {
        catalogSearchRef.current = next;
        setCatalogSearch(next);
    }, []);

    const cancelCatalogSearch = useCallback(() => {
        catalogSearchRequestIdRef.current += 1;
        catalogSearchAbortRef.current?.abort();
        catalogSearchAbortRef.current = null;
        setCatalogSearchState(null);
    }, [setCatalogSearchState]);

    const navigate = useCallback((url: string, notice = '') => {
        if (!isBandcampBrowseUrl(url)) return;
        cancelCatalogSearch();
        setCatalogNotice(notice);
        setFailedUrl(null);
        setLost(false);
        setDestination(url);
        browser.current?.navigateTo(url);
    }, [cancelCatalogSearch]);

    const fallbackToBandcampSearch = (term: string, filter: MobileSearchFilter, message: string) => {
        const bandcampFilter: BandcampSearchFilter = filter === 'artists' || filter === 'labels'
            ? 'artistsAndLabels'
            : filter;
        const searchUrl = getBandcampSearchUrl(term, bandcampFilter);
        if (!searchUrl) {
            cancelCatalogSearch();
            setCatalogNotice('Could not search that Bandcamp term.');
            return;
        }
        navigate(searchUrl, message);
    };

    const submitSearch = async (filter: MobileSearchFilter = searchFilter) => {
        const term = query.trim();
        if (!term) return;

        catalogSearchRequestIdRef.current += 1;
        catalogSearchAbortRef.current?.abort();
        const requestId = catalogSearchRequestIdRef.current;
        const controller = new AbortController();
        catalogSearchAbortRef.current = controller;
        setSearchFilter(filter);
        setFailedUrl(null);
        setLost(false);
        setCatalogNotice('');
        setCatalogSearchState({ query: term, filter, status: 'loading', results: [] });

        try {
            let results: MobileSearchResult[];
            if (filter === 'all') {
                results = (await searchBandcampAll(term, controller.signal)).map((item: DiscoveryAllSearchResult) => ({
                    id: item.id,
                    category: item.category[0].toUpperCase() + item.category.slice(1),
                    title: item.title,
                    subtitle: item.subtitle,
                    url: item.url,
                    imageUrl: item.imageUrl,
                }));
            } else if (filter === 'artists') {
                results = (await searchBandcampArtists(term, controller.signal))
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
                results = (await searchBandcampArtists(term, controller.signal))
                    .filter((artist: DiscoveryArtistSearchResult) => artist.isLabel)
                    .map((artist: DiscoveryArtistSearchResult) => ({
                        id: artist.id,
                        category: 'Label',
                        title: artist.name,
                        subtitle: artist.location ?? '',
                        url: artist.url,
                        imageUrl: artist.imageUrl,
                    }));
            } else if (filter === 'albums') {
                results = (await searchBandcampAlbums(term, controller.signal)).map((album: DiscoveryAlbumSearchResult) => ({
                    id: album.id,
                    category: 'Album',
                    title: album.title,
                    subtitle: album.artist,
                    url: album.url,
                    imageUrl: album.imageUrl,
                }));
            } else {
                results = (await searchBandcampTracks(term, controller.signal)).map((track: DiscoveryTrackSearchResult) => ({
                    id: track.id,
                    category: 'Track',
                    title: track.title,
                    subtitle: [track.artist, track.album].filter(Boolean).join(' · '),
                    url: track.url,
                    imageUrl: track.imageUrl,
                }));
            }

            if (requestId !== catalogSearchRequestIdRef.current) return;
            catalogSearchAbortRef.current = null;
            if (results.length === 0) {
                fallbackToBandcampSearch(term, filter, filter === 'labels'
                    ? 'No label-only matches came back; showing Bandcamp’s combined artist and label search.'
                    : 'No direct matches came back; showing Bandcamp’s standard search.');
                return;
            }
            setCatalogSearchState({ query: term, filter, status: 'results', results });
        } catch {
            if (requestId !== catalogSearchRequestIdRef.current || controller.signal.aborted) return;
            catalogSearchAbortRef.current = null;
            fallbackToBandcampSearch(term, filter, filter === 'labels'
                ? 'Label-only lookup is unavailable; showing Bandcamp’s combined artist and label search.'
                : 'Direct lookup is unavailable; showing Bandcamp’s standard search.');
        }
    };

    const closeCatalogSearch = useCallback(() => {
        cancelCatalogSearch();
        setCatalogNotice('');
    }, [cancelCatalogSearch]);


    const openInBrowser = () => {
        const safeDestination = isBandcampBrowseUrl(failedUrl) ? failedUrl : destination;
        if (isBandcampBrowseUrl(safeDestination)) void WebBrowser.openBrowserAsync(safeDestination);
    };

    useFocusEffect(useCallback(() => {
        setFocused(true);
        discoveryPreviewPauseService.setActive(true);
        const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
            if (catalogSearchRef.current) {
                closeCatalogSearch();
                return true;
            }
            if (browser.current?.canGoBack()) {
                browser.current.goBack();
                return true;
            }
            return false;
        });
        return () => {
            subscription.remove();
            setFocused(false);
            discoveryPreviewPauseService.setActive(false);
            cancelCatalogSearch();
        };
    }, [cancelCatalogSearch, closeCatalogSearch]));

    const handlePreviewObservation = (observation: DiscoveryPreviewObservation) => {
        void discoveryPreviewPauseService.observe(observation).then((outcome) => {
            if (outcome === 'unconfirmed') {
                setPreviewWarning('Beta Player could not confirm the pause. Its audio may continue. Stop the Bandcamp preview if needed.');
            } else if (outcome === 'changed') {
                setPreviewWarning('Player state changed while the preview started. Stop the Bandcamp preview if audio overlaps.');
            }
        });
    };

    const stopPreview = async () => {
        const outcome = await browser.current?.stopPreview();
        if (outcome !== 'stopped') {
            setBrowserGeneration((value) => value + 1);
            setDestination(resultsAnchor.current);
            setLoading(true);
            setPreviewWarning('The Bandcamp preview could not be stopped. The playback page was closed and results will reopen; position may be lost.');
        } else {
            setPreviewWarning('Bandcamp preview stopped. Beta Player stays paused until you resume.');
        }
    };

    const buttonStyle = { backgroundColor: colors.card, borderColor: colors.border, borderWidth: 1, borderRadius: 9, paddingHorizontal: 12, paddingVertical: 9, flexDirection: 'row' as const, alignItems: 'center' as const, gap: 6 };
    const buttonTextStyle = { color: colors.text, fontSize: 13, fontWeight: '600' as const };

    return (
        <View style={{ flex: 1, backgroundColor: colors.background, paddingTop: insets.top, paddingBottom: insets.bottom }}>
            <View style={{ paddingHorizontal: 12, paddingTop: 8, paddingBottom: 8, borderBottomWidth: 1, borderBottomColor: colors.border, gap: 8 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 9 }}>
                    <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={() => router.back()} hitSlop={8}>
                        <ArrowLeft color={colors.text} size={22} />
                    </Pressable>
                    <Pressable accessibilityRole="button" accessibilityLabel="Discover" onPress={() => {
                        setSearchFilter('all');
                        navigate(BANDCAMP_DISCOVER_URL);
                    }} style={buttonStyle}>
                        <Text style={buttonTextStyle}>Discover</Text>
                    </Pressable>
                    <Pressable accessibilityRole="button" accessibilityLabel="Page back" onPress={() => catalogSearch ? closeCatalogSearch() : browser.current?.goBack()} style={buttonStyle}>
                        <ArrowLeft color={colors.text} size={15} />
                    </Pressable>
                    <Pressable accessibilityRole="button" accessibilityLabel="Page forward" onPress={() => catalogSearch ? closeCatalogSearch() : browser.current?.goForward()} style={buttonStyle}>
                        <ArrowRight color={colors.text} size={15} />
                    </Pressable>
                    <Pressable accessibilityRole="button" accessibilityLabel="Reload page" disabled={catalogSearch?.status === 'loading'} onPress={() => catalogSearch ? void submitSearch(catalogSearch.filter) : browser.current?.reload()} style={[buttonStyle, catalogSearch?.status === 'loading' && { opacity: 0.5 }]}>
                        <RotateCw color={colors.text} size={15} />
                    </Pressable>
                    <Pressable accessibilityRole="button" accessibilityLabel="Open in browser" disabled={!!catalogSearch} onPress={openInBrowser} style={[buttonStyle, catalogSearch && { opacity: 0.5 }]}>
                        <ExternalLink color={colors.text} size={15} />
                    </Pressable>
                    {(catalogSearch ? catalogSearch.status === "loading" : loading) && <ActivityIndicator color={colors.accent} size="small" />}
                </View>
                <View style={{ flexDirection: 'row', gap: 7 }}>
                    <TextInput
                        accessibilityLabel="Search Bandcamp"
                        value={query}
                        onChangeText={(value) => {
                            cancelCatalogSearch();
                            setCatalogNotice('');
                            setQuery(value);
                            setSearchFilter('all');
                        }}
                        onSubmitEditing={() => void submitSearch(searchFilter)}
                        returnKeyType="search"
                        placeholder="Search by artist, album, track, or label"
                        placeholderTextColor={colors.textSecondary}
                        style={{ flex: 1, color: colors.text, backgroundColor: colors.input, borderRadius: 9, paddingHorizontal: 12, paddingVertical: 9, fontSize: 14 }}
                    />
                    <Pressable accessibilityRole="button" accessibilityLabel="Search" onPress={() => void submitSearch(searchFilter)} style={[buttonStyle, { backgroundColor: colors.accent, borderColor: colors.accent }]}>
                        <Search color="#fff" size={17} />
                    </Pressable>
                </View>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 7 }}>
                    {SEARCH_FILTERS.map(({ value, label }) => <Pressable
                        key={value}
                        accessibilityRole="button"
                        accessibilityLabel={label}
                        accessibilityState={{ selected: searchFilter === value }}
                        onPress={() => void submitSearch(value)}
                        style={[buttonStyle, searchFilter === value && { backgroundColor: colors.accent, borderColor: colors.accent }]}
                    >
                        <Text style={[buttonTextStyle, searchFilter === value && { color: '#fff' }]}>{label}</Text>
                    </Pressable>)}
                </ScrollView>
                {catalogNotice ? <View accessibilityRole="alert" style={{ padding: 8, borderRadius: 8, backgroundColor: colors.card }}>
                    <Text style={{ color: colors.text }}>{catalogNotice}</Text>
                </View> : null}
                {failedUrl && (
                    <View accessibilityRole="alert" style={{ padding: 10, borderRadius: 8, backgroundColor: colors.card, gap: 7 }}>
                        <Text style={{ color: colors.text }}>Bandcamp could not load this page.</Text>
                        <View style={{ flexDirection: 'row', gap: 10 }}>
                            <Pressable onPress={() => navigate(failedUrl)}><Text style={{ color: colors.accent, fontWeight: '700' }}>Retry</Text></Pressable>
                            <Pressable onPress={openInBrowser}><Text style={{ color: colors.accent, fontWeight: '700' }}>Open in browser</Text></Pressable>
                            <Pressable onPress={() => setFailedUrl(null)}><X color={colors.textSecondary} size={17} /></Pressable>
                        </View>
                    </View>
                )}
                {lost && (
                    <Pressable accessibilityRole="button" onPress={() => {
                        setBrowserGeneration((value) => value + 1);
                        setDestination(resultsAnchor.current);
                        setLost(false);
                        setLoading(true);
                    }}>
                        <Text style={{ color: colors.accent }}>Browser closed unexpectedly. Reopen last results? Scroll position may be lost.</Text>
                    </Pressable>
                )}
                {previewWarning ? (
                    <View accessibilityRole="alert" style={{ padding: 9, borderRadius: 8, backgroundColor: colors.card, gap: 7 }}>
                        <Text style={{ color: colors.text, fontSize: 12 }}>{previewWarning}</Text>
                        <View style={{ flexDirection: 'row', gap: 12 }}>
                            <Pressable onPress={() => void stopPreview()}><Text style={{ color: colors.accent, fontWeight: '700' }}>Stop Preview</Text></Pressable>
                            <Pressable onPress={() => setPreviewWarning('')}><Text style={{ color: colors.textSecondary }}>Dismiss</Text></Pressable>
                        </View>
                    </View>
                ) : null}
            </View>
            <View style={{ flex: 1, display: catalogSearch ? 'none' : 'flex' }}>
                <DiscoveryBrowser
                    ref={browser}
                    initialUrl={destination}
                    resetToken={browserGeneration}
                    active={focused}
                    visitId={visitId}
                    pageTheme={pageTheme}
                    onPreviewObservation={handlePreviewObservation}
                    onDestinationChange={(url) => {
                        setDestination(url);
                        if (isBandcampResultsUrl(url)) resultsAnchor.current = url;
                        setFailedUrl(null);
                        setLoading(false);
                        setLost(false);
                    }}
                    onLoadingChange={setLoading}
                    onFailure={(url) => setFailedUrl(url)}
                    onProcessLoss={() => {
                        setLoading(false);
                        setLost(true);
                    }}
                />
            </View>
            {catalogSearch && <View style={{ flex: 1, backgroundColor: colors.background }}>
                <FlatList
                    data={catalogSearch.results}
                    keyExtractor={(item) => item.category + '-' + item.id}
                    contentInsetAdjustmentBehavior="automatic"
                    keyboardShouldPersistTaps="handled"
                    contentContainerStyle={{ paddingHorizontal: 12, paddingTop: 12, paddingBottom: 24, gap: 9 }}
                    ListHeaderComponent={<View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10, paddingBottom: 4 }}>
                        <View style={{ flex: 1, gap: 4 }}>
                            <Text accessibilityRole="header" style={{ color: colors.text, fontSize: 17, fontWeight: '700' }}>
                                {catalogSearch.status === 'loading' ? 'Searching Bandcamp…' : 'Results for "' + catalogSearch.query + '"'}
                            </Text>
                            {catalogSearch.status === 'results' ? <Text style={{ color: colors.textSecondary }}>{catalogSearch.results.length} matches</Text> : null}
                        </View>
                        <Pressable accessibilityRole="button" onPress={closeCatalogSearch} style={buttonStyle}>
                            <Text style={buttonTextStyle}>Return to page</Text>
                        </Pressable>
                    </View>}
                    ListEmptyComponent={catalogSearch.status === 'loading' ? <View accessibilityLiveRegion="polite" style={{ alignItems: 'center', paddingVertical: 24, gap: 10 }}>
                        <ActivityIndicator color={colors.accent} />
                        <Text style={{ color: colors.textSecondary }}>Searching Bandcamp…</Text>
                    </View> : undefined}
                    renderItem={({ item }) => <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={item.category + ': ' + item.title + (item.subtitle ? ', ' + item.subtitle : '')}
                        onPress={() => navigate(item.url)}
                        style={{ flexDirection: 'row', alignItems: 'center', gap: 11, minHeight: 82, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.card }}
                    >
                        {item.imageUrl
                            ? <Image source={{ uri: item.imageUrl }} style={{ width: 62, height: 62, borderRadius: 7, backgroundColor: colors.input }} resizeMode="cover" accessible={false} />
                            : <View style={{ width: 62, height: 62, borderRadius: 7, backgroundColor: colors.input }} accessible={false} />}
                        <View style={{ flex: 1, gap: 3 }}>
                            <Text style={{ color: colors.textSecondary, fontSize: 11, textTransform: 'uppercase' }} selectable>{item.category}</Text>
                            <Text style={{ color: colors.text, fontSize: 14, fontWeight: '700' }} selectable>{item.title}</Text>
                            {item.subtitle ? <Text style={{ color: colors.textSecondary, fontSize: 12 }} selectable>{item.subtitle}</Text> : null}
                        </View>
                    </Pressable>}
                />
            </View>}
        </View>
    );
}
