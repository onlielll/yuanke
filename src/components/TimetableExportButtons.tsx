import { useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { exportMenuPosition } from "@/lib/exportMenuPosition";
import { useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  CalendarPlus,
  Check,
  ChevronDown,
  Download,
  FileSpreadsheet,
  Image as ImageIcon,
  Loader2,
  Smartphone,
} from "lucide-react";
import { ActionTooltip, Input } from "@/components/ui/primitives";
import { api } from "@/lib/tauri";
import { courseColorMap, weekScopeLabel, type WeekScope } from "@/lib/timetable";
import { checkWebVersion, isChunkLoadError, notifyWebUpdateAvailable } from "@/lib/webVersionCheck";
import { cn } from "@/lib/utils";
import type { WatchlistSchedulePayload } from "@/types/ipc";

type ExportFormat = "ics" | "png" | "wallpaper";

const imageOptions = [
  { format: "png", icon: ImageIcon, title: "保存课表图片", subtitle: "高清长图 PNG，适合截图分享" },
  { format: "wallpaper", icon: Smartphone, title: "存为手机壁纸", subtitle: "9:19.5 锁屏留白 · 适配全面屏手机" },
] as const;

export function TimetableExportButtons({
  plan,
  schedule,
  onlyPicked = false,
  weekScope = "all",
  canExportExcel,
  onOpenExcel,
  canExportAiPack = false,
  onOpenAiPack,
}: {
  plan: string;
  schedule: WatchlistSchedulePayload | null;
  onlyPicked?: boolean;
  weekScope?: WeekScope;
  canExportExcel: boolean;
  onOpenExcel: () => void;
  canExportAiPack?: boolean;
  onOpenAiPack?: () => void;
}) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<ExportFormat | null>(null);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);
  const [askDate, setAskDate] = useState(false);
  const [date, setDate] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const dateId = useId();

  function closeMenu() {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  }

  const hasScheduleCourses = (schedule?.entries.length ?? 0) > 0;
  const hasImage = hasScheduleCourses || !!schedule?.blockPlaceholders?.length;
  const disabledAll = !hasImage && !canExportExcel;

  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!open || !menu || !trigger) return;
    const sidebar = document.querySelector("[data-plan-sidebar]");
    const position = () => {
      const { left, top, width } = exportMenuPosition(
        trigger.getBoundingClientRect(), document.documentElement.clientWidth, window.innerHeight,
        menu.offsetHeight, sidebar?.getBoundingClientRect().right,
      );
      Object.assign(menu.style, { left: `${left}px`, top: `${top}px`, width: `${width}px` });
    };
    let raf = 0;
    const schedulePosition = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        position();
      });
    };
    position();
    menu.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
    const observer = new ResizeObserver(schedulePosition);
    observer.observe(menu);
    if (sidebar) observer.observe(sidebar);
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menu.contains(event.target) && !trigger.contains(event.target)) closeMenu();
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        closeMenu();
      }
    };
    window.addEventListener("resize", schedulePosition, { passive: true });
    window.addEventListener("scroll", schedulePosition, { capture: true, passive: true });
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", keydown);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      observer.disconnect();
      window.removeEventListener("resize", schedulePosition);
      window.removeEventListener("scroll", schedulePosition, true);
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", keydown);
    };
  }, [open]);

  async function handleExport(format: ExportFormat) {
    if (!schedule || !hasImage) {
      setMessage({ text: "当前方案还没有课程，请先导入或添加课程。", ok: false });
      return;
    }
    setBusy(format);
    setMessage(null);
    try {
      let blob: Blob;
      let note = "";
      if (format !== "ics") {
        const { imageBlocks, timetableImage, timetableWallpaperImage } = await import("@/lib/timetableImageExport");
        const blocks = imageBlocks(schedule, onlyPicked, weekScope);
        if (!blocks.length) {
          setMessage({ text: "当前筛选范围内没有可导出的课表时段。", ok: false });
          return;
        }
        const colors = courseColorMap(schedule.entries);
        const render = format === "wallpaper" ? timetableWallpaperImage : timetableImage;
        blob = await render(plan, schedule.termId, schedule.entries, blocks, colors, weekScope);
      } else {
        const { buildCalendar, isTermMonday } = await import("@/lib/icsExport");
        if (!schedule.entries.some((entry) => entry.offeredClasses.some((c) => c.picked))) {
          setMessage({ text: "请先在课表里选定班次，再导入手机日历。", ok: false });
          return;
        }
        let firstDay = date;
        if (!askDate) {
          const terms = await client
            .fetchQuery({
              queryKey: ["catalog-semesters"],
              queryFn: ({ signal }) => api.listCatalogSemesters(false, signal),
              retry: false,
            })
            .catch(() => []);
          firstDay = terms.find((term) => term.termId === schedule.termId)?.firstDay ?? "";
        }
        if (!isTermMonday(firstDay)) {
          setAskDate(true);
          setMessage({
            text: askDate
              ? "请选择开学第一周的周一。"
              : "该学期暂无开学日期，请选择第一周周一后再试。",
            ok: false,
          });
          return;
        }
        const calendar = buildCalendar(schedule, firstDay);
        blob = new Blob([calendar.content], { type: "text/calendar;charset=utf-8" });
        note = `共 ${calendar.eventCount} 次课，可在系统日历打开。`;
        if (calendar.unscheduledCount) {
          note += `另有 ${calendar.unscheduledCount} 门时间待定。`;
        }
      }
      const { saveTimetable } = await import("@/lib/saveTimetable");
      const scopeTag = format !== "ics" ? weekScopeLabel(weekScope) : "";
      const baseName = scopeTag ? `${plan}-${scopeTag}` : plan;
      const saved = format === "wallpaper"
        ? await saveTimetable(`${baseName}-手机壁纸`, "png", blob)
        : await saveTimetable(baseName, format, blob);
      if (saved) {
        setAskDate(false);
        setMessage({
          text: format === "wallpaper" ? "手机锁屏壁纸已保存"
            : format === "png" ? "高清课表图片已保存" : `日历文件已保存 · ${note}`,
          ok: true,
        });
      }
    } catch (error) {
      if (isChunkLoadError(error)) {
        const res = typeof __APP_BUILD_ID__ === "string"
          ? await checkWebVersion(__APP_BUILD_ID__)
          : "unavailable";
        if (res === "available") {
          notifyWebUpdateAvailable();
          setMessage({ text: "源课刚发布新版，刷新页面后再导出即可。", ok: false });
          return;
        }
      }
      setMessage({
        text:
          error instanceof Error && /[\u3400-\u9fff]/.test(error.message)
            ? error.message
            : "导出未完成，请重试。",
        ok: false,
      });
    } finally {
      setBusy(null);
    }
  }

  return (
    <ActionTooltip
      align="right"
      disabled={open}
      tip="保存课表图片、日历文件、Excel 或 AI 选课包"
    >
      <div className="shrink-0">
        <button
          type="button"
          ref={triggerRef}
          disabled={disabledAll}
          onClick={() => open ? closeMenu() : setOpen(true)}
          aria-expanded={open}
          aria-haspopup="menu"
          className={cn(
            "inline-flex h-7.5 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-2.5 text-xs font-medium transition-colors duration-150 select-none cursor-pointer disabled:opacity-40 disabled:pointer-events-none",
            open
              ? "border-accent/40 bg-accent-soft text-accent"
              : "border-border bg-surface-subtle text-foreground hover:bg-surface-subtle/80"
          )}
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Download className="h-3.5 w-3.5" />
          )}
          <span>导出</span>
          <ChevronDown
            className={cn("h-3 w-3 opacity-65 transition-transform duration-150", open && "rotate-180")}
          />
        </button>

      {open && createPortal(
        <div
          ref={menuRef}
          role="menu"
          className="fixed z-40 w-68 max-h-[calc(100vh-24px)] overflow-y-auto rounded-xl border border-border bg-surface p-1.5 shadow-[0_8px_28px_rgba(32,30,28,0.12)] dark:shadow-[0_10px_30px_rgba(0,0,0,0.45)]"
        >
          {imageOptions.map(({ format, icon: Icon, title, subtitle }) => (
            <button
              key={format}
              type="button"
              role="menuitem"
              disabled={!!busy || !hasImage}
              onClick={() => handleExport(format)}
              className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-surface-subtle disabled:opacity-45 disabled:pointer-events-none cursor-pointer"
            >
              <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
                {busy === format ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Icon className="h-3.5 w-3.5" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-semibold text-foreground">{title}</span>
                <span className="block text-[11px] text-muted">{subtitle}</span>
              </span>
            </button>
          ))}

          <button
            type="button"
            role="menuitem"
            disabled={!!busy || !hasScheduleCourses}
            onClick={() => handleExport("ics")}
            className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-surface-subtle disabled:opacity-45 disabled:pointer-events-none cursor-pointer"
          >
            <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-ok-soft text-ok">
              {busy === "ics" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <CalendarPlus className="h-3.5 w-3.5" />
              )}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-semibold text-foreground">导入手机日历</span>
              <span className="block text-[11px] text-muted">生成 .ics 校历日程（含单双周）</span>
            </span>
          </button>

          <div className="my-1 border-t border-border" />

          <button
            type="button"
            role="menuitem"
            disabled={!!busy || !canExportExcel}
            onClick={() => {
              closeMenu();
              onOpenExcel();
            }}
            className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-surface-subtle disabled:opacity-45 disabled:pointer-events-none cursor-pointer"
          >
            <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-surface-subtle text-secondary">
              <FileSpreadsheet className="h-3.5 w-3.5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-semibold text-foreground">导出表格与评价</span>
              <span className="block text-[11px] text-muted">
                {canExportExcel ? "Excel 课表与课程评分" : "连接选课社区同步评分后导出"}
              </span>
            </span>
          </button>

          {onOpenAiPack && (
            <button
              type="button"
              role="menuitem"
              disabled={!!busy || !canExportAiPack}
              onClick={() => {
                closeMenu();
                onOpenAiPack();
              }}
              className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-surface-subtle disabled:opacity-45 disabled:pointer-events-none cursor-pointer"
            >
              <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent-soft/75 text-accent">
                <Bot className="h-3.5 w-3.5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-semibold text-foreground">AI 选课分析包</span>
                <span className="block text-[11px] text-muted">
                  {canExportAiPack ? "整理评价发给 DeepSeek、Kimi 帮挑课" : "连接选课社区并同步评分后可用"}
                </span>
              </span>
            </button>
          )}

          {askDate && (
            <div className="mt-1.5 border-t border-border px-2 pt-2 pb-1 space-y-1.5">
              <label htmlFor={dateId} className="block text-[11px] font-medium text-secondary">
                选择开学第一周的周一
              </label>
              <Input
                id={dateId}
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="h-7.5 text-xs"
              />
            </div>
          )}

          {message && (
            <div
              role="status"
              className={cn(
                "mt-1.5 flex items-start gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] leading-relaxed",
                message.ok ? "bg-ok-soft text-ok" : "bg-warn-soft text-warn"
              )}
            >
              {message.ok && <Check className="mt-0.5 h-3 w-3 shrink-0" />}
              <span>{message.text}</span>
            </div>
          )}
        </div>,
        document.body
      )}
      </div>
    </ActionTooltip>
  );
}
