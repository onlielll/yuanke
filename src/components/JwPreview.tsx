import type { ApplyJwImportInput, JwImportPreview, JwCourse } from "@/types/ipc";

const courseLabel = (c: JwCourse) =>
  `${c.courseName} ${c.code}${c.recommendedJxbIds.length ? ` · 推荐 ${c.recommendedJxbIds.length} 班` : ""}`;

export function JwPreview({
  data,
  checkedTimes,
  setCheckedTimes,
  mode,
  setMode,
  differentTerm,
  hasCourses,
  onClear,
}: {
  data: JwImportPreview;
  checkedTimes: Set<string>;
  setCheckedTimes: (next: Set<string>) => void;
  mode: ApplyJwImportInput["mode"];
  setMode: (mode: ApplyJwImportInput["mode"]) => void;
  differentTerm: boolean;
  hasCourses: boolean;
  onClear?: () => void;
}) {
  const fresh = mode === "new_plan";
  const formatCode = (code: string) => {
    const name = data.courseNamesByCode?.[code];
    return name ? `${name} ${code}` : code;
  };
  const totalLessons = data.matchedCourses.reduce((n, c) => n + c.matchedLessonCount, 0);
  const columns = [
    ["将新增", (fresh ? data.matchedCourses : data.toAddCourses).map(courseLabel)],
    ...(fresh
      ? []
      : [
          ["将校准班次", data.toCalibrateCourses.map(courseLabel)],
          ["原有课程 · 已为你保留", data.keptExistingCourses.map(formatCode)],
        ]),
  ] as [string, string[]][];
  const picks = fresh ? data.selectedFromJw.filter((s, i, list) => list.findIndex(p => p.code === s.code) === i) : data.autoPickPreview;

  return (
    <section className="space-y-2.5 rounded-xl border border-border bg-surface p-3 text-xs leading-relaxed break-words [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-semibold text-foreground">
          {data.sourceLabel} · {data.termLabel}
          {data.phase ? `（${data.phase}）` : ""} · 匹配 {data.matchedCourses.length} 门课，{totalLessons} 个班次
        </div>
        {onClear && (
          <button
            type="button"
            onClick={onClear}
            className="shrink-0 text-[11px] font-medium text-muted hover:text-foreground underline cursor-pointer"
          >
            清空重贴
          </button>
        )}
      </div>

      {data.isPartialCopy && (
        <p className="rounded-lg border border-warn/30 bg-warn-soft px-2.5 py-2 text-warn">
          检测到{data.partialReason}，可能只复制了部分课表。建议回教务网按 Ctrl/Cmd+A 全选后重新复制，或先确认导入当前已识别的课程（原有课程不会被删除）。
        </p>
      )}

      {data.skippedTimes.length > 0 && (
        <p className="text-warn">时段或周次不完整，以下班次保留原时间，请复制完整课表后重试：{data.skippedTimes.join("、")}</p>
      )}
      {data.timeDiffs.length > 0 && (
        <section className="space-y-2 rounded-lg border border-warn/30 bg-warn-soft px-3 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <strong className="text-warn">发现 {data.timeDiffs.length} 个教学班与当前时间不同</strong>
            <label className="flex cursor-pointer items-center gap-1.5">
              <input type="checkbox" className="accent-accent"
                checked={checkedTimes.size === data.timeDiffs.length}
                onChange={e => setCheckedTimes(new Set(e.target.checked ? data.timeDiffs.map(d => d.jxbId) : []))} />
              全选
            </label>
          </div>
          <p className="text-secondary">确认导入后，将按教务新时间覆盖勾选班次，影响本学期的所有方案。</p>
          {data.timeDiffs.map(d => (
            <label key={d.jxbId} className="flex cursor-pointer items-start gap-2 border-t border-warn/20 pt-2">
              <input type="checkbox" className="mt-1 accent-accent" checked={checkedTimes.has(d.jxbId)}
                onChange={e => {
                  const next = new Set(checkedTimes);
                  if (e.target.checked) next.add(d.jxbId);
                  else next.delete(d.jxbId);
                  setCheckedTimes(next);
                }} />
              <span className="min-w-0">
                <span className="block font-medium">{d.courseName} · {d.teacher} <span className="text-muted">{d.jxbmc}</span></span>
                <span className="block text-secondary">原时间　{d.oldScheduleText}</span>
                <span className="block font-medium text-accent">{d.restoreCatalog ? "恢复课程库时间" : "教务新时间"}　{d.newScheduleText}</span>
              </span>
            </label>
          ))}
        </section>
      )}

      {differentTerm ? (
        <p className="rounded-lg bg-warn-soft px-2.5 py-1.5 text-warn">
          粘贴内容与当前方案学期不同，确认后将为你新建独立方案（原方案保持不变）。
        </p>
      ) : (
        hasCourses && (
          <div className="flex flex-wrap gap-x-4 gap-y-1.5 rounded-lg bg-surface-subtle/60 px-2.5 py-2">
            {(["calibrate", "new_plan"] as const).map((value) => (
              <label key={value} className="flex items-center gap-1.5 cursor-pointer select-none text-foreground">
                <input
                  type="radio"
                  name="jwMode"
                  className="accent-accent"
                  checked={mode === value}
                  onChange={() => setMode(value)}
                />
                {value === "calibrate" ? "无损校准当前方案（推荐，保留已选老师与通识课）" : "新建独立方案"}
              </label>
            ))}
          </div>
        )
      )}

      <div className={fresh ? "" : "grid gap-2 sm:grid-cols-3"}>
        {columns.map(([label, items]) => (
          <div key={label} className="min-w-0 rounded-lg border border-border/70 bg-surface-subtle/40 p-2">
            <div className="mb-1 font-medium text-foreground">
              {label} · {items.length}
            </div>
            {items.length === 0 ? (
              <p className="text-[11px] text-muted">无</p>
            ) : (
              <div className="max-h-32 space-y-0.5 overflow-y-auto text-[11.5px] text-secondary">
                {items.map((item) => (
                  <p key={item}>{item}</p>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>

      {!fresh && data.outOfRecommendationPicks.length > 0 && (
        <p className="text-warn">
          已选非本专业推荐班次（已保留原选择）：{data.outOfRecommendationPicks.map(formatCode).join("、")}
        </p>
      )}
      {!fresh && data.preservedPicks.length > 0 && (
        <p className="text-secondary">
          与教务侧栏不同（已保留本地所选老师）：{data.preservedPicks.map(formatCode).join("、")}
        </p>
      )}
      {picks.length > 0 && (
        <p className="text-secondary">
          将自动同步教务状态：{picks.map((p) => `${formatCode(p.code)}（${p.statusLabel}）`).join("、")}
        </p>
      )}
      {data.blocks.length > 0 && (
        <p className="text-secondary">
          板块占位（选定具体专项后自动收起）：
          {data.blocks
            .map((b) => `${b.title} 周${" 一二三四五六日"[b.day]} 第${b.startPeriod}–${b.endPeriod}节`)
            .join("、")}
        </p>
      )}
      {data.unmatchedItems.length > 0 && (
        <p className="text-warn">
          未在当前目录匹配到（暂不导入）：{data.unmatchedItems.join("、")}
        </p>
      )}
    </section>
  );
}
