export function rpc<T = any>(action: string, payload?: unknown): Promise<T> {
  if (!window.zhiwo) return Promise.reject(new Error('桌面通信桥接未就绪'));
  return window.zhiwo.invoke<T>(action, payload);
}

export const FACET_LABELS: Record<string, string> = {
  voice: '语言风格',
  behavior: '行为习惯',
  knowledge: '知识图谱',
  thinking: '思维方式',
  preference: '明确偏好',
  people: '人物关系',
  fact: '客观事实',
  decision: '项目决定',
  convention: '约定规范',
  note: '随手笔记',
};

export const VISIBILITY_LABELS: Record<string, string> = {
  vault: '仅归档 (vault)',
  derive: '只提炼 (derive)',
  agents: '给 AI (agents)',
  public: '可公开 (public)',
};

export const PROFICIENCY_LABELS: Record<string, string> = {
  expert: '精通（免讲基础）',
  familiar: '了解',
  learning: '正在学（请讲清原理）',
};

export function fmtTime(iso?: string): string {
  if (!iso) return '';
  return iso.slice(0, 16).replace('T', ' ');
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    /* ignore clipboard denied in headless env */
  }
}
