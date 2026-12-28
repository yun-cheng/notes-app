import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pushKey = vi.fn<() => Promise<string | null>>();
vi.mock('../sync/http', () => ({ pushKey: () => pushKey(), removePushSubscription: vi.fn() }));
import { notificationsOff } from './push';

function browser(over: { permission?: string; subscribed?: boolean; registered?: boolean; push?: boolean } = {}) {
  const { permission = 'default', subscribed = false, registered = true, push = true } = over;
  const registration = { pushManager: { getSubscription: async () => (subscribed ? {} : null) } };
  vi.stubGlobal('navigator', { serviceWorker: { getRegistration: async () => (registered ? registration : undefined) } });
  vi.stubGlobal('window', { Notification: {}, ...(push ? { PushManager: {} } : {}) });
  vi.stubGlobal('Notification', { permission });
}

describe('whether reminders would show in this browser', () => {
  beforeEach(() => void pushKey.mockResolvedValue('key'));
  afterEach(() => vi.unstubAllGlobals());

  it('says off when it could show them and does not', async () => {
    browser();
    expect(await notificationsOff()).toBe(true);
    // Allowed once, then turned off in the app.
    browser({ permission: 'granted' });
    expect(await notificationsOff()).toBe(true);
    // Turned on, then refused in the browser's own settings.
    browser({ permission: 'denied', subscribed: true });
    expect(await notificationsOff()).toBe(true);
  });

  it('says nothing when they are on', async () => {
    browser({ permission: 'granted', subscribed: true });
    expect(await notificationsOff()).toBe(false);
  });

  it('says nothing where turning them on cannot work or cannot be told', async () => {
    browser({ push: false });
    expect(await notificationsOff()).toBe(false);
    browser({ registered: false });
    expect(await notificationsOff()).toBe(false);
    browser();
    pushKey.mockResolvedValue(null);
    expect(await notificationsOff()).toBe(false);
    pushKey.mockRejectedValue(new Error('offline'));
    expect(await notificationsOff()).toBe(false);
  });
});
