import type { Album } from '../../src/shared/types';

export const DISCOVERY_FIXTURE_ALBUM_URL = 'https://fixture.bandcamp.com/album/signal-path';
export const DISCOVERY_FIXTURE_RESULTS_URL = 'https://bandcamp.com/discover/ambient+drone';
export const DISCOVERY_FIXTURE_REDIRECT_URL = 'https://fixture.bandcamp.com/album/old-signal-path';
const FIXTURE_MEDIA_URL = 'https://t4.bcbits.com/stream/discovery-fixture';

export const discoveryFixtureAlbum: Album = {
    id: '601',
    title: 'Signal Path',
    artist: 'Fixture Artist',
    artworkUrl: '',
    bandcampUrl: DISCOVERY_FIXTURE_ALBUM_URL,
    trackCount: 1,
    tracks: [{
        id: '602',
        albumId: '601',
        title: 'Carrier',
        artist: 'Fixture Artist',
        album: 'Signal Path',
        duration: 6,
        artworkUrl: '',
        streamUrl: '',
        bandcampUrl: 'https://fixture.bandcamp.com/track/carrier',
        isCached: false,
    }],
};

export function getDiscoveryFixtureWave(silenceSeconds = 0): Buffer {
    const sampleRate = 8_000;
    const waveform = Buffer.alloc(44 + sampleRate * (6 + silenceSeconds) * 2);
    waveform.write('RIFF', 0);
    waveform.writeUInt32LE(waveform.length - 8, 4);
    waveform.write('WAVEfmt ', 8);
    waveform.writeUInt32LE(16, 16);
    waveform.writeUInt16LE(1, 20);
    waveform.writeUInt16LE(1, 22);
    waveform.writeUInt32LE(sampleRate, 24);
    waveform.writeUInt32LE(sampleRate * 2, 28);
    waveform.writeUInt16LE(2, 32);
    waveform.writeUInt16LE(16, 34);
    waveform.write('data', 36);
    waveform.writeUInt32LE(waveform.length - 44, 40);
    for (let sample = silenceSeconds * sampleRate; sample < (waveform.length - 44) / 2; sample++) {
        waveform.writeInt16LE(Math.round(1_000 * Math.sin(2 * Math.PI * 440 * sample / sampleRate)), 44 + sample * 2);
    }
    return waveform;
}

export function getDiscoveryFixtureHtml(page: 'search' | 'browse' | 'artist' | 'album' | 'empty' = 'browse'): string {
    const tone = `data:audio/wav;base64,${getDiscoveryFixtureWave().toString('base64')}`;
    const silentIntro = `data:audio/wav;base64,${getDiscoveryFixtureWave(1).toString('base64')}`;
    const marker = '<li id="result-marker">Saved results position</li>';
    const results = Array.from({ length: 60 }, (_, i) => i === 35 ? marker : `<li>Fixture release ${i + 1}</li>`).join('');
    const albumLink = `<a href="${DISCOVERY_FIXTURE_ALBUM_URL}">Signal Path</a>`;
    const contents = {
        search: `<h1>Search Bandcamp</h1><a href="/search?q=Signal%20Path&amp;item_type=a">Albums</a>${albumLink}<ol>${results}</ol>`,
        browse: `<h1>Discover</h1><a href="${DISCOVERY_FIXTURE_RESULTS_URL}">Ambient and drone</a><a href="https://fixture.bandcamp.com/music">Fixture Artist</a>${albumLink}<ol>${results}</ol>`,
        artist: `<h1>Fixture Artist</h1>${albumLink}`,
        album: `<h1>Signal Path</h1><audio aria-label="Preview" controls src="${FIXTURE_MEDIA_URL}"></audio><audio aria-label="Silent introduction" controls src="${FIXTURE_MEDIA_URL}/silent"></audio><audio aria-label="Stalled preview" controls src="${FIXTURE_MEDIA_URL}/stalled"></audio><audio aria-label="Failed preview" controls src="${FIXTURE_MEDIA_URL}/missing"></audio><video aria-label="Muted media" muted controls src="${tone}"></video><audio aria-label="Unrelated media" controls src="${silentIntro}"></audio>`,
        empty: '<h1>No results</h1>',
    };
    const releaseData = {
        id: 601,
        artist: 'Fixture Artist',
        album_title: 'Signal Path',
        trackinfo: [{ track_id: 602, title: 'Carrier', duration: 6 }],
    };
    const metadata = page === 'album' ? `<script data-tralbum='${JSON.stringify(releaseData)}'></script>` : '';
    return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Bandcamp fixture</title><style>li{min-height:80px}</style>${metadata}<main>${contents[page]}</main></html>`;
}

export function getDiscoveryFixtureResponse(requestUrl: string): Response {
    const url = new URL(requestUrl);
    if (url.href === DISCOVERY_FIXTURE_REDIRECT_URL) {
        return new Response(null, { status: 302, headers: { Location: '/album/signal-path' } });
    }
    if (url.href.startsWith(FIXTURE_MEDIA_URL)) {
        if (url.pathname.endsWith('/missing')) return new Response(null, { status: 404 });
        const wav = new Uint8Array(getDiscoveryFixtureWave(url.pathname.endsWith('/silent') ? 1 : 0));
        const payload = url.pathname.endsWith('/stalled')
            ? new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(wav.slice(0, 4_096)); } })
            : wav;
        return new Response(payload, { headers: { 'Content-Type': 'audio/wav' } });
    }

    if (url.pathname === '/album/unavailable') return new Response(null, { status: 404 });
    const page = url.pathname.startsWith('/album/') ? 'album'
        : url.pathname === '/music' ? 'artist'
        : url.pathname === '/search' ? (url.searchParams.get('q') === 'no match' ? 'empty' : 'search')
        : 'browse';
    return new Response(getDiscoveryFixtureHtml(page), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
