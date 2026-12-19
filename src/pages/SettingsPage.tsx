import { useViewSignal } from "@/lib/useViewSignal";
import React from "react";
import { validateServiceBase } from "@/lib/webApi";
import { clearLessonTimeOverrides, getLessonTimeOverrideCount, subscribeLessonTimes } from "@/lib/lessonTimeOverrides";
import { ratingRecoveryKey, refreshCommunityQueries, refreshLessonTimes } from "@/lib/watchlistQueries";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Database,
  ExternalLink,
  KeyRound,
  Loader2,
  PlugZap,
  RefreshCw,
  Trash2,
} from "lucide-react";
import {
  api,
  getWebReviewApiBaseUrl,
  getWebWorkerBaseUrl,
  isTauriRuntime,
  openExternalSafe,
  setWebWorkerBaseUrl,
  setWebReviewApiBaseUrl,
} from "@/lib/tauri";
import { cn, extractErrorMessage, formatBytes } from "@/lib/utils";
import { clearAiTasks } from "@/lib/aiTaskManager";
import type { AiProviderId } from "@/types/ipc";
import { checkWebVersion } from "@/lib/webVersionCheck";
import {
  Badge,
  Button,
  Card,
  Input,
  SegmentedControl,
  YuanKeLogo,
} from "@/components/ui/primitives";

const MODEL_PRESETS: Record<AiProviderId, string[]> = {
  deepseek: ["deepseek-flash", "deepseek-v4-pro"],
  gemini: ["gemini-3.8-flash", "gemini-3.5-flash-lite"],
  custom: [],
};

const PROVIDER_KEY_URL: Partial<Record<AiProviderId, { label: string; url: string }>> = {
  deepseek: {
    label: "前往 DeepSeek 开放平台获取密钥",
    url: "https://platform.deepseek.com/api_keys",
  },
  gemini: {
    label: "前往 Google AI Studio 获取密钥",
    url: "https://aistudio.google.com/apikey",
  },
};

export function SettingsPage({ desktopUpdates, onWebUpdate, focusKey, onReturn }: {
  focusKey?: boolean;
  onReturn?: () => void;
  desktopUpdates: React.ReactNode;
  onWebUpdate: () => void;
}) {
  const viewSignal = useViewSignal();
  const queryClient = useQueryClient();

  const statusQuery = useQuery({
    queryKey: ["app-status"],
    queryFn: () => api.getAppStatus(),
  });
  const aiConfigQuery = useQuery({
    queryKey: ["ai-config"],
    queryFn: () => api.getAiConfig(),
  });
  const cacheQuery = useQuery({
    queryKey: ["cache-stats"],
    queryFn: () => api.getCacheStats(),
  });

  const keyInput = React.useRef<HTMLInputElement>(null);
  React.useEffect(() => {
    if (!focusKey) return;
    keyInput.current?.focus({ preventScroll: true });
    keyInput.current?.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
  }, [focusKey]);

  const isDesktop = isTauriRuntime();
  const [workerUrlInput, setWorkerUrlInput] = React.useState(() => getWebWorkerBaseUrl());
  const [reviewUrlInput, setReviewUrlInput] = React.useState(() => getWebReviewApiBaseUrl());
  const [showAiAdvanced, setShowAiAdvanced] = React.useState(false);
  const [hasKeyInput, setHasKeyInput] = React.useState(false);
  const [jcourseBusy, setJcourseBusy] = React.useState(false);
  const [jcourseMsg, setJcourseMsg] = React.useState<{ ok: boolean; text: string } | null>(null);

  const [selectedProvider, setSelectedProvider] = React.useState<AiProviderId>("deepseek");
  const [baseUrl, setBaseUrl] = React.useState("https://api.deepseek.com");
  const [model, setModel] = React.useState("deepseek-flash");
  const [aiKeyInput, setAiKeyInput] = React.useState("");
  const [aiPrivacyAccepted, setAiPrivacyAccepted] = React.useState(false);
  const [showAdvancedUrl, setShowAdvancedUrl] = React.useState(false);
  const [aiBusy, setAiBusy] = React.useState(false);
  const [testingAi, setTestingAi] = React.useState(false);
  const [aiMsg, setAiMsg] = React.useState<{ ok: boolean; text: string } | null>(null);
  const aiTestSeqRef = React.useRef(0);

  const overrideCount = React.useSyncExternalStore(subscribeLessonTimes, getLessonTimeOverrideCount, getLessonTimeOverrideCount);
  const [cacheBusy, setCacheBusy] = React.useState(false);
  const [cacheMsg, setCacheMsg] = React.useState<string | null>(null);

  const [updateBusy, setUpdateBusy] = React.useState(false);
  const [webCheckMessage, setWebCheckMessage] = React.useState("");

  React.useEffect(() => {
    if (!aiConfigQuery.data) return;
    setSelectedProvider(aiConfigQuery.data.activeProvider);
    setAiPrivacyAccepted(aiConfigQuery.data.aiPrivacyAccepted);
  }, [aiConfigQuery.data?.activeProvider, aiConfigQuery.data?.aiPrivacyAccepted]);

  React.useEffect(() => {
    if (!aiConfigQuery.data) return;
    const found = aiConfigQuery.data.providers.find((p) => p.provider === selectedProvider);
    if (found) {
      setBaseUrl(found.baseUrl);
      setModel(found.model);
      setAiKeyInput("");
    }
    setShowAdvancedUrl(selectedProvider === "custom");
  }, [selectedProvider, aiConfigQuery.data]);

  const handleSaveJcourseKey = async () => {
    const trimmed = keyInput.current?.value.trim();
    if (!trimmed || jcourseBusy) return;
    setJcourseBusy(true);
    setJcourseMsg(null);
    try {
      const res = await api.saveJcourseKey(trimmed, viewSignal.current);
      if (res.valid) {
        if (keyInput.current) keyInput.current.value = "";
        setHasKeyInput(false);
        if (isDesktop) refreshCommunityQueries(queryClient);
      }
      setJcourseMsg({
        ok: res.valid,
        text: res.valid ? `已保存，可以查看评分和评价了。` : res.message,
      });
      void queryClient.invalidateQueries({ queryKey: ["app-status"] });
    } catch (e) {
      setJcourseMsg({ ok: false, text: extractErrorMessage(e) });
    } finally {
      setJcourseBusy(false);
    }
  };

  const handleVerifyJcourseKey = async () => {
    setJcourseBusy(true);
    setJcourseMsg(null);
    try {
      const res = await api.verifyJcourseKey(viewSignal.current);
      setJcourseMsg({ ok: res.valid, text: res.message });
      void queryClient.invalidateQueries({ queryKey: ["app-status"] });
    } catch (e) {
      setJcourseMsg({ ok: false, text: extractErrorMessage(e) });
    } finally {
      setJcourseBusy(false);
    }
  };

  const handleDeleteJcourseKey = async () => {
    setJcourseBusy(true);
    setJcourseMsg(null);
    try {
      await api.deleteJcourseKey();
      if (keyInput.current) keyInput.current.value = "";
      setHasKeyInput(false);
      if (isDesktop) refreshCommunityQueries(queryClient);
      setJcourseMsg({ ok: true, text: "已清除这台设备上的个人 Key。" });
      void queryClient.invalidateQueries({ queryKey: ["app-status"] });
    } catch (e) {
      setJcourseMsg({ ok: false, text: extractErrorMessage(e) });
    } finally {
      setJcourseBusy(false);
    }
  };

  const handleTestAi = async () => {
    const seq = ++aiTestSeqRef.current;
    setTestingAi(true);
    setAiMsg(null);
    try {
      const res = await api.testAiConnection({
        provider: selectedProvider,
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        apiKey: aiKeyInput.trim() ? aiKeyInput.trim() : null,
      }, viewSignal.current);
      if (aiTestSeqRef.current !== seq) return;
      setAiMsg({
        ok: res.ok,
        text: res.ok ? `${res.message}（响应 ${res.latencyMs} ms）` : res.message,
      });
    } catch (e) {
      if (aiTestSeqRef.current !== seq) return;
      setAiMsg({ ok: false, text: extractErrorMessage(e) });
    } finally {
      if (aiTestSeqRef.current === seq) setTestingAi(false);
    }
  };

  const handleSaveAi = async () => {
    setAiBusy(true);
    setAiMsg(null);
    try {
      await api.saveAiConfig({
        activeProvider: selectedProvider,
        provider: selectedProvider,
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        apiKey: aiKeyInput.trim() ? aiKeyInput.trim() : null,
        aiPrivacyAccepted,
      });
      setAiKeyInput("");
      setAiMsg({ ok: true, text: "已保存并设为当前默认 AI 服务。" });
      queryClient.invalidateQueries({ queryKey: ["ai-config"] });
      queryClient.invalidateQueries({ queryKey: ["app-status"] });
    } catch (e) {
      setAiMsg({ ok: false, text: extractErrorMessage(e) });
    } finally {
      setAiBusy(false);
    }
  };

  const handleClearCache = async (scope: "ai" | "reviews" | "all") => {
    setCacheBusy(true);
    setCacheMsg(null);
    try {
      if (scope === "all") {
        await queryClient.cancelQueries({ queryKey: ratingRecoveryKey });
        queryClient.removeQueries({ queryKey: ["starred-summaries"] });
      }
      await api.clearCache(scope);
      if (scope === "ai" || scope === "all") {
        clearAiTasks();
      }
      setCacheMsg("缓存已清理。");
      queryClient.invalidateQueries({ queryKey: ["cache-stats"] });
      queryClient.invalidateQueries({ queryKey: ["watchlist-detail"] });
      void refreshLessonTimes(queryClient);
      queryClient.invalidateQueries({ queryKey: ["watchlists"] });
      if (scope === "all") {
        queryClient.removeQueries({ queryKey: ratingRecoveryKey });
        queryClient.invalidateQueries({ queryKey: ["starred-courses"] });
        queryClient.invalidateQueries({ queryKey: ["catalog-semesters"] });
        queryClient.invalidateQueries({ queryKey: ["catalog-sync"] });
        queryClient.invalidateQueries({ queryKey: ["catalog-groups"] });
      }
      queryClient.invalidateQueries({ queryKey: ["course-detail"] });
    } catch (e) {
      setCacheMsg(extractErrorMessage(e));
    } finally {
      setCacheBusy(false);
    }
  };

  const handleCheckUpdate = async () => {
    setUpdateBusy(true);
    setWebCheckMessage("");
    const result = await checkWebVersion(__APP_BUILD_ID__);
    if (result === "available") onWebUpdate();
    if (result === "current") setWebCheckMessage("当前已是最新版本");
    if (result === "unavailable") setWebCheckMessage("暂时无法检查更新，请稍后再试。");
    setUpdateBusy(false);
  };

  const status = statusQuery.data;
  const activeProviderMeta = aiConfigQuery.data?.providers.find(
    (p) => p.provider === selectedProvider
  );
  const providerLink = PROVIDER_KEY_URL[selectedProvider];

  return (
    <div className="mx-auto max-w-2xl space-y-5 pb-12 view-enter">
      {/* Section 1: Course Rating Data */}
      <Card className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
              <KeyRound className="h-4 w-4" />
            </div>
            <div>
              <label htmlFor="jcourse-key" className="text-[14px] font-semibold text-foreground">
                选课社区 API Key（个人自备）
              </label>
              <p className="mt-1 text-xs leading-relaxed text-muted">
                用自己的社区账号查看评分、评价和学期趋势。排课和导出可以直接使用。
              </p>
            </div>
          </div>
          <Button variant="outline" size="sm" onClick={() => openExternalSafe("https://course.sjtu.plus/api-key")}>
            <ExternalLink className="h-3.5 w-3.5" />获取我的 API Key
          </Button>
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <Input ref={keyInput} id="jcourse-key" type="password" autoComplete="off" spellCheck={false}
            className="min-w-40 flex-1" readOnly={jcourseBusy}
            onChange={e => setHasKeyInput(!!e.target.value.trim())}
            placeholder={status?.jcourseKey.configured ? "粘贴新的个人 Key 以更换" : "粘贴你的个人 API Key"}
            onKeyDown={e => e.key === "Enter" && handleSaveJcourseKey()}
          />
          <Button variant="primary" disabled={jcourseBusy || !hasKeyInput} onClick={handleSaveJcourseKey}>
            {jcourseBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}验证并保存
          </Button>
        </div>
        <p className="mt-2 text-xs leading-relaxed text-muted">
          {isDesktop ? "Key 只保存在这台电脑上" : "Key 只保存在本机浏览器里"}，仅在访问选课社区时使用。同步口令和导出文件都不会包含它。
        </p>
        {status?.jcourseKey.configured && (
          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
            <CheckCircle2 className="h-4 w-4 text-ok" />评分已就绪
            <Button variant="ghost" size="sm" disabled={jcourseBusy} onClick={handleVerifyJcourseKey}>检查连接</Button>
            <Button variant="ghost" size="sm" disabled={jcourseBusy} onClick={handleDeleteJcourseKey}>
              <Trash2 className="h-3.5 w-3.5" />清除 Key
            </Button>
          </div>
        )}
        {!isDesktop && (
          <details className="mt-3 text-xs text-muted">
            <summary className="cursor-pointer">自定义服务地址</summary>
            <div className="mt-2 space-y-2">
              <label className="block">开课目录地址
                <Input value={workerUrlInput} onChange={e => setWorkerUrlInput(e.target.value)} placeholder="留空使用默认地址" />
              </label>
              <label className="block">社区评分地址
                <Input value={reviewUrlInput} onChange={e => setReviewUrlInput(e.target.value)} placeholder="留空使用默认地址" />
              </label>
              <p>查看评分时，这个地址会代你向社区出示个人 Key。请只填写你信任的地址。</p>
              <Button variant="outline" size="sm" disabled={jcourseBusy} onClick={async () => {
                try {
                  validateServiceBase(reviewUrlInput);
                  validateServiceBase(workerUrlInput);
                  setWebReviewApiBaseUrl(reviewUrlInput);
                  setWebWorkerBaseUrl(workerUrlInput);
                  await queryClient.invalidateQueries({ queryKey: ["app-status"] });
                  setJcourseMsg({ ok: true, text: "服务地址已保存。" });
                } catch (e) {
                  setJcourseMsg({ ok: false, text: extractErrorMessage(e) });
                }
              }}>保存地址</Button>
            </div>
          </details>
        )}

        {jcourseMsg && (
          <div role="status"
            className={cn(
              "mt-3 rounded-lg border px-3 py-2 text-xs",
              jcourseMsg.ok
                ? "border-ok/30 bg-ok-soft text-ok"
                : "border-bad/30 bg-bad-soft text-bad"
            )}
          >
            {jcourseMsg.text}
            {onReturn && jcourseMsg.ok && status?.jcourseKey.configured && (
              <Button className="ml-2" size="sm" onClick={onReturn}>返回继续选课</Button>
            )}
          </div>
        )}
      </Card>

      {/* Section 2: AI Assistant */}
      <Card className="p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
            <Bot className="h-4 w-4" />
          </div>
          <div>
            <h3 className="text-[14px] font-semibold text-foreground">AI 选课助手</h3>
            <p className="mt-0.5 text-xs leading-relaxed text-muted">
              在课表或课程详情点「复制给 AI」，粘贴到 DeepSeek、豆包、Kimi 等就能直接问选课建议。
            </p>
          </div>
        </div>

        {/* Collapsible Advanced Built-in AI Key Section */}
        <div className="mt-3.5 border-t border-border/70 pt-3">
          <button
            type="button"
            onClick={() => setShowAiAdvanced((v) => !v)}
            className="flex w-full items-center justify-between text-xs font-medium text-secondary hover:text-foreground cursor-pointer"
          >
            <span className="inline-flex items-center gap-1.5">
              {showAiAdvanced ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
              高级设置（内置 AI）
            </span>
            {activeProviderMeta?.keyStatus.configured && (
              <Badge tone="ok">已配置</Badge>
            )}
          </button>
        </div>

        {showAiAdvanced && (
          <>
        {/* Provider Segmented Switch */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
          <SegmentedControl
            value={selectedProvider}
            onChange={(val) => {
              aiTestSeqRef.current += 1;
              setTestingAi(false);
              setSelectedProvider(val);
              setAiMsg(null);
            }}
            className="w-full sm:w-auto"
            options={[
              {
                value: "deepseek",
                label: "DeepSeek",
                dot: !!aiConfigQuery.data?.providers.find((x) => x.provider === "deepseek")
                  ?.keyStatus.configured,
              },
              {
                value: "gemini",
                label: "Gemini",
                dot: !!aiConfigQuery.data?.providers.find((x) => x.provider === "gemini")
                  ?.keyStatus.configured,
              },
              {
                value: "custom",
                label: "其他兼容服务",
                dot: !!aiConfigQuery.data?.providers.find((x) => x.provider === "custom")
                  ?.keyStatus.configured,
              },
            ]}
          />
          {providerLink && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => openExternalSafe(providerLink.url)}
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {providerLink.label}
            </Button>
          )}
        </div>

        {/* Model selection */}
        <div className="mt-4 space-y-3">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-secondary">模型名称</label>
            <Input
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder="输入模型名称…"
              className="font-mono text-xs"
            />
            {MODEL_PRESETS[selectedProvider].length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-muted">
                <span>常用模型：</span>
                {MODEL_PRESETS[selectedProvider].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setModel(preset)}
                    className={cn(
                      "rounded-md border px-2 py-0.5 font-mono cursor-pointer transition-colors",
                      model === preset
                        ? "border-accent/50 bg-accent-soft text-accent"
                        : "border-border bg-surface-subtle/50 text-secondary hover:text-foreground"
                    )}
                  >
                    {preset}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* API Key input + Test & Save */}
          <div>
            <div className="mb-1.5 flex items-center justify-between text-xs">
              <label className="font-medium text-secondary">API Key</label>
              {activeProviderMeta?.keyStatus.configured && (
                <div className="flex items-center gap-2">
                  <span className="text-[11px] text-ok">已保存密钥</span>
                  <button
                    type="button"
                    className="text-[11px] text-bad hover:underline cursor-pointer"
                    onClick={async () => {
                      try {
                        await api.deleteAiKey(selectedProvider);
                        queryClient.invalidateQueries({ queryKey: ["ai-config"] });
                        setAiMsg({ ok: true, text: "已移除该服务商的密钥。" });
                      } catch (e) {
                        setAiMsg({ ok: false, text: extractErrorMessage(e) });
                      }
                    }}
                  >
                    移除
                  </button>
                </div>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input className="min-w-40 flex-1"
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={aiKeyInput}
                onChange={(e) => setAiKeyInput(e.target.value)}
                placeholder={
                  activeProviderMeta?.keyStatus.configured
                    ? "留空保持现有密钥（修改服务地址需重填）"
                    : "粘贴 API Key…"
                }
              />
              <Button
                variant="outline"
                disabled={testingAi || aiBusy}
                onClick={handleTestAi}
              >
                {testingAi ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <PlugZap className="h-3.5 w-3.5" />
                )}
                测试连接
              </Button>
              <Button variant="primary" disabled={aiBusy || testingAi} onClick={handleSaveAi}>
                {aiBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                保存配置
              </Button>
            </div>
          </div>

          {/* Collapsible Advanced Base URL */}
          <div>
            {selectedProvider !== "custom" && (
              <button
                type="button"
                onClick={() => setShowAdvancedUrl((v) => !v)}
                className="inline-flex items-center gap-1 text-[11.5px] text-muted hover:text-foreground cursor-pointer"
              >
                {showAdvancedUrl ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                高级设置（自定义接口地址）
              </button>
            )}
            {(showAdvancedUrl || selectedProvider === "custom") && (
              <div className="mt-2">
                <label className="mb-1.5 block text-xs font-medium text-secondary">
                  接口地址（OpenAI 兼容）
                </label>
                <Input
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder="https://api.deepseek.com"
                  className="font-mono text-xs"
                />
              </div>
            )}
          </div>

          <label className="flex items-start gap-2 pt-1 text-xs text-secondary cursor-pointer select-none">
            <input
              type="checkbox"
              checked={aiPrivacyAccepted}
              onChange={(e) => setAiPrivacyAccepted(e.target.checked)}
              className="mt-0.5 accent-accent"
            />
            <span>
              允许将课程评价发送至所选 AI 服务商以生成总结
              <span className="block text-[11px] text-muted">
                仅发送公开评价内容，不含个人账号信息
              </span>
            </span>
          </label>
        </div>

        {aiMsg && (
          <div role="status"
            className={cn(
              "mt-3 rounded-lg border px-3 py-2 text-xs",
              aiMsg.ok
                ? "border-ok/30 bg-ok-soft text-ok"
                : "border-bad/30 bg-bad-soft text-bad"
            )}
          >
            {aiMsg.text}
          </div>
        )}
          </>
        )}
      </Card>

      {/* Section 3: Storage & Cleanup */}
      <Card className="p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-xl bg-surface-subtle text-secondary">
            <Database className="h-4 w-4" />
          </div>
          <div className="flex-1 min-w-0">
            <h3 className="text-[14px] font-semibold text-foreground">存储与清理</h3>
            {cacheQuery.data && (
              <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                <div className="rounded-lg bg-surface-subtle/60 px-3 py-2">
                  <div className="text-[11px] text-muted">课程</div>
                  <div className="font-mono text-sm font-semibold">{cacheQuery.data.courseCount}</div>
                </div>
                <div className="rounded-lg bg-surface-subtle/60 px-3 py-2">
                  <div className="text-[11px] text-muted">评价</div>
                  <div className="font-mono text-sm font-semibold">{cacheQuery.data.reviewCount}</div>
                </div>
                <div className="rounded-lg bg-surface-subtle/60 px-3 py-2">
                  <div className="text-[11px] text-muted">AI 记录</div>
                  <div className="font-mono text-sm font-semibold">
                    {cacheQuery.data.aiSummaryCount}
                  </div>
                </div>
                <div className="rounded-lg bg-surface-subtle/60 px-3 py-2">
                  <div className="text-[11px] text-muted">占用空间</div>
                  <div className="font-mono text-sm font-semibold">
                    {formatBytes(cacheQuery.data.dbSizeBytes)}
                  </div>
                </div>
              </div>
            )}
            <div className="mt-3.5 flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={cacheBusy}
                onClick={() => handleClearCache("reviews")}
              >
                清理评价缓存
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={cacheBusy}
                onClick={() => handleClearCache("ai")}
              >
                清理 AI 记录
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={cacheBusy}
                onClick={() => handleClearCache("all")}
              >
                清空全部缓存
              </Button>
              <span className="text-[11px] text-muted">保留选课方案和已选班次</span>
            </div>
            {overrideCount > 0 && (
              <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-secondary">
                <span>已校准 {overrideCount} 个教学班的上课时间</span>
                <Button variant="outline" size="sm" disabled={cacheBusy} onClick={() => {
                  if (!clearLessonTimeOverrides()) {
                    setCacheMsg("清除失败，请检查本地存储。");
                    return;
                  }
                  setCacheMsg("所有方案已恢复课程库时间。");
                }}>
                  清除教务时间校准
                </Button>
              </div>
            )}
            {cacheMsg && <p className="mt-2 text-xs text-ok">{cacheMsg}</p>}
          </div>
        </div>
      </Card>

      {/* Section 4: About & Software Update */}
      <Card className="p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <YuanKeLogo size={36} />
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-[14px] font-semibold text-foreground">源课 · YuanKe</h3>
                <Badge tone="neutral" className="font-mono">
                  v{__APP_VERSION__}
                </Badge>
              </div>
              <p className="mt-0.5 text-xs text-muted">
                课程评价来自 course.sjtu.plus · 学期开课目录参考 SJTU-Geek Course+
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {!isDesktop && (
              <Button variant="outline" size="sm" disabled={updateBusy} onClick={handleCheckUpdate}>
                <RefreshCw className={cn("h-3.5 w-3.5", updateBusy && "animate-spin")} />
                {updateBusy ? "正在检查…" : "检查更新"}
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => openExternalSafe("https://github.com/onlielll/yuanke")}
            >
              <ExternalLink className="h-3.5 w-3.5" />
              GitHub
            </Button>
          </div>
        </div>

        {desktopUpdates}
        {webCheckMessage && <p role="status" className="mt-2 text-xs text-muted">{webCheckMessage}</p>}
      </Card>
    </div>
  );
}
