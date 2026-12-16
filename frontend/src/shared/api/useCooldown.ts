import { useEffect, useState } from 'react';

export function useCooldown() {
  const [until, setUntil] = useState(0);
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!until) return;
    const id = window.setInterval(() => {
      const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
      setSeconds(left);
      if (!left) window.clearInterval(id);
    }, 1000);
    return () => window.clearInterval(id);
  }, [until]);
  function start(delay = 60) {
    const duration = Math.max(1, Math.ceil(delay));
    setUntil(Date.now() + duration * 1000);
    setSeconds(duration);
  }
  return { seconds, start };
}
