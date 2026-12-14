import { session, type Cookie, type CookiesSetDetails, type Session } from 'electron';

export const BANDCAMP_ACCOUNT_PARTITION = 'persist:bandcamp-account';

let bandcampSessionConfigured = false;

function getBandcampCookieDomain(cookie: Cookie): string | null {
    const domain = cookie.domain?.replace(/^\./u, '').toLowerCase();
    if (!domain || (domain !== 'bandcamp.com' && !domain.endsWith('.bandcamp.com'))) return null;
    return domain;
}

function getCookieKey(cookie: Cookie): string {
    const domain = getBandcampCookieDomain(cookie);
    return `${domain}|${cookie.hostOnly === true ? 'host' : 'domain'}|${cookie.path ?? '/'}|${cookie.name}`;
}

function getCookieUrl(cookie: Cookie): string {
    const domain = getBandcampCookieDomain(cookie) ?? 'bandcamp.com';
    const cookiePath = cookie.path?.startsWith('/') ? cookie.path : '/';
    return `https://${domain}${cookiePath}`;
}

function toCookieDetails(cookie: Cookie): CookiesSetDetails {
    const domain = getBandcampCookieDomain(cookie);
    if (!domain) throw new Error('Refusing to transfer a cookie outside Bandcamp.');

    return {
        url: getCookieUrl(cookie),
        name: cookie.name,
        value: cookie.value,
        path: cookie.path ?? '/',
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        sameSite: cookie.sameSite,
        ...(cookie.expirationDate === undefined ? {} : { expirationDate: cookie.expirationDate }),
        ...(cookie.hostOnly === true ? {} : { domain: cookie.domain ?? domain }),
    };
}

export function getBandcampAccountSession(): Session {
    const bandcampSession = session.fromPartition(BANDCAMP_ACCOUNT_PARTITION);
    if (!bandcampSessionConfigured) {
        bandcampSessionConfigured = true;
        bandcampSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
        bandcampSession.setPermissionCheckHandler(() => false);
        bandcampSession.on('will-download', (_event, downloadItem) => downloadItem.cancel());
    }
    return bandcampSession;
}

export async function migrateBandcampCookies(
    sourceSession: Session,
    accountSession: Session,
): Promise<{ copiedCount: number; sourceCleanupIncomplete: boolean }> {
    if (sourceSession === accountSession) return { copiedCount: 0, sourceCleanupIncomplete: false };

    const sourceCookies = (await sourceSession.cookies.get({ domain: 'bandcamp.com' }))
        .filter((cookie) => getBandcampCookieDomain(cookie) !== null);
    if (sourceCookies.length === 0) return { copiedCount: 0, sourceCleanupIncomplete: false };

    const accountCookies = (await accountSession.cookies.get({ domain: 'bandcamp.com' }))
        .filter((cookie) => getBandcampCookieDomain(cookie) !== null);
    if (accountCookies.some((cookie) => cookie.name === 'identity' || cookie.name === 'session')) {
        return { copiedCount: 0, sourceCleanupIncomplete: false };
    }

    for (const cookie of sourceCookies) await accountSession.cookies.set(toCookieDetails(cookie));

    const migratedCookies = (await accountSession.cookies.get({ domain: 'bandcamp.com' }))
        .filter((cookie) => getBandcampCookieDomain(cookie) !== null);
    const allCookiesVerified = sourceCookies.every((sourceCookie) => migratedCookies.some((migratedCookie) => (
        getCookieKey(migratedCookie) === getCookieKey(sourceCookie) && migratedCookie.value === sourceCookie.value
    )));
    if (!allCookiesVerified) throw new Error('Bandcamp session cookie migration did not verify.');

    let sourceCleanupIncomplete = false;
    for (const cookie of sourceCookies) {
        try {
            await sourceSession.cookies.remove(getCookieUrl(cookie), cookie.name);
        } catch {
            sourceCleanupIncomplete = true;
        }
    }

    return { copiedCount: sourceCookies.length, sourceCleanupIncomplete };
}
