import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { DISCOVERY_FIXTURE_ALBUM_URL, discoveryFixtureAlbum, getDiscoveryFixtureHtml, getDiscoveryFixtureWave } from './fixtures/discovery';
import type { Track } from '../src/shared/types';

interface PreviewEvent {
    audible: boolean;
    episodeId?: string;
    outcome?: string;
    ended?: boolean;
}

interface PreviewWindow extends Window {
    __discoveryPreviewEvents?: PreviewEvent[];
}

async function installPreviewFixture(electronApp: ElectronApplication): Promise<void> {
    const fixture = {
        albumUrl: DISCOVERY_FIXTURE_ALBUM_URL,
        album: getDiscoveryFixtureHtml('album'),
        browse: getDiscoveryFixtureHtml('browse'),
        audio: getDiscoveryFixtureWave().toString('base64'),
    };

    await electronApp.evaluate(async ({ session }, pages) => {
        const discoverySession = session.fromPartition('persist:bandcamp-account');
        await discoverySession.protocol.handle('https', (request) => {
            const url = new URL(request.url);
            if (url.hostname === 't4.bcbits.com') {
                return new Response(Buffer.from(pages.audio, 'base64'), {
                    headers: { 'Content-Type': 'audio/wav', 'Access-Control-Allow-Origin': '*' },
                });
            }
            return new Response(url.pathname.startsWith('/album/') ? pages.album : pages.browse, {
                headers: { 'Content-Type': 'text/html; charset=utf-8' },
            });
        });
    }, fixture);
}

async function openDiscoveryAlbum(electronApp: ElectronApplication, window: Page): Promise<{ contentsId: number }> {
    await window.getByRole('button', { name: 'Browse Bandcamp without signing in' }).click();
    await expect(window.getByRole('heading', { name: 'Discover' })).toBeVisible();
    await window.evaluate(() => window.electron.discovery.createBrowser());
    await window.evaluate(async (url) => window.electron.discovery.navigate(url), DISCOVERY_FIXTURE_ALBUM_URL);
    const contentsId = await electronApp.evaluate(({ BrowserWindow }) => {
        const contents = BrowserWindow.getAllWindows()[0]?.contentView.children[0]?.webContents;
        if (!contents) throw new Error('Discovery WebContents is not attached');
        return contents.id;
    });
    await expect.poll(() => executeInDiscoveryView(electronApp, contentsId, 'Boolean(window.__betaPlayerDiscoveryMedia)')).toBe(true);
    return { contentsId };
}

async function executeInDiscoveryView(electronApp: ElectronApplication, contentsId: number, script: string): Promise<any> {
    return electronApp.evaluate(async ({ webContents }, args) => {
        const contents = webContents.fromId(args.contentsId);
        if (!contents) throw new Error('Discovery WebContents is unavailable');
        return contents.executeJavaScript(args.script, true);
    }, { contentsId, script });
}

async function setDiscoveryAudible(electronApp: ElectronApplication, contentsId: number, audible: boolean): Promise<void> {
    await electronApp.evaluate(({ webContents }, options) => {
        const contents = webContents.fromId(options.contentsId);
        if (!contents) throw new Error('Discovery WebContents is unavailable');
        contents.isCurrentlyAudible = () => options.audible;
    }, { contentsId, audible });
}

async function emitDiscoveryAudible(electronApp: ElectronApplication, contentsId: number, audible: boolean): Promise<void> {
    await electronApp.evaluate(({ webContents }, options) => {
        const contents = webContents.fromId(options.contentsId);
        if (!contents) throw new Error('Discovery WebContents is unavailable');
        contents.emit('audio-state-changed', { audible: options.audible });
    }, { contentsId, audible });
}

async function recordPreviewEvents(window: Page): Promise<void> {
    await window.evaluate(() => {
        const target = window as PreviewWindow;
        target.__discoveryPreviewEvents = [];
        window.electron.discovery.onPreviewAudio((event) => target.__discoveryPreviewEvents?.push(event));
    });
}

async function getPreviewEvents(window: Page): Promise<PreviewEvent[]> {
    return window.evaluate(() => (window as PreviewWindow).__discoveryPreviewEvents ?? []);
}

async function getPlayerState(window: Page) {
    return window.evaluate(() => window.electron.player.getState());
}

async function getDiscoveryBrowserUrl(electronApp: ElectronApplication): Promise<string> {
    return electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.contentView.children[0]?.webContents.getURL() ?? '');
}

test.describe('Bandcamp Discovery preview coordination', () => {
    test('keeps player intent through preview mute, external browsing, stop, and a fresh episode', async ({ electronApp, window }) => {
        await installPreviewFixture(electronApp);
        const { contentsId } = await openDiscoveryAlbum(electronApp, window);
        await recordPreviewEvents(window);

        const playerTrack: Track = {
            ...discoveryFixtureAlbum.tracks[0],
            id: 'preview-player-track',
            title: 'Beta Player fixture track',
            streamUrl: `data:audio/wav;base64,${getDiscoveryFixtureWave().toString('base64')}`,
        };
        await window.evaluate(async (track) => window.electron.player.play(track), playerTrack);
        await expect.poll(async () => (await getPlayerState(window)).isPlaying).toBe(true);
        const queueBefore = (await getPlayerState(window)).queue;

        await setDiscoveryAudible(electronApp, contentsId, true);
        const startPreview = `(() => {
            const audio = document.querySelector('audio[aria-label="Preview"]');
            return audio ? audio.play().then(() => true, () => false) : false;
        })()`;
        await expect(executeInDiscoveryView(electronApp, contentsId, startPreview)).resolves.toBe(true);
        await emitDiscoveryAudible(electronApp, contentsId, true);
        await expect.poll(async () => (await getPreviewEvents(window)).filter((event) => event.outcome === 'unconfirmed').length, { timeout: 10_000 }).toBe(1);
        await expect(window.getByRole('button', { name: 'Stop Preview' })).toBeVisible();

        const firstPause = await getPlayerState(window);
        expect(firstPause).toMatchObject({ isPlaying: false, currentTrack: { id: playerTrack.id }, queue: queueBefore });

        await window.evaluate(async () => window.electron.player.play());
        await expect.poll(async () => (await getPlayerState(window)).isPlaying).toBe(true);
        const transientPreviewEvents = `(() => {
            const audio = document.querySelector('audio[aria-label="Preview"]');
            if (!audio) return false;
            audio.muted = true;
            audio.dispatchEvent(new Event('waiting'));
            setTimeout(() => {
                audio.muted = false;
                audio.dispatchEvent(new Event('playing'));
            }, 150);
            return true;
        })()`;
        await expect(executeInDiscoveryView(electronApp, contentsId, transientPreviewEvents)).resolves.toBe(true);

        await electronApp.evaluate(({ shell }) => {
            const target = globalThis as typeof globalThis & { __discoveryExternalUrls?: string[] };
            target.__discoveryExternalUrls = [];
            shell.openExternal = async (url: string) => {
                target.__discoveryExternalUrls?.push(url);
            };
        });
        await window.getByRole('button', { name: 'Open current page in browser' }).click();
        await expect.poll(() => electronApp.evaluate(() =>
            (globalThis as typeof globalThis & { __discoveryExternalUrls?: string[] }).__discoveryExternalUrls ?? [],
        )).toContain(DISCOVERY_FIXTURE_ALBUM_URL);
        await expect.poll(async () => (await getPlayerState(window)).isPlaying).toBe(true);
        await expect.poll(async () => (await getPreviewEvents(window)).filter((event) => event.outcome === 'unconfirmed').length).toBe(1);

        await setDiscoveryAudible(electronApp, contentsId, false);
        await window.getByRole('button', { name: 'Stop Preview' }).click();
        await expect.poll(() => executeInDiscoveryView(electronApp, contentsId, `document.querySelector('audio[aria-label="Preview"]').paused`)).toBe(true);
        await expect.poll(async () => (await getPlayerState(window)).isPlaying).toBe(true);

        await setDiscoveryAudible(electronApp, contentsId, true);
        await expect(executeInDiscoveryView(electronApp, contentsId, startPreview)).resolves.toBe(true);
        await expect.poll(async () => (await getPreviewEvents(window)).filter((event) => event.outcome === 'unconfirmed').length, { timeout: 10_000 }).toBe(2);
        await expect.poll(async () => (await getPlayerState(window)).isPlaying).toBe(false);

        await setDiscoveryAudible(electronApp, contentsId, false);
        await window.getByRole('button', { name: 'Stop Preview' }).click();
        await expect.poll(async () => (await getPlayerState(window)).isPlaying).toBe(false);
    });

    test('rearms the same Bandcamp media after a verified pause boundary', async ({ electronApp, window }) => {
        await installPreviewFixture(electronApp);
        const { contentsId } = await openDiscoveryAlbum(electronApp, window);
        await recordPreviewEvents(window);

        const playerTrack: Track = {
            ...discoveryFixtureAlbum.tracks[0],
            id: 'preview-pause-boundary-track',
            title: 'Preview pause boundary player track',
            streamUrl: `data:audio/wav;base64,${getDiscoveryFixtureWave().toString('base64')}`,
        };
        await window.evaluate(async (track) => window.electron.player.play(track), playerTrack);
        await expect.poll(async () => (await getPlayerState(window)).isPlaying).toBe(true);

        const startPreview = `(() => {
            const audio = document.querySelector('audio[aria-label="Preview"]');
            return audio ? audio.play().then(() => true, () => false) : false;
        })()`;
        const previewOutcomes = async () => (await getPreviewEvents(window)).filter((event) => event.outcome !== undefined);

        await setDiscoveryAudible(electronApp, contentsId, true);
        await expect(executeInDiscoveryView(electronApp, contentsId, startPreview)).resolves.toBe(true);
        await emitDiscoveryAudible(electronApp, contentsId, true);
        await expect.poll(async () => (await previewOutcomes()).length, { timeout: 10_000 }).toBe(1);
        await expect.poll(async () => (await getPlayerState(window)).isPlaying).toBe(false);

        const firstEpisodeId = (await previewOutcomes())[0].episodeId;
        expect(firstEpisodeId).toBeTruthy();
        await expect(executeInDiscoveryView(electronApp, contentsId, `(() => {
            const audio = document.querySelector('audio[aria-label="Preview"]');
            if (!audio) return false;
            audio.pause();
            return audio.paused;
        })()`)).resolves.toBe(true);
        await setDiscoveryAudible(electronApp, contentsId, false);
        await emitDiscoveryAudible(electronApp, contentsId, false);
        await expect.poll(async () => (await getPreviewEvents(window)).some((event) => event.ended && event.episodeId === firstEpisodeId)).toBe(true);

        await window.evaluate(async () => window.electron.player.play());
        await expect.poll(async () => (await getPlayerState(window)).isPlaying).toBe(true);
        await setDiscoveryAudible(electronApp, contentsId, true);
        await expect(executeInDiscoveryView(electronApp, contentsId, startPreview)).resolves.toBe(true);
        await emitDiscoveryAudible(electronApp, contentsId, true);
        await expect.poll(async () => (await previewOutcomes()).length, { timeout: 10_000 }).toBe(2);
        await expect.poll(async () => (await getPlayerState(window)).isPlaying).toBe(false);
        const episodes = await previewOutcomes();
        expect(episodes[1].episodeId).not.toBe(firstEpisodeId);
    });

    test('does not qualify a silent introduction just because unrelated media is audible', async ({ electronApp, window }) => {
        await installPreviewFixture(electronApp);
        const { contentsId } = await openDiscoveryAlbum(electronApp, window);
        await recordPreviewEvents(window);
        await setDiscoveryAudible(electronApp, contentsId, true);

        const startSilentAndUnrelatedMedia = ` (async () => {
            const silent = document.querySelector('audio[aria-label="Silent introduction"]');
            const unrelated = document.querySelector('audio[aria-label="Unrelated media"]');
            if (!silent || !unrelated) return false;
            const waitForPlayable = (audio) => new Promise((resolve) => {
                if (audio.readyState >= 2) { resolve(true); return; }
                audio.addEventListener('canplay', () => resolve(true), { once: true });
                audio.load();
            });
            await Promise.all([waitForPlayable(silent), waitForPlayable(unrelated)]);
            unrelated.currentTime = 1.5;
            const results = await Promise.all([
                silent.play().then(() => true, () => false),
                unrelated.play().then(() => true, () => false),
            ]);
            return results.every(Boolean);
        })()`;
        await expect(executeInDiscoveryView(electronApp, contentsId, startSilentAndUnrelatedMedia)).resolves.toBe(true);
        await emitDiscoveryAudible(electronApp, contentsId, true);

        await window.waitForTimeout(600);
        const evidence = await executeInDiscoveryView(electronApp, contentsId, `(() => {
            const silent = document.querySelector('audio[aria-label="Silent introduction"]');
            const unrelated = document.querySelector('audio[aria-label="Unrelated media"]');
            return { silentTime: silent?.currentTime ?? 0, unrelatedTime: unrelated?.currentTime ?? 0 };
        })()`);
        expect(evidence.silentTime).toBeGreaterThan(0.1);
        expect(evidence.silentTime).toBeLessThan(1);
        expect(evidence.unrelatedTime).toBeGreaterThan(1.5);
        expect((await getPreviewEvents(window)).some((event) => event.audible)).toBe(false);
    });

    test('closes the playback view and reopens saved results when Stop Preview cannot be confirmed', async ({ electronApp, window }) => {
        await installPreviewFixture(electronApp);
        const { contentsId } = await openDiscoveryAlbum(electronApp, window);
        await recordPreviewEvents(window);

        const playerTrack: Track = {
            ...discoveryFixtureAlbum.tracks[0],
            id: 'preview-stop-failure-track',
            title: 'Preview stop failure player track',
            streamUrl: `data:audio/wav;base64,${getDiscoveryFixtureWave().toString('base64')}`,
        };
        await window.evaluate(async (track) => window.electron.player.play(track), playerTrack);
        await expect.poll(async () => (await getPlayerState(window)).isPlaying).toBe(true);

        await setDiscoveryAudible(electronApp, contentsId, true);
        const startPreview = `(() => {
            const audio = document.querySelector('audio[aria-label="Preview"]');
            return audio ? audio.play().then(() => true, () => false) : false;
        })()`;
        await expect(executeInDiscoveryView(electronApp, contentsId, startPreview)).resolves.toBe(true);
        await emitDiscoveryAudible(electronApp, contentsId, true);
        await expect.poll(async () => (await getPreviewEvents(window)).some((event) => event.outcome === 'unconfirmed'), { timeout: 10_000 }).toBe(true);
        await expect(window.getByRole('button', { name: 'Stop Preview' })).toBeVisible();

        await expect(executeInDiscoveryView(electronApp, contentsId, `(() => {
            HTMLMediaElement.prototype.pause = function () {};
            return true;
        })()`)).resolves.toBe(true);
        await window.getByRole('button', { name: 'Stop Preview' }).click();

        await expect.poll(() => getDiscoveryBrowserUrl(electronApp)).toBe('https://bandcamp.com/discover');
        await expect(window.getByText(/playback view was closed and results reopened/i)).toBeVisible();
        const currentId = await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.contentView.children[0]?.webContents.id);
        expect(currentId).not.toBe(contentsId);
        expect(await getPlayerState(window)).toMatchObject({ isPlaying: false, currentTrack: { id: playerTrack.id } });
    });
});
