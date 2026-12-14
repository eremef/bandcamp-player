export interface DiscoveryPageTheme {
    mode: 'light' | 'dark' | 'high-contrast';
    colorScheme: 'light' | 'dark';
    background: string;
    surface: string;
    surfaceRaised: string;
    text: string;
    mutedText: string;
    link: string;
    accent: string;
    accentHover: string;
    textOnAccent: string;
    border: string;
    borderSubtle: string;
    borderStrong: string;
}

const CSS_COLOR = /^(?:#[\da-f]{3}|#[\da-f]{4}|#[\da-f]{6}|#[\da-f]{8}|rgba?\(\s*[\d.,%+\-/ ]+\))$/iu;
const COLOR_FIELDS: (keyof Omit<DiscoveryPageTheme, 'mode' | 'colorScheme'>)[] = [
    'background',
    'surface',
    'surfaceRaised',
    'text',
    'mutedText',
    'link',
    'accent',
    'accentHover',
    'textOnAccent',
    'border',
    'borderSubtle',
    'borderStrong',
];

export function isDiscoveryPageTheme(value: unknown): value is DiscoveryPageTheme {
    if (!value || typeof value !== 'object') return false;
    const theme = value as Record<string, unknown>;
    const validMode = theme.mode === 'light' || theme.mode === 'dark' || theme.mode === 'high-contrast';
    const expectedColorScheme = theme.mode === 'light' ? 'light' : 'dark';
    return validMode && theme.colorScheme === expectedColorScheme &&
        COLOR_FIELDS.every((field) => typeof theme[field] === 'string' && CSS_COLOR.test(theme[field] as string));
}

export function getDiscoverySearchThemeCss(theme: DiscoveryPageTheme): string {
    return `
:root {
    color-scheme: ${theme.colorScheme} !important;
    --beta-search-background: ${theme.background};
    --beta-search-surface: ${theme.surface};
    --beta-search-surface-raised: ${theme.surfaceRaised};
    --beta-search-text: ${theme.text};
    --beta-search-muted-text: ${theme.mutedText};
    --beta-search-link: ${theme.link};
    --beta-search-accent: ${theme.accent};
    --beta-search-accent-hover: ${theme.accentHover};
    --beta-search-text-on-accent: ${theme.textOnAccent};
    --beta-search-border: ${theme.border};
    --beta-search-border-subtle: ${theme.borderSubtle};
    --beta-search-border-strong: ${theme.borderStrong};
}

html,
body,
#propOpenWrapper,
#centerWrapper,
#pgBd,
#content,
.search {
    color-scheme: ${theme.colorScheme} !important;
    color: var(--beta-search-text) !important;
    background-color: var(--beta-search-background) !important;
    background-image: none !important;
}

.menu-bar-wrapper {
    color: var(--beta-search-text) !important;
    background-color: var(--beta-search-surface) !important;
    border-color: var(--beta-search-border) !important;
    background-image: none !important;
}

menu-bar {
    color-scheme: ${theme.colorScheme} !important;
    --page-background-color: var(--beta-search-surface) !important;
    --page-text-color: var(--beta-search-text) !important;
    --page-text-color-secondary: var(--beta-search-muted-text) !important;
    --default-background-color: var(--beta-search-surface) !important;
    --default-foreground-color: var(--beta-search-text) !important;
    --menubar-background-color: var(--beta-search-surface) !important;
    --menubar-search-input-background-color: var(--beta-search-surface-raised) !important;
    --menubar-border-color: var(--beta-search-border) !important;
    --border-color: var(--beta-search-border) !important;
    --border-color-strong: var(--beta-search-border-strong) !important;
    --border-color-subtle: var(--beta-search-border-subtle) !important;
    --bc-link-color: var(--beta-search-link) !important;
    --input-background-color: var(--beta-search-surface-raised) !important;
    --g-button-background-color: var(--beta-search-surface-raised) !important;
    --g-button-text-color: var(--beta-search-text) !important;
    --g-chip-selected-background-color: var(--beta-search-accent) !important;
    --g-chip-selected-text-color: var(--beta-search-text-on-accent) !important;
    --g-chip-background-color: var(--beta-search-surface-raised) !important;
    --g-chip-text-color: var(--beta-search-text) !important;
    --g-chip-border-color: var(--beta-search-border) !important;
}

#searchwidget .searchbox {
    color: var(--beta-search-text) !important;
    background-color: var(--beta-search-surface-raised) !important;
    border-color: var(--beta-search-border-strong) !important;
}

#searchwidget .searchbox::placeholder {
    color: var(--beta-search-muted-text) !important;
}

#searchwidget .searchbutton {
    color: var(--beta-search-text-on-accent) !important;
    background-color: var(--beta-search-accent) !important;
    border-color: var(--beta-search-accent) !important;
}

#search-filters {
    border-color: var(--beta-search-border) !important;
}

#search-filters .filter-link {
    color: var(--beta-search-muted-text) !important;
}

#search-filters .filter-link--active {
    color: var(--beta-search-text) !important;
    border-color: var(--beta-search-accent) !important;
}

#centerWrapper a {
    color: var(--beta-search-link) !important;
}

#centerWrapper a:hover {
    color: var(--beta-search-accent-hover) !important;
}

.searchresult {
    border-color: var(--beta-search-border-subtle) !important;
}

.searchresult .result-info,
.searchresult .itemtype,
.searchresult .genre,
.searchresult .tags,
.rightcol {
    color: var(--beta-search-muted-text) !important;
}
`;
}

export function getDiscoveryArtistSiteThemeCss(theme: DiscoveryPageTheme): string {
    const logoVisibility = theme.colorScheme === 'light'
        ? { aqua: 'block', white: 'none' }
        : { aqua: 'none', white: 'block' };

    return `${getDiscoverySearchThemeCss(theme)}

#menubar-wrapper,
#menubar-vm,
#menubar,
.menubar-outer {
    color: var(--beta-search-text) !important;
    background-color: var(--beta-search-surface) !important;
    background-image: none !important;
    border-color: var(--beta-search-border) !important;
}

#menubar a,
#menubar button,
#menubar .menubar-search-icon svg,
#menubar .search-spinner {
    color: var(--beta-search-text) !important;
    fill: var(--beta-search-text) !important;
}

#menubar input.search-bar {
    color: var(--beta-search-text) !important;
    background-color: var(--beta-search-surface-raised) !important;
    border-color: var(--beta-search-border) !important;
}

#menubar .bclogo.aqua {
    display: ${logoVisibility.aqua} !important;
}

#menubar .bclogo.white {
    display: ${logoVisibility.white} !important;
}

#pgBd,
#recommendations_container {
    color: var(--beta-search-text) !important;
    background-color: var(--beta-search-background) !important;
    background-image: none !important;
}

#pgBd h1,
#pgBd h2,
#pgBd h3,
#pgBd h4,
#pgBd p,
#pgBd td,
#pgBd div,
#pgBd span,
#pgBd li,
#pgBd .primaryText,
#recommendations_container div,
#recommendations_container span,
#recommendations_container p {
    color: var(--beta-search-text) !important;
}

#pgBd .secondaryText,
#pgBd .secondaryText *,
#pgBd .tralbum-credits,
#pgBd .tralbum-tags,
#recommendations_container .secondaryText {
    color: var(--beta-search-muted-text) !important;
}

#pgBd a,
#pgBd a *,
#pgBd button,
#pgBd .buy-link,
#pgBd .compound-button,
#recommendations_container a,
#recommendations_container a * {
    color: var(--beta-search-link) !important;
}

#pgBd .follow-unfollow {
    background-color: transparent !important;
    border-color: var(--beta-search-border-strong) !important;
}

#pgBd .track_row_view:hover,
#pgBd .track_row_view.current_track {
    background-color: var(--beta-search-surface-raised) !important;
}

#pgBd .progbar_empty {
    background-color: var(--beta-search-surface-raised) !important;
    border-color: var(--beta-search-border-strong) !important;
}

#pgBd .progbar_fill {
    background-color: var(--beta-search-muted-text) !important;
}

#pgBd input,
#pgBd textarea,
#pgBd select {
    color: var(--beta-search-text) !important;
    background-color: var(--beta-search-surface-raised) !important;
    border-color: var(--beta-search-border-strong) !important;
}
`;
}
