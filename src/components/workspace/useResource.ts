import { useCallback, useEffect, useState } from 'react';

export function useResource<T>(load: () => Promise<T>, version = 0) {
  const [value, setValue] = useState<T>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(true);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((current) => current + 1), []);

  useEffect(() => {
    let active = true;
    setPending(true);
    setError('');
    void load().then(
      (data) => { if (active) setValue(data); },
      (cause: unknown) => { if (active) setError(cause instanceof Error ? cause.message : 'Could not load this screen.'); },
    ).finally(() => { if (active) setPending(false); });
    return () => { active = false; };
  }, [load, version, revision]);

  return { value, pending, error, refresh };
}
