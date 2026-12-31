import { Stack } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useStore } from '../store';
import { useEffect, useRef } from 'react';
import { AppState, Platform, PermissionsAndroid } from 'react-native';
import { useRouter, useSegments } from 'expo-router';
import { setupPlayer } from '../services/player';
import { useVolumeButtons } from '../services/useVolumeButtons';
import { registerBackgroundSync } from '../services/BackgroundSyncService';
import { SilentRefreshHandler } from '../components/SilentRefreshHandler';
import { FloatingPlayer } from '../components/FloatingPlayer';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { remoteRecoveryService } from '../services/remote-recovery';

SplashScreen.preventAutoHideAsync();

export default function RootLayout() {
    const connectionStatus = useStore(state => state.connectionStatus);
    const mode = useStore(state => state.mode);
    const auth = useStore(state => state.auth);
    const saveQueue = useStore(state => state.saveQueue);

    const router = useRouter();
    const segments = useSegments() as string[];
    const appState = useRef(AppState.currentState);

    const lastNavigatedPath = useRef<string | null>(null);

    // Listen for hardware volume button presses
    useVolumeButtons();

    useEffect(() => {
        remoteRecoveryService.start((ip, options) => useStore.getState().connect(ip, options));
        const playbackSubscription = useStore.subscribe(state => {
            remoteRecoveryService.updatePlayback(state.mode, state.isPlaying);
        });
        remoteRecoveryService.updatePlayback(useStore.getState().mode, useStore.getState().isPlaying);
        return () => {
            playbackSubscription();
            remoteRecoveryService.stop();
        };
    }, []);

    useEffect(() => {
        const init = async () => {
            await setupPlayer();
            await registerBackgroundSync();
            try {
                await SplashScreen.hideAsync();
            } catch (e) {
                console.warn(e);
            }
        };

        init();

        if (Platform.OS === 'android' && Platform.Version >= 33) {
            PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS)
                .catch(console.warn);
        }
    }, []);

    useEffect(() => {
        // Save queue when app goes to background
        const subscription = AppState.addEventListener('change', nextAppState => {
            if (
                appState.current?.match(/active/) &&
                nextAppState.match(/inactive|background/)
            ) {
                console.log('[RootLayout] App moved to background, saving queue...');
                saveQueue();
            } else if (
                appState.current?.match(/inactive|background/) &&
                nextAppState === 'active'
            ) {
                // App coming to foreground - check if we should navigate to player
                const state = useStore.getState();
                const { mobileScrobblerService } = require('../services/MobileScrobblerService');
                void mobileScrobblerService.handleAppForeground();
                const canAccess = state.mode === 'remote'
                    ? state.connectionStatus === 'connected'
                    : state.auth.isAuthenticated;

                const isRoot = segments.length === 0 || segments[0] === 'index';
                if (canAccess && isRoot && state.currentTrack) {
                    console.log('[RootLayout] App foregrounded with active state, navigating to player');
                    router.replace('/(tabs)/player');
                }
            }
            appState.current = nextAppState;
        });

        return () => {
            subscription.remove();
        };
    }, [saveQueue, router, segments]);

    useEffect(() => {
        const inTabsGroup = segments[0] === '(tabs)';
        const isLoginScreen = segments.length === 0 || segments[0] === 'index';
        const isAuthScreen = segments[0] === 'bandcamp_login';

        const canAccessApp = mode === 'remote' ? connectionStatus === 'connected' : auth.isAuthenticated;

        let targetPath: string | null = null;

        if (canAccessApp && (isLoginScreen || isAuthScreen)) {
            targetPath = '/(tabs)/player';
        } else if (!canAccessApp && inTabsGroup) {
            targetPath = '/';
        }

        if (targetPath && targetPath !== lastNavigatedPath.current) {
            lastNavigatedPath.current = targetPath;
            router.replace(targetPath as any);
        }
    }, [connectionStatus, segments, router, mode, auth, auth.isAuthenticated]);

    return (
        <GestureHandlerRootView style={{ flex: 1 }}>
            <Stack screenOptions={{ headerShown: false }}>
                <Stack.Screen name="index" />
                <Stack.Screen name="scan" options={{ presentation: 'modal' }} />
                <Stack.Screen name="bandcamp_login" options={{ presentation: 'modal' }} />
                <Stack.Screen name="(tabs)" />
                <Stack.Screen name="discover" />
                <Stack.Screen name="discovery-album" />
                <Stack.Screen name="album_detail" />
                <Stack.Screen name="radio_detail" />
                <Stack.Screen name="about" options={{ presentation: 'modal' }} />
                <Stack.Screen name="settings" options={{ presentation: 'modal' }} />
                <Stack.Screen name="license" />
            </Stack>
            <SilentRefreshHandler />
            <FloatingPlayer />
        </GestureHandlerRootView>
    );
}
