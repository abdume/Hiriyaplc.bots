/// <reference types="node" />
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { GoogleGenAI } from '@google/genai';
import { createOneDriveSyncEngine, type OneDrivePublicStatus } from './server/onedrive.ts';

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
  sendPdfOnDataChange: boolean;
  soundEnabled: boolean;
  browserPushEnabled: boolean;
  ignoreOwnActions: boolean;
  quietPopupsDuringTableEdit: boolean;
  notifyOnAppOpen: boolean;
  notifyOnTableOpen: boolean;
  notifyOnAdd: boolean;
  notifyOnEdit: boolean;
  notifyOnDelete: boolean;
  updatedAt?: string;
}

interface NotificationChangeItem {
  changeType: 'ADDED' | 'EDITED' | 'DELETED';
  rowLabel?: string;
  field: string;
  before?: string;
  after?: string;
  customer?: string;
  paid?: string;
  credit?: string;
  total?: string;
  date?: string;
}

interface NotificationChangeReport {
  action: string;
  botName?: string;
  folder?: string;
  customer?: string;
  paid?: string;
  credit?: string;
  total?: string;
  date?: string;
  summaryText?: string;
  items: NotificationChangeItem[];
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
  telegramFullName?: string;
  botId?: string;
  botName?: string;
  summary: string;
  appOpenTime?: string;
  changeReport?: NotificationChangeReport;
  read: boolean;
  telegramSent?: boolean;
  telegramSentAt?: string;
  telegramError?: string;
  pdfSent?: boolean;
  pdfSentAt?: string;
  pdfError?: string;
}

interface TelegramRecipientEntry {
  id: string;
  name: string;
  telegramUsername?: string;
  chatId?: string;
  notes?: string;
  createdAt?: string;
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
  telegramRecipients?: TelegramRecipientEntry[];
  folderTelegramRoutes?: Record<string, string[]>;
  overdueAmharicHeader?: string;
  overdueRedCardHeader?: string;
  overdueMinDays?: number;
  overdueAutoSchedule?: {
    enabled: boolean;
    frequency: 'daily' | '4d' | 'weekly' | '12h';
    dayOfWeek: number;
    anchorDate?: string;
    sendTime: string;
    tierMode: '10d' | '20d' | 'both';
    calendarMode: 'ethiopian' | 'gregorian';
    groupingMode: 'customer' | 'transactions';
    enabledRoutes: Record<string, boolean>;
    lastRunByKey: Record<string, string>;
    lastAutoSentAt?: string;
    lastAutoSummary?: string;
  };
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
  telegramFullName?: string;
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
  telegramFullName?: string;
  platform?: string;
  botId?: string;
  botName?: string;
  summary: string;
  changeReport?: NotificationChangeReport;
}

interface ActivityStore {
  users: TrackedUserRecord[];
  logs: ActivityLogRecord[];
  notifications: UserNotificationRecord[];
  updatedAt: string;
}

const STATE_FILE = path.resolve(process.cwd(), '.tablebot-security.json');
const ACTIVITY_FILE = path.resolve(process.cwd(), '.tablebot-activity.json');
const RBAC_FILE = path.resolve(process.cwd(), '.tablebot-rbac.json');
const WORKSPACE_FILE = path.resolve(process.cwd(), '.tablebot-workspace.json');
const ONEDRIVE_FILE = path.resolve(process.cwd(), '.tablebot-onedrive.json');

export type RbacRole = 'admin' | 'manager' | 'staff';
export type RbacStatus = 'active' | 'pending' | 'blocked';

interface RbacUser {
  id: string;
  email: string;
  username: string;
  displayName: string;
  role: RbacRole;
  status: RbacStatus;
  passwordHash: string;
  passwordSalt: string;
  blockExpiresAt: number | null;
  blockedReason: string;
  assignedFolders: string[];
  assignedBotIds: string[];
  assignedCustomers: string[];
  telegramId: string;
  telegramUsername: string;
  createdAt: string;
  updatedAt: string;
  lastLoginAt: string | null;
}

interface RbacStore {
  users: RbacUser[];
  updatedAt: string;
}

interface WorkspaceColumn {
  id: string;
  name?: string;
  type?: string;
  [k: string]: unknown;
}

interface WorkspaceRow {
  id: string;
  _assignedTo?: string;
  _assignedUsers?: string[];
  _owner?: string;
  _actor?: string;
  _customerName?: string;
  [k: string]: unknown;
}

interface WorkspaceBot {
  id: string;
  name: string;
  folder?: string;
  description?: string;
  columns: WorkspaceColumn[];
  rows: WorkspaceRow[];
  telegramToken?: string;
  webhookUrl?: string;
  webhookSecret?: string;
  webhookActive?: boolean;
  botStatus?: string;
  isFavorite?: boolean;
  isLedgerTable?: boolean;
  ledgerCalendarMode?: string;
  createdBy?: string;
  lastEditedBy?: string;
  updatedAt?: string;
  _rev?: number;
  _deletedRowIds?: Record<string, string>;
  [k: string]: unknown;
}

interface WorkspaceStore {
  bots: WorkspaceBot[];
  customFolders: string[];
  updatedAt: string;
}

interface AuthSessionRecord {
  token: string;
  userId: string;
  email: string;
  role: RbacRole;
  createdAt: number;
  expiresAt: number;
}

interface SseTicketRecord {
  userId: string;
  role: RbacRole;
  email: string;
  expiresAt: number;
}

interface AuthenticatedRequest extends Request {
  authUser?: RbacUser;
  authToken?: string;
}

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
  sendPdfOnDataChange: true,
  soundEnabled: true,
  browserPushEnabled: true,
  ignoreOwnActions: true,
  quietPopupsDuringTableEdit: true,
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
  telegramRecipients: [],
  folderTelegramRoutes: {},
  overdueAmharicHeader: 'ከ 10 ቀን በላይ ከወሰዱ የሆነቸዉ የልከፈሉ ሰም ዝርዝር በዚ ሰምንት መዝገት አለበቸዉ',
  overdueRedCardHeader: '🔴 ቀይ ካርድ (RED CARD) — ከ 20 ቀን በላይ በጣም የቆየባቸዉ፣ ያን ሳይዘጉ ቀጣይ ሽያጭ የማይሰጣቸዉ የልከፈሉ ስም ዝርዝር',
  overdueMinDays: 10,
  overdueAutoSchedule: {
    enabled: false,
    frequency: 'daily',
    dayOfWeek: 1,
    anchorDate: '',
    sendTime: '08:30',
    tierMode: 'both',
    calendarMode: 'ethiopian',
    groupingMode: 'customer',
    enabledRoutes: {},
    lastRunByKey: {},
    lastAutoSentAt: '',
    lastAutoSummary: '',
  },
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
    sendPdfOnDataChange: typeof src.sendPdfOnDataChange === 'boolean' ? src.sendPdfOnDataChange : base.sendPdfOnDataChange,
    soundEnabled: typeof src.soundEnabled === 'boolean' ? src.soundEnabled : base.soundEnabled,
    browserPushEnabled: typeof src.browserPushEnabled === 'boolean' ? src.browserPushEnabled : base.browserPushEnabled,
    ignoreOwnActions: typeof src.ignoreOwnActions === 'boolean' ? src.ignoreOwnActions : base.ignoreOwnActions,
    quietPopupsDuringTableEdit: typeof src.quietPopupsDuringTableEdit === 'boolean' ? src.quietPopupsDuringTableEdit : base.quietPopupsDuringTableEdit,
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
    sendPdfOnDataChange: c.sendPdfOnDataChange,
    soundEnabled: c.soundEnabled,
    browserPushEnabled: c.browserPushEnabled,
    ignoreOwnActions: c.ignoreOwnActions,
    quietPopupsDuringTableEdit: c.quietPopupsDuringTableEdit,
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

function sanitizeSecurityStateForClient(st: SharedSecurityState, role: RbacRole = 'staff') {
  const base = {
    ...st,
    notifyConfig: sanitizeNotifyConfigForClient(st.notifyConfig),
  };
  if (role !== 'admin') {
    return {
      ...base,
      accessCode: '',
      cyberSecurityCode: '',
      folderLocks: {},
    };
  }
  return base;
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
          telegramRecipients: Array.isArray(parsed.telegramRecipients) ? parsed.telegramRecipients : [],
          folderTelegramRoutes: parsed.folderTelegramRoutes && typeof parsed.folderTelegramRoutes === 'object' ? parsed.folderTelegramRoutes : {},
          overdueRedCardHeader:
            typeof parsed.overdueRedCardHeader === 'string' && parsed.overdueRedCardHeader.trim()
              ? parsed.overdueRedCardHeader.trim()
              : DEFAULT_SECURITY_STATE.overdueRedCardHeader,
          overdueAutoSchedule:
            parsed.overdueAutoSchedule && typeof parsed.overdueAutoSchedule === 'object'
              ? {
                  ...DEFAULT_SECURITY_STATE.overdueAutoSchedule!,
                  ...parsed.overdueAutoSchedule,
                  anchorDate:
                    typeof parsed.overdueAutoSchedule.anchorDate === 'string'
                      ? parsed.overdueAutoSchedule.anchorDate
                      : '',
                  enabledRoutes:
                    parsed.overdueAutoSchedule.enabledRoutes && typeof parsed.overdueAutoSchedule.enabledRoutes === 'object'
                      ? parsed.overdueAutoSchedule.enabledRoutes
                      : {},
                  lastRunByKey:
                    parsed.overdueAutoSchedule.lastRunByKey && typeof parsed.overdueAutoSchedule.lastRunByKey === 'object'
                      ? parsed.overdueAutoSchedule.lastRunByKey
                      : {},
                }
              : { ...DEFAULT_SECURITY_STATE.overdueAutoSchedule! },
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

function hashSecret(secret: string, saltHex?: string): { hash: string; salt: string } {
  const salt = saltHex || crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(secret), salt, 64).toString('hex');
  return { hash: derived, salt };
}

function verifySecret(secret: string, storedHash: string, storedSalt: string): boolean {
  if (!secret || !storedHash || !storedSalt) return false;
  try {
    const derived = crypto.scryptSync(String(secret), storedSalt, 64);
    const expected = Buffer.from(storedHash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function sanitizeStringArray(arr: unknown, maxLen = 300): string[] {
  if (!Array.isArray(arr)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of arr) {
    const val = String(item === undefined || item === null ? '' : item).trim().slice(0, 120);
    if (!val) continue;
    const key = val.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(val);
    if (out.length >= maxLen) break;
  }
  return out;
}

function normalizeRbacRole(raw: unknown): RbacRole {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'admin') return 'admin';
  if (s === 'manager') return 'manager';
  return 'staff';
}

function normalizeRbacStatus(raw: unknown): RbacStatus {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'blocked') return 'blocked';
  if (s === 'pending') return 'pending';
  return 'active';
}

function createDefaultRbacStore(adminEmail = 'umery1969@gmail.com'): RbacStore {
  const nowIso = new Date().toISOString();
  const cleanEmail = normKey(adminEmail) || 'umery1969@gmail.com';
  return {
    users: [
      {
        id: 'usr_primary_admin',
        email: cleanEmail,
        username: cleanEmail.split('@')[0] || 'admin',
        displayName: 'Workspace Admin',
        role: 'admin',
        status: 'active',
        passwordHash: '',
        passwordSalt: '',
        blockExpiresAt: null,
        blockedReason: '',
        assignedFolders: [],
        assignedBotIds: [],
        assignedCustomers: [],
        telegramId: '',
        telegramUsername: '',
        createdAt: nowIso,
        updatedAt: nowIso,
        lastLoginAt: null,
      },
    ],
    updatedAt: nowIso,
  };
}

function loadPersistedRbacStore(adminEmail = 'umery1969@gmail.com'): RbacStore {
  try {
    if (fs.existsSync(RBAC_FILE)) {
      const raw = fs.readFileSync(RBAC_FILE, 'utf8');
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<RbacStore>;
        if (Array.isArray(parsed.users) && parsed.users.length > 0) {
          const users: RbacUser[] = parsed.users.map((u) => ({
            id: String(u.id || `usr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
            email: normKey(u.email),
            username: normKey(u.username || (u.email ? String(u.email).split('@')[0] : '')),
            displayName: String(u.displayName || u.username || u.email || 'User').trim().slice(0, 100),
            role: normalizeRbacRole(u.role),
            status: normalizeRbacStatus(u.status),
            passwordHash: String(u.passwordHash || ''),
            passwordSalt: String(u.passwordSalt || ''),
            blockExpiresAt: typeof u.blockExpiresAt === 'number' ? u.blockExpiresAt : null,
            blockedReason: String(u.blockedReason || ''),
            assignedFolders: sanitizeStringArray(u.assignedFolders),
            assignedBotIds: sanitizeStringArray(u.assignedBotIds),
            assignedCustomers: sanitizeStringArray(u.assignedCustomers, 1000),
            telegramId: String(u.telegramId || '').trim(),
            telegramUsername: String(u.telegramUsername || '').trim(),
            createdAt: String(u.createdAt || new Date().toISOString()),
            updatedAt: String(u.updatedAt || new Date().toISOString()),
            lastLoginAt: u.lastLoginAt ? String(u.lastLoginAt) : null,
          }));
          if (!users.some((u) => u.role === 'admin' && u.status === 'active')) {
            const def = createDefaultRbacStore(adminEmail);
            users.unshift(def.users[0]);
          }
          return { users, updatedAt: String(parsed.updatedAt || new Date().toISOString()) };
        }
      }
    }
  } catch (err) {
    console.error('Failed to load RBAC store:', err);
  }
  return createDefaultRbacStore(adminEmail);
}

function saveRbacStoreToDisk(next: RbacStore): void {
  try {
    const tmpFile = `${RBAC_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmpFile, RBAC_FILE);
  } catch {
    try {
      fs.writeFileSync(RBAC_FILE, JSON.stringify(next, null, 2), 'utf8');
    } catch (innerErr) {
      console.error('Failed to persist RBAC store:', innerErr);
    }
  }
}

function loadPersistedWorkspaceStore(): WorkspaceStore {
  try {
    if (fs.existsSync(WORKSPACE_FILE)) {
      const raw = fs.readFileSync(WORKSPACE_FILE, 'utf8');
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<WorkspaceStore>;
        return {
          bots: Array.isArray(parsed.bots) ? (parsed.bots as WorkspaceBot[]) : [],
          customFolders: sanitizeStringArray(parsed.customFolders),
          updatedAt: String(parsed.updatedAt || new Date().toISOString()),
        };
      }
    }
  } catch (err) {
    console.error('Failed to load workspace store:', err);
  }
  return { bots: [], customFolders: [], updatedAt: new Date().toISOString() };
}

let onedriveSyncHook: ((reason: string) => void) | null = null;

function saveWorkspaceStoreToDisk(next: WorkspaceStore, opts?: { skipOneDriveEnqueue?: boolean; reason?: string }): void {
  try {
    const tmpFile = `${WORKSPACE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmpFile, WORKSPACE_FILE);
  } catch {
    try {
      fs.writeFileSync(WORKSPACE_FILE, JSON.stringify(next, null, 2), 'utf8');
    } catch (innerErr) {
      console.error('Failed to persist workspace store:', innerErr);
    }
  }
  if (!opts?.skipOneDriveEnqueue && onedriveSyncHook) {
    onedriveSyncHook(opts?.reason || 'workspace_updated');
  }
}

let currentSecurityState: SharedSecurityState = loadPersistedSecurityState();
let activityStore: ActivityStore = loadPersistedActivityStore();
let rbacStore: RbacStore = loadPersistedRbacStore(currentSecurityState.adminEmail);
let workspaceStore: WorkspaceStore = loadPersistedWorkspaceStore();

const activeSessions = new Map<string, AuthSessionRecord>();
const sseTickets = new Map<string, SseTicketRecord>();
const sseClients = new Map<Response, { userId: string; role: RbacRole; email: string }>();
let lastHeartbeatBroadcastAt = 0;
const recentAppOpenNotifyMap = new Map<string, number>();

function sanitizeRbacUserForClient(u: RbacUser) {
  return {
    id: u.id,
    email: u.email,
    username: u.username,
    displayName: u.displayName,
    role: u.role,
    status: u.status,
    hasPassword: Boolean(u.passwordHash),
    blockExpiresAt: u.blockExpiresAt,
    blockedReason: u.blockedReason,
    assignedFolders: u.assignedFolders || [],
    assignedBotIds: u.assignedBotIds || [],
    assignedCustomers: u.assignedCustomers || [],
    telegramId: u.telegramId || '',
    telegramUsername: u.telegramUsername || '',
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
    lastLoginAt: u.lastLoginAt,
  };
}

function getEnvAdminPasscode(): string {
  return String(process.env.ADMIN_PASSCODE || '').trim();
}

function needsAdminBootstrapSetup(): boolean {
  if (getEnvAdminPasscode()) return false;
  const activeAdmins = rbacStore.users.filter((u) => u.role === 'admin' && u.status === 'active');
  return activeAdmins.length === 0 || !activeAdmins.some((u) => Boolean(u.passwordHash));
}

function findRbacUserByIdentifier(identifier: string): RbacUser | undefined {
  const clean = normKey(identifier).replace(/^@+/, '');
  if (!clean) return undefined;
  return rbacStore.users.find(
    (u) =>
      normKey(u.id) === clean ||
      (u.email && normKey(u.email) === clean) ||
      (u.username && normKey(u.username) === clean) ||
      (u.telegramUsername && normalizeHandleKey(u.telegramUsername) === clean) ||
      (u.telegramId && normKey(u.telegramId) === clean) ||
      matchesIdentity(u.displayName, identifier),
  );
}

function createAuthSession(user: RbacUser): AuthSessionRecord {
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const sess: AuthSessionRecord = {
    token,
    userId: user.id,
    email: user.email || user.username || user.id,
    role: user.role,
    createdAt: now,
    expiresAt: now + 24 * 60 * 60 * 1000,
  };
  activeSessions.set(token, sess);
  return sess;
}

function disconnectUserSessionsAndSse(userOrKeys: RbacUser | string[]): void {
  const keySet = new Set<string>();
  if (Array.isArray(userOrKeys)) {
    userOrKeys.forEach((k) => k && keySet.add(normKey(k)));
  } else if (userOrKeys) {
    if (userOrKeys.id) keySet.add(normKey(userOrKeys.id));
    if (userOrKeys.email) keySet.add(normKey(userOrKeys.email));
    if (userOrKeys.username) keySet.add(normKey(userOrKeys.username));
  }
  for (const [tok, sess] of activeSessions.entries()) {
    if (keySet.has(normKey(sess.userId)) || keySet.has(normKey(sess.email))) {
      activeSessions.delete(tok);
    }
  }
  for (const [tKey, tick] of sseTickets.entries()) {
    if (keySet.has(normKey(tick.userId)) || keySet.has(normKey(tick.email))) {
      sseTickets.delete(tKey);
    }
  }
  for (const [clientRes, meta] of sseClients.entries()) {
    if (keySet.has(normKey(meta.userId)) || keySet.has(normKey(meta.email))) {
      try {
        clientRes.write(`event: access_revoked\ndata: ${JSON.stringify({ reason: 'Access blocked or permissions changed' })}\n\n`);
        clientRes.end();
      } catch {
        // ignore closed stream
      }
      sseClients.delete(clientRes);
    }
  }
}

function evaluateUserAccess(user: RbacUser): { allowed: boolean; code?: string; reason?: string; expiresAt?: number | null } {
  cleanupExpiredServerBlocks();
  if (user.status === 'blocked' && user.blockExpiresAt && Date.now() >= user.blockExpiresAt) {
    user.status = 'active';
    user.blockExpiresAt = null;
    user.blockedReason = '';
    user.updatedAt = new Date().toISOString();
    saveRbacStoreToDisk(rbacStore);
  }
  if (user.status === 'blocked') {
    return {
      allowed: false,
      code: 'USER_BLOCKED',
      reason: user.blockedReason || 'Your account is blocked by Admin.',
      expiresAt: user.blockExpiresAt || null,
    };
  }
  if (user.status === 'pending') {
    return {
      allowed: false,
      code: 'PENDING_APPROVAL',
      reason: 'Account is waiting for Admin approval.',
    };
  }
  const blk = getBlockStatusForIdentity({
    actor: user.email || user.username || user.id,
    telegramId: user.telegramId,
    telegramUsername: user.telegramUsername,
  });
  if (blk.blocked) {
    return {
      allowed: false,
      code: 'USER_BLOCKED',
      reason: blk.reason || 'Your account is blocked by Admin.',
      expiresAt: blk.expiresAt || null,
    };
  }
  return { allowed: true };
}

function authenticateSession(req: Request, res: Response, next: NextFunction): void {
  const authHdr = String(req.headers.authorization || '').trim();
  const token = authHdr.toLowerCase().startsWith('bearer ') ? authHdr.slice(7).trim() : '';
  if (!token) {
    res.status(401).json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required' });
    return;
  }
  const sess = activeSessions.get(token);
  if (!sess || Date.now() > sess.expiresAt) {
    if (sess) activeSessions.delete(token);
    res.status(401).json({ ok: false, code: 'SESSION_EXPIRED', error: 'Session expired. Please sign in again.' });
    return;
  }
  const user = rbacStore.users.find((u) => u.id === sess.userId);
  if (!user) {
    activeSessions.delete(token);
    res.status(401).json({ ok: false, code: 'USER_NOT_FOUND', error: 'Account no longer exists.' });
    return;
  }
  const access = evaluateUserAccess(user);
  if (!access.allowed) {
    disconnectUserSessionsAndSse(user);
    res.status(403).json({
      ok: false,
      code: access.code || 'ACCESS_DENIED',
      error: access.reason || 'Access denied',
      expiresAt: access.expiresAt || null,
    });
    return;
  }
  sess.role = user.role;
  (req as AuthenticatedRequest).authUser = user;
  (req as AuthenticatedRequest).authToken = token;
  next();
}

function requireRole(...roles: RbacRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const user = (req as AuthenticatedRequest).authUser;
    if (!user) {
      res.status(401).json({ ok: false, code: 'AUTH_REQUIRED', error: 'Authentication required' });
      return;
    }
    if (!roles.includes(user.role)) {
      res.status(403).json({ ok: false, code: 'FORBIDDEN_ROLE', error: 'Insufficient permissions for this action.' });
      return;
    }
    next();
  };
}

function normalizeFolderNameServer(raw: unknown): string {
  const s = String(raw === undefined || raw === null ? '' : raw).trim();
  return s || 'General';
}

function normalizeCustomerKeyServer(raw: unknown): string {
  return String(raw === undefined || raw === null ? '' : raw).replace(/\s+/g, ' ').trim().toLowerCase();
}

function detectCustomerColIdServer(bot: WorkspaceBot): string | null {
  const cols = Array.isArray(bot?.columns) ? bot.columns : [];
  for (const c of cols) {
    if (!c || !c.id) continue;
    const n = String(c.name || '').trim().toLowerCase();
    if (!n) continue;
    if (/sale\s*name|sales\s*name|salesperson|seller|ሻጭ|ሴልስ/i.test(n)) continue;
    if (/customer|client|buyer|debtor|name|ስም|ደንበኛ|chat/i.test(n)) return c.id;
  }
  for (const c of cols) {
    if (c && c.id && c.type === 'text') return c.id;
  }
  return null;
}

function extractRowCustomerNameServer(bot: WorkspaceBot, row: WorkspaceRow, inheritedFallback = ''): string {
  if (!row || typeof row !== 'object') return '';
  if (typeof row._customerName === 'string' && row._customerName.trim()) {
    return row._customerName.trim();
  }
  const custColId = detectCustomerColIdServer(bot);
  if (custColId && row[custColId] !== undefined && row[custColId] !== null) {
    const val = String(row[custColId]).trim();
    if (val) return val;
  }
  if (typeof (row as Record<string, unknown>).customerName === 'string') {
    const cn = String((row as Record<string, unknown>).customerName).trim();
    if (cn) return cn;
  }
  if (typeof (row as Record<string, unknown>).name === 'string') {
    const nm = String((row as Record<string, unknown>).name).trim();
    if (nm) return nm;
  }
  return inheritedFallback;
}

function isBotTombstonedServer(bot: WorkspaceBot): boolean {
  if (!bot || !bot.id) return true;
  if (currentSecurityState.deletedBotIds && currentSecurityState.deletedBotIds[bot.id]) return true;
  const fLow = normalizeFolderNameServer(bot.folder).toLowerCase();
  if (currentSecurityState.deletedFolders && currentSecurityState.deletedFolders[fLow]) return true;
  return false;
}

function getRowEffectiveCustomers(bot: WorkspaceBot): Map<string, string> {
  const map = new Map<string, string>();
  const rows = Array.isArray(bot.rows) ? bot.rows : [];
  let lastCust = '';
  for (const r of rows) {
    if (!r || !r.id) continue;
    const direct = extractRowCustomerNameServer(bot, r, '');
    if (direct) {
      lastCust = direct;
      map.set(r.id, direct);
    } else {
      map.set(r.id, lastCust);
    }
  }
  return map;
}

function isRowAuthorizedForUser(bot: WorkspaceBot, row: WorkspaceRow, user: RbacUser, effectiveCustomerName?: string): boolean {
  if (user.role === 'admin') return true;
  const custName = effectiveCustomerName !== undefined ? effectiveCustomerName : extractRowCustomerNameServer(bot, row, '');
  const custKey = normalizeCustomerKeyServer(custName);
  const assignedCustKeys = new Set((user.assignedCustomers || []).map(normalizeCustomerKeyServer).filter(Boolean));
  if (custKey && assignedCustKeys.has(custKey)) return true;

  const userKeys = new Set(
    [user.id, user.email, user.username, user.displayName, user.telegramId, user.telegramUsername, normalizeHandleKey(user.telegramUsername)]
      .map((v) => normKey(v))
      .filter(Boolean),
  );
  if (row._assignedTo && userKeys.has(normKey(row._assignedTo))) return true;
  if (Array.isArray(row._assignedUsers) && row._assignedUsers.some((u) => userKeys.has(normKey(u)))) return true;
  if (row._owner && userKeys.has(normKey(row._owner))) return true;

  if (assignedCustKeys.size === 0) {
    if (user.role === 'manager' || user.role === 'staff') {
      return isBotInManagerScope(bot, user);
    }
  }
  return false;
}

function isBotInManagerScope(bot: WorkspaceBot, user: RbacUser): boolean {
  if (user.role === 'admin') return true;
  const botIdMatch = (user.assignedBotIds || []).some((id) => normKey(id) === normKey(bot.id));
  if (botIdMatch) return true;
  const botFolderLow = normalizeFolderNameServer(bot.folder).toLowerCase();
  const folderMatch = (user.assignedFolders || []).some((f) => normalizeFolderNameServer(f).toLowerCase() === botFolderLow);
  return folderMatch;
}

function stripBotSecretsForRole(bot: WorkspaceBot, role: RbacRole): WorkspaceBot {
  if (role === 'admin') return bot;
  const { telegramToken: _t, webhookSecret: _s, ...safeBot } = bot;
  return {
    ...safeBot,
    telegramToken: '',
    webhookSecret: '',
  };
}

function sanitizeDeletedRowIdsServer(map: unknown, maxEntries = 5000): Record<string, string> {
  if (!map || typeof map !== 'object') return {};
  const entries: Array<[string, number, string]> = [];
  for (const [k, raw] of Object.entries(map as Record<string, unknown>)) {
    const rid = String(k || '').trim();
    if (!rid) continue;
    const iso = typeof raw === 'string'
      ? raw
      : (raw && typeof raw === 'object' && 'deletedAt' in raw ? String((raw as Record<string, unknown>).deletedAt || '') : '');
    const ms = iso ? Date.parse(iso) : 0;
    if (!Number.isFinite(ms) || ms <= 0) continue;
    entries.push([rid, ms, new Date(ms).toISOString()]);
  }
  entries.sort((a, b) => b[1] - a[1]);
  const out: Record<string, string> = {};
  for (const [rid, , iso] of entries.slice(0, maxEntries)) {
    out[rid] = iso;
  }
  return out;
}

function getRowTimestampMsServer(r: WorkspaceRow | null | undefined): number {
  if (!r || typeof r !== 'object') return 0;
  const raw = r._updatedAt || r._createdAt || '';
  const ms = raw ? Date.parse(String(raw)) : 0;
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

function mergeDeletedRowIdsServer(existingMap: unknown, incomingMap: unknown, incomingRows?: WorkspaceRow[]): Record<string, string> {
  const merged = new Map<string, { ms: number; iso: string }>();
  const rowTsById = new Map<string, number>();
  for (const r of incomingRows || []) {
    if (r && r.id) rowTsById.set(String(r.id), getRowTimestampMsServer(r));
  }
  const cleanExisting = sanitizeDeletedRowIdsServer(existingMap);
  const cleanIncoming = sanitizeDeletedRowIdsServer(incomingMap);
  for (const [rid, iso] of Object.entries(cleanExisting)) {
    const ms = Date.parse(iso) || 0;
    const rMs = rowTsById.get(rid) || 0;
    // If an incoming row explicitly restored the record with a newer timestamp and removed it from incomingMap, honor restoration
    if (!cleanIncoming[rid] && rMs > ms + 1000) continue;
    merged.set(rid, { ms, iso });
  }
  for (const [rid, iso] of Object.entries(cleanIncoming)) {
    const ms = Date.parse(iso) || 0;
    const prev = merged.get(rid);
    if (!prev || ms > prev.ms) merged.set(rid, { ms, iso });
  }
  const outObj: Record<string, string> = {};
  for (const [rid, val] of merged.entries()) outObj[rid] = val.iso;
  return sanitizeDeletedRowIdsServer(outObj, 5000);
}

function stripDeletedRowsServer(rows: WorkspaceRow[], deletedMap: Record<string, string>): WorkspaceRow[] {
  if (!Array.isArray(rows)) return [];
  const delKeys = deletedMap ? Object.keys(deletedMap) : [];
  if (delKeys.length === 0) return rows;
  return rows.filter((r) => {
    if (!r || !r.id) return false;
    const delIso = deletedMap[String(r.id)];
    if (!delIso) return true;
    const delMs = Date.parse(delIso) || 0;
    const rowMs = getRowTimestampMsServer(r);
    return rowMs > 0 && rowMs > delMs + 1000;
  });
}

function filterWorkspaceForUser(store: WorkspaceStore, user: RbacUser): { bots: WorkspaceBot[]; customFolders: string[] } {
  const activeBots = (store.bots || [])
    .filter((b) => b && !isBotTombstonedServer(b))
    .map((b) => {
      const cleanDel = sanitizeDeletedRowIdsServer(b._deletedRowIds);
      if (Object.keys(cleanDel).length === 0) return b;
      return { ...b, _deletedRowIds: cleanDel, rows: stripDeletedRowsServer(b.rows || [], cleanDel) };
    });
  if (user.role === 'admin') {
    const visibleFolders = (store.customFolders || []).filter((f) => {
      const fl = normalizeFolderNameServer(f).toLowerCase();
      return !(currentSecurityState.deletedFolders && currentSecurityState.deletedFolders[fl]);
    });
    return { bots: activeBots, customFolders: visibleFolders };
  }

  if (user.role === 'manager') {
    const allowedBots: WorkspaceBot[] = [];
    const allowedFoldersSet = new Set<string>();
    for (const f of user.assignedFolders || []) {
      const nf = normalizeFolderNameServer(f);
      if (nf && !(currentSecurityState.deletedFolders && currentSecurityState.deletedFolders[nf.toLowerCase()])) {
        allowedFoldersSet.add(nf);
      }
    }
    const hasCustomerRestriction = (user.assignedCustomers || []).length > 0;
    for (const bot of activeBots) {
      if (!isBotInManagerScope(bot, user)) continue;
      const effMap = getRowEffectiveCustomers(bot);
      const filteredRows = hasCustomerRestriction
        ? (bot.rows || []).filter((r) => isRowAuthorizedForUser(bot, r, user, effMap.get(r.id) || ''))
        : (bot.rows || []);
      allowedFoldersSet.add(normalizeFolderNameServer(bot.folder));
      allowedBots.push(
        stripBotSecretsForRole(
          {
            ...bot,
            rows: filteredRows,
          },
          user.role,
        ),
      );
    }
    return { bots: allowedBots, customFolders: Array.from(allowedFoldersSet) };
  }

  // Staff: only bots containing at least 1 row assigned to them (or explicitly allowed tables when no customer filter is set)
  const hasExplicitBotOrFolderScope = (user.assignedFolders || []).length > 0 || (user.assignedBotIds || []).length > 0;
  const hasAssignedCustFilter = (user.assignedCustomers || []).length > 0;
  const staffBots: WorkspaceBot[] = [];
  const staffFolders = new Set<string>();
  for (const bot of activeBots) {
    if (hasExplicitBotOrFolderScope && !isBotInManagerScope(bot, user)) continue;
    const explicitScopeAllowed = hasExplicitBotOrFolderScope && isBotInManagerScope(bot, user);
    const effMap = getRowEffectiveCustomers(bot);
    const filteredRows = (bot.rows || []).filter((r) => isRowAuthorizedForUser(bot, r, user, effMap.get(r.id) || ''));
    if (filteredRows.length === 0 && !(explicitScopeAllowed && !hasAssignedCustFilter)) continue;
    staffFolders.add(normalizeFolderNameServer(bot.folder));
    staffBots.push(
      stripBotSecretsForRole(
        {
          ...bot,
          rows: filteredRows,
        },
        user.role,
      ),
    );
  }
  return { bots: staffBots, customFolders: Array.from(staffFolders) };
}

function collectAvailableCustomersFromWorkspace(store: WorkspaceStore): string[] {
  const out = new Set<string>();
  for (const bot of store.bots || []) {
    if (!bot || isBotTombstonedServer(bot)) continue;
    for (const row of bot.rows || []) {
      const cn = extractRowCustomerNameServer(bot, row, '');
      if (cn && cn.length <= 100) out.add(cn);
    }
  }
  return Array.from(out).sort((a, b) => a.localeCompare(b));
}

function collectAvailableFoldersFromWorkspace(store: WorkspaceStore): string[] {
  const out = new Set<string>();
  for (const f of store.customFolders || []) {
    const nf = normalizeFolderNameServer(f);
    if (nf && !(currentSecurityState.deletedFolders && currentSecurityState.deletedFolders[nf.toLowerCase()])) {
      out.add(nf);
    }
  }
  for (const b of store.bots || []) {
    if (!b || isBotTombstonedServer(b)) continue;
    out.add(normalizeFolderNameServer(b.folder));
  }
  return Array.from(out).sort((a, b) => a.localeCompare(b));
}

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
  const adminMsg = `event: security_update\ndata: ${JSON.stringify(sanitizeSecurityStateForClient(payload, 'admin'))}\n\n`;
  const restrictedMsg = `event: security_update\ndata: ${JSON.stringify(sanitizeSecurityStateForClient(payload, 'staff'))}\n\n`;
  for (const [client, meta] of sseClients.entries()) {
    try {
      client.write(meta.role === 'admin' ? adminMsg : restrictedMsg);
    } catch {
      sseClients.delete(client);
    }
  }
}

function filterActivityForRole(store: ActivityStore, userId: string, role: RbacRole, email: string) {
  if (role === 'admin') {
    const unreadCount = (store.notifications || []).filter((n) => !n.read).length;
    return {
      users: store.users,
      logs: store.logs.slice(0, 250),
      notifications: (store.notifications || []).slice(0, 120),
      unreadCount,
      updatedAt: store.updatedAt,
    };
  }
  const ownUsers = store.users.filter((u) => matchesIdentity(u.id, email) || matchesIdentity(u.actor, email) || matchesIdentity(u.id, userId));
  const ownLogs = store.logs.filter((l) => matchesIdentity(l.actor, email) || matchesIdentity(l.actor, userId)).slice(0, 60);
  return {
    users: ownUsers,
    logs: ownLogs,
    notifications: [],
    unreadCount: 0,
    updatedAt: store.updatedAt,
  };
}

function broadcastActivityUpdate(store: ActivityStore): void {
  for (const [client, meta] of sseClients.entries()) {
    try {
      const filtered = filterActivityForRole(store, meta.userId, meta.role, meta.email);
      client.write(`event: activity_update\ndata: ${JSON.stringify(filtered)}\n\n`);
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
  for (const [client, meta] of sseClients.entries()) {
    if (meta.role !== 'admin') continue;
    try {
      client.write(data);
    } catch {
      sseClients.delete(client);
    }
  }
}

function broadcastWorkspaceUpdate(): void {
  const payload = JSON.stringify({ updatedAt: workspaceStore.updatedAt });
  const data = `event: workspace_update\ndata: ${payload}\n\n`;
  for (const [client] of sseClients.entries()) {
    try {
      client.write(data);
    } catch {
      sseClients.delete(client);
    }
  }
}

function sanitizeOneDriveStatusForRole(status: OneDrivePublicStatus, role: RbacRole): OneDrivePublicStatus {
  if (role === 'admin') return status;
  return {
    ...status,
    accountEmail: '',
    accountName: '',
    redirectUri: '',
  };
}

function broadcastOneDriveStatus(status: OneDrivePublicStatus): void {
  const adminData = `event: onedrive_status\ndata: ${JSON.stringify(status)}\n\n`;
  const staffData = `event: onedrive_status\ndata: ${JSON.stringify(sanitizeOneDriveStatusForRole(status, 'staff'))}\n\n`;
  for (const [client, meta] of sseClients.entries()) {
    try {
      client.write(meta.role === 'admin' ? adminData : staffData);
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
  const cfgTargetKey = normalizeHandleKey(cfg.recipientTarget);
  if (
    cfg.recipientChatId &&
    /^-?\d+$/.test(cfg.recipientChatId) &&
    ((cfgTargetKey && cleanTarget === cfgTargetKey) || normalizeHandleKey(cfg.recipientChatId) === cleanTarget)
  ) {
    return cfg.recipientChatId;
  }
  if (/^-?\d+$/.test(target.trim())) return target.trim();

  const known = currentSecurityState.telegramKnownChats || [];
  const hitKnown = known.find((kc) => {
    const lbl = normalizeHandleKey(kc.label);
    const noPar = normalizeHandleKey(stripParens(kc.label));
    const atM = String(kc.label || '').match(/@([a-zA-Z0-9_]+)/);
    const atHandle = atM ? normalizeHandleKey(atM[1]) : '';
    return lbl === cleanTarget || noPar === cleanTarget || (atHandle && atHandle === cleanTarget) || normalizeHandleKey(kc.chatId) === cleanTarget;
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

function sanitizeChangeReport(raw: unknown): NotificationChangeReport | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const rawItems = Array.isArray(r.items) ? r.items : [];
  const items: NotificationChangeItem[] = [];
  for (const it of rawItems.slice(0, 25)) {
    if (!it || typeof it !== 'object') continue;
    const obj = it as Record<string, unknown>;
    const cType = String(obj.changeType || 'EDITED').toUpperCase();
    const normType: 'ADDED' | 'EDITED' | 'DELETED' =
      cType === 'ADDED' || cType === 'ADD' ? 'ADDED' : cType === 'DELETED' || cType === 'DELETE' ? 'DELETED' : 'EDITED';
    items.push({
      changeType: normType,
      rowLabel: obj.rowLabel ? String(obj.rowLabel).slice(0, 100) : undefined,
      field: String(obj.field || 'Data').slice(0, 80),
      before: obj.before !== undefined ? String(obj.before).slice(0, 140) : undefined,
      after: obj.after !== undefined ? String(obj.after).slice(0, 140) : undefined,
      customer: obj.customer ? String(obj.customer).slice(0, 100) : undefined,
      paid: obj.paid !== undefined && obj.paid !== '' ? String(obj.paid).slice(0, 60) : undefined,
      credit: obj.credit !== undefined && obj.credit !== '' ? String(obj.credit).slice(0, 60) : undefined,
      total: obj.total !== undefined && obj.total !== '' ? String(obj.total).slice(0, 60) : undefined,
      date: obj.date ? String(obj.date).slice(0, 60) : undefined,
    });
  }
  return {
    action: String(r.action || '').slice(0, 24),
    botName: r.botName ? String(r.botName).slice(0, 120) : undefined,
    folder: r.folder ? String(r.folder).slice(0, 80) : undefined,
    customer: r.customer ? String(r.customer).slice(0, 100) : undefined,
    paid: r.paid !== undefined && r.paid !== '' ? String(r.paid).slice(0, 80) : undefined,
    credit: r.credit !== undefined && r.credit !== '' ? String(r.credit).slice(0, 80) : undefined,
    total: r.total !== undefined && r.total !== '' ? String(r.total).slice(0, 80) : undefined,
    date: r.date ? String(r.date).slice(0, 80) : undefined,
    summaryText: r.summaryText ? String(r.summaryText).slice(0, 300) : undefined,
    items,
  };
}

function enrichNotificationSenderIdentity(notif: UserNotificationRecord): UserNotificationRecord {
  const users = activityStore.users || [];
  const matched = users.find((u) => {
    if (!u) return false;
    if (notif.telegramId && u.telegramId && String(u.telegramId) === String(notif.telegramId)) return true;
    if (notif.telegramUsername && u.telegramUsername && normalizeHandleKey(u.telegramUsername) === normalizeHandleKey(notif.telegramUsername)) return true;
    if (notif.deviceId && (u.deviceId === notif.deviceId || (Array.isArray(u.deviceIds) && u.deviceIds.includes(notif.deviceId)))) return true;
    if (notif.actor && (matchesIdentity(u.actor, notif.actor) || matchesIdentity(u.label, notif.actor))) return true;
    return false;
  });
  if (matched) {
    if (!notif.telegramId && matched.telegramId) notif.telegramId = String(matched.telegramId);
    if (!notif.telegramUsername && matched.telegramUsername) notif.telegramUsername = String(matched.telegramUsername);
    if (!notif.telegramFullName && matched.telegramFullName) notif.telegramFullName = String(matched.telegramFullName);
    if (!notif.telegramFullName && matched.label && matched.label !== notif.actor && !matched.label.startsWith('@')) {
      notif.telegramFullName = String(matched.label);
    }
  }
  return notif;
}

function pdfAsciiSafe(raw: unknown): string {
  const clean = String(raw === undefined || raw === null ? '' : raw)
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function wrapTextCols(raw: string, maxChars: number): string[] {
  const s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return [''];
  if (s.length <= maxChars) return [s];
  const words = s.split(' ');
  const out: string[] = [];
  let cur = '';
  for (const w of words) {
    if (!cur) {
      cur = w.length > maxChars ? w.slice(0, maxChars) : w;
    } else if (cur.length + 1 + w.length <= maxChars) {
      cur += ' ' + w;
    } else {
      out.push(cur);
      cur = w.length > maxChars ? w.slice(0, maxChars) : w;
    }
  }
  if (cur) out.push(cur);
  return out.slice(0, 3);
}

function buildChangeNotificationPdfBuffer(notif: UserNotificationRecord): Buffer {
  const cr = notif.changeReport;
  const act = String(notif.action || 'EDIT').toUpperCase();
  const timeStr = new Date(notif.timestamp || Date.now()).toLocaleString('en-US', { hour12: true });
  const tgUn = notif.telegramUsername ? (notif.telegramUsername.startsWith('@') ? notif.telegramUsername : `@${notif.telegramUsername}`) : '';
  const tgFull = notif.telegramFullName || '';
  const tgId = notif.telegramId || '';

  const ops: string[] = [];
  const rectFill = (x: number, y: number, w: number, h: number, r: number, g: number, b: number) => {
    ops.push(`${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg ${x.toFixed(1)} ${y.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re f`);
  };
  const rectStroke = (x: number, y: number, w: number, h: number, r: number, g: number, b: number) => {
    ops.push(`${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} RG 0.8 w ${x.toFixed(1)} ${y.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re S`);
  };
  const textAt = (font: 'F1' | 'F2', size: number, x: number, y: number, txt: string, r = 0.06, g = 0.09, b = 0.16) => {
    ops.push(`BT /${font} ${size} Tf ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg 1 0 0 1 ${x.toFixed(1)} ${y.toFixed(1)} Tm (${pdfAsciiSafe(txt)}) Tj ET`);
  };

  // A4 Portrait: 595 x 842 pt
  rectFill(32, 756, 531, 56, 0.059, 0.090, 0.165);
  textAt('F2', 14, 46, 790, `HIRIYA SALT PLC · TableBot ${act} DATA REPORT`, 1, 1, 1);
  textAt('F1', 9.5, 46, 772, `Table: ${(cr?.botName || notif.botName || 'Workspace').slice(0, 48)}   |   Recipient: @${String(notif.recipient || 'abe6599').replace(/^@/, '')}   |   ${timeStr}`, 0.655, 0.953, 0.816);

  // Sender Identity Box
  let yTop = 744;
  rectFill(32, yTop - 64, 531, 64, 0.941, 0.992, 0.957);
  rectStroke(32, yTop - 64, 531, 64, 0.655, 0.953, 0.816);
  textAt('F2', 9.5, 44, yTop - 16, 'SENDER / USER IDENTITY', 0.024, 0.373, 0.275);
  textAt('F2', 10, 44, yTop - 32, `User Name: ${notif.actor || 'Unknown User'}`, 0.06, 0.09, 0.16);
  textAt('F1', 9.5, 310, yTop - 32, `Device: ${notif.deviceLabel || notif.source || 'Browser'}`, 0.20, 0.25, 0.33);
  const tgParts = [
    tgFull ? `TG Full Name: ${tgFull}` : '',
    tgUn ? `TG Username: ${tgUn}` : '',
    tgId ? `TG ID: ${tgId}` : '',
  ].filter(Boolean);
  textAt('F1', 9.5, 44, yTop - 49, tgParts.length > 0 ? tgParts.join('   |   ') : 'TG Profile: Browser / Web User (No TG WebApp session)', 0.05, 0.28, 0.63);

  yTop -= 76;

  // Paid / Credit / Date Highlight Strip
  const kpis = [
    { label: 'CUSTOMER', val: cr?.customer || '-', color: [0.06, 0.09, 0.16] as [number, number, number] },
    { label: 'PAID', val: cr?.paid || '-', color: [0.016, 0.471, 0.341] as [number, number, number] },
    { label: 'CREDIT / BAL', val: cr?.credit || '-', color: [0.118, 0.251, 0.686] as [number, number, number] },
    { label: 'DATE', val: cr?.date || new Date(notif.timestamp || Date.now()).toLocaleDateString('en-US'), color: [0.39, 0.21, 0.05] as [number, number, number] },
  ];
  const kpiGap = 8;
  const kpiW = (531 - kpiGap * 3) / 4;
  kpis.forEach((k, idx) => {
    const kx = 32 + idx * (kpiW + kpiGap);
    rectFill(kx, yTop - 44, kpiW, 44, 0.973, 0.980, 0.988);
    rectStroke(kx, yTop - 44, kpiW, 44, 0.796, 0.835, 0.882);
    textAt('F2', 7.5, kx + 8, yTop - 14, k.label, 0.39, 0.45, 0.55);
    textAt('F2', 9.5, kx + 8, yTop - 32, k.val.slice(0, 22), k.color[0], k.color[1], k.color[2]);
  });

  yTop -= 56;

  // Summary banner
  rectFill(32, yTop - 32, 531, 32, 0.937, 0.965, 1.0);
  rectStroke(32, yTop - 32, 531, 32, 0.749, 0.859, 0.996);
  textAt('F2', 9, 42, yTop - 20, `Summary: ${(notif.summary || cr?.summaryText || `${act} update`).slice(0, 92)}`, 0.05, 0.28, 0.63);
  yTop -= 44;

  // Changes Table Header
  const colX = [32, 92, 200, 300, 432, 563];
  const colHdr = ['TYPE', 'ROW / ITEM', 'FIELD', 'BEFORE', 'AFTER'];
  rectFill(32, yTop - 22, 531, 22, 0.859, 0.918, 0.996);
  rectStroke(32, yTop - 22, 531, 22, 0.58, 0.64, 0.72);
  colHdr.forEach((h, i) => textAt('F2', 8.5, colX[i] + 5, yTop - 15, h, 0.06, 0.09, 0.16));
  yTop -= 22;

  const items = (cr && Array.isArray(cr.items) && cr.items.length > 0)
    ? cr.items
    : [{
        changeType: (act === 'ADD' ? 'ADDED' : act === 'DELETE' ? 'DELETED' : 'EDITED') as 'ADDED' | 'EDITED' | 'DELETED',
        rowLabel: cr?.customer || notif.botName || 'Record',
        field: 'Summary',
        before: '-',
        after: notif.summary || `${act} recorded`,
      }];

  for (let idx = 0; idx < items.length && yTop > 76; idx++) {
    const it = items[idx];
    const rowLabelLines = wrapTextCols(it.rowLabel || it.customer || '-', 18);
    const fieldLines = wrapTextCols(it.field || '-', 16);
    const beforeLines = wrapTextCols(it.before !== undefined && it.before !== '' ? it.before : '-', 22);
    const afterLines = wrapTextCols(it.after !== undefined && it.after !== '' ? it.after : '-', 22);
    const maxLines = Math.max(rowLabelLines.length, fieldLines.length, beforeLines.length, afterLines.length, 1);
    const rowH = Math.max(20, maxLines * 11 + 8);
    if (yTop - rowH < 54) break;
    if (idx % 2 === 1) rectFill(32, yTop - rowH, 531, rowH, 0.973, 0.980, 0.988);
    rectStroke(32, yTop - rowH, 531, rowH, 0.82, 0.85, 0.90);
    const badgeColor: [number, number, number] =
      it.changeType === 'ADDED' ? [0.02, 0.47, 0.34] : it.changeType === 'DELETED' ? [0.73, 0.11, 0.11] : [0.11, 0.25, 0.69];
    textAt('F2', 8, colX[0] + 5, yTop - 13, it.changeType, badgeColor[0], badgeColor[1], badgeColor[2]);
    rowLabelLines.forEach((ln, li) => textAt('F1', 8.5, colX[1] + 5, yTop - 13 - li * 11, ln));
    fieldLines.forEach((ln, li) => textAt('F2', 8.5, colX[2] + 5, yTop - 13 - li * 11, ln));
    beforeLines.forEach((ln, li) => textAt('F1', 8.5, colX[3] + 5, yTop - 13 - li * 11, ln, 0.40, 0.45, 0.55));
    afterLines.forEach((ln, li) => textAt('F2', 8.5, colX[4] + 5, yTop - 13 - li * 11, ln, 0.06, 0.09, 0.16));
    yTop -= rowH;
  }

  textAt('F1', 8, 32, 30, `Hiriya Salt Production PLC · MA'ED Table Salt · Notification ID: ${notif.id}`, 0.40, 0.45, 0.55);

  const streamBody = ops.join('\n');
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n',
    `6 0 obj\n<< /Length ${Buffer.byteLength(streamBody, 'latin1')} >>\nstream\n${streamBody}\nendstream\nendobj\n`,
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const o of objs) {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += o;
  }
  const xrefPos = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

async function deliverNotificationToTelegram(
  notif: UserNotificationRecord,
): Promise<{ sent: boolean; error?: string; pdfSent?: boolean; pdfError?: string }> {
  const cfg = normalizeNotifyConfig(currentSecurityState.notifyConfig);
  if (!cfg.enabled || !cfg.telegramEnabled) return { sent: false };
  const tok = sanitizeTelegramBotToken(cfg.telegramBotToken);
  if (!tok) return { sent: false };

  enrichNotificationSenderIdentity(notif);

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
  const act = String(notif.action || 'OPEN').toUpperCase();
  const titleLine = actionLabels[act] || act;
  const tgUn = notif.telegramUsername ? (notif.telegramUsername.startsWith('@') ? notif.telegramUsername : `@${notif.telegramUsername}`) : '';
  const cr = notif.changeReport;

  const changeHighlightLines: string[] = [];
  if (cr) {
    if (cr.customer) changeHighlightLines.push(`Customer: ${cr.customer}`);
    if (cr.paid) changeHighlightLines.push(`Paid: ${cr.paid}`);
    if (cr.credit) changeHighlightLines.push(`Credit / Balance: ${cr.credit}`);
    if (cr.total) changeHighlightLines.push(`Total: ${cr.total}`);
    if (cr.date) changeHighlightLines.push(`Date: ${cr.date}`);
    if (Array.isArray(cr.items) && cr.items.length > 0) {
      const preview = cr.items
        .slice(0, 4)
        .map((it) => `  • ${it.field}: ${it.before ? `${it.before} → ` : ''}${it.after || ''}`)
        .join('\n');
      if (preview) changeHighlightLines.push(`Changes:\n${preview}`);
    }
  }

  const lines = [
    `${titleLine} → @${String(notif.recipient || cfg.recipientTarget || 'abe6599').replace(/^@/, '')}`,
    `User Name: ${notif.actor}`,
    notif.telegramFullName ? `TG Full Name: ${notif.telegramFullName}` : '',
    tgUn ? `TG Username: ${tgUn}` : '',
    notif.telegramId ? `TG ID: ${notif.telegramId}` : '',
    notif.deviceLabel ? `Device: ${notif.deviceLabel}` : '',
    notif.botName && notif.botName !== 'Workspace' ? `Table: ${notif.botName}` : '',
    ...changeHighlightLines,
    notif.summary ? `Details: ${notif.summary}` : '',
    `Time: ${new Date(notif.timestamp).toLocaleString('en-US', { hour12: true })}`,
  ].filter(Boolean);

  let sent = false;
  let sendErr = '';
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
      sendErr = data.description || 'Telegram sendMessage failed';
    } else {
      sent = true;
    }
  } catch (err) {
    sendErr = err instanceof Error ? err.message : 'Telegram network error';
  }

  let pdfSent = false;
  let pdfError = '';
  const shouldSendPdf =
    Boolean(cfg.sendPdfOnDataChange) &&
    (act === 'ADD' || act === 'EDIT' || act === 'DELETE' || (act === 'TEST' && Boolean(cr)));

  if (shouldSendPdf && sent) {
    try {
      const pdfBuf = buildChangeNotificationPdfBuffer(notif);
      const safeName = `${(cr?.botName || notif.botName || 'TableBot').replace(/[^a-zA-Z0-9_-]+/g, '_')}_${act}_${Date.now()}.pdf`;
      const form = new FormData();
      form.append('chat_id', chatId);
      form.append('document', new Blob([new Uint8Array(pdfBuf)], { type: 'application/pdf' }), safeName);
      form.append(
        'caption',
        `${titleLine} PDF Report · ${notif.actor}${tgUn ? ` (${tgUn})` : ''}${cr?.paid ? ` · Paid: ${cr.paid}` : ''}${cr?.credit ? ` · Credit: ${cr.credit}` : ''}`.slice(0, 900),
      );
      const docRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(tok)}/sendDocument`, {
        method: 'POST',
        body: form,
      });
      const docJson = (await docRes.json()) as { ok?: boolean; description?: string };
      if (docJson.ok) {
        pdfSent = true;
      } else {
        pdfError = docJson.description || 'Telegram sendDocument failed';
      }
    } catch (errPdf) {
      pdfError = errPdf instanceof Error ? errPdf.message : 'PDF sendDocument error';
    }
  }

  return {
    sent,
    error: sendErr || undefined,
    pdfSent,
    pdfError: pdfError || undefined,
  };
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
  telegramFullName?: string;
  botId?: string;
  botName?: string;
  summary: string;
  timestamp?: string;
  appOpenTime?: string;
  changeReport?: unknown;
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
  const parsedCr = sanitizeChangeReport(input.changeReport);
  const notif: UserNotificationRecord = enrichNotificationSenderIdentity({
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
    telegramFullName: String(input.telegramFullName || '').slice(0, 120),
    botId: String(input.botId || '').slice(0, 80),
    botName: String(input.botName || 'Workspace').slice(0, 120),
    summary: String(input.summary || '').slice(0, 400),
    appOpenTime: input.appOpenTime ? String(input.appOpenTime).slice(0, 120) : undefined,
    changeReport: parsedCr,
    read: false,
    telegramSent: false,
  });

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
      if (tgRes.sent || tgRes.error || tgRes.pdfSent || tgRes.pdfError) {
        notif.telegramSent = tgRes.sent;
        if (tgRes.sent) {
          notif.telegramSentAt = new Date().toISOString();
          delete notif.telegramError;
        } else if (tgRes.error) {
          notif.telegramError = tgRes.error;
        }
        if (tgRes.pdfSent) {
          notif.pdfSent = true;
          notif.pdfSentAt = new Date().toISOString();
          delete notif.pdfError;
        } else if (tgRes.pdfError) {
          notif.pdfError = tgRes.pdfError;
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
  app.use(express.json({ limit: '10mb' }));

  const oneDriveEngine = createOneDriveSyncEngine({
    stateFilePath: ONEDRIVE_FILE,
    getWorkspaceSnapshot: () => ({
      bots: workspaceStore.bots || [],
      customFolders: workspaceStore.customFolders || [],
      updatedAt: workspaceStore.updatedAt,
      deletedFolders: currentSecurityState.deletedFolders || {},
      deletedBotIds: currentSecurityState.deletedBotIds || {},
    }),
    applyMergedWorkspaceSnapshot: (merged, _source) => {
      workspaceStore = {
        bots: (merged.bots || []) as WorkspaceBot[],
        customFolders: sanitizeStringArray(merged.customFolders),
        updatedAt: merged.updatedAt || new Date().toISOString(),
      };
      if (merged.deletedFolders || merged.deletedBotIds) {
        currentSecurityState = {
          ...currentSecurityState,
          deletedFolders: merged.deletedFolders || currentSecurityState.deletedFolders || {},
          deletedBotIds: merged.deletedBotIds || currentSecurityState.deletedBotIds || {},
          updatedAt: new Date().toISOString(),
        };
        saveSecurityStateToDisk(currentSecurityState);
        broadcastSecurityUpdate(currentSecurityState);
      }
      saveWorkspaceStoreToDisk(workspaceStore, { skipOneDriveEnqueue: true });
      broadcastWorkspaceUpdate();
    },
    authenticateSession,
    requireAdmin: requireRole('admin'),
    onStatusChange: (status) => broadcastOneDriveStatus(status),
    logActivity: (entry) => {
      activityStore.logs.unshift({
        id: `log_od_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
        timestamp: new Date().toISOString(),
        actor: entry.actor,
        action: entry.action,
        source: 'OneDrive',
        platform: 'OneDrive',
        botName: 'OneDrive Sync',
        summary: entry.summary,
      });
      if (activityStore.logs.length > 500) activityStore.logs = activityStore.logs.slice(0, 500);
      saveActivityStoreToDisk(activityStore);
      broadcastActivityUpdate(activityStore);
    },
    getActorFromReq: (req) => {
      const u = (req as AuthenticatedRequest).authUser;
      return (u && (u.email || u.username || u.id)) || 'admin';
    },
  });
  onedriveSyncHook = (reason: string) => oneDriveEngine.enqueueSync(reason);
  oneDriveEngine.registerRoutes(app);

  // -------- Authentication & Session Endpoints --------
  app.get('/api/auth/status', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    cleanupExpiredServerBlocks();
    const authHdr = String(req.headers.authorization || '').trim();
    const token = authHdr.toLowerCase().startsWith('bearer ') ? authHdr.slice(7).trim() : '';
    let authenticated = false;
    let user: ReturnType<typeof sanitizeRbacUserForClient> | null = null;
    if (token) {
      const sess = activeSessions.get(token);
      if (sess && Date.now() <= sess.expiresAt) {
        const rbacU = rbacStore.users.find((u) => u.id === sess.userId);
        if (rbacU && evaluateUserAccess(rbacU).allowed) {
          authenticated = true;
          user = sanitizeRbacUserForClient(rbacU);
        }
      }
    }
    res.json({
      ok: true,
      needsAdminBootstrap: needsAdminBootstrapSetup(),
      envAdminPasscodeConfigured: Boolean(getEnvAdminPasscode()),
      adminEmailHint: currentSecurityState.adminEmail || 'umery1969@gmail.com',
      authenticated,
      user,
    });
  });

  app.post('/api/auth/bootstrap-admin', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!needsAdminBootstrapSetup()) {
      res.status(403).json({ ok: false, error: 'Admin account is already initialized. Please sign in.' });
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const email = normKey(body.email || currentSecurityState.adminEmail || 'umery1969@gmail.com');
    const password = String(body.password || '');
    const displayName = String(body.displayName || 'Workspace Admin').trim().slice(0, 80);
    if (!email || !email.includes('@')) {
      res.status(400).json({ ok: false, error: 'Enter a valid Admin email address.' });
      return;
    }
    if (password.length < 6) {
      res.status(400).json({ ok: false, error: 'Password must be at least 6 characters.' });
      return;
    }

    const nowIso = new Date().toISOString();
    const { hash, salt } = hashSecret(password);
    let adminUser = rbacStore.users.find((u) => u.role === 'admin');
    if (adminUser) {
      adminUser.email = email;
      adminUser.username = email.split('@')[0] || 'admin';
      adminUser.displayName = displayName || adminUser.displayName;
      adminUser.passwordHash = hash;
      adminUser.passwordSalt = salt;
      adminUser.status = 'active';
      adminUser.updatedAt = nowIso;
      adminUser.lastLoginAt = nowIso;
    } else {
      adminUser = {
        id: 'usr_primary_admin',
        email,
        username: email.split('@')[0] || 'admin',
        displayName,
        role: 'admin',
        status: 'active',
        passwordHash: hash,
        passwordSalt: salt,
        blockExpiresAt: null,
        blockedReason: '',
        assignedFolders: [],
        assignedBotIds: [],
        assignedCustomers: [],
        telegramId: '',
        telegramUsername: '',
        createdAt: nowIso,
        updatedAt: nowIso,
        lastLoginAt: nowIso,
      };
      rbacStore.users.unshift(adminUser);
    }
    rbacStore.updatedAt = nowIso;
    saveRbacStoreToDisk(rbacStore);
    currentSecurityState.adminEmail = email;
    saveSecurityStateToDisk(currentSecurityState);

    const sess = createAuthSession(adminUser);
    res.json({
      ok: true,
      token: sess.token,
      user: sanitizeRbacUserForClient(adminUser),
    });
  });

  app.post('/api/auth/login', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    cleanupExpiredServerBlocks();
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const identifier = String(body.identifier || body.email || body.username || '').trim();
    const password = String(body.password || '');
    if (!identifier || !password) {
      res.status(400).json({ ok: false, error: 'Email/username and password are required.' });
      return;
    }

    const user = findRbacUserByIdentifier(identifier);
    if (!user) {
      res.status(401).json({ ok: false, error: 'Invalid credentials or account not registered.' });
      return;
    }

    const envPass = getEnvAdminPasscode();
    let passwordValid = false;
    if (user.passwordHash && user.passwordSalt) {
      passwordValid = verifySecret(password, user.passwordHash, user.passwordSalt);
    } else if (user.role !== 'admin') {
      const workspaceAppPass = String(currentSecurityState.accessCode || '1234').trim() || '1234';
      const aWs = Buffer.from(password, 'utf8');
      const bWs = Buffer.from(workspaceAppPass, 'utf8');
      if (aWs.length === bWs.length && crypto.timingSafeEqual(aWs, bWs)) {
        passwordValid = true;
      }
    }
    if (!passwordValid && user.role === 'admin' && envPass) {
      const a = Buffer.from(password, 'utf8');
      const b = Buffer.from(envPass, 'utf8');
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        passwordValid = true;
      }
    }

    if (!passwordValid) {
      res.status(401).json({ ok: false, error: 'Incorrect password.' });
      return;
    }

    const access = evaluateUserAccess(user);
    if (!access.allowed) {
      res.status(403).json({
        ok: false,
        code: access.code || 'ACCESS_DENIED',
        error: access.reason || 'Access denied.',
        expiresAt: access.expiresAt || null,
      });
      return;
    }

    const nowIso = new Date().toISOString();
    user.lastLoginAt = nowIso;
    user.updatedAt = nowIso;
    saveRbacStoreToDisk(rbacStore);

    const sess = createAuthSession(user);
    res.json({
      ok: true,
      token: sess.token,
      user: sanitizeRbacUserForClient(user),
    });
  });

  app.post('/api/auth/register', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const email = normKey(body.email);
    const displayName = String(body.displayName || '').trim().slice(0, 80);
    const password = String(body.password || '');
    if (!email || !email.includes('@')) {
      res.status(400).json({ ok: false, error: 'Please enter a valid email address.' });
      return;
    }
    if (password.length < 6) {
      res.status(400).json({ ok: false, error: 'Password must be at least 6 characters.' });
      return;
    }
    if (findRbacUserByIdentifier(email)) {
      res.status(409).json({ ok: false, error: 'An account with this email already exists.' });
      return;
    }

    const nowIso = new Date().toISOString();
    const { hash, salt } = hashSecret(password);
    const newUser: RbacUser = {
      id: `usr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      email,
      username: email.split('@')[0] || email,
      displayName: displayName || email.split('@')[0] || 'User',
      role: 'staff',
      status: 'pending',
      passwordHash: hash,
      passwordSalt: salt,
      blockExpiresAt: null,
      blockedReason: '',
      assignedFolders: [],
      assignedBotIds: [],
      assignedCustomers: [],
      telegramId: '',
      telegramUsername: '',
      createdAt: nowIso,
      updatedAt: nowIso,
      lastLoginAt: null,
    };
    rbacStore.users.push(newUser);
    rbacStore.updatedAt = nowIso;
    saveRbacStoreToDisk(rbacStore);

    if (!Array.isArray(activityStore.logs)) activityStore.logs = [];
    activityStore.logs.unshift({
      id: `log_reg_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      timestamp: nowIso,
      actor: email,
      action: 'AUTH',
      source: 'Registration',
      platform: 'Browser',
      botName: 'Workspace',
      summary: `New access request registered by ${email} (Pending Admin approval)`,
    });
    saveActivityStoreToDisk(activityStore);
    broadcastActivityUpdate(activityStore);

    res.status(201).json({
      ok: true,
      pendingApproval: true,
      message: 'Account requested. Please wait for Admin approval before signing in.',
    });
  });

  app.post('/api/auth/supabase-exchange', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const accessToken = String(body.accessToken || '').trim();
    const supabaseUrlRaw = String(body.supabaseUrl || '').trim();
    const anonKey = String(body.anonKey || '').trim();
    if (!accessToken || !supabaseUrlRaw || !anonKey) {
      res.status(400).json({ ok: false, error: 'Missing Supabase token or project config.' });
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(supabaseUrlRaw);
    } catch {
      res.status(400).json({ ok: false, error: 'Invalid Supabase URL.' });
      return;
    }
    if (parsedUrl.protocol !== 'https:' || !/^[a-z0-9-]+\.supabase\.co$/i.test(parsedUrl.hostname)) {
      res.status(400).json({ ok: false, error: 'Only verified https://*.supabase.co endpoints are allowed.' });
      return;
    }

    try {
      const sbRes = await fetch(`${parsedUrl.origin}/auth/v1/user`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          apikey: anonKey,
        },
      });
      if (!sbRes.ok) {
        res.status(401).json({ ok: false, error: 'Supabase token verification failed.' });
        return;
      }
      const sbUser = (await sbRes.json()) as { id?: string; email?: string; user_metadata?: Record<string, unknown> };
      const verifiedEmail = normKey(sbUser?.email);
      if (!verifiedEmail) {
        res.status(401).json({ ok: false, error: 'Verified Supabase user has no email.' });
        return;
      }

      let rbacU = findRbacUserByIdentifier(verifiedEmail);
      const nowIso = new Date().toISOString();
      if (!rbacU) {
        const isConfiguredAdmin = verifiedEmail === normKey(currentSecurityState.adminEmail);
        rbacU = {
          id: `usr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          email: verifiedEmail,
          username: verifiedEmail.split('@')[0] || verifiedEmail,
          displayName: String(sbUser.user_metadata?.full_name || verifiedEmail.split('@')[0] || verifiedEmail).slice(0, 80),
          role: isConfiguredAdmin ? 'admin' : 'staff',
          status: isConfiguredAdmin ? 'active' : 'pending',
          passwordHash: '',
          passwordSalt: '',
          blockExpiresAt: null,
          blockedReason: '',
          assignedFolders: [],
          assignedBotIds: [],
          assignedCustomers: [],
          telegramId: '',
          telegramUsername: '',
          createdAt: nowIso,
          updatedAt: nowIso,
          lastLoginAt: isConfiguredAdmin ? nowIso : null,
        };
        rbacStore.users.push(rbacU);
        rbacStore.updatedAt = nowIso;
        saveRbacStoreToDisk(rbacStore);
      }

      const access = evaluateUserAccess(rbacU);
      if (!access.allowed) {
        res.status(403).json({
          ok: false,
          code: access.code || 'ACCESS_DENIED',
          error: access.reason || 'Access denied.',
          expiresAt: access.expiresAt || null,
        });
        return;
      }

      rbacU.lastLoginAt = nowIso;
      rbacU.updatedAt = nowIso;
      saveRbacStoreToDisk(rbacStore);

      const sess = createAuthSession(rbacU);
      res.json({
        ok: true,
        token: sess.token,
        user: sanitizeRbacUserForClient(rbacU),
      });
    } catch (err) {
      res.status(502).json({ ok: false, error: err instanceof Error ? err.message : 'Supabase verification failed.' });
    }
  });

  app.post('/api/auth/sse-ticket', authenticateSession, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const authUser = (req as AuthenticatedRequest).authUser!;
    const ticket = crypto.randomBytes(24).toString('hex');
    sseTickets.set(ticket, {
      userId: authUser.id,
      role: authUser.role,
      email: authUser.email || authUser.username || authUser.id,
      expiresAt: Date.now() + 30_000,
    });
    res.json({ ok: true, ticket });
  });

  app.post('/api/auth/logout', authenticateSession, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const tok = (req as AuthenticatedRequest).authToken;
    if (tok) activeSessions.delete(tok);
    res.json({ ok: true });
  });

  // -------- Admin RBAC User & Permission Control Endpoints --------
  app.get('/api/rbac/users', authenticateSession, requireRole('admin'), (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    cleanupExpiredServerBlocks();
    const availableFolders = collectAvailableFoldersFromWorkspace(workspaceStore);
    const availableBots = (workspaceStore.bots || [])
      .filter((b) => b && !isBotTombstonedServer(b))
      .map((b) => ({ id: b.id, name: b.name, folder: normalizeFolderNameServer(b.folder) }));
    const availableCustomers = collectAvailableCustomersFromWorkspace(workspaceStore);
    res.json({
      ok: true,
      users: rbacStore.users.map(sanitizeRbacUserForClient),
      availableFolders,
      availableBots,
      availableCustomers,
      updatedAt: rbacStore.updatedAt,
    });
  });

  app.post('/api/rbac/users', authenticateSession, requireRole('admin'), (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const rawEmail = normKey(body.email);
    const tgUsernameRaw = String(body.telegramUsername || '').trim().replace(/^@+/, '');
    const tgUsernameNorm = tgUsernameRaw ? `@${tgUsernameRaw}` : '';
    const tgIdClean = String(body.telegramId || '').trim();
    const rawUsername = normKey(body.username || tgUsernameRaw || (rawEmail ? rawEmail.split('@')[0] : ''));
    const displayName = String(body.displayName || tgUsernameNorm || rawUsername || rawEmail).trim().slice(0, 100);
    const email = rawEmail || (tgUsernameRaw ? `tg_${tgUsernameRaw.toLowerCase()}@telegram.local` : (tgIdClean ? `tgid_${tgIdClean}@telegram.local` : (displayName ? `name_${displayName.toLowerCase().replace(/[^a-z0-9]+/g, '_')}@workspace.local` : '')));
    const username = rawUsername || (displayName ? displayName.toLowerCase().replace(/\s+/g, '_') : '');
    const password = String(body.password || '');
    const role = normalizeRbacRole(body.role);
    const status = normalizeRbacStatus(body.status || 'active');
    if (!email && !username && !tgUsernameNorm && !displayName) {
      res.status(400).json({ ok: false, error: 'Name, Telegram @username, or email is required.' });
      return;
    }
    if (
      (rawEmail && findRbacUserByIdentifier(rawEmail)) ||
      (tgUsernameRaw && findRbacUserByIdentifier(tgUsernameRaw)) ||
      (tgIdClean && findRbacUserByIdentifier(tgIdClean)) ||
      (username && findRbacUserByIdentifier(username))
    ) {
      res.status(409).json({ ok: false, error: 'User with this email, username, or Telegram @username already exists.' });
      return;
    }
    const isTelegramOrNamedOnly = Boolean((tgUsernameNorm || tgIdClean || displayName) && !password);
    if (role === 'admin' && !isTelegramOrNamedOnly && password.length < 6) {
      res.status(400).json({ ok: false, error: 'Admin password must be at least 6 characters.' });
      return;
    }
    const { hash, salt } = password.length > 0 ? hashSecret(password) : { hash: '', salt: '' };
    const nowIso = new Date().toISOString();
    const created: RbacUser = {
      id: `usr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      email,
      username,
      displayName,
      role,
      status,
      passwordHash: hash,
      passwordSalt: salt,
      blockExpiresAt: null,
      blockedReason: '',
      assignedFolders: sanitizeStringArray(body.assignedFolders),
      assignedBotIds: sanitizeStringArray(body.assignedBotIds),
      assignedCustomers: sanitizeStringArray(body.assignedCustomers, 1000),
      telegramId: tgIdClean,
      telegramUsername: tgUsernameNorm,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastLoginAt: null,
    };
    rbacStore.users.push(created);
    rbacStore.updatedAt = nowIso;
    saveRbacStoreToDisk(rbacStore);

    const adminActor = (req as AuthenticatedRequest).authUser!;
    activityStore.logs.unshift({
      id: `log_rbac_add_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      timestamp: nowIso,
      actor: adminActor.email || adminActor.username,
      action: 'AUTH',
      source: 'Admin',
      platform: 'Admin',
      botName: 'Permissions',
      summary: `Created ${role} user "${created.email || created.username}" (${created.assignedFolders.length} folder(s), ${created.assignedCustomers.length} customer(s))`,
    });
    saveActivityStoreToDisk(activityStore);
    broadcastActivityUpdate(activityStore);

    res.status(201).json({ ok: true, user: sanitizeRbacUserForClient(created) });
  });

  app.patch('/api/rbac/users/:userId', authenticateSession, requireRole('admin'), (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const targetId = String(req.params.userId || '').trim();
    const target = rbacStore.users.find((u) => u.id === targetId);
    if (!target) {
      res.status(404).json({ ok: false, error: 'User not found.' });
      return;
    }
    const adminActor = (req as AuthenticatedRequest).authUser!;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const nowIso = new Date().toISOString();

    const nextRole = body.role !== undefined ? normalizeRbacRole(body.role) : target.role;
    const nextStatus = body.status !== undefined ? normalizeRbacStatus(body.status) : target.status;

    if (target.id === adminActor.id && (nextStatus === 'blocked' || nextRole !== 'admin')) {
      res.status(400).json({ ok: false, error: 'You cannot block or demote your own active Admin account.' });
      return;
    }

    const activeAdminsRemaining = rbacStore.users.filter((u) => u.id !== target.id && u.role === 'admin' && u.status === 'active').length;
    if (activeAdminsRemaining === 0 && (nextRole !== 'admin' || nextStatus !== 'active')) {
      res.status(400).json({ ok: false, error: 'At least one active Admin account must remain.' });
      return;
    }

    if (typeof body.displayName === 'string' && body.displayName.trim()) {
      target.displayName = body.displayName.trim().slice(0, 100);
    }
    if (typeof body.email === 'string' && body.email.trim()) {
      target.email = normKey(body.email);
    }
    if (typeof body.username === 'string' && body.username.trim()) {
      target.username = normKey(body.username);
    }
    if (typeof body.telegramId === 'string') target.telegramId = body.telegramId.trim();
    if (typeof body.telegramUsername === 'string') {
      const cleanTgU = body.telegramUsername.trim().replace(/^@+/, '');
      target.telegramUsername = cleanTgU ? `@${cleanTgU}` : '';
    }
    if (Array.isArray(body.assignedFolders)) target.assignedFolders = sanitizeStringArray(body.assignedFolders);
    if (Array.isArray(body.assignedBotIds)) target.assignedBotIds = sanitizeStringArray(body.assignedBotIds);
    if (Array.isArray(body.assignedCustomers)) target.assignedCustomers = sanitizeStringArray(body.assignedCustomers, 1000);
    if (body.clearAppPassword === true && nextRole !== 'admin') {
      target.passwordHash = '';
      target.passwordSalt = '';
    } else if (typeof body.newPassword === 'string' && body.newPassword.length > 0) {
      if (nextRole === 'admin' && body.newPassword.length < 6) {
        res.status(400).json({ ok: false, error: 'Admin password must be at least 6 characters.' });
        return;
      }
      const { hash, salt } = hashSecret(body.newPassword);
      target.passwordHash = hash;
      target.passwordSalt = salt;
    }

    const prevStatus = target.status;
    const prevRole = target.role;
    target.role = nextRole;
    target.status = nextStatus;

    if (nextStatus === 'blocked') {
      const durationMins = Number(body.durationMins) || 0;
      target.blockExpiresAt = durationMins > 0 ? Date.now() + Math.round(durationMins * 60000) : null;
      target.blockedReason = String(body.blockedReason || 'Blocked by Admin').trim().slice(0, 200);
      if (!currentSecurityState.revokedUsers) currentSecurityState.revokedUsers = {};
      for (const k of [target.email, target.username, target.telegramId, target.telegramUsername].filter(Boolean)) {
        currentSecurityState.revokedUsers[normKey(k)] = {
          at: nowIso,
          reason: target.blockedReason,
          expiresAt: target.blockExpiresAt,
          durationMins,
        };
      }
      saveSecurityStateToDisk(currentSecurityState);
      disconnectUserSessionsAndSse(target);
      broadcastSecurityUpdate(currentSecurityState);
    } else if (nextStatus === 'active') {
      target.blockExpiresAt = null;
      target.blockedReason = '';
      for (const rk of Object.keys(currentSecurityState.revokedUsers || {})) {
        if (
          (target.email && matchesIdentity(rk, target.email)) ||
          (target.username && matchesIdentity(rk, target.username)) ||
          (target.telegramId && matchesIdentity(rk, target.telegramId))
        ) {
          delete currentSecurityState.revokedUsers[rk];
        }
      }
      saveSecurityStateToDisk(currentSecurityState);
      broadcastSecurityUpdate(currentSecurityState);
    }

    if (prevRole !== nextRole || (prevStatus === 'active' && nextStatus !== 'active')) {
      if (nextStatus !== 'active') disconnectUserSessionsAndSse(target);
      else broadcastWorkspaceUpdate();
    }

    target.updatedAt = nowIso;
    rbacStore.updatedAt = nowIso;
    saveRbacStoreToDisk(rbacStore);

    activityStore.logs.unshift({
      id: `log_rbac_upd_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      timestamp: nowIso,
      actor: adminActor.email || adminActor.username,
      action: nextStatus === 'blocked' ? 'BLOCK' : 'AUTH',
      source: 'Admin',
      platform: 'Admin',
      botName: 'Permissions',
      summary: `Updated "${target.email || target.username}": role=${target.role}, status=${target.status}, folders=${target.assignedFolders.length}, customers=${target.assignedCustomers.length}`,
    });
    saveActivityStoreToDisk(activityStore);
    broadcastActivityUpdate(activityStore);

    res.json({ ok: true, user: sanitizeRbacUserForClient(target) });
  });

  app.delete('/api/rbac/users/:userId', authenticateSession, requireRole('admin'), (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const targetId = String(req.params.userId || '').trim();
    const adminActor = (req as AuthenticatedRequest).authUser!;
    if (targetId === adminActor.id) {
      res.status(400).json({ ok: false, error: 'You cannot delete your own active Admin account.' });
      return;
    }
    const target = rbacStore.users.find((u) => u.id === targetId);
    if (!target) {
      res.status(404).json({ ok: false, error: 'User not found.' });
      return;
    }
    if (target.role === 'admin' && rbacStore.users.filter((u) => u.role === 'admin' && u.status === 'active').length <= 1) {
      res.status(400).json({ ok: false, error: 'Cannot delete the last active Admin account.' });
      return;
    }
    disconnectUserSessionsAndSse(target);
    rbacStore.users = rbacStore.users.filter((u) => u.id !== targetId);
    rbacStore.updatedAt = new Date().toISOString();
    saveRbacStoreToDisk(rbacStore);
    res.json({ ok: true });
  });

  // -------- Server-Enforced Workspace Customer Data Endpoints --------
  app.get('/api/workspace/data', authenticateSession, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const user = (req as AuthenticatedRequest).authUser!;
    const filtered = filterWorkspaceForUser(workspaceStore, user);
    res.json({
      ok: true,
      role: user.role,
      user: sanitizeRbacUserForClient(user),
      bots: filtered.bots,
      customFolders: filtered.customFolders,
      updatedAt: workspaceStore.updatedAt,
    });
  });

  app.post('/api/workspace/seed', authenticateSession, requireRole('admin'), (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const incomingBots = Array.isArray(body.bots) ? (body.bots as WorkspaceBot[]) : [];
    const incomingFolders = sanitizeStringArray(body.customFolders);

    let addedBots = 0;
    let addedRows = 0;
    for (const ib of incomingBots) {
      if (!ib || !ib.id || typeof ib.name !== 'string') continue;
      if (isBotTombstonedServer(ib)) continue;
      const existingIdx = workspaceStore.bots.findIndex((b) => b.id === ib.id);
      if (existingIdx < 0) {
        const cleanDel = sanitizeDeletedRowIdsServer(ib._deletedRowIds);
        workspaceStore.bots.push({
          ...ib,
          folder: normalizeFolderNameServer(ib.folder),
          columns: Array.isArray(ib.columns) ? ib.columns : [],
          _deletedRowIds: cleanDel,
          rows: stripDeletedRowsServer(Array.isArray(ib.rows) ? ib.rows : [], cleanDel),
        });
        addedBots++;
      } else {
        const cur = workspaceStore.bots[existingIdx];
        const mergedDel = mergeDeletedRowIdsServer(cur._deletedRowIds, ib._deletedRowIds, cur.rows || []);
        cur._deletedRowIds = mergedDel;
        cur.rows = stripDeletedRowsServer(cur.rows || [], mergedDel);
        const existingRowIds = new Set((cur.rows || []).map((r) => r.id));
        const extraRows = stripDeletedRowsServer(ib.rows || [], mergedDel).filter((r) => r && r.id && !existingRowIds.has(r.id));
        if (extraRows.length > 0) {
          cur.rows = [...(cur.rows || []), ...extraRows];
          addedRows += extraRows.length;
        }
      }
    }
    const folderSet = new Set(workspaceStore.customFolders || []);
    for (const f of incomingFolders) folderSet.add(normalizeFolderNameServer(f));
    workspaceStore.customFolders = Array.from(folderSet);
    if (addedBots > 0 || addedRows > 0 || incomingFolders.length > 0) {
      workspaceStore.updatedAt = new Date().toISOString();
      saveWorkspaceStoreToDisk(workspaceStore);
      broadcastWorkspaceUpdate();
    }
    res.json({
      ok: true,
      addedBots,
      addedRows,
      totalBots: workspaceStore.bots.length,
      updatedAt: workspaceStore.updatedAt,
    });
  });

  app.post('/api/workspace/bot', authenticateSession, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = (req as AuthenticatedRequest).authUser!;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const incoming = (body.bot && typeof body.bot === 'object' ? body.bot : body) as WorkspaceBot;
    if (!incoming || !incoming.id || typeof incoming.name !== 'string') {
      res.status(400).json({ ok: false, error: 'Valid table payload with id and name is required.' });
      return;
    }

    const incomingFolder = normalizeFolderNameServer(incoming.folder);
    const existingIdx = workspaceStore.bots.findIndex((b) => b.id === incoming.id);
    const existingBot = existingIdx >= 0 ? workspaceStore.bots[existingIdx] : null;
    const nowIso = new Date().toISOString();

    if (user.role === 'admin') {
      const rawIncomingRows = Array.isArray(incoming.rows) ? incoming.rows : [];
      const mergedDelMap = mergeDeletedRowIdsServer(existingBot?._deletedRowIds, incoming._deletedRowIds, rawIncomingRows);
      const savedBot: WorkspaceBot = {
        ...incoming,
        folder: incomingFolder,
        columns: Array.isArray(incoming.columns) ? incoming.columns : [],
        _deletedRowIds: mergedDelMap,
        rows: stripDeletedRowsServer(rawIncomingRows, mergedDelMap),
        lastEditedBy: user.email || user.username,
        updatedAt: nowIso,
      };
      if (existingIdx >= 0) workspaceStore.bots[existingIdx] = savedBot;
      else workspaceStore.bots.unshift(savedBot);
      if (!workspaceStore.customFolders.some((f) => f.toLowerCase() === incomingFolder.toLowerCase())) {
        workspaceStore.customFolders.push(incomingFolder);
      }
      workspaceStore.updatedAt = nowIso;
      saveWorkspaceStoreToDisk(workspaceStore);
      broadcastWorkspaceUpdate();
      res.json({ ok: true, bot: savedBot, updatedAt: nowIso });
      return;
    }

    if (user.role === 'manager') {
      const canTargetIncoming = isBotInManagerScope({ ...incoming, folder: incomingFolder }, user);
      const canTargetExisting = existingBot ? isBotInManagerScope(existingBot, user) : canTargetIncoming;
      if (!canTargetIncoming || !canTargetExisting) {
        res.status(403).json({ ok: false, code: 'FORBIDDEN_FOLDER', error: 'You do not have permission to edit this folder or table.' });
        return;
      }
      const hasCustomerRestriction = (user.assignedCustomers || []).length > 0;
      const incomingRows = Array.isArray(incoming.rows) ? incoming.rows : [];
      if (hasCustomerRestriction) {
        const effIncoming = getRowEffectiveCustomers({ ...incoming, rows: incomingRows });
        const unauthorizedIncoming = incomingRows.find((r) => !isRowAuthorizedForUser(incoming, r, user, effIncoming.get(r.id) || ''));
        if (unauthorizedIncoming) {
          res.status(403).json({ ok: false, code: 'FORBIDDEN_CUSTOMER', error: 'One or more rows belong to customers not assigned to you.' });
          return;
        }
      }
      const mergedDelMap = mergeDeletedRowIdsServer(existingBot?._deletedRowIds, incoming._deletedRowIds, incomingRows);
      let mergedRows = incomingRows;
      if (existingBot && hasCustomerRestriction) {
        const effExisting = getRowEffectiveCustomers(existingBot);
        const preservedUnassignedRows = (existingBot.rows || []).filter(
          (r) => !isRowAuthorizedForUser(existingBot, r, user, effExisting.get(r.id) || ''),
        );
        const incomingIdSet = new Set(incomingRows.map((r) => r.id));
        mergedRows = [...incomingRows, ...preservedUnassignedRows.filter((r) => !incomingIdSet.has(r.id))];
      }
      mergedRows = stripDeletedRowsServer(mergedRows, mergedDelMap);
      const savedBot: WorkspaceBot = {
        ...incoming,
        folder: incomingFolder,
        telegramToken: existingBot?.telegramToken || '',
        webhookSecret: existingBot?.webhookSecret || '',
        columns: Array.isArray(incoming.columns) ? incoming.columns : existingBot?.columns || [],
        _deletedRowIds: mergedDelMap,
        rows: mergedRows,
        lastEditedBy: user.email || user.username,
        updatedAt: nowIso,
      };
      if (existingIdx >= 0) workspaceStore.bots[existingIdx] = savedBot;
      else workspaceStore.bots.unshift(savedBot);
      workspaceStore.updatedAt = nowIso;
      saveWorkspaceStoreToDisk(workspaceStore);
      broadcastWorkspaceUpdate();
      const filteredOut = filterWorkspaceForUser({ ...workspaceStore, bots: [savedBot] }, user);
      res.json({ ok: true, bot: filteredOut.bots[0] || stripBotSecretsForRole(savedBot, 'manager'), updatedAt: nowIso });
      return;
    }

    // Staff: cannot create tables, cannot alter columns or folder, and can only modify/add rows for their assigned customers
    if (!existingBot) {
      res.status(403).json({ ok: false, code: 'FORBIDDEN_CREATE_TABLE', error: 'Staff users cannot create new tables.' });
      return;
    }
    if (normalizeFolderNameServer(existingBot.folder).toLowerCase() !== incomingFolder.toLowerCase()) {
      res.status(403).json({ ok: false, code: 'FORBIDDEN_MOVE_FOLDER', error: 'Staff users cannot move tables between folders.' });
      return;
    }
    const hasExplicitScope = (user.assignedFolders || []).length > 0 || (user.assignedBotIds || []).length > 0;
    if (hasExplicitScope && !isBotInManagerScope(existingBot, user)) {
      res.status(403).json({ ok: false, code: 'FORBIDDEN_TABLE', error: 'You are not assigned to this table.' });
      return;
    }

    const incomingRows = Array.isArray(incoming.rows) ? incoming.rows : [];
    const effIncoming = getRowEffectiveCustomers({ ...existingBot, rows: incomingRows });
    for (const r of incomingRows) {
      if (!isRowAuthorizedForUser(existingBot, r, user, effIncoming.get(r.id) || '')) {
        res.status(403).json({ ok: false, code: 'FORBIDDEN_CUSTOMER_ROW', error: 'You can only view and manage customers explicitly assigned to you.' });
        return;
      }
    }

    const mergedDelMap = mergeDeletedRowIdsServer(existingBot._deletedRowIds, incoming._deletedRowIds, incomingRows);
    const effExisting = getRowEffectiveCustomers(existingBot);
    const untouchedRows = (existingBot.rows || []).filter(
      (r) => !isRowAuthorizedForUser(existingBot, r, user, effExisting.get(r.id) || ''),
    );
    const incomingIdSet = new Set(incomingRows.map((r) => r.id));
    const mergedRows = stripDeletedRowsServer(
      [...incomingRows, ...untouchedRows.filter((r) => !incomingIdSet.has(r.id))],
      mergedDelMap,
    );

    const savedBot: WorkspaceBot = {
      ...existingBot,
      _deletedRowIds: mergedDelMap,
      rows: mergedRows,
      lastEditedBy: user.email || user.username,
      updatedAt: nowIso,
    };
    workspaceStore.bots[existingIdx] = savedBot;
    workspaceStore.updatedAt = nowIso;
    saveWorkspaceStoreToDisk(workspaceStore);
    broadcastWorkspaceUpdate();

    res.json({
      ok: true,
      bot: stripBotSecretsForRole({ ...savedBot, rows: stripDeletedRowsServer(incomingRows, mergedDelMap) }, 'staff'),
      updatedAt: nowIso,
    });
  });

  app.post('/api/workspace/folder', authenticateSession, requireRole('admin', 'manager'), (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const user = (req as AuthenticatedRequest).authUser!;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const folderName = normalizeFolderNameServer(body.folderName);
    if (!folderName) {
      res.status(400).json({ ok: false, error: 'Folder name required.' });
      return;
    }
    if (user.role === 'manager') {
      const allowed = (user.assignedFolders || []).some((f) => normalizeFolderNameServer(f).toLowerCase() === folderName.toLowerCase());
      if (!allowed) {
        res.status(403).json({ ok: false, error: 'Managers can only manage folders explicitly assigned by Admin.' });
        return;
      }
    }
    if (!workspaceStore.customFolders.some((f) => f.toLowerCase() === folderName.toLowerCase())) {
      workspaceStore.customFolders.push(folderName);
      workspaceStore.updatedAt = new Date().toISOString();
      saveWorkspaceStoreToDisk(workspaceStore);
      broadcastWorkspaceUpdate();
    }
    res.json({ ok: true, folderName, updatedAt: workspaceStore.updatedAt });
  });

  app.delete('/api/workspace/bot/:botId', authenticateSession, requireRole('admin'), (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const botId = String(req.params.botId || '').trim();
    const before = workspaceStore.bots.length;
    workspaceStore.bots = workspaceStore.bots.filter((b) => b.id !== botId);
    if (workspaceStore.bots.length !== before) {
      workspaceStore.updatedAt = new Date().toISOString();
      saveWorkspaceStoreToDisk(workspaceStore);
      broadcastWorkspaceUpdate();
    }
    res.json({ ok: true, deleted: before !== workspaceStore.bots.length });
  });

  app.delete('/api/workspace/folder/:folderName', authenticateSession, requireRole('admin'), (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const folderName = normalizeFolderNameServer(req.params.folderName).toLowerCase();
    workspaceStore.bots = workspaceStore.bots.filter((b) => normalizeFolderNameServer(b.folder).toLowerCase() !== folderName);
    workspaceStore.customFolders = (workspaceStore.customFolders || []).filter((f) => normalizeFolderNameServer(f).toLowerCase() !== folderName);
    workspaceStore.updatedAt = new Date().toISOString();
    saveWorkspaceStoreToDisk(workspaceStore);
    broadcastWorkspaceUpdate();
    res.json({ ok: true });
  });

  // -------- Security State, SSE & Activity Endpoints (Session & Role Enforced) --------
  app.get('/api/security-state', authenticateSession, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    cleanupExpiredServerBlocks();
    const authUser = (req as AuthenticatedRequest).authUser!;
    res.json({ ok: true, state: sanitizeSecurityStateForClient(currentSecurityState, authUser.role) });
  });

  app.post('/api/security-state', authenticateSession, requireRole('admin'), (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const incoming = (req.body && typeof req.body === 'object' ? req.body : {}) as Partial<SharedSecurityState> & {
      force?: boolean;
    };

    const curTs = currentSecurityState.updatedAt ? Date.parse(currentSecurityState.updatedAt) || 0 : 0;
    const incTs = incoming.updatedAt ? Date.parse(incoming.updatedAt) || Date.now() : Date.now();

    if (!incoming.force && curTs > 0 && incTs < curTs) {
      res.json({ ok: true, staleIgnored: true, state: sanitizeSecurityStateForClient(currentSecurityState, 'admin') });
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
      telegramRecipients: Array.isArray(incoming.telegramRecipients)
        ? incoming.telegramRecipients
        : currentSecurityState.telegramRecipients || [],
      folderTelegramRoutes:
        incoming.folderTelegramRoutes && typeof incoming.folderTelegramRoutes === 'object'
          ? incoming.folderTelegramRoutes
          : currentSecurityState.folderTelegramRoutes || {},
      overdueAmharicHeader:
        typeof incoming.overdueAmharicHeader === 'string' && incoming.overdueAmharicHeader.trim()
          ? incoming.overdueAmharicHeader.trim()
          : currentSecurityState.overdueAmharicHeader,
      overdueRedCardHeader:
        typeof incoming.overdueRedCardHeader === 'string' && incoming.overdueRedCardHeader.trim()
          ? incoming.overdueRedCardHeader.trim()
          : (currentSecurityState.overdueRedCardHeader || DEFAULT_SECURITY_STATE.overdueRedCardHeader),
      overdueMinDays:
        typeof incoming.overdueMinDays === 'number' && Number.isFinite(incoming.overdueMinDays)
          ? Math.max(1, Math.min(365, Math.floor(incoming.overdueMinDays)))
          : currentSecurityState.overdueMinDays ?? 10,
      overdueAutoSchedule:
        incoming.overdueAutoSchedule && typeof incoming.overdueAutoSchedule === 'object'
          ? {
              ...(currentSecurityState.overdueAutoSchedule || DEFAULT_SECURITY_STATE.overdueAutoSchedule!),
              ...incoming.overdueAutoSchedule,
              anchorDate:
                typeof incoming.overdueAutoSchedule.anchorDate === 'string'
                  ? incoming.overdueAutoSchedule.anchorDate
                  : (currentSecurityState.overdueAutoSchedule?.anchorDate || ''),
              enabledRoutes:
                incoming.overdueAutoSchedule.enabledRoutes && typeof incoming.overdueAutoSchedule.enabledRoutes === 'object'
                  ? incoming.overdueAutoSchedule.enabledRoutes
                  : (currentSecurityState.overdueAutoSchedule?.enabledRoutes || {}),
              lastRunByKey: {
                ...(currentSecurityState.overdueAutoSchedule?.lastRunByKey || {}),
                ...(incoming.overdueAutoSchedule.lastRunByKey && typeof incoming.overdueAutoSchedule.lastRunByKey === 'object'
                  ? incoming.overdueAutoSchedule.lastRunByKey
                  : {}),
              },
            }
          : (currentSecurityState.overdueAutoSchedule || DEFAULT_SECURITY_STATE.overdueAutoSchedule!),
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
    res.json({ ok: true, state: sanitizeSecurityStateForClient(currentSecurityState, 'admin') });
  });

  app.get('/api/security-events', (req: Request, res: Response) => {
    const ticket = String(req.query.ticket || '').trim();
    const tickRec = ticket ? sseTickets.get(ticket) : undefined;
    if (ticket) sseTickets.delete(ticket);
    if (!tickRec || Date.now() > tickRec.expiresAt) {
      res.status(401).json({ ok: false, error: 'Valid SSE ticket required.' });
      return;
    }
    const rbacUser = rbacStore.users.find((u) => u.id === tickRec.userId);
    if (!rbacUser || !evaluateUserAccess(rbacUser).allowed) {
      res.status(403).json({ ok: false, error: 'Access denied.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    cleanupExpiredServerBlocks();
    sseClients.set(res, {
      userId: rbacUser.id,
      role: rbacUser.role,
      email: rbacUser.email || rbacUser.username || rbacUser.id,
    });
    res.write(`event: security_update\ndata: ${JSON.stringify(sanitizeSecurityStateForClient(currentSecurityState, rbacUser.role))}\n\n`);
    res.write(
      `event: activity_update\ndata: ${JSON.stringify(filterActivityForRole(activityStore, rbacUser.id, rbacUser.role, rbacUser.email || rbacUser.username))}\n\n`,
    );
    res.write(
      `event: onedrive_status\ndata: ${JSON.stringify(sanitizeOneDriveStatusForRole(oneDriveEngine.getPublicStatus(req), rbacUser.role))}\n\n`,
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

  app.get('/api/activity-state', authenticateSession, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    cleanupExpiredServerBlocks();
    const authUser = (req as AuthenticatedRequest).authUser!;
    const blockStatus = getBlockStatusForIdentity({
      actor: authUser.email || authUser.username || authUser.id,
      deviceId: req.query.deviceId,
      telegramId: authUser.telegramId || req.query.telegramId,
      telegramUsername: authUser.telegramUsername || req.query.telegramUsername,
    });
    const scoped = filterActivityForRole(activityStore, authUser.id, authUser.role, authUser.email || authUser.username);
    res.json({
      ok: true,
      users: scoped.users,
      logs: scoped.logs,
      notifications: scoped.notifications,
      unreadCount: scoped.unreadCount,
      notifyConfig: sanitizeNotifyConfigForClient(currentSecurityState.notifyConfig),
      updatedAt: activityStore.updatedAt,
      serverTime: new Date().toISOString(),
      blockStatus,
    });
  });

  app.post('/api/activity/heartbeat', authenticateSession, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    cleanupExpiredServerBlocks();
    const authUser = (req as AuthenticatedRequest).authUser!;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const uaInfo = parseUserAgent(req.headers['user-agent']);
    const ip = extractClientIp(req);
    const actor = authUser.email || authUser.username || authUser.id;
    const deviceId = String(body.deviceId || '').trim();
    const telegramId = authUser.telegramId || String(body.telegramId || '').trim();
    const telegramUsername = authUser.telegramUsername || String(body.telegramUsername || '').trim();
    const telegramFullName = String(body.telegramFullName || authUser.displayName || '').trim();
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
        label: authUser.displayName || actor,
        deviceId,
        deviceLabel: customDeviceLabel || uaInfo.deviceLabel,
        telegramId,
        telegramUsername,
        platform,
        source,
        ip,
        deltaSeconds,
      });
      if (telegramFullName && up && up.user) up.user.telegramFullName = telegramFullName;
      isNew = up.isNew;
      if (appOpened || isNew) {
        const displayActor = authUser.displayName || actor;
        const createdNotif = maybeCreateUserNotification({
          action: 'APP_OPEN',
          actor: displayActor,
          label: authUser.displayName || actor,
          source,
          platform,
          deviceId,
          deviceLabel: customDeviceLabel || uaInfo.deviceLabel,
          telegramId,
          telegramUsername,
          telegramFullName,
          botName: 'Workspace',
          summary: `Opened app at ${String(body.appOpenDisplay || new Date(appOpenTime).toLocaleString('en-US', { hour12: true }))}`,
          timestamp: appOpenTime,
          appOpenTime,
        });
        if (createdNotif) {
          activityStore.logs.unshift({
            id: `log_open_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
            timestamp: appOpenTime,
            actor: actor,
            action: 'AUTH',
            source,
            deviceId,
            deviceLabel: customDeviceLabel || uaInfo.deviceLabel,
            telegramId,
            telegramUsername,
            telegramFullName,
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

    const scoped = filterActivityForRole(activityStore, authUser.id, authUser.role, actor);
    res.json({
      ok: true,
      blockStatus,
      users: scoped.users,
      logs: scoped.logs,
      notifications: scoped.notifications,
      unreadCount: scoped.unreadCount,
      securityState: sanitizeSecurityStateForClient(currentSecurityState, authUser.role),
      serverTime: new Date().toISOString(),
    });
  });

  app.post('/api/activity/log', authenticateSession, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    cleanupExpiredServerBlocks();
    const authUser = (req as AuthenticatedRequest).authUser!;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const uaInfo = parseUserAgent(req.headers['user-agent']);
    const ip = extractClientIp(req);
    const verifiedActor = authUser.email || authUser.username || authUser.id;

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
      const actor = verifiedActor;
      const deviceId = String(e.deviceId || body.deviceId || '').trim();
      const telegramId = authUser.telegramId || String(e.telegramId || body.telegramId || '').trim();
      const telegramUsername = authUser.telegramUsername || String(e.telegramUsername || body.telegramUsername || '').trim();
      const telegramFullName = String(e.telegramFullName || body.telegramFullName || authUser.displayName || '').trim();
      const isTgSource = String(e.source || '').toLowerCase() === 'telegram' || Boolean(telegramId);
      const platform = isTgSource ? 'Telegram' : String(e.platform || body.platform || uaInfo.platform);
      const source = isTgSource ? 'Telegram' : String(e.source || body.source || uaInfo.source);
      const deviceLabel = String(e.deviceLabel || body.deviceLabel || (isTgSource ? 'Telegram App / Bot' : uaInfo.deviceLabel));
      const logId = String(e.id || `log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
      const ts = String(e.timestamp || new Date().toISOString());
      const botId = String(e.botId || '');
      const botName = String(e.botName || 'Workspace');
      const summary = String(e.summary || '');
      const changeReport = sanitizeChangeReport(e.changeReport || body.changeReport);

      const isNewLogEntry = !activityStore.logs.some((l) => l.id === logId);
      if (isNewLogEntry) {
        activityStore.logs.unshift({
          id: logId,
          timestamp: ts,
          actor,
          action,
          source,
          deviceId,
          deviceLabel,
          telegramId,
          telegramUsername,
          telegramFullName,
          platform,
          botId,
          botName,
          summary,
          changeReport,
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
            actor,
            source,
            platform,
            deviceId,
            deviceLabel,
            telegramId,
            telegramUsername,
            telegramFullName,
            botId,
            botName,
            summary: summary || `${notifyAction} in ${botName}`,
            timestamp: ts,
            appOpenTime: notifyAction === 'APP_OPEN' ? ts : undefined,
            changeReport,
          });
        }
      }

      upsertServerTrackedUser({
        actor,
        label: authUser.displayName || actor,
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

    if (changed) {
      if (activityStore.logs.length > 400) activityStore.logs = activityStore.logs.slice(0, 400);
      activityStore.updatedAt = new Date().toISOString();
      saveActivityStoreToDisk(activityStore);
      broadcastActivityUpdate(activityStore);
    }

    const scoped = filterActivityForRole(activityStore, authUser.id, authUser.role, verifiedActor);
    res.json({
      ok: true,
      users: scoped.users,
      logs: scoped.logs,
      notifications: scoped.notifications,
      unreadCount: scoped.unreadCount,
      updatedAt: activityStore.updatedAt,
    });
  });

  app.post('/api/activity/block', authenticateSession, requireRole('admin'), (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const authUser = (req as AuthenticatedRequest).authUser!;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const mode = String(body.mode || 'block').toLowerCase();
    const target = String(body.target || body.actor || '').trim();
    const telegramId = String(body.telegramId || '').trim();
    const telegramUsername = String(body.telegramUsername || '').trim();
    const deviceIds = Array.isArray(body.deviceIds)
      ? body.deviceIds.map((d) => String(d || '').trim()).filter(Boolean)
      : [];
    const byActor = authUser.email || authUser.username || 'Admin';
    const durationMins = Number(body.durationMins) || 0;
    const reason = String(body.reason || 'Blocked & logged out by Admin / Cyber Security. All app data hidden.').trim();
    const nowIso = new Date().toISOString();

    const keysToMatch = Array.from(new Set([target, telegramId, telegramUsername, ...deviceIds].filter(Boolean)));
    if (keysToMatch.length === 0) {
      res.status(400).json({ ok: false, error: 'Missing target user or device identifier' });
      return;
    }

    if (
      mode === 'block' &&
      keysToMatch.some(
        (k) =>
          matchesIdentity(k, authUser.email) ||
          matchesIdentity(k, authUser.username) ||
          matchesIdentity(k, authUser.id),
      )
    ) {
      res.status(400).json({ ok: false, error: 'You cannot block your own active Admin account.' });
      return;
    }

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

    const matchedRbacUsers = rbacStore.users.filter((ru) =>
      Array.from(expandedKeys).some(
        (k) =>
          matchesIdentity(ru.id, k) ||
          matchesIdentity(ru.email, k) ||
          matchesIdentity(ru.username, k) ||
          (ru.telegramId && matchesIdentity(ru.telegramId, k)) ||
          (ru.telegramUsername && matchesIdentity(ru.telegramUsername, k)),
      ),
    );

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
      for (const ru of matchedRbacUsers) {
        if (ru.id !== authUser.id) {
          ru.status = 'blocked';
          ru.blockExpiresAt = expiresAt;
          ru.blockedReason = reason;
          ru.updatedAt = nowIso;
          disconnectUserSessionsAndSse(ru);
        }
      }
      disconnectUserSessionsAndSse(Array.from(expandedKeys));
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
      for (const ru of matchedRbacUsers) {
        ru.status = 'active';
        ru.blockExpiresAt = null;
        ru.blockedReason = '';
        ru.updatedAt = nowIso;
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

    if (matchedRbacUsers.length > 0) {
      rbacStore.updatedAt = nowIso;
      saveRbacStoreToDisk(rbacStore);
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
      state: sanitizeSecurityStateForClient(currentSecurityState, 'admin'),
      users: activityStore.users,
      logs: activityStore.logs.slice(0, 250),
    });
  });

  app.post('/api/activity/clear-logs', authenticateSession, requireRole('admin'), (_req: Request, res: Response) => {
    activityStore.logs = [];
    activityStore.updatedAt = new Date().toISOString();
    saveActivityStoreToDisk(activityStore);
    broadcastActivityUpdate(activityStore);
    res.json({ ok: true });
  });

  app.get('/api/notifications', authenticateSession, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    const authUser = (req as AuthenticatedRequest).authUser!;
    if (authUser.role !== 'admin') {
      res.json({
        ok: true,
        notifications: [],
        unreadCount: 0,
        notifyConfig: sanitizeNotifyConfigForClient(currentSecurityState.notifyConfig),
        updatedAt: activityStore.updatedAt,
      });
      return;
    }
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

  app.post('/api/notifications/config', authenticateSession, requireRole('admin'), (req: Request, res: Response) => {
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
      state: sanitizeSecurityStateForClient(currentSecurityState, 'admin'),
    });
  });

  app.post('/api/notifications/mark-read', authenticateSession, requireRole('admin'), (req: Request, res: Response) => {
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

  app.post('/api/notifications/clear', authenticateSession, requireRole('admin'), (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    activityStore.notifications = [];
    activityStore.updatedAt = new Date().toISOString();
    saveActivityStoreToDisk(activityStore);
    broadcastActivityUpdate(activityStore);
    res.json({ ok: true, unreadCount: 0, notifications: [] });
  });

  app.post('/api/notifications/resolve-telegram', authenticateSession, requireRole('admin'), async (req: Request, res: Response) => {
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

  app.post('/api/notifications/test', authenticateSession, requireRole('admin'), async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const authUser = (req as AuthenticatedRequest).authUser!;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const cfg = normalizeNotifyConfig(currentSecurityState.notifyConfig);
    const actor = authUser.email || authUser.username || 'Admin';
    const nowIso = new Date().toISOString();
    const todayStr = nowIso.slice(0, 10);
    const sampleChangeReport = sanitizeChangeReport(body.changeReport) || {
      action: 'TEST',
      botName: 'Sales & Credit Test',
      customer: 'Sample Customer',
      paid: '5,000 ETB',
      credit: '2,500 ETB',
      date: todayStr,
      summaryText: 'Test Paid / Credit / Date PDF delivery check',
      items: [
        { changeType: 'EDITED', rowLabel: 'Sample Customer', field: 'Paid', before: '2,000', after: '5,000' },
        { changeType: 'EDITED', rowLabel: 'Sample Customer', field: 'Credit', before: '5,500', after: '2,500' },
        { changeType: 'EDITED', rowLabel: 'Sample Customer', field: 'Date', before: '-', after: todayStr },
      ],
    };
    const notif: UserNotificationRecord = enrichNotificationSenderIdentity({
      id: `ntf_test_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: nowIso,
      recipient: cfg.recipientTarget || 'abe6599',
      action: 'TEST',
      actor,
      source: 'Test',
      platform: 'Browser',
      deviceId: String(body.deviceId || ''),
      deviceLabel: String(body.deviceLabel || 'Notification Method Test'),
      telegramId: String(body.telegramId || ''),
      telegramUsername: String(body.telegramUsername || ''),
      telegramFullName: String(body.telegramFullName || ''),
      botId: '',
      botName: 'Workspace',
      summary: `Test notification + PDF delivered to ${cfg.recipientTarget || 'abe6599'}`,
      changeReport: sampleChangeReport,
      read: false,
      telegramSent: false,
    });
    if (!Array.isArray(activityStore.notifications)) activityStore.notifications = [];
    activityStore.notifications.unshift(notif);
    if (activityStore.notifications.length > 200) activityStore.notifications = activityStore.notifications.slice(0, 200);
    activityStore.updatedAt = nowIso;
    saveActivityStoreToDisk(activityStore);
    broadcastUserNotification(notif);
    const tgRes = await deliverNotificationToTelegram(notif);
    notif.telegramSent = tgRes.sent;
    if (tgRes.sent) notif.telegramSentAt = new Date().toISOString();
    if (tgRes.error) notif.telegramError = tgRes.error;
    if (tgRes.pdfSent) {
      notif.pdfSent = true;
      notif.pdfSentAt = new Date().toISOString();
    }
    if (tgRes.pdfError) notif.pdfError = tgRes.pdfError;
    saveActivityStoreToDisk(activityStore);
    broadcastActivityUpdate(activityStore);
    res.json({
      ok: true,
      notification: notif,
      telegramSent: tgRes.sent,
      telegramError: tgRes.error || '',
      pdfSent: Boolean(tgRes.pdfSent),
      pdfError: tgRes.pdfError || '',
      unreadCount: (activityStore.notifications || []).filter((n) => !n.read).length,
    });
  });

  app.post('/api/telegram/discover-users', authenticateSession, requireRole('admin'), async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const cfg = normalizeNotifyConfig(currentSecurityState.notifyConfig);
    const tokenInput = typeof body.telegramBotToken === 'string' ? sanitizeTelegramBotToken(body.telegramBotToken) : '';
    const activeToken = tokenInput || cfg.telegramBotToken || '';
    if (!activeToken) {
      res.status(400).json({ ok: false, error: 'Please connect or enter a valid Telegram Bot Token first.' });
      return;
    }

    try {
      const meRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(activeToken)}/getMe`);
      const meJson = (await meRes.json()) as { ok?: boolean; result?: { username?: string }; description?: string };
      if (!meJson.ok) {
        res.status(400).json({ ok: false, error: meJson.description || 'Telegram getMe failed' });
        return;
      }
      const botUsername = meJson.result?.username ? `@${meJson.result.username}` : '';
      const updRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(activeToken)}/getUpdates?limit=100`);
      const updJson = (await updRes.json()) as {
        ok?: boolean;
        description?: string;
        result?: Array<{
          message?: { from?: { id?: number; username?: string; first_name?: string; last_name?: string }; chat?: { id?: number; username?: string; title?: string; first_name?: string; last_name?: string } };
          edited_message?: { from?: { id?: number; username?: string; first_name?: string; last_name?: string }; chat?: { id?: number; username?: string; title?: string; first_name?: string; last_name?: string } };
        }>;
      };
      if (!updJson.ok || !Array.isArray(updJson.result)) {
        res.status(400).json({ ok: false, error: updJson.description || 'Telegram getUpdates failed', botUsername });
        return;
      }

      const discoveredMap = new Map<string, { chatId: string; username: string; fullName: string; label: string }>();
      for (const u of updJson.result) {
        const msg = u.message || u.edited_message;
        if (!msg) continue;
        const from = msg.from || {};
        const chat = msg.chat || {};
        const cId = chat.id !== undefined ? String(chat.id) : (from.id !== undefined ? String(from.id) : '');
        if (!cId) continue;
        const uNameRaw = String(from.username || chat.username || '').replace(/^@/, '').trim();
        const fullName = `${from.first_name || chat.first_name || ''} ${from.last_name || chat.last_name || ''}`.trim() || String(chat.title || '').trim();
        const label = uNameRaw ? `@${uNameRaw} (${cId})` : (fullName ? `${fullName} (${cId})` : cId);
        discoveredMap.set(cId, {
          chatId: cId,
          username: uNameRaw ? `@${uNameRaw}` : '',
          fullName: fullName || (uNameRaw ? `@${uNameRaw}` : cId),
          label,
        });
      }

      const existingKnown = Array.isArray(currentSecurityState.telegramKnownChats) ? currentSecurityState.telegramKnownChats : [];
      const mergedKnown = [...existingKnown];
      for (const item of discoveredMap.values()) {
        const idx = mergedKnown.findIndex((k) => String(k.chatId) === item.chatId);
        const rec = { chatId: item.chatId, label: item.label, updatedAt: new Date().toISOString() };
        if (idx >= 0) mergedKnown[idx] = rec;
        else mergedKnown.unshift(rec);
      }
      currentSecurityState.telegramKnownChats = mergedKnown.slice(0, 50);
      currentSecurityState.updatedAt = new Date().toISOString();
      saveSecurityStateToDisk(currentSecurityState);
      broadcastSecurityUpdate(currentSecurityState);

      res.json({
        ok: true,
        botUsername,
        checkedUpdatesCount: updJson.result.length,
        discovered: Array.from(discoveredMap.values()),
        knownChats: currentSecurityState.telegramKnownChats,
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Telegram discovery failed' });
    }
  });

  app.post('/api/telegram/send-overdue-report', authenticateSession, requireRole('admin', 'manager'), async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const authUser = (req as AuthenticatedRequest).authUser!;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const folderName = String(body.folderName || 'Selected Folder').trim();
    if (authUser.role === 'manager') {
      const allowed = (authUser.assignedFolders || []).some((f) => normalizeFolderNameServer(f).toLowerCase() === normalizeFolderNameServer(folderName).toLowerCase());
      if (!allowed) {
        res.status(403).json({ ok: false, error: 'You cannot send reports for an unassigned folder.' });
        return;
      }
    }
    const cfg = normalizeNotifyConfig(currentSecurityState.notifyConfig);
    const tokenInput = typeof body.telegramBotToken === 'string' ? sanitizeTelegramBotToken(body.telegramBotToken) : '';
    const activeToken = tokenInput || cfg.telegramBotToken || '';
    if (!activeToken) {
      res.status(400).json({ ok: false, error: 'Telegram Bot Token is not configured yet. Connect your Bot Token first.' });
      return;
    }

    const recipientsRaw = Array.isArray(body.recipients) ? body.recipients : [];
    if (recipientsRaw.length === 0) {
      res.status(400).json({ ok: false, error: 'Select at least one Telegram user recipient.' });
      return;
    }

    const headerText = String(body.headerText || 'ከ 10 ቀን በላይ ከወሰዱ የሆነቸዉ የልከፈሉ ሰም ዝርዝር በዚ ሰምንት መዝገት አለበቸዉ').trim();
    const messageText = String(body.messageText || '').trim();
    const htmlDocument = typeof body.htmlDocument === 'string' ? body.htmlDocument : '';
    const htmlFilename = String(body.htmlFilename || `overdue_${Date.now()}.html`).replace(/[^a-zA-Z0-9_.-]+/g, '_');
    const imagesRaw = Array.isArray(body.imagesBase64) ? body.imagesBase64 : [];
    const wantPhoto = body.sendPhoto !== false && imagesRaw.length > 0;
    const wantMessage = body.sendMessage !== false && Boolean(messageText);
    const wantDocument = body.sendDocument !== false && Boolean(htmlDocument);
    const actor = authUser.email || authUser.username || 'Admin';

    const splitTelegramChunks = (text: string, limit = 3900): string[] => {
      if (text.length <= limit) return [text];
      const out: string[] = [];
      let remaining = text;
      while (remaining.length > limit) {
        let cut = remaining.lastIndexOf('\n', limit);
        if (cut < Math.floor(limit * 0.4)) cut = limit;
        out.push(remaining.slice(0, cut));
        remaining = remaining.slice(cut).replace(/^\n+/, '');
      }
      if (remaining) out.push(remaining);
      return out;
    };

    const results: Array<{
      id: string;
      name: string;
      target: string;
      chatId: string;
      ok: boolean;
      photoSent: boolean;
      messageSent: boolean;
      documentSent: boolean;
      error?: string;
    }> = [];

    for (const rObj of recipientsRaw.slice(0, 30)) {
      const rec = (rObj && typeof rObj === 'object' ? rObj : {}) as Record<string, unknown>;
      const rId = String(rec.id || '');
      const rName = String(rec.name || rec.telegramUsername || rec.chatId || 'User').trim();
      const rUsername = String(rec.telegramUsername || '').trim();
      let chatId = String(rec.chatId || '').trim();
      const lookupTarget = rUsername || rName;

      if (!chatId || !/^-?\d+$/.test(chatId)) {
        chatId = resolveKnownChatIdForRecipient(lookupTarget);
        if (!chatId && lookupTarget) {
          const resolved = await resolveTelegramChatIdViaUpdates(activeToken, lookupTarget);
          if (resolved.foundChatId) {
            chatId = resolved.foundChatId;
            saveSecurityStateToDisk(currentSecurityState);
          }
        }
      }

      if (!chatId) {
        results.push({
          id: rId,
          name: rName,
          target: lookupTarget,
          chatId: '',
          ok: false,
          photoSent: false,
          messageSent: false,
          documentSent: false,
          error: `Chat ID not linked for ${lookupTarget}. Ask them to send /start to your Telegram bot once, or enter their numeric Chat ID.`,
        });
        continue;
      }

      let photoSent = false;
      let messageSent = false;
      let documentSent = false;
      const errs: string[] = [];

      if (wantPhoto) {
        for (let pi = 0; pi < imagesRaw.length; pi++) {
          const imgItem = (imagesRaw[pi] && typeof imagesRaw[pi] === 'object' ? imagesRaw[pi] : {}) as Record<string, unknown>;
          const b64Raw = String(imgItem.base64 || '').replace(/^data:image\/\w+;base64,/, '').trim();
          if (!b64Raw) continue;
          try {
            const imgBuf = Buffer.from(b64Raw, 'base64');
            const imgName = String(imgItem.filename || `overdue_table_${pi + 1}.png`).replace(/[^a-zA-Z0-9_.-]+/g, '_');
            const captionText = String(imgItem.caption || `${headerText}\nFolder: ${folderName}${imagesRaw.length > 1 ? ` (Page ${pi + 1}/${imagesRaw.length})` : ''}`).slice(0, 1000);
            const form = new FormData();
            form.append('chat_id', chatId);
            form.append('photo', new Blob([new Uint8Array(imgBuf)], { type: 'image/png' }), imgName);
            form.append('caption', captionText);
            const pRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(activeToken)}/sendPhoto`, {
              method: 'POST',
              body: form,
            });
            const pJson = (await pRes.json()) as { ok?: boolean; description?: string };
            if (pJson.ok) {
              photoSent = true;
            } else {
              errs.push(`Photo: ${pJson.description || 'sendPhoto failed'}`);
            }
          } catch (errPhoto) {
            errs.push(`Photo: ${errPhoto instanceof Error ? errPhoto.message : 'sendPhoto error'}`);
          }
        }
      }

      if (wantMessage) {
        const chunks = splitTelegramChunks(messageText);
        for (const chunk of chunks) {
          try {
            const mRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(activeToken)}/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: chatId,
                text: chunk,
              }),
            });
            const mJson = (await mRes.json()) as { ok?: boolean; description?: string };
            if (mJson.ok) {
              messageSent = true;
            } else {
              errs.push(`Message: ${mJson.description || 'sendMessage failed'}`);
            }
          } catch (errMsg) {
            errs.push(`Message: ${errMsg instanceof Error ? errMsg.message : 'sendMessage error'}`);
          }
        }
      }

      if (wantDocument) {
        try {
          const docBuf = Buffer.from(htmlDocument, 'utf8');
          const form = new FormData();
          form.append('chat_id', chatId);
          form.append('document', new Blob([new Uint8Array(docBuf)], { type: 'text/html; charset=utf-8' }), htmlFilename);
          form.append('caption', `${headerText} · ${folderName}`.slice(0, 900));
          const dRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(activeToken)}/sendDocument`, {
            method: 'POST',
            body: form,
          });
          const dJson = (await dRes.json()) as { ok?: boolean; description?: string };
          if (dJson.ok) {
            documentSent = true;
          } else {
            errs.push(`Document: ${dJson.description || 'sendDocument failed'}`);
          }
        } catch (errDoc) {
          errs.push(`Document: ${errDoc instanceof Error ? errDoc.message : 'sendDocument error'}`);
        }
      }

      results.push({
        id: rId,
        name: rName,
        target: lookupTarget,
        chatId,
        ok: photoSent || messageSent || documentSent,
        photoSent,
        messageSent,
        documentSent,
        error: errs.length > 0 ? errs.join(' | ') : undefined,
      });
    }

    const sentCount = results.filter((r) => r.ok).length;
    if (sentCount > 0) {
      const nowIso = new Date().toISOString();
      if (!Array.isArray(activityStore.logs)) activityStore.logs = [];
      activityStore.logs.unshift({
        id: `log_overdue_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: nowIso,
        actor,
        action: 'TRANSMIT',
        source: authUser.role === 'admin' ? 'Admin' : 'Manager',
        botName: folderName,
        summary: `Sent >${body.minDays || 10}d overdue table (${folderName}) to ${sentCount} Telegram user(s): ${results.filter((r) => r.ok).map((r) => r.target || r.name).join(', ')}`,
      });
      if (activityStore.logs.length > 500) activityStore.logs = activityStore.logs.slice(0, 500);
      activityStore.updatedAt = nowIso;
      saveActivityStoreToDisk(activityStore);
      broadcastActivityUpdate(activityStore);
    }

    res.json({
      ok: sentCount > 0,
      sentCount,
      totalRecipients: results.length,
      results,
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

  app.post('/api/tts', authenticateSession, async (req: Request, res: Response) => {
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

    app.use((req: Request, res: Response, next) => {
      if (
        process.env.DISABLE_HMR === 'true' &&
        (req.path === '/@vite/client' || req.path === '/Hiriyaplc.bots/@vite/client')
      ) {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.end(
          [
            'export class ErrorOverlay {}',
            'export function createHotContext() {',
            '  return { data: {}, accept() {}, acceptExports() {}, dispose() {}, prune() {}, decline() {}, invalidate() {}, on() {}, off() {}, send() {} };',
            '}',
            'export function injectQuery(url) { return url; }',
            'export function updateStyle(id, content) {',
            '  if (typeof document === "undefined") return;',
            '  let s = document.querySelector(`style[data-vite-dev-id="${id}"]`);',
            '  if (!s) { s = document.createElement("style"); s.setAttribute("data-vite-dev-id", id); document.head.appendChild(s); }',
            '  s.textContent = content;',
            '}',
            'export function removeStyle(id) {',
            '  if (typeof document === "undefined") return;',
            '  const s = document.querySelector(`style[data-vite-dev-id="${id}"]`);',
            '  if (s) s.remove();',
            '}',
          ].join('\n'),
        );
        return;
      }
      if (req.path.endsWith('sw.js') || req.path.endsWith('dev-sw.js')) {
        res.setHeader('Service-Worker-Allowed', '/');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      } else if (req.path.endsWith('manifest.webmanifest')) {
        res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
      }
      if (viteMiddleware) {
        if (req.path === '/sw.js' || req.path === '/dev-sw.js' || req.path === '/Hiriyaplc.bots/sw.js') {
          req.url = '/Hiriyaplc.bots/dev-sw.js?dev-sw';
        } else if (req.path === '/manifest.webmanifest') {
          req.url = '/Hiriyaplc.bots/manifest.webmanifest';
        }
      }
      next();
    });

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

    const httpServer = app.listen(PORT, '0.0.0.0', () => {
      console.log(`TableBot server listening on http://0.0.0.0:${PORT}`);
    });

    import('vite')
      .then(({ createServer: createViteServer }) =>
        createViteServer({
          server: {
            middlewareMode: true,
            hmr: process.env.DISABLE_HMR === 'true' ? false : { server: httpServer },
          },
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
    app.use((req: Request, res: Response, next) => {
      if (req.path.endsWith('sw.js')) {
        res.setHeader('Service-Worker-Allowed', '/');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      } else if (req.path.endsWith('manifest.webmanifest')) {
        res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
      }
      next();
    });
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
