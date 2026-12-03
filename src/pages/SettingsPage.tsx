import React from "react";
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
  getWebWorkerBaseUrl,
  isTauriRuntime,
  openExternalSafe,
  setWebWorkerBaseUrl,
} from "@/lib/tauri";
import { cn, extractErrorMessage, formatBytes } from "@/lib/utils";
import type { AiProviderId, UpdateCheckResult } from "@/types/ipc";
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

export function SettingsPage() {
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

  const isDesktop = isTauriRuntime();
  const [workerUrlInput, setWorkerUrlInput] = React.useState(() => getWebWorkerBaseUrl());
  const [showWorkerConfig, setShowWorkerConfig] = React.useState(false);
  const [showAiAdvanced, setShowAiAdvanced] = React.useState(false);
  const [jcourseKeyInput, setJcourseKeyInput] = React.useState("");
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

  const [cacheBusy, setCacheBusy] = React.useState(false);
  const [cacheMsg, setCacheMsg] = React.useState<string | null>(null);

  const [updateBusy, setUpdateBusy] = React.useState(false);
  const [updateInfo, setUpdateInfo] = React.useState<UpdateCheckResult | null>(null);
  const [updateErr, setUpdateErr] = React.useState<string | null>(null);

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
    const trimmed = jcourseKeyInput.trim();
    if (!trimmed) return;
    setJcourseBusy(true);
    setJcourseMsg(null);
    try {
      const res = await api.saveJcourseKey(trimmed);
      setJcourseKeyInput("");
      setJcourseMsg({
        ok: res.valid,
        text: res.valid ? `连接成功，当前账号：${res.username || "已认证"}` : res.message,
      });
      queryClient.invalidateQueries({ queryKey: ["app-status"] });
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
      const res = await api.verifyJcourseKey();
      setJcourseMsg({ ok: res.valid, text: res.message });
      queryClient.invalidateQueries({ queryKey: ["app-status"] });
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
      setJcourseMsg({ ok: true, text: "已移除选课社区密钥。" });
      queryClient.invalidateQueries({ queryKey: ["app-status"] });
    } catch (e) {
      setJcourseMsg({ ok: false, text: extractErrorMessage(e) });
    } finally {
      setJcourseBusy(false);
    }
  };

  const handleTestAi = async () => {
    setTestingAi(true);
    setAiMsg(null);
    try {
      const res = await api.testAiConnection({
        provider: selectedProvider,
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        apiKey: aiKeyInput.trim() ? aiKeyInput.trim() : null,
      });
      setAiMsg({
        ok: res.ok,
        text: res.ok ? `${res.message}（响应 ${res.latencyMs} ms）` : res.message,
      });
    } catch (e) {
      setAiMsg({ ok: false, text: extractErrorMessage(e) });
    } finally {
      setTestingAi(false);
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
      await api.clearCache(scope);
      setCacheMsg("缓存已清理。");
      queryClient.invalidateQueries({ queryKey: ["cache-stats"] });
      queryClient.invalidateQueries({ queryKey: ["watchlist-detail"] });
      queryClient.invalidateQueries({ queryKey: ["course-detail"] });
    } catch (e) {
      setCacheMsg(extractErrorMessage(e));
    } finally {
      setCacheBusy(false);
    }
  };

  const handleCheckUpdate = async () => {
    setUpdateBusy(true);
    setUpdateErr(null);
    try {
      const res = await api.checkForUpdates();
      setUpdateInfo(res);
    } catch (e) {
      setUpdateErr(extractErrorMessage(e));
    } finally {
      setUpdateBusy(false);
    }
  };

  const status = statusQuery.data;
  const activeProviderMeta = aiConfigQuery.data?.providers.find(
    (p) => p.provider === selectedProvider
  );
  const providerLink = PROVIDER_KEY_URL[selectedProvider];

  return (
    <div className="mx-auto max-w-2xl space-y-5 pb-12 view-enter">
      {/* Section 1: jCourse Account Key (Desktop) or Built-in Public Cache (Web) */}
      <Card className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
              <KeyRound className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-[14px] font-semibold text-foreground">选课社区连接</h3>
              <p className="mt-0.5 text-xs text-muted">
                {isDesktop
                  ? "粘贴你在 course.sjtu.plus 创建的个人 API Key，用于获取课程评分与学生评价，加密保存在本机钥匙串。"
                  : "网页版已接入公共只读课评缓存，普通同学无需注册或填写任何密钥即可直接查评分与评价。"}
              </p>
            </div>
          </div>
          {isDesktop && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => openExternalSafe("https://course.sjtu.plus/api-key")}
            >
              <ExternalLink className="h-3.5 w-3.5" />
              获取密钥
            </Button>
          )}
        </div>

        {!isDesktop ? (
          <div className="mt-4 space-y-3">
            <div
              className={cn(
                "flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-xs",
                status?.jcourseKey.configured
                  ? "border-ok/25 bg-ok-soft/45"
                  : "border-warn/30 bg-warn-soft/45"
              )}
            >
              <div className="flex items-center gap-2">
                <CheckCircle2
                  className={cn(
                    "h-4 w-4",
                    status?.jcourseKey.configured ? "text-ok" : "text-warn"
                  )}
                />
                <span className="font-medium text-foreground">
                  {status?.jcourseKey.configured
                    ? "免密公共课评服务已连接"
                    : "暂未连接到课评缓存服务"}
                </span>
              </div>
              <Button
                variant="ghost"
                size="sm"
                disabled={jcourseBusy}
                onClick={handleVerifyJcourseKey}
              >
                重新检测
              </Button>
            </div>

            <div>
              <button
                type="button"
                onClick={() => setShowWorkerConfig((v) => !v)}
                className="inline-flex items-center gap-1 text-[11.5px] text-muted hover:text-foreground cursor-pointer"
              >
                {showWorkerConfig ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                高级设置（自定义数据服务地址）
              </button>
              {showWorkerConfig && (
                <div className="mt-2 flex items-center gap-2">
                  <Input
                    value={workerUrlInput}
                    onChange={(e) => setWorkerUrlInput(e.target.value)}
                    placeholder="留空默认同域 /api，或填 https://api.yourdomain.com"
                    className="font-mono text-xs"
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => {
                      setWebWorkerBaseUrl(workerUrlInput);
                      handleVerifyJcourseKey();
                    }}
                  >
                    保存并检测
                  </Button>
                </div>
              )}
            </div>
          </div>
        ) : (
          <>
            {status?.jcourseKey.configured && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-ok/25 bg-ok-soft/45 px-3.5 py-2.5 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <CheckCircle2 className="h-4 w-4 text-ok" />
                  <span className="font-medium text-foreground">
                    已连接{status.username ? ` · ${status.username}` : ""}
                  </span>
                  {status.jcourseKey.fingerprint && (
                    <span className="font-mono text-[11px] text-muted">
                      #{status.jcourseKey.fingerprint.slice(0, 8)}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={jcourseBusy}
                    onClick={handleVerifyJcourseKey}
                  >
                    检查连接
                  </Button>
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={jcourseBusy}
                    onClick={handleDeleteJcourseKey}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    断开
                  </Button>
                </div>
              </div>
            )}

            <div className="mt-4 flex items-center gap-2">
              <Input
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={jcourseKeyInput}
                onChange={(e) => setJcourseKeyInput(e.target.value)}
                placeholder={
                  status?.jcourseKey.configured
                    ? "输入新的 API Key 以更换…"
                    : "粘贴 course.sjtu.plus 个人 API Key…"
                }
                onKeyDown={(e) => e.key === "Enter" && handleSaveJcourseKey()}
              />
              <Button
                variant="primary"
                disabled={jcourseBusy || !jcourseKeyInput.trim()}
                onClick={handleSaveJcourseKey}
              >
                {jcourseBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                保存并验证
              </Button>
            </div>
          </>
        )}

        {jcourseMsg && (
          <div
            className={cn(
              "mt-3 rounded-lg border px-3 py-2 text-xs",
              jcourseMsg.ok
                ? "border-ok/30 bg-ok-soft text-ok"
                : "border-bad/30 bg-bad-soft text-bad"
            )}
          >
            {jcourseMsg.text}
          </div>
        )}
      </Card>

      {/* Section 2: Clear AI Service Configuration */}
      <Card className="p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent">
            <Bot className="h-4 w-4" />
          </div>
          <div>
            <h3 className="text-[14px] font-semibold text-foreground">AI 评价分析</h3>
            <p className="mt-0.5 text-xs text-muted">
              提供两种使用方式，可按需选择：
            </p>
          </div>
        </div>

        {/* Clear two-mode guide */}
        <div className="mt-3.5 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="rounded-xl border border-border bg-surface-subtle/40 p-3">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <span>方式一：网页 AI 对比包</span>
              <Badge tone="ok">免配置</Badge>
            </div>
            <p className="mt-1 text-[11.5px] leading-relaxed text-muted">
              无需填写下方密钥。在课表或课程详情点「复制给网页 AI」，直接粘贴到 DeepSeek / Gemini / ChatGPT 等网页对话即可使用。
            </p>
          </div>
          <div className="rounded-xl border border-border bg-surface-subtle/40 p-3">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <span>方式二：应用内一键生成</span>
              <Badge tone="neutral">自备密钥</Badge>
            </div>
            <p className="mt-1 text-[11.5px] leading-relaxed text-muted">
              在下方填入 API Key 并测试通过后，可在课程详情与老师对比弹窗内直接生成总结并自动缓存。
            </p>
          </div>
        </div>

        {/* Collapsible Advanced Built-in AI Key Section */}
        <div className="mt-4 border-t border-border/70 pt-3">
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
              高级选项：配置内置 AI 密钥（选填）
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
            <div className="flex items-center gap-2">
              <Input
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
          <div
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

      {/* Section 3: Local Cache */}
      <Card className="p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-8.5 w-8.5 shrink-0 items-center justify-center rounded-xl bg-surface-subtle text-secondary">
            <Database className="h-4 w-4" />
          </div>
          <div className="flex-1 min-w-0">
            <h3 className="text-[14px] font-semibold text-foreground">本地离线缓存</h3>
            <p className="mt-0.5 text-xs text-muted">
              已查看过的课程评分、评价和 AI 总结保存在本机，再次打开无需等待。
            </p>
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
                  <div className="text-[11px] text-muted">AI 总结</div>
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
                onClick={() => handleClearCache("ai")}
              >
                清理 AI 总结
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={cacheBusy}
                onClick={() => handleClearCache("reviews")}
              >
                清理评价缓存
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={cacheBusy}
                onClick={() => handleClearCache("all")}
              >
                清空全部缓存
              </Button>
            </div>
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
                  v0.3.0
                </Badge>
              </div>
              <p className="mt-0.5 text-xs text-muted">
                课程评价来自 course.sjtu.plus · 学期开课目录参考 SJTU-Geek Course+
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={updateBusy} onClick={handleCheckUpdate}>
              <RefreshCw className={cn("h-3.5 w-3.5", updateBusy && "animate-spin")} />
              检查更新
            </Button>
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

        {updateInfo && (
          <div
            className={cn(
              "mt-3.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-xs",
              updateInfo.hasUpdate
                ? "border-accent/30 bg-accent-soft/45 text-foreground"
                : "border-ok/25 bg-ok-soft/40 text-ok"
            )}
          >
            <div>
              <span className="font-medium">{updateInfo.message}</span>
              {updateInfo.hasUpdate && updateInfo.releaseNotes && (
                <p className="mt-1 line-clamp-2 text-[11.5px] text-secondary">
                  {updateInfo.releaseNotes}
                </p>
              )}
            </div>
            {updateInfo.hasUpdate && (
              <Button
                variant="primary"
                size="sm"
                onClick={() => openExternalSafe(updateInfo.releaseUrl)}
              >
                前往下载 v{updateInfo.latestVersion}
              </Button>
            )}
          </div>
        )}
        {updateErr && (
          <div className="mt-3 rounded-lg border border-bad/30 bg-bad-soft px-3 py-2 text-xs text-bad">
            检查更新失败：{updateErr}
          </div>
        )}
      </Card>
    </div>
  );
}
