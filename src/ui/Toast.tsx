import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { BEFORE_LOCK_EVENT } from '../domain/locks';

interface ToastAction {
  label: string;
  run: () => void;
}
interface ToastState {
  message: string;
  actions: ToastAction[];
}
/** `actions` puts several buttons after the message, `action` one. */
type ShowToast = (message: string, options?: { action?: ToastAction; actions?: ToastAction[]; sticky?: boolean }) => void;

const ToastContext = createContext<ShowToast>(() => undefined);
const DismissToastContext = createContext<() => void>(() => undefined);
export const useToast = () => useContext(ToastContext);
export const useDismissToast = () => useContext(DismissToastContext);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toast, setToast] = useState<ToastState | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const dismiss = useCallback(() => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    setToast(null);
  }, []);

  useEffect(() => {
    window.addEventListener(BEFORE_LOCK_EVENT, dismiss);
    return () => {
      window.removeEventListener(BEFORE_LOCK_EVENT, dismiss);
      if (timer.current) clearTimeout(timer.current);
    };
  }, [dismiss]);

  const show = useCallback<ShowToast>((message, options) => {
    if (timer.current) clearTimeout(timer.current);
    setToast({ message, actions: [...(options?.action ? [options.action] : []), ...(options?.actions ?? [])] });
    // Longer when there are choices to read.
    if (!options?.sticky) timer.current = setTimeout(() => setToast(null), (options?.actions?.length ?? 0) > 1 ? 10_000 : 7000);
  }, []);

  return (
    <ToastContext.Provider value={show}>
      <DismissToastContext.Provider value={dismiss}>
        {children}
        <div className="toast-slot" aria-live="polite">
          {toast && (
            <div className="toast">
              <span>{toast.message}</span>
              {toast.actions.map((action) => (
                <button
                  key={action.label}
                  type="button"
                  onClick={() => {
                    // Closed first, so an action that says something new shows its own toast.
                    dismiss();
                    action.run();
                  }}
                >
                  {action.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </DismissToastContext.Provider>
    </ToastContext.Provider>
  );
}
