module.exports = {
  expo: {
    name: 'Beta Player',
    slug: 'bandcamp-remote',
    version: '1.8.55-beta',
    orientation: 'portrait',
    icon: './assets/icon.png',
    scheme: 'beta-app',
    userInterfaceStyle: 'dark',
    newArchEnabled: true,
    splash: {
      image: './assets/splash-icon.png',
      imageWidth: 200,
      resizeMode: 'contain',
      backgroundColor: '#121212',
      dark: {
        image: './assets/splash-icon.png',
        backgroundColor: '#121212',
      },
    },
    ios: {
      supportsTablet: true,
      bundleIdentifier: 'xyz.eremef.beta',
      infoPlist: {
        UIBackgroundModes: ['audio'],
        NSLocalNetworkUsageDescription: 'Beta Player uses your local network to reconnect to your paired desktop.',
        NSBonjourServices: ['_beta-remote._tcp'],
        NSLocationWhenInUseUsageDescription: 'Allow Wi-Fi name access to safely limit automatic reconnection in unencrypted mode.',
      },
      entitlements: {
        'com.apple.developer.networking.wifi-info': true,
      },
    },
    android: {
      versionCode: 18550,
      package: 'xyz.eremef.beta',
      permissions: [
        'INTERNET',
        'ACCESS_NETWORK_STATE',
        'ACCESS_WIFI_STATE',
        'ACCESS_FINE_LOCATION',
        'POST_NOTIFICATIONS',
        'FOREGROUND_SERVICE',
        'FOREGROUND_SERVICE_MEDIA_PLAYBACK',
        'WAKE_LOCK',
      ],
      adaptiveIcon: {
        foregroundImage: './assets/adaptive-icon.png',
        backgroundColor: '#121212',
      },
      predictiveBackGestureEnabled: false,
    },
    assetBundlePatterns: [
      '**/*',
    ],
    web: {
      favicon: './assets/favicon.png',
    },
    plugins: [
      'expo-asset',
      [
        'expo-camera',
        {
          cameraPermission: 'Allow Beta Player to scan desktop pairing QR codes.',
          microphonePermission: false,
          recordAudioAndroid: false,
        },
      ],
      'expo-font',
      'expo-router',
      'expo-background-task',
      [
        'expo-build-properties',
        {
          android: {
            cmakeVersion: '3.31.6',
            extraProguardRules: [
              '-keep class * extends androidx.room.RoomDatabase { <init>(); }',
              '-keep class * extends androidx.work.InputMerger { <init>(); }',
            ].join('\n'),
            usesCleartextTraffic: true,
            permissions: [
              'INTERNET',
              'ACCESS_NETWORK_STATE',
              'POST_NOTIFICATIONS',
              'FOREGROUND_SERVICE',
              'FOREGROUND_SERVICE_MEDIA_PLAYBACK',
              'WAKE_LOCK',
            ],
          },
        },
      ],
      'expo-sqlite',
      'expo-web-browser',
      'expo-secure-store',
      'expo-status-bar',
      [
        'expo-splash-screen',
        {
          image: './assets/splash-icon.png',
          imageWidth: 200,
          resizeMode: 'contain',
          backgroundColor: '#121212',
          dark: {
            image: './assets/splash-icon.png',
            backgroundColor: '#121212',
          },
        },
      ],
      'expo-sharing',
    ],
    extra: {
      router: {
        root: 'app',
      },
      eas: {
        projectId: 'aee46402-b7b7-4afc-819b-2d1c7b77d2e2',
      },
    },
  },
};
