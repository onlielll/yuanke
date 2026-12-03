import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export type RatingTier = "high" | "mid" | "low" | "none";

/**
 * 3-tier color grading inspired by Ace4taurus/Course_data:
 * >= 4.5 green, >= 3.5 yellow/amber, < 3.5 red
 */
export function getRatingTier(score: number | null | undefined, count = 0): RatingTier {
  if (score === null || score === undefined || count <= 0 || score <= 0) return "none";
  if (score >= 4.5) return "high";
  if (score >= 3.5) return "mid";
  return "low";
}

export function formatScore(score: number | null | undefined, count = 0): string {
  if (score === null || score === undefined || count <= 0 || score <= 0) return "—";
  return score.toFixed(2);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return "未缓存";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const diffMs = Math.max(0, Date.now() - date.getTime());
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  return date.toLocaleDateString("zh-CN");
}

export function extractErrorMessage(err: unknown): string {
  if (typeof err === "string") return err;
  if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
    return err.message;
  }
  return "发生未知错误，请稍后重试";
}
