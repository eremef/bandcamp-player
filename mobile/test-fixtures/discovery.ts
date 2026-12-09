import type { DiscoveryAlbumReply } from '@shared/discovery-album';

export const DISCOVERY_TEST_RESULTS = 'https://bandcamp.com/discover/ambient+drone';
export const DISCOVERY_TEST_ALBUM = 'https://fixture.bandcamp.com/album/signal-path';
export const DISCOVERY_TEST_REDIRECT = 'https://fixture.bandcamp.com/album/old-path';

export const discoveryTestPreviewTimelines = {
    playing: ['idle', 'starting', 'playing', 'playing', 'ended'],
    failed: ['idle', 'starting', 'failed'],
    muted: ['idle', 'starting', 'muted', 'ended'],
    unrelated: ['idle', 'unrelated', 'ended'],
    silentIntroduction: ['idle', 'starting', 'silent', 'playing', 'ended'],
    rebuffering: ['playing', 'buffering', 'playing', 'ended'],
} as const;

export const discoveryTestAlbumReply = {
    requestId: 'album-request-1',
    status: 'ok',
    eligibility: 'metadata-only',
    album: {
        id: '601',
        title: 'Signal Path',
        artist: 'Fixture Artist',
        artworkUrl: '',
        bandcampUrl: DISCOVERY_TEST_ALBUM,
        trackCount: 1,
        tracks: [],
    },
} satisfies Extract<DiscoveryAlbumReply, { status: 'ok' }>;
