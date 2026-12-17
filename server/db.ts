import type { Account } from '../src/sync/protocol';
import type { AiBinding } from './translate';

/** The part of Cloudflare D1 this server uses, so tests can run it against SQLite. */
export interface Statement {
  bind(...values: unknown[]): Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}

export interface Database {
  prepare(sql: string): Statement;
  batch<T>(statements: Statement[]): Promise<{ results: T[] }[]>;
}

export interface AssetsBinding {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface Bindings {
  DB: Database;
  /** Cloudflare Workers Static Assets binding, used for SPA route fallback while keeping missing /assets/* as 404. */
  ASSETS?: AssetsBinding;
  GOOGLE_CLIENT_ID: string;
  /** The OAuth client the Mac and iPhone apps sign in to Google with, in Apple's sign-in sheet; public, as the web's. */
  GOOGLE_APPLE_CLIENT_ID?: string;
  /** Only needed for photos: the server's side of the Google Drive connection. A secret, never in config files. */
  GOOGLE_CLIENT_SECRET?: string;
  /** Only needed for due-date reminders: the server's VAPID key pair (base64url), set by the owner. The private one is a secret. */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  /** Who push services are told sends the reminders: the app's address, or a mailto: link. */
  PUSH_SUBJECT?: string;
  /** Who runs the app: their accounts' emails, apart by commas, who hear of new reports and whose coding agent reads them (server/reports.ts). A secret, set by the owner. */
  OWNER_EMAILS?: string;
  /** Workers AI, for translating where the browser can't (server/translate.ts) and transcribing voice (server/transcribe.ts). A binding, not a secret. */
  AI?: AiBinding;
  /** Optional Cloudflare Calls TURN key ID and API token for relaying calls across strict NATs. */
  TURN_KEY_ID?: string;
  TURN_API_TOKEN?: string;
  /** Optional JSON array of RTCIceServer entries for custom STUN/TURN deployments. */
  ICE_SERVERS_JSON?: string;
  /** Optional Apple PushKit VoIP credentials (PKCS#8 ES256 private key PEM/base64) for ringing iOS when closed. */
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_PRIVATE_KEY?: string;
  APNS_BUNDLE_ID?: string;
  APNS_SANDBOX?: string;
  /** Optional Firebase Cloud Messaging (FCM v1) credentials for high-priority Android call pushes when closed. */
  FCM_PROJECT_ID?: string;
  FCM_ACCESS_TOKEN?: string;
  /** Optional Notion OAuth credentials (personal integration tokens work without these). */
  NOTION_CLIENT_ID?: string;
  NOTION_CLIENT_SECRET?: string;
  /** Optional public PostHog project API key and host for cookieless explicit-event product analytics. */
  POSTHOG_KEY?: string;
  POSTHOG_HOST?: string;
  /** Optional public Sentry DSN for errors-only frontend crash reporting (no session replay). */
  SENTRY_DSN?: string;
  /** Optional GIF provider API keys (first configured is used by /api/gifs/*). */
  TENOR_API_KEY?: string;
  TENOR_CLIENT_KEY?: string;
  GIPHY_API_KEY?: string;
  KLIPY_API_KEY?: string;
}

/** Hono's environment for every route: D1 and settings, plus the signed-in user once known. */
export type AppEnv = { Bindings: Bindings; Variables: { user: Account } };

/** A JSON column read back through its parser: null when empty, not JSON, or not what the parser takes. */
export function jsonColumn<T>(raw: string | null | undefined, parse: (value: unknown) => T | null | undefined): T | null {
  if (!raw) return null;
  try {
    return parse(JSON.parse(raw)) ?? null;
  } catch {
    return null;
  }
}
