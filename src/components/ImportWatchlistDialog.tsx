import React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ClipboardPaste,
  FileSpreadsheet,
  Globe,
  GraduationCap,
  Loader2,
  RefreshCw,
  School,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { api, isTauriRuntime, onJwExtracted, pickImportFile } from "@/lib/tauri";
import { previewExtractCourseCodes } from "@/lib/courseParser";
import { loadWatchlistCatalog } from "@/lib/watchlistQueries";
import { cn, extractErrorMessage } from "@/lib/utils";
import type { JwExtractedEvent } from "@/types/ipc";
import { Badge, Button, Input, Modal, Select, Textarea } from "@/components/ui/primitives";

export type ImportTab = "catalog" | "jw" | "paste" | "jcourse";

export function ImportWatchlistDialog({
  open,
  onClose,
  watchlistId,
  watchlistName,
  initialTermId,
  initialTab = "catalog",
  isOnboarding = false,
  hasJcourseKey,
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  watchlistId: string;
  watchlistName: string;
  initialTermId?: string;
  initialTab?: ImportTab;
  isOnboarding?: boolean;
  hasJcourseKey: boolean;
  onImported: (addedCodes: string[], autoSync: boolean) => void;
}) {
  const desktop = isTauriRuntime();
  const queryClient = useQueryClient();
  const availableTab = desktop || initialTab === "paste" ? initialTab : "catalog";
  const [tab, setTab] = React.useState<ImportTab>(availableTab);
  const [autoSync, setAutoSync] = React.useState(true);

  React.useEffect(() => {
    if (open) {
      setTab(availableTab);
    }
  }, [open, availableTab]);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [info, setInfo] = React.useState<string | null>(null);

  // Tab 1: Course+ Major / Class Catalog
  const [chosenTerm, setChosenTerm] = React.useState("");
  const [groupQuery, setGroupQuery] = React.useState("");
  const [debouncedGroupQuery, setDebouncedGroupQuery] = React.useState("");
  const [selectedGroup, setSelectedGroup] = React.useState<string | null>(null);
  const [includeLimited, setIncludeLimited] = React.useState(true);
  const [replaceExisting, setReplaceExisting] = React.useState(true);

  // Tab 2: Official i.sjtu.edu.cn Read-Only Window
  const [jwOpened, setJwOpened] = React.useState(false);
  const [jwResult, setJwResult] = React.useState<JwExtractedEvent | null>(null);

  // Tab 3: Paste or File
  const [rawText, setRawText] = React.useState("");
  const [extractedCodes, setExtractedCodes] = React.useState<string[]>([]);
  const [fileName, setFileName] = React.useState<string | null>(null);
  const fileParseSeqRef = React.useRef(0);

  React.useEffect(() => {
    if (open) return;
    fileParseSeqRef.current += 1;
    setError(null);
    setInfo(null);
    setChosenTerm("");
    setSelectedGroup(null);
  }, [open, watchlistId]);

  const [refreshingSemesters, setRefreshingSemesters] = React.useState(false);
  const catalogOpen = open && tab === "catalog";
  const semestersQuery = useQuery({
    queryKey: ["catalog-semesters"],
    queryFn: ({ signal }) => api.listCatalogSemesters(false, signal),
    enabled: catalogOpen,
    retry: false,
  });
  const semesters = semestersQuery.data ?? [];
  const preferredTerm = chosenTerm || initialTermId;
  const selectedTerm = semesters.find((s) => s.termId === preferredTerm)?.termId ?? semesters[0]?.termId ?? "";
  const catalogQuery = useQuery({
    queryKey: ["catalog-sync", selectedTerm],
    queryFn: ({ signal }) => loadWatchlistCatalog(queryClient, selectedTerm, signal),
    enabled: catalogOpen && !!selectedTerm && !semestersQuery.isFetching,
    retry: false,
  });
  React.useEffect(() => {
    const timer = setTimeout(() => setDebouncedGroupQuery(groupQuery.trim()), 180);
    return () => clearTimeout(timer);
  }, [groupQuery]);
  const searchPending = groupQuery.trim() !== debouncedGroupQuery;
  const groupsQuery = useQuery({
    queryKey: ["catalog-groups", selectedTerm, debouncedGroupQuery],
    queryFn: () => api.listCatalogGroups(selectedTerm, debouncedGroupQuery || null),
    enabled: catalogOpen && catalogQuery.isSuccess && !catalogQuery.isFetching && !searchPending,
    retry: false,
  });
  const groups = groupsQuery.data ?? [];
  const catalogLoading = semestersQuery.isFetching || catalogQuery.isFetching || searchPending || groupsQuery.isFetching;
  const catalogError = semestersQuery.error || catalogQuery.error || groupsQuery.error;

  // Listen to jw:extracted events
  React.useEffect(() => {
    if (!open || !desktop) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onJwExtracted((ev) => {
      if (disposed) return;
      setLoading(false);
      setJwResult(ev);
      if (ev.error) {
        setError(ev.error);
      } else if (ev.isNotSelectionPeriod) {
        setInfo(
          "当前教务页面显示尚未进入选课阶段。你可以在教务窗口内切换到「信息查询 → 班级课表 / 个人课表」后再点读取，或直接使用「按专业载入」快速开始。"
        );
      } else if (ev.codes.length === 0) {
        setInfo("当前页面未识别到课程代码，请确认已打开包含课表的页面后再试。");
      } else {
        setInfo(`已从「${ev.pageTitle || "教务页面"}」识别到 ${ev.codes.length} 门课程。`);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [open, desktop]);

  // Paste preview extraction
  React.useEffect(() => {
    if (tab === "paste" && !fileName) {
      setExtractedCodes(previewExtractCourseCodes(rawText));
    }
  }, [rawText, tab, fileName]);

  const handleImportCatalogGroup = async () => {
    if (!selectedTerm || !selectedGroup || !groups.some((group) => group.name === selectedGroup)) return;
    setLoading(true);
    setError(null);
    try {
      const detail = await api.importCatalogGroupToWatchlist({
        watchlistId,
        termId: selectedTerm,
        groupName: selectedGroup,
        includeLimitedElective: includeLimited,
        replaceExisting,
      });
      const codes = detail.groups.map((g) => g.code);
      onImported(codes, hasJcourseKey && autoSync);
      onClose();
    } catch (e) {
      setError(extractErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  const handleOpenJw = async () => {
    setError(null);
    setInfo(null);
    try {
      await api.openJwImportWindow("https://i.sjtu.edu.cn/");
      setJwOpened(true);
    } catch (e) {
      setError(extractErrorMessage(e));
    }
  };

  const handleReadJw = async () => {
    setError(null);
    setInfo(null);
    setLoading(true);
    try {
      await api.readJwImportWindow();
    } catch (e) {
      setLoading(false);
      setError(extractErrorMessage(e));
    }
  };

  const handleImportJwCodes = async () => {
    if (!jwResult || jwResult.codes.length === 0) return;
    setLoading(true);
    setError(null);
    try {
      await api.addCodesToWatchlist(watchlistId, jwResult.codes);
      await api.closeJwImportWindow().catch(() => {});
      onImported(jwResult.codes, hasJcourseKey && autoSync);
      onClose();
    } catch (e) {
      setError(extractErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  const handlePickFile = async () => {
    setError(null);
    const seq = ++fileParseSeqRef.current;
    try {
      const path = await pickImportFile();
      if (!path) return;
      setLoading(true);
      const parsed = await api.parseCourseCodesFromFile(path);
      if (fileParseSeqRef.current !== seq) return;
      setFileName(path.split(/[\\/]/).pop() ?? path);
      setExtractedCodes(parsed.codes);
      if (parsed.codes.length === 0) {
        setError("未在文件中识别到课程代码（如 MATH1205H、CS1501）。");
      }
    } catch (e) {
      if (fileParseSeqRef.current !== seq) return;
      setError(extractErrorMessage(e));
    } finally {
      if (fileParseSeqRef.current === seq) setLoading(false);
    }
  };

  const handleSubmitPastedCodes = async () => {
    if (extractedCodes.length === 0) return;
    setLoading(true);
    setError(null);
    try {
      let finalCodes = extractedCodes;
      if (!fileName && rawText.trim()) {
        const rustParsed = await api.parseCourseCodes(rawText);
        const kept = new Set(extractedCodes);
        const intersection = rustParsed.codes.filter((c) => kept.has(c));
        if (intersection.length > 0) finalCodes = intersection;
      }
      await api.addCodesToWatchlist(watchlistId, finalCodes);
      if (!initialTermId) {
        try {
          const list = semesters.length > 0 ? semesters : await api.listCatalogSemesters(false);
          const latestTerm = list[0]?.termId;
          if (latestTerm) {
            await api.setWatchlistTerm(watchlistId, latestTerm, null);
            await api.syncCatalogSemester(latestTerm, false).catch(() => {});
          }
        } catch {
          // Non-fatal: codes are already saved even if term list is temporarily unreachable
        }
      }
      onImported(finalCodes, hasJcourseKey && autoSync);
      setRawText("");
      setExtractedCodes([]);
      setFileName(null);
      onClose();
    } catch (e) {
      setError(extractErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  const handleImportJcourse = async (source: "enrolled" | "followed") => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.importFromJcourseList(watchlistId, source);
      if (res.importedCodes.length === 0) {
        setError(
          source === "enrolled"
            ? "选课社区中的「已选课程」为空，可以试试按专业载入或粘贴课号。"
            : "选课社区中的「关注课程」为空。"
        );
        return;
      }
      onImported(res.importedCodes, false);
      onClose();
    } catch (e) {
      setError(extractErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  const fetchedAt = catalogQuery.data?.fetchedAt ?? semesters.find((s) => s.termId === selectedTerm)?.fetchedAt;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={isOnboarding ? "欢迎使用源课 · 快速开始" : `导入课表 · ${watchlistName}`}
      subtitle={
        !desktop
          ? "按专业载入本学期课表，或直接粘贴课号"
          : isOnboarding
          ? "按专业载入本学期课表，也可以从教务网或文件导入"
          : "按专业快速载入当学期开课、从教务网读取，或直接粘贴课号"
      }
      maxWidth="max-w-2xl"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-3">
          {hasJcourseKey && tab !== "jcourse" ? (
            <label className="flex items-center gap-2 text-xs text-secondary select-none cursor-pointer">
              <input
                type="checkbox"
                checked={autoSync}
                onChange={(e) => setAutoSync(e.target.checked)}
                className="accent-accent"
              />
              导入后自动获取老师评分
            </label>
          ) : (
            <span />
          )}

          <div className="flex items-center gap-2">
            <Button variant="ghost" onClick={onClose}>
              取消
            </Button>
            {tab === "catalog" && (
              <Button
                variant="primary"
                disabled={catalogLoading || loading || !groups.some((group) => group.name === selectedGroup)}
                onClick={handleImportCatalogGroup}
              >
                {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                载入该专业课表
              </Button>
            )}
            {tab === "jw" && jwResult && jwResult.codes.length > 0 && (
              <Button variant="primary" disabled={loading} onClick={handleImportJwCodes}>
                {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                导入 {jwResult.codes.length} 门课
              </Button>
            )}
            {tab === "paste" && (
              <Button
                variant="primary"
                disabled={extractedCodes.length === 0 || loading}
                onClick={handleSubmitPastedCodes}
              >
                {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                导入 {extractedCodes.length} 个课号
              </Button>
            )}
          </div>
        </div>
      }
    >
      {/* Segmented Tabs */}
      <div className={cn("mb-4 grid gap-1 rounded-xl bg-surface-subtle p-1", desktop ? "grid-cols-4" : "grid-cols-2")}>
        {[
          { id: "catalog" as const, icon: GraduationCap, label: "按专业载入" },
          { id: "jw" as const, icon: School, label: "教务网读取" },
          { id: "paste" as const, icon: ClipboardPaste, label: desktop ? "粘贴 / 文件" : "粘贴课号" },
          { id: "jcourse" as const, icon: Globe, label: "社区已选" },
        ].filter((item) => desktop || item.id === "catalog" || item.id === "paste").map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setTab(item.id);
                setError(null);
                setInfo(null);
              }}
              className={cn(
                "flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium transition-colors cursor-pointer whitespace-nowrap",
                active
                  ? "bg-surface text-foreground shadow-xs"
                  : "text-muted hover:text-foreground"
              )}
            >
              <Icon className="h-3.5 w-3.5" />
              {item.label}
            </button>
          );
        })}
      </div>

      {/* Tab 1: Course+ Major / Class Catalog */}
      {tab === "catalog" && (
        <div className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-secondary">选择学期</span>
              <Select
                value={selectedTerm}
                onChange={(e) => {
                  setChosenTerm(e.target.value);
                  setSelectedGroup(null);
                  setError(null);
                }}
                wrapperClassName="w-48"
              >
                {semesters.map((s) => (
                  <option key={s.termId} value={s.termId}>
                    {s.year} 第{s.semester}学期
                  </option>
                ))}
              </Select>
              <Button
                size="sm"
                variant="ghost"
                title="刷新学期列表"
                aria-label="刷新学期列表"
                disabled={refreshingSemesters || semestersQuery.isFetching}
                onClick={async () => {
                  setRefreshingSemesters(true);
                  try {
                    const fresh = await api.listCatalogSemesters(true);
                    queryClient.setQueryData(["catalog-semesters"], fresh);
                    if (fresh.some((s) => s.offline)) {
                      setError("暂时无法连接最新学期目录，当前仍显示上次缓存的列表，可稍后重试。");
                    } else {
                      setError(null);
                    }
                  } catch (e) {
                    setError(extractErrorMessage(e));
                  } finally {
                    setRefreshingSemesters(false);
                  }
                }}
              >
                <RefreshCw className={cn("h-3.5 w-3.5", refreshingSemesters && "animate-spin")} />
              </Button>
            </div>
            {fetchedAt && (
              <span className="text-[11.5px] text-muted">
                上次下载于 {new Date(fetchedAt).toLocaleString("zh-CN")}
              </span>
            )}
          </div>

          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-muted" />
            <Input
              value={groupQuery}
              onChange={(e) => {
                setGroupQuery(e.target.value);
                setSelectedGroup(null);
                setError(null);
              }}
              placeholder="输入年级、专业或行政班名称筛选（如 2024计算机、电院信息类、机械）…"
              className="pl-8.5"
            />
          </div>

          <div className="h-56 overflow-y-auto rounded-xl border border-border bg-surface-subtle/25 divide-y divide-border/60">
            {catalogLoading ? (
              <div className="flex h-full items-center justify-center gap-2 text-xs text-muted">
                <Loader2 className="h-4 w-4 animate-spin text-accent" />
                正在准备该学期开课目录…
              </div>
            ) : catalogError ? (
              <div className="flex h-full flex-col items-center justify-center gap-2.5 p-4 text-center text-xs text-bad">
                <span>{extractErrorMessage(catalogError)}</span>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    if (semestersQuery.error) void semestersQuery.refetch();
                    else if (catalogQuery.error) void catalogQuery.refetch();
                    else void groupsQuery.refetch();
                  }}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  重试
                </Button>
              </div>
            ) : groups.length === 0 ? (
              <div className="flex h-full items-center justify-center text-xs text-muted">
                没有匹配的专业或班级，试试换个关键词
              </div>
            ) : (
              groups.slice(0, 80).map((g) => {
                const active = selectedGroup === g.name;
                return (
                  <button
                    key={g.name}
                    type="button"
                    onClick={() => setSelectedGroup(g.name)}
                    className={cn(
                      "flex w-full items-center justify-between px-3.5 py-2.5 text-left text-xs transition-colors cursor-pointer",
                      active ? "bg-accent-soft text-accent font-semibold" : "hover:bg-surface-subtle/60"
                    )}
                  >
                    <span className="truncate pr-3">{g.name}</span>
                    <span className="shrink-0 font-mono text-[11px] text-muted">
                      {g.courseCount} 门课 · {g.lessonCount} 班
                    </span>
                  </button>
                );
              })
            )}
          </div>

          <div className="flex items-center justify-between text-xs text-secondary">
            <label className="flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={includeLimited}
                onChange={(e) => setIncludeLimited(e.target.checked)}
                className="accent-accent"
              />
              同时载入本专业限选课
            </label>
            <label className="flex items-center gap-2 text-xs text-secondary cursor-pointer select-none">
              <input
                type="checkbox"
                checked={replaceExisting}
                onChange={(e) => setReplaceExisting(e.target.checked)}
                className="accent-accent"
              />
              替换当前方案中的旧课程（避免混入其他专业）
            </label>
          </div>
        </div>
      )}

      {/* Tab 2: Official i.sjtu.edu.cn Window */}
      {tab === "jw" && (
        <div className="space-y-4">
          <div className="rounded-xl border border-border bg-surface-subtle/35 p-4 text-xs leading-relaxed text-secondary space-y-2">
            <p className="font-semibold text-foreground">
              直接打开交大教学信息服务网，读取你本人的真实课表
            </p>
            <ol className="list-decimal pl-4 space-y-1">
              <li>点击下方「打开教务网窗口」，在交大官方页面自行登录 jAccount（本软件不接触也不保存你的密码）；</li>
              <li>打开「推荐课表选课」或「信息查询 → 班级课表 / 个人课表」页面，待课表显示出来；</li>
              <li>回到这里点击「读取当前页面课表」，自动识别页面中的全部课程。</li>
            </ol>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <Button variant="primary" onClick={handleOpenJw}>
              <School className="h-3.5 w-3.5" />
              {jwOpened ? "重新聚焦教务网窗口" : "打开教务网窗口"}
            </Button>
            <Button variant="outline" disabled={!jwOpened || loading} onClick={handleReadJw}>
              {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              读取当前页面课表
            </Button>
          </div>

          {jwResult && jwResult.codes.length > 0 && (
            <div className="rounded-xl border border-border bg-surface-subtle/35 p-3">
              <div className="mb-2 text-xs font-medium text-foreground">
                识别到 {jwResult.codes.length} 个课号：
              </div>
              <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
                {jwResult.codes.map((c) => (
                  <Badge key={c} tone="accent" className="font-mono">
                    {c}
                  </Badge>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Tab 3: Paste or File */}
      {tab === "paste" && (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-secondary">
              {desktop ? "粘贴课号或整段课表文本，也可以直接导入表格文件" : "粘贴课号或包含课号的课表文本"}
            </span>
            {desktop && (
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" onClick={handlePickFile} disabled={loading}>
                  <FileSpreadsheet className="h-3.5 w-3.5" />
                  {fileName ? `已选：${fileName}` : "选择 Excel / CSV"}
                </Button>
                {fileName && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setFileName(null);
                      setExtractedCodes(previewExtractCourseCodes(rawText));
                    }}
                  >
                    清除文件
                  </Button>
                )}
              </div>
            )}
          </div>

          <Textarea
            rows={5}
            value={rawText}
            onChange={(e) => {
              setFileName(null);
              setRawText(e.target.value);
            }}
            placeholder="例如：MATH1205H, CS1501, SE2322，或直接整段粘贴含课号的文本…"
            className="font-mono text-xs leading-relaxed"
          />

          {extractedCodes.length > 0 && (
            <div className="rounded-xl border border-border bg-surface-subtle/35 p-3">
              <div className="mb-2 flex items-center justify-between text-xs">
                <span className="flex items-center gap-1 font-medium text-foreground">
                  <Sparkles className="h-3.5 w-3.5 text-accent" />
                  识别到 {extractedCodes.length} 个课号（点击 × 可剔除）
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setExtractedCodes([]);
                    setFileName(null);
                  }}
                  className="text-muted hover:text-bad cursor-pointer"
                >
                  清空
                </button>
              </div>
              <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
                {extractedCodes.map((code) => (
                  <Badge key={code} tone="accent" className="font-mono pr-1">
                    {code}
                    <button
                      type="button"
                      onClick={() => setExtractedCodes((prev) => prev.filter((c) => c !== code))}
                      className="ml-0.5 rounded hover:bg-accent/20 p-0.5 cursor-pointer"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </Badge>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Tab 4: jCourse Community Lists */}
      {tab === "jcourse" && (
        <div className="space-y-3">
          {!hasJcourseKey ? (
            <div className="rounded-xl border border-warn/30 bg-warn-soft p-4 text-xs text-warn">
              请先在「设置」中连接你的选课社区账号密钥，才能同步已选或关注的课程。
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-xl border border-border bg-surface-subtle/35 p-4">
                <h4 className="text-[13.5px] font-semibold">社区已选课程</h4>
                <p className="mt-1 text-xs text-muted">
                  直接同步你在选课社区中记录过的已选课程列表。
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-3.5 w-full"
                  disabled={loading}
                  onClick={() => handleImportJcourse("enrolled")}
                >
                  {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  导入已选课程
                </Button>
              </div>
              <div className="rounded-xl border border-border bg-surface-subtle/35 p-4">
                <h4 className="text-[13.5px] font-semibold">社区关注课程</h4>
                <p className="mt-1 text-xs text-muted">
                  直接同步你在选课社区中收藏和关注的候选课程。
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-3.5 w-full"
                  disabled={loading}
                  onClick={() => handleImportJcourse("followed")}
                >
                  {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  导入关注课程
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {info && (
        <div className="mt-3 rounded-lg border border-accent/25 bg-accent-soft/50 px-3 py-2 text-xs text-foreground">
          {info}
        </div>
      )}
      {error && (
        <div className="mt-3 rounded-lg border border-bad/30 bg-bad-soft px-3 py-2 text-xs text-bad">
          {error}
        </div>
      )}
    </Modal>
  );
}
