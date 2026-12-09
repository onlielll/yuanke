import { useLayoutEffect, useRef } from "react";

// Each mount owns its requests, including a fresh signal after a StrictMode remount.
export function useViewSignal() {
  const signal = useRef<AbortSignal | undefined>(undefined);
  useLayoutEffect(() => {
    const controller = new AbortController();
    signal.current = controller.signal;
    return () => controller.abort();
  }, []);
  return signal;
}
