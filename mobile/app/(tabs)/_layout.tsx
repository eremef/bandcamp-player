import { Tabs } from 'expo-router';
import { Disc3, Library, ListMusic, Radio, ListOrdered, User, WifiOff, Compass } from 'lucide-react-native';
import { useStore } from '../../store';
import { Redirect, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Platform, View, Text } from 'react-native';
import { useTheme } from '../../theme';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';

const TAB_NAMES = ['player', 'collection', 'artists', 'playlists', 'radio', 'discovery', 'queue' ] as const;

function createTabLabel(label: string) {
    return function TabLabel({ color }: { color: any }) {
        return <Text
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.9}
            style={{ color, fontSize: 11, lineHeight: 11, textAlign: 'center', width: '125%', bottom: 0 }}
        >
            {label}
        </Text>
    };
}

export default function TabLayout() {
    const connectionStatus = useStore((state) => state.connectionStatus);
    const mode = useStore((state) => state.mode);
    const auth = useStore((state) => state.auth);
    const offlineMode = useStore((state) => state.offlineMode);
    const swipeTabsEnabled = useStore((state) => state.swipeTabsEnabled);
    const insets = useSafeAreaInsets();

    const colors = useTheme();
    const router = useRouter();

    const isConnected = connectionStatus === 'connected';
    const isStandaloneAuth = mode === 'standalone' && auth.isAuthenticated;

    if (!isConnected && !isStandaloneAuth) {
        return <Redirect href="/" />;
    }

    return (
        <View style={{ flex: 1 }}>
            <Tabs
                screenOptions={{
                    headerShown: false,
                    tabBarStyle: {
                        backgroundColor: colors.background,
                        borderTopColor: colors.border,
                        height: 60 + (Platform.OS === 'android' ? insets.bottom : 0),
                        paddingBottom: 8 + (Platform.OS === 'android' ? insets.bottom : 0),
                        paddingTop: 8                    },
                    tabBarActiveTintColor: colors.accent,
                    tabBarInactiveTintColor: colors.textSecondary,
                }}
                screenLayout={({ route, navigation, children }) => {
                    if (!swipeTabsEnabled) {
                        return <View style={{ flex: 1 }}>{children}</View>;
                    }

                    const currentIndex = TAB_NAMES.indexOf(route.name as (typeof TAB_NAMES)[number]);
                    const swipeGesture = Gesture.Pan()
                        .activeOffsetX([-25, 25])
                        .failOffsetY([-20, 20])
                        .runOnJS(true)
                        .onEnd(({ translationX }) => {
                            if (Math.abs(translationX) < 70 || currentIndex === -1) {
                                return;
                            }

                            const nextIndex = currentIndex + (translationX < 0 ? 1 : -1);
                            const nextTab = TAB_NAMES[nextIndex];
                            if (nextTab) {
                                navigation.navigate(nextTab);
                            }
                        });

                    return (
                        <GestureDetector gesture={swipeGesture}>
                            <View style={{ flex: 1 }}>{children}</View>
                        </GestureDetector>
                    );
                }}
            >
                <Tabs.Screen
                    name="player"
                    options={{
                        title: 'Player',
                        tabBarLabel: createTabLabel('Player'),
                        tabBarIcon: ({ color, size }: { color: any; size: number }) => <Disc3 color={color} size={size} />,
                    }}
                />
                <Tabs.Screen
                    name="collection"
                    options={{
                        title: 'Collection',
                        tabBarLabel: createTabLabel('Collection'),
                        tabBarIcon: ({ color, size }: { color: any; size: number }) => <Library color={color} size={size} />,
                    }}
                />
                <Tabs.Screen
                    name="artists"
                    options={{
                        title: 'Artists',
                        tabBarLabel: createTabLabel('Artists'),
                        tabBarIcon: ({ color, size }: { color: any; size: number }) => <User color={color} size={size} />,
                    }}
                />
                <Tabs.Screen
                    name="playlists"
                    options={{
                        title: 'Playlists',
                        tabBarLabel: createTabLabel('Playlists'),
                        tabBarIcon: ({ color, size }: { color: any; size: number }) => <ListMusic color={color} size={size} />,
                    }}
                />
                <Tabs.Screen
                    name="radio"
                    options={{
                        title: 'Radio',
                        tabBarLabel: createTabLabel('Radio'),
                        tabBarIcon: ({ color, size }: { color: any; size: number }) => <Radio color={color} size={size} />,
                    }}
                />
                <Tabs.Screen
                    name="discovery"
                    listeners={{
                        tabPress: (event) => {
                            event.preventDefault();
                            router.push('/discover');
                        },
                    }}
                    options={{
                        title: 'Discover',
                        tabBarLabel: createTabLabel('Discover'),
                        tabBarIcon: ({ color, size }: { color: any; size: number }) => <Compass color={color} size={size} />,
                    }}
                />
                <Tabs.Screen
                    name="queue"
                    options={{
                        title: 'Queue',
                        tabBarLabel: createTabLabel('Queue'),
                        tabBarIcon: ({ color, size }: { color: any; size: number }) => <ListOrdered color={color} size={size} />,
                    }}
                />                
            </Tabs>
            {offlineMode && (
                <View style={{
                    position: 'absolute',
                    bottom: 60 + (Platform.OS === 'android' ? insets.bottom : 0),
                    left: 0,
                    right: 0,
                    backgroundColor: colors.background,
                    borderTopWidth: 1,
                    borderTopColor: colors.border,
                    paddingVertical: 4,
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexDirection: 'row',
                    zIndex: 100,
                }} pointerEvents="none">
                    <WifiOff color={colors.textSecondary} size={12} style={{ marginRight: 6 }} />
                    <Text style={{ color: colors.textSecondary, fontSize: 11, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.5 }}>
                        Offline Mode
                    </Text>
                </View>
            )}
        </View>
    );
}
