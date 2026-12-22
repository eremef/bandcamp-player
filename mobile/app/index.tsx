import { useState, useEffect, useRef } from 'react';
import { View, Text, TextInput, TouchableOpacity, StyleSheet, ActivityIndicator, ScrollView, Switch, Alert, Keyboard, KeyboardAvoidingView, Platform, PermissionsAndroid } from 'react-native';
import { useStore } from '../store';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Wifi, AlertCircle, Globe, LogIn, Camera, Compass } from 'lucide-react-native';
import { useTheme } from '../theme';
import { useRouter } from 'expo-router';
import { webSocketService } from '../services/WebSocketService';
import { loadRemoteSecurityMode, saveRemoteSecurityMode } from '../services/remote-security-mode';
import type { RemoteSecurityMode } from '../services/remote-security-mode';
import { isLanIpv4, parseRemotePairingTicket } from '@shared/remote-pairing-ticket';
import { remoteRecoveryService } from '../services/remote-recovery';
import { RemoteNetwork } from '../modules/remote-network';

export default function ConnectScreen() {
    const insets = useSafeAreaInsets();
    const {
        connect, disconnectRemote, setHostIp, hostIp, connectionStatus, recentIps, autoConnect, removeRecentIp, startScan, isScanning,
        mode, setMode, auth
    } = useStore();
    const colors = useTheme();
    const router = useRouter();
    const [ipInput, setIpInput] = useState(hostIp);
    const [isAutoConnecting, setIsAutoConnecting] = useState(true);
    const [securityMode, setSecurityMode] = useState<RemoteSecurityMode>('safe');
    const [pairingCode, setPairingCode] = useState('');
    const [showManualPairing, setShowManualPairing] = useState(false);
    const [connectionError, setConnectionError] = useState('');
    const [keyboardVisible, setKeyboardVisible] = useState(false);
    const [recoverySnapshot, setRecoverySnapshot] = useState(() => remoteRecoveryService.getSnapshot());
    const manualAttempt = useRef(false);

    useEffect(() => {
        // Attempt auto-connect on mount
        const init = async () => {
            try {
                setSecurityMode(await loadRemoteSecurityMode());
                await autoConnect();
            } catch {
                setConnectionError('Could not restore connection settings.');
            } finally {
                setIsAutoConnecting(false);
            }
        };
        init();
    }, [autoConnect]);

    useEffect(() => {
        setIpInput(hostIp);
    }, [hostIp]);

    useEffect(() => {
        const errorSubscription = webSocketService.on('connection-error', (message: string) => {
            if (manualAttempt.current) setConnectionError(message);
        });
        const readySubscription = webSocketService.on('connection-ready', () => {
            manualAttempt.current = false;
            setConnectionError('');
        });
        const failureSubscription = webSocketService.on('connection-failed', () => {
            manualAttempt.current = false;
        });
        return () => {
            errorSubscription();
            readySubscription();
            failureSubscription();
            manualAttempt.current = false;
        };
    }, []);

    useEffect(() => remoteRecoveryService.subscribe(() => {
        setRecoverySnapshot(remoteRecoveryService.getSnapshot());
    }), []);

    useEffect(() => {
        const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
        const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
        const showSubscription = Keyboard.addListener(showEvent, () => setKeyboardVisible(true));
        const hideSubscription = Keyboard.addListener(hideEvent, () => setKeyboardVisible(false));
        return () => {
            showSubscription.remove();
            hideSubscription.remove();
        };
    }, []);

    // Auto-redirect to player when connected or authenticated and ready
    useEffect(() => {
        if (!isAutoConnecting) {
            const canAccess =
                ((mode === 'remote' || mode === 'standalone') && connectionStatus === 'connected') &&
                (mode === 'remote' || (mode === 'standalone' && auth.isAuthenticated));

            if (canAccess && useStore.getState().currentTrack) {
                console.log('[ConnectScreen] Conditions met, auto-redirecting to player');
                router.replace('/(tabs)/player');
            }
        }
    }, [connectionStatus, mode, auth.isAuthenticated, isAutoConnecting, router]);

    const handleConnect = async (ip?: string) => {
        setConnectionError('');

        const beginManualConnection = (host: string, options: Parameters<typeof connect>[1]) => {
            manualAttempt.current = true;
            setHostIp(host);
            void connect(host, options);
        };

        if (securityMode === 'safe' && !ip) {
            const entry = pairingCode.trim();
            const ticket = parseRemotePairingTicket(entry);

            if (ticket) {
                setIpInput(ticket.host);
                beginManualConnection(ticket.host, {
                    mode: 'safe',
                    port: ticket.port,
                    pairingCode: ticket.code,
                    caFingerprint: ticket.caFingerprint,
                });
                return;
            }

            const targetIp = entry || ipInput.trim();
            if (!isLanIpv4(targetIp)) {
                setConnectionError('Paste the complete pairing code from desktop Settings, or enter the IP address of an already paired desktop.');
                return;
            }

            beginManualConnection(targetIp, { mode: 'safe' });
            return;
        }

        const targetIp = ip || ipInput.trim();
        if (!targetIp) {
            setConnectionError('Enter the desktop IP address.');
            return;
        }

        if (securityMode === 'unsafe') {
            remoteRecoveryService.beginManualSelection();
            if (Platform.OS === 'android') {
                await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION, {
                    title: 'Allow Wi-Fi identity access',
                    message: 'Beta Player uses the Wi-Fi name to limit automatic reconnection to the network selected for this desktop.',
                    buttonPositive: 'Allow',
                    buttonNegative: 'Continue without automatic recovery',
                });
            } else if (Platform.OS === 'ios') {
                await RemoteNetwork?.requestWifiIdentityPermission?.();
            }
        }

        beginManualConnection(targetIp, { mode: securityMode });
    };

    const updateSecurityMode = async (newMode: RemoteSecurityMode) => {
        try {
            await saveRemoteSecurityMode(newMode);
            setSecurityMode(newMode);
        } catch {
            Alert.alert('Could not save Secure Mode', 'Try again before connecting.');
        }
    };

    const handleSecurityModeChange = (enableSecureMode: boolean) => {
        if (!enableSecureMode) {
            Alert.alert(
                'Disable secure mode?',
                'Unencrypted communication can be intercepted by others on your local network. Only disable this mode if you trust your network. The desktop app\'s Secure Mode must also be disabled.',
                [
                    { text: 'Cancel', style: 'cancel' },
                    { text: 'Disable', style: 'destructive', onPress: () => void updateSecurityMode('unsafe') },
                ],
            );
            return;
        }
        void updateSecurityMode('safe');
    };

    const handleModeSelect = async (newMode: 'remote' | 'standalone') => {
        await setMode(newMode);
        if (newMode === 'remote' && useStore.getState().connectionStatus === 'connected') {
            router.replace('/(tabs)/player');
        }
    };

    const handleStandaloneLogin = () => {
        router.push('/bandcamp_login');
    };

    const handleStandaloneContinue = async () => {
        await setMode('standalone');
        // If mode was already 'standalone', setMode is a no-op and connectionStatus
        // stays 'disconnected'. Ensure state is restored.
        if (useStore.getState().connectionStatus !== 'connected') {
            await useStore.getState().restoreStandaloneState();
        }
        router.replace('/(tabs)/player');
    };

    if (isAutoConnecting) {
        const targetHost = recoverySnapshot.targetHost || hostIp;
        return (
            <View style={[styles.container, { backgroundColor: colors.background, paddingTop: insets.top }]}>
                <View style={styles.content}>
                    <ActivityIndicator size="large" color={colors.accent} />
                    <Text accessibilityLiveRegion="polite" style={[styles.subtitle, { marginTop: 20, color: colors.textSecondary }]}>
                        {targetHost ? `Connecting to ${targetHost}…` : 'Restoring the saved remote connection…'}
                    </Text>
                    {recoverySnapshot.stopPersistenceNeedsRepair && (
                        <TouchableOpacity
                            accessibilityRole="button"
                            accessibilityLabel="Retry saving remote disconnect"
                            onPress={() => void remoteRecoveryService.retryStopPersistence()}
                            style={{ marginTop: 12 }}
                        >
                            <Text style={{ color: colors.accent }}>Retry saving Disconnect</Text>
                        </TouchableOpacity>
                    )}
                    <TouchableOpacity
                        accessibilityRole="button"
                        accessibilityLabel="Connect to a desktop manually"
                        onPress={() => {
                            setIsAutoConnecting(false);
                            setShowManualPairing(true);
                        }}
                        style={{ marginTop: 12 }}
                    >
                        <Text style={{ color: colors.accent }}>Connect manually</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                        accessibilityRole="button"
                        accessibilityLabel="Disconnect remote desktop"
                        onPress={() => {
                        setIsAutoConnecting(false);
                        void disconnectRemote();
                    }}>
                        <Text style={{ color: '#ff4444', marginTop: 20 }}>Disconnect</Text>
                    </TouchableOpacity>
                </View>
            </View>
        );
    }

    return (
        <KeyboardAvoidingView
            style={[styles.container, { backgroundColor: colors.background, paddingTop: insets.top }]}
            behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        >
            <ScrollView
                contentContainerStyle={[styles.scrollContent, keyboardVisible && styles.keyboardScrollContent]}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode="on-drag"
            >
                <View style={[styles.content, keyboardVisible && styles.keyboardContent]}>

                    {!keyboardVisible && (
                        <>
                            {/* App Hero / Title */}
                            <View style={[styles.iconContainer, { backgroundColor: colors.card, borderColor: colors.border }]}>
                                {mode === 'remote' ? (
                                    <Wifi size={64} color={colors.accent} />
                                ) : (
                                    <Globe size={64} color={colors.accent} />
                                )}
                            </View>

                            <Text style={[styles.title, { color: colors.text }]}>
                                {mode === 'remote' ? 'Remote mode' : 'Standalone mode'}
                            </Text>

                            <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
                                {mode === 'remote'
                                    ? 'Control your desktop player'
                                    : (auth.isAuthenticated
                                        ? `Logged in as ${auth.user?.displayName || auth.user?.username}`
                                        : 'Play your collection directly')}
                            </Text>

                            <TouchableOpacity
                                accessibilityRole="button"
                                onPress={() => router.push('/discover')}
                                style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 11, paddingHorizontal: 16, marginTop: 16, borderRadius: 12, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border }}
                            >
                                <Compass size={18} color={colors.accent} />
                                <Text style={{ color: colors.text, fontWeight: '700' }}>Discover Bandcamp</Text>
                            </TouchableOpacity>

                            {/* Mode Selector - Now below title for better visibility */}
                            <View style={[styles.modeContainer, { backgroundColor: colors.input, borderRadius: 16, padding: 4 }]}>
                                <TouchableOpacity
                                    style={[
                                        styles.modeButtonSmall,
                                        mode === 'remote' && { backgroundColor: colors.card }
                                    ]}
                                    onPress={() => handleModeSelect('remote')}
                                >
                                    <Text style={[styles.modeTextSmall, { color: mode === 'remote' ? colors.text : colors.textSecondary }]}>Remote</Text>
                                </TouchableOpacity>

                                <TouchableOpacity
                                    style={[
                                        styles.modeButtonSmall,
                                        mode === 'standalone' && { backgroundColor: colors.card }
                                    ]}
                                    onPress={() => handleModeSelect('standalone')}
                                >
                                    <Text style={[styles.modeTextSmall, { color: mode === 'standalone' ? colors.text : colors.textSecondary }]}>Standalone</Text>
                                </TouchableOpacity>
                            </View>
                        </>
                    )}

                    {mode === 'remote' ? (
                        <View style={{ width: '100%', alignItems: 'center' }}>
                            {recoverySnapshot.status !== 'idle' && recoverySnapshot.status !== 'ready' && (
                                <View style={{ width: '100%', alignItems: 'center', marginBottom: 16 }}>
                                    {!!(recoverySnapshot.targetHost || hostIp) && (
                                        <Text style={[styles.sectionLabel, { color: colors.textSecondary, marginBottom: 8 }]}>
                                            Target desktop: {recoverySnapshot.targetHost || hostIp}
                                        </Text>
                                    )}
                                    <Text accessibilityLiveRegion="polite" style={[styles.sectionLabel, { color: colors.textSecondary, marginBottom: 8 }]}>
                                        {recoverySnapshot.status === 'stopped'
                                            ? 'Disconnected. Automatic reconnection is off.'
                                            : recoverySnapshot.message || 'Remote connection status updated.'}
                                    </Text>
                                    {recoverySnapshot.stopPersistenceNeedsRepair && (
                                        <TouchableOpacity
                                            accessibilityRole="button"
                                            accessibilityLabel="Retry saving remote disconnect"
                                            onPress={() => void remoteRecoveryService.retryStopPersistence()}
                                            style={{ marginBottom: 8 }}
                                        >
                                            <Text style={{ color: colors.accent }}>Retry saving Disconnect</Text>
                                        </TouchableOpacity>
                                    )}
                                    <TouchableOpacity
                                        accessibilityRole="button"
                                        accessibilityLabel="Connect to a desktop manually"
                                        onPress={() => setShowManualPairing(true)}
                                        style={{ marginBottom: 8 }}
                                    >
                                        <Text style={{ color: colors.accent }}>Connect manually</Text>
                                    </TouchableOpacity>
                                    <TouchableOpacity
                                        accessibilityRole="button"
                                        accessibilityLabel="Disconnect remote desktop"
                                        onPress={() => void disconnectRemote()}
                                    >
                                        <Text style={{ color: '#ff4444', fontWeight: '600' }}>Disconnect</Text>
                                    </TouchableOpacity>
                                </View>
                            )}
                            {webSocketService.isConnected() ? (
                                <View style={{ width: '100%', alignItems: 'center' }}>
                                    <Text style={[styles.sectionLabel, { color: colors.textSecondary, marginBottom: 24 }]}>
                                        Connected to {recoverySnapshot.targetHost || hostIp}
                                    </Text>
                                    <TouchableOpacity
                                        style={[styles.button, { backgroundColor: colors.accent }]}
                                        onPress={() => router.replace('/(tabs)/player')}
                                    >
                                        <Text style={[styles.buttonText, { color: '#fff' }]}>Resume Remote Session</Text>
                                    </TouchableOpacity>

                                    <TouchableOpacity
                                        style={{ marginTop: 24 }}
                                        onPress={() => void disconnectRemote()}
                                    >
                                        <Text style={{ color: '#ff4444', fontWeight: '600' }}>Disconnect</Text>
                                    </TouchableOpacity>
                                </View>
                            ) : (
                                <>
                                    {!keyboardVisible && (
                                        <View style={[styles.securityOption, { backgroundColor: colors.input, borderColor: colors.border }]}>
                                            <View style={{ flex: 1 }}>
                                                <Text style={{ color: colors.text, fontWeight: '600' }}>Secure Mode</Text>
                                                <Text style={{ color: colors.textSecondary, fontSize: 12, marginTop: 4 }}>Encrypted and paired with this device</Text>
                                            </View>
                                            <Switch
                                                accessibilityLabel="Secure Mode"
                                                value={securityMode === 'safe'}
                                                onValueChange={handleSecurityModeChange}
                                                trackColor={{ false: '#b3261e', true: colors.accent }}
                                            />
                                        </View>
                                    )}



                                    {securityMode === 'safe' ? (
                                        <View style={[styles.pairingFields, keyboardVisible && styles.keyboardPairingFields]}>
                                            {!keyboardVisible && (
                                                <>
                                                    <Text style={[styles.sectionLabel, { color: colors.textSecondary }]}>Scan the QR code here, or with your preferred app.</Text>
                                                    <TouchableOpacity
                                                        style={[styles.scanButton, { borderColor: colors.border }]}
                                                        onPress={() => router.push('/scan')}
                                                    >
                                                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                                                            <Camera size={18} color={colors.accent} />
                                                            <Text style={[styles.scanButtonText, { color: colors.accent }]}>Scan pairing QR code</Text>
                                                        </View>
                                                    </TouchableOpacity>

                                                    <TouchableOpacity
                                                        style={styles.manualPairingToggle}
                                                        onPress={() => setShowManualPairing((visible) => !visible)}
                                                        accessibilityRole="button"
                                                        accessibilityState={{ expanded: showManualPairing }}
                                                    >
                                                        <Text style={[styles.sectionLabel, { color: colors.accent, textDecorationLine: 'underline' }]}>
                                                            Can&apos;t scan? Paste a pairing code manually
                                                        </Text>
                                                    </TouchableOpacity>
                                                </>
                                            )}
                                            {showManualPairing && (
                                                <View style={[styles.manualPairingFields, keyboardVisible && styles.keyboardManualPairingFields]}>
                                                    <Text style={[styles.sectionLabel, keyboardVisible && styles.keyboardSectionLabel, { color: colors.textSecondary }]}>
                                                        {keyboardVisible
                                                            ? 'Paste the complete pairing code from desktop Settings.'
                                                            : 'This code includes the desktop address, pairing code and certificate fingerprint. For an already paired desktop, enter its IP address instead.'}
                                                    </Text>
                                                    <TextInput
                                                        style={[styles.input, keyboardVisible && styles.keyboardInput, { backgroundColor: colors.input, color: colors.text, borderColor: colors.border, fontSize: 14 }]}
                                                        placeholder="Pairing code or paired desktop IP"
                                                        placeholderTextColor={colors.textSecondary}
                                                        value={pairingCode}
                                                        onChangeText={setPairingCode}
                                                        autoCapitalize="none"
                                                        autoCorrect={false}
                                                        spellCheck={false}
                                                    />
                                                </View>
                                            )}
                                        </View>
                                    ) : (
                                        <View style={styles.unsafeSection}>
                                            <Text style={[styles.sectionLabel, { color: colors.textSecondary, marginBottom: 8 }]}>Automatic recovery requires the same Wi-Fi name and local network range. If this information is unavailable, you can still connect manually.</Text>
                                            <TextInput
                                                style={[styles.input, keyboardVisible && styles.keyboardInput, { backgroundColor: colors.input, color: colors.text, borderColor: colors.border, marginBottom: 8, }]}
                                                placeholder="Desktop IP address (e.g. 192.168.1.x)"
                                                placeholderTextColor={colors.textSecondary}
                                                value={ipInput}
                                                onChangeText={setIpInput}
                                                keyboardType="numeric"
                                                autoCapitalize="none"
                                            />
                                        </View>
                                    )}


                                    <TouchableOpacity
                                        style={[styles.button, { backgroundColor: colors.accent, marginBottom: 8, }, keyboardVisible && styles.keyboardButton, connectionStatus === 'connecting' && styles.buttonDisabled]}
                                        onPress={() => handleConnect()}
                                        disabled={connectionStatus === 'connecting'}
                                    >
                                        {connectionStatus === 'connecting' ? (
                                            <ActivityIndicator color="white" />
                                        ) : (
                                            <Text style={[styles.buttonText, { color: '#fff' }]}>Connect</Text>
                                        )}
                                    </TouchableOpacity>

                                    {securityMode === 'unsafe' && !keyboardVisible && <TouchableOpacity
                                        style={[styles.scanButton, { borderColor: colors.border }, isScanning && styles.buttonDisabled]}
                                        onPress={() => startScan({ mode: securityMode })}
                                        disabled={connectionStatus === 'connecting' || isScanning}
                                    >
                                        {isScanning ? (
                                            <ActivityIndicator color={colors.accent} />
                                        ) : (
                                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                                                <Wifi size={18} color={colors.accent} />
                                                <Text style={[styles.scanButtonText, { color: colors.accent }]}>Auto Scan Network</Text>
                                            </View>
                                        )}
                                    </TouchableOpacity>}

                                    {(connectionError || (connectionStatus === 'disconnected' && hostIp && !isAutoConnecting)) && (
                                        <View style={styles.statusContainer}>
                                            <AlertCircle size={16} color="#ff4444" />
                                            <Text style={[styles.errorText, { color: '#ff4444' }]}>{connectionError || 'Disconnected. Check the address and try again.'}</Text>
                                        </View>
                                    )}

                                    {/* Recent IPs */}
                                    {recentIps.length > 0 && !keyboardVisible && (
                                        <View style={styles.recentContainer}>
                                            <Text style={[styles.recentTitle, { color: colors.textSecondary }]}>Recent Connections</Text>
                                            {recentIps.map((ip) => (
                                                <TouchableOpacity
                                                    key={ip}
                                                    style={[styles.recentItem, { backgroundColor: colors.input, borderColor: colors.border }]}
                                                    onPress={() => handleConnect(ip)}
                                                >
                                                    <Text style={[styles.recentText, { color: colors.text }]}>{ip}</Text>
                                                    <TouchableOpacity
                                                        style={styles.removeRecent}
                                                        onPress={() => removeRecentIp(ip)}
                                                        accessibilityRole="button"
                                                        accessibilityLabel={ip === hostIp ? 'Forget saved desktop' : `Remove recent desktop ${ip}`}
                                                    >
                                                        <Text style={[styles.removeRecentText, { color: colors.textSecondary }]}>×</Text>
                                                    </TouchableOpacity>
                                                </TouchableOpacity>
                                            ))}
                                        </View>
                                    )}
                                </>
                            )}
                        </View>
                    ) : (
                        <View style={{ width: '100%', alignItems: 'center' }}>
                            {auth.isAuthenticated ? (
                                <TouchableOpacity
                                    style={[styles.button, { backgroundColor: colors.accent }]}
                                    onPress={handleStandaloneContinue}
                                >
                                    <Text style={[styles.buttonText, { color: '#fff' }]}>Continue to Player</Text>
                                </TouchableOpacity>
                            ) : (
                                <TouchableOpacity
                                    style={[styles.button, { backgroundColor: colors.accent }]}
                                    onPress={handleStandaloneLogin}
                                >
                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                                        <LogIn size={20} color="#fff" />
                                        <Text style={[styles.buttonText, { color: '#fff' }]}>Login to Bandcamp</Text>
                                    </View>
                                </TouchableOpacity>
                            )}
                        </View>
                    )}
                </View>
            </ScrollView>
        </KeyboardAvoidingView>
    );
}

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: '#121212',
    },
    content: {
        alignItems: 'center',
        padding: 24,
    },
    keyboardContent: {
        padding: 12,
        paddingTop: 4,
        paddingBottom: 8,
    },
    scrollContent: {
        flexGrow: 1,
        justifyContent: 'center',
    },
    keyboardScrollContent: {
        justifyContent: 'flex-start',
    },
    modeContainer: {
        flexDirection: 'row',
        marginBottom: 16,
        gap: 8,
        width: '100%',
        maxWidth: 300,
    },
    modeButtonSmall: {
        flex: 1,
        alignItems: 'center',
        paddingVertical: 10,
        borderRadius: 12,
    },
    modeTextSmall: {
        fontWeight: '600',
        fontSize: 14,
    },
    sectionLabel: {
        fontSize: 14,
        marginBottom: 6,
        textAlign: 'center',
    },
    iconContainer: {
        marginBottom: 24,
        padding: 24,
        backgroundColor: '#1a1a1a',
        borderRadius: 50,
        borderWidth: 1,
        borderColor: '#333',
    },
    title: {
        fontSize: 28,
        fontWeight: 'bold',
        color: '#ffffff',
        marginBottom: 8,
        textAlign: 'center',
    },
    subtitle: {
        fontSize: 16,
        color: '#888888',
        marginBottom: 16,
        textAlign: 'center',
        paddingHorizontal: 20,
    },
    inputContainer: {
        width: '100%',
        marginBottom: 24,
    },
    input: {
        backgroundColor: '#1e1e1e',
        color: '#ffffff',
        borderRadius: 12,
        paddingHorizontal: 16,
        fontSize: 18,
        borderWidth: 1,
        borderColor: '#333',
    },
    button: {
        width: '100%',
        height: 56,
        backgroundColor: '#0896afff',
        borderRadius: 12,
        justifyContent: 'center',
        alignItems: 'center',
        flexDirection: 'row',
    },
    scanButton: {
        width: '100%',
        height: 56,
        backgroundColor: 'transparent',
        borderRadius: 12,
        justifyContent: 'center',
        alignItems: 'center',
        flexDirection: 'row',
        borderWidth: 1,
        borderColor: '#333',
    },
    scanButtonText: {
        color: '#0896afff',
        fontSize: 16,
        fontWeight: '600',
    },
    securityOption: {
        width: '100%',
        minHeight: 68,
        paddingHorizontal: 14,
        marginBottom: 16,
        borderWidth: 1,
        borderRadius: 12,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    pairingFields: {
        width: '100%',
        gap: 10,
        marginBottom: 10,
    },
    keyboardPairingFields: {
        gap: 6,
        marginBottom: 4,
    },
    manualPairingToggle: {
        paddingVertical: 0,
    },
    manualPairingFields: {
        gap: 10,
    },
    keyboardManualPairingFields: {
        gap: 6,
    },
    keyboardSectionLabel: {
        fontSize: 12,
        lineHeight: 16,
        marginBottom: 0,
    },
    keyboardInput: {
        height: 44,
        paddingVertical: 6,
        fontSize: 16,
    },
    keyboardButton: {
        height: 48,
    },
    pairingHint: {
        fontSize: 13,
        lineHeight: 19,
        marginBottom: 4,
    },
    unsafeSection: {
        width: '100%',
    },
    unsafeHint: {
        width: '100%',
        fontSize: 13,
        lineHeight: 18,
        marginBottom: 14,
    },
    buttonDisabled: {
        opacity: 0.7,
    },
    buttonText: {
        color: '#ffffff',
        fontSize: 18,
        fontWeight: '600',
    },
    statusContainer: {
        flexDirection: 'row',
        alignItems: 'center',
        marginTop: 24,
        gap: 8,
    },
    errorText: {
        color: '#ff4444',
        fontSize: 14,
    },
    recentContainer: {
        width: '100%',
        marginTop: 16,
    },
    recentTitle: {
        textAlign: 'center',
        color: '#666',
        fontSize: 14,
        marginBottom: 12,
        marginLeft: 4,
    },
    recentItem: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: '#1e1e1e',
        paddingHorizontal: 8,
        borderRadius: 12,
        marginBottom: 8,
        borderWidth: 1,
        borderColor: '#333',
    },
    recentText: {
        color: '#fff',
        fontSize: 16,
        flex: 1,
    },
    removeRecent: {
        padding: 8,
        marginRight: -8,
    },
    removeRecentText: {
        color: '#666',
        fontSize: 20,
    }
});
