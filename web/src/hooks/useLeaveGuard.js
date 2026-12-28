import { useEffect } from 'react';
import { useBlocker } from 'react-router-dom';

/**
 * Asks before the page is left while `isBusy()` is true: by a link, the Back
 * button or closing the tab. `active` tells when to watch for a closing tab.
 * `isBusy` is asked at the moment of leaving, so work that has just ended
 * doesn't hold back the navigation that follows it.
 */
export function useLeaveGuard(active, isBusy, message) {
  const blocker = useBlocker(isBusy);
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (window.confirm(message)) blocker.proceed();
    else blocker.reset();
  }, [blocker, message]);

  useEffect(() => {
    if (!active) return undefined;
    const ask = (event) => event.preventDefault(); // the browser shows its own text
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [active]);
}
