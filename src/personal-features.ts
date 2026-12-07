import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import type { AppDatabase } from "./database.ts";
import type { MemoryService } from "./memory-service.ts";
import type { RssFeedSource } from "./personal-connectors.ts";
import type { ProactiveWatchService, WatchRecord } from "./proactive-watch.ts";

export interface PersonaConfig {
  name: string;
  tone: "warm_efficient" | "concise_pro" | "friendly_companion";
  greeting: string;
  proactiveEnabled: boolean;
  briefTime: string;
  watchIntervalMinutes: number;
  rssFeeds: RssFeedSource[];
  notesDir: string;
}

export const DEFAULT_PERSONA_CONFIG: PersonaConfig = {
  name: "Avelune",
  tone: "warm_efficient",
  greeting: "你好，有什么我可以帮你推进的？",
  proactiveEnabled: false,
  briefTime: "08:30",
  watchIntervalMinutes: 30,
  rssFeeds: [],
  notesDir: "",
};

const PERSONA_KEY = "personal:persona";

export function readPersonaConfig(database: AppDatabase): PersonaConfig {
  const saved = database.setting<Partial<PersonaConfig>>(PERSONA_KEY) ?? {};
  return {
    name: typeof saved.name === "string" && saved.name.trim() ? saved.name.trim() : DEFAULT_PERSONA_CONFIG.name,
    tone:
      saved.tone === "concise_pro" || saved.tone === "friendly_companion"
        ? saved.tone
        : "warm_efficient",
    greeting:
      typeof saved.greeting === "string" && saved.greeting.trim()
        ? saved.greeting.trim()
        : DEFAULT_PERSONA_CONFIG.greeting,
    proactiveEnabled: Boolean(saved.proactiveEnabled),
    briefTime:
      typeof saved.briefTime === "string" && /^\d{2}:\d{2}$/.test(saved.briefTime)
        ? saved.briefTime
        : DEFAULT_PERSONA_CONFIG.briefTime,
    watchIntervalMinutes:
      typeof saved.watchIntervalMinutes === "number" && saved.watchIntervalMinutes >= 5
        ? Math.min(1440, Math.round(saved.watchIntervalMinutes))
        : DEFAULT_PERSONA_CONFIG.watchIntervalMinutes,
    rssFeeds: Array.isArray(saved.rssFeeds)
      ? saved.rssFeeds.filter((f): f is RssFeedSource => Boolean(f && typeof f.url === "string" && f.url.trim()))
      : [],
    notesDir: typeof saved.notesDir === "string" ? saved.notesDir.trim() : "",
  };
}

export function savePersonaConfig(database: AppDatabase, patch: Partial<PersonaConfig>): PersonaConfig {
  const current = readPersonaConfig(database);
  const next: PersonaConfig = {
    ...current,
    ...(typeof patch.name === "string" && patch.name.trim() ? { name: patch.name.trim().slice(0, 40) } : {}),
    ...(patch.tone === "warm_efficient" || patch.tone === "concise_pro" || patch.tone === "friendly_companion"
      ? { tone: patch.tone }
      : {}),
    ...(typeof patch.greeting === "string" ? { greeting: patch.greeting.trim().slice(0, 200) || DEFAULT_PERSONA_CONFIG.greeting } : {}),
    ...(patch.proactiveEnabled !== undefined ? { proactiveEnabled: Boolean(patch.proactiveEnabled) } : {}),
    ...(typeof patch.briefTime === "string" && /^\d{2}:\d{2}$/.test(patch.briefTime)
      ? { briefTime: patch.briefTime }
      : {}),
    ...(typeof patch.watchIntervalMinutes === "number" && Number.isFinite(patch.watchIntervalMinutes)
      ? { watchIntervalMinutes: Math.max(5, Math.min(1440, Math.round(patch.watchIntervalMinutes))) }
      : {}),
    ...(Array.isArray(patch.rssFeeds)
      ? {
          rssFeeds: patch.rssFeeds
            .filter((f) => f && typeof f.url === "string" && /^https?:\/\//i.test(f.url.trim()))
            .map((f) => ({
              url: f.url.trim(),
              ...(typeof f.topic === "string" && f.topic.trim() ? { topic: f.topic.trim() } : {}),
              ...(typeof f.sourceName === "string" && f.sourceName.trim() ? { sourceName: f.sourceName.trim() } : {}),
            })),
        }
      : {}),
    ...(typeof patch.notesDir === "string" ? { notesDir: patch.notesDir.trim() } : {}),
  };
  database.setSetting(PERSONA_KEY, next);
  return next;
}

export interface MemoryDigest {
  generatedAt: string;
  windowDays: number;
  summary: string;
  recentMemories: Array<{
    id: string;
    kind: string;
    scope: string;
    space: string;
    body: string;
    updatedAt: string;
  }>;
  pendingProposals: Array<{
    id: string;
    kind: string;
    body: string;
    reviewReason?: string;
    authorityConflict?: boolean;
  }>;
  activeWatches: WatchRecord[];
  spaces: Array<{ space: string; count: number }>;
}

/**
 * Infers a human-friendly Space label from a memory's scope/kind/attribute.
 */
export function classifyMemorySpace(item: { scope?: string; kind?: string; attribute?: string; body?: string }): string {
  const scope = String(item.scope ?? "").trim();
  if (scope) {
    const base = scope.split(/[/\\]/).filter(Boolean).pop();
    return base ? `项目 · ${base}` : "项目";
  }
  const attr = String(item.attribute ?? "");
  if (attr.startsWith("technology.")) return "技术偏好";
  if (attr.startsWith("communication.") || attr.startsWith("profile.")) return "个人画像";
  if (attr.startsWith("news.")) return "资讯兴趣";
  if (item.kind === "experience") return "执行经验";
  return "个人生活与全局";
}

export function buildMemoryDigest(
  memory: MemoryService,
  proactiveWatch: ProactiveWatchService,
  windowDays = 7,
): MemoryDigest {
  const cutoffMs = Date.now() - windowDays * 24 * 60 * 60 * 1000;
  const allItems = memory.list({ status: "active" });
  const recent = allItems
    .filter((item: any) => Date.parse(item.updatedAt ?? item.updated_at ?? item.createdAt ?? item.created_at ?? "") >= cutoffMs)
    .slice(0, 20)
    .map((item: any) => ({
      id: item.id,
      kind: item.kind,
      scope: item.scope,
      space: classifyMemorySpace(item),
      body: item.body,
      updatedAt: item.updatedAt ?? item.updated_at ?? item.createdAt ?? item.created_at ?? "",
    }));

  const spaceCounts = new Map<string, number>();
  for (const item of allItems) {
    const sp = classifyMemorySpace(item);
    spaceCounts.set(sp, (spaceCounts.get(sp) ?? 0) + 1);
  }
  const spaces = [...spaceCounts.entries()]
    .map(([space, count]) => ({ space, count }))
    .sort((a, b) => b.count - a.count);

  const pendingProposals = memory.proposals().map((p: any) => ({
    id: String(p.id),
    kind: String(p.kind),
    body: String(p.body),
    ...(p.reviewReason ? { reviewReason: String(p.reviewReason) } : {}),
    ...(p.authorityConflict ? { authorityConflict: true } : {}),
  }));

  const activeWatches = proactiveWatch.listWatches("watching");
  const summary = `最近 ${windowDays} 天新增或更新了 ${recent.length} 条记忆，当前共 ${allItems.length} 条有效记忆、${pendingProposals.length} 条待确认候选、${activeWatches.length} 个主动关注项。`;

  return {
    generatedAt: new Date().toISOString(),
    windowDays,
    summary,
    recentMemories: recent,
    pendingProposals,
    activeWatches,
    spaces,
  };
}

export interface PlainBackupBundle {
  format: "avelune-backup";
  version: 1;
  encrypted: false;
  exportedAt: string;
  persona: PersonaConfig;
  memories: unknown[];
  proposals: unknown[];
  watches: WatchRecord[];
  briefBatches: unknown[];
}

export interface EncryptedBackupBundle {
  format: "avelune-backup";
  version: 1;
  encrypted: true;
  algorithm: "aes-256-gcm";
  kdf: "scrypt";
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
  exportedAt: string;
}

export type BackupBundle = PlainBackupBundle | EncryptedBackupBundle;

export function exportPersonalBackup(
  database: AppDatabase,
  memory: MemoryService,
  proactiveWatch: ProactiveWatchService,
  passphrase?: string,
): BackupBundle {
  const exportedAt = new Date().toISOString();
  const hasBriefTable = Boolean(
    database.sql
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='brief_batches'")
      .get(),
  );
  const briefBatches = hasBriefTable
    ? database.sql
        .prepare("SELECT brief_id, owner, date, items_json, created_at FROM brief_batches ORDER BY created_at DESC LIMIT 60")
        .all()
    : [];

  const plain: PlainBackupBundle = {
    format: "avelune-backup",
    version: 1,
    encrypted: false,
    exportedAt,
    persona: readPersonaConfig(database),
    memories: memory.list({}),
    proposals: memory.proposals(),
    watches: proactiveWatch.listWatches(),
    briefBatches,
  };

  const secret = passphrase?.trim();
  if (!secret) return plain;

  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(secret, salt, 32);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(plain), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    format: "avelune-backup",
    version: 1,
    encrypted: true,
    algorithm: "aes-256-gcm",
    kdf: "scrypt",
    salt: salt.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    ciphertext: encrypted.toString("base64"),
    exportedAt,
  };
}

export function decryptPersonalBackup(bundle: EncryptedBackupBundle, passphrase: string): PlainBackupBundle {
  const salt = Buffer.from(bundle.salt, "base64");
  const iv = Buffer.from(bundle.iv, "base64");
  const tag = Buffer.from(bundle.tag, "base64");
  const ciphertext = Buffer.from(bundle.ciphertext, "base64");
  const key = scryptSync(passphrase, salt, 32);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  return JSON.parse(plaintext) as PlainBackupBundle;
}
