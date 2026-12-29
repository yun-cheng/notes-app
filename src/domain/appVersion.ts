declare const __APP_VERSION__: string | undefined;

/** The release this was built as (2026.12.29.2), the commit when it isn't one, or "dev" on the dev server. */
export const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';
