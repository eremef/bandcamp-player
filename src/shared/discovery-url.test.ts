import { describe, expect, it } from 'vitest';
import { getBandcampSearchUrl, isBandcampBrowseUrl, isBandcampResultsUrl, normalizeBandcampAlbumUrl } from './discovery-url';

describe('Bandcamp Discovery URLs', () => {
    it('keeps browse destinations distinct from album handoff', () => {
        const browse = 'https://bandcamp.com/discover/ambient?sort=date';
        expect(isBandcampBrowseUrl(browse)).toBe(true);
        expect(normalizeBandcampAlbumUrl(browse)).toBeNull();
        expect(normalizeBandcampAlbumUrl('https://artist.bandcamp.com/album/some-release/?from=search#art')).toBe('https://artist.bandcamp.com/album/some-release');
        expect(normalizeBandcampAlbumUrl('https://artist.bandcamp.com:443/album/d%C3%A9j%C3%A0-vu')).toBe('https://artist.bandcamp.com/album/d%C3%A9j%C3%A0-vu');
    });

    it('recognizes only public Search and Discover pages as results anchors', () => {
        expect(isBandcampResultsUrl('https://bandcamp.com/search?q=ambient')).toBe(true);
        expect(isBandcampResultsUrl('https://bandcamp.com/discover')).toBe(true);
        expect(isBandcampResultsUrl('https://bandcamp.com/discover/ambient+drone?sort=date')).toBe(true);
        expect(isBandcampResultsUrl('https://www.bandcamp.com/search?q=ambient')).toBe(true);
        expect(isBandcampResultsUrl('https://bandcamp.com/artist/ambient?next=/search')).toBe(false);
        expect(isBandcampResultsUrl('https://artist.bandcamp.com/music')).toBe(false);
        expect(isBandcampResultsUrl('https://artist.bandcamp.com/album/release')).toBe(false);
    });

    it.each([
        'http://artist.bandcamp.com/album/release',
        'https://artist.bandcamp.com.example.invalid/album/release',
        'https://bandcamp.com@elsewhere.invalid/album/release',
        'https://name@artist.bandcamp.com/album/release',
        'https://@artist.bandcamp.com/album/release',
        'https://artist.bandcamp.com:444/album/release',
        'https://merchant.example.invalid/album/release',
        '/album/release',
    ])('rejects unsupported destinations %s', (url) => {
        expect(isBandcampBrowseUrl(url)).toBe(false);
        expect(normalizeBandcampAlbumUrl(url)).toBeNull();
    });

    it.each([
        'track/release', 'album/a/b', 'album/a%2Fb', 'album/a%5cb', 'album/a%252fb',
        'album/%2e%2e', 'foo/../album/release', 'album/a%zz',
    ])('rejects unsupported release paths %s', (path) => {
        expect(normalizeBandcampAlbumUrl(`https://artist.bandcamp.com/${path}`)).toBeNull();
    });

    it('round-trips the query without changing whitespace inside it', () => {
        const search = getBandcampSearchUrl('  Łódź + A/B  & jazz  ');
        expect(search).not.toBeNull();
        expect(new URL(search!).searchParams.get('q')).toBe('Łódź + A/B  & jazz');
        expect(getBandcampSearchUrl(' \n\t ')).toBeNull();
        expect(new URL(getBandcampSearchUrl('  Łódź + A/B  & jazz  ', true)!).searchParams.get('item_type')).toBe('a');
    });
});
