import * as cheerio from 'cheerio';
import { Collection, CollectionItem, Album, Track, RadioStation, Playlist } from '@shared/types';
import { mobileAuthService } from './MobileAuthService';
import { mobileDatabase } from './MobileDatabase';
import { mobileSimulationService } from './MobileSimulationService';
import { remoteConfigService } from '@shared/remote-config.service';
import { normalizeBandcampAlbumUrl } from '@shared/discovery-url';

const RADIO_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function createRadioCalendarDate(year: number, month: number, day: number): Date | undefined {
    const date = new Date(Date.UTC(year, month, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day) return undefined;
    return date;
}

function parseRadioDate(value: unknown): Date | undefined {
    if (value == null) return undefined;
    const rawDate = String(value).trim();
    if (!rawDate) return undefined;

    const isoDate = rawDate.match(/^(\d{4})-(\d{2})-(\d{2})(?=$|[T\s])/) ||
        rawDate.match(/^(\d{4})(\d{2})(\d{2})(?=$|[T\s])/);
    if (isoDate) {
        return createRadioCalendarDate(Number(isoDate[1]), Number(isoDate[2]) - 1, Number(isoDate[3]));
    }

    const dayFirstDate = rawDate.match(/^(?:[A-Za-z]{3,9},?\s+)?(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})(?=$|[\s,])/);
    const monthFirstDate = rawDate.match(/^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})(?=$|[\s,])/);
    const namedDate = dayFirstDate || monthFirstDate;
    if (namedDate) {
        const day = Number(dayFirstDate ? namedDate[1] : namedDate[2]);
        const monthName = (dayFirstDate ? namedDate[2] : namedDate[1]).slice(0, 3).toLowerCase();
        const month = RADIO_MONTHS.indexOf(monthName);
        const year = Number(namedDate[3]);
        return month < 0 ? undefined : createRadioCalendarDate(year, month, day);
    }

    const date = new Date(typeof value === 'number' ? value : rawDate);
    return Number.isNaN(date.getTime()) ? undefined : date;
}

function formatRadioDate(value: unknown): string | undefined {
    const date = parseRadioDate(value);
    if (!date) return undefined;
    return date.toLocaleDateString('en-US', {
        timeZone: 'UTC',
        month: 'long',
        day: 'numeric',
        year: 'numeric',
    });
}

// ============================================================================
// Mobile Bandcamp Scraper Service
// ============================================================================

export class MobileScraperService {
    private cachedCollection: Collection | null = null;

    /**
     * Clean artist name by removing "by Artist" suffix patterns
     */
    private cleanArtistName(name: string | undefined | null): string {
        if (!name) return '';
        // Special case: if it's literally "Unknown Artist", return it as is if it bypasses cleaning
        if (name === 'Unknown Artist') return name;
        const config = remoteConfigService.get().cleaning;
        let cleaned = name.replace(new RegExp(config.artistCleanRegex, 'i'), '').trim();
        cleaned = cleaned.replace(new RegExp(config.artistPrefixCleanRegex, 'i'), '').trim();
        // Remove duplicate spaces or control characters if any
        cleaned = cleaned.replace(/\s+/g, ' ');
        return cleaned.trim();
    }

    /**
     * Clean album/track title
     */
    private cleanTitle(rawTitle: string, artist?: string): string {
        if (!rawTitle) return 'Untitled';
        let title = rawTitle.trim();

        if (artist && title.toLowerCase().endsWith(` by ${artist.toLowerCase()}`)) {
            title = title.slice(0, -` by ${artist}`.length);
        }

        const config = remoteConfigService.get().cleaning;
        const dedupeMatch = title.match(new RegExp(config.dedupeRegex, 'i'));
        if (dedupeMatch) {
            return dedupeMatch[1].trim() || 'Untitled';
        }

        title = title.replace(new RegExp(config.titleCleanRegex, 'gi'), ' ').trim();

        if (title.length > 0) {
            const parts = title.split(/\s+/);
            if (parts.length % 2 === 0) {
                const halfCount = parts.length / 2;
                const firstPart = parts.slice(0, halfCount).join(' ');
                const secondPart = parts.slice(halfCount).join(' ');
                if (firstPart === secondPart) {
                    title = firstPart;
                }
            }
        }

        return title.trim() || 'Untitled';
    }

    /**
     * Extract JSON object from string
     */
    private extractJsonObject(content: string, keys: string[]): any | null {
        for (const key of keys) {
            const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const regex = new RegExp(`(?:var|let|const)?\\s*${escapedKey}\\s*[:=]\\s*`);

            const match = content.match(regex);
            if (match && match.index !== undefined) {
                const startSearchIndex = match.index + match[0].length;
                const openBraceIndex = content.indexOf('{', startSearchIndex);
                if (openBraceIndex === -1) continue;

                let stack = 0;
                let quoteChar: string | null = null;
                let closeBraceIndex = -1;

                for (let i = openBraceIndex; i < content.length; i++) {
                    const char = content[i];

                    if (i > 0 && content[i - 1] === '\\' && content[i - 2] !== '\\') {
                        continue;
                    }

                    if (quoteChar) {
                        if (char === quoteChar) {
                            quoteChar = null;
                        }
                    } else {
                        if (char === '"' || char === "'") {
                            quoteChar = char;
                        } else if (char === '{') {
                            stack++;
                        } else if (char === '}') {
                            stack--;
                            if (stack === 0) {
                                closeBraceIndex = i;
                                break;
                            }
                        }
                    }
                }

                if (closeBraceIndex !== -1) {
                    const jsonString = content.substring(openBraceIndex, closeBraceIndex + 1);
                    let parsedObject: any | null = null;
                    try {
                        parsedObject = JSON.parse(jsonString);
                    } catch {
                        try {
                            // Simplified JSON5-like parsing attempt for keys and quotes
                            const sanitizedValue = jsonString
                                .replace(/([{,])\s*([a-zA-Z0-9_$]+)\s*:/g, '$1"$2":') // Quote keys
                                .replace(/'/g, '"'); // Replace single quotes
                            parsedObject = JSON.parse(sanitizedValue);
                        } catch (e) {
                            console.error(`[MobileScraper] Failed to parse extracted object for ${key}:`, e);
                        }
                    }

                    if (parsedObject && typeof parsedObject === 'object') {
                        return parsedObject;
                    }
                }

            }
        }
        return null;
    }

    private extractFanId(html: string): number | null {
        const $ = cheerio.load(html);
        const dataBlob = $('#pagedata').attr('data-blob');
        if (dataBlob) {
            try {
                const entities: Record<string, string> = { '&quot;': '"', '&amp;': '&', '&lt;': '<', '&gt;': '>' };
                const decoded = dataBlob.replace(/&quot;|&amp;|&lt;|&gt;/g, (match) => entities[match]);
                const pd = JSON.parse(decoded);
                return pd.fan_stats?.fan_id || pd.fan_id || null;
            } catch (e) {
                console.warn('[MobileScraper] Failed to parse #pagedata:', e);
            }
        }
        return null;
    }

    /**
     * Fetch user's collection
     */
    async fetchCollection(forceRefresh = false, isSimulated = false, onProgress?: (msg: string) => void): Promise<Collection> {
        const authState = await mobileAuthService.checkSession();
        if (!authState.isAuthenticated || !authState.user) {
            console.error('[MobileScraper] User not authenticated in fetchCollection');
            throw new Error('User not authenticated');
        }

        const userId = authState.user.id;
        const cacheId = isSimulated ? `${userId}_sim` : userId;

        // Try to load from database first
        if (!forceRefresh) {
            const cached = await mobileDatabase.getCollectionCache(cacheId);
            if (cached) {
                console.log(`[MobileScraper] Loaded collection from cache for ${userId} (${cached.data.items?.length} items)`);
                this.cachedCollection = cached.data;

                // Helper to re-save artists just in case
                await this.extractAndSaveArtists(cached.data.items);

                return this.cachedCollection!;
            }
        }

        const items: CollectionItem[] = [];

        try {
            if (isSimulated) {
                console.log('[MobileScraper] Starting simulation...');
                onProgress?.('Generating simulated items...');
                let simHasMore = true;
                let simLastToken: string | undefined;
                let simBatchCount = 0;
                let simRetryCount = 0;

                while (simHasMore && simBatchCount < 1000) {
                    try {
                        const batch = await mobileSimulationService.fetchBatch(simLastToken);
                        if (batch.length === 0) {
                            simHasMore = false;
                        } else {
                            items.push(...batch);
                            simLastToken = items[items.length - 1].token;
                            simBatchCount++;
                            simRetryCount = 0; // Reset on success
                            onProgress?.(`Loading simulated items: ${items.length}/5000`);
                        }
                    } catch (e) {
                        simRetryCount++;
                        console.warn(`[MobileScraper] Simulation error (retry ${simRetryCount}):`, e);
                        if (simRetryCount > 5) {
                            console.error('[MobileScraper] Simulation failed after 5 retries.');
                            break;
                        }
                        // Short delay before retry
                        await new Promise(r => setTimeout(r, 200));
                    }
                }
            } else {
                const cookies = await mobileAuthService.getCookies();
                const profileUrl = authState.user.profileUrl;

                const config = remoteConfigService.get();
                const response = await fetch(profileUrl, {
                    headers: {
                        'Cookie': cookies,
                        'User-Agent': config.userAgents.mobile
                    }
                });

                const html = await response.text();
                const $ = cheerio.load(html);

                // Parse initial page items using collection_data var
                const collectionScript = $('script').filter((_, el) => {
                    const text = $(el).html() || '';
                    return (config.scriptKeys?.collection || []).some(k => text.includes(k));
                }).first().html();

                if (collectionScript) {
                    const collectionData = this.extractJsonObject(collectionScript, config.scriptKeys?.collection || []);
                    if (collectionData?.items) {
                        for (const item of collectionData.items) {
                            const parsed = this.parseCollectionItem(item);
                            if (parsed) items.push(parsed);
                        }
                    }
                }

                // Fallback to DOM parsing if script failed
                if (items.length === 0) {
                    $(`#collection-grid ${config.selectors.collection.itemContainer}`).each((_, el) => {
                        const parsed = this.parseCollectionItemFromDOM($, $(el));
                        if (parsed) items.push(parsed);
                    });
                }

                // Fetch more via API
                const pageFanId = this.extractFanId(html);
                const activeFanId = pageFanId ? String(pageFanId) : userId;

                const initialBatch = await this.fetchMoreCollectionItems(activeFanId, undefined, cookies);
                for (const item of initialBatch) {
                    if (!items.some(existing => existing.id === item.id)) {
                        items.push(item);
                    }
                }

                let hasMore = items.length > 0;
                let batchCount = 0;
                let lastToken = initialBatch[initialBatch.length - 1]?.token ?? items[items.length - 1]?.token;

                onProgress?.(`Loading collection...`);

                const scrapingConfig = remoteConfigService.get().scraping;
                while (hasMore && batchCount < scrapingConfig.maxBatches) {
                    if (!lastToken) break;
                    try {
                        const batch = await this.fetchMoreCollectionItems(activeFanId, lastToken, cookies);
                        if (batch.length === 0) {
                            hasMore = false;
                        } else {
                            const newItems = batch.filter(b => !items.some(e => e.id === b.id));
                            if (newItems.length === 0) {
                                hasMore = false;
                            } else {
                                items.push(...newItems);
                                lastToken = items[items.length - 1].token;
                                onProgress?.(`Loading collection: ${items.length} items...`);
                            }
                        }
                        batchCount++;
                    } catch (error) {
                        throw new Error('Failed to fetch the next collection page', { cause: error });
                    }
                }

                // Fetch wishlist items if enabled
                const includeWishlist = await mobileDatabase.getSettings().then(s => s.includeWishlistInCollection ?? false);
                console.log(`[MobileScraper] Wishlist enabled: ${includeWishlist}`);
                if (includeWishlist) {
                    onProgress?.(`Loading wishlist...`);
                    const wishlistItems: CollectionItem[] = [];

                    // Find and parse wishlist script
                    const wishlistScript = $('script').filter((_, el) => {
                        const text = $(el).html() || '';
                        return (config.scriptKeys?.wishlist || []).some(k => text.includes(k));
                    }).first().html();

                    if (wishlistScript) {
                        const wishlistData = this.extractJsonObject(wishlistScript, config.scriptKeys?.wishlist || []);
                        if (wishlistData?.items) {
                            console.log(`[MobileScraper] Found ${wishlistData.items.length} wishlist items in page script`);
                            for (const item of wishlistData.items) {
                                const parsed = this.parseCollectionItem(item, 'wishlist');
                                if (parsed) wishlistItems.push(parsed);
                            }
                        }
                    }

                    const wishlistEndpoint = config.endpoints.wishlistItemsApi || "https://bandcamp.com/api/fancollection/1/wishlist_items";

                    if (wishlistItems.length === 0) {
                        console.log(`[MobileScraper] No wishlist items in script, fetching from API: ${wishlistEndpoint}`);
                        const initialWishlistBatch = await this.fetchMoreCollectionItems(activeFanId, undefined, cookies, wishlistEndpoint, 'wishlist');
                        console.log(`[MobileScraper] API returned ${initialWishlistBatch.length} wishlist items`);
                        wishlistItems.push(...initialWishlistBatch);
                    }

                    let hasMoreWishlist = wishlistItems.length > 0;
                    let wishlistBatchCount = 0;
                    const scrapingConfig = remoteConfigService.get().scraping;

                    while (hasMoreWishlist && wishlistBatchCount < scrapingConfig.maxBatches) {
                        const lastWishlistItem = wishlistItems[wishlistItems.length - 1];
                        if (!lastWishlistItem?.token) break;

                        try {
                            const batch = await this.fetchMoreCollectionItems(activeFanId, lastWishlistItem.token, cookies, wishlistEndpoint, 'wishlist');
                            if (batch.length === 0) {
                                hasMoreWishlist = false;
                            } else {
                                const newItems = batch.filter(b => !wishlistItems.some(e => e.id === b.id));
                                if (newItems.length === 0) {
                                    hasMoreWishlist = false;
                                } else {
                                    wishlistItems.push(...newItems);
                                    onProgress?.(`Loading wishlist: ${wishlistItems.length} items...`);
                                }
                            }
                            wishlistBatchCount++;
                        } catch (e) {
                            console.warn('[MobileScraper] Wishlist batch fetch error:', e);
                            break;
                        }
                    }

                    // Merge wishlist items into main collection
                    console.log(`[MobileScraper] Merging ${wishlistItems.length} wishlist items into collection`);
                    for (const item of wishlistItems) {
                        if (!items.some(e => e.id === item.id)) {
                            items.push(item);
                        }
                    }
                }
            }

            console.log(`[MobileScraper] Finished fetching. Total items: ${items.length}. Consolidating...`);

            // Assign original sequence index for stable tie-breaking during sorting
            items.forEach((item, idx) => {
                item.index = idx;
            });

            this.consolidateArtistIds(items);

            this.cachedCollection = {
                items,
                totalCount: items.length,
                lastUpdated: new Date().toISOString(),
                isSimulated: isSimulated,
            };

            await mobileDatabase.saveCollectionCache(userId, this.cachedCollection);
            await mobileDatabase.saveCollectionGranular(userId, items, onProgress);

            await this.extractAndSaveArtists(items, onProgress);

            onProgress?.(''); // Explicitly clear ONLY when EVERYTHING is done
            console.log(`[MobileScraper] Collection sync complete. ${items.length} items.`);
            return this.cachedCollection;

        } catch (error: any) {
            console.error('[MobileScraper] Collection fetch failed:', error);
            throw error;
        }
    }

    private async fetchMoreCollectionItems(fanId: string, lastToken: string | undefined, cookies: string, apiUrl?: string, source: 'collection' | 'wishlist' = 'collection'): Promise<CollectionItem[]> {
        const config = remoteConfigService.get();
        const items: CollectionItem[] = [];
        const requestBody: any = {
            fan_id: parseInt(fanId, 10),
            count: config.scraping.batchSize,
        };
        if (lastToken) {
            requestBody.older_than_token = lastToken;
        } else {
            requestBody.older_than_token = `${Math.floor(Date.now() / 1000)}::a::`;
        }

        const endpoint = apiUrl || config.endpoints.collectionItemsApi;
        if (!endpoint) {
            throw new Error('[MobileScraper] collectionItemsApi endpoint is missing in remote config');
        }

        const response = await fetch(endpoint, {
            method: 'POST',
            headers: {
                'Cookie': cookies,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(requestBody)
        });

        if (response.status >= 400) {
            throw new Error(`Bandcamp ${source} request failed: HTTP ${response.status}`);
        }
        const data = await response.json();
        if (!Array.isArray(data?.items)) {
            throw new Error(`Invalid Bandcamp ${source} response: missing items array`);
        }
        for (const item of data.items) {
            const parsed = this.parseCollectionItem(item, source);
            if (parsed) items.push(parsed);
        }

        // slight delay
        const jitter = Math.floor(Math.random() * config.scraping.rateLimitJitter);
        await new Promise(r => setTimeout(r, config.scraping.rateLimitDelay + jitter));
        return items;
    }

    private parseCollectionItem(item: any, source: 'collection' | 'wishlist' = 'collection'): CollectionItem | null {
        try {
            const config = remoteConfigService.get();
            const isWishlist = source === 'wishlist' || item.is_wishlist || item.why === 'wishlist';

            const isAlbum = item.item_type === 'album' || item.tralbum_type === 'a';
            const id = String(item.item_id || item.tralbum_id);
            const rawArtist = item.band_name || item.artist || item.artist_name || 'Unknown Artist';
            const rawTitle = isAlbum ? (item.album_title || item.item_title || '') : (item.item_title || item.track_title || item.title || '');

            let actualArtist = this.cleanArtistName(rawArtist);
            let artistId = item.band_id ? String(item.band_id) : undefined;

            const byIndex = rawTitle.lastIndexOf(' by ');
            if (byIndex !== -1) {
                const artistFromTitle = this.cleanArtistName(rawTitle.slice(byIndex + 4));
                if (artistFromTitle.toLowerCase() !== actualArtist.toLowerCase()) {
                    actualArtist = artistFromTitle;
                    artistId = `name-${actualArtist.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
                }
            } else {
                // Check for "Artist - Title" format common on label catalog pages (e.g. "Mirt - Album")
                // Guards: prefix ≤40 chars, not a pure number, no parens/brackets, no 4-digit years
                const dashIndex = rawTitle.indexOf(' - ');
                if (dashIndex > 0 && dashIndex <= 40) {
                    const possibleArtist = this.cleanArtistName(rawTitle.slice(0, dashIndex));
                    if (
                        possibleArtist &&
                        possibleArtist.toLowerCase() !== actualArtist.toLowerCase() &&
                        !/^\d+$/.test(possibleArtist.trim()) &&
                        !/[()[]]/.test(possibleArtist) &&
                        !/\d{4}/.test(possibleArtist)
                    ) {
                        actualArtist = possibleArtist;
                        artistId = `name-${actualArtist.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
                    }
                }
            }

            const title = this.cleanTitle(rawTitle, actualArtist);

            const purchaseDate = item.purchased || item.added;
            let normalizedDate = undefined;
            if (purchaseDate) {
                const dateObj = new Date(purchaseDate);
                if (!isNaN(dateObj.getTime())) {
                    normalizedDate = dateObj.toISOString();
                }
            }

            if (isAlbum) {
                return {
                    id,
                    type: 'album',
                    token: item.token || item.sale_token,
                    album: {
                        id,
                        title,
                        artist: actualArtist,
                        artistId,
                        artworkUrl: item.item_art_url || (item.art_id ? config.endpoints.artworkFormat.replace('{art_id}', item.art_id.toString()) : ''),
                        bandcampUrl: item.item_url || item.bandcamp_url,
                        tracks: [],
                        trackCount: item.num_tracks || 0,
                    },
                    purchaseDate: normalizedDate,
                    isWishlist,
                };
            } else {
                const trackTitle = this.cleanTitle(item.item_title || item.track_title || '', actualArtist);
                return {
                    id,
                    type: 'track',
                    token: item.token || item.sale_token,
                    track: {
                        id,
                        title: trackTitle,
                        artist: actualArtist,
                        artistId,
                        album: item.album_title || '',
                        duration: typeof item.duration === 'number' ? item.duration : parseFloat(item.duration || '0'),
                        artworkUrl: item.item_art_url || (item.art_id ? config.endpoints.artworkFormat.replace('{art_id}', item.art_id.toString()) : ''),
                        streamUrl: '',
                        bandcampUrl: item.item_url || '',
                        isCached: false,
                    },
                    purchaseDate: normalizedDate,
                    isWishlist,
                };
            }
        } catch (e) {
            console.error('[MobileScraper] Error parsing item:', e);
            return null;
        }
    }

    private parseCollectionItemFromDOM($: cheerio.CheerioAPI, $item: cheerio.Cheerio<any>): CollectionItem | null {
        try {
            const config = remoteConfigService.get().selectors.collection;
            const artistDOM = $item.find(config.artist).text().replace('by ', '');
            let actualArtist = this.cleanArtistName(artistDOM || config.fallbackArtist) || config.fallbackArtist;
            const titleDOM = $item.find(config.title).text();

            const byIndex = titleDOM.lastIndexOf(' by ');
            if (byIndex !== -1) {
                const artistFromTitle = this.cleanArtistName(titleDOM.slice(byIndex + 4));
                if (artistFromTitle.toLowerCase() !== actualArtist.toLowerCase()) {
                    actualArtist = artistFromTitle;
                }
            }

            const title = this.cleanTitle(titleDOM || config.fallbackTitle, actualArtist) || config.fallbackTitle;
            const url = $item.find(config.link).attr('href') || '';
            const artworkUrl = $item.find(config.artwork).attr('src') || '';
            const id = $item.attr('data-tralbumid') || url.split('/').pop() || String(Date.now());
            const artistId = $item.attr('data-bandid');
            const type = ($item.attr('data-itemtype') === 'track') ? 'track' : 'album';
            const token = $item.attr('data-token');

            if (type === 'album') {
                return {
                    id,
                    type: 'album',
                    token,
                    album: {
                        id,
                        title,
                        artist: actualArtist,
                        artistId: artistId || '',
                        artworkUrl: artworkUrl.replace('_9.jpg', '_10.jpg'),
                        bandcampUrl: url,
                        tracks: [],
                        trackCount: 0,
                    },
                    purchaseDate: undefined,
                };
            } else {
                return {
                    id,
                    type: 'track',
                    token,
                    track: {
                        id,
                        title,
                        artist: actualArtist,
                        artistId: artistId || '',
                        album: '',
                        duration: 0,
                        artworkUrl: artworkUrl.replace('_9.jpg', '_10.jpg'),
                        streamUrl: '',
                        bandcampUrl: url,
                        isCached: false,
                    },
                    purchaseDate: undefined,
                };
            }
        } catch {
            return null;
        }
    }

    private consolidateArtistIds(items: CollectionItem[]): void {
        for (const item of items) {
            const data = item.type === 'album' ? item.album : item.track;
            if (!data || !data.artist) continue;

            // Force name-based ID to ensure artists with different names are separate,
            // even if they share the same Bandcamp band_id (aliases like Aphex Twin / AFX)
            const name = data.artist.trim().toLowerCase();
            data.artistId = `name-${name.replace(/[^a-z0-9]+/g, "-")}`;
        }
    }

    private async extractAndSaveArtists(items: CollectionItem[], onProgress?: (msg: string) => void): Promise<void> {
        onProgress?.('Extracting artists...');

        const artistsMap = new Map<string, { id: string; name: string; url: string; image_url?: string }>();

        for (const item of items) {
            const data = item.type === 'album' ? item.album : item.track;
            if (!data || !data.artist?.trim()) continue;

            const artistName = data.artist.trim();
            const artistId = `name-${artistName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;

            if (!artistsMap.has(artistId)) {
                let artistUrl = '';
                if (data.bandcampUrl) {
                    try {
                        const urlObj = new URL(data.bandcampUrl);
                        artistUrl = `${urlObj.protocol}//${urlObj.host}`;
                    } catch { /* ignore invalid urls */ }
                }
                if (!artistUrl) artistUrl = `https://bandcamp.com/search?q=${encodeURIComponent(artistName)}`;

                artistsMap.set(artistId, {
                    id: artistId,
                    name: artistName,
                    url: artistUrl,
                    image_url: data.artworkUrl,
                });
            } else {
                const entry = artistsMap.get(artistId)!;
                if (!entry.image_url && data.artworkUrl) entry.image_url = data.artworkUrl;
            }
        }


        const artists = Array.from(artistsMap.values());
        console.log(`[MobileScraper] Extracted ${artists.length} unique artists.`);
        if (artists.length > 0) {
            await mobileDatabase.replaceArtists(artists);
        }
    }

    /**
     * Search within collection
     */
    searchCollection(query: string): Collection {
        if (!this.cachedCollection) {
            return { items: [], totalCount: 0, lastUpdated: new Date().toISOString(), isSimulated: false };
        }

        const lowerQuery = query.toLowerCase();
        const filteredItems = this.cachedCollection.items.filter(item => {
            if (item.type === 'album' && item.album) {
                return (
                    item.album.title.toLowerCase().includes(lowerQuery) ||
                    item.album.artist.toLowerCase().includes(lowerQuery)
                );
            }
            if (item.type === 'track' && item.track) {
                return (
                    item.track.title.toLowerCase().includes(lowerQuery) ||
                    item.track.artist.toLowerCase().includes(lowerQuery)
                );
            }
            return false;
        });

        return {
            items: filteredItems,
            totalCount: filteredItems.length,
            lastUpdated: this.cachedCollection.lastUpdated,
            isSimulated: this.cachedCollection.isSimulated
        };
    }
    /**
     * Load public Discovery metadata without stream hydration or collection writes.
     */
    async getDiscoveryAlbumDetails(albumUrl: string, options: { signal?: AbortSignal; deadlineAt?: number } = {}): Promise<Album | null> {
        const normalizedInput = normalizeBandcampAlbumUrl(albumUrl);
        if (!normalizedInput) return null;

        const maximumDeadline = Date.now() + 20_000;
        const deadline = Number.isFinite(options.deadlineAt) ? Math.min(options.deadlineAt as number, maximumDeadline) : maximumDeadline;
        const timeoutMs = Math.max(0, deadline - Date.now());
        if (timeoutMs === 0 || options.signal?.aborted) return null;

        const controller = new AbortController();
        const abortFromCaller = () => controller.abort();
        options.signal?.addEventListener('abort', abortFromCaller, { once: true });
        const timeout = setTimeout(() => controller.abort(), timeoutMs);
        const config = remoteConfigService.get();
        let cookies = '';
        let currentUrl = normalizedInput;

        try {
            cookies = await mobileAuthService.getCookies().catch(() => '');
            for (let redirects = 0; redirects <= 5; redirects += 1) {
                if (controller.signal.aborted || Date.now() >= deadline || !normalizeBandcampAlbumUrl(currentUrl)) return null;
                const response = await fetch(currentUrl, {
                    redirect: 'manual',
                    signal: controller.signal,
                    headers: { Cookie: cookies, 'User-Agent': config.userAgents.mobile },
                });
                if (controller.signal.aborted || Date.now() >= deadline) return null;
                const responseUrl = response.url || currentUrl;
                const canonicalResponseUrl = normalizeBandcampAlbumUrl(responseUrl);
                if (!canonicalResponseUrl) return null;
                if (response.status >= 300 && response.status < 400) {
                    const location = response.headers.get('location');
                    if (!location || redirects === 5) return null;
                    const nextUrl = new URL(location, responseUrl).toString();
                    const normalizedNext = normalizeBandcampAlbumUrl(nextUrl);
                    if (!normalizedNext) return null;
                    currentUrl = normalizedNext;
                    continue;
                }
                if (!response.ok) return null;

                const html = await response.text();
                if (controller.signal.aborted || Date.now() >= deadline) return null;
                const $ = cheerio.load(html);
                const data = this.extractTralbumData($);
                if (!data || !Array.isArray(data.trackinfo) || !data.id) return null;
                if (data.item_type === 'track' && data.album_url) {
                    const albumUrlValue = new URL(data.album_url, data.url || responseUrl).toString();
                    const normalizedAlbumUrl = normalizeBandcampAlbumUrl(albumUrlValue);
                    if (!normalizedAlbumUrl) return null;
                    currentUrl = normalizedAlbumUrl;
                    continue;
                }

                let domArtist = '';
                for (const selector of config.selectors.album.artistDOM) {
                    const text = $(selector).text().trim();
                    if (text) {
                        domArtist = text.replace(/^by\s+/i, '');
                        break;
                    }
                }
                const rawArtist = data.artist || data.artist_name || data.band_name || domArtist || 'Unknown Artist';
                const artist = this.cleanArtistName(rawArtist);
                const title = String(data.current?.title || data.album_title || $('title').text() || 'Untitled');
                const artworkUrl = data.art_id
                    ? config.endpoints.artworkFormat.replace('{art_id}', String(data.art_id))
                    : '';
                const tracks: Track[] = data.trackinfo.map((trackInfo: any, index: number) => ({
                    id: String(trackInfo.track_id || `${data.id}-${index}`),
                    title: String(trackInfo.title || `Track ${index + 1}`),
                    artist,
                    artistId: data.band_id ? String(data.band_id) : undefined,
                    album: title,
                    albumId: String(data.id),
                    duration: Number(trackInfo.duration) || 0,
                    trackNumber: Number(trackInfo.track_num) || index + 1,
                    artworkUrl,
                    streamUrl: '',
                    bandcampUrl: canonicalResponseUrl,
                    isCached: false,
                    hasStream: false,
                    isPreorderTrack: Boolean(data.is_preorder || data.has_audio === false),
                }));

                return {
                    id: String(data.id),
                    title,
                    artist,
                    artistId: data.band_id ? String(data.band_id) : undefined,
                    artworkUrl,
                    bandcampUrl: canonicalResponseUrl,
                    releaseDate: data.current?.release_date,
                    tracks,
                    trackCount: tracks.length,
                    isPreorder: Boolean(data.is_preorder || data.has_audio === false),
                };
            }
            return null;
        } catch {
            return null;
        } finally {
            clearTimeout(timeout);
            options.signal?.removeEventListener('abort', abortFromCaller);
        }
    }

    /**
     * Get full album details including tracks and stream URLs
     */
    async getAlbumDetails(albumUrl: string): Promise<Album | null> {
        try {
            const cookies = await mobileAuthService.getCookies();
            const config = remoteConfigService.get();
            const response = await fetch(albumUrl, {
                headers: {
                    'Cookie': cookies,
                    'User-Agent': config.userAgents.mobile
                }
            });

            const html = await response.text();
            const $ = cheerio.load(html);

            // Extract album data from embedded JSON
            const tralbumData = this.extractTralbumData($);
            if (!tralbumData) {
                console.error('[MobileScraper] Could not find album data in page');
                return null;
            }

            if (tralbumData.item_type === 'track' && tralbumData.album_url) {
                const baseUrl = tralbumData.url ? new URL(tralbumData.url).origin : new URL(albumUrl).origin;
                const fullAlbumUrl = new URL(tralbumData.album_url, baseUrl).toString();
                return this.getAlbumDetails(fullAlbumUrl);
            }

            // Enhance tralbumData with DOM fallbacks if missing or generic
            let domArtist = '';
            for (const selector of config.selectors.album.artistDOM) {
                const text = $(selector).text().trim();
                if (text) {
                    domArtist = text.replace(/^by\s+/i, '');
                    break;
                }
            }

            // Aligned with desktop: prioritize tralbumData.artist but fallback to DOM if it's 'Unknown Artist'
            let rawArtist = tralbumData.artist || tralbumData.artist_name || tralbumData.band_name;
            if (!rawArtist || rawArtist === 'Unknown Artist') {
                rawArtist = domArtist;
            }

            const albumArtist = this.cleanArtistName(rawArtist || 'Unknown Artist');

            const tracks: Track[] = await Promise.all((tralbumData.trackinfo || []).map(async (trackInfo: any, index: number) => {
                let streamUrl = trackInfo.file?.['mp3-128'] || trackInfo.file?.['mp3-v0'] || '';

                // Fallback to Mobile API if stream URL is missing
                if (!streamUrl && tralbumData.band_id && trackInfo.track_id) {
                    try {
                        const mobileUrl = config.endpoints.mobileTralbumDetailsApi
                            .replace('{band_id}', tralbumData.band_id.toString())
                            .replace('{track_id}', trackInfo.track_id.toString());
                        const apiRes = await fetch(mobileUrl, {
                            headers: {
                                'Cookie': cookies,
                                'User-Agent': config.userAgents.mobile
                            }
                        });
                        const data = await apiRes.json();

                        if (data && data.tracks && data.tracks.length > 0) {
                            const mobileTrack = data.tracks[0];
                            streamUrl = mobileTrack.streaming_url?.['mp3-128'] || mobileTrack.streaming_url?.['mp3-v0'] || '';
                        }
                    } catch (e: any) {
                        console.error('[MobileScraper] Mobile API fallback failed:', e.message);
                    }
                }

                return {
                    id: String(trackInfo.track_id || `${tralbumData.id}-${index}`),
                    title: trackInfo.title,
                    artist: albumArtist,
                    artistId: String(tralbumData.band_id),
                    album: tralbumData.current?.title || tralbumData.album_title,
                    albumId: String(tralbumData.id),
                    duration: trackInfo.duration || 0,
                    trackNumber: trackInfo.track_num || index + 1,
                    artworkUrl: tralbumData.art_id ? config.endpoints.artworkFormat.replace('{art_id}', tralbumData.art_id.toString()) : '',
                    streamUrl,
                    bandcampUrl: (() => {
                        if (!trackInfo.title_link) return albumUrl;
                        try {
                            const baseOrigin = new URL(tralbumData.url || albumUrl).origin;
                            if (trackInfo.title_link.startsWith('http')) return trackInfo.title_link;
                            const path = trackInfo.title_link.startsWith('/') ? trackInfo.title_link : `/${trackInfo.title_link}`;
                            return new URL(path, baseOrigin).href;
                        } catch {
                            return albumUrl;
                        }
                    })(),
                    isCached: false,
                    hasStream: !!streamUrl,
                    isPreorderTrack: !streamUrl,
                };
            }));

            const isPreorder =
                tralbumData.is_preorder === true ||
                tralbumData.has_audio === false ||
                (tracks.length > 0 && tracks.some((t) => !t.hasStream));

            return {
                id: String(tralbumData.id),
                title: tralbumData.current?.title || tralbumData.album_title,
                artist: albumArtist,
                artistId: String(tralbumData.band_id),
                artworkUrl: tralbumData.art_id ? config.endpoints.artworkFormat.replace('{art_id}', tralbumData.art_id.toString()) : '',
                bandcampUrl: albumUrl,
                releaseDate: tralbumData.current?.release_date,
                tracks,
                trackCount: tracks.length,
                isPreorder,
            };
        } catch (error) {
            console.error('[MobileScraper] Error fetching album details:', error);
            return null;
        }
    }

    /**
     * Extract tralbum data from page scripts
     */
    private extractTralbumData($: cheerio.CheerioAPI): any {
        // Try data attribute first
        const dataAttr = $('script[data-tralbum]').attr('data-tralbum');
        if (dataAttr) {
            try {
                return JSON.parse(dataAttr);
            } catch (e) {
                console.error('[MobileScraper] Error parsing data-tralbum:', e);
            }
        }

        // Try to find in inline scripts
        let tralbumData = null;
        const scriptContent = $('script').map((_, el) => $(el).html()).get().join('\n');

        const config = remoteConfigService.get();
        tralbumData = this.extractJsonObject(scriptContent, config.scriptKeys.album);

        // Validation for tralbumData
        if (tralbumData && (!tralbumData.trackinfo || !tralbumData.id)) {
            console.warn('[MobileScraper] Extracted album data failed validation (missing tracks or id)');
            return null;
        }

        return tralbumData;
    }

    /**
     * Get Bandcamp Radio stations
     */
    async getRadioStations(): Promise<RadioStation[]> {
        const config = remoteConfigService.get();
        if (!config.endpoints.radioListApi) {
            console.warn('[MobileScraper] radioListApi endpoint is missing in remote config');
            return [];
        }
        
        try {
            const response = await fetch(config.endpoints.radioListApi, {
                headers: {
                    'User-Agent': config.userAgents.mobile
                }
            });
            const data = await response.json();
            const stations: RadioStation[] = [];

            if (data.results) {
                for (const episode of data.results) {
                    const formattedDate = formatRadioDate(episode.published_date);

                    let imageCaption = undefined;
                    if (episode.image_caption) {
                        try {
                            const $ = cheerio.load(episode.image_caption);
                            imageCaption = $.text().trim();
                        } catch {
                            let sanitized = String(episode.image_caption);
                            let prev;
                            do {
                                prev = sanitized;
                                sanitized = sanitized.replace(/<[^>]*>?/gm, '');
                            } while (sanitized !== prev);
                            imageCaption = sanitized.trim();
                        }
                    }

                    stations.push({
                        id: String(episode.show_id || episode.id),
                        name: episode.title || `Bandcamp Weekly ${episode.id}`,
                        description: episode.subtitle,
                        longDescription: episode.desc,
                        imageCaption: imageCaption,
                        imageUrl: episode.image_id ? config.endpoints.radioImageFormat.replace('{image_id}', episode.image_id.toString()) : undefined,
                        streamUrl: '', // Will be fetched on demand
                        date: formattedDate,
                    });
                }
            }

            return stations;
        } catch (error) {
            console.error('[MobileScraper] Error fetching radio stations:', error);
            return [];
        }
    }

    /**
     * Get fresh stream URL for a radio station show
     */
    async getStationStreamUrl(showId: string): Promise<{ streamUrl: string; duration: number }> {
        const config = remoteConfigService.get();
        if (!config.endpoints.radioPlayerDataApi) {
            console.warn('[MobileScraper] radioPlayerDataApi endpoint is missing in remote config');
            return { streamUrl: '', duration: 0 };
        }

        try {
            console.log(`[MobileScraper] Fetching stream URL for show: ${showId}`);

            // Bandcamp's new Radio API endpoint
            const response = await fetch(config.endpoints.radioPlayerDataApi, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "User-Agent": config.userAgents.desktop
                },
                body: JSON.stringify({
                    item_type: "radio",
                    item_id: parseInt(showId, 10)
                })
            });

            if (!response.ok) {
                console.error(`[MobileScraper] API request failed with status ${response.status}`);
                return { streamUrl: '', duration: 0 };
            }

            const rawBody = await response.text();
            let data;
            try {
                data = JSON.parse(rawBody);
            } catch {
                console.error('[MobileScraper] Failed to parse API response as JSON.');
                return { streamUrl: '', duration: 0 };
            }

            const tracklist = data?.tracklist;
            const compiledTrack = tracklist?.compiledTrack;

            if (compiledTrack && compiledTrack.streamUrl) {
                console.log('[MobileScraper] Successfully found stream URL via player_data_web API');
                return {
                    streamUrl: compiledTrack.streamUrl,
                    duration: compiledTrack.duration || 0
                };
            }

            console.error('[MobileScraper] Stream URL not found in player_data_web response for radio track');
            return { streamUrl: '', duration: 0 };
        } catch (error) {
            console.error(`[MobileScraper] Error fetching station stream URL for ${showId}:`, error);
            return { streamUrl: '', duration: 0 };
        }
    }

    /**
     * Extract individual tracks from a radio show
     */
    public async getStationTracks(showId: string): Promise<Track[]> {
        console.log(`[MobileScraper] fetching tracks for radio show ${showId}`);
        const config = remoteConfigService.get();
        if (!config.endpoints.radioPlayerDataApi) {
            console.warn('[MobileScraper] radioPlayerDataApi endpoint is missing in remote config');
            return [];
        }

        try {
            const response = await fetch(config.endpoints.radioPlayerDataApi, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "User-Agent": config.userAgents.desktop
                },
                body: JSON.stringify({
                    item_type: "radio",
                    item_id: parseInt(showId, 10)
                })
            });

            if (!response.ok) {
                console.error(`[MobileScraper] API request failed with status ${response.status}`);
                return [];
            }

            const rawBody = await response.text();
            let data;
            try {
                data = JSON.parse(rawBody);
            } catch {
                console.error('[MobileScraper] Failed to parse API response as JSON.');
                return [];
            }

            const tracklist = data?.tracklist;
            const rawTracks = tracklist?.tracks || [];

            return rawTracks
                .filter((t: any) => t.streamUrl)
                .map((t: any): Track => ({
                    id: `radio-track-${t.id || Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
                    title: t.title || config.radioData.fallbackTitle,
                    artist: t.artistName || config.radioData.fallbackArtist,
                    album: t.album?.title || config.radioData.fallbackAlbum,
                    duration: t.duration || 0,
                    artworkUrl: t.artId
                        ? config.endpoints.radioTrackArtworkFormat.replace("{art_id}", t.artId)
                        : tracklist.imageId
                            ? config.endpoints.radioTrackImageFormat.replace("{image_id}", tracklist.imageId)
                            : "",
                    streamUrl: t.streamUrl,
                    bandcampUrl: t.url || t.album?.url || config.radioData.fallbackUrl,
                    isCached: false,
                    // Do NOT set radioStationId here. If set, the player services will treat
                    // these individual tracks as the full radio show and overwrite their streamUrl
                    // with the full DJ mix stream URL.
                }));
        } catch (error) {
            console.error(`[MobileScraper] Error fetching station tracks for ${showId}:`, error);
            return [];
        }
    }

    /**
     * Fetch user's Bandcamp playlists
     */
    async fetchBandcampPlaylists(): Promise<Playlist[]> {
        const authState = await mobileAuthService.checkSession();
        if (!authState.isAuthenticated || !authState.user) {
            console.error('[MobileScraper] User not authenticated in fetchBandcampPlaylists');
            return [];
        }

        const config = remoteConfigService.get();
        if (!config.endpoints.bandcampPlaylistsApi) {
            console.warn('[MobileScraper] bandcampPlaylistsApi endpoint is missing in remote config');
            return [];
        }

        const cookies = await mobileAuthService.getCookies();

        try {
            // First, try to extract the real fan_id from profile page, just like desktop
            let pageFanId = authState.user.id;
            const profileUrl = `https://bandcamp.com/${authState.user.username}`;

            try {
                const profileRes = await fetch(profileUrl, { headers: { 'Cookie': cookies, 'User-Agent': config.userAgents.desktop } });
                const profileHtml = await profileRes.text();
                // Simple regex extraction since we don't have extractFanId here
                const fanIdMatch = profileHtml.match(/fan_id&quot;\s*:\s*(\d+)/) || profileHtml.match(/data-fan-id="(\d+)"/);
                if (fanIdMatch && fanIdMatch[1]) {
                    pageFanId = fanIdMatch[1];
                    console.log(`[MobileScraper] Extracted fan_id ${pageFanId} from profile page`);
                }
            } catch {
                console.warn('[MobileScraper] Failed to extract fan_id from profile page, using user ID');
            }

            const response = await fetch(config.endpoints.bandcampPlaylistsApi, {
                method: 'POST',
                headers: {
                    'Cookie': cookies,
                    'Content-Type': 'application/json',
                    'User-Agent': config.userAgents.desktop
                },
                body: JSON.stringify({
                    page_fan_id: parseInt(pageFanId, 10),
                    page_size: 100
                })
            });

            if (!response.ok) {
                console.error(`[MobileScraper] Failed to fetch Bandcamp playlists. Status: ${response.status}`);
                return [];
            }

            const data = await response.json();
            const playlistsData = data.items || data.playlists || [];
            const playlists: Playlist[] = [];

            for (const p of playlistsData) {
                const playlistUrl = p.itemUrl || `${profileUrl}/playlist/${p.slug || p.itemId}`;
                const artworkUrl = p.imageId ? config.endpoints.radioImageFormat.replace('{image_id}', p.imageId.toString()) : undefined;

                playlists.push({
                    id: `bc-${p.itemId}`,
                    name: p.title || 'Untitled Playlist',
                    description: p.description || '',
                    tracks: [], // Tracks will be fetched on demand
                    trackCount: p.tracksSummary?.totalCount || 0,
                    totalDuration: p.tracksSummary?.totalDuration || 0,
                    createdAt: p.modDate || new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                    isBandcampPlaylist: true,
                    bandcampUrl: playlistUrl,
                    artworkUrl: artworkUrl,
                });
            }

            console.log(`[MobileScraper] Successfully parsed ${playlists.length} Bandcamp playlists`);
            return playlists;

        } catch (error) {
            console.error('[MobileScraper] Error fetching Bandcamp playlists:', error);
            return [];
        }
    }

    /**
     * Fetch tracks for a specific Bandcamp playlist
     */
    async fetchBandcampPlaylistTracks(playlistUrl: string): Promise<Track[]> {
        if (!playlistUrl) return [];

        const config = remoteConfigService.get();
        const cookies = await mobileAuthService.getCookies();

        try {
            const response = await fetch(playlistUrl, {
                headers: {
                    'Cookie': cookies,
                    'User-Agent': config.userAgents.desktop
                }
            });

            if (!response.ok) {
                console.error(`[MobileScraper] Failed to fetch Bandcamp playlist page. Status: ${response.status}`);
                return [];
            }

            const html = await response.text();
            const $ = cheerio.load(html);

            let dataBlobStr = $('#PlaylistPage').attr('data-blob') || $('[data-blob]').attr('data-blob');

            if (!dataBlobStr) {
                const blobMatch = html.match(/data-blob=(['"])([^"']+)\1/);
                if (blobMatch) {
                    dataBlobStr = blobMatch[2];
                }
            }

            if (!dataBlobStr) {
                console.error('[MobileScraper] Could not find data-blob on playlist page');
                return [];
            }

            const entities: Record<string, string> = { '&quot;': '"', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&#39;': "'", '&nbsp;': ' ' };
            const decoded = dataBlobStr.replace(/&[a-z]+;|&#\d+;|&#x[a-fA-F0-9]+;/g, (match) => {
                if (entities[match]) return entities[match];
                if (match.startsWith('&#x')) return String.fromCharCode(parseInt(match.slice(3, -1), 16));
                if (match.startsWith('&#')) return String.fromCharCode(parseInt(match.slice(2, -1), 10));
                return match;
            });

            const pd = JSON.parse(decoded);

            const rawTracklist = pd.appData?.tracklist || pd.appData?.tracks || pd.appData?.playlist?.tracks || pd.appData?.playlist?.items;
            const tracksData =
                (Array.isArray(rawTracklist) ? rawTracklist : (rawTracklist?.items || rawTracklist?.tracks)) ||
                pd.appData?.playlist_tracks ||
                pd.appData?.items ||
                pd.tracks ||
                pd.track_list ||
                pd.playlist_data?.tracks ||
                pd.playlist?.tracks ||
                pd.playlist?.items ||
                pd.items ||
                [];

            if (!tracksData || tracksData.length === 0) {
                console.warn('[MobileScraper] No tracksData found in playlist data-blob:', playlistUrl);
                return [];
            }

            const tracks: Track[] = tracksData.map((t: any, index: number) => {
                let streamUrl =
                    t.streamUrl ||
                    t.stream_url ||
                    t.file?.['mp3-128'] ||
                    t.file?.['mp3-v0'] ||
                    '';

                if (!streamUrl && t.encodings) {
                    const mp3Enc = t.encodings.find((e: any) => e.format_id === 1 || e.name === 'mp3-128');
                    if (mp3Enc) streamUrl = mp3Enc.url;
                }

                const artId = t.artId || t.art_id || t.imageId || t.image_id;

                return {
                    id: String(t.id || t.track_id || t.itemId || `pl-track-${index}-${Date.now()}`),
                    title: t.title || t.trackTitle || 'Unknown Title',
                    artist: t.artistName || t.artist || t.band_name || t.bandName || 'Unknown Artist',
                    artistId: t.bandId ? String(t.bandId) : t.band_id ? String(t.band_id) : undefined,
                    album: t.album?.title || t.albumTitle || t.album_title || '',
                    albumId: t.album?.id ? String(t.album.id) : t.album_id ? String(t.album_id) : undefined,
                    duration: t.duration || t.length || 0,
                    artworkUrl: artId ? config.endpoints.artworkFormat.replace('{art_id}', artId.toString()) : '',
                    streamUrl,
                    bandcampUrl: t.url || t.track_url || playlistUrl,
                    isCached: false,
                    trackNumber: index + 1
                };
            });

            return tracks;

        } catch (error) {
            console.error('[MobileScraper] Error fetching Bandcamp playlist tracks:', error);
            return [];
        }
    }
}

export const mobileScraperService = new MobileScraperService();
