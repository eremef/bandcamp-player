import { expect, test } from './fixtures';
import { getDiscoveryFixtureHtml } from './fixtures/discovery';

test.describe('Bandcamp Discovery search', () => {
    test('lets guests search, revise no matches, and see a separate browser failure', async ({ electronApp, window }) => {
        const fixture = {
            search: getDiscoveryFixtureHtml('search'),
            browse: getDiscoveryFixtureHtml('browse'),
            empty: getDiscoveryFixtureHtml('empty'),
        };

        await electronApp.evaluate(async ({ session }, pages) => {
            const discoverySession = session.fromPartition('persist:bandcamp-account');
            let failureInjected = false;
            await discoverySession.protocol.handle('https', (request) => {
                const url = new URL(request.url);
                if (!failureInjected && url.pathname === '/search' && url.searchParams.get('q') === 'fixture failure') {
                    failureInjected = true;
                    throw new Error('Discovery fixture failed to load');
                }

                const contents = url.pathname === '/search' && url.searchParams.get('q') === 'no match'
                    ? pages.empty
                    : url.pathname === '/discover' || url.pathname === '/discover/'
                        ? pages.browse
                        : pages.search;
                return new Response(contents, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
            });
        }, fixture);

        await window.getByRole('button', { name: 'Browse Bandcamp without signing in' }).click();
        await expect(window.getByRole('heading', { name: 'Discover' })).toBeVisible();

        const searchbox = window.getByRole('searchbox', { name: 'Search Bandcamp' });
        const getSearchUrl = () => electronApp.evaluate(({ webContents }) =>
            webContents.getAllWebContents().find((contents) => contents.getURL().startsWith('https://bandcamp.com/search'))?.getURL() ?? '',
        );
        const getSearchBody = () => electronApp.evaluate(async ({ webContents }) => {
            const contents = webContents.getAllWebContents().find((candidate) => candidate.getURL().startsWith('https://bandcamp.com/search'));
            return await contents?.executeJavaScript('document.body.innerText') ?? '';
        });

        await searchbox.fill('Signal Path');
        await searchbox.press('Enter');
        await expect.poll(getSearchUrl).toBe('https://bandcamp.com/search?q=Signal%20Path');
        await expect.poll(getSearchBody).toContain('Search Bandcamp');

        await window.getByRole('button', { name: 'Albums', exact: true }).click();
        await expect.poll(getSearchUrl).toBe('https://bandcamp.com/search?q=Signal%20Path&item_type=a');

        await searchbox.fill('no match');
        await searchbox.press('Enter');
        await expect.poll(getSearchUrl).toBe('https://bandcamp.com/search?q=no%20match');
        await expect.poll(getSearchBody).toContain('No results');
        await expect(window.getByRole('alert')).toHaveCount(0);

        await searchbox.fill('Fixture Artist');
        await searchbox.press('Enter');
        await expect.poll(getSearchUrl).toBe('https://bandcamp.com/search?q=Fixture%20Artist');
        await expect.poll(getSearchBody).toContain('Search Bandcamp');
        await expect(window.getByRole('alert')).toHaveCount(0);

        await searchbox.fill('fixture failure');
        await searchbox.press('Enter');
        const failureAlert = window.getByRole('alert');
        await expect(failureAlert).toBeVisible();
        await expect(failureAlert).toContainText('Bandcamp could not load this page');
        await expect(failureAlert).not.toContainText('https://bandcamp.com/search?q=fixture%20failure');
        await expect.poll(getSearchBody).not.toContain('No results');
        await failureAlert.getByRole('button', { name: 'Retry' }).click();
        await expect.poll(getSearchBody).toContain('Search Bandcamp');
        await expect(window.getByRole('alert')).toHaveCount(0);
    });
});
