// Colour theme: the saved choice lives in a cookie (like the language), and `themeScript` applies
// it in <head> before the first paint. `system` follows the operating system, also while open.

export const THEME_COOKIE = 'muxai_theme';
export const THEMES = ['light', 'dark', 'system'] as const;
export type Theme = (typeof THEMES)[number];

const DARK_QUERY = '(prefers-color-scheme: dark)';

export function readTheme(cookie: string): Theme {
  const value = new RegExp(`(?:^|;\\s*)${THEME_COOKIE}=(light|dark|system)(?:;|$)`).exec(cookie)?.[1];
  return (value as Theme | undefined) ?? 'system';
}

export const isDark = (theme: Theme, systemDark: boolean): boolean =>
  theme === 'dark' || (theme === 'system' && systemDark);

/** Saves the choice and applies it to the current page. */
export function setTheme(theme: Theme): void {
  document.cookie = `${THEME_COOKIE}=${theme}; path=/; max-age=31536000; samesite=lax`;
  document.documentElement.classList.toggle('dark', isDark(theme, window.matchMedia(DARK_QUERY).matches));
}

/** Constant source for an inline script; it contains no data from anywhere. */
export const themeScript = `(function(){var q=window.matchMedia('${DARK_QUERY}');function a(){var m=/(?:^|;\\s*)${THEME_COOKIE}=(light|dark|system)(?:;|$)/.exec(document.cookie);var t=m?m[1]:'system';document.documentElement.classList.toggle('dark',t==='dark'||(t==='system'&&q.matches))}a();q.addEventListener('change',a)})();`;
