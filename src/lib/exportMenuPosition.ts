export function exportMenuPosition(
  trigger: Pick<DOMRect, "right" | "top" | "bottom">,
  viewportWidth: number,
  viewportHeight: number,
  menuHeight: number,
  sidebarRight = 0,
) {
  const margin = 12;
  const minLeft = sidebarRight + margin;
  const width = Math.min(272, viewportWidth - margin - minLeft);
  const left = Math.max(minLeft, Math.min(trigger.right - width, viewportWidth - margin - width));
  const below = trigger.bottom + 6;
  const above = trigger.top - 6 - menuHeight;
  const preferredTop = below + menuHeight > viewportHeight - margin && above >= margin ? above : below;
  const top = Math.max(margin, Math.min(preferredTop, viewportHeight - margin - menuHeight));
  return { left, top, width };
}
