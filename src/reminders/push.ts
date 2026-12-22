import { removePushSubscription } from '../sync/http';

/**
 * Stops this browser getting the signed-in account's reminders, as it signs out: the server forgets this browser for
 * that account (and the sealed reminders it kept for it). If the server can't be reached (offline sign-out) AND no
 * other signed-in accounts share this browser's push endpoint (`allowLocalUnsubscribe`), unsubscribes locally so the
 * push service rejects future deliveries (410 Gone) for the signed-out account without breaking sibling accounts.
 */
export async function leavePushHere(accountId?: string, allowLocalUnsubscribe = false): Promise<void> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return;
  try {
    await removePushSubscription(subscription.endpoint, accountId);
  } catch {
    if (allowLocalUnsubscribe) await subscription.unsubscribe().catch(() => undefined);
  }
}
