import { useLocation, useNavigate } from 'react-router';

/** Leaves a sub-page: back in history when reached from inside the app, or straight to `fallback` on a direct load. */
export function useLeave(fallback: string) {
  const navigate = useNavigate();
  const { key } = useLocation();
  return () => void (key === 'default' ? navigate(fallback, { replace: true }) : navigate(-1));
}
