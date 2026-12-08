import { ExternalLink } from "lucide-react";
import { Button, Card } from "@/components/ui/primitives";
import { openExternalSafe } from "@/lib/tauri";

export function CommunityKeyGuide({ onOpenSettings, courseId }: {
  onOpenSettings: () => void;
  courseId?: number;
}) {
  const site = courseId ? `https://course.sjtu.plus/course/${courseId}` : "https://course.sjtu.plus";
  return (
    <Card className="space-y-3 p-4">
      <p className="text-sm text-secondary">填入你的个人 API Key，就可以在这里查看评分和同学们的评价。</p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="primary" onClick={onOpenSettings}>去填写我的 API Key</Button>
        <Button size="sm" variant="outline" onClick={() => openExternalSafe(site)}>
          <ExternalLink className="h-3.5 w-3.5" />前往选课社区原站查看
        </Button>
      </div>
    </Card>
  );
}
