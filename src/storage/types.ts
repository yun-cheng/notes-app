import type { ChangeEntry } from '../domain/changes';
import { parsePayload } from '../domain/payload';
import type { CardPayload, CardRecord, Vault } from '../domain/types';

/** Device storage. The UI never touches this directly, so a Tauri backend can replace it. */
export interface CardStore {
  listCards(): Promise<CardRecord[]>;
  getCard(id: string): Promise<CardRecord | undefined>;
  /** Saves local changes and marks them as needing to be pushed. */
  putCards(records: CardRecord[]): Promise<void>;
  listDirty(): Promise<CardRecord[]>;
  /** Saves records from the server, skipping any card with unpushed local changes. */
  applyRemote(records: CardRecord[]): Promise<void>;
  /** Replaces a card with the server's version and discards its unpushed state. */
  /** Replaces a card with the server's version. Given `ifUpdatedAt`, only while the card is still as it was then; says whether it replaced it. */
  forceRemote(record: CardRecord, ifUpdatedAt?: number): Promise<boolean>;
  /** Records the seq a push was given. The card stays dirty if it changed since `updatedAt`. */
  markSynced(id: string, updatedAt: number, seq: number): Promise<void>;
  getMeta(key: string): Promise<unknown>;
  setMeta(key: string, value: unknown): Promise<void>;
  listVaults(): Promise<Vault[]>;
  putVaults(vaults: Vault[]): Promise<void>;
  /** Makes `vaults` the whole list, dropping any others. */
  replaceVaults(vaults: Vault[]): Promise<void>;
  /** Removes cards outright, with any unpushed state. For cards this account can no longer see. */
  deleteCards(ids: string[]): Promise<void>;
  /** Calls back with every vault now and after any change. */
  subscribeVaults(listener: (vaults: Vault[]) => void): () => void;
  /** Calls back with every record now and after any change, including from other tabs. */
  subscribe(listener: (records: CardRecord[]) => void): () => void;
  /** Calls back with the IDs of cards that have changes not yet pushed, now and after any change. */
  subscribeDirty(listener: (ids: string[]) => void): () => void;

  // The change log: what this device changed, for the history and for undo. It never leaves the device.

  /** Every logged change, oldest first. */
  listChanges(): Promise<ChangeEntry[]>;
  getChange(n: number): Promise<ChangeEntry | undefined>;
  /** The newest logged change. */
  lastChange(): Promise<ChangeEntry | undefined>;
  /** Adds entries that have no `n` yet, and replaces the ones that do. */
  putChanges(entries: ChangeEntry[]): Promise<void>;
  deleteChanges(ns: number[]): Promise<void>;
  /** Drops the oldest changes, so no more than `keep` are left. */
  trimChanges(keep: number): Promise<void>;
  /** Calls back with the whole log, oldest first, now and after any change to it. */
  subscribeChanges(listener: (entries: ChangeEntry[]) => void): () => void;
}

export interface CodecContext {
  id: string;
  vaultId: string;
}

/** Turns a card payload into the opaque string that is stored: JSON, or ciphertext in an encrypted vault. */
export interface PayloadCodec {
  encode(payload: CardPayload, context: CodecContext): Promise<string>;
  /** Null when the payload can't be read on this device right now, because its vault key isn't open. */
  decode(data: string, context: CodecContext): Promise<CardPayload | null>;
  /**
   * Synchronous fast path for decoding when no async crypto is needed (plaintext payloads or locked/sealed payloads).
   * Returns `undefined` when async `decode()` is required (encrypted payload whose vault key is open).
   */
  decodeSync?(data: string, context: CodecContext): CardPayload | null | undefined;
  /** True for a vault whose cards must be stored encrypted. */
  isEncrypted?(vaultId: string): boolean;
  /** Goes up whenever a key is opened or forgotten: what was decoded before may read differently now. */
  getGeneration?(): number;
}

export const jsonCodec: PayloadCodec = {
  encode: async (payload) => JSON.stringify(payload),
  decode: async (data) => parsePayload(data),
  decodeSync: (data) => parsePayload(data),
};

/** Which engine produced a translation: server Gemma 4 (`server`) or browser built-in on-device Translator (`device`). */
export type TranslationEngine = 'server' | 'device';

/** An entry's translation, kept on this device so it shows again without translating again. */
export interface SavedTranslation {
  cardId: string;
  /** The words translated, so an entry edited since shows its own again. */
  source: string;
  pieces: string[];
  from: string;
  to: string;
  /** Showing in the bubble, or put aside with Show original. */
  shown: boolean;
  /** Created by whole-space auto-translation (hidden automatically when space translation is turned off). */
  auto?: boolean;
  /** Which translation engine produced this translation (Gemma 4 on server vs browser on-device). */
  via?: TranslationEngine;
  /** True when this entry was detected as already matching `to` (or a skipped language), so refreshes don't re-ask. */
  same?: boolean;
  /** Snapshot of sorted `skipLangs` when `same` was recorded (used if `from` is `'und'`). */
  skipKey?: string;
  savedAt: number;
}

/** Where an account keeps its translations on this device; they go with its database at sign-out. */
export interface TranslationStore {
  listTranslations(): Promise<SavedTranslation[]>;
  putTranslation(translation: SavedTranslation): Promise<void>;
  deleteTranslations(cardIds: string[]): Promise<void>;
}
