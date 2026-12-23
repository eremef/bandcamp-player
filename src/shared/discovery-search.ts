import { isBandcampBrowseUrl } from './discovery-url';

export interface DiscoveryAlbumSearchResult {
    id: string;
    title: string;
    artist: string;
    url: string;
    imageUrl: string | null;
}

export interface DiscoveryArtistSearchResult {
    id: string;
    name: string;
    url: string;
    imageUrl: string | null;
    isLabel: boolean;
    location: string | null;
}

export interface DiscoveryTrackSearchResult {
    id: string;
    title: string;
    artist: string;
    album: string | null;
    url: string;
    imageUrl: string | null;
}

export interface DiscoveryAllSearchResult {
    id: string;
    category: 'artist' | 'label' | 'album' | 'track';
    title: string;
    subtitle: string;
    url: string;
    imageUrl: string | null;
}

const BANDCAMP_ALBUM_SEARCH_ENDPOINT = 'https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic';
const MAX_SEARCH_QUERY_LENGTH = 250;
const MAX_ALBUM_SEARCH_RESULTS = 100;
const MAX_CATALOG_SEARCH_RESULTS = 100;
const MAX_ALL_SEARCH_RESULTS = 100;

async function fetchBandcampSearchBody(searchText: string, searchFilter: '' | 'a' | 'b' | 't', searchKind: 'album' | 'catalog', signal?: AbortSignal): Promise<unknown> {
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener('abort', abortFromCaller, { once: true });
    const timeout = setTimeout(() => controller.abort(), 8_000);

    try {
        const response = await fetch(BANDCAMP_ALBUM_SEARCH_ENDPOINT, {
            method: 'POST',
            headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                search_text: searchText,
                search_filter: searchFilter,
                full_page: false,
                fan_id: null,
            }),
            signal: controller.signal,
        });
        if (!response.ok) throw new Error('Bandcamp ' + searchKind + ' search failed with status ' + response.status + '.');
        return await response.json() as unknown;
    } finally {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abortFromCaller);
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getAlbumImageUrl(artId: unknown): string | null {
    const value = typeof artId === 'number' && Number.isSafeInteger(artId)
        ? String(artId)
        : typeof artId === 'string'
            ? artId
            : '';
    if (!/^\d{1,20}$/u.test(value)) return null;
    return `https://f4.bcbits.com/img/a${value}_2.jpg`;
}

function parseAlbumResult(value: unknown): DiscoveryAlbumSearchResult | null {
    if (!isRecord(value) || value.type !== 'a') return null;

    const title = typeof value.name === 'string' ? value.name.trim().slice(0, 300) : '';
    const artist = typeof value.band_name === 'string' ? value.band_name.trim().slice(0, 300) : '';
    const url = typeof value.item_url_path === 'string' ? value.item_url_path : '';
    if (!title || !artist || !isBandcampBrowseUrl(url)) return null;

    const id = typeof value.id === 'number' || typeof value.id === 'string'
        ? String(value.id)
        : url;

    return {
        id,
        title,
        artist,
        url,
        imageUrl: getAlbumImageUrl(value.art_id),
    };
}

export async function searchBandcampAlbums(query: unknown, signal?: AbortSignal): Promise<DiscoveryAlbumSearchResult[]> {
    if (typeof query !== 'string') return [];

    const searchText = query.trim();
    if (!searchText) return [];
    if (searchText.length > MAX_SEARCH_QUERY_LENGTH) throw new RangeError('Album search query is too long.');

    const body: unknown = await fetchBandcampSearchBody(searchText, 'a', 'album', signal);
    if (!isRecord(body) || !isRecord(body.auto) || !Array.isArray(body.auto.results)) return [];

    const results: DiscoveryAlbumSearchResult[] = [];
    const seenUrls = new Set<string>();
    for (const candidate of body.auto.results) {
        const album = parseAlbumResult(candidate);
        if (!album || seenUrls.has(album.url)) continue;
        seenUrls.add(album.url);
        results.push(album);
        if (results.length >= MAX_ALBUM_SEARCH_RESULTS) break;
    }

    return results;
}

function getCatalogImageUrl(value: unknown): string | null {
    if (typeof value !== 'string') return null;

    try {
        const url = new URL(value, 'https://f4.bcbits.com');
        const hostname = url.hostname.toLowerCase();
        if (url.protocol !== 'https:' || !(hostname === 'bcbits.com' || hostname.endsWith('.bcbits.com'))) return null;
        return url.href;
    } catch {
        return null;
    }
}

function getCatalogArtworkUrl(artId: unknown, fallbackImage: unknown): string | null {
    const value = typeof artId === 'number' && Number.isSafeInteger(artId)
        ? String(artId)
        : typeof artId === 'string'
            ? artId
            : '';
    if (/^\d{1,20}$/u.test(value)) return `https://f4.bcbits.com/img/a${value}_2.jpg`;
    return getCatalogImageUrl(fallbackImage);
}

function getSearchResultId(value: unknown, fallback: string): string {
    return typeof value === 'number' || typeof value === 'string' ? String(value) : fallback;
}

async function fetchBandcampSearchResults(query: unknown, searchFilter: '' | 'b' | 't', signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    if (typeof query !== 'string') return [];

    const searchText = query.trim();
    if (!searchText) return [];
    if (searchText.length > MAX_SEARCH_QUERY_LENGTH) throw new RangeError('Catalog search query is too long.');

    const body: unknown = await fetchBandcampSearchBody(searchText, searchFilter, 'catalog', signal);
    if (!isRecord(body) || !isRecord(body.auto) || !Array.isArray(body.auto.results)) return [];
    return body.auto.results.filter((item: unknown): item is Record<string, unknown> => isRecord(item));
}

export async function searchBandcampArtists(query: unknown, signal?: AbortSignal): Promise<DiscoveryArtistSearchResult[]> {
    const candidates = await fetchBandcampSearchResults(query, 'b', signal);
    const results: DiscoveryArtistSearchResult[] = [];
    const seenUrls = new Set<string>();

    for (const candidate of candidates) {
        if (candidate.type !== 'b') continue;
        const name = typeof candidate.name === 'string' ? candidate.name.trim().slice(0, 300) : '';
        const url = typeof candidate.item_url_root === 'string' ? candidate.item_url_root : '';
        if (!name || !isBandcampBrowseUrl(url) || seenUrls.has(url)) continue;
        seenUrls.add(url);
        results.push({
            id: getSearchResultId(candidate.id, url),
            name,
            url,
            imageUrl: getCatalogArtworkUrl(candidate.art_id, candidate.img),
            isLabel: candidate.is_label === true,
            location: typeof candidate.location === 'string' ? candidate.location.trim().slice(0, 200) || null : null,
        });
        if (results.length >= MAX_CATALOG_SEARCH_RESULTS) break;
    }

    return results;
}

export async function searchBandcampTracks(query: unknown, signal?: AbortSignal): Promise<DiscoveryTrackSearchResult[]> {
    const candidates = await fetchBandcampSearchResults(query, 't', signal);
    const results: DiscoveryTrackSearchResult[] = [];
    const seenUrls = new Set<string>();

    for (const candidate of candidates) {
        if (candidate.type !== 't') continue;
        const title = typeof candidate.name === 'string' ? candidate.name.trim().slice(0, 300) : '';
        const artist = typeof candidate.band_name === 'string' ? candidate.band_name.trim().slice(0, 300) : '';
        const url = typeof candidate.item_url_path === 'string' ? candidate.item_url_path : '';
        if (!title || !artist || !isBandcampBrowseUrl(url) || seenUrls.has(url)) continue;
        seenUrls.add(url);
        results.push({
            id: getSearchResultId(candidate.id, url),
            title,
            artist,
            album: typeof candidate.album_name === 'string' ? candidate.album_name.trim().slice(0, 300) || null : null,
            url,
            imageUrl: getCatalogArtworkUrl(candidate.art_id, candidate.img),
        });
        if (results.length >= MAX_CATALOG_SEARCH_RESULTS) break;
    }

    return results;
}

function parseAllSearchResult(value: unknown): DiscoveryAllSearchResult | null {
    if (!isRecord(value)) return null;

    const title = typeof value.name === 'string' ? value.name.trim().slice(0, 300) : '';
    if (!title) return null;

    let category: DiscoveryAllSearchResult['category'];
    let subtitle = '';
    let url = '';

    if (value.type === 'b') {
        category = value.is_label === true ? 'label' : 'artist';
        subtitle = typeof value.location === 'string' ? value.location.trim().slice(0, 200) : '';
        url = typeof value.item_url_root === 'string' ? value.item_url_root : '';
    } else if (value.type === 'a') {
        category = 'album';
        subtitle = typeof value.band_name === 'string' ? value.band_name.trim().slice(0, 300) : '';
        url = typeof value.item_url_path === 'string' ? value.item_url_path : '';
    } else if (value.type === 't') {
        category = 'track';
        subtitle = [value.band_name, value.album_name]
            .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
            .map((part) => part.trim().slice(0, 300))
            .join(' · ');
        url = typeof value.item_url_path === 'string' ? value.item_url_path : '';
    } else {
        return null;
    }

    if (!isBandcampBrowseUrl(url)) return null;

    return {
        id: getSearchResultId(value.id, url),
        category,
        title,
        subtitle,
        url,
        imageUrl: getCatalogArtworkUrl(value.art_id, value.img),
    };
}

export async function searchBandcampAll(query: unknown, signal?: AbortSignal): Promise<DiscoveryAllSearchResult[]> {
    const candidates = await fetchBandcampSearchResults(query, '', signal);
    const results: DiscoveryAllSearchResult[] = [];
    const seenUrls = new Set<string>();

    for (const candidate of candidates) {
        const result = parseAllSearchResult(candidate);
        if (!result || seenUrls.has(result.url)) continue;
        seenUrls.add(result.url);
        results.push(result);
        if (results.length >= MAX_ALL_SEARCH_RESULTS) break;
    }

    return results;
}