import { describe, expect, it } from 'vitest';
import { BATCH_BYTES, HEADER_BYTES, openAttachment, padded, PIECE_BYTES, readHeader, sealAttachment, sealedFacts, sealedVault } from './attachmentSeal';

const vaultKey = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
const bytes = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());

describe('sealed photos and files', () => {
  it('opens with the vault key as what it was, and hides it from anyone without', async () => {
    const key = await vaultKey();
    const plain = new Blob(['Dear diary, the lease is signed.'], { type: 'text/plain' });
    const sealed = await sealAttachment(key, plain, 'a1', 'diary', { mime: 'text/plain', name: 'Lease notes.txt' });
    expect(sealed.type).toBe('application/octet-stream');
    const text = new TextDecoder().decode(await bytes(sealed));
    expect(text).not.toContain('lease');
    expect(text).not.toContain('Lease notes');
    expect(await sealedVault(sealed)).toBe('diary');
    const opened = await openAttachment(key, sealed, 'a1');
    expect(opened!.facts).toEqual({ mime: 'text/plain', name: 'Lease notes.txt', size: plain.size });
    expect(opened!.blob.type).toBe('text/plain');
    expect(await opened!.blob.text()).toBe('Dear diary, the lease is signed.');
    // Another vault's key, or the same bytes under another attachment's ID, open nothing.
    expect(await openAttachment(await vaultKey(), sealed, 'a1')).toBeNull();
    expect(await openAttachment(key, sealed, 'a2')).toBeNull();
    expect(await sealedVault(plain)).toBeNull();
    expect(await openAttachment(key, plain, 'a1')).toBeNull();
  });

  it('seals a big one a piece at a time, and notices pieces dropped, cut or swapped', async () => {
    const key = await vaultKey();
    const data = new Uint8Array(PIECE_BYTES * 2 + 1000).map((_, i) => i % 251);
    const sealed = await sealAttachment(key, new Blob([data]), 'v1', 'diary', { mime: 'video/mp4', width: 1920, height: 1080, duration: 12.5 });
    const opened = await openAttachment(key, sealed, 'v1');
    expect(await bytes(opened!.blob)).toEqual(data);
    expect(opened!.facts).toMatchObject({ mime: 'video/mp4', width: 1920, height: 1080, duration: 12.5 });
    // The facts come from the start alone, as a range of it is fetched to tell what a file in the Trash is.
    expect(await sealedFacts(key, await bytes(sealed.slice(0, HEADER_BYTES)), 'v1')).toMatchObject({ mime: 'video/mp4', size: data.length });

    const all = await bytes(sealed);
    const body = all.length - (padded(PIECE_BYTES * 2 + 1000) + 3 * 16);
    const piece = PIECE_BYTES + 16;
    const head = all.slice(0, body);
    const [p0, p1, p2] = [0, 1, 2].map((i) => all.slice(body + i * piece, body + (i + 1) * piece));
    for (const broken of [[head, p0, p1], [head, p1, p0, p2], [head, p0, p2], [all.slice(0, all.length - 1)]]) {
      expect(await openAttachment(key, new Blob(broken), 'v1')).toBeNull();
    }
  });

  it('gathers one bigger than a batch, whole and in order', async () => {
    const key = await vaultKey();
    const data = new Uint8Array(BATCH_BYTES + PIECE_BYTES + 5).map((_, i) => (i * 7) % 256);
    const sealed = await sealAttachment(key, new Blob([data]), 'big', 'diary', { mime: 'video/mp4' });
    expect(sealed.size).toBeGreaterThan(data.length);
    expect(await bytes((await openAttachment(key, sealed, 'big'))!.blob)).toEqual(data);
  });

  it('hides its size and its name’s length, near enough, and opens to its own size', async () => {
    const key = await vaultKey();
    const seal = (size: number, name: string) => sealAttachment(key, new Blob([new Uint8Array(size)]), 'f', 'diary', { mime: 'application/pdf', name });
    const [a, b] = await Promise.all([seal(1_000_001, 'a.pdf'), seal(1_010_000, 'Budget for the flat.pdf')]);
    expect(a.size).toBe(b.size);
    const opened = await openAttachment(key, a, 'f');
    expect(opened!.blob.size).toBe(1_000_001);
    expect(opened!.blob.type).toBe('application/pdf');
    expect(opened!.facts.size).toBe(1_000_001);
  });

  it('rounds sizes up by at most 12%, and keeps the servers’ limits', () => {
    for (const size of [2, 3, 100, 1000, 4097, 123_456, 9_999_999, 300_000_000]) {
      expect(padded(size)).toBeGreaterThanOrEqual(size);
      expect(padded(size)).toBeLessThanOrEqual(size * 1.12 + 1);
    }
    expect(padded(25 * 1024 * 1024 - 7)).toBe(25 * 1024 * 1024);
    expect(padded(1024 ** 3 - 7)).toBe(1024 ** 3);
    expect(padded(0)).toBe(0);
  });

  it('seals an empty one too', async () => {
    const key = await vaultKey();
    const opened = await openAttachment(key, await sealAttachment(key, new Blob([]), 'e', 'diary', { mime: 'text/plain' }), 'e');
    expect(opened!.blob.size).toBe(0);
  });

  it('keeps very long filenames within HEADER_BYTES so sealed files remain readable', async () => {
    const key = await vaultKey();
    const plain = new Blob(['secret payload'], { type: 'text/plain' });
    const sealed = await sealAttachment(key, plain, 'long-1', 'diary', { mime: 'text/plain', name: '長'.repeat(1500) });
    expect(await sealedVault(sealed)).toBe('diary');
    const facts = await sealedFacts(key, await bytes(sealed.slice(0, HEADER_BYTES)), 'long-1');
    expect(facts?.mime).toBe('text/plain');
    const opened = await openAttachment(key, sealed, 'long-1');
    expect(await opened!.blob.text()).toBe('secret payload');
  });

  it('still opens legacy sealed files whose header exceeded HEADER_BYTES', async () => {
    const key = await vaultKey();
    const enc = new TextEncoder();
    const vaultId = 'diary';
    const id = 'legacy-1';
    const rawKey = crypto.getRandomValues(new Uint8Array(32));
    const fileKey = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const longName = 'a'.repeat(HEADER_BYTES + 500);
    const json = JSON.stringify({ mime: 'text/plain', name: longName, size: 5, k: btoa(String.fromCharCode(...rawKey)) });
    const sealedFactsBytes = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(`notes-app attachment v1|${id}|${vaultId}`) }, key, enc.encode(json)),
    );
    const vault = enc.encode(vaultId);
    const head = new Uint8Array(10 + vault.length + 4 + 12 + sealedFactsBytes.length);
    const view = new DataView(head.buffer);
    head.set([0x6e, 0x61, 0x65, 0x31]);
    view.setUint32(4, PIECE_BYTES);
    view.setUint16(8, vault.length);
    head.set(vault, 10);
    view.setUint32(10 + vault.length, 12 + sealedFactsBytes.length);
    head.set(iv, 14 + vault.length);
    head.set(sealedFactsBytes, 26 + vault.length);
    expect(head.length).toBeGreaterThan(HEADER_BYTES);
    const bodyPlain = new Uint8Array(padded(5));
    bodyPlain.set(enc.encode('hello'));
    const bodyNonce = new Uint8Array(12);
    bodyNonce[11] = 1;
    const bodyCipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: bodyNonce }, fileKey, bodyPlain));
    const legacy = new Blob([head, bodyCipher], { type: 'application/octet-stream' });

    expect(await sealedVault(legacy)).toBe(vaultId);
    const opened = await openAttachment(key, legacy, id);
    expect(opened?.facts.name).toBe(longName);
    expect(await opened?.blob.text()).toBe('hello');
  });

  it('rejects headers with tampered huge pieceBytes to prevent OOM DoS', async () => {
    const key = await vaultKey();
    const sealed = await sealAttachment(key, new Blob(['hello']), 'oom-1', 'diary', { mime: 'text/plain' });
    const raw = new Uint8Array(await sealed.arrayBuffer());
    new DataView(raw.buffer).setUint32(4, 0xffffffff);
    expect(readHeader(raw)).toBeNull();
    expect(await openAttachment(key, new Blob([raw]), 'oom-1')).toBeNull();
  });
});
