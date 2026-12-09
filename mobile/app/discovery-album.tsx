import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Image, Pressable, ScrollView, Text, View } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { ArrowLeft, ExternalLink, ListPlus, Play, SkipForward } from 'lucide-react-native';
import type { Album, Track } from '@shared/types';
import type { DiscoveryAlbumAction, DiscoveryAlbumError, DiscoveryEligibility } from '@shared/discovery-album';
import { normalizeBandcampAlbumUrl } from '@shared/discovery-url';
import { useStore } from '../store';
import { discoveryAlbumService } from '../services/DiscoveryAlbumService';
import { useTheme } from '../theme';

const ERROR_TEXT: Record<DiscoveryAlbumError, string> = {
    'invalid-url': 'This link is not a supported Bandcamp album.',
    unavailable: 'Bandcamp could not find this release.',
    'load-failed': 'Album details could not be loaded.',
    'timed-out': 'The album request took too long.',
    disconnected: 'The desktop connection was lost.',
    'unsupported-desktop': 'Update the desktop app to open albums in Beta Player.',
};

export default function DiscoveryAlbumScreen() {
    const params = useLocalSearchParams<{ url?: string | string[] }>();
    const router = useRouter();
    const colors = useTheme();
    const mode = useStore((state) => state.mode);
    const [loading, setLoading] = useState(true);
    const [album, setAlbum] = useState<Album | null>(null);
    const [eligibility, setEligibility] = useState<DiscoveryEligibility>('metadata-only');
    const [errorCode, setErrorCode] = useState<DiscoveryAlbumError | null>(null);
    const [actionMessage, setActionMessage] = useState('');
    const [actionPending, setActionPending] = useState(false);
    const generation = useRef(0);
    const albumUrl = Array.isArray(params.url) ? params.url[0] : params.url;
    const retryDisabled = errorCode === 'unsupported-desktop' || (mode === 'remote' && errorCode === 'disconnected');

    const performLoad = useCallback((requestGeneration: number) => {
        return discoveryAlbumService.open(albumUrl || '').then((result) => {
            if (requestGeneration !== generation.current) return;
            setLoading(false);
            if (result.status === 'ok') {
                setAlbum(result.album);
                setEligibility(result.eligibility);
            } else {
                setAlbum(null);
                setErrorCode(result.code);
            }
        });
    }, [albumUrl]);
    const load = useCallback(() => {
        const requestGeneration = ++generation.current;
        setLoading(true);
        setErrorCode(null);
        setActionMessage('');
        void performLoad(requestGeneration);
    }, [performLoad]);
    const handleRetry = useCallback(() => {
        load();
    }, [load]);

    useEffect(() => {
        const requestGeneration = ++generation.current;
        void Promise.resolve().then(() => performLoad(requestGeneration));
        return () => {
            generation.current += 1;
            discoveryAlbumService.cancelAll();
        };
    }, [performLoad]);

    const runAction = async (action: DiscoveryAlbumAction) => {
        if (!album || eligibility !== 'native-playable' || actionPending) return;
        setActionPending(true);
        setActionMessage('');
        const result = await discoveryAlbumService.applyAction(album.bandcampUrl, action, album);
        setActionPending(false);
        if (result.status === 'ok') {
            router.back();
            return;
        }
        if (result.code === 'timed-out') {
            setActionMessage('The action confirmation timed out. The desktop state is refreshing; the action may have completed.');
        } else if (result.code === 'not-eligible') {
            setActionMessage('This release is no longer available for playback on the active player.');
        } else if (result.code === 'unsupported-desktop') {
            setActionMessage('Update the desktop app to use native album actions.');
        } else {
            setActionMessage('The action could not be completed. Your current playback and queue were left unchanged.');
        }
    };

    const openBandcamp = () => {
        const safeUrl = normalizeBandcampAlbumUrl(album?.bandcampUrl) || normalizeBandcampAlbumUrl(albumUrl);
        if (safeUrl) void WebBrowser.openBrowserAsync(safeUrl);
    };

    const button = (label: string, action: () => void, icon?: ReactNode, disabled = false) => (
        <Pressable accessibilityRole="button" disabled={disabled} onPress={action} style={{ opacity: disabled ? 0.48 : 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 10, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border }}>
            {icon}
            <Text style={{ color: colors.text, fontWeight: '700' }}>{label}</Text>
        </Pressable>
    );

    return (
        <View style={{ flex: 1, backgroundColor: colors.background }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16, borderBottomWidth: 1, borderBottomColor: colors.border }}>
                <Pressable accessibilityRole="button" accessibilityLabel="Back to Discover" onPress={() => router.back()} hitSlop={8}>
                    <ArrowLeft color={colors.text} size={22} />
                </Pressable>
                <Text style={{ color: colors.text, fontSize: 18, fontWeight: '700' }}>Album details</Text>
            </View>
            {loading ? (
                <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 }}>
                    <ActivityIndicator size="large" color={colors.accent} />
                    <Text style={{ color: colors.textSecondary }}>Loading album details…</Text>
                </View>
            ) : errorCode ? (
                <View style={{ flex: 1, justifyContent: 'center', gap: 16, padding: 24 }}>
                    <Text accessibilityRole="alert" style={{ color: colors.text, fontSize: 16, textAlign: 'center' }}>{ERROR_TEXT[errorCode]}</Text>
                    <Pressable
                        accessibilityRole="button"
                        disabled={retryDisabled}
                        onPress={handleRetry}
                        style={{ opacity: retryDisabled ? 0.48 : 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 10, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border }}
                    >
                        <Text style={{ color: colors.text, fontWeight: '700' }}>Retry</Text>
                    </Pressable>
                    {button('Open on Bandcamp', openBandcamp, <ExternalLink color={colors.accent} size={17} />)}
                </View>
            ) : album ? (
                <ScrollView contentContainerStyle={{ padding: 18, gap: 15 }}>
                    {album.artworkUrl ? <Image source={{ uri: album.artworkUrl }} style={{ width: 190, height: 190, borderRadius: 12, alignSelf: 'center' }} /> : null}
                    <View style={{ gap: 4 }}>
                        <Text style={{ color: colors.text, fontSize: 22, fontWeight: '800', textAlign: 'center' }}>{album.title}</Text>
                        <Text style={{ color: colors.textSecondary, fontSize: 16, textAlign: 'center' }}>{album.artist}</Text>
                        <Text style={{ color: colors.textSecondary, textAlign: 'center' }}>{album.trackCount} tracks</Text>
                    </View>
                    {eligibility === 'native-playable' ? (
                        <View style={{ gap: 9 }}>
                            {button('Play album', () => void runAction('play-album'), <Play color={colors.accent} size={17} />, actionPending)}
                            {button('Play next', () => void runAction('play-next'), <SkipForward color={colors.accent} size={17} />, actionPending)}
                            {button('Add to queue', () => void runAction('queue-album'), <ListPlus color={colors.accent} size={17} />, actionPending)}
                        </View>
                    ) : (
                        <Text style={{ color: colors.textSecondary, textAlign: 'center' }}>This release is available to preview on Bandcamp but cannot be played in Beta Player.</Text>
                    )}
                    {actionPending && <ActivityIndicator color={colors.accent} />}
                    {actionMessage ? <Text accessibilityRole="alert" style={{ color: colors.text, textAlign: 'center' }}>{actionMessage}</Text> : null}
                    {button('Open on Bandcamp', openBandcamp, <ExternalLink color={colors.accent} size={17} />)}
                    <View style={{ gap: 8 }}>
                        {album.tracks.slice(0, 40).map((track: Track, index) => (
                            <Text key={track.id || index} style={{ color: colors.textSecondary }}>{index + 1}. {track.title}</Text>
                        ))}
                    </View>
                </ScrollView>
            ) : null}
        </View>
    );
}
