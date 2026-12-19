import React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookmarkCheck,
  Check,
  CopyPlus,
  GitCompare,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { auditClipboardText } from "@/lib/jwPasteParser";
import { applyParsedAuditToDraft, parseLotteryAuditText } from "@/lib/trialAuditParser";
import { api } from "@/lib/tauri";
import { buildDisambiguatedPlanLabels } from "@/lib/timetable";
import { extractErrorMessage } from "@/lib/utils";
import type {
  CatalogLesson,
  TrialSnapshot,
  LotteryAuditState,
  LotteryAuditStatus,
  WatchlistSchedulePayload,
  WatchlistSummary,
} from "@/types/ipc";
import { Badge, Button, Card, Input, Modal, Select } from "@/components/ui/primitives";

const STATUS_OPTIONS: Array<{ id: LotteryAuditStatus; label: string; tone: "neutral" | "ok" | "warn" | "bad" }> = [
  { id: "unreviewed", label: "还没核对", tone: "neutral" },
  { id: "matched", label: "与计划一致", tone: "ok" },
  { id: "switched", label: "换了班", tone: "warn" },
  { id: "dropped", label: "未选中", tone: "bad" },
];

function QuickAudit({
  snapshot, lessons, draft, disabled, onFill,
}: {
  snapshot: TrialSnapshot;
  lessons: CatalogLesson[];
  draft: LotteryAuditState;
  disabled: boolean;
  onFill: (draft: LotteryAuditState) => void;
}) {
  const [expanded, setExpanded] = React.useState(false);
  const [text, setText] = React.useState("");
  const [dropMissing, setDropMissing] = React.useState(false);
  const parsed = React.useMemo(() => parseLotteryAuditText(text, snapshot, lessons), [text, snapshot, lessons]);
  const { matchedCodes, switchedItems, extraCodes, missingCodes, droppedCodes = [] } = parsed;
  const bare = matchedCodes.filter(item => !item.exactClass).map(item => item.code);
  const recognized = matchedCodes.length + switchedItems.length + extraCodes.length + droppedCodes.length;

  return (
    <div className="space-y-2 text-xs">
      <Button size="sm" variant="outline" aria-expanded={expanded} onClick={() => {
        setExpanded(!expanded);
        setDropMissing(false);
      }}>
        从粘贴文本快速识别
      </Button>
      {expanded && (
        <div className="space-y-2 rounded-xl border border-border bg-surface-subtle/50 p-3">
          <textarea
            rows={3}
            className="block w-full resize-y rounded-lg border border-border bg-surface p-2 text-foreground"
            aria-label="已选课号或教学班名称"
            placeholder="直接粘贴教务系统里的已选课号或教学班名称，如 (2026-2027-1)-CS0501-03 或 CS0501"
            value={text}
            onPaste={e => {
              const html = e.clipboardData.getData("text/html");
              if (!/right_jxb_id|data-jxb_id|jxbmc|timetable_con|<tr\b|<li\b/i.test(html)) return;
              e.preventDefault();
              const field = e.currentTarget;
              setText(text.slice(0, field.selectionStart) + auditClipboardText(html) + text.slice(field.selectionEnd));
              setDropMissing(false);
            }}
            onChange={e => {
              setText(e.target.value);
              setDropMissing(false);
            }}
          />
          <p role="status">
            匹配 {matchedCodes.length} 门 / 换班 {switchedItems.length} 门 / 未选中 {droppedCodes.length} 门 / 新增 {extraCodes.length} 门 / 文本未提及 {missingCodes.length} 门
          </p>
          {parsed.unresolvedCodes && (
            <p className="text-warn">结果待定或班次不明，请手动核对：{parsed.unresolvedCodes.join("、")}</p>
          )}
          {bare.length > 0 && <p className="text-warn">仅匹配课号，请核对班次：{bare.join("、")}</p>}
          {extraCodes.length > 0 && <p className="text-secondary">新增课号：{extraCodes.join("、")}</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex items-center gap-1.5">
              <input type="checkbox" className="accent-accent" checked={dropMissing}
                onChange={e => setDropMissing(e.target.checked)} />
              把文本中未出现的课标为「落选」
            </label>
            <Button size="sm" disabled={disabled || !recognized} onClick={() => {
              onFill(applyParsedAuditToDraft(draft, parsed, { markMissingAsDropped: dropMissing }));
              setExpanded(false);
              setDropMissing(false);
              setText("");
            }}>
              填入下方核对列表
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function computePlanMetrics(schedule: WatchlistSchedulePayload) {
  let pickedCount = 0;
  let credits = 0;
  const earlyDays = new Set<number>();
  const weekendDays = new Set<number>();
  for (const e of schedule.entries) {
    const p = e.offeredClasses.find((c) => c.picked);
    if (!p) continue;
    pickedCount++;
    credits += e.credit || p.lesson.credit || 0;
    for (const s of p.lesson.timeSlots) {
      if (s.startPeriod <= 2) earlyDays.add(s.day);
      if (s.day >= 6) weekendDays.add(s.day);
    }
  }
  return {
    total: schedule.entries.length,
    pickedCount,
    credits: Number(credits.toFixed(1)),
    earlyDays: earlyDays.size,
    weekendDays: weekendDays.size,
  };
}

export function TrialAuditModal({
  open,
  initialTab = "trial",
  schedule,
  plans,
  onClose,
  onOpenPlan,
  onApplied,
}: {
  open: boolean;
  initialTab?: "trial" | "compare";
  schedule: WatchlistSchedulePayload | null;
  plans: WatchlistSummary[];
  onClose: () => void;
  onOpenPlan: (id: string) => void;
  onApplied: (switchToRush?: boolean) => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const [tab, setTab] = React.useState<"trial" | "compare">(initialTab);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState<{ ok: boolean; text: string } | null>(null);
  const [confirmOverwrite, setConfirmOverwrite] = React.useState(false);
  const [extraInput, setExtraInput] = React.useState("");
  const [addDroppedToRush, setAddDroppedToRush] = React.useState(true);
  const [copyName, setCopyName] = React.useState("");
  const [comparePlanId, setComparePlanId] = React.useState("");
  const [showSameRows, setShowSameRows] = React.useState(false);

  const currentPlanName = plans.find((p) => p.id === schedule?.watchlistId)?.name ?? "";

  React.useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setMessage(null);
    setConfirmOverwrite(false);
    setExtraInput("");
    setCopyName(currentPlanName ? `${currentPlanName}（副本）` : "备选方案");
  }, [open, initialTab, schedule?.watchlistId]);

  const watchlistId = schedule?.watchlistId ?? "";

  const snapshotQuery = useQuery({
    queryKey: ["trial-snapshot", watchlistId],
    queryFn: () => api.getTrialSnapshot(watchlistId),
    enabled: open && Boolean(watchlistId),
  });

  const auditQuery = useQuery({
    queryKey: ["lottery-audit", watchlistId],
    queryFn: () => api.getLotteryAudit(watchlistId),
    enabled: open && Boolean(watchlistId),
  });

  const [draftAudit, setDraftAudit] = React.useState<LotteryAuditState | null>(null);
  const draftDirtyRef = React.useRef(false);

  React.useEffect(() => {
    if (!open) {
      draftDirtyRef.current = false;
    }
  }, [open, watchlistId]);

  const termMismatch = snapshotQuery.data && snapshotQuery.data.termId !== schedule?.termId;
  const auditLoaded = snapshotQuery.isSuccess && auditQuery.isSuccess && !termMismatch;

  React.useEffect(() => {
    if (!open || !watchlistId || !auditLoaded) return;
    if (draftDirtyRef.current) return;
    if (auditQuery.data) {
      setDraftAudit(auditQuery.data);
    } else if (snapshotQuery.data) {
      setDraftAudit({
        watchlistId,
        termId: snapshotQuery.data.termId,
        updatedAt: new Date().toISOString(),
        items: {},
        extraCodes: [],
      });
    } else {
      setDraftAudit(null);
    }
  }, [open, watchlistId, auditLoaded, auditQuery.data, snapshotQuery.data]);

  const missingSnapshotCodes = React.useMemo(() => {
    if (!snapshotQuery.data || !schedule) return [] as string[];
    const present = new Set(schedule.entries.map((e) => e.code));
    return snapshotQuery.data.entries
      .map((e) => e.code)
      .filter((code) => !present.has(code));
  }, [snapshotQuery.data, schedule]);

  const removedLessonsQuery = useQuery({
    queryKey: [
      "audit-removed-lessons",
      snapshotQuery.data?.termId ?? "",
      missingSnapshotCodes.join(","),
    ],
    queryFn: async () => {
      const termId = snapshotQuery.data?.termId;
      if (!termId || missingSnapshotCodes.length === 0) return {};
      const entries = await Promise.all(
        missingSnapshotCodes.map(async (code) => {
          const res = await api.queryCatalogLessons({ termId, code, limit: 200 });
          return [code, res.items] as const;
        })
      );
      return Object.fromEntries(entries);
    },
    enabled: open && Boolean(snapshotQuery.data?.termId) && missingSnapshotCodes.length > 0,
  });

  const auditLessons = React.useMemo(() => [
    ...(schedule?.entries.flatMap(entry => entry.offeredClasses.map(item => item.lesson)) ?? []),
    ...Object.values(removedLessonsQuery.data ?? {}).flat(),
  ], [schedule, removedLessonsQuery.data]);

  const sameTermPlans = React.useMemo(
    () =>
      plans.filter(
        (p) =>
          p.id !== watchlistId &&
          Boolean(p.termId) &&
          p.termId === schedule?.termId
      ),
    [plans, watchlistId, schedule?.termId]
  );

  React.useEffect(() => {
    if (!comparePlanId || !sameTermPlans.some((p) => p.id === comparePlanId)) {
      setComparePlanId(sameTermPlans[0]?.id ?? "");
    }
  }, [sameTermPlans, comparePlanId]);

  const comparePlan = sameTermPlans.find((p) => p.id === comparePlanId) ?? null;

  const compareScheduleQuery = useQuery({
    queryKey: ["watchlist-schedule", comparePlanId, comparePlan?.termId ?? null],
    queryFn: () => api.getWatchlistSchedule(comparePlanId, comparePlan?.termId ?? null),
    enabled: open && tab === "compare" && Boolean(comparePlanId),
  });

  const planLabels = React.useMemo(() => buildDisambiguatedPlanLabels(plans), [plans]);
  const snapshot = snapshotQuery.data ?? null;

  const handleSaveSnapshot = async (overwrite: boolean) => {
    if (!watchlistId) return;
    setBusy(true);
    setMessage(null);
    try {
      await api.saveTrialSnapshot(watchlistId, overwrite);
      setConfirmOverwrite(false);
      draftDirtyRef.current = false;
      setDraftAudit(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["trial-snapshot", watchlistId] }),
        queryClient.invalidateQueries({ queryKey: ["lottery-audit", watchlistId] }),
      ]);
      setMessage({ ok: true, text: overwrite ? "海选前留档已更新，旧核对记录已重置。" : "已留档，之后改当前课表不会影响这份记录。" });
    } catch (e) {
      const msg = extractErrorMessage(e);
      if (!overwrite && /覆盖|已存在|已有/.test(msg)) {
        setConfirmOverwrite(true);
      } else {
        setMessage({ ok: false, text: msg });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteSnapshot = async () => {
    if (!watchlistId) return;
    setBusy(true);
    setMessage(null);
    try {
      await api.deleteTrialSnapshot(watchlistId);
      draftDirtyRef.current = false;
      setDraftAudit(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["trial-snapshot", watchlistId] }),
        queryClient.invalidateQueries({ queryKey: ["lottery-audit", watchlistId] }),
      ]);
      setMessage({ ok: true, text: "已清除海选留档与核对记录。" });
    } catch (e) {
      setMessage({ ok: false, text: extractErrorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  const setCourseStatus = (code: string, status: LotteryAuditStatus, actualJxbId?: string | null) => {
    if (!snapshot || busy) return;
    draftDirtyRef.current = true;
    setDraftAudit((prev) => {
      const base: LotteryAuditState = prev ?? {
        watchlistId,
        termId: snapshot.termId,
        updatedAt: new Date().toISOString(),
        items: {},
        extraCodes: [],
      };
      const resolvedJxbId =
        status === "switched"
          ? actualJxbId !== undefined
            ? actualJxbId
            : (base.items[code]?.actualJxbId ?? null)
          : null;
      return {
        ...base,
        updatedAt: new Date().toISOString(),
        items: {
          ...base.items,
          [code]: {
            ...base.items[code],
            status,
            actualJxbId: resolvedJxbId,
          },
        },
      };
    });
  };

  const handleAddExtraCodes = () => {
    if (busy) return;
    const parsed = extraInput
      .toUpperCase()
      .split(/[\s,，;；]+/)
      .map((s) => s.trim())
      .filter((s) => /^[A-Z]{2,6}\d{3,4}[A-Z0-9]{0,4}$/.test(s));
    if (parsed.length === 0 || !snapshot) return;
    draftDirtyRef.current = true;
    setDraftAudit((prev) => {
      const base: LotteryAuditState = prev ?? {
        watchlistId,
        termId: snapshot.termId,
        updatedAt: new Date().toISOString(),
        items: {},
        extraCodes: [],
      };
      return {
        ...base,
        extraCodes: Array.from(new Set([...base.extraCodes, ...parsed])),
      };
    });
    setExtraInput("");
  };

  const handleSaveAuditOnly = async () => {
    if (!draftAudit || !auditLoaded) return;
    setBusy(true);
    setMessage(null);
    try {
      await api.saveLotteryAudit(draftAudit);
      draftDirtyRef.current = false;
      await queryClient.invalidateQueries({ queryKey: ["lottery-audit", watchlistId] });
      setMessage({ ok: true, text: "核对进度已保存。" });
    } catch (e) {
      setMessage({ ok: false, text: extractErrorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleApplyAudit = async () => {
    if (!draftAudit || !watchlistId || !auditLoaded) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await api.applyLotteryAuditToPlan(watchlistId, {
        addDroppedToRush,
        audit: draftAudit,
      });
      draftDirtyRef.current = false;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["lottery-audit", watchlistId] }),
        queryClient.invalidateQueries({ queryKey: ["rush-plan", watchlistId] }),
      ]);
      await onApplied(addDroppedToRush && res.addedToRushCount > 0);
      setMessage({
        ok: true,
        text: `已更新当前方案：换班 ${res.switchedCount} 门 · 补加 ${res.addedExtraCount} 门${res.addedToRushCount > 0 ? ` · ${res.addedToRushCount} 门未选中已加入抢选清单` : ""}。`,
      });
    } catch (e) {
      setMessage({ ok: false, text: extractErrorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleDuplicate = async () => {
    if (!watchlistId || !copyName.trim()) return;
    setBusy(true);
    setMessage(null);
    try {
      const created = await api.duplicateWatchlist(watchlistId, copyName.trim());
      await queryClient.invalidateQueries({ queryKey: ["watchlists"] });
      setMessage({ ok: true, text: `已复制为新方案「${created.name}」。` });
      setComparePlanId(created.id);
    } catch (e) {
      setMessage({ ok: false, text: extractErrorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  const summaryCounts = React.useMemo(() => {
    const items = draftAudit?.items ?? {};
    let switched = 0;
    let dropped = 0;
    let matched = 0;
    for (const v of Object.values(items)) {
      if (v.status === "switched") switched++;
      else if (v.status === "dropped") dropped++;
      else if (v.status === "matched") matched++;
    }
    return { switched, dropped, matched, extra: draftAudit?.extraCodes.length ?? 0 };
  }, [draftAudit]);

  const compareRows = React.useMemo(() => {
    if (!schedule || !compareScheduleQuery.data) return [];
    const leftMap = new Map(schedule.entries.map((e) => [e.code, e]));
    const rightMap = new Map(compareScheduleQuery.data.entries.map((e) => [e.code, e]));
    const allCodes = Array.from(new Set([...leftMap.keys(), ...rightMap.keys()]));
    return allCodes.map((code) => {
      const l = leftMap.get(code) ?? null;
      const r = rightMap.get(code) ?? null;
      const lp = l?.offeredClasses.find((c) => c.picked) ?? null;
      const rp = r?.offeredClasses.find((c) => c.picked) ?? null;
      const same = Boolean(l && r && (lp?.lesson.jxbId ?? null) === (rp?.lesson.jxbId ?? null));
      return {
        code,
        name: l?.courseName || r?.courseName || code,
        l,
        r,
        lp,
        rp,
        same,
      };
    });
  }, [schedule, compareScheduleQuery.data]);

  if (!schedule) return null;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="海选核对与方案对比"
      subtitle="海选前先留个档，出结果后逐门对照；也能复制方案对比不同排法"
      maxWidth="max-w-3xl"
    >
      <div className="space-y-4">
        {/* Tabs */}
        <div className="flex items-center gap-1.5 border-b border-border pb-3">
          <Button
            size="sm"
            variant={tab === "trial" ? "primary" : "outline"}
            onClick={() => {
              setTab("trial");
              setMessage(null);
            }}
          >
            <BookmarkCheck className="h-3.5 w-3.5" />
            海选留档与核对
          </Button>
          <Button
            size="sm"
            variant={tab === "compare" ? "primary" : "outline"}
            onClick={() => {
              setTab("compare");
              setMessage(null);
            }}
          >
            <GitCompare className="h-3.5 w-3.5" />
            复制与方案对比
          </Button>
        </div>

        {message && (
          <div
            className={`rounded-xl border px-3.5 py-2.5 text-xs ${
              message.ok
                ? "border-ok/30 bg-ok-soft text-ok"
                : "border-bad/30 bg-bad-soft text-bad"
            }`}
          >
            {message.text}
          </div>
        )}

        {tab === "trial" ? (
          <div className="space-y-4">
            {!snapshot ? (
              <Card className="p-5 text-center space-y-3">
                <div className="text-sm font-semibold text-foreground">
                  海选前先给当前方案留个档
                </div>
                <p className="mx-auto max-w-md text-xs leading-relaxed text-muted">
                  海选结束后教务系统会清空记录。现在留个档，出结果后回来逐门对照，没选上的课一键转入抢选清单。
                </p>
                <div className="pt-1">
                  <Button
                    variant="primary"
                    disabled={busy || schedule.entries.length === 0}
                    onClick={() => handleSaveSnapshot(false)}
                  >
                    <BookmarkCheck className="h-3.5 w-3.5" />
                    保存海选前留档
                  </Button>
                </div>
              </Card>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface-subtle/50 px-3.5 py-2.5 text-xs">
                  <div className="space-y-0.5">
                    <div className="font-semibold text-foreground">
                      已保存海选前留档（{snapshot.entries.length} 门课）
                    </div>
                    <div className="text-[11px] text-muted">
                      留档时间：{new Date(snapshot.savedAt).toLocaleString()} · {snapshot.termId.replace("_", " 第")}学期
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {confirmOverwrite ? (
                      <>
                        <Button size="sm" variant="primary" disabled={busy} onClick={() => handleSaveSnapshot(true)}>
                          确认覆盖旧留档
                        </Button>
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmOverwrite(false)}>
                          取消
                        </Button>
                      </>
                    ) : (
                      <Button size="sm" variant="outline" disabled={busy} onClick={() => setConfirmOverwrite(true)}>
                        <RotateCcw className="h-3.5 w-3.5" />
                        重新留档
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={handleDeleteSnapshot}
                      className="text-muted hover:text-bad"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>

                {termMismatch && <p className="text-warn">留档与当前方案学期不同，请切回原学期核对或重新留档。</p>}
                {draftAudit && !termMismatch && (
                  <QuickAudit
                    key={snapshot.savedAt}
                    snapshot={snapshot}
                    lessons={auditLessons}
                    draft={draftAudit}
                    disabled={busy || !auditLoaded || removedLessonsQuery.isFetching}
                    onFill={draft => {
                      draftDirtyRef.current = true;
                      setDraftAudit(draft);
                      setMessage({ ok: true, text: "已填入核对列表，请逐门确认后再保存。" });
                    }}
                  />
                )}

                {/* Per-course audit rows */}
                <div className="divide-y divide-border rounded-xl border border-border bg-surface">
                  {snapshot.entries.map((entry) => {
                    const item = draftAudit?.items[entry.code];
                    const status: LotteryAuditStatus = item?.status ?? "unreviewed";
                    const liveEntry = schedule.entries.find((e) => e.code === entry.code);
                    const offeredLessons = liveEntry
                      ? liveEntry.offeredClasses.map((oc) => oc.lesson)
                      : (removedLessonsQuery.data?.[entry.code] ?? []);
                    const editDisabled = busy || !auditLoaded;
                    return (
                      <div key={entry.code} className="p-3 space-y-2">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-xs font-semibold text-foreground">
                                {entry.courseName || entry.code}
                              </span>
                              <span className="font-mono text-[11px] text-muted">{entry.code}</span>
                            </div>
                            <div className="mt-0.5 text-[11px] text-muted">
                              海选计划：{entry.teacher || "未定班次"}
                              {entry.scheduleText ? ` · ${entry.scheduleText}` : ""}
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            {STATUS_OPTIONS.map((opt) => (
                              <button
                                key={opt.id}
                                type="button"
                                disabled={editDisabled || (opt.id === "matched" && !entry.pickedJxbId)}
                                onClick={() => setCourseStatus(entry.code, opt.id, item?.actualJxbId)}
                                className={`rounded-md border px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                                  status === opt.id
                                    ? opt.id === "matched"
                                      ? "border-ok bg-ok-soft text-ok"
                                      : opt.id === "switched"
                                        ? "border-warn bg-warn-soft text-warn"
                                        : opt.id === "dropped"
                                          ? "border-bad bg-bad-soft text-bad"
                                          : "border-accent bg-accent-soft text-accent"
                                    : "border-border bg-surface-subtle/50 text-secondary hover:text-foreground"
                                }`}
                              >
                                {opt.label}
                              </button>
                            ))}
                          </div>
                        </div>

                        {status === "switched" && offeredLessons.length > 0 && (
                          <div className="flex items-center gap-2 pt-0.5">
                            <span className="shrink-0 text-[11px] text-muted">实际选中的班：</span>
                            <Select
                              value={item?.actualJxbId ?? ""}
                              disabled={editDisabled}
                              onChange={(e) => setCourseStatus(entry.code, "switched", e.target.value || null)}
                              className="h-8 text-xs"
                            >
                              <option value="">请选择实际班次…</option>
                              {offeredLessons.map((lesson) => (
                                <option key={lesson.jxbId} value={lesson.jxbId}>
                                  {lesson.mainTeacher || lesson.teachers || "待定"} · {lesson.scheduleText || lesson.jxbmc}
                                </option>
                              ))}
                            </Select>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Extra courses from actual result */}
                <div className="rounded-xl border border-border bg-surface-subtle/40 p-3 space-y-2">
                  <div className="text-xs font-medium text-foreground">
                    海选结果里多出来的课程（可选）
                  </div>
                  <div className="flex items-center gap-2">
                    <Input
                      value={extraInput}
                      onChange={(e) => setExtraInput(e.target.value)}
                      placeholder="输入多出来的课号，例如 CS1501（空格分隔）"
                      className="h-8 text-xs"
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleAddExtraCodes();
                        }
                      }}
                    />
                    <Button size="sm" variant="outline" onClick={handleAddExtraCodes}>
                      <Plus className="h-3.5 w-3.5" />
                      添加
                    </Button>
                  </div>
                  {(draftAudit?.extraCodes.length ?? 0) > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {draftAudit!.extraCodes.map((code) => (
                        <span
                          key={code}
                          className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-2 py-0.5 font-mono text-xs"
                        >
                          {code}
                          <button
                            type="button"
                            onClick={() =>
                              setDraftAudit((prev) =>
                                prev
                                  ? { ...prev, extraCodes: prev.extraCodes.filter((c) => c !== code) }
                                  : prev
                              )
                            }
                            className="text-muted hover:text-bad cursor-pointer"
                            aria-label={`移除 ${code}`}
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {/* Apply bar */}
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface p-3">
                  <div className="space-y-1">
                    <div className="text-xs text-secondary">
                      一致 {summaryCounts.matched} · 换班 {summaryCounts.switched} · 未选中 {summaryCounts.dropped} · 补加 {summaryCounts.extra}
                    </div>
                    <label className="inline-flex items-center gap-1.5 text-xs text-foreground cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={addDroppedToRush}
                        onChange={(e) => setAddDroppedToRush(e.target.checked)}
                        className="accent-accent"
                      />
                      同时把「未选中」课程加入抢选清单（已中班次将锁定并标为完成）
                    </label>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button size="sm" variant="outline" disabled={busy || !auditLoaded} onClick={handleSaveAuditOnly}>
                      仅保存进度
                    </Button>
                    <Button size="sm" variant="primary" disabled={busy || !auditLoaded} onClick={handleApplyAudit}>
                      <Check className="h-3.5 w-3.5" />
                      应用到当前方案
                    </Button>
                  </div>
                </div>
              </>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            {/* Duplicate current plan */}
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-surface-subtle/50 p-3">
              <Input
                value={copyName}
                onChange={(e) => setCopyName(e.target.value)}
                placeholder="新副本方案名称"
                className="h-8 flex-1 min-w-[180px] text-xs"
              />
              <Button size="sm" variant="primary" disabled={busy || !copyName.trim()} onClick={handleDuplicate}>
                <CopyPlus className="h-3.5 w-3.5" />
                复制当前方案
              </Button>
            </div>

            {sameTermPlans.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border py-8 text-center text-xs text-muted">
                当前学期还没有其他方案可对照，点上方「复制当前方案」即可建一套副本单独改课。
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted">对照方案：</span>
                    <Select
                      value={comparePlanId}
                      onChange={(e) => setComparePlanId(e.target.value)}
                      className="h-8 w-56 text-xs"
                    >
                      {sameTermPlans.map((p) => (
                        <option key={p.id} value={p.id}>
                          {planLabels.get(p.id) ?? p.name}
                        </option>
                      ))}
                    </Select>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        if (comparePlanId) {
                          onOpenPlan(comparePlanId);
                          onClose();
                        }
                      }}
                    >
                      切去该方案
                    </Button>
                  </div>
                  <label className="inline-flex items-center gap-1.5 text-xs text-secondary cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={showSameRows}
                      onChange={(e) => setShowSameRows(e.target.checked)}
                      className="accent-accent"
                    />
                    显示相同课程
                  </label>
                </div>

                {compareScheduleQuery.data && (
                  <>
                    <div className="grid grid-cols-2 gap-3">
                      {[
                        { label: "当前方案", stats: computePlanMetrics(schedule) },
                        { label: "对照方案", stats: computePlanMetrics(compareScheduleQuery.data) },
                      ].map((side) => (
                        <Card key={side.label} className="p-3 space-y-1">
                          <div className="text-xs font-semibold text-foreground">{side.label}</div>
                          <div className="font-mono text-base font-semibold text-foreground">
                            {side.stats.credits} <span className="text-xs font-normal text-muted">学分</span>
                            <span className="ml-2 text-xs font-normal text-secondary">
                              已定 {side.stats.pickedCount}/{side.stats.total} 门
                            </span>
                          </div>
                          <div className="text-[11px] text-muted">
                            早八 {side.stats.earlyDays} 天 · 周末 {side.stats.weekendDays} 天
                          </div>
                        </Card>
                      ))}
                    </div>

                    <div className="divide-y divide-border rounded-xl border border-border bg-surface">
                      {compareRows
                        .filter((r) => showSameRows || !r.same)
                        .map((row) => (
                          <div key={row.code} className="p-3 space-y-1.5">
                            <div className="flex items-center gap-2">
                              <span className="text-xs font-semibold text-foreground">{row.name}</span>
                              <span className="font-mono text-[11px] text-muted">{row.code}</span>
                              <Badge tone={row.same ? "neutral" : "accent"}>
                                {row.same ? "相同" : !row.r ? "仅当前有" : !row.l ? "仅对照有" : "班次不同"}
                              </Badge>
                            </div>
                            <div className="grid grid-cols-2 gap-3 text-[11.5px] text-secondary">
                              <div>
                                {row.lp
                                  ? `${row.lp.lesson.mainTeacher || row.lp.lesson.teachers} · ${row.lp.lesson.scheduleText}`
                                  : row.l
                                    ? "未定班次"
                                    : "未加入"}
                              </div>
                              <div>
                                {row.rp
                                  ? `${row.rp.lesson.mainTeacher || row.rp.lesson.teachers} · ${row.rp.lesson.scheduleText}`
                                  : row.r
                                    ? "未定班次"
                                    : "未加入"}
                              </div>
                            </div>
                          </div>
                        ))}
                    </div>
                  </>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
