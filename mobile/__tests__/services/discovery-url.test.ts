import { getBandcampSearchUrl, normalizeBandcampAlbumUrl } from '@shared/discovery-url';

describe('mobile Bandcamp Discovery URLs', () => {
    it('preserves query characters and removes album link tracking parameters', () => {
        expect(getBandcampSearchUrl('  Łódź + jazz  ')).toBe('https://bandcamp.com/search?q=%C5%81%C3%B3d%C5%BA%20%2B%20jazz');
        expect(getBandcampSearchUrl('    ')).toBeNull();
        expect(getBandcampSearchUrl('Signal Path', true)).toBe('https://bandcamp.com/search?q=Signal%20Path&item_type=a');
        expect(normalizeBandcampAlbumUrl('https://artist.bandcamp.com/album/release?from=discover')).toBe('https://artist.bandcamp.com/album/release');
    });

    it('rejects lookalike domains and encoded path separators', () => {
        expect(normalizeBandcampAlbumUrl('https://artist.bandcamp.com.example.invalid/album/release')).toBeNull();
        expect(normalizeBandcampAlbumUrl('https://artist.bandcamp.com/album/a%2Fb')).toBeNull();
    });
});
