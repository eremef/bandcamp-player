import type { ElectronApplication } from '@playwright/test';
import { expect, test } from './fixtures';
import { DISCOVERY_FIXTURE_ALBUM_URL, DISCOVERY_FIXTURE_RESULTS_URL, getDiscoveryFixtureHtml } from './fixtures/discovery';

const getBrowserUrl = (electronApp: ElectronApplication) => electronApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.contentView.children[0]?.webContents.getURL() ?? '',
);

test.describe('Bandcamp Discovery browser', () => {
    test('lets a guest search and browse without signing in', async ({ electronApp, window }) => {
        const fixture = {
            search: getDiscoveryFixtureHtml('search'),
            browse: getDiscoveryFixtureHtml('browse'),
            album: getDiscoveryFixtureHtml('album'),
            empty: getDiscoveryFixtureHtml('empty'),
        };
        await electronApp.evaluate(async ({ session }, pages) => {
            const discoverySession = session.fromPartition('persist:bandcamp-account');
            await discoverySession.protocol.handle('https', (request) => {
                const url = new URL(request.url);
                const page = url.pathname.startsWith('/album/') ? 'album'
                    : url.pathname === '/discover' ? 'browse'
                    : url.pathname === '/search' && url.searchParams.get('q') === 'no match' ? 'empty'
                    : 'search';
                const contents = pages[page];
                return new Response(contents, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
            });
        }, fixture);

        await window.getByRole('button', { name: 'Browse Bandcamp without signing in' }).click();
        await expect(window.getByRole('heading', { name: 'Discover' })).toBeVisible();
        console.log('Discovery renderer rect:', await window.evaluate(() => {
            const rect = document.querySelector('[aria-label="Bandcamp results"]')?.getBoundingClientRect();
            return rect && { x: rect.x, y: rect.y, width: rect.width, height: rect.height, innerHeight, outerHeight };
        }));
        console.log('Discovery native view bounds:', await electronApp.evaluate(({ BrowserWindow }) => {
            const child = BrowserWindow.getAllWindows()[0]?.contentView.children[0];
            return child?.getBounds();
        }));
        await electronApp.evaluate(({ BrowserWindow }) => {
            const contents = BrowserWindow.getAllWindows()[0]?.contentView.children[0]?.webContents;
            const navigationLog: string[] = [];
            (globalThis as typeof globalThis & { __discoveryNavigationLog?: string[] }).__discoveryNavigationLog = navigationLog;
            contents?.on('will-navigate', (_event, url) => navigationLog.push(`will:${url}`));
            contents?.on('did-navigate', (_event, url) => navigationLog.push(`did:${url}`));
        });
        const query = 'Radiohead In Rainbows';
        const searchbox = window.getByRole('searchbox', { name: 'Search Bandcamp' });
        await searchbox.click();
        await searchbox.pressSequentially(query, { delay: 24 });
        await expect(searchbox).toHaveValue(query);
        await searchbox.press('Enter');
        console.log('Discovery WebContents after search:', await electronApp.evaluate(({ webContents }) =>
            webContents.getAllWebContents().map((contents) => ({ id: contents.id, type: contents.getType(), url: contents.getURL() })),
        ));
        console.log('Discovery navigation events:', await electronApp.evaluate(() =>
            (globalThis as typeof globalThis & { __discoveryNavigationLog?: string[] }).__discoveryNavigationLog,
        ));
        console.log('Discovery searchbox after submit:', await searchbox.inputValue());

        const searchUrl = 'https://bandcamp.com/search?q=Radiohead%20In%20Rainbows';
        await expect.poll(async () => electronApp.evaluate(({ webContents }, expectedUrl) => {
            const currentUrl = webContents.getAllWebContents().find((contents) => contents.getURL().startsWith('https://bandcamp.com/search'))?.getURL() ?? '';
            return currentUrl === expectedUrl ? currentUrl : '';
        }, searchUrl,
        )).toBe(searchUrl);

        await window.getByRole('button', { name: 'Albums' }).click();
        const albumsUrl = `${searchUrl}&item_type=a`;
        await expect.poll(async () => electronApp.evaluate(({ webContents }) =>
            webContents.getAllWebContents().find((contents) => contents.getURL().startsWith('https://bandcamp.com/search'))?.getURL() ?? '',
        )).toBe(albumsUrl);

        await electronApp.evaluate(async ({ webContents }) => {
            const contents = webContents.getAllWebContents().find((candidate) => candidate.getURL().startsWith('https://bandcamp.com/search'));
            await contents?.executeJavaScript("[...document.querySelectorAll('a')].find((link) => link.href.includes('/album/'))?.click()");
        });
        await expect.poll(() => getBrowserUrl(electronApp)).toBe(DISCOVERY_FIXTURE_ALBUM_URL);

        await searchbox.press('Control+A');
        await searchbox.press('Backspace');
        await searchbox.pressSequentially('   ', { delay: 24 });
        await expect(searchbox).toHaveValue('   ');
        const currentUrlBeforeEmptySearch = await getBrowserUrl(electronApp);
        await window.getByRole('button', { name: 'Search', exact: true }).click();
        await expect.poll(() => getBrowserUrl(electronApp)).toBe(currentUrlBeforeEmptySearch);

        await window.getByRole('button', { name: 'Browse', exact: true }).click();
        await expect.poll(async () => electronApp.evaluate(({ webContents }) =>
            webContents.getAllWebContents().find((contents) => contents.getURL().startsWith('https://bandcamp.com/discover'))?.getURL() ?? '',
        )).toBe(DISCOVERY_FIXTURE_RESULTS_URL.replace('/ambient+drone', ''));
    });
});
