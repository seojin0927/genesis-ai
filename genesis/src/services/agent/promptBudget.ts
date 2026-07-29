import { invoke } from "@tauri-apps/api/core";

export interface PromptSection {
  id: string;
  content: string;
  priority: number;
  minimumTokens?: number;
}

export interface BudgetedPrompt {
  text: string;
  included: string[];
  omitted: string[];
  usedTokens: number;
  usedChars: number;
}

function estimatePromptTokens(text: string): number {
  if (!text) return 0;
  const ascii = (text.match(/[\x00-\x7F]/g) || []).length;
  const nonAscii = text.length - ascii;
  return Math.ceil(ascii / 3.6 + nonAscii / 1.8);
}

export interface ModelLimits {
  contextWindowTokens: number;
  maxCompletionTokens: number;
}

export async function fetchModelLimits(provider: string, model: string): Promise<ModelLimits> {
  try {
    const limits = await invoke<ModelLimits>("get_model_limits", { providerType: provider, model });
    return limits;
  } catch {
    // Default fallback if backend endpoint isn't ready
    return {
      contextWindowTokens: 128000,
      maxCompletionTokens: 8192,
    };
  }
}

function truncatePromptSection(
  content: string,
  maxTokens: number
): string {
  const currentTokens = estimatePromptTokens(content);
  if (currentTokens <= maxTokens) return content;
  if (maxTokens <= 20) return content.slice(0, Math.max(0, maxTokens * 3));
  const marker = "\n...[context budget truncated]...\n";
  const markerTokens = estimatePromptTokens(marker);
  const available = Math.max(0, maxTokens - markerTokens);
  
  // Approximate char reduction by token ratio
  const ratio = available / currentTokens;
  const targetChars = Math.floor(content.length * ratio);
  
  const head = Math.ceil(targetChars * 0.72);
  const tail = Math.max(0, targetChars - head);
  return content.slice(0, head) + marker + content.slice(-tail);
}

export function composeBudgetedPrompt(
  sections: readonly PromptSection[],
  maxTokens: number
): BudgetedPrompt {
  const ordered = sections
    .map((section, index) => ({ section, index }))
    .sort(
      (a, b) =>
        b.section.priority - a.section.priority || a.index - b.index
    );
  const accepted = new Map<string, string>();
  const omitted: string[] = [];
  let remaining = Math.max(0, maxTokens);

  for (const { section } of ordered) {
    if (!section.content) continue;
    const minimum = Math.max(0, section.minimumTokens ?? 0);
    const separatorTokens = accepted.size > 0 ? 1 : 0; // rough separator tokens
    const allowance = Math.max(0, remaining - separatorTokens);
    if (allowance < minimum) {
      omitted.push(section.id);
      continue;
    }
    const selected = truncatePromptSection(section.content, allowance);
    if (!selected) {
      omitted.push(section.id);
      continue;
    }
    accepted.set(section.id, selected);
    remaining -= estimatePromptTokens(selected) + separatorTokens;
  }

  const text = sections
    .map((section) => accepted.get(section.id) || "")
    .filter(Boolean)
    .join("\n\n");
  return {
    text,
    included: sections
      .map((section) => section.id)
      .filter((id) => accepted.has(id)),
    omitted,
    usedTokens: estimatePromptTokens(text),
    usedChars: text.length,
  };
}

interface CacheEntry {
  content: string;
  epoch: number;
}

export class RunContextCache {
  private readonly files = new Map<string, CacheEntry>();
  private epoch = 0;

  async read(
    path: string,
    loader: () => Promise<string>
  ): Promise<string> {
    const key = this.key(path);
    const cached = this.files.get(key);
    if (cached) return cached.content;
    const content = await loader();
    this.files.set(key, { content, epoch: this.epoch });
    return content;
  }

  invalidate(paths: Iterable<string>): void {
    this.epoch++;
    for (const path of paths) this.files.delete(this.key(path));
  }

  clear(): void {
    this.files.clear();
    this.epoch++;
  }

  get size(): number {
    return this.files.size;
  }

  private key(path: string): string {
    return path.replace(/\\/g, "/").toLowerCase();
  }
}

export function compactConversationHistory<
  T extends { role: string; content: string },
>(history: readonly T[], maxTokens: number): T[] {
  if (maxTokens <= 0 || history.length === 0) return [];
  const selected: T[] = [];
  let remaining = maxTokens;
  for (let index = history.length - 1; index >= 0; index--) {
    const message = history[index];
    const cost = estimatePromptTokens(message.content) + 5; // overhead per message
    if (cost <= remaining) {
      selected.unshift(message);
      remaining -= cost;
    } else {
      break;
    }
  }
  return selected;
}
