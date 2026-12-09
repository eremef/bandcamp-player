export const BANDCAMP_DISCOVER_URL = 'https://bandcamp.com/discover';

export type BandcampSearchFilter = 'all' | 'artistsAndLabels' | 'albums' | 'tracks';

const MAX_URL_LENGTH = 2048;
const BANDCAMP_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*bandcamp\.com$/i;
const ABSOLUTE_URL = /^https:\/\/([^/?#]+)(\/[^?#]*)?/i;

function parseBandcampUrl(value: unknown): { url: URL; rawPath: string } | null {
    if (typeof value !== 'string' || value.length > MAX_URL_LENGTH || /[\s\\]/u.test(value)) return null;

    const match = ABSOLUTE_URL.exec(value);
    if (!match || match[1].includes('@')) return null;

    try {
        const url = new URL(value);
        if (url.protocol === 'https:' && BANDCAMP_HOST.test(url.hostname) && !url.port && !url.username && !url.password) {
            return { url, rawPath: match[2] ?? '/' };
        }
    } catch {
        return null;
    }
    return null;
}

export function isBandcampBrowseUrl(value: unknown): value is string {
    return parseBandcampUrl(value) !== null;
}

export function isBandcampResultsUrl(value: unknown): value is string {
    const input = parseBandcampUrl(value);
    if (!input || !['bandcamp.com', 'www.bandcamp.com'].includes(input.url.hostname.toLowerCase())) return false;
    const pathname = input.url.pathname.toLowerCase();
    return pathname === '/search' || pathname === '/discover' || pathname.startsWith('/discover/');
}

export function normalizeBandcampAlbumUrl(value: unknown): string | null {
    const input = parseBandcampUrl(value);
    if (!input) return null;

    const slug = /^\/album\/([^/]+)\/?$/u.exec(input.rawPath)?.[1];
    if (!slug) return null;

    try {
        const decoded = decodeURIComponent(slug);
        if (decoded === '.' || decoded === '..' || !/^[\p{L}\p{M}\p{N}._~-]+$/u.test(decoded)) return null;
        return `${input.url.origin}/album/${encodeURIComponent(decoded)}`;
    } catch {
        return null;
    }
}

export function getBandcampSearchUrl(query: string, filter: BandcampSearchFilter | boolean = 'all'): string | null {
    const term = query.trim();
    if (!term) return null;

    try {
        const resolvedFilter: BandcampSearchFilter = typeof filter === 'boolean' ? (filter ? 'albums' : 'all') : filter;
        const itemType = {
            all: null,
            artistsAndLabels: 'b',
            albums: 'a',
            tracks: 't',
        }[resolvedFilter];
        return `https://bandcamp.com/search?q=${encodeURIComponent(term)}${itemType ? `&item_type=${itemType}` : ''}`;
    } catch {
        return null;
    }
}
