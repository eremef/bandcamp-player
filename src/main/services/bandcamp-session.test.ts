import type { Cookie, CookiesSetDetails, Session } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { migrateBandcampCookies } from './bandcamp-session';

function normalizedDomain(cookie: Cookie): string {
    return cookie.domain?.replace(/^\./u, '').toLowerCase() ?? '';
}

function cookieKey(cookie: Cookie): string {
    return `${normalizedDomain(cookie)}|${cookie.hostOnly === true ? 'host' : 'domain'}|${cookie.path ?? '/'}|${cookie.name}`;
}

function createCookieSession(initialCookies: Cookie[] = []) {
    let jar = [...initialCookies];
    const get = vi.fn(async () => [...jar]);
    const set = vi.fn(async (details: CookiesSetDetails) => {
        const url = new URL(details.url);
        const cookie: Cookie = {
            name: details.name ?? '',
            value: details.value ?? '',
            domain: details.domain ?? url.hostname,
            hostOnly: details.domain === undefined,
            path: details.path ?? '/',
            secure: details.secure ?? false,
            httpOnly: details.httpOnly ?? false,
            sameSite: details.sameSite ?? 'lax',
            ...(details.expirationDate === undefined ? {} : { expirationDate: details.expirationDate }),
        };
        const existingIndex = jar.findIndex((entry) => cookieKey(entry) === cookieKey(cookie));
        if (existingIndex < 0) jar.push(cookie);
        else jar[existingIndex] = cookie;
    });
    const remove = vi.fn(async (url: string, name: string) => {
        const parsedUrl = new URL(url);
        jar = jar.filter((cookie) => (
            cookie.name !== name || cookie.path !== parsedUrl.pathname || normalizedDomain(cookie) !== parsedUrl.hostname
        ));
    });

    return {
        session: { cookies: { get, set, remove } } as unknown as Session,
        cookies: () => [...jar],
        get,
        set,
        remove,
    };
}

describe('Bandcamp account session', () => {
    it('moves only Bandcamp cookies and preserves their security attributes before clearing the old session', async () => {
        const identityCookie = {
            name: 'identity',
            value: 'test-identity-cookie',
            domain: '.bandcamp.com',
            path: '/',
            secure: true,
            httpOnly: true,
            sameSite: 'lax',
            hostOnly: false,
            expirationDate: 1_900_000_000,
        } as Cookie;
        const preferencesCookie = {
            name: 'preferences',
            value: 'test-preferences-cookie',
            domain: 'bandcamp.com',
            path: '/login',
            secure: true,
            httpOnly: false,
            sameSite: 'strict',
            hostOnly: true,
        } as Cookie;
        const unrelatedCookie = {
            name: 'other',
            value: 'keep-in-default-session',
            domain: '.example.com',
            path: '/',
            sameSite: 'lax',
            hostOnly: false,
        } as Cookie;
        const source = createCookieSession([identityCookie, preferencesCookie, unrelatedCookie]);
        const account = createCookieSession();

        const result = await migrateBandcampCookies(source.session, account.session);

        expect(result).toEqual({ copiedCount: 2, sourceCleanupIncomplete: false });
        expect(account.set).toHaveBeenNthCalledWith(1, expect.objectContaining({
            url: 'https://bandcamp.com/',
            name: 'identity',
            value: 'test-identity-cookie',
            domain: '.bandcamp.com',
            secure: true,
            httpOnly: true,
            sameSite: 'lax',
            expirationDate: 1_900_000_000,
        }));
        expect(account.set).toHaveBeenNthCalledWith(2, expect.not.objectContaining({ domain: expect.anything() }));
        expect(account.cookies()).toHaveLength(2);
        expect(source.cookies()).toEqual([unrelatedCookie]);
        expect(source.remove).toHaveBeenCalledTimes(2);
    });

    it('does not overwrite an existing signed-in account session', async () => {
        const sourceCookie = {
            name: 'identity',
            value: 'old-account',
            domain: '.bandcamp.com',
            path: '/',
            sameSite: 'lax',
        } as Cookie;
        const accountCookie = { ...sourceCookie, value: 'current-account' } as Cookie;
        const source = createCookieSession([sourceCookie]);
        const account = createCookieSession([accountCookie]);

        const result = await migrateBandcampCookies(source.session, account.session);

        expect(result.copiedCount).toBe(0);
        expect(source.remove).not.toHaveBeenCalled();
        expect(account.set).not.toHaveBeenCalled();
        expect(account.cookies()[0].value).toBe('current-account');
    });

    it('retains the old session if a cookie cannot be copied', async () => {
        const sourceCookie = {
            name: 'identity',
            value: 'test-identity-cookie',
            domain: '.bandcamp.com',
            path: '/',
            sameSite: 'lax',
        } as Cookie;
        const source = createCookieSession([sourceCookie]);
        const account = createCookieSession();
        account.set.mockRejectedValueOnce(new Error('cookie store unavailable'));

        await expect(migrateBandcampCookies(source.session, account.session)).rejects.toThrow();

        expect(source.cookies()).toEqual([sourceCookie]);
        expect(source.remove).not.toHaveBeenCalled();
    });
});
