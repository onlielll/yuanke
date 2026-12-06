import { Component, Suspense, type ReactNode } from "react";

export class LazyRegion extends Component<{
  children: ReactNode;
  fallback: ReactNode;
  overlay?: boolean;
}, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) {
      return (
        <div className={this.props.overlay ? "pointer-events-none fixed inset-0 z-50 grid place-items-center" : ""}>
          <div role="alert" className="pointer-events-auto rounded-xl border border-border bg-surface p-4 text-sm shadow-sm">
            <p>这部分内容暂时打不开。请检查网络连接，再刷新试试。</p>
            <button type="button" className="mt-3 font-medium text-accent" onClick={() => window.location.reload()}>
              立即刷新
            </button>
          </div>
        </div>
      );
    }
    return <Suspense fallback={this.props.fallback}>{this.props.children}</Suspense>;
  }
}

export function LazyOverlay({ children }: { children: ReactNode }) {
  return (
    <LazyRegion overlay fallback={
      <div role="status" className="fixed inset-0 z-50 grid place-items-center bg-black/15">
        <span className="rounded-xl bg-surface px-4 py-3 text-sm text-secondary shadow-sm">正在打开…</span>
      </div>
    }>
      {children}
    </LazyRegion>
  );
}
