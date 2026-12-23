import { changeMemberPin, changePin, createVaultKey, grantVaultKey, isMemberCopy, requestVaultKey, unlockWithPin, unlockWithRecoveryKey } from '../crypto/vaultKeys';
import { hashPin } from '../domain/pin';
import type { Vault } from '../domain/types';
import { deviceKeyName, useCards, useServices } from '../state/CardsContext';
import { encryptingName, finishEncrypting } from '../state/encrypting';
import { writeOutComments } from '../state/sealedComments';
import { isSealed } from '../storage/repository';
import { decryptVaultCards, giveVaultKey, type VaultChanges, type VaultPeople } from '../sync/http';

export class NeedsPin extends Error {}

/** Thrown stopping encryption while some of the vault's photos or files can't be fetched to open: they'd be lost with the key. */
export class SealedOutOfReach extends Error {}

/**
 * Turning a vault's encryption on and off, changing its PIN, and recovering it.
 * Each step that changes how cards are stored runs a sync first and after, so every card is
 * re-stored from this device and the server ends up holding only one kind of payload.
 */
export function useVaultEncryption() {
  const { repo, engine, keyring, locks, reseal, attachments, photos } = useCards();
  const { latest } = useServices();

  const save = async (vault: Vault, changes: VaultChanges, { sync = true } = {}): Promise<Vault> => {
    const updated = await repo.updateVaultLocal(vault.id, changes);
    // The codec must know straight away, using the freshest vault list so concurrent sync updates aren't clobbered.
    keyring.setVaults(latest().vaults.map((v) => (v.id === updated.id ? updated : v)));
    if (sync) void engine.sync();
    return updated;
  };

  /** Encrypts a vault's cards under a new key, setting `pin` as its PIN. Returns the recovery key to show once. */
  const encrypt = async (vault: Vault, pin: string): Promise<string> => {
    await engine.sync();
    const { key, encryption, recoveryKey } = await createVaultKey(pin);
    // Noted first, so the cards are still stored again if this stops partway (see `finishEncrypting`).
    await repo.setMeta(encryptingName(vault.id), true);
    // Register the vault key BEFORE `save()` updates `keyring.setVaults()`, so subscribers (e.g. PhotoPeopleStore)
    // see the newly encrypted vault as open and seal its in-memory data instead of evicting it as locked.
    keyring.set(vault.id, key);
    try {
      // E2EE vaults unlock via Argon2id key unwrap and never upload a weaker PBKDF2 PIN hash alongside it.
      await save(vault, { encryption }, { sync: false });
    } catch (err) {
      keyring.forget(vault.id);
      await repo.setMeta(encryptingName(vault.id), null);
      throw err;
    }
    locks.unlockVerified(vault.id);
    // The recovery key is shown whatever happens next; what's left is done when the vault is next opened.
    await finishEncrypting(repo, engine, keyring, vault.id).catch(() => false);
    // Its photos and files are sealed too, in the background: copies sealed, and the readable ones deleted.
    void reseal([{ vaultId: vault.id, seal: true }])
      .then(() => engine.sync())
      .then(() => attachments.sweep(true))
      .catch(() => undefined);
    return recoveryKey;
  };

  /**
   * Stores the vault's cards readable again and drops its PIN, or, with `keepPin`, keeps it locked by a PIN alone.
   * Crash-safe: pushes decrypted plaintext card batches via `/vaults/:id/decrypt-cards` BEFORE clearing `encryption`
   * on the server so a dropped connection can never leave cards permanently undecryptable. The vault must be open.
   */
  const decrypt = async (vault: Vault, { keepPin = false, pin }: { keepPin?: boolean; pin?: string } = {}) => {
    // Its cards can only be stored readable again with its key open here; without it they'd stay sealed for good.
    if (!keyring.key(vault.id)) throw new NeedsPin('Lock the space and open it with its PIN first.');
    await engine.sync();
    // Its photos and files are opened first, while the key is here: once it's gone, a sealed one can't be.
    const { failed, unknown } = await reseal([{ vaultId: vault.id, seal: false }]);
    if (failed) throw new SealedOutOfReach(`${failed === 1 ? 'A photo or file' : `${failed} photos or files`} in it can’t be fetched now. Try again when you’re online.`);
    // One another device added and hasn't sent yet would arrive sealed after the key is gone, and never open again.
    if (unknown)
      throw new SealedOutOfReach(`${unknown === 1 ? 'A photo or file' : `${unknown} photos or files`} in it hasn’t reached the server from another device yet. Try again once it has.`);
    const key = keyring.key(vault.id);
    if (!key) throw new NeedsPin('The space locked before decryption finished. Unlock it with its PIN and try again.');
    // Push decrypted plaintext batches to the server FIRST while `vaults.encryption` (and its recovery key) remain intact.
    const plain = await repo.decryptedVaultPayloads(vault.id);
    if (keyring.key(vault.id) !== key) throw new NeedsPin('The space locked before decryption finished. Unlock it with its PIN and try again.');
    const synced = new Map<string, { seq: number; updated_at: number }>();
    for (let i = 0; i < plain.length; i += 200) {
      const res = await decryptVaultCards(vault.id, plain.slice(i, i + 200));
      for (const r of res.records ?? []) synced.set(r.id, { seq: r.seq, updated_at: r.updated_at });
    }
    const pinChange = keepPin ? (pin ? await hashPin(pin) : vault.pin) : null;
    // Never clear `vault.encryption` if the space auto-locked mid-flight or any local card is still sealed ciphertext.
    if (keyring.key(vault.id) !== key || (await repo.cardsIn([vault.id])).some(isSealed)) {
      throw new NeedsPin('The space locked before decryption finished. Unlock it with its PIN and try again.');
    }
    await save(vault, keepPin && pinChange ? { pin: pinChange, encryption: null } : { pin: null, encryption: null }, { sync: false });
    await repo.recodeVault(vault.id, synced);
    await repo.setMeta(deviceKeyName(vault.id), null);
    await repo.setMeta(encryptingName(vault.id), null);
    await engine.sync();
    // Now that `vaults.encryption` is cleared on the server, flush any unsealed photos/places queued by `reseal(seal: false)`.
    await photos.upload().catch(() => undefined);
    await photos.places?.load(true).catch(() => undefined);
    void attachments.sweep(true);
    // Its comments last, once its cards are done, with the key kept from before: read after the vault takes them
    // written out, so one sealed in the meantime is opened too. One that can't be stays sealed, and stops nothing.
    if (key) await writeOutComments(vault.id, key).catch(() => writeOutComments(vault.id, key)).catch(() => undefined);
  };

  /**
   * New PIN for an encrypted vault: the owner's wraps the same key again; a member's is a new key pair, with the key
   * they have open sealed to it. Needs the key opened by PIN, not fingerprint.
   */
  const rewrap = async (vault: Vault, newPin: string) => {
    const key = keyring.key(vault.id);
    if (!key?.extractable || !vault.encryption) throw new NeedsPin('Lock the space and open it with its PIN first.');
    const encryption = isMemberCopy(vault.encryption)
      ? { version: 1 as const, member: await changeMemberPin(key, newPin, vault.id) }
      : await changePin(vault.encryption, key, newPin);
    await save(vault, { encryption });
  };

  /**
   * A member of an encrypted vault sets their own PIN, which asks its owner for its key: a new key pair, the private
   * half wrapped under the PIN. They see nothing in it until the owner lets them in. Asking again (a forgotten PIN)
   * starts over the same way.
   */
  const askForKey = async (vault: Vault, pin: string) => {
    const member = await requestVaultKey(pin);
    return save(vault, { encryption: { version: 1, member } });
  };

  /**
   * The owner lets someone in: the vault key sealed to the public key they asked with. It must be one opened by PIN,
   * so it can be sealed: `pin` opens it here if it was opened by fingerprint. Null if that PIN is wrong.
   */
  const letIn = async (vault: Vault, person: VaultPeople['members'][number], pin?: string): Promise<VaultPeople | null> => {
    if (!vault.encryption || isMemberCopy(vault.encryption) || !person.key) return null;
    const open = keyring.key(vault.id);
    const key = open?.extractable ? open : pin ? await unlockWithPin(vault.encryption, pin, vault.id) : null;
    if (!key) return null;
    return giveVaultKey(vault.id, person.user_id, person.key.public, await grantVaultKey(key, person.key.public, vault.id));
  };

  /** Opens an encrypted vault with its recovery key and sets a new PIN. False if the recovery key is wrong. */
  const recover = async (vault: Vault, recoveryKey: string, newPin: string): Promise<boolean> => {
    if (!vault.encryption || isMemberCopy(vault.encryption)) return false;
    const key = await unlockWithRecoveryKey(vault.encryption, recoveryKey);
    if (!key) return false;
    await save(vault, { encryption: await changePin(vault.encryption, key, newPin) });
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
      keyring.set(vault.id, key);
      locks.unlockVerified(vault.id);
    }
    return true;
  };

  /** Keeps a copy of the open vault key on this device, unextractable, for fingerprint unlock. */
  const rememberOnDevice = async (vault: Vault, on: boolean) => {
    if (!vault.encryption) return;
    if (!on) return repo.setMeta(deviceKeyName(vault.id), null);
    const key = keyring.key(vault.id);
    if (!key) throw new NeedsPin('Open the space first.');
    const stored = key.extractable
      ? await crypto.subtle.importKey('raw', await crypto.subtle.exportKey('raw', key), 'AES-GCM', false, ['encrypt', 'decrypt'])
      : key;
    await repo.setMeta(deviceKeyName(vault.id), stored);
  };

  return { encrypt, decrypt, rewrap, recover, rememberOnDevice, askForKey, letIn };
}
