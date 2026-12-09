import { useCallback, useId, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, BackHandler, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import * as WebBrowser from 'expo-web-browser';
import { ArrowLeft, ExternalLink, RotateCw, Search, X } from 'lucide-react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BANDCAMP_DISCOVER_URL, getBandcampSearchUrl, isBandcampBrowseUrl, isBandcampResultsUrl, normalizeBandcampAlbumUrl } from '@shared/discovery-url';
import { DiscoveryBrowser, type DiscoveryBrowserHandle } from '../components/discovery/DiscoveryBrowser';
import { discoveryPreviewPauseService } from '../services/DiscoveryPreviewPauseService';
import type { DiscoveryPreviewObservation } from '../modules/discovery-media';
import { useTheme } from '../theme';

export default function DiscoverScreen() {
    const colors = useTheme();
    const insets = useSafeAreaInsets();
    const router = useRouter();
    const browser = useRef<DiscoveryBrowserHandle>(null);
    const [query, setQuery] = useState('');
    const [destination, setDestination] = useState(BANDCAMP_DISCOVER_URL);
    const [loading, setLoading] = useState(true);
    const [failedUrl, setFailedUrl] = useState<string | null>(null);
    const [lost, setLost] = useState(false);
    const [browserGeneration, setBrowserGeneration] = useState(0);
    const [selectedAlbumUrl, setSelectedAlbumUrl] = useState<string | null>(null);
    const [focused, setFocused] = useState(true);
    const [previewWarning, setPreviewWarning] = useState('');
    const visitId = `discover-${useId()}`;
    const resultsAnchor = useRef(BANDCAMP_DISCOVER_URL);
    const returnToResultsOnFocus = useRef(false);

    const candidateAlbum = useMemo(() => normalizeBandcampAlbumUrl(destination), [destination]);

    const navigate = useCallback((url: string) => {
        if (!isBandcampBrowseUrl(url)) return;
        setFailedUrl(null);
        setLost(false);
        setSelectedAlbumUrl(null);
        setDestination(url);
        browser.current?.navigateTo(url);
    }, []);

    const submitSearch = (albumsOnly = false) => {
        const searchUrl = getBandcampSearchUrl(query, albumsOnly);
        if (searchUrl) navigate(searchUrl);
    };

    const openSelectedAlbum = (url: string | null) => {
        if (!url) return;
        returnToResultsOnFocus.current = Boolean(candidateAlbum);
        setSelectedAlbumUrl(url);
        router.push({ pathname: '/discovery-album', params: { url } });
    };

    const pasteAlbum = async () => {
        const pasted = await Clipboard.getStringAsync();
        const normalized = normalizeBandcampAlbumUrl(pasted.trim());
        if (!normalized) {
            Alert.alert('Unsupported Bandcamp link', 'Paste a public Bandcamp album link to open it in Beta Player.');
            return;
        }
        openSelectedAlbum(normalized);
    };

    const openInBrowser = () => {
        const safeDestination = isBandcampBrowseUrl(failedUrl) ? failedUrl : destination;
        if (isBandcampBrowseUrl(safeDestination)) void WebBrowser.openBrowserAsync(safeDestination);
    };

    useFocusEffect(useCallback(() => {
        setFocused(true);
        discoveryPreviewPauseService.setActive(true);
        if (returnToResultsOnFocus.current) {
            returnToResultsOnFocus.current = false;
            requestAnimationFrame(() => {
                void (async () => {
                    const restored = await browser.current?.goBackTo(resultsAnchor.current);
                    if (!restored) navigate(resultsAnchor.current);
                })();
            });
        }
        const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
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
        };
    }, [navigate]));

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
        <View style={{ flex: 1, backgroundColor: colors.background, paddingTop: insets.top }}>
            <View style={{ paddingHorizontal: 12, paddingTop: 8, paddingBottom: 8, borderBottomWidth: 1, borderBottomColor: colors.border, gap: 8 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 9 }}>
                    <Pressable accessibilityRole="button" accessibilityLabel="Back" onPress={() => router.back()} hitSlop={8}>
                        <ArrowLeft color={colors.text} size={22} />
                    </Pressable>
                    <Text style={{ color: colors.text, fontSize: 18, fontWeight: '700', flex: 1 }}>Discover Bandcamp</Text>
                    {loading && <ActivityIndicator color={colors.accent} size="small" />}
                </View>
                <View style={{ flexDirection: 'row', gap: 7 }}>
                    <TextInput
                        accessibilityLabel="Search Bandcamp"
                        value={query}
                        onChangeText={setQuery}
                        onSubmitEditing={() => submitSearch()}
                        returnKeyType="search"
                        placeholder="Artist, album, track, or label"
                        placeholderTextColor={colors.textSecondary}
                        style={{ flex: 1, color: colors.text, backgroundColor: colors.input, borderRadius: 9, paddingHorizontal: 12, paddingVertical: 9, fontSize: 14 }}
                    />
                    <Pressable accessibilityRole="button" accessibilityLabel="Search" onPress={() => submitSearch()} style={[buttonStyle, { backgroundColor: colors.accent, borderColor: colors.accent }]}>
                        <Search color="#fff" size={17} />
                    </Pressable>
                    <Pressable accessibilityRole="button" onPress={() => submitSearch(true)} style={buttonStyle}>
                        <Text style={buttonTextStyle}>Albums</Text>
                    </Pressable>
                </View>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 7 }}>
                    <Pressable accessibilityRole="button" onPress={() => navigate(BANDCAMP_DISCOVER_URL)} style={buttonStyle}>
                        <Text style={buttonTextStyle}>Browse</Text>
                    </Pressable>
                    <Pressable accessibilityRole="button" onPress={() => browser.current?.goBack()} style={buttonStyle}>
                        <ArrowLeft color={colors.text} size={15} /><Text style={buttonTextStyle}>Page back</Text>
                    </Pressable>
                    <Pressable accessibilityRole="button" onPress={() => browser.current?.reload()} style={buttonStyle}>
                        <RotateCw color={colors.text} size={15} /><Text style={buttonTextStyle}>Reload</Text>
                    </Pressable>
                    <Pressable accessibilityRole="button" onPress={pasteAlbum} style={buttonStyle}>
                        <Text style={buttonTextStyle}>Paste Bandcamp link</Text>
                    </Pressable>
                    <Pressable accessibilityRole="button" onPress={openInBrowser} style={buttonStyle}>
                        <ExternalLink color={colors.text} size={15} /><Text style={buttonTextStyle}>Open in browser</Text>
                    </Pressable>
                </ScrollView>
                {(candidateAlbum || selectedAlbumUrl) && (
                    <Pressable accessibilityRole="button" onPress={() => openSelectedAlbum(selectedAlbumUrl || candidateAlbum)} style={[buttonStyle, { justifyContent: 'center', backgroundColor: colors.accent, borderColor: colors.accent }]}>
                        <Text style={{ color: '#fff', fontWeight: '700' }}>Open album in Beta Player</Text>
                    </Pressable>
                )}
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
            <DiscoveryBrowser
                ref={browser}
                initialUrl={destination}
                resetToken={browserGeneration}
                active={focused}
                visitId={visitId}
                onPreviewObservation={handlePreviewObservation}
                onDestinationChange={(url) => {
                    setDestination(url);
                    if (isBandcampResultsUrl(url)) resultsAnchor.current = url;
                    setFailedUrl(null);
                    setSelectedAlbumUrl(null);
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
    );
}
