import React from "react";
import { ChevronDown, X } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Refined vector YuanKe (源课) timetable-monogram mark harmonized with the warm Apple + Morandi palette.
 */
export function YuanKeLogo({ size = 32, className }: { size?: number; className?: string }) {
  const uid = React.useId().replace(/:/g, "");
  const bgId = `yk-bg-${uid}`;
  const indigoId = `yk-ind-${uid}`;
  const crimsonId = `yk-red-${uid}`;
  const pineId = `yk-pine-${uid}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={cn(
        "shrink-0 drop-shadow-[0_2px_4px_rgba(32,30,28,0.10)] dark:drop-shadow-[0_2px_5px_rgba(0,0,0,0.35)]",
        className
      )}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={bgId} x1="0" y1="0" x2="64" y2="64" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFFEFC" />
          <stop offset="100%" stopColor="#F2EEE8" />
        </linearGradient>
        <linearGradient id={indigoId} x1="9" y1="9" x2="26" y2="55" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#566694" />
          <stop offset="100%" stopColor="#414E73" />
        </linearGradient>
        <linearGradient id={crimsonId} x1="30" y1="9" x2="55" y2="36" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#D62B43" />
          <stop offset="100%" stopColor="#B21B31" />
        </linearGradient>
        <linearGradient id={pineId} x1="30" y1="39" x2="55" y2="55" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#43766B" />
          <stop offset="100%" stopColor="#315B52" />
        </linearGradient>
      </defs>
      {/* Warm ivory Apple squircle base */}
      <rect width="64" height="64" rx="16" fill={`url(#${bgId})`} />
      <rect
        x="0.75"
        y="0.75"
        width="62.5"
        height="62.5"
        rx="15.25"
        stroke="rgba(32,30,28,0.10)"
        strokeWidth="1.2"
      />
      {/* Left tall Morandi Indigo timetable block */}
      <rect x="9" y="9" width="16.5" height="46" rx="5" fill={`url(#${indigoId})`} />
      <rect x="13" y="15" width="8.5" height="2.4" rx="1.2" fill="rgba(255,255,255,0.45)" />
      <rect x="13" y="20.5" width="6" height="2.4" rx="1.2" fill="rgba(255,255,255,0.28)" />
      {/* Top-right SJTU Crimson hero block with sculpted checkmark */}
      <rect x="29.5" y="9" width="25.5" height="26.5" rx="6" fill={`url(#${crimsonId})`} />
      <path
        d="M36.2 22.4L40.3 26.6L48.8 17.6"
        stroke="#FFFFFF"
        strokeWidth="3.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* Bottom-right Morandi Pine timetable block */}
      <rect x="29.5" y="39.5" width="25.5" height="15.5" rx="5" fill={`url(#${pineId})`} />
      <rect x="34" y="46" width="11" height="2.4" rx="1.2" fill="rgba(255,255,255,0.45)" />
    </svg>
  );
}

/**
 * Apple HIG smooth sliding-pill segmented control (pure GPU transform transition).
 */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  className,
  size = "md",
}: {
  options: { value: T; label: string; icon?: React.ComponentType<{ className?: string }>; dot?: boolean }[];
  value: T;
  onChange: (value: T) => void;
  className?: string;
  size?: "sm" | "md";
}) {
  const activeIndex = Math.max(
    0,
    options.findIndex((o) => o.value === value)
  );
  const count = options.length;

  return (
    <div
      className={cn(
        "relative inline-grid shrink-0 rounded-lg border border-border bg-surface-subtle p-0.5 select-none",
        className
      )}
      style={{ gridTemplateColumns: `repeat(${count}, minmax(0, 1fr))` }}
    >
      {/* Sliding active pill */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute top-0.5 bottom-0.5 left-0.5 rounded-md bg-surface shadow-[0_1px_2px_rgba(0,0,0,0.08)] transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]"
        style={{
          width: `calc((100% - 4px) / ${count})`,
          transform: `translateX(${activeIndex * 100}%)`,
        }}
      />
      {options.map((opt) => {
        const Icon = opt.icon;
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            onClick={() => onChange(opt.value)}
            className={cn(
              "relative z-10 inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md font-medium transition-colors duration-150 cursor-pointer",
              size === "sm" ? "px-2.5 py-1 text-xs" : "px-3 py-1.5 text-xs",
              active ? "text-foreground" : "text-muted hover:text-foreground"
            )}
          >
            {Icon && <Icon className="h-3.5 w-3.5 shrink-0" />}
            <span>{opt.label}</span>
            {opt.dot && <span className="h-1.5 w-1.5 rounded-full bg-ok" />}
          </button>
        );
      })}
    </div>
  );
}

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "primary" | "secondary" | "ghost" | "danger" | "outline";
  size?: "sm" | "md" | "lg" | "icon";
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = "secondary", size = "md", ...props }, ref) => {
    return (
      <button
        ref={ref}
        className={cn(
          "inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg font-medium transition-[background-color,border-color,color,transform,opacity] duration-150 active:scale-[0.985] select-none cursor-pointer disabled:opacity-40 disabled:pointer-events-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent",
          variant === "primary" &&
            "bg-accent text-white hover:opacity-92 active:opacity-85 shadow-[var(--shadow-control),inset_0_1px_0_rgba(255,255,255,0.2)]",
          variant === "secondary" &&
            "bg-surface-subtle text-foreground hover:bg-surface-subtle/80 border border-border",
          variant === "outline" &&
            "bg-surface text-foreground border border-border hover:bg-surface-subtle",
          variant === "ghost" &&
            "bg-transparent text-secondary hover:bg-surface-subtle hover:text-foreground",
          variant === "danger" &&
            "bg-bad-soft text-bad border border-bad/25 hover:bg-bad hover:text-white",
          size === "sm" && "h-7 px-2.5 text-xs",
          size === "md" && "h-8.5 px-3.5 text-[13px]",
          size === "lg" && "h-10 px-5 text-sm",
          size === "icon" && "h-8 w-8 p-0",
          className
        )}
        {...props}
      />
    );
  }
);
Button.displayName = "Button";

export function Card({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        "rounded-xl border border-border bg-surface shadow-[var(--shadow-card)] transition-colors duration-150",
        className
      )}
      {...props}
    />
  );
}

export function Badge({
  className,
  tone = "neutral",
  ...props
}: React.HTMLAttributes<HTMLSpanElement> & {
  tone?: "neutral" | "accent" | "ok" | "warn" | "bad";
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px] font-medium whitespace-nowrap",
        tone === "neutral" && "bg-surface-subtle text-secondary",
        tone === "accent" && "bg-accent-soft text-accent",
        tone === "ok" && "bg-ok-soft text-ok",
        tone === "warn" && "bg-warn-soft text-warn",
        tone === "bad" && "bg-bad-soft text-bad",
        className
      )}
      {...props}
    />
  );
}

export const Input = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(({ className, ...props }, ref) => (
  <input
    ref={ref}
    className={cn(
      "h-8.5 w-full min-w-0 rounded-lg border border-border bg-surface px-3 text-[13px] text-foreground placeholder:text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20 transition-colors disabled:opacity-50",
      className
    )}
    {...props}
  />
));
Input.displayName = "Input";

export const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement>
>(({ className, ...props }, ref) => (
  <textarea
    ref={ref}
    className={cn(
      "w-full rounded-lg border border-border bg-surface px-3 py-2 text-[13px] text-foreground placeholder:text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20 transition-colors disabled:opacity-50",
      className
    )}
    {...props}
  />
));
Textarea.displayName = "Textarea";

export const Select = React.forwardRef<
  HTMLSelectElement,
  React.SelectHTMLAttributes<HTMLSelectElement> & { wrapperClassName?: string }
>(({ className, wrapperClassName, children, ...props }, ref) => (
  <div className={cn("relative inline-flex items-center", wrapperClassName)}>
    <select
      ref={ref}
      className={cn(
        "h-8.5 w-full appearance-none rounded-lg border border-border bg-surface pl-3 pr-8 text-[13px] font-medium text-foreground focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20 transition-colors cursor-pointer disabled:opacity-50",
        className
      )}
      {...props}
    >
      {children}
    </select>
    <ChevronDown className="pointer-events-none absolute right-2.5 h-3.5 w-3.5 text-muted" />
  </div>
));
Select.displayName = "Select";

const overlayStack: HTMLElement[] = [];

export function useOverlay(open: boolean, onClose: () => void) {
  const dialogRef = React.useRef<HTMLDivElement>(null);
  const closeRef = React.useRef(onClose);
  React.useLayoutEffect(() => { closeRef.current = onClose; }, [onClose]);

  React.useLayoutEffect(() => {
    const container = dialogRef.current;
    if (!open || !container) return;
    overlayStack.push(container);
    document.documentElement.classList.add("yuanke-overlay-open");
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusables = () =>
      Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        ) ?? []
      ).filter((el) => el.offsetParent !== null);

    // Move initial focus inside the modal if it's currently outside
    if (!container.contains(document.activeElement)) {
      (focusables()[0] ?? container).focus({ preventScroll: true });
    }

    const handler = (e: KeyboardEvent) => {
      if (overlayStack.at(-1) !== container) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!e.repeat) closeRef.current();
        return;
      }
      if (e.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) {
        e.preventDefault();
        dialogRef.current?.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey) {
        if (!active || active === first || !dialogRef.current?.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (!active || active === last || !dialogRef.current?.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", handler);
    return () => {
      window.removeEventListener("keydown", handler);
      const wasTop = overlayStack.at(-1) === container;
      const idx = overlayStack.indexOf(container);
      if (idx !== -1) overlayStack.splice(idx, 1);
      if (overlayStack.length === 0) {
        document.documentElement.classList.remove("yuanke-overlay-open");
      }
      if (wasTop && prevFocus?.isConnected) prevFocus.focus({ preventScroll: true });
    };
  }, [open]);

  return dialogRef;
}

export function Modal({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  maxWidth = "max-w-2xl",
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  maxWidth?: string;
}) {
  const dialogRef = useOverlay(open, onClose);
  const titleId = React.useId();

  if (!open) return null;

  return (
    <div
      className="backdrop-enter fixed inset-0 z-50 flex items-center justify-center bg-black/48 p-2 sm:p-5"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={cn(
          "modal-enter flex max-h-[calc(100dvh-1rem)] sm:max-h-[88dvh] w-full flex-col overflow-hidden rounded-2xl border border-border bg-surface shadow-[0_24px_60px_rgba(0,0,0,0.32)] focus:outline-none",
          maxWidth
        )}
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <h2 id={titleId} className="text-[15px] font-semibold tracking-tight text-foreground">{title}</h2>
            {subtitle && <p className="mt-0.5 text-xs text-muted">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-muted hover:bg-surface-subtle hover:text-foreground cursor-pointer transition-colors"
            aria-label="关闭"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">{children}</div>
        {footer && (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border bg-surface-subtle/40 px-5 py-3">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
