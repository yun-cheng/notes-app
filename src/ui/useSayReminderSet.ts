import { useCallback } from 'react';
import { useNavigate } from 'react-router';
import { notificationsOff } from '../reminders/push';
import { useToast } from './Toast';

/** Says a reminder was set, and offers to turn notifications on while this browser wouldn't show it. */
export function useSayReminderSet(): (message: string) => void {
  const toast = useToast();
  const navigate = useNavigate();
  return useCallback(
    (message) => {
      toast(message);
      void notificationsOff().then((off) => {
        if (off) toast(`${message}. Notifications are off in this browser.`, { action: { label: 'Turn on', run: () => navigate('/settings/notifications') } });
      });
    },
    [toast, navigate],
  );
}
