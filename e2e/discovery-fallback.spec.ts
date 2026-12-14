import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { getDiscoveryFixtureHtml } from './fixtures/discovery';

const DISCOVERY_URL = 'https://bandcamp.com/discover';

async function installFallbackFixtures(electronApp: ElectronApplication): Promise<void> {
    const pages = {
        browse: getDiscoveryFixtureHtml('browse'),
        search: getDiscoveryFixtureHtml('search'),
    };

    await electronApp.evaluate(async ({ session }, fixture) => {
        const discoverySession = session.fromPartition('persist:bandcamp-account');
        await discoverySession.protocol.handle('https', (request) => {
            const url = new URL(request.url);
            const page = url.pathname === '/search' ? 'search' : 'browse';
            return new Response(fixture.pages[page], { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        });

        const state = globalThis as typeof globalThis & {
            __discoveryFallbackUrls?: string[];
        };
        state.__discoveryFallbackUrls = [];
    }, {
        pages,
    });

    await electronApp.evaluate(({ shell }) => {
        const state = globalThis as typeof globalThis & { __discoveryFallbackUrls?: string[] };
        shell.openExternal = async (url: string) => {
            state.__discoveryFallbackUrls?.push(url);
        };
    });
}

async function getBrowserUrl(electronApp: ElectronApplication): Promise<string> {
    return electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.contentView.children[0]?.webContents.getURL() ?? '');
}

async function openGuestDiscover(window: Page, electronApp: ElectronApplication): Promise<void> {
    await window.getByRole('button', { name: 'Browse Bandcamp without signing in' }).click();
    await expect(window.getByRole('heading', { name: 'Discover' })).toBeVisible();
    await expect.poll(() => getBrowserUrl(electronApp)).toBe(DISCOVERY_URL);
}

async function getFallbackUrls(electronApp: ElectronApplication): Promise<string[]> {
    return electronApp.evaluate(() => (globalThis as typeof globalThis & { __discoveryFallbackUrls?: string[] }).__discoveryFallbackUrls ?? []);
}

test.describe('Bandcamp Discovery fallback', () => {
    test('opens only the current vetted results address after an unsupported navigation', async ({ electronApp, window }) => {
        await installFallbackFixtures(electronApp);
        await openGuestDiscover(window, electronApp);

        const searchbox = window.getByRole('searchbox', { name: 'Search Bandcamp' });
        await searchbox.fill('safe fallback');
        await searchbox.press('Enter');
        const safeResultsUrl = 'https://bandcamp.com/search?q=safe%20fallback';
        await expect.poll(() => getBrowserUrl(electronApp)).toBe(safeResultsUrl);

        await window.getByRole('button', { name: 'Open current page in browser' }).click();
        await expect.poll(() => getFallbackUrls(electronApp)).toContain(safeResultsUrl);

        await electronApp.evaluate(async ({ BrowserWindow }) => {
            const contents = BrowserWindow.getAllWindows()[0]?.contentView.children[0]?.webContents;
            await contents?.executeJavaScript("window.location.href = 'https://outside.example/album/blocked'", true);
        });
        const failure = window.getByRole('alert');
        await expect(failure).toContainText('outside Bandcamp');
        await expect.poll(() => getBrowserUrl(electronApp)).toBe(safeResultsUrl);

        await failure.getByRole('button', { name: 'Open in browser' }).click();
        await expect.poll(() => getFallbackUrls(electronApp)).toEqual([safeResultsUrl, safeResultsUrl]);
        expect(await getBrowserUrl(electronApp)).toBe(safeResultsUrl);
    });

});
