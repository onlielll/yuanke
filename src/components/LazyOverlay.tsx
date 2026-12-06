import { Suspense, type ReactNode } from "react";

export function LazyOverlay({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={
      <div role="status" className="fixed inset-0 z-50 grid place-items-center bg-black/15">
        <span className="rounded-xl bg-surface px-4 py-3 text-sm text-secondary shadow-sm">正在打开…</span>
      </div>
    }>
      {children}
    </Suspense>
  );
}
