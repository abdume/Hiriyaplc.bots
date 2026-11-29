/// <reference types="node" />
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import { GoogleGenAI } from '@google/genai';

interface TtsCacheEntry {
  audioBase64: string;
  mimeType: string;
  cachedAt: number;
}

const TTS_CACHE_FILE = path.resolve(process.cwd(), '.tablebot-tts-cache.json');
let cachedGenAiClient: GoogleGenAI | null = null;
let cachedGenAiKey = '';
let ttsQuotaCooldownUntil = 0;
let ttsQuotaNotice = '';
const ttsAudioCache = new Map<string, TtsCacheEntry>();
const MAX_TTS_CACHE_ENTRIES = 48;

function loadTtsCacheFromDisk() {
  try {
    if (!fs.existsSync(TTS_CACHE_FILE)) return;
    const raw = fs.readFileSync(TTS_CACHE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, TtsCacheEntry>;
    if (parsed && typeof parsed === 'object') {
      Object.entries(parsed).slice(-MAX_TTS_CACHE_ENTRIES).forEach(([k, v]) => {
        if (v && typeof v.audioBase64 === 'string' && v.audioBase64.length > 64) {
          ttsAudioCache.set(k, v);
        }
      });
    }
  } catch {
    // ignore corrupt disk cache
  }
}

function saveTtsCacheToDisk() {
  try {
    const obj: Record<string, TtsCacheEntry> = {};
    for (const [k, v] of ttsAudioCache.entries()) {
      obj[k] = v;
    }
    fs.writeFileSync(TTS_CACHE_FILE, JSON.stringify(obj), 'utf8');
  } catch {
    // ignore disk write errors
  }
}

function ensureWavContainer(audioBase64: string, mimeType: string): { audioBase64: string; mimeType: string } {
  const rawBuf = Buffer.from(audioBase64, 'base64');
  if (rawBuf.length >= 12 && rawBuf.toString('ascii', 0, 4) === 'RIFF' && rawBuf.toString('ascii', 8, 12) === 'WAVE') {
    return { audioBase64, mimeType: 'audio/wav' };
  }
  const lowerMime = mimeType.toLowerCase();
  if (lowerMime.includes('mpeg') || lowerMime.includes('mp3') || lowerMime.includes('ogg')) {
    return { audioBase64, mimeType };
  }
  // Wrap raw 24kHz mono 16-bit PCM with a valid 44-byte WAV RIFF header so decodeAudioData/<audio> always decodes cleanly
  const sampleRate = 24000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + rawBuf.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(rawBuf.length, 40);
  const wavBuf = Buffer.concat([header, rawBuf]);
  return { audioBase64: wavBuf.toString('base64'), mimeType: 'audio/wav' };
}

loadTtsCacheFromDisk();

function getTtsClient(): GoogleGenAI | null {
  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;
  if (!cachedGenAiClient || cachedGenAiKey !== apiKey) {
    cachedGenAiClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedGenAiKey = apiKey;
    ttsQuotaCooldownUntil = 0;
    ttsQuotaNotice = '';
  }
  return cachedGenAiClient;
}

interface FolderLockEntry {
  enabled: boolean;
  code: string;
  updatedAt?: string;
}

interface RevokedUserEntry {
  at?: string;
  reason?: string;
  expiresAt?: number | null;
  durationMins?: number;
}

interface KnownTelegramChat {
  chatId: string;
  botId?: string;
  label?: string;
  updatedAt?: string;
}

interface NotifyConfig {
  enabled: boolean;
  recipientTarget: string;
  recipientChatId: string;
  telegramBotToken?: string;
  telegramEnabled: boolean;
  soundEnabled: boolean;
  browserPushEnabled: boolean;
  ignoreOwnActions: boolean;
  notifyOnAppOpen: boolean;
  notifyOnTableOpen: boolean;
  notifyOnAdd: boolean;
  notifyOnEdit: boolean;
  notifyOnDelete: boolean;
  updatedAt?: string;
}

interface UserNotificationRecord {
  id: string;
  timestamp: string;
  recipient: string;
  action: 'APP_OPEN' | 'OPEN' | 'ADD' | 'EDIT' | 'DELETE' | 'TEST';
  actor: string;
  source: string;
  platform?: string;
  deviceId?: string;
  deviceLabel?: string;
  telegramId?: string;
  telegramUsername?: string;
  botId?: string;
  botName?: string;
  summary: string;
  appOpenTime?: string;
  read: boolean;
  telegramSent?: boolean;
  telegramError?: string;
}

interface SharedSecurityState {
  accessCode: string;
  accessLockEnabled: boolean;
  cyberSecurityCode: string;
  cyberSecurityManager: string;
  cyberRequireCode: boolean;
  cyberAlwaysAsk: boolean;
  adminEmail: string;
  telegramDefaultFolder: string;
  folderLocks: Record<string, FolderLockEntry>;
  revokedUsers: Record<string, RevokedUserEntry>;
  telegramKnownChats: KnownTelegramChat[];
  notifyConfig?: NotifyConfig;
  deletedFolders?: Record<string, { name?: string; deletedAt: string; deletedBy?: string }>;
  deletedBotIds?: Record<string, { folder?: string; deletedAt: string }>;
  restoredFolders?: Record<string, { at: string }>;
  restoredBots?: Record<string, { at: string }>;
  forceLockAt: string | null;
  updatedAt: string | null;
  updatedBy: string;
  updatedBySession: string;
  source: string;
}

interface TrackedUserRecord {
  id: string;
  label: string;
  actor: string;
  role: string;
  source: string;
  platform: string;
  deviceId: string;
  deviceIds: string[];
  deviceLabel: string;
  telegramId: string;
  telegramUsername: string;
  ip: string;
  blocked: boolean;
  blockExpiresAt: number | null;
  blockDurationMins: number;
  blockedReason?: string;
  loggedOutAt?: string | null;
  unblockedAt?: string | null;
  opens: number;
  adds: number;
  edits: number;
  deletes: number;
  activeSeconds: number;
  firstSeen: string;
  lastSeen: string;
  lastAction?: string;
  lastBotName?: string;
}

interface ActivityLogRecord {
  id: string;
  timestamp: string;
  actor: string;
  action: string;
  source: string;
  deviceId?: string;
  deviceLabel?: string;
  telegramId?: string;
  telegramUsername?: string;
  platform?: string;
  botId?: string;
  botName?: string;
  summary: string;
}

interface ActivityStore {
  users: TrackedUserRecord[];
  logs: ActivityLogRecord[];
  notifications: UserNotificationRecord[];
  updatedAt: string;
}

const STATE_FILE = path.resolve(process.cwd(), '.tablebot-security.json');
const ACTIVITY_FILE = path.resolve(process.cwd(), '.tablebot-activity.json');
function resolveAppPort(): number {
  const idx = process.argv.indexOf('--port');
  if (idx !== -1 && process.argv[idx + 1]) {
    const parsed = Number(process.argv[idx + 1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const eqArg = process.argv.find((a) => a.startsWith('--port='));
  if (eqArg) {
    const parsed = Number(eqArg.split('=')[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 3000;
}
const PORT = resolveAppPort();

const DEFAULT_NOTIFY_CONFIG: NotifyConfig = {
  enabled: true,
  recipientTarget: 'abe6599',
  recipientChatId: '',
  telegramBotToken: '',
  telegramEnabled: true,
  soundEnabled: true,
  browserPushEnabled: true,
  ignoreOwnActions: true,
  notifyOnAppOpen: true,
  notifyOnTableOpen: true,
  notifyOnAdd: true,
  notifyOnEdit: true,
  notifyOnDelete: true,
  updatedAt: new Date().toISOString(),
};

const DEFAULT_SECURITY_STATE: SharedSecurityState = {
  accessCode: '1234',
  accessLockEnabled: true,
  cyberSecurityCode: '1234',
  cyberSecurityManager: 'Abdulfeta',
  cyberRequireCode: true,
  cyberAlwaysAsk: true,
  adminEmail: 'umery1969@gmail.com',
  telegramDefaultFolder: '',
  folderLocks: {},
  revokedUsers: {},
  telegramKnownChats: [],
  notifyConfig: { ...DEFAULT_NOTIFY_CONFIG },
  deletedFolders: {},
  deletedBotIds: {},
  restoredFolders: {},
  restoredBots: {},
  forceLockAt: null,
  updatedAt: null,
  updatedBy: '',
  updatedBySession: '',
  source: 'server_default',
};

function createDefaultActivityStore(): ActivityStore {
  const nowIso = new Date().toISOString();
  return {
    users: [
      {
        id: 'umery1969@gmail.com',
        label: 'umery1969@gmail.com',
        actor: 'umery1969@gmail.com',
        role: 'admin',
        source: 'Admin',
        platform: 'Admin',
        deviceId: '',
        deviceIds: [],
        deviceLabel: 'Workspace Admin',
        telegramId: '',
        telegramUsername: '',
        ip: '',
        blocked: false,
        blockExpiresAt: null,
        blockDurationMins: 0,
        opens: 0,
        adds: 0,
        edits: 0,
        deletes: 0,
        activeSeconds: 0,
        firstSeen: nowIso,
        lastSeen: nowIso,
      },
      {
        id: 'abdulfeta',
        label: 'Abdulfeta (Manager of Cyber Security)',
        actor: 'abdulfeta',
        role: 'cyber_security_manager',
        source: 'Security',
        platform: 'Security',
        deviceId: '',
        deviceIds: [],
        deviceLabel: 'Cyber Security Control',
        telegramId: '',
        telegramUsername: '',
        ip: '',
        blocked: false,
        blockExpiresAt: null,
        blockDurationMins: 0,
        opens: 0,
        adds: 0,
        edits: 0,
        deletes: 0,
        activeSeconds: 0,
        firstSeen: nowIso,
        lastSeen: nowIso,
      },
    ],
    logs: [],
    notifications: [],
    updatedAt: nowIso,
  };
}

function normalizeCode(raw: unknown): string {
  return String(raw === undefined || raw === null ? '' : raw)
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim();
}

function normKey(raw: unknown): string {
  return String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase();
}

function stripParens(raw: unknown): string {
  return normKey(raw).replace(/\s*\([^)]*\)\s*/g, '').trim();
}

function matchesIdentity(a: unknown, b: unknown): boolean {
  const na = normKey(a);
  const nb = normKey(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const sa = stripParens(na);
  const sb = stripParens(nb);
  if (sa && sb && sa === sb) return true;
  return false;
}

function extractClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  const raw = Array.isArray(fwd) ? fwd[0] : (fwd || req.socket.remoteAddress || '');
  return String(raw).split(',')[0].trim().replace(/^::ffff:/, '');
}

function parseUserAgent(uaRaw: unknown): { platform: string; deviceLabel: string; source: string } {
  const ua = String(uaRaw || '');
  const isTg = /telegram/i.test(ua);
  let os = 'Desktop';
  let platform = 'Browser';
  if (/iphone/i.test(ua)) {
    os = 'iPhone';
    platform = 'Phone';
  } else if (/ipad/i.test(ua)) {
    os = 'iPad';
    platform = 'Phone';
  } else if (/android/i.test(ua)) {
    os = 'Android Phone';
    platform = 'Phone';
  } else if (/windows/i.test(ua)) {
    os = 'Windows PC';
  } else if (/macintosh|mac os x/i.test(ua)) {
    os = 'Mac';
  } else if (/linux/i.test(ua)) {
    os = 'Linux';
  }

  let browser = 'Browser';
  if (isTg) {
    browser = /mobile|android|iphone/i.test(ua) ? 'Telegram Mobile' : 'Telegram Desktop';
    platform = 'Telegram';
  } else if (/edg\//i.test(ua)) {
    browser = 'Edge';
  } else if (/samsungbrowser/i.test(ua)) {
    browser = 'Samsung Browser';
  } else if (/opr\/|opera/i.test(ua)) {
    browser = 'Opera';
  } else if (/chrome|crios/i.test(ua)) {
    browser = 'Chrome';
  } else if (/firefox|fxios/i.test(ua)) {
    browser = 'Firefox';
  } else if (/safari/i.test(ua)) {
    browser = 'Safari';
  }

  const source = platform === 'Telegram' ? 'Telegram' : platform === 'Phone' ? 'Phone Browser' : 'Desktop Browser';
  return { platform, deviceLabel: `${os} · ${browser}`, source };
}

function sanitizeTelegramBotToken(raw: unknown): string {
  const s = String(raw === undefined || raw === null ? '' : raw).trim();
  if (!s) return '';
  return /^\d{5,15}:[A-Za-z0-9_-]{20,}$/.test(s) ? s : '';
}

function normalizeNotifyConfig(raw: unknown, existing?: NotifyConfig): NotifyConfig {
  const base = existing ? { ...DEFAULT_NOTIFY_CONFIG, ...existing } : { ...DEFAULT_NOTIFY_CONFIG };
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const target = typeof src.recipientTarget === 'string' && src.recipientTarget.trim()
    ? src.recipientTarget.trim().slice(0, 80)
    : base.recipientTarget || 'abe6599';
  const chatId = typeof src.recipientChatId === 'string'
    ? src.recipientChatId.trim().slice(0, 64)
    : (base.recipientChatId || '');
  const incomingToken = typeof src.telegramBotToken === 'string'
    ? sanitizeTelegramBotToken(src.telegramBotToken)
    : '';
  const keptToken = incomingToken || sanitizeTelegramBotToken(base.telegramBotToken) || sanitizeTelegramBotToken(process.env.TELEGRAM_BOT_TOKEN);
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled,
    recipientTarget: target,
    recipientChatId: chatId,
    telegramBotToken: keptToken,
    telegramEnabled: typeof src.telegramEnabled === 'boolean' ? src.telegramEnabled : base.telegramEnabled,
    soundEnabled: typeof src.soundEnabled === 'boolean' ? src.soundEnabled : base.soundEnabled,
    browserPushEnabled: typeof src.browserPushEnabled === 'boolean' ? src.browserPushEnabled : base.browserPushEnabled,
    ignoreOwnActions: typeof src.ignoreOwnActions === 'boolean' ? src.ignoreOwnActions : base.ignoreOwnActions,
    notifyOnAppOpen: typeof src.notifyOnAppOpen === 'boolean' ? src.notifyOnAppOpen : base.notifyOnAppOpen,
    notifyOnTableOpen: typeof src.notifyOnTableOpen === 'boolean' ? src.notifyOnTableOpen : base.notifyOnTableOpen,
    notifyOnAdd: typeof src.notifyOnAdd === 'boolean' ? src.notifyOnAdd : base.notifyOnAdd,
    notifyOnEdit: typeof src.notifyOnEdit === 'boolean' ? src.notifyOnEdit : base.notifyOnEdit,
    notifyOnDelete: typeof src.notifyOnDelete === 'boolean' ? src.notifyOnDelete : base.notifyOnDelete,
    updatedAt: typeof src.updatedAt === 'string' && src.updatedAt ? src.updatedAt : (base.updatedAt || new Date().toISOString()),
  };
}

function sanitizeNotifyConfigForClient(cfg?: NotifyConfig) {
  const c = normalizeNotifyConfig(cfg);
  const tok = c.telegramBotToken || '';
  return {
    enabled: c.enabled,
    recipientTarget: c.recipientTarget,
    recipientChatId: c.recipientChatId,
    telegramEnabled: c.telegramEnabled,
    soundEnabled: c.soundEnabled,
    browserPushEnabled: c.browserPushEnabled,
    ignoreOwnActions: c.ignoreOwnActions,
    notifyOnAppOpen: c.notifyOnAppOpen,
    notifyOnTableOpen: c.notifyOnTableOpen,
    notifyOnAdd: c.notifyOnAdd,
    notifyOnEdit: c.notifyOnEdit,
    notifyOnDelete: c.notifyOnDelete,
    hasTelegramBotToken: Boolean(tok),
    telegramBotTokenMasked: tok ? `***${tok.slice(-6)}` : '',
    updatedAt: c.updatedAt,
  };
}

function sanitizeSecurityStateForClient(st: SharedSecurityState) {
  return {
    ...st,
    notifyConfig: sanitizeNotifyConfigForClient(st.notifyConfig),
  };
}

function loadPersistedSecurityState(): SharedSecurityState {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = fs.readFileSync(STATE_FILE, 'utf8');
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<SharedSecurityState>;
        return {
          ...DEFAULT_SECURITY_STATE,
          ...parsed,
          accessCode: normalizeCode(parsed.accessCode) || '1234',
          cyberSecurityCode: normalizeCode(parsed.cyberSecurityCode) || '1234',
          folderLocks: parsed.folderLocks && typeof parsed.folderLocks === 'object' ? parsed.folderLocks : {},
          revokedUsers: parsed.revokedUsers && typeof parsed.revokedUsers === 'object' ? parsed.revokedUsers : {},
          telegramKnownChats: Array.isArray(parsed.telegramKnownChats) ? parsed.telegramKnownChats : [],
          notifyConfig: normalizeNotifyConfig(parsed.notifyConfig),
          deletedFolders: parsed.deletedFolders && typeof parsed.deletedFolders === 'object' ? parsed.deletedFolders : {},
          deletedBotIds: parsed.deletedBotIds && typeof parsed.deletedBotIds === 'object' ? parsed.deletedBotIds : {},
          restoredFolders: parsed.restoredFolders && typeof parsed.restoredFolders === 'object' ? parsed.restoredFolders : {},
          restoredBots: parsed.restoredBots && typeof parsed.restoredBots === 'object' ? parsed.restoredBots : {},
        };
      }
    }
  } catch (err) {
    console.error('Failed to load security state file:', err);
  }
  return { ...DEFAULT_SECURITY_STATE, notifyConfig: normalizeNotifyConfig(undefined) };
}

function loadPersistedActivityStore(): ActivityStore {
  try {
    if (fs.existsSync(ACTIVITY_FILE)) {
      const raw = fs.readFileSync(ACTIVITY_FILE, 'utf8');
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<ActivityStore>;
        const defaults = createDefaultActivityStore();
        const users = Array.isArray(parsed.users) && parsed.users.length > 0 ? parsed.users : defaults.users;
        const logs = Array.isArray(parsed.logs) ? parsed.logs.slice(0, 400) : [];
        const notifications = Array.isArray(parsed.notifications) ? parsed.notifications.slice(0, 200) : [];
        return {
          users,
          logs,
          notifications,
          updatedAt: parsed.updatedAt || new Date().toISOString(),
        };
      }
    }
  } catch (err) {
    console.error('Failed to load activity store file:', err);
  }
  return createDefaultActivityStore();
}

let currentSecurityState: SharedSecurityState = loadPersistedSecurityState();
let activityStore: ActivityStore = loadPersistedActivityStore();
const sseClients = new Set<Response>();
let lastHeartbeatBroadcastAt = 0;
const recentAppOpenNotifyMap = new Map<string, number>();

function saveSecurityStateToDisk(next: SharedSecurityState): void {
  try {
    const tmpFile = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmpFile, STATE_FILE);
  } catch {
    try {
      fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2), 'utf8');
    } catch (innerErr) {
      console.error('Failed to persist security state:', innerErr);
    }
  }
}

function saveActivityStoreToDisk(next: ActivityStore): void {
  try {
    const tmpFile = `${ACTIVITY_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmpFile, ACTIVITY_FILE);
  } catch {
    try {
      fs.writeFileSync(ACTIVITY_FILE, JSON.stringify(next, null, 2), 'utf8');
    } catch (innerErr) {
      console.error('Failed to persist activity store:', innerErr);
    }
  }
}

function broadcastSecurityUpdate(payload: SharedSecurityState): void {
  const safePayload = sanitizeSecurityStateForClient(payload);
  const data = `event: security_update\ndata: ${JSON.stringify(safePayload)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(data);
    } catch {
      sseClients.delete(client);
    }
  }
}

function broadcastActivityUpdate(store: ActivityStore): void {
  const unreadCount = (store.notifications || []).filter((n) => !n.read).length;
  const data = `event: activity_update\ndata: ${JSON.stringify({
    users: store.users,
    logs: store.logs.slice(0, 250),
    notifications: (store.notifications || []).slice(0, 120),
    unreadCount,
    updatedAt: store.updatedAt,
  })}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(data);
    } catch {
      sseClients.delete(client);
    }
  }
}

function broadcastUserNotification(notif: UserNotificationRecord): void {
  const unreadCount = (activityStore.notifications || []).filter((n) => !n.read).length;
  const data = `event: user_notification\ndata: ${JSON.stringify({
    notification: notif,
    unreadCount,
    notifyConfig: sanitizeNotifyConfigForClient(currentSecurityState.notifyConfig),
  })}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(data);
    } catch {
      sseClients.delete(client);
    }
  }
}

function normalizeHandleKey(raw: unknown): string {
  return String(raw === undefined || raw === null ? '' : raw)
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();
}

function isActorSameAsRecipient(
  input: {
    actor?: string;
    label?: string;
    telegramUsername?: string;
    telegramId?: string;
    deviceLabel?: string;
  },
  recipientTarget: string,
): boolean {
  const targetClean = normalizeHandleKey(recipientTarget);
  if (!targetClean) return false;
  const candidates = [
    input.actor,
    input.label,
    input.telegramUsername,
    input.telegramId,
    input.deviceLabel,
  ];
  return candidates.some((c) => {
    const raw = normalizeHandleKey(c);
    if (!raw) return false;
    if (raw === targetClean) return true;
    const noParens = normalizeHandleKey(stripParens(raw));
    if (noParens && noParens === targetClean) return true;
    return false;
  });
}

function resolveKnownChatIdForRecipient(target: string): string {
  const cleanTarget = normalizeHandleKey(target);
  if (!cleanTarget) return '';
  const cfg = normalizeNotifyConfig(currentSecurityState.notifyConfig);
  if (cfg.recipientChatId && /^-?\d+$/.test(cfg.recipientChatId)) return cfg.recipientChatId;
  if (/^-?\d+$/.test(target.trim())) return target.trim();

  const known = currentSecurityState.telegramKnownChats || [];
  const hitKnown = known.find((kc) => {
    const lbl = normalizeHandleKey(kc.label);
    const noPar = normalizeHandleKey(stripParens(kc.label));
    return lbl === cleanTarget || noPar === cleanTarget || normalizeHandleKey(kc.chatId) === cleanTarget;
  });
  if (hitKnown && hitKnown.chatId) return String(hitKnown.chatId);

  const hitUser = (activityStore.users || []).find((u) => {
    const un = normalizeHandleKey(u.telegramUsername);
    const ac = normalizeHandleKey(u.actor);
    const lb = normalizeHandleKey(u.label);
    return Boolean(u.telegramId) && (un === cleanTarget || ac === cleanTarget || lb === cleanTarget);
  });
  if (hitUser && hitUser.telegramId) return String(hitUser.telegramId);
  return '';
}

async function resolveTelegramChatIdViaUpdates(botToken: string, recipientTarget: string): Promise<{
  foundChatId: string;
  botUsername: string;
  checkedUpdatesCount: number;
  error?: string;
}> {
  const cleanTok = sanitizeTelegramBotToken(botToken);
  if (!cleanTok) return { foundChatId: '', botUsername: '', checkedUpdatesCount: 0, error: 'Invalid Telegram Bot Token' };
  const cleanTarget = normalizeHandleKey(recipientTarget);
  let botUsername = '';
  try {
    const meRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(cleanTok)}/getMe`);
    const meJson = (await meRes.json()) as { ok?: boolean; result?: { username?: string }; description?: string };
    if (!meJson.ok) {
      return { foundChatId: '', botUsername: '', checkedUpdatesCount: 0, error: meJson.description || 'Telegram getMe failed' };
    }
    botUsername = meJson.result?.username ? `@${meJson.result.username}` : '';
  } catch (err) {
    return { foundChatId: '', botUsername: '', checkedUpdatesCount: 0, error: err instanceof Error ? err.message : 'Network error' };
  }

  try {
    const updRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(cleanTok)}/getUpdates?limit=100`);
    const updJson = (await updRes.json()) as {
      ok?: boolean;
      description?: string;
      result?: Array<{
        message?: { from?: { id?: number; username?: string; first_name?: string; last_name?: string }; chat?: { id?: number; username?: string; title?: string } };
        edited_message?: { from?: { id?: number; username?: string; first_name?: string; last_name?: string }; chat?: { id?: number; username?: string } };
      }>;
    };
    if (!updJson.ok || !Array.isArray(updJson.result)) {
      return { foundChatId: '', botUsername, checkedUpdatesCount: 0, error: updJson.description || 'Telegram getUpdates failed' };
    }
    let foundChatId = '';
    for (let i = updJson.result.length - 1; i >= 0; i--) {
      const u = updJson.result[i];
      const msg = u.message || u.edited_message;
      if (!msg) continue;
      const from = msg.from || {};
      const chat = msg.chat || {};
      const cId = chat.id !== undefined ? String(chat.id) : (from.id !== undefined ? String(from.id) : '');
      const uName = normalizeHandleKey(from.username || chat.username);
      const fName = normalizeHandleKey(from.first_name);
      const fullName = normalizeHandleKey(`${from.first_name || ''} ${from.last_name || ''}`);
      if (cId) {
        const exists = (currentSecurityState.telegramKnownChats || []).some((k) => String(k.chatId) === cId);
        if (!exists) {
          currentSecurityState.telegramKnownChats = [
            { chatId: cId, label: uName ? `@${uName} (${cId})` : cId, updatedAt: new Date().toISOString() },
            ...(currentSecurityState.telegramKnownChats || []),
          ].slice(0, 20);
        }
      }
      if (cleanTarget && (uName === cleanTarget || fName === cleanTarget || fullName === cleanTarget || normalizeHandleKey(cId) === cleanTarget)) {
        foundChatId = cId;
        break;
      }
    }
    return { foundChatId, botUsername, checkedUpdatesCount: updJson.result.length };
  } catch (err) {
    return { foundChatId: '', botUsername, checkedUpdatesCount: 0, error: err instanceof Error ? err.message : 'Network error' };
  }
}

async function deliverNotificationToTelegram(notif: UserNotificationRecord): Promise<{ sent: boolean; error?: string }> {
  const cfg = normalizeNotifyConfig(currentSecurityState.notifyConfig);
  if (!cfg.enabled || !cfg.telegramEnabled) return { sent: false };
  const tok = sanitizeTelegramBotToken(cfg.telegramBotToken);
  if (!tok) return { sent: false };

  let chatId = resolveKnownChatIdForRecipient(cfg.recipientTarget || notif.recipient);
  if (!chatId) {
    const resolved = await resolveTelegramChatIdViaUpdates(tok, cfg.recipientTarget || notif.recipient);
    if (resolved.foundChatId) {
      chatId = resolved.foundChatId;
      currentSecurityState.notifyConfig = { ...cfg, recipientChatId: chatId };
      saveSecurityStateToDisk(currentSecurityState);
    }
  }
  if (!chatId) {
    return { sent: false, error: `Chat ID for ${cfg.recipientTarget} not linked yet (send /start to bot)` };
  }

  const actionLabels: Record<string, string> = {
    APP_OPEN: '📱 APP OPENED',
    OPEN: '📂 TABLE OPENED',
    ADD: '➕ NEW DATA ADDED',
    EDIT: '✏️ DATA EDITED',
    DELETE: '🗑️ DATA DELETED',
    TEST: '🔔 TEST ALERT',
  };
  const titleLine = actionLabels[notif.action] || notif.action;
  const lines = [
    `${titleLine} → ${notif.recipient}`,
    `User: ${notif.actor}${notif.deviceLabel ? ` (${notif.deviceLabel})` : ''}`,
    notif.botName && notif.botName !== 'Workspace' ? `Table: ${notif.botName}` : '',
    notif.summary ? `Details: ${notif.summary}` : '',
    `Time: ${new Date(notif.timestamp).toLocaleString('en-US', { hour12: true })}`,
  ].filter(Boolean);

  try {
    const res = await fetch(`https://api.telegram.org/bot${encodeURIComponent(tok)}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: lines.join('\n'),
      }),
    });
    const data = (await res.json()) as { ok?: boolean; description?: string };
    if (!data.ok) {
      return { sent: false, error: data.description || 'Telegram sendMessage failed' };
    }
    return { sent: true };
  } catch (err) {
    return { sent: false, error: err instanceof Error ? err.message : 'Telegram network error' };
  }
}

function maybeCreateUserNotification(input: {
  action: 'APP_OPEN' | 'OPEN' | 'ADD' | 'EDIT' | 'DELETE' | 'TEST';
  actor: string;
  label?: string;
  source: string;
  platform?: string;
  deviceId?: string;
  deviceLabel?: string;
  telegramId?: string;
  telegramUsername?: string;
  botId?: string;
  botName?: string;
  summary: string;
  timestamp?: string;
  appOpenTime?: string;
  forceTest?: boolean;
}): UserNotificationRecord | null {
  const cfg = normalizeNotifyConfig(currentSecurityState.notifyConfig);
  if (!cfg.enabled && !input.forceTest) return null;

  if (!input.forceTest) {
    if (input.action === 'APP_OPEN' && !cfg.notifyOnAppOpen) return null;
    if (input.action === 'OPEN' && !cfg.notifyOnTableOpen) return null;
    if (input.action === 'ADD' && !cfg.notifyOnAdd) return null;
    if (input.action === 'EDIT' && !cfg.notifyOnEdit) return null;
    if (input.action === 'DELETE' && !cfg.notifyOnDelete) return null;
    if (
      cfg.ignoreOwnActions &&
      isActorSameAsRecipient(
        {
          actor: input.actor,
          label: input.label,
          telegramUsername: input.telegramUsername,
          telegramId: input.telegramId,
          deviceLabel: input.deviceLabel,
        },
        cfg.recipientTarget,
      )
    ) {
      return null;
    }
  }

  if (input.action === 'APP_OPEN' && !input.forceTest) {
    const dedupKey = `${normKey(input.actor || input.deviceId || 'unknown')}::${normKey(input.deviceId || '')}`;
    const prevAt = recentAppOpenNotifyMap.get(dedupKey) || 0;
    const nowMs = Date.now();
    if (nowMs - prevAt < 20000) return null;
    recentAppOpenNotifyMap.set(dedupKey, nowMs);
  }

  const ts = input.timestamp || new Date().toISOString();
  const notif: UserNotificationRecord = {
    id: `ntf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    timestamp: ts,
    recipient: cfg.recipientTarget || 'abe6599',
    action: input.action,
    actor: String(input.actor || input.deviceId || 'Unknown User').slice(0, 120),
    source: String(input.source || 'Browser').slice(0, 60),
    platform: String(input.platform || '').slice(0, 40),
    deviceId: String(input.deviceId || '').slice(0, 80),
    deviceLabel: String(input.deviceLabel || '').slice(0, 120),
    telegramId: String(input.telegramId || '').slice(0, 60),
    telegramUsername: String(input.telegramUsername || '').slice(0, 80),
    botId: String(input.botId || '').slice(0, 80),
    botName: String(input.botName || 'Workspace').slice(0, 120),
    summary: String(input.summary || '').slice(0, 400),
    appOpenTime: input.appOpenTime ? String(input.appOpenTime).slice(0, 120) : undefined,
    read: false,
    telegramSent: false,
  };

  if (!Array.isArray(activityStore.notifications)) activityStore.notifications = [];
  activityStore.notifications.unshift(notif);
  if (activityStore.notifications.length > 200) {
    activityStore.notifications = activityStore.notifications.slice(0, 200);
  }
  activityStore.updatedAt = new Date().toISOString();
  saveActivityStoreToDisk(activityStore);
  broadcastUserNotification(notif);

  // Fire-and-forget Telegram notification delivery if configured
  deliverNotificationToTelegram(notif)
    .then((tgRes) => {
      if (tgRes.sent || tgRes.error) {
        notif.telegramSent = tgRes.sent;
        if (tgRes.sent) {
          (notif as UserNotificationRecord & { telegramSentAt?: string }).telegramSentAt = new Date().toISOString();
          delete notif.telegramError;
        } else if (tgRes.error) {
          notif.telegramError = tgRes.error;
        }
        saveActivityStoreToDisk(activityStore);
        broadcastActivityUpdate(activityStore);
      }
    })
    .catch(() => {});

  return notif;
}

function cleanupExpiredServerBlocks(): boolean {
  const now = Date.now();
  let changed = false;
  const expiredKeys: string[] = [];

  for (const key of Object.keys(currentSecurityState.revokedUsers || {})) {
    const entry = currentSecurityState.revokedUsers[key];
    if (entry && entry.expiresAt && now >= Number(entry.expiresAt)) {
      delete currentSecurityState.revokedUsers[key];
      expiredKeys.push(key);
      changed = true;
    }
  }

  for (const u of activityStore.users) {
    if (u.blocked) {
      const isExp =
        (u.blockExpiresAt && now >= Number(u.blockExpiresAt)) ||
        expiredKeys.some(
          (ek) =>
            matchesIdentity(u.id, ek) ||
            matchesIdentity(u.actor, ek) ||
            matchesIdentity(u.label, ek) ||
            (u.telegramId && matchesIdentity(u.telegramId, ek)) ||
            (u.telegramUsername && matchesIdentity(u.telegramUsername, ek)) ||
            (Array.isArray(u.deviceIds) && u.deviceIds.some((d) => matchesIdentity(d, ek))),
        );
      if (isExp) {
        u.blocked = false;
        u.blockExpiresAt = null;
        u.blockDurationMins = 0;
        u.blockedReason = '';
        u.unblockedAt = new Date().toISOString();
        changed = true;
      }
    }
  }

  if (changed) {
    const nowIso = new Date().toISOString();
    currentSecurityState.updatedAt = nowIso;
    activityStore.updatedAt = nowIso;
    if (expiredKeys.length > 0) {
      activityStore.logs.unshift({
        id: `log_exp_${Date.now()}`,
        timestamp: nowIso,
        actor: 'Security',
        action: 'AUTH',
        source: 'Security',
        platform: 'Security',
        botName: 'Workspace',
        summary: `Timed block expired — auto-unblocked: ${expiredKeys.join(', ')}`,
      });
      if (activityStore.logs.length > 400) activityStore.logs = activityStore.logs.slice(0, 400);
    }
    saveSecurityStateToDisk(currentSecurityState);
    saveActivityStoreToDisk(activityStore);
    broadcastSecurityUpdate(currentSecurityState);
    broadcastActivityUpdate(activityStore);
  }
  return changed;
}

function getBlockStatusForIdentity(query: {
  actor?: unknown;
  deviceId?: unknown;
  telegramId?: unknown;
  telegramUsername?: unknown;
}): {
  blocked: boolean;
  deviceBlocked: boolean;
  reason?: string;
  expiresAt?: number | null;
  blockedAt?: string;
} {
  cleanupExpiredServerBlocks();
  const candidates = [query.actor, query.deviceId, query.telegramId, query.telegramUsername]
    .map((v) => String(v || '').trim())
    .filter(Boolean);
  if (candidates.length === 0) return { blocked: false, deviceBlocked: false };

  const devId = normKey(query.deviceId);
  const tgId = normKey(query.telegramId);
  const tgU = normKey(query.telegramUsername);

  for (const k of Object.keys(currentSecurityState.revokedUsers || {})) {
    const entry = currentSecurityState.revokedUsers[k];
    if (!entry) continue;
    if (candidates.some((c) => matchesIdentity(c, k))) {
      const devBlocked = Boolean(
        (devId && matchesIdentity(devId, k)) ||
          (tgId && matchesIdentity(tgId, k)) ||
          (tgU && matchesIdentity(tgU, k)),
      );
      return {
        blocked: true,
        deviceBlocked: devBlocked,
        reason: entry.reason || 'Blocked & logged out by Admin / Cyber Control.',
        expiresAt: entry.expiresAt || null,
        blockedAt: entry.at || undefined,
      };
    }
  }

  for (const u of activityStore.users) {
    if (!u.blocked) continue;
    const matchUser = candidates.some(
      (c) =>
        matchesIdentity(c, u.id) ||
        matchesIdentity(c, u.actor) ||
        matchesIdentity(c, u.label) ||
        (u.telegramId && matchesIdentity(c, u.telegramId)) ||
        (u.telegramUsername && matchesIdentity(c, u.telegramUsername)) ||
        (u.deviceId && matchesIdentity(c, u.deviceId)) ||
        (Array.isArray(u.deviceIds) && u.deviceIds.some((d) => matchesIdentity(c, d))),
    );
    if (matchUser) {
      const devBlocked = Boolean(
        (devId && (matchesIdentity(devId, u.deviceId) || (u.deviceIds || []).some((d) => matchesIdentity(devId, d)))) ||
          (tgId && u.telegramId && matchesIdentity(tgId, u.telegramId)) ||
          (tgU && u.telegramUsername && matchesIdentity(tgU, u.telegramUsername)),
      );
      return {
        blocked: true,
        deviceBlocked: devBlocked,
        reason: u.blockedReason || 'Blocked & logged out by Admin / Cyber Control.',
        expiresAt: u.blockExpiresAt || null,
        blockedAt: u.loggedOutAt || undefined,
      };
    }
  }

  return { blocked: false, deviceBlocked: false };
}

function upsertServerTrackedUser(input: {
  actor?: string;
  label?: string;
  deviceId?: string;
  deviceLabel?: string;
  telegramId?: string;
  telegramUsername?: string;
  platform?: string;
  source?: string;
  ip?: string;
  action?: string;
  botName?: string;
  deltaSeconds?: number;
  timestamp?: string;
}): { user: TrackedUserRecord; isNew: boolean } {
  const nowIso = input.timestamp || new Date().toISOString();
  const actorRaw = String(input.actor || '').trim();
  const devId = String(input.deviceId || '').trim();
  const tgId = String(input.telegramId || '').trim();
  const tgUser = String(input.telegramUsername || '').trim();
  const primaryId = actorRaw || (tgId ? `tg_${tgId}` : devId ? `dev_${devId}` : '');
  const fallbackLabel = input.label || actorRaw || (tgUser ? `${tgUser} (${tgId})` : tgId || input.deviceLabel || devId || 'Unknown User');

  let existing: TrackedUserRecord | undefined;
  if (tgId) {
    existing = activityStore.users.find(
      (u) =>
        (u.telegramId && normKey(u.telegramId) === normKey(tgId)) ||
        matchesIdentity(u.id, primaryId) ||
        matchesIdentity(u.actor, actorRaw),
    );
  }
  if (!existing && primaryId) {
    existing = activityStore.users.find(
      (u) =>
        matchesIdentity(u.id, primaryId) ||
        matchesIdentity(u.actor, primaryId) ||
        matchesIdentity(u.label, primaryId),
    );
  }
  if (!existing && devId) {
    existing = activityStore.users.find(
      (u) =>
        (u.deviceId && normKey(u.deviceId) === normKey(devId)) ||
        (Array.isArray(u.deviceIds) && u.deviceIds.some((d) => normKey(d) === normKey(devId))),
    );
  }

  const isNew = !existing;
  if (!existing) {
    const lowerId = normKey(primaryId);
    const isAdm = lowerId === normKey(currentSecurityState.adminEmail);
    const isCy = lowerId === 'abdulfeta' || lowerId === normKey(currentSecurityState.cyberSecurityManager);
    existing = {
      id: primaryId || `user_${Date.now()}`,
      label: fallbackLabel,
      actor: actorRaw || primaryId,
      role: isAdm ? 'admin' : isCy ? 'cyber_security_manager' : 'editor',
      source: input.source || 'Browser',
      platform: input.platform || 'Browser',
      deviceId: devId,
      deviceIds: devId ? [devId] : [],
      deviceLabel: input.deviceLabel || '',
      telegramId: tgId,
      telegramUsername: tgUser,
      ip: input.ip || '',
      blocked: false,
      blockExpiresAt: null,
      blockDurationMins: 0,
      opens: 0,
      adds: 0,
      edits: 0,
      deletes: 0,
      activeSeconds: 0,
      firstSeen: nowIso,
      lastSeen: nowIso,
    };
    activityStore.users.push(existing);
  }

  if (devId) {
    existing.deviceId = devId;
    if (!Array.isArray(existing.deviceIds)) existing.deviceIds = [];
    if (!existing.deviceIds.some((d) => normKey(d) === normKey(devId))) {
      existing.deviceIds.push(devId);
    }
  }
  if (input.deviceLabel) existing.deviceLabel = input.deviceLabel;
  if (tgId) existing.telegramId = tgId;
  if (tgUser) existing.telegramUsername = tgUser;
  if (input.platform && existing.role !== 'admin' && existing.role !== 'cyber_security_manager') {
    existing.platform = input.platform;
  }
  if (input.source && existing.role !== 'admin' && existing.role !== 'cyber_security_manager') {
    existing.source = input.source;
  }
  if (input.ip) existing.ip = input.ip;
  if (input.label && input.label.length > existing.label.length && existing.role !== 'cyber_security_manager') {
    existing.label = input.label;
  }

  const seenMs = Date.parse(nowIso) || Date.now();
  const prevMs = Date.parse(existing.lastSeen || '') || 0;
  if (seenMs >= prevMs) existing.lastSeen = nowIso;
  if (!existing.firstSeen || seenMs < (Date.parse(existing.firstSeen) || Infinity)) {
    existing.firstSeen = nowIso;
  }

  const delta = Number(input.deltaSeconds) || 0;
  if (delta > 0 && delta <= 120) {
    existing.activeSeconds = (existing.activeSeconds || 0) + Math.round(delta);
  }

  if (input.action) existing.lastAction = input.action;
  if (input.botName) existing.lastBotName = input.botName;
  if (input.action === 'OPEN') existing.opens = (existing.opens || 0) + 1;
  else if (input.action === 'ADD') existing.adds = (existing.adds || 0) + 1;
  else if (input.action === 'EDIT') existing.edits = (existing.edits || 0) + 1;
  else if (input.action === 'DELETE') existing.deletes = (existing.deletes || 0) + 1;

  // Enforce any active block on actor / deviceId / telegramId
  const blk = getBlockStatusForIdentity({
    actor: existing.actor || existing.id,
    deviceId: existing.deviceId,
    telegramId: existing.telegramId,
    telegramUsername: existing.telegramUsername,
  });
  if (blk.blocked) {
    existing.blocked = true;
    existing.blockExpiresAt = blk.expiresAt || null;
    existing.blockedReason = blk.reason;
  }

  return { user: existing, isNew };
}

async function startServer(): Promise<void> {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.get('/api/security-state', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    cleanupExpiredServerBlocks();
    res.json({ ok: true, state: sanitizeSecurityStateForClient(currentSecurityState) });
  });

  app.post('/api/security-state', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const incoming = (req.body && typeof req.body === 'object' ? req.body : {}) as Partial<SharedSecurityState> & {
      force?: boolean;
    };

    const curTs = currentSecurityState.updatedAt ? Date.parse(currentSecurityState.updatedAt) || 0 : 0;
    const incTs = incoming.updatedAt ? Date.parse(incoming.updatedAt) || Date.now() : Date.now();

    if (!incoming.force && curTs > 0 && incTs < curTs) {
      res.json({ ok: true, staleIgnored: true, state: sanitizeSecurityStateForClient(currentSecurityState) });
      return;
    }

    const nextAccess = normalizeCode(incoming.accessCode);
    const nextCyber = normalizeCode(incoming.cyberSecurityCode);

    const nextState: SharedSecurityState = {
      accessCode: nextAccess || currentSecurityState.accessCode || '1234',
      accessLockEnabled:
        typeof incoming.accessLockEnabled === 'boolean'
          ? incoming.accessLockEnabled
          : currentSecurityState.accessLockEnabled,
      cyberSecurityCode: nextCyber || currentSecurityState.cyberSecurityCode || '1234',
      cyberSecurityManager:
        typeof incoming.cyberSecurityManager === 'string' && incoming.cyberSecurityManager.trim()
          ? incoming.cyberSecurityManager.trim()
          : currentSecurityState.cyberSecurityManager,
      cyberRequireCode:
        typeof incoming.cyberRequireCode === 'boolean'
          ? incoming.cyberRequireCode
          : currentSecurityState.cyberRequireCode,
      cyberAlwaysAsk:
        typeof incoming.cyberAlwaysAsk === 'boolean'
          ? incoming.cyberAlwaysAsk
          : currentSecurityState.cyberAlwaysAsk,
      adminEmail:
        typeof incoming.adminEmail === 'string' && incoming.adminEmail.trim()
          ? incoming.adminEmail.trim()
          : currentSecurityState.adminEmail,
      telegramDefaultFolder:
        typeof incoming.telegramDefaultFolder === 'string'
          ? incoming.telegramDefaultFolder
          : currentSecurityState.telegramDefaultFolder,
      folderLocks:
        incoming.folderLocks && typeof incoming.folderLocks === 'object'
          ? incoming.folderLocks
          : currentSecurityState.folderLocks,
      revokedUsers:
        incoming.revokedUsers && typeof incoming.revokedUsers === 'object'
          ? incoming.revokedUsers
          : currentSecurityState.revokedUsers,
      telegramKnownChats: Array.isArray(incoming.telegramKnownChats)
        ? incoming.telegramKnownChats
        : currentSecurityState.telegramKnownChats,
      notifyConfig: incoming.notifyConfig
        ? normalizeNotifyConfig(incoming.notifyConfig, currentSecurityState.notifyConfig)
        : normalizeNotifyConfig(currentSecurityState.notifyConfig),
      deletedFolders:
        incoming.deletedFolders && typeof incoming.deletedFolders === 'object'
          ? incoming.deletedFolders
          : currentSecurityState.deletedFolders || {},
      deletedBotIds:
        incoming.deletedBotIds && typeof incoming.deletedBotIds === 'object'
          ? incoming.deletedBotIds
          : currentSecurityState.deletedBotIds || {},
      restoredFolders:
        incoming.restoredFolders && typeof incoming.restoredFolders === 'object'
          ? incoming.restoredFolders
          : currentSecurityState.restoredFolders || {},
      restoredBots:
        incoming.restoredBots && typeof incoming.restoredBots === 'object'
          ? incoming.restoredBots
          : currentSecurityState.restoredBots || {},
      forceLockAt:
        typeof incoming.forceLockAt === 'string' || incoming.forceLockAt === null
          ? incoming.forceLockAt
          : currentSecurityState.forceLockAt,
      updatedAt: incoming.updatedAt || new Date().toISOString(),
      updatedBy: typeof incoming.updatedBy === 'string' ? incoming.updatedBy : currentSecurityState.updatedBy,
      updatedBySession:
        typeof incoming.updatedBySession === 'string' ? incoming.updatedBySession : '',
      source: typeof incoming.source === 'string' ? incoming.source : 'browser',
    };

    currentSecurityState = nextState;
    saveSecurityStateToDisk(currentSecurityState);
    broadcastSecurityUpdate(currentSecurityState);
    res.json({ ok: true, state: sanitizeSecurityStateForClient(currentSecurityState) });
  });

  app.get('/api/security-events', (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    cleanupExpiredServerBlocks();
    sseClients.add(res);
    res.write(`event: security_update\ndata: ${JSON.stringify(sanitizeSecurityStateForClient(currentSecurityState))}\n\n`);
    res.write(
      `event: activity_update\ndata: ${JSON.stringify({
        users: activityStore.users,
        logs: activityStore.logs.slice(0, 250),
        notifications: (activityStore.notifications || []).slice(0, 120),
        unreadCount: (activityStore.notifications || []).filter((n) => !n.read).length,
        updatedAt: activityStore.updatedAt,
      })}\n\n`,
    );

    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(heartbeat);
        sseClients.delete(res);
      }
    }, 25000);

    req.on('close', () => {
      clearInterval(heartbeat);
      sseClients.delete(res);
    });
  });

  app.get('/api/activity-state', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    cleanupExpiredServerBlocks();
    const blockStatus = getBlockStatusForIdentity({
      actor: req.query.actor,
      deviceId: req.query.deviceId,
      telegramId: req.query.telegramId,
      telegramUsername: req.query.telegramUsername,
    });
    res.json({
      ok: true,
      users: activityStore.users,
      logs: activityStore.logs.slice(0, 250),
      notifications: (activityStore.notifications || []).slice(0, 120),
      unreadCount: (activityStore.notifications || []).filter((n) => !n.read).length,
      notifyConfig: sanitizeNotifyConfigForClient(currentSecurityState.notifyConfig),
      updatedAt: activityStore.updatedAt,
      serverTime: new Date().toISOString(),
      blockStatus,
    });
  });

  app.post('/api/activity/heartbeat', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    cleanupExpiredServerBlocks();
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const uaInfo = parseUserAgent(req.headers['user-agent']);
    const ip = extractClientIp(req);
    const actor = String(body.actor || '').trim();
    const deviceId = String(body.deviceId || '').trim();
    const telegramId = String(body.telegramId || '').trim();
    const telegramUsername = String(body.telegramUsername || '').trim();
    const customDeviceLabel = String(body.deviceLabel || '').trim();
    const platform = telegramId ? 'Telegram' : String(body.platform || uaInfo.platform);
    const source = telegramId ? 'Telegram' : String(body.source || uaInfo.source);
    const deltaSeconds = Number(body.deltaSeconds) || 0;
    const appOpened = Boolean(body.appOpened) || String(body.action || '').toUpperCase() === 'APP_OPEN';
    const appOpenTime = String(body.appOpenTime || new Date().toISOString());

    let isNew = false;
    if (actor || deviceId || telegramId) {
      const up = upsertServerTrackedUser({
        actor,
        label: String(body.label || actor || ''),
        deviceId,
        deviceLabel: customDeviceLabel || uaInfo.deviceLabel,
        telegramId,
        telegramUsername,
        platform,
        source,
        ip,
        deltaSeconds,
      });
      isNew = up.isNew;
      if (appOpened || isNew) {
        const displayActor = String(body.label || actor || deviceId || 'User');
        const createdNotif = maybeCreateUserNotification({
          action: 'APP_OPEN',
          actor: displayActor,
          label: String(body.label || actor || ''),
          source,
          platform,
          deviceId,
          deviceLabel: customDeviceLabel || uaInfo.deviceLabel,
          telegramId,
          telegramUsername,
          botName: 'Workspace',
          summary: `Opened app at ${String(body.appOpenDisplay || new Date(appOpenTime).toLocaleString('en-US', { hour12: true }))}`,
          timestamp: appOpenTime,
          appOpenTime,
        });
        if (createdNotif) {
          activityStore.logs.unshift({
            id: `log_open_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
            timestamp: appOpenTime,
            actor: displayActor,
            action: 'AUTH',
            source,
            deviceId,
            deviceLabel: customDeviceLabel || uaInfo.deviceLabel,
            telegramId,
            telegramUsername,
            platform,
            botId: '',
            botName: 'Workspace',
            summary: createdNotif.summary,
          });
          if (activityStore.logs.length > 400) activityStore.logs = activityStore.logs.slice(0, 400);
        }
      }
      activityStore.updatedAt = new Date().toISOString();
      saveActivityStoreToDisk(activityStore);
    }

    const blockStatus = getBlockStatusForIdentity({ actor, deviceId, telegramId, telegramUsername });
    const nowMs = Date.now();
    if (isNew || appOpened || nowMs - lastHeartbeatBroadcastAt > 8000) {
      lastHeartbeatBroadcastAt = nowMs;
      broadcastActivityUpdate(activityStore);
    }

    res.json({
      ok: true,
      blockStatus,
      users: activityStore.users,
      logs: activityStore.logs.slice(0, 250),
      notifications: (activityStore.notifications || []).slice(0, 120),
      unreadCount: (activityStore.notifications || []).filter((n) => !n.read).length,
      securityState: sanitizeSecurityStateForClient(currentSecurityState),
      serverTime: new Date().toISOString(),
    });
  });

  app.post('/api/activity/log', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    cleanupExpiredServerBlocks();
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const uaInfo = parseUserAgent(req.headers['user-agent']);
    const ip = extractClientIp(req);

    const rawEntries = Array.isArray(body.entries)
      ? body.entries
      : body.entry && typeof body.entry === 'object'
        ? [body.entry]
        : [body];

    let changed = false;
    for (const item of rawEntries) {
      if (!item || typeof item !== 'object') continue;
      const e = item as Record<string, unknown>;
      const action = String(e.action || '').trim().toUpperCase();
      if (!action) continue;
      const actor = String(e.actor || body.actor || '').trim();
      const deviceId = String(e.deviceId || body.deviceId || '').trim();
      const telegramId = String(e.telegramId || body.telegramId || '').trim();
      const telegramUsername = String(e.telegramUsername || body.telegramUsername || '').trim();
      const isTgSource = String(e.source || '').toLowerCase() === 'telegram' || Boolean(telegramId);
      const platform = isTgSource ? 'Telegram' : String(e.platform || body.platform || uaInfo.platform);
      const source = isTgSource ? 'Telegram' : String(e.source || body.source || uaInfo.source);
      const deviceLabel = String(e.deviceLabel || body.deviceLabel || (isTgSource ? 'Telegram App / Bot' : uaInfo.deviceLabel));
      const logId = String(e.id || `log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
      const ts = String(e.timestamp || new Date().toISOString());
      const botId = String(e.botId || '');
      const botName = String(e.botName || 'Workspace');
      const summary = String(e.summary || '');

      const isNewLogEntry = !activityStore.logs.some((l) => l.id === logId);
      if (isNewLogEntry) {
        activityStore.logs.unshift({
          id: logId,
          timestamp: ts,
          actor: actor || deviceId || 'Unknown',
          action,
          source,
          deviceId,
          deviceLabel,
          telegramId,
          telegramUsername,
          platform,
          botId,
          botName,
          summary,
        });
        changed = true;

        let notifyAction: 'APP_OPEN' | 'OPEN' | 'ADD' | 'EDIT' | 'DELETE' | null = null;
        if (action === 'OPEN' || action === 'ADD' || action === 'EDIT' || action === 'DELETE') {
          notifyAction = action;
        } else if (action === 'APP_OPEN' || (action === 'AUTH' && /unlocked|signed in|switched|opened/i.test(summary))) {
          notifyAction = 'APP_OPEN';
        }
        if (notifyAction && !e.skipNotify) {
          maybeCreateUserNotification({
            action: notifyAction,
            actor: actor || deviceId || 'Unknown',
            source,
            platform,
            deviceId,
            deviceLabel,
            telegramId,
            telegramUsername,
            botId,
            botName,
            summary: summary || `${notifyAction} in ${botName}`,
            timestamp: ts,
            appOpenTime: notifyAction === 'APP_OPEN' ? ts : undefined,
          });
        }
      }

      if (actor || deviceId || telegramId) {
        upsertServerTrackedUser({
          actor,
          deviceId,
          deviceLabel,
          telegramId,
          telegramUsername,
          platform,
          source,
          ip: isTgSource ? '' : ip,
          action,
          botName,
          timestamp: ts,
        });
        changed = true;
      }
    }

    if (changed) {
      if (activityStore.logs.length > 400) activityStore.logs = activityStore.logs.slice(0, 400);
      activityStore.updatedAt = new Date().toISOString();
      saveActivityStoreToDisk(activityStore);
      broadcastActivityUpdate(activityStore);
    }

    res.json({
      ok: true,
      users: activityStore.users,
      logs: activityStore.logs.slice(0, 250),
      notifications: (activityStore.notifications || []).slice(0, 120),
      unreadCount: (activityStore.notifications || []).filter((n) => !n.read).length,
      updatedAt: activityStore.updatedAt,
    });
  });

  app.post('/api/activity/block', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const mode = String(body.mode || 'block').toLowerCase();
    const target = String(body.target || body.actor || '').trim();
    const telegramId = String(body.telegramId || '').trim();
    const telegramUsername = String(body.telegramUsername || '').trim();
    const deviceIds = Array.isArray(body.deviceIds)
      ? body.deviceIds.map((d) => String(d || '').trim()).filter(Boolean)
      : [];
    const byActor = String(body.byActor || 'Admin').trim();
    const durationMins = Number(body.durationMins) || 0;
    const reason = String(body.reason || 'Blocked & logged out by Admin / Cyber Security. All app data hidden.').trim();
    const nowIso = new Date().toISOString();

    const keysToMatch = Array.from(new Set([target, telegramId, telegramUsername, ...deviceIds].filter(Boolean)));
    if (keysToMatch.length === 0) {
      res.status(400).json({ ok: false, error: 'Missing target user or device identifier' });
      return;
    }

    // Collect any linked deviceIds/telegramIds from matching tracked users
    const matchedUsers = activityStore.users.filter((u) =>
      keysToMatch.some(
        (k) =>
          matchesIdentity(u.id, k) ||
          matchesIdentity(u.actor, k) ||
          matchesIdentity(u.label, k) ||
          (u.telegramId && matchesIdentity(u.telegramId, k)) ||
          (u.telegramUsername && matchesIdentity(u.telegramUsername, k)) ||
          (u.deviceId && matchesIdentity(u.deviceId, k)) ||
          (Array.isArray(u.deviceIds) && u.deviceIds.some((d) => matchesIdentity(d, k))),
      ),
    );
    const expandedKeys = new Set<string>(keysToMatch);
    for (const mu of matchedUsers) {
      if (mu.id) expandedKeys.add(mu.id);
      if (mu.actor) expandedKeys.add(mu.actor);
      if (mu.telegramId) expandedKeys.add(mu.telegramId);
      if (mu.telegramUsername) expandedKeys.add(mu.telegramUsername);
      if (mu.deviceId) expandedKeys.add(mu.deviceId);
      if (Array.isArray(mu.deviceIds)) mu.deviceIds.forEach((d) => d && expandedKeys.add(d));
    }

    if (mode === 'block') {
      const expiresAt = durationMins > 0 ? Date.now() + Math.round(durationMins * 60000) : null;
      if (!currentSecurityState.revokedUsers || typeof currentSecurityState.revokedUsers !== 'object') {
        currentSecurityState.revokedUsers = {};
      }
      for (const ek of expandedKeys) {
        currentSecurityState.revokedUsers[normKey(ek)] = {
          at: nowIso,
          reason,
          expiresAt,
          durationMins,
        };
      }
      if (matchedUsers.length > 0) {
        for (const mu of matchedUsers) {
          mu.blocked = true;
          mu.loggedOutAt = nowIso;
          mu.blockExpiresAt = expiresAt;
          mu.blockDurationMins = durationMins;
          mu.blockedReason = reason;
        }
      } else {
        activityStore.users.unshift({
          id: target || keysToMatch[0],
          label: target || keysToMatch[0],
          actor: target || keysToMatch[0],
          role: 'blocked',
          source: telegramId || target.startsWith('@') || /^\d+$/.test(target) ? 'Telegram' : 'Manual',
          platform: telegramId || target.startsWith('@') || /^\d+$/.test(target) ? 'Telegram' : 'Browser',
          deviceId: deviceIds[0] || '',
          deviceIds,
          deviceLabel: '',
          telegramId,
          telegramUsername,
          ip: '',
          blocked: true,
          blockExpiresAt: expiresAt,
          blockDurationMins: durationMins,
          blockedReason: reason,
          loggedOutAt: nowIso,
          opens: 0,
          adds: 0,
          edits: 0,
          deletes: 0,
          activeSeconds: 0,
          firstSeen: nowIso,
          lastSeen: nowIso,
        });
      }
      activityStore.logs.unshift({
        id: `log_blk_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        timestamp: nowIso,
        actor: byActor,
        action: 'BLOCK',
        source: 'Security',
        platform: 'Security',
        botName: 'Workspace',
        telegramId,
        summary: `Blocked & forced logout "${target || keysToMatch[0]}"${durationMins > 0 ? ` (${durationMins}m timed)` : ' (Permanent)'}`,
      });
    } else if (mode === 'unblock') {
      for (const rk of Object.keys(currentSecurityState.revokedUsers || {})) {
        if (Array.from(expandedKeys).some((ek) => matchesIdentity(rk, ek))) {
          delete currentSecurityState.revokedUsers[rk];
        }
      }
      for (const mu of matchedUsers) {
        mu.blocked = false;
        mu.blockExpiresAt = null;
        mu.blockDurationMins = 0;
        mu.blockedReason = '';
        mu.unblockedAt = nowIso;
      }
      activityStore.logs.unshift({
        id: `log_unblk_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        timestamp: nowIso,
        actor: byActor,
        action: 'AUTH',
        source: 'Security',
        platform: 'Security',
        botName: 'Workspace',
        telegramId,
        summary: `Unblocked user "${target || keysToMatch[0]}"`,
      });
    } else if (mode === 'delete') {
      for (const rk of Object.keys(currentSecurityState.revokedUsers || {})) {
        if (Array.from(expandedKeys).some((ek) => matchesIdentity(rk, ek))) {
          delete currentSecurityState.revokedUsers[rk];
        }
      }
      activityStore.users = activityStore.users.filter(
        (u) =>
          !Array.from(expandedKeys).some(
            (ek) =>
              matchesIdentity(u.id, ek) ||
              matchesIdentity(u.actor, ek) ||
              (u.telegramId && matchesIdentity(u.telegramId, ek)),
          ),
      );
      activityStore.logs.unshift({
        id: `log_delu_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        timestamp: nowIso,
        actor: byActor,
        action: 'DELETE',
        source: 'Security',
        platform: 'Security',
        botName: 'Workspace',
        summary: `Deleted user record "${target || keysToMatch[0]}"`,
      });
    }

    if (activityStore.logs.length > 400) activityStore.logs = activityStore.logs.slice(0, 400);
    currentSecurityState.updatedAt = nowIso;
    currentSecurityState.updatedBy = byActor;
    currentSecurityState.source = `server_${mode}`;
    activityStore.updatedAt = nowIso;

    saveSecurityStateToDisk(currentSecurityState);
    saveActivityStoreToDisk(activityStore);
    broadcastSecurityUpdate(currentSecurityState);
    broadcastActivityUpdate(activityStore);

    res.json({
      ok: true,
      state: sanitizeSecurityStateForClient(currentSecurityState),
      users: activityStore.users,
      logs: activityStore.logs.slice(0, 250),
    });
  });

  app.post('/api/activity/clear-logs', (_req: Request, res: Response) => {
    activityStore.logs = [];
    activityStore.updatedAt = new Date().toISOString();
    saveActivityStoreToDisk(activityStore);
    broadcastActivityUpdate(activityStore);
    res.json({ ok: true });
  });

  app.get('/api/notifications', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const list = (activityStore.notifications || []).slice(0, 200);
    const unreadCount = list.filter((n) => !n.read).length;
    res.json({
      ok: true,
      notifications: list,
      unreadCount,
      notifyConfig: sanitizeNotifyConfigForClient(currentSecurityState.notifyConfig),
      updatedAt: activityStore.updatedAt,
    });
  });

  app.post('/api/notifications/config', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const prevCfg = normalizeNotifyConfig(currentSecurityState.notifyConfig);
    const nextCfg = normalizeNotifyConfig(
      {
        ...body,
        updatedAt: new Date().toISOString(),
      },
      prevCfg,
    );
    if (body.clearTelegramToken === true) {
      nextCfg.telegramBotToken = '';
    }
    currentSecurityState.notifyConfig = nextCfg;
    currentSecurityState.updatedAt = new Date().toISOString();
    currentSecurityState.source = 'notify_config';
    saveSecurityStateToDisk(currentSecurityState);
    broadcastSecurityUpdate(currentSecurityState);
    broadcastActivityUpdate(activityStore);
    res.json({
      ok: true,
      notifyConfig: sanitizeNotifyConfigForClient(nextCfg),
      state: sanitizeSecurityStateForClient(currentSecurityState),
    });
  });

  app.post('/api/notifications/mark-read', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    const markAll = Boolean(body.all) || !id;
    let changed = false;
    for (const n of activityStore.notifications || []) {
      if ((markAll || n.id === id) && !n.read) {
        n.read = true;
        changed = true;
      }
    }
    if (changed) {
      activityStore.updatedAt = new Date().toISOString();
      saveActivityStoreToDisk(activityStore);
      broadcastActivityUpdate(activityStore);
    }
    const unreadCount = (activityStore.notifications || []).filter((n) => !n.read).length;
    res.json({ ok: true, unreadCount, notifications: (activityStore.notifications || []).slice(0, 120) });
  });

  app.post('/api/notifications/clear', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    activityStore.notifications = [];
    activityStore.updatedAt = new Date().toISOString();
    saveActivityStoreToDisk(activityStore);
    broadcastActivityUpdate(activityStore);
    res.json({ ok: true, unreadCount: 0, notifications: [] });
  });

  app.post('/api/notifications/resolve-telegram', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const cfg = normalizeNotifyConfig(currentSecurityState.notifyConfig);
    const tokenInput = typeof body.telegramBotToken === 'string' ? sanitizeTelegramBotToken(body.telegramBotToken) : '';
    const activeToken = tokenInput || cfg.telegramBotToken || '';
    const target = typeof body.recipientTarget === 'string' && body.recipientTarget.trim()
      ? body.recipientTarget.trim()
      : cfg.recipientTarget;
    if (!activeToken) {
      res.status(400).json({ ok: false, error: 'Please connect or enter a valid Telegram Bot Token first.' });
      return;
    }
    const result = await resolveTelegramChatIdViaUpdates(activeToken, target);
    const knownFallbackId = !result.foundChatId ? resolveKnownChatIdForRecipient(target) : '';
    const resolvedChatId = result.foundChatId || knownFallbackId || '';
    if (result.error && !resolvedChatId) {
      res.status(400).json({ ok: false, error: result.error, botUsername: result.botUsername });
      return;
    }
    currentSecurityState.notifyConfig = normalizeNotifyConfig(
      {
        telegramBotToken: activeToken,
        recipientTarget: target,
        recipientChatId: resolvedChatId || cfg.recipientChatId,
        updatedAt: new Date().toISOString(),
      },
      cfg,
    );
    currentSecurityState.updatedAt = new Date().toISOString();
    saveSecurityStateToDisk(currentSecurityState);
    broadcastSecurityUpdate(currentSecurityState);
    res.json({
      ok: true,
      foundChatId: resolvedChatId,
      botUsername: result.botUsername,
      checkedUpdatesCount: result.checkedUpdatesCount,
      knownChats: currentSecurityState.telegramKnownChats,
      notifyConfig: sanitizeNotifyConfigForClient(currentSecurityState.notifyConfig),
    });
  });

  app.post('/api/notifications/test', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const cfg = normalizeNotifyConfig(currentSecurityState.notifyConfig);
    const actor = String(body.actor || 'Test Worker').trim();
    const nowIso = new Date().toISOString();
    const notif: UserNotificationRecord = {
      id: `ntf_test_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: nowIso,
      recipient: cfg.recipientTarget || 'abe6599',
      action: 'TEST',
      actor,
      source: 'Test',
      platform: 'Browser',
      deviceId: String(body.deviceId || ''),
      deviceLabel: String(body.deviceLabel || 'Notification Method Test'),
      botId: '',
      botName: 'Workspace',
      summary: `Test notification delivered to ${cfg.recipientTarget || 'abe6599'}`,
      read: false,
      telegramSent: false,
    };
    if (!Array.isArray(activityStore.notifications)) activityStore.notifications = [];
    activityStore.notifications.unshift(notif);
    if (activityStore.notifications.length > 200) activityStore.notifications = activityStore.notifications.slice(0, 200);
    activityStore.updatedAt = nowIso;
    saveActivityStoreToDisk(activityStore);
    broadcastUserNotification(notif);
    const tgRes = await deliverNotificationToTelegram(notif);
    notif.telegramSent = tgRes.sent;
    if (tgRes.sent) (notif as UserNotificationRecord & { telegramSentAt?: string }).telegramSentAt = new Date().toISOString();
    if (tgRes.error) notif.telegramError = tgRes.error;
    saveActivityStoreToDisk(activityStore);
    broadcastActivityUpdate(activityStore);
    res.json({
      ok: true,
      notification: notif,
      telegramSent: tgRes.sent,
      telegramError: tgRes.error || '',
      unreadCount: (activityStore.notifications || []).filter((n) => !n.read).length,
    });
  });

  const ttsInFlight = new Map<string, Promise<{ ok: true; audioBase64: string; mimeType: string; cached: boolean } | { ok: false; status: number; code?: string; error: string }>>();

  function stripLeadingId3v2(buf: Buffer): Buffer {
    if (buf.length >= 10 && buf.toString('ascii', 0, 3) === 'ID3') {
      const size =
        ((buf[6] & 0x7f) << 21) |
        ((buf[7] & 0x7f) << 14) |
        ((buf[8] & 0x7f) << 7) |
        (buf[9] & 0x7f);
      const offset = 10 + size;
      if (offset < buf.length) return buf.subarray(offset);
    }
    return buf;
  }

  const SERVER_AM_NAME_DICT: Record<string, string> = {
    shemse: 'ሸምሴ',
    shemsu: 'ሸምሱ',
    shemsedin: 'ሸምሰዲን',
    shemsia: 'ሸምሲያ',
    shemsiya: 'ሸምሲያ',
    umer: 'ዑመር',
    omar: 'ዑመር',
    omer: 'ዑመር',
    ali: 'አሊ',
    abdu: 'አብዱ',
    abdume: 'አብዱሜ',
    abdul: 'አብዱል',
    abdulfeta: 'አብዱልፈታ',
    abdulfetah: 'አብዱልፈታ',
    abdurahman: 'አብዱራህማን',
    abebe: 'አበበ',
    ahmed: 'አህመድ',
    ahmad: 'አህመድ',
    mohammed: 'መሀመድ',
    mohamed: 'መሀመድ',
    muhammed: 'ሙሀመድ',
    mahmud: 'ማህሙድ',
    hiriya: 'ሂሪያ',
    maed: 'መዕድ',
    sisiya: 'ሲሲያ',
    kemal: 'ከማል',
    jemal: 'ጀማል',
    kedir: 'ከዲር',
    kadir: 'ከዲር',
    hussein: 'ሁሴን',
    hussen: 'ሁሴን',
    hassan: 'ሀሰን',
    hasen: 'ሀሰን',
    dawit: 'ዳዊት',
    daniel: 'ዳንኤል',
    samuel: 'ሳሙኤል',
    yohannes: 'ዮሐንስ',
    bereket: 'በረከት',
    solomon: 'ሰለሞን',
    bekele: 'በቀለ',
    tadesse: 'ታደሰ',
    tesfaye: 'ተስፋዬ',
    mekonnen: 'መኮንን',
    getachew: 'ጌታቸው',
    girum: 'ግሩም',
    meron: 'ሜሮን',
    tigist: 'ትግስት',
    selam: 'ሰላም',
    tigabu: 'ትጋቡ',
    hana: 'ሀና',
    rahel: 'ራሄል',
    fatima: 'ፋጢማ',
    amina: 'አሚና',
    halima: 'ሀሊማ',
    leyla: 'ለይላ',
    kedija: 'ከዲጃ',
    zeyneb: 'ዘይነብ',
    eyob: 'ኢዮብ',
    yusuf: 'ዩሱፍ',
    ibrahim: 'ኢብራሂም',
    ismail: 'ኢስማኤል',
    nuredin: 'ኑረዲን',
    nur: 'ኑር',
    seid: 'ሰይድ',
    said: 'ሰይድ',
    adem: 'አደም',
    adam: 'አደም',
    musa: 'ሙሳ',
    isa: 'ኢሳ',
    tarik: 'ታሪክ',
    biruk: 'ብሩክ',
    brook: 'ብሩክ',
    eyasu: 'እያሱ',
    henok: 'ሄኖክ',
    nahom: 'ናሆም',
    natnael: 'ናትናኤል',
  };

  const SERVER_FIDEL_BASE: Record<string, number> = {
    h: 0x1200,
    l: 0x1208,
    m: 0x1218,
    r: 0x1228,
    s: 0x1230,
    sh: 0x1238,
    q: 0x1240,
    b: 0x1260,
    v: 0x1268,
    t: 0x1270,
    ch: 0x1278,
    n: 0x1290,
    gn: 0x1298,
    ny: 0x1298,
    k: 0x12a8,
    w: 0x12c8,
    z: 0x12d8,
    zh: 0x12e0,
    y: 0x12e8,
    d: 0x12f0,
    j: 0x1300,
    g: 0x1308,
    f: 0x1348,
    p: 0x1350,
    ph: 0x1348,
    th: 0x1270,
    ts: 0x1338,
  };

  function fidelChar(baseCode: number, orderIdx: number): string {
    return String.fromCharCode(baseCode + orderIdx);
  }

  function transliterateLatinWordToAmharic(rawWord: string): string {
    const clean = rawWord.toLowerCase().replace(/[^a-z]/g, '');
    if (!clean) return rawWord;
    if (SERVER_AM_NAME_DICT[clean]) return SERVER_AM_NAME_DICT[clean];
    const w = clean.replace(/x/g, 'ks');
    let out = '';
    let i = 0;
    while (i < w.length) {
      let cons = '';
      if (i + 1 < w.length) {
        const pair = w.slice(i, i + 2);
        if (pair === 'sh' || pair === 'ch' || pair === 'gn' || pair === 'ny' || pair === 'zh' || pair === 'ph' || pair === 'th' || pair === 'ts') {
          cons = pair;
          i += 2;
        }
      }
      if (!cons) {
        const ch = w[i];
        if ('aeiou'.includes(ch)) {
          let vIdx = 0;
          if (ch === 'u') vIdx = 1;
          else if (ch === 'i') vIdx = 2;
          else if (ch === 'a') vIdx = 0;
          else if (ch === 'e') vIdx = 4;
          else if (ch === 'o') vIdx = 6;
          out += fidelChar(0x12a0, vIdx);
          i += 1;
          continue;
        }
        if (ch === 'c') {
          const nextCh = w[i + 1] || '';
          cons = nextCh === 'e' || nextCh === 'i' || nextCh === 'y' ? 's' : 'k';
        } else {
          cons = ch;
        }
        i += 1;
        // collapse doubled consonants (e.g. mm, ss, ll, dd)
        while (i < w.length && w[i] === ch && cons.length === 1) {
          i += 1;
        }
      }
      const base = SERVER_FIDEL_BASE[cons];
      if (!base) continue;
      if (i < w.length && 'aeiouy'.includes(w[i])) {
        const v1 = w[i];
        const v2 = w[i + 1] || '';
        let order = 5;
        if (v1 === 'e' && v2 === 'e') {
          order = 4;
          i += 2;
        } else if (v1 === 'e') {
          const atEnd = i === w.length - 1;
          order = atEnd ? 4 : 0;
          i += 1;
        } else if (v1 === 'u') {
          order = 1;
          i += 1;
        } else if (v1 === 'i') {
          order = 2;
          i += 1;
        } else if (v1 === 'a') {
          order = 3;
          i += 1;
        } else if (v1 === 'o') {
          order = 6;
          i += 1;
        } else if (v1 === 'y') {
          order = 2;
          i += 1;
        }
        out += fidelChar(base, order);
      } else {
        out += fidelChar(base, 5);
      }
    }
    return out || rawWord;
  }

  function transliterateLatinToAmharic(text: string): string {
    return text.replace(/[A-Za-z][A-Za-z'-]*/g, (word) => transliterateLatinWordToAmharic(word));
  }

  function splitAmharicTtsSegments(text: string): Array<{ tl: 'am'; text: string }> {
    const amText = transliterateLatinToAmharic(text);
    const cleaned = amText.replace(/\s+/g, ' ').trim();
    if (!cleaned) return [];
    const chunks: Array<{ tl: 'am'; text: string }> = [];
    const parts = cleaned.split(/(?<=[,፣።?!])\s+/);
    let current = '';
    for (const part of parts) {
      const p = part.trim();
      if (!p) continue;
      if (current && (current.length + 1 + p.length) > 175) {
        chunks.push({ tl: 'am', text: current });
        current = p;
      } else {
        current = current ? `${current} ${p}` : p;
      }
    }
    if (current) {
      chunks.push({ tl: 'am', text: current });
    }
    return chunks.length ? chunks : [{ tl: 'am', text: cleaned.slice(0, 180) }];
  }

  async function fetchGoogleTtsSegment(segText: string, tl: 'am' | 'en'): Promise<Buffer | null> {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&tl=${tl}&client=tw-ob&q=${encodeURIComponent(segText.slice(0, 200))}`;
    const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const tid = ac ? setTimeout(() => ac.abort(), 4500) : null;
    try {
      const resp = await fetch(url, {
        signal: ac ? ac.signal : undefined,
        headers: { 'User-Agent': 'Mozilla/5.0' },
      });
      if (!resp.ok) return null;
      const arrBuf = await resp.arrayBuffer();
      const buf = Buffer.from(arrBuf);
      return buf.length >= 128 ? buf : null;
    } finally {
      if (tid) clearTimeout(tid);
    }
  }

  async function synthesizeFallbackGoogleTts(text: string): Promise<{ ok: true; audioBase64: string; mimeType: string; cached: boolean } | null> {
    try {
      const segments = splitAmharicTtsSegments(text);
      if (segments.length <= 1) {
        const only = segments[0] || { tl: 'am' as const, text: transliterateLatinToAmharic(text) };
        const buf = await fetchGoogleTtsSegment(only.text, 'am');
        if (!buf) return null;
        return {
          ok: true,
          audioBase64: buf.toString('base64'),
          mimeType: 'audio/mpeg',
          cached: false,
        };
      }
      const chunkBufs: Buffer[] = [];
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i];
        const b = await fetchGoogleTtsSegment(seg.text, 'am');
        if (b) {
          chunkBufs.push(i === 0 ? b : stripLeadingId3v2(b));
        }
      }
      if (chunkBufs.length === 0) return null;
      const combined = Buffer.concat(chunkBufs);
      return {
        ok: true,
        audioBase64: combined.toString('base64'),
        mimeType: 'audio/mpeg',
        cached: false,
      };
    } catch {
      return null;
    }
  }

  async function synthesizeTtsAudio(rawText: string, voiceName = 'Kore', style = 'Warm, clear Ethiopian Amharic voice') {
    const rawTrimmed = rawText.trim().slice(0, 500);
    if (!rawTrimmed) {
      return { ok: false as const, status: 400, code: 'BAD_REQUEST', error: 'Missing text' };
    }
    const text = transliterateLatinToAmharic(rawTrimmed);
    const cacheKey = `v3-am::${voiceName}::${text}`;
    const cached = ttsAudioCache.get(cacheKey);
    if (cached) {
      return { ok: true as const, audioBase64: cached.audioBase64, mimeType: cached.mimeType, cached: true };
    }
    const existingFlight = ttsInFlight.get(cacheKey);
    if (existingFlight) return existingFlight;

    const ai = getTtsClient();
    if (!ai) {
      const fb = await synthesizeFallbackGoogleTts(text);
      if (fb) {
        ttsAudioCache.set(cacheKey, { audioBase64: fb.audioBase64, mimeType: fb.mimeType, cachedAt: Date.now() });
        saveTtsCacheToDisk();
        return fb;
      }
      return { ok: false as const, status: 503, code: 'NO_API_KEY', error: 'GEMINI_API_KEY not configured' };
    }

    if (Date.now() < ttsQuotaCooldownUntil) {
      const fb = await synthesizeFallbackGoogleTts(text);
      if (fb) {
        ttsAudioCache.set(cacheKey, { audioBase64: fb.audioBase64, mimeType: fb.mimeType, cachedAt: Date.now() });
        saveTtsCacheToDisk();
        return fb;
      }
      return {
        ok: false as const,
        status: 429,
        code: 'RESOURCE_EXHAUSTED',
        error: ttsQuotaNotice || 'Gemini TTS quota exhausted; using device voice fallback.',
      };
    }

    const promise = (async () => {
      try {
        const response = await ai.models.generateContent({
          model: 'gemini-3.8-flash-lite-tts',
          contents: [
            {
              role: 'user',
              parts: [
                {
                  text,
                  speechMetadata: { style },
                },
              ],
            },
          ],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName },
              },
            },
          },
        });
        const inline = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
        if (!inline?.data) {
          const fb = await synthesizeFallbackGoogleTts(text);
          if (fb) return fb;
          return { ok: false as const, status: 502, code: 'EMPTY_AUDIO', error: 'Empty TTS audio response' };
        }
        const normalized = ensureWavContainer(inline.data, inline.mimeType || 'audio/wav');
        if (ttsAudioCache.size >= MAX_TTS_CACHE_ENTRIES) {
          const firstKey = ttsAudioCache.keys().next().value;
          if (firstKey) ttsAudioCache.delete(firstKey);
        }
        ttsAudioCache.set(cacheKey, { audioBase64: normalized.audioBase64, mimeType: normalized.mimeType, cachedAt: Date.now() });
        saveTtsCacheToDisk();
        return { ok: true as const, audioBase64: normalized.audioBase64, mimeType: normalized.mimeType, cached: false };
      } catch (err: unknown) {
        const errObj = err as { status?: number; message?: string };
        const errMsg = String(errObj?.message || err || '');
        const isQuotaErr = errObj?.status === 429 || errMsg.includes('429') || errMsg.includes('RESOURCE_EXHAUSTED') || errMsg.toLowerCase().includes('quota');
        if (isQuotaErr) {
          const retryMatch = errMsg.match(/retryDelay["']?\s*:\s*["']?(\d+)s/i);
          const retrySec = retryMatch ? parseInt(retryMatch[1], 10) : 900;
          const cooldownMs = Math.max(60_000, Math.min((Number.isFinite(retrySec) ? retrySec : 900) * 1000, 12 * 3600_000));
          ttsQuotaCooldownUntil = Date.now() + cooldownMs;
          ttsQuotaNotice = 'Gemini TTS free-tier daily quota exceeded; fallback voice active.';
          console.warn(`Gemini TTS quota cooldown active (${Math.round(cooldownMs / 60000)}m)`);
          const fb = await synthesizeFallbackGoogleTts(text);
          if (fb) {
            ttsAudioCache.set(cacheKey, { audioBase64: fb.audioBase64, mimeType: fb.mimeType, cachedAt: Date.now() });
            saveTtsCacheToDisk();
            return fb;
          }
          return { ok: false as const, status: 429, code: 'RESOURCE_EXHAUSTED', error: ttsQuotaNotice };
        }
        console.warn('Gemini TTS generation error:', errMsg.slice(0, 260));
        const fb = await synthesizeFallbackGoogleTts(text);
        if (fb) return fb;
        return { ok: false as const, status: 502, code: 'TTS_FAILED', error: 'TTS generation failed' };
      } finally {
        ttsInFlight.delete(cacheKey);
      }
    })();

    ttsInFlight.set(cacheKey, promise);
    return promise;
  }

  app.get('/api/tts', async (req: Request, res: Response) => {
    const rawText = typeof req.query?.text === 'string' ? req.query.text : '';
    const voiceName = typeof req.query?.voice === 'string' && req.query.voice.trim()
      ? req.query.voice.trim()
      : 'Kore';
    const style = typeof req.query?.style === 'string' && req.query.style.trim()
      ? req.query.style.trim()
      : 'Warm, clear Ethiopian Amharic voice';
    const result = await synthesizeTtsAudio(rawText, voiceName, style);
    if (!result.ok) {
      res.status(result.status).json({ ok: false, code: result.code || 'TTS_ERROR', error: result.error });
      return;
    }
    const audioBuf = Buffer.from(result.audioBase64, 'base64');
    const total = audioBuf.length;
    const mimeType = result.mimeType || 'audio/wav';
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=3600');

    const rangeHdr = req.headers.range;
    if (typeof rangeHdr === 'string' && rangeHdr.startsWith('bytes=')) {
      const parts = rangeHdr.replace(/^bytes=/, '').split('-');
      const start = Math.max(0, parseInt(parts[0], 10) || 0);
      const parsedEnd = parts[1] ? parseInt(parts[1], 10) : total - 1;
      const end = Math.min(total - 1, Number.isFinite(parsedEnd) ? parsedEnd : total - 1);
      if (start >= total || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
        return;
      }
      const chunk = audioBuf.subarray(start, end + 1);
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
      res.setHeader('Content-Length', String(chunk.length));
      res.send(chunk);
      return;
    }

    res.setHeader('Content-Length', String(total));
    res.status(200).send(audioBuf);
  });

  app.post('/api/tts', async (req: Request, res: Response) => {
    const rawText = typeof req.body?.text === 'string' ? req.body.text : '';
    const voiceName = typeof req.body?.voice === 'string' && req.body.voice.trim()
      ? req.body.voice.trim()
      : 'Kore';
    const style = typeof req.body?.style === 'string' && req.body.style.trim()
      ? req.body.style.trim()
      : 'Warm, clear Ethiopian Amharic voice';
    const result = await synthesizeTtsAudio(rawText, voiceName, style);
    if (!result.ok) {
      res.status(result.status).json({ ok: false, code: result.code || 'TTS_ERROR', error: result.error });
      return;
    }
    res.json({ ok: true, audioBase64: result.audioBase64, mimeType: result.mimeType, cached: result.cached });
  });

  app.get('/api/health', (_req: Request, res: Response) => {
    res.status(200).json({ ok: true, port: PORT, timestamp: new Date().toISOString() });
  });

  if (process.env.NODE_ENV !== 'production') {
    let viteMiddleware: ((req: Request, res: Response, next: (err?: unknown) => void) => void) | null = null;
    const indexHtmlPath = path.resolve(process.cwd(), 'index.html');
    const publicDir = path.resolve(process.cwd(), 'public');
    app.use(express.static(publicDir, { index: false }));
    app.use('/Hiriyaplc.bots', express.static(publicDir, { index: false }));

    app.use((req: Request, res: Response, next) => {
      if (viteMiddleware) {
        viteMiddleware(req, res, next);
        return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && (req.path === '/' || req.path === '/index.html') && fs.existsSync(indexHtmlPath)) {
        res.sendFile(indexHtmlPath);
        return;
      }
      next();
    });

    app.listen(PORT, '0.0.0.0', () => {
      console.log(`TableBot server listening on http://0.0.0.0:${PORT}`);
    });

    import('vite')
      .then(({ createServer: createViteServer }) =>
        createViteServer({
          server: { middlewareMode: true },
          appType: 'spa',
        }),
      )
      .then((vite) => {
        viteMiddleware = vite.middlewares;
        console.log('Vite middleware ready');
      })
      .catch((err) => {
        console.error('Vite middleware initialization warning (falling back to static index.html):', err);
      });
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    const publicDir = path.resolve(process.cwd(), 'public');
    app.use('/Hiriyaplc.bots', express.static(distDir, { index: false }));
    app.use('/Hiriyaplc.bots', express.static(publicDir, { index: false }));
    app.use(express.static(distDir));
    app.use(express.static(publicDir, { index: false }));
    app.use(['/assets', '/Hiriyaplc.bots/assets', '/voice', '/Hiriyaplc.bots/voice'], (_req: Request, res: Response) => {
      res.status(404).end();
    });
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });

    app.listen(PORT, '0.0.0.0', () => {
      console.log(`TableBot server listening on http://0.0.0.0:${PORT}`);
    });
  }
}

startServer().catch((err) => {
  console.error('Failed to start TableBot server:', err);
  process.exit(1);
});
