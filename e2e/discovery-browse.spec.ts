import { expect, test } from './fixtures';
import { getDiscoveryFixtureHtml } from './fixtures/discovery';

test.describe('Bandcamp Discovery browse', () => {
    test('opens public Discover, tracks same-document filters, and shows empty content', async ({ electronApp, window }) => {
        const browseHtml = getDiscoveryFixtureHtml('browse').replace(
            '</main>',
            `<nav>
                <button id="ambient-filter" type="button">Ambient and drone</button>
                <button id="empty-filter" type="button">No matching releases</button>
            </nav>
            <script>
                document.getElementById('ambient-filter').addEventListener('click', () => {
                    history.pushState({}, '', '/discover/ambient+drone');
                });
                document.getElementById('empty-filter').addEventListener('click', () => {
                    history.pushState({}, '', '/discover/ambient+drone?filter=none');
                    document.querySelector('main').innerHTML = '<h1>No results</h1>';
                });
            </script></main>`,
        );

        await electronApp.evaluate(async ({ session }, page) => {
            const discoverySession = session.fromPartition('persist:bandcamp-account');
            await discoverySession.protocol.handle('https', () => new Response(page, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
        }, browseHtml);

        await window.getByRole('button', { name: 'Browse Bandcamp without signing in' }).click();
        await expect(window.getByRole('heading', { name: 'Discover' })).toBeVisible();

        const getBrowserUrl = () => electronApp.evaluate(({ webContents }) =>
            webContents.getAllWebContents().find((contents) => contents.getURL().startsWith('https://bandcamp.com/discover'))?.getURL() ?? '',
        );
        const getBrowserBody = () => electronApp.evaluate(async ({ webContents }) => {
            const contents = webContents.getAllWebContents().find((candidate) => candidate.getURL().startsWith('https://bandcamp.com/discover'));
            return await contents?.executeJavaScript('document.body.innerText') ?? '';
        });

        await expect.poll(getBrowserUrl).toBe('https://bandcamp.com/discover');
        await expect.poll(getBrowserBody).toContain('Ambient and drone');

        await electronApp.evaluate(async ({ webContents }) => {
            const contents = webContents.getAllWebContents().find((candidate) => candidate.getURL() === 'https://bandcamp.com/discover');
            const navigationEvents: string[] = [];
            (globalThis as typeof globalThis & { __discoveryBrowseEvents?: string[] }).__discoveryBrowseEvents = navigationEvents;
            contents?.on('did-navigate', (_event, url) => navigationEvents.push(`full:${url}`));
            contents?.on('did-navigate-in-page', (_event, url) => navigationEvents.push(`same:${url}`));
            await contents?.executeJavaScript("document.getElementById('ambient-filter')?.click()");
        });

        const filteredUrl = 'https://bandcamp.com/discover/ambient+drone';
        await expect.poll(getBrowserUrl).toBe(filteredUrl);
        await expect.poll(async () => electronApp.evaluate(() =>
            (globalThis as typeof globalThis & { __discoveryBrowseEvents?: string[] }).__discoveryBrowseEvents ?? [],
        )).toContain(`same:${filteredUrl}`);
        const navigationEvents = await electronApp.evaluate(() =>
            (globalThis as typeof globalThis & { __discoveryBrowseEvents?: string[] }).__discoveryBrowseEvents ?? [],
        );
        expect(navigationEvents).not.toContain(`full:${filteredUrl}`);

        await electronApp.evaluate(async ({ webContents }) => {
            const contents = webContents.getAllWebContents().find((candidate) => candidate.getURL() === 'https://bandcamp.com/discover/ambient+drone');
            await contents?.executeJavaScript("document.getElementById('empty-filter')?.click()");
        });

        const emptyResultsUrl = `${filteredUrl}?filter=none`;
        await expect.poll(getBrowserUrl).toBe(emptyResultsUrl);
        await expect.poll(getBrowserBody).toContain('No results');
        await expect(window.getByRole('alert')).toHaveCount(0);
    });
});
