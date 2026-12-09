import { mobileScraperService } from '../services/MobileScraperService';
import { mobileAuthService } from '../services/MobileAuthService';
import { mobileDatabase } from '../services/MobileDatabase';
import { mobileSimulationService } from '../services/MobileSimulationService';
import { remoteConfigService } from '@shared/remote-config.service';

jest.mock('../services/MobileAuthService');
jest.mock('../services/MobileDatabase');
jest.mock('../services/MobileSimulationService');
jest.mock('@shared/remote-config.service');

describe('MobileScraperService', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        global.fetch = jest.fn();

        (remoteConfigService.get as jest.Mock).mockReturnValue({
            endpoints: {
                radioListApi: 'mock_radio_list',
                radioPlayerDataApi: 'mock_radio_player',
                bandcampPlaylistsApi: 'mock_playlists',
                collectionItemsApi: 'mock_collection',
                mobileTralbumDetailsApi: 'mock_mobile_api?band_id={band_id}&track_id={track_id}',
                artworkFormat: 'mock_art',
                radioImageFormat: 'mock_img'
            },
            selectors: {
                collection: { itemContainer: '.collection-item-container', artist: '.collection-item-artist', title: '.collection-item-title', link: 'a.item-link', artwork: 'img.collection-item-art', fallbackArtist: 'Unknown Artist', fallbackTitle: 'Untitled' },
                album: { artistDOM: [] },
                radio: {}
            },
            scriptKeys: { collection: ['collection_data'], album: ['TralbumData'], wishlist: ['wishlist_data'] },
            userAgents: { desktop: '', mobile: '', mobileApi: '' },
            cleaning: { 
                artistCleanRegex: '\\s*by\\s+.+$', 
                artistPrefixCleanRegex: '^by\\s+', 
                titleCleanRegex: '\\s*\\(gift given\\)\\s*', 
                dedupeRegex: '^(.*?)\\s*\\(gift given\\)\\s*\\1$' 
            },
            scraping: { batchSize: 10, maxBatches: 1, rateLimitDelay: 0, rateLimitJitter: 0 },
            radioData: { showIdKeys: ['showId'], trackIdKeys: ['trackId'], fallbackTitle: '', fallbackArtist: '', fallbackAlbum: '', fallbackUrl: '' }
        });

        // Default settings mock
        (mobileDatabase.getSettings as jest.Mock).mockResolvedValue({
            includeWishlistInCollection: false,
            scrobblingEnabled: true,
            theme: 'system'
        });

        // Reset internal cache
        (mobileScraperService as any).cachedCollection = null;
    });

    describe('fetchCollection', () => {
        it('should throw if not authenticated', async () => {
            (mobileAuthService.checkSession as jest.Mock).mockResolvedValue({ isAuthenticated: false });
            await expect(mobileScraperService.fetchCollection()).rejects.toThrow('User not authenticated');
        });

        it('should return from database cache if available and not forced', async () => {
            const mockCollection = { items: [{ id: '1', type: 'track', track: { artist: 'Artist', title: 'Song' } }] };
            (mobileAuthService.checkSession as jest.Mock).mockResolvedValue({ isAuthenticated: true, user: { id: 'user1' } });
            (mobileDatabase.getCollectionCache as jest.Mock).mockResolvedValue({ data: mockCollection });

            const result = await mobileScraperService.fetchCollection(false);

            expect(mobileDatabase.getCollectionCache).toHaveBeenCalledWith('user1');
            expect(result).toEqual(mockCollection);
            expect(mobileDatabase.replaceArtists).toHaveBeenCalled(); // Since it re-extracts artists
        });

        it('should use simulation service if isSimulated is true', async () => {
            (mobileAuthService.checkSession as jest.Mock).mockResolvedValue({ isAuthenticated: true, user: { id: 'user1' } });
            (mobileSimulationService.fetchBatch as jest.Mock)
                .mockResolvedValueOnce([{ id: 'sim1', type: 'album', token: 't1', album: { artist: 'Art1', title: 'T1' } }])
                .mockResolvedValueOnce([]); // end

            const result = await mobileScraperService.fetchCollection(true, true);

            expect(mobileSimulationService.fetchBatch).toHaveBeenCalledTimes(2);
            expect(result.items.length).toBe(1);
            expect(result.isSimulated).toBe(true);
            expect(mobileDatabase.saveCollectionCache).toHaveBeenCalledWith('user1', expect.objectContaining({ isSimulated: true }));
        });

        it('should fetch from network using embedded script', async () => {
            (mobileAuthService.checkSession as jest.Mock).mockResolvedValue({ isAuthenticated: true, user: { id: 'user1', profileUrl: 'http://profile' } });
            (mobileAuthService.getCookies as jest.Mock).mockResolvedValue('cookie');
            (mobileDatabase.getCollectionCache as jest.Mock).mockResolvedValue(null);

            const mockHtml = `
                <html>
                    <body>
                        <script>
                            var collection_data = {
                                items: [
                                    { item_id: 1, item_type: "album", band_name: "Artist", item_title: "Title by Artist", token: "tok1" }
                                ]
                            };
                        </script>
                    </body>
                </html>
            `;

            (global.fetch as jest.Mock)
                .mockResolvedValueOnce({ text: jest.fn().mockResolvedValue(mockHtml) }) // Profile page
                .mockResolvedValueOnce({ json: async () => ({ items: [
                    { item_id: 1, item_type: 'album', item_title: 'Duplicate', token: 'tok1' },
                    { item_id: 2, item_type: 'album', item_title: 'Vol.II', token: 'tok2' },
                ] }) })
                .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ items: [] }) }); // No more items

            const result = await mobileScraperService.fetchCollection(true); // force network

            expect(global.fetch).toHaveBeenCalledWith('http://profile', expect.any(Object));
            expect(result.items.map(item => item.id)).toEqual(['1', '2']);
            expect(global.fetch).toHaveBeenLastCalledWith('mock_collection', expect.objectContaining({
                body: expect.stringContaining('"older_than_token":"tok2"'),
            }));
            expect(result.items[0].album?.artist).toBe('Artist');
            expect(result.items[0].album?.title).toBe('Title'); // Cleaned suffix
        });

        it.each([false, true])('paginates the API fallback and preserves the cache on failure (%s)', async (pageFails) => {
            (mobileAuthService.checkSession as jest.Mock).mockResolvedValue({
                isAuthenticated: true, user: { id: '123', profileUrl: 'http://profile' },
            });
            (mobileAuthService.getCookies as jest.Mock).mockResolvedValue('cookie');
            (global.fetch as jest.Mock)
                .mockResolvedValueOnce({ text: async () => '<html></html>' })
                .mockResolvedValueOnce({ json: async () => ({ items: [
                    { item_id: 1, item_type: 'album', item_title: 'First album', token: 'tok1' },
                ] }) })
                .mockResolvedValueOnce(pageFails ? { status: 503 } : { json: async () => ({ items: [
                    { item_id: 2, item_type: 'album', item_title: 'Vol.II', token: 'tok2' },
                ] }) });

            const refresh = mobileScraperService.fetchCollection(true);
            if (pageFails) {
                await expect(refresh).rejects.toThrow('Failed to fetch the next collection page');
                expect(mobileDatabase.saveCollectionCache).not.toHaveBeenCalled();
                expect(mobileDatabase.saveCollectionGranular).not.toHaveBeenCalled();
            } else {
                await expect(refresh).resolves.toMatchObject({ totalCount: 2 });
                expect(mobileDatabase.saveCollectionGranular).toHaveBeenCalledWith(
                    '123', expect.arrayContaining([expect.objectContaining({ id: '2' })]), undefined,
                );
            }
            expect(global.fetch).toHaveBeenLastCalledWith('mock_collection', expect.objectContaining({
                body: expect.stringContaining('"older_than_token":"tok1"'),
            }));
        });

        it('should fallback to DOM parsing if script fails', async () => {
            (mobileAuthService.checkSession as jest.Mock).mockResolvedValue({ isAuthenticated: true, user: { id: 'user1', profileUrl: 'http://profile' } });
            (mobileAuthService.getCookies as jest.Mock).mockResolvedValue('cookie');
            (mobileDatabase.getCollectionCache as jest.Mock).mockResolvedValue(null);

            const mockHtml = `
                 <html>
                     <body>
                         <div id="collection-grid">
                             <div class="collection-item-container" data-itemtype="track" data-tralbumid="123" data-bandid="456" data-token="tok1">
                                 <div class="collection-item-artist">by Artist</div>
                                 <div class="collection-item-title">Track Title</div>
                             </div>
                         </div>
                     </body>
                 </html>
             `;

            (global.fetch as jest.Mock)
                .mockResolvedValueOnce({ text: jest.fn().mockResolvedValue(mockHtml) })
                .mockResolvedValueOnce({ json: async () => ({ items: [] }) })
                .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ items: [] }) });

            const result = await mobileScraperService.fetchCollection(true);

            expect(result.items.length).toBe(1);
            expect(result.items[0].type).toBe('track');
            expect(result.items[0].track?.title).toBe('Track Title');
            expect(result.items[0].track?.artist).toBe('Artist'); // "by " cleaned
        });

        it('should handle invalid purchase dates gracefully', async () => {
            (mobileAuthService.checkSession as jest.Mock).mockResolvedValue({ isAuthenticated: true, user: { id: 'user1' } });
            
            const mockData = {
                items: [
                    { item_type: "album", purchased: "invalid date", token: "tok1" }
                ]
            };

            // Inject mockData into a private parser to test the specific logic
            const result = (mobileScraperService as any).parseCollectionItem(mockData.items[0], 'collection');
            
            expect(result.purchaseDate).toBeUndefined();
        });
    });

    describe('searchCollection', () => {
        it('should return empty if cache is missing', () => {
            const result = mobileScraperService.searchCollection('query');
            expect(result.items).toHaveLength(0);
        });

        it('should filter cached collection items', () => {
            (mobileScraperService as any).cachedCollection = {
                items: [
                    { type: 'album', album: { title: 'Apple', artist: 'Beatles' } },
                    { type: 'track', track: { title: 'Banana', artist: 'Monkeys' } }
                ]
            };

            const res1 = mobileScraperService.searchCollection('apple');
            expect(res1.items).toHaveLength(1);

            const res2 = mobileScraperService.searchCollection('Monkey');
            expect(res2.items).toHaveLength(1);
        });
    });

    describe('getAlbumDetails', () => {
        it('should return null on fetch failure', async () => {
            (global.fetch as jest.Mock).mockRejectedValue(new Error('Network error'));
            const result = await mobileScraperService.getAlbumDetails('url');
            expect(result).toBeNull();
        });

        it('should parse album data from data-tralbum', async () => {
            (mobileAuthService.getCookies as jest.Mock).mockResolvedValue('cookie');
            const mockHtml = `
                <html>
                    <body>
                        <script data-tralbum='{"id": 1, "band_id": 2, "album_title": "Album T", "artist": "Artist", "trackinfo": [{"title": "Trk1", "file": {"mp3-128": "url"}}]}'></script>
                    </body>
                </html>
            `;
            (global.fetch as jest.Mock).mockResolvedValueOnce({ text: jest.fn().mockResolvedValue(mockHtml) });

            const result = await mobileScraperService.getAlbumDetails('http://album');

            expect(result).not.toBeNull();
            expect(result?.title).toBe('Album T');
            expect(result?.tracks.length).toBe(1);
            expect(result?.tracks[0].streamUrl).toBe('url');
        });

        it('should fallback to mobile API if streamUrl is missing in page script', async () => {
            (mobileAuthService.getCookies as jest.Mock).mockResolvedValue('cookie');
            const mockHtml = `
                 <html>
                     <body>
                         <script data-tralbum='{"id": 1, "band_id": 2, "album_title": "Album T", "artist": "Artist", "trackinfo": [{"track_id": 99, "title": "Trk1"}]}'></script>
                     </body>
                 </html>
             `;
            (global.fetch as jest.Mock)
                .mockResolvedValueOnce({ text: jest.fn().mockResolvedValue(mockHtml) }) // main page
                .mockResolvedValueOnce({ json: jest.fn().mockResolvedValue({ tracks: [{ streaming_url: { 'mp3-128': 'mobile_api_url' } }] }) }); // mobile api fallback

            const result = await mobileScraperService.getAlbumDetails('http://album');

            expect(result?.tracks[0].streamUrl).toBe('mobile_api_url');
        });
    });

    describe('getDiscoveryAlbumDetails', () => {
        it('returns read-only metadata and does not request stream URLs', async () => {
            (mobileAuthService.getCookies as jest.Mock).mockResolvedValue('');
            const html = `<html><script data-tralbum='{"id": 601, "band_id": 9, "album_title": "Signal Path", "artist": "Fixture Artist", "art_id": 22, "trackinfo": [{"track_id": 1, "title": "First Signal", "file": {"mp3-128": "https://audio.example/stream.mp3"}}]}'></script></html>`;
            (global.fetch as jest.Mock).mockResolvedValue({
                ok: true,
                status: 200,
                url: 'https://fixture.bandcamp.com/album/signal-path',
                text: jest.fn().mockResolvedValue(html),
            });

            const result = await mobileScraperService.getDiscoveryAlbumDetails('https://fixture.bandcamp.com/album/signal-path');

            expect(result?.title).toBe('Signal Path');
            expect(result?.tracks[0]).toMatchObject({ streamUrl: '', hasStream: false, isPreorderTrack: false });
            expect(global.fetch).toHaveBeenCalledTimes(1);
            expect(global.fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ redirect: 'manual' }));
        });

        it('rejects a redirect outside Bandcamp before fetching the target', async () => {
            (mobileAuthService.getCookies as jest.Mock).mockResolvedValue('');
            (global.fetch as jest.Mock).mockResolvedValue({
                ok: false,
                status: 302,
                url: 'https://fixture.bandcamp.com/album/signal-path',
                headers: { get: jest.fn().mockReturnValue('https://outside.example/album/signal-path') },
            });

            await expect(mobileScraperService.getDiscoveryAlbumDetails('https://fixture.bandcamp.com/album/signal-path')).resolves.toBeNull();
            expect(global.fetch).toHaveBeenCalledTimes(1);
        });

        it('follows approved canonical redirects without hydrating streams or writing the collection', async () => {
            (mobileAuthService.getCookies as jest.Mock).mockResolvedValue('');
            const oldUrl = 'https://fixture.bandcamp.com/album/old-path';
            const canonicalUrl = 'https://fixture.bandcamp.com/album/signal-path';
            const html = `<html><script data-tralbum='{"id": 601, "band_id": 9, "album_title": "Signal Path", "artist": "Fixture Artist", "trackinfo": [{"track_id": 1, "title": "First Signal", "file": {"mp3-128": "https://audio.example/stream.mp3"}}]}'></script></html>`;
            (global.fetch as jest.Mock)
                .mockResolvedValueOnce({
                    ok: false,
                    status: 302,
                    url: oldUrl,
                    headers: { get: jest.fn().mockReturnValue('/album/signal-path?from=discover') },
                })
                .mockResolvedValueOnce({
                    ok: true,
                    status: 200,
                    url: canonicalUrl,
                    text: jest.fn().mockResolvedValue(html),
                });

            const result = await mobileScraperService.getDiscoveryAlbumDetails(oldUrl);

            expect(result).toMatchObject({
                id: '601',
                bandcampUrl: canonicalUrl,
                tracks: [{ id: '1', streamUrl: '', hasStream: false }],
            });
            expect(global.fetch).toHaveBeenNthCalledWith(1, oldUrl, expect.objectContaining({ redirect: 'manual' }));
            expect(global.fetch).toHaveBeenNthCalledWith(2, canonicalUrl, expect.objectContaining({ redirect: 'manual' }));
            expect(global.fetch).toHaveBeenCalledTimes(2);
            expect(mobileDatabase.replaceArtists).not.toHaveBeenCalled();
            expect(mobileDatabase.saveCollectionCache).not.toHaveBeenCalled();
            expect(mobileDatabase.saveCollectionGranular).not.toHaveBeenCalled();
        });

        it('aborts a slow standalone details fetch at its deadline without changing collection state', async () => {
            (mobileAuthService.getCookies as jest.Mock).mockResolvedValue('');
            jest.useFakeTimers();
            let requestSignal: AbortSignal | undefined;
            (global.fetch as jest.Mock).mockImplementation((_url: string, options: RequestInit) => {
                requestSignal = options.signal ?? undefined;
                return new Promise((_resolve, reject) => {
                    requestSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
                });
            });

            try {
                const request = mobileScraperService.getDiscoveryAlbumDetails('https://fixture.bandcamp.com/album/signal-path');
                await jest.advanceTimersByTimeAsync(0);
                expect(global.fetch).toHaveBeenCalledTimes(1);
                await jest.advanceTimersByTimeAsync(20_000);

                await expect(request).resolves.toBeNull();
                expect(requestSignal?.aborted).toBe(true);
                expect(mobileDatabase.replaceArtists).not.toHaveBeenCalled();
                expect(mobileDatabase.saveCollectionCache).not.toHaveBeenCalled();
                expect(mobileDatabase.saveCollectionGranular).not.toHaveBeenCalled();
            } finally {
                jest.useRealTimers();
            }
        });

        it('aborts standalone details when the active album attempt is superseded', async () => {
            (mobileAuthService.getCookies as jest.Mock).mockResolvedValue('');
            jest.useFakeTimers();
            const externalController = new AbortController();
            let requestSignal: AbortSignal | undefined;
            (global.fetch as jest.Mock).mockImplementation((_url: string, options: RequestInit) => {
                requestSignal = options.signal ?? undefined;
                return new Promise((_resolve, reject) => {
                    requestSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
                });
            });

            const loadDiscoveryAlbum = mobileScraperService.getDiscoveryAlbumDetails as unknown as (
                url: string,
                options: { signal: AbortSignal },
            ) => ReturnType<typeof mobileScraperService.getDiscoveryAlbumDetails>;
            const request = loadDiscoveryAlbum('https://fixture.bandcamp.com/album/signal-path', { signal: externalController.signal });
            try {
                await jest.advanceTimersByTimeAsync(0);
                expect(requestSignal?.aborted).toBe(false);
                externalController.abort();
                await jest.advanceTimersByTimeAsync(0);

                expect(requestSignal?.aborted).toBe(true);
                await expect(request).resolves.toBeNull();
                expect(mobileDatabase.replaceArtists).not.toHaveBeenCalled();
                expect(mobileDatabase.saveCollectionCache).not.toHaveBeenCalled();
                expect(mobileDatabase.saveCollectionGranular).not.toHaveBeenCalled();
            } finally {
                if (!requestSignal?.aborted) await jest.advanceTimersByTimeAsync(20_000);
                jest.useRealTimers();
            }
        });
    });

    describe('getRadioStations', () => {
        it('formats Bandcamp publication dates for radio stations', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce({
                json: jest.fn().mockResolvedValue({
                    results: [
                        { id: 1, title: 'Show 1', published_date: '06 Nov 2026 00:00:00 GMT' },
                        { id: 2, title: 'Show 2', published_date: '2024-01-01' },
                        { id: 3, title: 'Show 3', published_date: 'not a date' },
                    ]
                })
            });

            const stations = await mobileScraperService.getRadioStations();
            expect(stations).toHaveLength(3);
            expect(stations[0].name).toBe('Show 1');
            expect(stations.map(station => station.date)).toEqual([
                'November 6, 2026',
                'January 1, 2024',
                undefined,
            ]);
        });

        it('should return empty array on error instead of dummy fallback', async () => {
            (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('fail'));

            const stations = await mobileScraperService.getRadioStations();
            expect(stations.length).toBe(0);
        });
    });

    describe('getStationStreamUrl', () => {
        it('should find stream url from player_data_web api', async () => {
            (global.fetch as jest.Mock).mockResolvedValueOnce({
                ok: true,
                text: jest.fn().mockResolvedValue(JSON.stringify({
                    tracklist: {
                        compiledTrack: {
                            streamUrl: 'api_stream',
                            duration: 120
                        }
                    }
                }))
            });

            const result = await mobileScraperService.getStationStreamUrl('50');
            expect(result.streamUrl).toBe('api_stream');
            expect(result.duration).toBe(120);
        });

        it('should return empty if fetch fails entirely', async () => {
            (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('fail'));
            const result = await mobileScraperService.getStationStreamUrl('50');
            expect(result.streamUrl).toBe('');
        });
    });
});
