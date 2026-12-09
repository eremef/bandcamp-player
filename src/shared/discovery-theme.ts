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
