import { isTauriRuntime, openExternalSafe as openExternalUrl } from "@/lib/tauri";

export const JW_HOME_URL = "https://i.sjtu.edu.cn/";
export const JW_RECOMMENDED_URL = JW_HOME_URL + "xsxk/tjxkbkk_cxTjxkBkkIndex.html?gnmkdm=N253519&layout=default";

export function JwLink({ recommended = false }) {
  const url = recommended ? JW_RECOMMENDED_URL : JW_HOME_URL;
  const props = {
    className: "inline-flex shrink-0 cursor-pointer rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs font-medium text-accent hover:bg-accent-soft",
    title: "新窗口打开交大官方教务网，源课不接触账号密码",
    children: recommended ? "打开推荐课表 ↗" : "打开教务选课 ↗",
  };
  return isTauriRuntime()
    ? <button type="button" onClick={() => void openExternalUrl(url)} {...props} />
    : <a href={url} target="_blank" rel="noopener noreferrer" {...props} />;
}
