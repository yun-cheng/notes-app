import { describe, expect, it, vi } from 'vitest';
import type { TelegramClient } from '@mtcute/web';
import { flushActiveTelegramStorage, registerTelegramFlusher } from './status';
import { flushTelegramStorage, signedInAs } from './telegramLive';

describe('telegram storage flush & session checks', () => {
  it('flushes active telegram storage through the registered flusher', async () => {
    const fn = vi.fn(async () => undefined);
    registerTelegramFlusher(fn);
    await flushActiveTelegramStorage();
    expect(fn).toHaveBeenCalledTimes(1);

    registerTelegramFlusher(async () => {
      throw new Error('idb closed');
    });
    await expect(flushActiveTelegramStorage()).resolves.toBeUndefined();
  });

  it('calls mt.storage.save() inside flushTelegramStorage and signedInAs', async () => {
    const save = vi.fn(async () => undefined);
    const notifyLoggedIn = vi.fn(async () => undefined);
    const fakeMe = { id: 42, displayName: 'Alice', raw: { _: 'user', id: 42 } };
    const client = {
      getMe: vi.fn(async () => fakeMe),
      notifyLoggedIn,
      mt: { storage: { save } },
    } as unknown as TelegramClient;

    const me = await signedInAs(client);
    expect(me).toBe(fakeMe);
    expect(notifyLoggedIn).toHaveBeenCalledWith(fakeMe.raw);
    expect(save).toHaveBeenCalledTimes(1);

    await flushTelegramStorage(client);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('returns null only for revoked auth errors and rethrows transient or 2FA errors', async () => {
    const makeClient = (err: unknown) =>
      ({
        getMe: vi.fn(async () => {
          throw err;
        }),
        notifyLoggedIn: vi.fn(),
        mt: { storage: { save: vi.fn(async () => undefined) } },
      }) as unknown as TelegramClient;

    await expect(signedInAs(makeClient({ text: 'AUTH_KEY_UNREGISTERED' }))).resolves.toBeNull();
    await expect(signedInAs(makeClient({ text: 'SESSION_REVOKED' }))).resolves.toBeNull();
    await expect(signedInAs(makeClient({ text: 'USER_DEACTIVATED' }))).resolves.toBeNull();

    // SESSION_PASSWORD_NEEDED and network errors must NOT be treated as a revoked session.
    await expect(signedInAs(makeClient({ text: 'SESSION_PASSWORD_NEEDED' }))).rejects.toEqual({ text: 'SESSION_PASSWORD_NEEDED' });
    await expect(signedInAs(makeClient(new Error('network down')))).rejects.toThrow('network down');
  });
});
