import { DAYS, PERIOD_TIMES, layoutDayBlocks, parityBadge, type GridBlock } from "./timetable.ts";
import type { ScheduleCourseEntry } from "@/types/ipc";

export function imageStats(entries: ScheduleCourseEntry[]) {
  let pickedCount = 0;
  let credits = 0;
  const mornings = new Set<number>();
  for (const entry of entries) {
    const pick = entry.offeredClasses.find(c => c.picked);
    if (!pick) continue;
    pickedCount++;
    credits += entry.credit || pick.lesson.credit || 0;
    for (const slot of pick.lesson.timeSlots) {
      if (slot.startPeriod > 2) continue;
      for (let week = 0; week < 32; week++) {
        if (slot.weekMask & (1 << week)) mornings.add(week * 7 + slot.day);
      }
    }
  }
  return { pickedCount, credits: Number(credits.toFixed(2)), earlyMornings: mornings.size };
}

export function cardColors(style: Pick<CSSStyleDeclaration, "getPropertyValue">, index: number, picked: boolean) {
  const color = (suffix: string) => style.getPropertyValue(`--course-${index}-${suffix}`).trim();
  return {
    background: color(picked ? "fill" : "tint"),
    text: color(picked ? "text" : "ink"),
    border: color(picked ? "fill" : "dash"),
  };
}

const font = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif';

function fittedText(ctx: CanvasRenderingContext2D, value: string, width: number) {
  if (ctx.measureText(value).width <= width) return value;
  let result = "";
  for (const char of value) {
    if (ctx.measureText(result + char + "…").width > width) break;
    result += char;
  }
  return result + "…";
}

export async function timetableImage(plan: string, term: string, entries: ScheduleCourseEntry[],
  blocks: GridBlock[], colors: Map<string, number>): Promise<Blob> {
  const left = 106, top = 167, column = 166, row = 68;
  const right = left + column * DAYS.length;
  const bottom = top + row * PERIOD_TIMES.length;
  const width = right + 28, height = bottom + 66;
  const canvas = document.createElement("canvas");
  canvas.width = width * 2;
  canvas.height = height * 2;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("图片暂时无法生成，请重试。");
  ctx.scale(2, 2);
  const style = getComputedStyle(document.documentElement);
  const color = (name: string) => style.getPropertyValue("--" + name).trim();
  const roundedRect = (x: number, y: number, w: number, h: number, r: number) => {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  };
  const line = (x: number, y: number, x2: number, y2: number, stroke: string, weight = 1) => {
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x2, y2);
    ctx.strokeStyle = stroke;
    ctx.lineWidth = weight;
    ctx.stroke();
  };
  const label = (value: string, x: number, y: number, size: number, ink: string, weight = 400, maxWidth = width) => {
    ctx.fillStyle = ink;
    ctx.font = `${weight} ${size}px ${font}`;
    ctx.fillText(fittedText(ctx, value, maxWidth), x, y);
  };
  const courseTitle = (name: string, x: number, y: number, maxWidth: number, maxLines: number, ink: string) => {
    ctx.font = `600 16px ${font}`;
    let row = "";
    let lines = 1;
    for (const char of name) {
      if (row && ctx.measureText(row + char).width > maxWidth && lines < maxLines) {
        label(row, x, y, 16, ink, 600, maxWidth);
        row = "";
        lines++;
        y += 21;
      }
      row += char;
    }
    label(row, x, y, 16, ink, 600, maxWidth);
    return y + 23;
  };
  ctx.fillStyle = color("bg");
  ctx.fillRect(0, 0, width, height);

  label(term ? term.replace("_", " 学年 · 第 ") + " 学期" : "周课表", 30, 37, 15, color("ink-2"));
  label(plan, 28, 84, 37, color("ink"), 600, width - 60);
  const stats = imageStats(entries);
  label(`已排 ${stats.credits} 学分     ·     已定 ${stats.pickedCount} 门     ·     本学期早八 ${stats.earlyMornings} 次（第 1–2 节）`,
    30, 113, 16, color("ink-2"));
  ctx.textAlign = "right";
  label("实色 已选定     虚线 待选     红框 撞课", right, 113, 14, color("ink-3"));
  ctx.textAlign = "left";

  ctx.fillStyle = color("surface");
  roundedRect(28, top - 38, right - 28, bottom - top + 38, 12);
  ctx.fill();
  ctx.textAlign = "center";
  for (const [i, day] of DAYS.entries()) {
    const x = left + column * i;
    label(day, x + column / 2, top - 14, 16, color("ink-2"), 600);
    line(x, top - 32, x, bottom, color("line"));
  }
  PERIOD_TIMES.forEach((time, i) => {
    const y = top + row * i;
    const divider = [4, 8, 10].includes(i);
    line(28, y, right, y, color(divider ? "band" : "line"), divider ? 2 : 1);
    label(`第 ${i + 1} 节`, 67, y + 30, 15, color("ink"), 600);
    label(time, 67, y + 51, 13, color("ink-3"));
  });
  ctx.textAlign = "left";
  for (let day = 1; day <= DAYS.length; day++) {
    for (const block of layoutDayBlocks(blocks.filter(b => b.day === day))) {
      const lane = column / block.colCount;
      const x = left + (day - 1) * column + lane * block.colIndex + 3;
      const y = top + (block.startPeriod - 1) * row + 3;
      const w = Math.max(1, lane - 6), h = (block.endPeriod - block.startPeriod + 1) * row - 6;
      const palette = cardColors(style, colors.get(block.code) ?? 0, block.isPicked);
      ctx.save();
      roundedRect(x, y, w, h, Math.min(8, w / 2));
      ctx.fillStyle = palette.background;
      ctx.fill();
      ctx.strokeStyle = block.hasConflict ? color("bad") : palette.border;
      ctx.lineWidth = block.hasConflict ? 3 : 1.5;
      ctx.setLineDash(block.isPicked || block.hasConflict ? [] : [5, 3]);
      ctx.stroke();
      ctx.clip();
      ctx.setLineDash([]);
      if (block.hasConflict) {
        for (let offset = -h; offset < w; offset += 12) {
          line(x + offset, y + h, x + offset + h, y, color("bad-soft"), 4);
        }
      }
      const inner = Math.max(0, w - 16);
      const detailY = courseTitle(block.courseName, x + 8, y + 24, inner,
        Math.min(3, Math.max(1, Math.floor((h - 40) / 21))), palette.text);
      let inset = 8;
      const parity = parityBadge(block.weekMask);
      if (parity && inner >= 36) {
        ctx.fillStyle = palette.text;
        ctx.globalAlpha = 0.16;
        roundedRect(x + inset, detailY - 14, 34, 18, 5);
        ctx.fill();
        ctx.globalAlpha = 1;
        label(parity + "周", x + inset + 5, detailY, 12, palette.text, 600);
        inset += 39;
      }
      label(block.location || block.pickedTeacher || block.code, x + inset, detailY, 13,
        palette.text, 400, w - inset - 6);
      if (detailY + 22 < y + h && block.pickedTeacher && block.location) {
        label(block.pickedTeacher, x + 8, detailY + 22, 13, palette.text, 400, inner);
      }
      ctx.restore();
    }
  }
  ctx.textAlign = "center";
  ctx.globalAlpha = 0.55;
  label("源课 YuanKe · yuanke-4qi.pages.dev", width / 2, bottom + 41, 13, color("ink-3"));
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob);
    else reject(new Error("图片暂时无法生成，请重试。"));
  }, "image/png"));
}
