import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { DISCOVERY_FIXTURE_RESULTS_URL, getDiscoveryFixtureHtml } from './fixtures/discovery';

const DISCOVERY_URL = 'https://bandcamp.com/discover';

async function installDiscoveryFixtures(electronApp: ElectronApplication) {
    const pages = {
        browse: getDiscoveryFixtureHtml('browse'),
        search: getDiscoveryFixtureHtml('search'),
        artist: getDiscoveryFixtureHtml('artist'),
        album: getDiscoveryFixtureHtml('album'),
    };

    await electronApp.evaluate(async ({ session }, fixture) => {
        const accountSession = session.fromPartition('persist:bandcamp-account');
        await accountSession.protocol.handle('https', (request) => {
            const pathname = new URL(request.url).pathname;
            const page = pathname.startsWith('/album/') ? 'album'
                : pathname === '/music' ? 'artist'
                    : pathname === '/search' ? 'search'
                        : 'browse';
            return new Response(fixture.pages[page], { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        });
    }, {
        pages,
    });
}

async function getBrowserUrl(electronApp: ElectronApplication): Promise<string> {
    return electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.contentView.children[0]?.webContents.getURL() ?? '');
}

async function clickBrowserLink(electronApp: ElectronApplication, hrefPart: string) {
    await electronApp.evaluate(async ({ BrowserWindow }, part) => {
        const contents = BrowserWindow.getAllWindows()[0]?.contentView.children[0]?.webContents;
        const script = `(() => {
            const anchor = [...document.querySelectorAll('a[href]')].find((item) => item.href.includes(${JSON.stringify(part)}));
            if (!anchor) throw new Error('Discovery fixture link not found: ' + ${JSON.stringify(part)});
            anchor.click();
            return true;
        })()`;
        await contents?.executeJavaScript(script, true);
    }, hrefPart);
}

async function openBrowseResults(electronApp: ElectronApplication, window: Page) {
    await installDiscoveryFixtures(electronApp);
    await window.getByRole('button', { name: 'Browse Bandcamp without signing in' }).click();
    await expect.poll(() => getBrowserUrl(electronApp)).toBe(DISCOVERY_URL);
    await clickBrowserLink(electronApp, '/discover/ambient+drone');
    await expect.poll(() => getBrowserUrl(electronApp)).toBe(DISCOVERY_FIXTURE_RESULTS_URL);
}

test.describe('Bandcamp Discovery browser recovery', () => {
    test('offers saved-address recovery with a position-loss notice after browser process loss', async ({ electronApp, window }) => {
        await openBrowseResults(electronApp, window);

        await electronApp.evaluate(({ BrowserWindow }) => {
            const contents = BrowserWindow.getAllWindows()[0]?.contentView.children[0]?.webContents;
            contents?.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
        });

        await expect(window.getByRole('alert')).toContainText('scroll position may be lost');
        const recover = window.getByRole('button', { name: /reopen last results/i });
        await expect(recover).toBeVisible();
        await recover.click();
        await expect.poll(() => getBrowserUrl(electronApp)).toBe(DISCOVERY_FIXTURE_RESULTS_URL);
        await expect(window.getByText(/scroll position may be lost/i)).toBeVisible();
    });
});
