/**
 * 闪念胶囊五色标签系统
 * 灵感来自锤子科技「闪念胶囊」的颜色语义
 * 使用 Tailwind v4 兼容的 CSS 变量
 */
const COLOR_MAP: Record<string, { name: string; color: string; tags: string[] }> = {
  red: {
    name: "重要",
    color: "rgb(239,68,68)",    // red-500
    tags: ["重要", "紧急", "urgent", "important", "critical"],
  },
  orange: {
    name: "待办",
    color: "rgb(249,115,22)",   // orange-500
    tags: ["待办", "todo", "task", "任务", "回复", "跟进"],
  },
  green: {
    name: "完成",
    color: "rgb(34,197,94)",    // green-500
    tags: ["完成", "done", "completed", "✓", "搞定"],
  },
  blue: {
    name: "工作",
    color: "rgb(59,130,246)",   // blue-500
    tags: ["工作", "work", "项目", "project", "开发", "dev"],
  },
  purple: {
    name: "灵感",
    color: "rgb(168,85,247)",   // purple-500
    tags: ["灵感", "想法", "idea", "闪念", "创意", "思考", "随笔"],
  },
} as const;

export type CapsuleColorKey = keyof typeof COLOR_MAP;

/**
 * 根据 memo 标签返回对应的胶囊颜色
 */
export function getCapsuleColor(tags: string[]): CapsuleColorKey | null {
  if (!tags || tags.length === 0) return null;
  const lowerTags = tags.map((t) => t.toLowerCase());
  for (const key of ["red", "orange", "green", "blue", "purple"] as CapsuleColorKey[]) {
    const config = COLOR_MAP[key];
    if (config.tags.some((t) => lowerTags.includes(t.toLowerCase()))) {
      return key;
    }
  }
  return null;
}

/**
 * 获取胶囊颜色 RGB 值，用于 CSS 变量
 */
export function getCapsuleColorRgb(tags: string[]): string | null {
  const color = getCapsuleColor(tags);
  if (!color) return null;
  return COLOR_MAP[color].color;
}

/**
 * 获取胶囊颜色名称
 */
export function getCapsuleColorName(tags: string[]): string | null {
  const color = getCapsuleColor(tags);
  if (!color) return null;
  return COLOR_MAP[color].name;
}
