import { ExternalLink } from "lucide-react";
import { Button, Card } from "@/components/ui/primitives";
import { isTauriRuntime, openExternalSafe } from "@/lib/tauri";

export function CommunityKeyGuide({ onOpenSettings, courseId, teacherId }: {
  onOpenSettings: () => void;
  courseId?: number;
  teacherId?: number | null;
}) {
  const site = courseId ? `https://course.sjtu.plus/course/${courseId}`
    : teacherId ? `https://course.sjtu.plus/teacher/${teacherId}` : "https://course.sjtu.plus";
  return (
    <Card className="space-y-3 p-4">
      <p className="text-sm text-secondary">排课可以直接用。想看老师评分和同学们的评价，可以连接你的选课社区账号。</p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="primary" onClick={onOpenSettings}>去填写我的 API Key</Button>
        <a href={site} target="_blank" rel="noopener noreferrer"
          className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-border px-2.5 text-xs font-medium hover:bg-surface-subtle"
          onClick={event => {
            if (isTauriRuntime()) { event.preventDefault(); void openExternalSafe(site); }
          }}>
          <ExternalLink className="h-3.5 w-3.5" />前往选课社区原站查看
        </a>
      </div>
    </Card>
  );
}
