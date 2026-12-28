/// <reference types="node" />
import crypto from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import { GoogleGenAI } from '@google/genai';
import {
  DEFAULT_MICROSOFT_CLIENT_ID,
  DEFAULT_MICROSOFT_TENANT,
  MICROSOFT_SCOPES,
  SESSION_COOKIE_NAME,
  SESSION_TTL_MS,
  STATE_COOKIE_NAME,
  clearAllOAuthSessions,
  consumeOAuthState,
  createOAuthState,
  createPkcePair,
  deleteOAuthSession,
  deletePendingDeviceCode,
  encodeGraphPath,
  getAppUrl,
  getExpectedOrigin,
  getOAuthSession,
  getPendingDeviceCode,
  getRedirectUri,
  getWorkspacePrimarySessionId,
  isAllowedRequestOrigin,
  isLongLivedOneDriveSource,
  renderOAuthCallbackHtml,
  sanitizeMicrosoftClientId,
  sanitizeMicrosoftTenant,
  sanitizeOneDrivePath,
  sanitizeOneDriveSegment,
  saveOAuthSession,
  savePendingDeviceCode,
  touchOAuthSession,
  type OAuthAccountProfile,
  type OAuthSessionEntry,
} from './server/oauthHelpers.ts';
import { registerAdminAiRoutes } from './server/adminAi.ts';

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
  rowId?: string;
  colId?: string;
  timestamp?: string;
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

interface UserTablePermissions {
  addFile: boolean;
  insertData: boolean;
  addRows: boolean;
  addColumns: boolean;
  editRow: boolean;
  deleteRow: boolean;
  statementShow: boolean;
  reportShow: boolean;
}

interface UserAccessRule {
  id: string;
  label: string;
  telegramId: string;
  telegramUsername: string;
  displayName: string;
  aliases: string[];
  role: 'admin' | 'user';
  allowedFolders: string[];
  allowedTables: string[];
  allowedBotIds: string[];
  permissions: UserTablePermissions;
  createdAt?: string;
  ruleSetAt?: string;
  updatedAt?: string;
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
  userAccessRules?: UserAccessRule[];
  telegramKnownChats: KnownTelegramChat[];
  telegramRecipients?: TelegramRecipientEntry[];
  folderTelegramRoutes?: Record<string, string[]>;
  tableRoutingRules?: unknown[];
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

interface HomepageTableReceipt {
  id: string;
  name: string;
  folder: string;
  seenAt: string;
}

interface UserHomepageReceipt {
  key: string;
  ruleId?: string;
  ruleLabel?: string;
  ruleUpdatedAt?: string;
  actor: string;
  label?: string;
  telegramId?: string;
  telegramUsername?: string;
  telegramFullName?: string;
  deviceId?: string;
  deviceLabel?: string;
  platform?: string;
  source?: string;
  seenAt: string;
  folders: string[];
  tables: HomepageTableReceipt[];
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
  ruleId?: string;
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
  lastOpenedAt?: string;
  lastOpenedBotId?: string;
  lastOpenedBotName?: string;
  lastChangedAt?: string;
  lastChangedBotId?: string;
  lastChangedBotName?: string;
  lastChangeAction?: string;
  lastChangeSummary?: string;
  homepageSeenAt?: string;
  homepageRuleId?: string;
  homepageRuleUpdatedAt?: string;
  homepageFolders?: string[];
  homepageTables?: HomepageTableReceipt[];
  cloudConnected?: boolean;
  cloudLoggedIn?: boolean;
  cloudUserId?: string;
  cloudEmail?: string;
  lastCloudSyncAt?: string;
  lastInsertAt?: string;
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
  ruleId?: string;
  botId?: string;
  botName?: string;
  summary: string;
  changeReport?: NotificationChangeReport;
}

interface ActivityStore {
  users: TrackedUserRecord[];
  logs: ActivityLogRecord[];
  notifications: UserNotificationRecord[];
  homepageReceipts?: Record<string, UserHomepageReceipt>;
  updatedAt: string;
}

const STATE_FILE = path.resolve(process.cwd(), '.tablebot-security.json');
const ACTIVITY_FILE = path.resolve(process.cwd(), '.tablebot-activity.json');
const HISTORY_META_FILE = path.resolve(process.cwd(), '.tablebot-history-meta.json');
const HISTORY_SNAPS_DIR = path.resolve(process.cwd(), '.tablebot-history-snaps');

interface FileHistoryMetaRecord {
  id: string;
  botId: string;
  botName: string;
  folder: string;
  changeType: string;
  timestamp: string;
  actor: string;
  rowCount: number;
  colCount: number;
  hash?: string;
  diffSummary: string;
  diffDetails?: unknown;
  hasSnapshot?: boolean;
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
  const envPort = Number(process.env.PORT);
  const nginxPort = Number(process.env.NGINX_PORT);
  const defaultAppPort = Number(process.env.DEFAULT_APP_PORT);
  const fallbackPort =
    Number.isFinite(defaultAppPort) && defaultAppPort > 0 && defaultAppPort <= 65535
      ? defaultAppPort
      : 3000;
  if (Number.isFinite(envPort) && envPort > 0 && envPort <= 65535) {
    if (Number.isFinite(nginxPort) && nginxPort > 0 && nginxPort === envPort) {
      return fallbackPort;
    }
    return envPort;
  }
  return fallbackPort;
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

function createDefaultUserAccessRules(): UserAccessRule[] {
  return [
    {
      id: 'rule_sisayi',
      label: 'Sisayi',
      telegramId: '',
      telegramUsername: '@sisayi',
      displayName: 'sisayi',
      aliases: ['sisayi', 'sisai', 'sisayi sale', 'ሲሳይ'],
      role: 'user',
      allowedFolders: ['Sisayisale'],
      allowedTables: [],
      allowedBotIds: [],
      permissions: {
        addFile: true,
        insertData: true,
        addRows: true,
        addColumns: true,
        editRow: true,
        deleteRow: true,
        statementShow: true,
        reportShow: true,
      },
    },
    {
      id: 'rule_shamse',
      label: 'Shamse / Shemse',
      telegramId: '',
      telegramUsername: '@shamse',
      displayName: 'shamse',
      aliases: ['shamse', 'shemse', 'shmse', 'smse', '@shemse', 'ሸምሴ', 'ሽምሴ'],
      role: 'user',
      allowedFolders: ['shmsesale'],
      allowedTables: [],
      allowedBotIds: [],
      permissions: {
        addFile: true,
        insertData: true,
        addRows: true,
        addColumns: true,
        editRow: true,
        deleteRow: true,
        statementShow: true,
        reportShow: true,
      },
    },
  ];
}

function normalizeStringList(raw: unknown, maxLen = 120): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const clean = String(item === undefined || item === null ? '' : item).trim().slice(0, maxLen);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function normalizeUserAccessRule(raw: unknown, idx: number): UserAccessRule | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Record<string, unknown>;
  const permsSrc = src.permissions && typeof src.permissions === 'object'
    ? (src.permissions as Record<string, unknown>)
    : {};
  const idClean = String(src.id || '').trim().slice(0, 80) || `rule_${Date.now()}_${idx}`;
  const labelClean = String(src.label || src.displayName || src.telegramUsername || src.telegramId || 'User Rule').trim().slice(0, 120);
  const tgUsernameRaw = String(src.telegramUsername || '').trim().slice(0, 80);
  const tgUsername = tgUsernameRaw
    ? (tgUsernameRaw.startsWith('@') ? tgUsernameRaw : '@' + tgUsernameRaw)
    : '';
  return {
    id: idClean,
    label: labelClean || 'User Rule',
    telegramId: String(src.telegramId || '').trim().replace(/[^0-9-]/g, '').slice(0, 40),
    telegramUsername: tgUsername,
    displayName: String(src.displayName || '').trim().slice(0, 120),
    aliases: normalizeStringList(src.aliases, 100),
    role: src.role === 'admin' ? 'admin' : 'user',
    allowedFolders: normalizeStringList(src.allowedFolders, 300),
    allowedTables: normalizeStringList(src.allowedTables, 300),
    allowedBotIds: normalizeStringList(src.allowedBotIds, 300),
    permissions: {
      addFile: permsSrc.addFile !== false,
      insertData: permsSrc.insertData !== false,
      addRows: permsSrc.addRows !== false,
      addColumns: permsSrc.addColumns !== false,
      editRow: permsSrc.editRow !== false,
      deleteRow: permsSrc.deleteRow !== false,
      statementShow: permsSrc.statementShow !== false,
      reportShow: permsSrc.reportShow !== false,
    },
    createdAt: typeof src.createdAt === 'string' && src.createdAt
      ? src.createdAt.slice(0, 64)
      : (typeof src.ruleSetAt === 'string' && src.ruleSetAt
          ? src.ruleSetAt.slice(0, 64)
          : (typeof src.updatedAt === 'string' && src.updatedAt ? src.updatedAt.slice(0, 64) : undefined)),
    ruleSetAt: typeof src.ruleSetAt === 'string' && src.ruleSetAt
      ? src.ruleSetAt.slice(0, 64)
      : (typeof src.updatedAt === 'string' && src.updatedAt ? src.updatedAt.slice(0, 64) : undefined),
    updatedAt: typeof src.updatedAt === 'string' && src.updatedAt
      ? src.updatedAt.slice(0, 64)
      : (typeof src.ruleSetAt === 'string' && src.ruleSetAt ? src.ruleSetAt.slice(0, 64) : undefined),
  };
}

function normalizeUserAccessRules(raw: unknown, fallback?: UserAccessRule[]): UserAccessRule[] {
  if (!Array.isArray(raw)) {
    return Array.isArray(fallback) ? fallback : createDefaultUserAccessRules();
  }
  const out: UserAccessRule[] = [];
  const seen = new Set<string>();
  raw.forEach((item, idx) => {
    const norm = normalizeUserAccessRule(item, idx);
    if (!norm) return;
    if (seen.has(norm.id)) return;
    seen.add(norm.id);
    out.push(norm);
  });
  return out;
}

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
  userAccessRules: createDefaultUserAccessRules(),
  telegramKnownChats: [],
  telegramRecipients: [],
  folderTelegramRoutes: {},
  tableRoutingRules: [],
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
    homepageReceipts: {},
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
          userAccessRules: normalizeUserAccessRules(parsed.userAccessRules),
          telegramKnownChats: Array.isArray(parsed.telegramKnownChats) ? parsed.telegramKnownChats : [],
          telegramRecipients: Array.isArray(parsed.telegramRecipients) ? parsed.telegramRecipients : [],
          folderTelegramRoutes: parsed.folderTelegramRoutes && typeof parsed.folderTelegramRoutes === 'object' ? parsed.folderTelegramRoutes : {},
          tableRoutingRules: Array.isArray(parsed.tableRoutingRules) ? parsed.tableRoutingRules : [],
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
  return {
    ...DEFAULT_SECURITY_STATE,
    userAccessRules: createDefaultUserAccessRules(),
    notifyConfig: normalizeNotifyConfig(undefined),
  };
}

function loadPersistedActivityStore(): ActivityStore {
  try {
    if (fs.existsSync(ACTIVITY_FILE)) {
      const raw = fs.readFileSync(ACTIVITY_FILE, 'utf8');
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<ActivityStore>;
        const defaults = createDefaultActivityStore();
        const users = Array.isArray(parsed.users) && parsed.users.length > 0 ? parsed.users : defaults.users;
        const logs = Array.isArray(parsed.logs) ? parsed.logs : [];
        const notifications = Array.isArray(parsed.notifications) ? parsed.notifications.slice(0, 200) : [];
        const homepageReceipts = parsed.homepageReceipts && typeof parsed.homepageReceipts === 'object'
          ? (parsed.homepageReceipts as Record<string, UserHomepageReceipt>)
          : {};
        return {
          users,
          logs,
          notifications,
          homepageReceipts,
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

function sanitizeHistorySnapId(raw: unknown): string {
  const s = String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 120);
  return s;
}

function loadFileHistoryMeta(): FileHistoryMetaRecord[] {
  try {
    if (fs.existsSync(HISTORY_META_FILE)) {
      const raw = fs.readFileSync(HISTORY_META_FILE, 'utf8');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return parsed.filter((x) => x && typeof x.id === 'string' && typeof x.botId === 'string');
        }
      }
    }
  } catch (err) {
    console.error('Failed to load file history meta:', err);
  }
  return [];
}

const MAX_HISTORY_AGE_DAYS = 300;
const MAX_HISTORY_AGE_MS = MAX_HISTORY_AGE_DAYS * 86400000;

let fileHistoryMetaStore: FileHistoryMetaRecord[] = loadFileHistoryMeta();

function saveFileHistoryMetaToDisk(list: FileHistoryMetaRecord[]): void {
  try {
    const tmpFile = `${HISTORY_META_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(list), 'utf8');
    fs.renameSync(tmpFile, HISTORY_META_FILE);
  } catch {
    try {
      fs.writeFileSync(HISTORY_META_FILE, JSON.stringify(list), 'utf8');
    } catch (innerErr) {
      console.error('Failed to persist file history meta:', innerErr);
    }
  }
}

function writeHistorySnapshotFile(snapId: string, snapshot: unknown): boolean {
  const safeId = sanitizeHistorySnapId(snapId);
  if (!safeId || !snapshot || typeof snapshot !== 'object') return false;
  try {
    if (!fs.existsSync(HISTORY_SNAPS_DIR)) {
      fs.mkdirSync(HISTORY_SNAPS_DIR, { recursive: true });
    }
    const targetPath = path.join(HISTORY_SNAPS_DIR, `${safeId}.json`);
    const tmpPath = `${targetPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(snapshot), 'utf8');
    fs.renameSync(tmpPath, targetPath);
    return true;
  } catch (err) {
    console.error('Failed to write history snapshot file:', err);
    return false;
  }
}

function readHistorySnapshotFile(snapId: string): unknown | null {
  const safeId = sanitizeHistorySnapId(snapId);
  if (!safeId) return null;
  try {
    const targetPath = path.join(HISTORY_SNAPS_DIR, `${safeId}.json`);
    if (!fs.existsSync(targetPath)) return null;
    const raw = fs.readFileSync(targetPath, 'utf8');
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function getServerHistoryDayKey(tsStr: string): string {
  const d = new Date(tsStr || '');
  if (Number.isNaN(d.getTime())) return 'unknown';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function isProtectedServerHistoryCheckpoint(rec: FileHistoryMetaRecord): boolean {
  const ct = String(rec.changeType || '').toUpperCase();
  return ct === 'DELETED' || ct === 'DELETED_DATA' || ct === 'MISSING_DATA' ||
    ct === 'FOLDER_DELETED' || ct === 'BACKUP' || ct === 'RESTORED' ||
    ct === 'IMPORT_EXCEL' || ct === 'REPLACED_EXCEL' || ct === 'CREATED';
}

function pruneFileHistoryMetaAndDisk(): void {
  const maxPerBot = 3000;
  const maxGlobal = 30000;
  const cutoffMs = Date.now() - MAX_HISTORY_AGE_MS;
  fileHistoryMetaStore.sort((a, b) => (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0));

  const byBot = new Map<string, FileHistoryMetaRecord[]>();
  const botOrder: string[] = [];
  const removedIds: string[] = [];

  for (const rec of fileHistoryMetaStore) {
    if (!rec || !rec.id) continue;
    const tsMs = Date.parse(rec.timestamp) || 0;
    if (tsMs > 0 && tsMs < cutoffMs) {
      removedIds.push(rec.id);
      continue;
    }
    const bid = String(rec.botId || '');
    if (!byBot.has(bid)) {
      byBot.set(bid, []);
      botOrder.push(bid);
    }
    byBot.get(bid)!.push(rec);
  }

  const selectedIds = new Set<string>();
  const perBotKept = new Map<string, FileHistoryMetaRecord[]>();
  const perBotBudget = botOrder.length > 0 ? Math.max(350, Math.min(maxPerBot, Math.floor(maxGlobal / botOrder.length))) : maxPerBot;

  for (const bid of botOrder) {
    const list = byBot.get(bid) || [];
    const daySeen = new Set<string>();
    const bKept: FileHistoryMetaRecord[] = [];
    const overflow: FileHistoryMetaRecord[] = [];
    for (const rec of list) {
      const dk = getServerHistoryDayKey(rec.timestamp);
      const isDayFirst = !daySeen.has(dk);
      if (isDayFirst) daySeen.add(dk);
      if (isDayFirst || isProtectedServerHistoryCheckpoint(rec) || bKept.length < 120) {
        if (bKept.length < maxPerBot) {
          bKept.push(rec);
          selectedIds.add(rec.id);
        }
      } else {
        overflow.push(rec);
      }
    }
    for (const rec of overflow) {
      if (bKept.length >= perBotBudget) break;
      bKept.push(rec);
      selectedIds.add(rec.id);
    }
    perBotKept.set(bid, bKept);
  }

  let totalCount = 0;
  for (const list of perBotKept.values()) totalCount += list.length;
  if (totalCount < maxGlobal) {
    const extraPools = new Map<string, FileHistoryMetaRecord[]>();
    const extraCursors = new Map<string, number>();
    for (const bid of botOrder) {
      const list = byBot.get(bid) || [];
      extraPools.set(bid, list.filter((r) => !selectedIds.has(r.id)));
      extraCursors.set(bid, 0);
    }
    let addedAny = true;
    while (totalCount < maxGlobal && addedAny) {
      addedAny = false;
      for (const bid of botOrder) {
        if (totalCount >= maxGlobal) break;
        const bKept = perBotKept.get(bid)!;
        if (bKept.length >= maxPerBot) continue;
        const pool = extraPools.get(bid)!;
        const cur = extraCursors.get(bid) || 0;
        if (cur < pool.length) {
          const rec = pool[cur];
          extraCursors.set(bid, cur + 1);
          bKept.push(rec);
          selectedIds.add(rec.id);
          totalCount++;
          addedAny = true;
        }
      }
    }
  }

  const kept: FileHistoryMetaRecord[] = [];
  for (const bid of botOrder) {
    for (const rec of perBotKept.get(bid) || []) kept.push(rec);
  }
  for (const rec of fileHistoryMetaStore) {
    if (rec && rec.id && !selectedIds.has(rec.id)) removedIds.push(rec.id);
  }
  kept.sort((a, b) => (Date.parse(b.timestamp) || 0) - (Date.parse(a.timestamp) || 0));
  fileHistoryMetaStore = kept;

  for (const rid of removedIds) {
    const safeId = sanitizeHistorySnapId(rid);
    if (!safeId) continue;
    try {
      const p = path.join(HISTORY_SNAPS_DIR, `${safeId}.json`);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch {}
  }
}

pruneFileHistoryMetaAndDisk();

function pruneActivityLogs300Days(): void {
  if (!Array.isArray(activityStore.logs)) {
    activityStore.logs = [];
    return;
  }
  const cutoffMs = Date.now() - MAX_HISTORY_AGE_MS;
  const maxLogs = 8000;
  const kept: ActivityLogRecord[] = [];
  for (const entry of activityStore.logs) {
    if (!entry) continue;
    const tsMs = entry.timestamp ? Date.parse(entry.timestamp) || 0 : 0;
    if (tsMs > 0 && tsMs < cutoffMs) continue;
    kept.push(entry);
    if (kept.length >= maxLogs) break;
  }
  activityStore.logs = kept;
}

pruneActivityLogs300Days();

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
    logs: store.logs.slice(0, 1000),
    notifications: (store.notifications || []).slice(0, 200),
    homepageReceipts: store.homepageReceipts || {},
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
  if (!cleanTok) return { foundChatId: '', botUsername: '', checkedUpdatesCount: 0, error: 'Invalid Telegram Bot Token format. Expected digits:letters from @BotFather.' };
  const rawTarget = String(recipientTarget || '').trim();
  const directNumeric = /^-?\d+$/.test(rawTarget) ? rawTarget : '';
  const cleanTarget = normalizeHandleKey(rawTarget);
  let botUsername = '';
  try {
    const meRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(cleanTok)}/getMe`);
    const meText = await meRes.text();
    let meJson: { ok?: boolean; result?: { username?: string }; description?: string } = {};
    try { meJson = JSON.parse(meText); } catch { meJson = {}; }
    if (!meJson.ok) {
      return { foundChatId: '', botUsername: '', checkedUpdatesCount: 0, error: meJson.description || `Telegram getMe failed (HTTP ${meRes.status})` };
    }
    botUsername = meJson.result?.username ? `@${meJson.result.username}` : '';
  } catch (err) {
    return { foundChatId: '', botUsername: '', checkedUpdatesCount: 0, error: err instanceof Error ? err.message : 'Network error contacting Telegram' };
  }

  if (directNumeric) {
    return { foundChatId: directNumeric, botUsername, checkedUpdatesCount: 0 };
  }

  try {
    const updRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(cleanTok)}/getUpdates?limit=100`);
    const updText = await updRes.text();
    let updJson: {
      ok?: boolean;
      error_code?: number;
      description?: string;
      result?: Array<{
        message?: { from?: { id?: number; username?: string; first_name?: string; last_name?: string }; chat?: { id?: number; username?: string; title?: string; first_name?: string; last_name?: string } };
        edited_message?: { from?: { id?: number; username?: string; first_name?: string; last_name?: string }; chat?: { id?: number; username?: string; title?: string; first_name?: string; last_name?: string } };
        channel_post?: { from?: { id?: number; username?: string; first_name?: string; last_name?: string }; chat?: { id?: number; username?: string; title?: string; first_name?: string; last_name?: string } };
        edited_channel_post?: { from?: { id?: number; username?: string; first_name?: string; last_name?: string }; chat?: { id?: number; username?: string; title?: string; first_name?: string; last_name?: string } };
        callback_query?: { from?: { id?: number; username?: string; first_name?: string; last_name?: string }; message?: { chat?: { id?: number; username?: string; title?: string; first_name?: string; last_name?: string } } };
        my_chat_member?: { from?: { id?: number; username?: string; first_name?: string; last_name?: string }; chat?: { id?: number; username?: string; title?: string; first_name?: string; last_name?: string } };
        chat_member?: { from?: { id?: number; username?: string; first_name?: string; last_name?: string }; chat?: { id?: number; username?: string; title?: string; first_name?: string; last_name?: string } };
      }>;
    } = {};
    try { updJson = JSON.parse(updText); } catch { updJson = {}; }
    if (!updJson.ok || !Array.isArray(updJson.result)) {
      const desc = String(updJson.description || `Telegram getUpdates failed (HTTP ${updRes.status})`);
      const isWebhook = updJson.error_code === 409 || /webhook/i.test(desc);
      return {
        foundChatId: '',
        botUsername,
        checkedUpdatesCount: 0,
        error: isWebhook
          ? `A Telegram webhook is active on ${botUsername || 'this bot'}, so Auto-Find cannot read getUpdates. Paste the numeric Telegram Chat ID manually (find it via @userinfobot), or remove the webhook first.`
          : desc,
      };
    }
    let foundChatId = '';
    let addedKnown = false;
    for (let i = updJson.result.length - 1; i >= 0; i--) {
      const u = updJson.result[i];
      const msg = u.message || u.edited_message || u.channel_post || u.edited_channel_post || u.my_chat_member || u.chat_member;
      const from = (u.callback_query && u.callback_query.from) || (msg && msg.from) || {};
      const chat = (u.callback_query && u.callback_query.message && u.callback_query.message.chat) || (msg && msg.chat) || {};
      const cId = chat.id !== undefined ? String(chat.id) : (from.id !== undefined ? String(from.id) : '');
      const uName = normalizeHandleKey(from.username || chat.username);
      const chatTitle = normalizeHandleKey(chat.title);
      const fName = normalizeHandleKey(from.first_name || chat.first_name);
      const fullName = normalizeHandleKey(`${from.first_name || chat.first_name || ''} ${from.last_name || chat.last_name || ''}`);
      if (cId) {
        const exists = (currentSecurityState.telegramKnownChats || []).some((k) => String(k.chatId) === cId);
        if (!exists) {
          currentSecurityState.telegramKnownChats = [
            {
              chatId: cId,
              label: uName ? `@${uName} (${cId})` : (chat.title ? `${chat.title} (${cId})` : cId),
              updatedAt: new Date().toISOString(),
            },
            ...(currentSecurityState.telegramKnownChats || []),
          ].slice(0, 20);
          addedKnown = true;
        }
      }
      if (
        cleanTarget &&
        (uName === cleanTarget ||
          fName === cleanTarget ||
          fullName === cleanTarget ||
          (chatTitle && chatTitle === cleanTarget) ||
          normalizeHandleKey(cId) === cleanTarget)
      ) {
        foundChatId = cId;
        break;
      }
    }
    if (addedKnown) saveSecurityStateToDisk(currentSecurityState);
    return { foundChatId, botUsername, checkedUpdatesCount: updJson.result.length };
  } catch (err) {
    return { foundChatId: '', botUsername, checkedUpdatesCount: 0, error: err instanceof Error ? err.message : 'Network error contacting Telegram' };
  }
}

function sanitizeChangeReport(raw: unknown): NotificationChangeReport | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const rawItems = Array.isArray(r.items) ? r.items : [];
  const items: NotificationChangeItem[] = [];
  for (const it of rawItems.slice(0, 150)) {
    if (!it || typeof it !== 'object') continue;
    const obj = it as Record<string, unknown>;
    const cType = String(obj.changeType || 'EDITED').toUpperCase();
    const normType: 'ADDED' | 'EDITED' | 'DELETED' =
      cType === 'ADDED' || cType === 'ADD' ? 'ADDED' : cType === 'DELETED' || cType === 'DELETE' ? 'DELETED' : 'EDITED';
    items.push({
      changeType: normType,
      rowId: obj.rowId ? String(obj.rowId).slice(0, 120) : undefined,
      colId: obj.colId ? String(obj.colId).slice(0, 120) : undefined,
      timestamp: obj.timestamp ? String(obj.timestamp).slice(0, 64) : undefined,
      rowLabel: obj.rowLabel ? String(obj.rowLabel).slice(0, 120) : undefined,
      field: String(obj.field || 'Data').slice(0, 100),
      before: obj.before !== undefined ? String(obj.before).slice(0, 240) : undefined,
      after: obj.after !== undefined ? String(obj.after).slice(0, 240) : undefined,
      customer: obj.customer ? String(obj.customer).slice(0, 120) : undefined,
      paid: obj.paid !== undefined && obj.paid !== '' ? String(obj.paid).slice(0, 60) : undefined,
      credit: obj.credit !== undefined && obj.credit !== '' ? String(obj.credit).slice(0, 60) : undefined,
      total: obj.total !== undefined && obj.total !== '' ? String(obj.total).slice(0, 60) : undefined,
      date: obj.date ? String(obj.date).slice(0, 60) : undefined,
    });
  }
  return {
    action: String(r.action || '').slice(0, 24),
    botName: r.botName ? String(r.botName).slice(0, 140) : undefined,
    folder: r.folder ? String(r.folder).slice(0, 100) : undefined,
    customer: r.customer ? String(r.customer).slice(0, 120) : undefined,
    paid: r.paid !== undefined && r.paid !== '' ? String(r.paid).slice(0, 80) : undefined,
    credit: r.credit !== undefined && r.credit !== '' ? String(r.credit).slice(0, 80) : undefined,
    total: r.total !== undefined && r.total !== '' ? String(r.total).slice(0, 80) : undefined,
    date: r.date ? String(r.date).slice(0, 80) : undefined,
    summaryText: r.summaryText ? String(r.summaryText).slice(0, 600) : undefined,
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
  overrides?: {
    telegramBotToken?: string;
    recipientChatId?: string;
    recipientTarget?: string;
    telegramEnabled?: boolean;
    sendPdfOnDataChange?: boolean;
    forceSend?: boolean;
  },
): Promise<{ sent: boolean; error?: string; pdfSent?: boolean; pdfError?: string; usedChatId?: string }> {
  const cfg = normalizeNotifyConfig(currentSecurityState.notifyConfig);
  const effEnabled = overrides?.forceSend ? true : cfg.enabled;
  const effTgEnabled = typeof overrides?.telegramEnabled === 'boolean' ? overrides.telegramEnabled : cfg.telegramEnabled;
  if (!effEnabled || !effTgEnabled) {
    return {
      sent: false,
      error: !effEnabled ? 'Master alerts are paused. Enable them in Method Setup.' : 'Send Telegram Alert is turned off in Method Setup.',
    };
  }
  const overrideTok = overrides?.telegramBotToken !== undefined ? sanitizeTelegramBotToken(overrides.telegramBotToken) : '';
  const tok = overrideTok || sanitizeTelegramBotToken(cfg.telegramBotToken);
  if (!tok) {
    return {
      sent: false,
      error: 'Telegram Bot Token is not set yet. Open Method Setup & Telegram, paste your @BotFather Bot Token, and click Save.',
    };
  }

  enrichNotificationSenderIdentity(notif);

  const target = (overrides?.recipientTarget && overrides.recipientTarget.trim()) || cfg.recipientTarget || notif.recipient || 'abe6599';
  const explicitChatId = overrides?.recipientChatId && /^-?\d+$/.test(overrides.recipientChatId.trim())
    ? overrides.recipientChatId.trim()
    : '';
  let chatId = explicitChatId || resolveKnownChatIdForRecipient(target);
  if (!chatId) {
    const resolved = await resolveTelegramChatIdViaUpdates(tok, target);
    if (resolved.foundChatId) {
      chatId = resolved.foundChatId;
      if (!overrides?.telegramBotToken && (!overrides?.recipientTarget || normalizeHandleKey(target) === normalizeHandleKey(cfg.recipientTarget))) {
        currentSecurityState.notifyConfig = { ...cfg, recipientChatId: chatId };
        saveSecurityStateToDisk(currentSecurityState);
      }
    } else if (resolved.error) {
      return { sent: false, error: resolved.error };
    }
  }
  if (!chatId) {
    return { sent: false, error: `Chat ID for ${target} not found yet. Ask @${String(target).replace(/^@/, '')} to send /start to your bot, then click Auto-Find.` };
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
    `${titleLine} → @${String(notif.recipient || target || 'abe6599').replace(/^@/, '')}`,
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
    const rawTxt = await res.text();
    let data: { ok?: boolean; error_code?: number; description?: string } = {};
    try { data = JSON.parse(rawTxt); } catch { data = {}; }
    if (!data.ok) {
      const desc = String(data.description || `Telegram sendMessage failed (HTTP ${res.status})`);
      if (data.error_code === 401 || /unauthorized/i.test(desc)) {
        sendErr = 'Invalid Telegram Bot Token (401 Unauthorized). Copy the full token again from @BotFather.';
      } else if (data.error_code === 403 || /blocked|initiated|can't send/i.test(desc)) {
        sendErr = `Telegram blocked delivery (${desc}). Open your bot in Telegram and press /start as @${String(target).replace(/^@/, '')}.`;
      } else if (/chat not found/i.test(desc)) {
        sendErr = `Chat ID ${chatId} was not found for this bot. Ask @${String(target).replace(/^@/, '')} to open the bot and press /start first.`;
      } else {
        sendErr = desc;
      }
    } else {
      sent = true;
    }
  } catch (err) {
    sendErr = err instanceof Error ? err.message : 'Telegram network error';
  }

  let pdfSent = false;
  let pdfError = '';
  const effSendPdf = typeof overrides?.sendPdfOnDataChange === 'boolean' ? overrides.sendPdfOnDataChange : Boolean(cfg.sendPdfOnDataChange);
  const shouldSendPdf =
    effSendPdf &&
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
      const docText = await docRes.text();
      let docJson: { ok?: boolean; description?: string } = {};
      try { docJson = JSON.parse(docText); } catch { docJson = {}; }
      if (docJson.ok) {
        pdfSent = true;
      } else {
        pdfError = docJson.description || `Telegram sendDocument failed (HTTP ${docRes.status})`;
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
    usedChatId: chatId,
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
      pruneActivityLogs300Days();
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
  ruleId?: string;
  platform?: string;
  source?: string;
  ip?: string;
  action?: string;
  botId?: string;
  botName?: string;
  summary?: string;
  deltaSeconds?: number;
  timestamp?: string;
  cloudConnected?: boolean;
  cloudLoggedIn?: boolean;
  cloudUserId?: string;
  cloudEmail?: string;
  lastCloudSyncAt?: string;
  lastInsertAt?: string;
}): { user: TrackedUserRecord; isNew: boolean } {
  const nowIso = input.timestamp || new Date().toISOString();
  const actorRaw = String(input.actor || '').trim();
  const devId = String(input.deviceId || '').trim();
  const tgId = String(input.telegramId || '').trim();
  const tgUser = String(input.telegramUsername || '').trim();
  const ruleId = String(input.ruleId || '').trim();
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
  if (!existing && ruleId) {
    existing = activityStore.users.find(
      (u) => (u.ruleId && u.ruleId === ruleId) || (u.homepageRuleId && u.homepageRuleId === ruleId),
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
    existing = activityStore.users.find((u) => {
      if (tgId && u.telegramId && normKey(u.telegramId) !== normKey(tgId)) return false;
      if (tgId && !u.telegramId && u.source !== 'Telegram') return false;
      if (!tgId && u.telegramId && input.source !== 'Telegram') return false;
      if (actorRaw && u.actor && normKey(u.actor) !== normKey(actorRaw) && !normKey(u.id).startsWith('dev_')) return false;
      return (
        (u.deviceId && normKey(u.deviceId) === normKey(devId)) ||
        (Array.isArray(u.deviceIds) && u.deviceIds.some((d) => normKey(d) === normKey(devId)))
      );
    });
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
      ruleId: ruleId || undefined,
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
  if (ruleId) existing.ruleId = ruleId;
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

  if (typeof input.cloudConnected === 'boolean') existing.cloudConnected = input.cloudConnected;
  if (typeof input.cloudLoggedIn === 'boolean') existing.cloudLoggedIn = input.cloudLoggedIn;
  if (input.cloudUserId) existing.cloudUserId = String(input.cloudUserId).slice(0, 120);
  if (input.cloudEmail) existing.cloudEmail = String(input.cloudEmail).slice(0, 160);
  if (input.lastCloudSyncAt) {
    const srcSyncMs = Date.parse(input.lastCloudSyncAt) || 0;
    const prevSyncMs = existing.lastCloudSyncAt ? Date.parse(existing.lastCloudSyncAt) || 0 : 0;
    if (srcSyncMs >= prevSyncMs && srcSyncMs > 0) existing.lastCloudSyncAt = input.lastCloudSyncAt;
  }
  if (input.lastInsertAt) {
    const srcInsMs = Date.parse(input.lastInsertAt) || 0;
    const prevInsMs = existing.lastInsertAt ? Date.parse(existing.lastInsertAt) || 0 : 0;
    if (srcInsMs >= prevInsMs && srcInsMs > 0) existing.lastInsertAt = input.lastInsertAt;
  }

  const actUp = String(input.action || '').toUpperCase();
  if (input.action) existing.lastAction = input.action;
  if (input.botName) existing.lastBotName = input.botName;
  if (actUp === 'OPEN' || actUp === 'APP_OPEN') {
    existing.opens = (existing.opens || 0) + 1;
    const prevOpenMs = existing.lastOpenedAt ? Date.parse(existing.lastOpenedAt) || 0 : 0;
    if (seenMs >= prevOpenMs) {
      existing.lastOpenedAt = nowIso;
      if (input.botId) existing.lastOpenedBotId = input.botId;
      if (input.botName) existing.lastOpenedBotName = input.botName;
    }
  } else if (actUp === 'ADD' || actUp === 'EDIT' || actUp === 'DELETE') {
    if (actUp === 'ADD') existing.adds = (existing.adds || 0) + 1;
    else if (actUp === 'EDIT') existing.edits = (existing.edits || 0) + 1;
    else if (actUp === 'DELETE') existing.deletes = (existing.deletes || 0) + 1;
    const prevChMs = existing.lastChangedAt ? Date.parse(existing.lastChangedAt) || 0 : 0;
    if (seenMs >= prevChMs) {
      existing.lastChangedAt = nowIso;
      existing.lastInsertAt = nowIso;
      if (input.botId) existing.lastChangedBotId = input.botId;
      if (input.botName) existing.lastChangedBotName = input.botName;
      existing.lastChangeAction = actUp;
      if (input.summary) existing.lastChangeSummary = input.summary.slice(0, 240);
    }
  }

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

function sanitizeHomepageSeenPayload(
  raw: unknown,
  fallbackIdentity: {
    actor?: string;
    label?: string;
    telegramId?: string;
    telegramUsername?: string;
    telegramFullName?: string;
    deviceId?: string;
    deviceLabel?: string;
    platform?: string;
    source?: string;
  },
): UserHomepageReceipt | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Record<string, unknown>;
  const seenAt = typeof src.seenAt === 'string' && src.seenAt ? src.seenAt.slice(0, 64) : new Date().toISOString();
  const ruleId = typeof src.ruleId === 'string' ? src.ruleId.trim().slice(0, 80) : '';
  const ruleLabel = typeof src.ruleLabel === 'string' ? src.ruleLabel.trim().slice(0, 120) : '';
  const ruleUpdatedAt = typeof src.ruleUpdatedAt === 'string' ? src.ruleUpdatedAt.trim().slice(0, 64) : '';
  const actor = String(src.actor || fallbackIdentity.actor || '').trim().slice(0, 120);
  const label = String(src.label || fallbackIdentity.label || actor || '').trim().slice(0, 120);
  const telegramId = String(src.telegramId || fallbackIdentity.telegramId || '').trim().replace(/[^0-9-]/g, '').slice(0, 40);
  const tgUnRaw = String(src.telegramUsername || fallbackIdentity.telegramUsername || '').trim().slice(0, 80);
  const telegramUsername = tgUnRaw ? (tgUnRaw.startsWith('@') ? tgUnRaw : `@${tgUnRaw}`) : '';
  const telegramFullName = String(src.telegramFullName || fallbackIdentity.telegramFullName || '').trim().slice(0, 120);
  const deviceId = String(src.deviceId || fallbackIdentity.deviceId || '').trim().slice(0, 80);
  const deviceLabel = String(src.deviceLabel || fallbackIdentity.deviceLabel || '').trim().slice(0, 120);
  const platform = String(src.platform || fallbackIdentity.platform || '').trim().slice(0, 40);
  const source = String(src.source || fallbackIdentity.source || '').trim().slice(0, 60);

  const folders = normalizeStringList(src.folders, 120).slice(0, 80);
  const tables: HomepageTableReceipt[] = [];
  const seenTableKeys = new Set<string>();
  if (Array.isArray(src.tables)) {
    for (const item of src.tables.slice(0, 200)) {
      if (!item || typeof item !== 'object') continue;
      const t = item as Record<string, unknown>;
      const tId = String(t.id || '').trim().slice(0, 100);
      const tName = String(t.name || '').trim().slice(0, 160);
      const tFolder = String(t.folder || 'General').trim().slice(0, 120) || 'General';
      if (!tId && !tName) continue;
      const dedup = `${tId}::${tFolder.toLowerCase()}::${tName.toLowerCase()}`;
      if (seenTableKeys.has(dedup)) continue;
      seenTableKeys.add(dedup);
      tables.push({
        id: tId,
        name: tName || tId,
        folder: tFolder,
        seenAt: typeof t.seenAt === 'string' && t.seenAt ? t.seenAt.slice(0, 64) : seenAt,
      });
    }
  }

  const key =
    (ruleId ? `rule:${ruleId}` : '') ||
    (telegramId ? `tg:${telegramId}` : '') ||
    (telegramUsername ? `un:${telegramUsername.toLowerCase()}` : '') ||
    (actor ? `act:${normKey(actor)}` : '') ||
    (deviceId ? `dev:${normKey(deviceId)}` : '');
  if (!key) return null;

  return {
    key,
    ruleId: ruleId || undefined,
    ruleLabel: ruleLabel || undefined,
    ruleUpdatedAt: ruleUpdatedAt || undefined,
    actor: actor || label || telegramUsername || telegramId || deviceId || 'User',
    label: label || undefined,
    telegramId: telegramId || undefined,
    telegramUsername: telegramUsername || undefined,
    telegramFullName: telegramFullName || undefined,
    deviceId: deviceId || undefined,
    deviceLabel: deviceLabel || undefined,
    platform: platform || undefined,
    source: source || undefined,
    seenAt,
    folders,
    tables,
  };
}

function upsertServerHomepageReceipt(receipt: UserHomepageReceipt, trackedUser?: TrackedUserRecord): void {
  if (!activityStore.homepageReceipts || typeof activityStore.homepageReceipts !== 'object') {
    activityStore.homepageReceipts = {};
  }
  const prev = activityStore.homepageReceipts[receipt.key];
  const prevMs = prev && prev.seenAt ? Date.parse(prev.seenAt) || 0 : 0;
  const nextMs = Date.parse(receipt.seenAt) || Date.now();
  if (nextMs >= prevMs) {
    activityStore.homepageReceipts[receipt.key] = receipt;
  }
  const keys = Object.keys(activityStore.homepageReceipts);
  if (keys.length > 150) {
    keys
      .sort((a, b) => (Date.parse(activityStore.homepageReceipts![b].seenAt) || 0) - (Date.parse(activityStore.homepageReceipts![a].seenAt) || 0))
      .slice(150)
      .forEach((oldKey) => {
        delete activityStore.homepageReceipts![oldKey];
      });
  }
  if (trackedUser) {
    const tuPrevMs = trackedUser.homepageSeenAt ? Date.parse(trackedUser.homepageSeenAt) || 0 : 0;
    if (nextMs >= tuPrevMs) {
      trackedUser.homepageSeenAt = receipt.seenAt;
      if (receipt.ruleId) {
        trackedUser.homepageRuleId = receipt.ruleId;
        trackedUser.ruleId = receipt.ruleId;
      }
      if (receipt.ruleUpdatedAt) trackedUser.homepageRuleUpdatedAt = receipt.ruleUpdatedAt;
      trackedUser.homepageFolders = receipt.folders;
      trackedUser.homepageTables = receipt.tables;
    }
  }
}

async function startServer(): Promise<void> {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '50mb' }));
  app.use(cookieParser());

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
      userAccessRules: Array.isArray(incoming.userAccessRules)
        ? normalizeUserAccessRules(incoming.userAccessRules)
        : (Array.isArray(currentSecurityState.userAccessRules)
            ? currentSecurityState.userAccessRules
            : createDefaultUserAccessRules()),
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
      tableRoutingRules: Array.isArray(incoming.tableRoutingRules)
        ? incoming.tableRoutingRules
        : currentSecurityState.tableRoutingRules || [],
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
        logs: activityStore.logs.slice(0, 1000),
        notifications: (activityStore.notifications || []).slice(0, 200),
        homepageReceipts: activityStore.homepageReceipts || {},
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
    pruneActivityLogs300Days();
    const logLimitRaw = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : 2000;
    const logLimit = Number.isFinite(logLimitRaw) && logLimitRaw > 0 ? Math.min(logLimitRaw, 8000) : 2000;
    const blockStatus = getBlockStatusForIdentity({
      actor: req.query.actor,
      deviceId: req.query.deviceId,
      telegramId: req.query.telegramId,
      telegramUsername: req.query.telegramUsername,
    });
    res.json({
      ok: true,
      users: activityStore.users,
      logs: activityStore.logs.slice(0, logLimit),
      totalLogsCount: activityStore.logs.length,
      notifications: (activityStore.notifications || []).slice(0, 200),
      homepageReceipts: activityStore.homepageReceipts || {},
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
    const telegramFullName = String(body.telegramFullName || '').trim();
    const customDeviceLabel = String(body.deviceLabel || '').trim();
    const platform = telegramId ? 'Telegram' : String(body.platform || uaInfo.platform);
    const source = telegramId ? 'Telegram' : String(body.source || uaInfo.source);
    const deltaSeconds = Number(body.deltaSeconds) || 0;
    const appOpened = Boolean(body.appOpened) || String(body.action || '').toUpperCase() === 'APP_OPEN';
    const appOpenTime = String(body.appOpenTime || new Date().toISOString());

    let isNew = false;
    let homepageReceiptUpdated = false;
    let trackedUserRef: TrackedUserRecord | undefined;
    const hpReceipt = sanitizeHomepageSeenPayload(body.homepageSeen, {
      actor,
      label: String(body.label || actor || ''),
      telegramId,
      telegramUsername,
      telegramFullName,
      deviceId,
      deviceLabel: customDeviceLabel || uaInfo.deviceLabel,
      platform,
      source,
    });
    const ruleIdBody = String((hpReceipt && hpReceipt.ruleId) || body.ruleId || '').trim();
    if (actor || deviceId || telegramId) {
      const up = upsertServerTrackedUser({
        actor,
        label: String(body.label || actor || ''),
        deviceId,
        deviceLabel: customDeviceLabel || uaInfo.deviceLabel,
        telegramId,
        telegramUsername,
        ruleId: ruleIdBody || undefined,
        platform,
        source,
        ip,
        deltaSeconds,
        cloudConnected: typeof body.cloudConnected === 'boolean' ? body.cloudConnected : undefined,
        cloudLoggedIn: typeof body.cloudLoggedIn === 'boolean' ? body.cloudLoggedIn : undefined,
        cloudUserId: body.cloudUserId ? String(body.cloudUserId).trim() : undefined,
        cloudEmail: body.cloudEmail ? String(body.cloudEmail).trim() : undefined,
        lastCloudSyncAt: body.lastCloudSyncAt ? String(body.lastCloudSyncAt).trim() : undefined,
        lastInsertAt: body.lastInsertAt ? String(body.lastInsertAt).trim() : undefined,
      });
      trackedUserRef = up.user;
      if (telegramFullName && up && up.user) up.user.telegramFullName = telegramFullName;
      isNew = up.isNew;
      if (hpReceipt) {
        upsertServerHomepageReceipt(hpReceipt, up.user);
        homepageReceiptUpdated = true;
      }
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
            actor: displayActor,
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
          pruneActivityLogs300Days();
        }
      }
      activityStore.updatedAt = new Date().toISOString();
      saveActivityStoreToDisk(activityStore);
    } else if (hpReceipt) {
      upsertServerHomepageReceipt(hpReceipt, trackedUserRef);
      homepageReceiptUpdated = true;
      activityStore.updatedAt = new Date().toISOString();
      saveActivityStoreToDisk(activityStore);
    }

    const blockStatus = getBlockStatusForIdentity({ actor, deviceId, telegramId, telegramUsername });
    const nowMs = Date.now();
    if (isNew || appOpened || homepageReceiptUpdated || nowMs - lastHeartbeatBroadcastAt > 8000) {
      lastHeartbeatBroadcastAt = nowMs;
      broadcastActivityUpdate(activityStore);
    }

    res.json({
      ok: true,
      blockStatus,
      users: activityStore.users,
      logs: activityStore.logs.slice(0, 1000),
      notifications: (activityStore.notifications || []).slice(0, 200),
      homepageReceipts: activityStore.homepageReceipts || {},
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
      const telegramFullName = String(e.telegramFullName || body.telegramFullName || '').trim();
      const isTgSource = String(e.source || '').toLowerCase() === 'telegram' || Boolean(telegramId);
      const platform = isTgSource ? 'Telegram' : String(e.platform || body.platform || uaInfo.platform);
      const source = isTgSource ? 'Telegram' : String(e.source || body.source || uaInfo.source);
      const deviceLabel = String(e.deviceLabel || body.deviceLabel || (isTgSource ? 'Telegram App / Bot' : uaInfo.deviceLabel));
      const logId = String(e.id || `log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
      const ts = String(e.timestamp || new Date().toISOString());
      const botId = String(e.botId || '');
      const botName = String(e.botName || 'Workspace');
      const ruleId = String(e.ruleId || body.ruleId || '').trim();
      const summary = String(e.summary || '');
      const changeReport = sanitizeChangeReport(e.changeReport || body.changeReport);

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
          telegramFullName,
          platform,
          ruleId: ruleId || undefined,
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
            actor: actor || deviceId || 'Unknown',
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

      if (actor || deviceId || telegramId) {
        upsertServerTrackedUser({
          actor,
          deviceId,
          deviceLabel,
          telegramId,
          telegramUsername,
          ruleId: ruleId || undefined,
          platform,
          source,
          ip: isTgSource ? '' : ip,
          action,
          botId,
          botName,
          summary,
          timestamp: ts,
        });
        changed = true;
      }
    }

    if (changed) {
      pruneActivityLogs300Days();
      activityStore.updatedAt = new Date().toISOString();
      saveActivityStoreToDisk(activityStore);
      broadcastActivityUpdate(activityStore);
    }

    res.json({
      ok: true,
      users: activityStore.users,
      logs: activityStore.logs.slice(0, 1000),
      notifications: (activityStore.notifications || []).slice(0, 200),
      unreadCount: (activityStore.notifications || []).filter((n) => !n.read).length,
      homepageReceipts: activityStore.homepageReceipts || {},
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

    pruneActivityLogs300Days();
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
      logs: activityStore.logs.slice(0, 1000),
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
    if (typeof body.telegramBotToken === 'string' && body.telegramBotToken.trim() !== '') {
      const checkedTok = sanitizeTelegramBotToken(body.telegramBotToken);
      if (!checkedTok) {
        res.status(400).json({
          ok: false,
          error: 'Invalid Telegram Bot Token format. Copy the full token from @BotFather (e.g. 123456789:AAH...).',
        });
        return;
      }
      body.telegramBotToken = checkedTok;
    }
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
    const rawTokInput = typeof body.telegramBotToken === 'string' ? body.telegramBotToken.trim() : '';
    if (rawTokInput && !sanitizeTelegramBotToken(rawTokInput)) {
      res.status(400).json({ ok: false, error: 'Invalid Telegram Bot Token format. Copy the full token from @BotFather.' });
      return;
    }
    const tokenInput = rawTokInput ? sanitizeTelegramBotToken(rawTokInput) : '';
    const activeToken = tokenInput || cfg.telegramBotToken || '';
    const target = typeof body.recipientTarget === 'string' && body.recipientTarget.trim()
      ? body.recipientTarget.trim()
      : cfg.recipientTarget;
    if (!activeToken) {
      res.status(400).json({ ok: false, error: 'Please connect or enter a valid Telegram Bot Token first.' });
      return;
    }
    const manualChatId = typeof body.recipientChatId === 'string' && /^-?\d+$/.test(body.recipientChatId.trim())
      ? body.recipientChatId.trim()
      : '';
    const result = await resolveTelegramChatIdViaUpdates(activeToken, manualChatId || target);
    const knownFallbackId = !result.foundChatId ? resolveKnownChatIdForRecipient(target) : '';
    const resolvedChatId = result.foundChatId || manualChatId || knownFallbackId || '';
    if (result.error && !resolvedChatId) {
      res.status(400).json({ ok: false, error: result.error, botUsername: result.botUsername, knownChats: currentSecurityState.telegramKnownChats });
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
    const rawDraftTok = typeof body.telegramBotToken === 'string' ? body.telegramBotToken.trim() : '';
    if (rawDraftTok && !sanitizeTelegramBotToken(rawDraftTok)) {
      res.status(400).json({ ok: false, error: 'Invalid Telegram Bot Token format. Copy the full token from @BotFather.' });
      return;
    }
    const draftTok = rawDraftTok ? sanitizeTelegramBotToken(rawDraftTok) : '';
    const draftChatId = typeof body.recipientChatId === 'string' ? body.recipientChatId.trim() : '';
    const draftTarget = typeof body.recipientTarget === 'string' && body.recipientTarget.trim()
      ? body.recipientTarget.trim()
      : cfg.recipientTarget || 'abe6599';
    const draftTgEnabled = typeof body.telegramEnabled === 'boolean' ? body.telegramEnabled : cfg.telegramEnabled;
    const draftSendPdf = typeof body.sendPdfOnDataChange === 'boolean' ? body.sendPdfOnDataChange : cfg.sendPdfOnDataChange;
    const actor = String(body.actor || 'Test Worker').trim();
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
      recipient: draftTarget,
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
      summary: `Test notification + PDF delivered to ${draftTarget}`,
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
    const tgRes = await deliverNotificationToTelegram(notif, {
      telegramBotToken: draftTok || undefined,
      recipientChatId: draftChatId || undefined,
      recipientTarget: draftTarget,
      telegramEnabled: draftTgEnabled,
      sendPdfOnDataChange: draftSendPdf,
      forceSend: true,
    });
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
    res.json({
      ok: true,
      notification: notif,
      telegramSent: tgRes.sent,
      telegramError: tgRes.error || '',
      pdfSent: Boolean(tgRes.pdfSent),
      pdfError: tgRes.pdfError || '',
      usedChatId: tgRes.usedChatId || '',
      unreadCount: (activityStore.notifications || []).filter((n) => !n.read).length,
    });
  });

  app.post('/api/telegram/discover-users', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const cfg = normalizeNotifyConfig(currentSecurityState.notifyConfig);
    const tokenInput = typeof body.telegramBotToken === 'string' ? sanitizeTelegramBotToken(body.telegramBotToken) : '';
    const activeToken = tokenInput || cfg.telegramBotToken || '';
    if (!activeToken) {
      res.status(400).json({ ok: false, error: 'Please connect or enter a Telegram Bot Token first.' });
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

  app.post('/api/telegram/send-overdue-report', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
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

    const folderName = String(body.folderName || 'Selected Folder').trim();
    const headerText = String(body.headerText || 'ከ 10 ቀን በላይ ከወሰዱ የሆነቸዉ የልከፈሉ ሰም ዝርዝር በዚ ሰምንት መዝገት አለበቸዉ').trim();
    const messageText = String(body.messageText || '').trim();
    const htmlDocument = typeof body.htmlDocument === 'string' ? body.htmlDocument : '';
    const htmlFilename = String(body.htmlFilename || `overdue_${Date.now()}.html`).replace(/[^a-zA-Z0-9_.-]+/g, '_');
    const imagesRaw = Array.isArray(body.imagesBase64) ? body.imagesBase64 : [];
    const wantPhoto = body.sendPhoto !== false && imagesRaw.length > 0;
    const wantMessage = body.sendMessage !== false && Boolean(messageText);
    const wantDocument = body.sendDocument !== false && Boolean(htmlDocument);
    const actor = String(body.actor || 'Admin').trim();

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
        source: 'Admin',
        botName: folderName,
        summary: `Sent >${body.minDays || 10}d overdue table (${folderName}) to ${sentCount} Telegram user(s): ${results.filter((r) => r.ok).map((r) => r.target || r.name).join(', ')}`,
      });
      pruneActivityLogs300Days();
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

  app.get('/api/file-history', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const botIdFilter = typeof req.query?.botId === 'string' ? req.query.botId.trim() : '';
    const limitRaw = typeof req.query?.limit === 'string' ? parseInt(req.query.limit, 10) : 10000;
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 30000) : 10000;
    const cutoffMs = Date.now() - MAX_HISTORY_AGE_MS;
    const list = fileHistoryMetaStore.filter((r) => {
      if (botIdFilter && r.botId !== botIdFilter) return false;
      const tsMs = Date.parse(r.timestamp) || 0;
      return tsMs <= 0 || tsMs >= cutoffMs;
    });
    res.json({
      ok: true,
      maxDays: MAX_HISTORY_AGE_DAYS,
      versions: list.slice(0, limit),
      totalCount: list.length,
    });
  });

  app.post('/api/file-history', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const incomingList: Array<{ record?: Partial<FileHistoryMetaRecord>; botSnapshot?: unknown }> = Array.isArray(body.records)
      ? body.records
      : [{ record: body.record || body, botSnapshot: body.botSnapshot }];

    let savedCount = 0;
    for (const entry of incomingList) {
      const r = entry?.record;
      const safeId = sanitizeHistorySnapId(r?.id);
      const botId = String(r?.botId || '').trim();
      if (!safeId || !botId) continue;

      let hasSnapshot = Boolean(r?.hasSnapshot);
      if (entry?.botSnapshot && typeof entry.botSnapshot === 'object') {
        if (writeHistorySnapshotFile(safeId, entry.botSnapshot)) {
          hasSnapshot = true;
        }
      } else if (!hasSnapshot) {
        const snapPath = path.join(HISTORY_SNAPS_DIR, `${safeId}.json`);
        if (fs.existsSync(snapPath)) hasSnapshot = true;
      }

      const metaRec: FileHistoryMetaRecord = {
        id: safeId,
        botId,
        botName: String(r?.botName || 'Table').slice(0, 140),
        folder: String(r?.folder || 'General').slice(0, 100),
        changeType: String(r?.changeType || 'MODIFIED').slice(0, 40),
        timestamp: typeof r?.timestamp === 'string' && r.timestamp ? r.timestamp : new Date().toISOString(),
        actor: String(r?.actor || 'User').slice(0, 140),
        rowCount: Number(r?.rowCount) || 0,
        colCount: Number(r?.colCount) || 0,
        hash: typeof r?.hash === 'string' ? r.hash.slice(0, 400) : '',
        diffSummary: String(r?.diffSummary || 'Updated table').slice(0, 400),
        diffDetails: r?.diffDetails !== undefined ? r.diffDetails : undefined,
        hasSnapshot,
      };

      const existingIdx = fileHistoryMetaStore.findIndex((item) => item.id === safeId);
      if (existingIdx >= 0) {
        fileHistoryMetaStore[existingIdx] = {
          ...fileHistoryMetaStore[existingIdx],
          ...metaRec,
          hasSnapshot: metaRec.hasSnapshot || fileHistoryMetaStore[existingIdx].hasSnapshot,
        };
      } else {
        fileHistoryMetaStore.unshift(metaRec);
      }
      savedCount++;
    }

    if (savedCount > 0) {
      pruneFileHistoryMetaAndDisk();
      saveFileHistoryMetaToDisk(fileHistoryMetaStore);
    }
    res.json({ ok: true, savedCount, totalCount: fileHistoryMetaStore.length });
  });

  app.get('/api/file-history/snapshot/:snapId', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const safeId = sanitizeHistorySnapId(req.params.snapId);
    if (!safeId) {
      res.status(400).json({ ok: false, error: 'Invalid snapshot id' });
      return;
    }
    const botSnapshot = readHistorySnapshotFile(safeId);
    if (!botSnapshot) {
      res.status(404).json({ ok: false, error: 'Snapshot not found' });
      return;
    }
    res.json({ ok: true, id: safeId, botSnapshot });
  });

  const BASE_COOKIE_OPTIONS = {
    httpOnly: true,
    secure: true,
    sameSite: 'none' as const,
    path: '/',
  };
  const STATE_COOKIE_BASE = {
    httpOnly: true,
    secure: true,
    sameSite: 'none' as const,
    path: '/',
  };

  async function fetchMicrosoftProfile(accessToken: string): Promise<OAuthAccountProfile | null> {
    try {
      const resp = await fetch('https://graph.microsoft.com/v1.0/me?$select=id,displayName,mail,userPrincipalName', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!resp.ok) return null;
      const data = (await resp.json()) as {
        id?: string;
        displayName?: string;
        mail?: string;
        userPrincipalName?: string;
      };
      return {
        id: data.id || undefined,
        name: data.displayName || data.userPrincipalName || 'OneDrive Account',
        email: data.mail || data.userPrincipalName || '',
      };
    } catch {
      return null;
    }
  }

  const odRefreshInFlight = new Map<string, Promise<{ session: OAuthSessionEntry; accessToken: string } | null>>();
  const odVerifiedFolderCache = new Map<string, number>();
  const OD_FOLDER_CACHE_TTL_MS = 10 * 60 * 1000;
  let odLastReconnectHint = '';

  function isTrustedOneDriveReadRequest(req: Request): boolean {
    const fetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : '';
    const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
    if (originHeader) {
      if (isAllowedRequestOrigin(originHeader)) return true;
      try {
        const originHost = new URL(originHeader).host.toLowerCase();
        return Boolean(reqHost && originHost === reqHost);
      } catch {
        return false;
      }
    }
    const referer = typeof req.headers.referer === 'string' ? req.headers.referer : '';
    if (referer) {
      try {
        const refOrigin = new URL(referer).origin;
        if (isAllowedRequestOrigin(refOrigin)) return true;
        return Boolean(reqHost && new URL(referer).host.toLowerCase() === reqHost);
      } catch {
        return false;
      }
    }
    // Browsers/WebViews (Chrome iframe, Telegram Mini App) may omit Origin & Referer on GET requests with Sec-Fetch-Site: cross-site.
    // Only trust non-mutation reads without Origin/Referer when fetchSite is not explicitly foreign.
    if (fetchSite === 'cross-site') {
      return req.method === 'GET' && String(req.headers['x-tablebot-od-read'] || '') === '1';
    }
    return fetchSite === '' || fetchSite === 'same-origin' || fetchSite === 'same-site' || fetchSite === 'none';
  }

  function clearVerifiedOneDriveFolderCache(folderPath?: string): void {
    if (!folderPath) {
      odVerifiedFolderCache.clear();
      return;
    }
    const cleanRel = sanitizeOneDrivePath(folderPath).toLowerCase();
    if (!cleanRel) return;
    for (const k of odVerifiedFolderCache.keys()) {
      if (k === cleanRel || k.startsWith(`${cleanRel}/`)) odVerifiedFolderCache.delete(k);
    }
  }

  async function ensureValidOneDriveSession(sessionId: string | undefined): Promise<{ session: OAuthSessionEntry; accessToken: string } | null> {
    const session = getOAuthSession(sessionId);
    if (!session || !sessionId) return null;
    if (Date.now() < session.expiresAt - 300_000) {
      return { session, accessToken: session.accessToken };
    }
    if (!session.refreshToken) {
      return Date.now() < session.expiresAt ? { session, accessToken: session.accessToken } : null;
    }
    const existingRefresh = odRefreshInFlight.get(sessionId);
    if (existingRefresh) return existingRefresh;

    const refreshPromise = (async (): Promise<{ session: OAuthSessionEntry; accessToken: string } | null> => {
      try {
        const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(session.tenant)}/oauth2/v2.0/token`;
        const form = new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: session.clientId,
          refresh_token: session.refreshToken,
          scope: MICROSOFT_SCOPES,
        });
        const source = session.source || 'web';
        const secret = String(process.env['MICROSOFT_CLIENT_SECRET'] || '').trim();
        const envClientId = String(process.env['MICROSOFT_CLIENT_ID'] || '').trim().toLowerCase();
        if (source === 'web' && secret && (!envClientId || session.clientId.toLowerCase() === envClientId)) {
          form.set('client_secret', secret);
        }

        const headers: Record<string, string> = {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        };
        if (source === 'spa') {
          headers['Origin'] = session.origin || getExpectedOrigin();
        }

        const resp = await fetch(tokenUrl, {
          method: 'POST',
          headers,
          body: form,
        });
        const data = (await resp.json().catch(() => ({}))) as {
          access_token?: string;
          refresh_token?: string;
          expires_in?: number;
          error?: string;
          error_description?: string;
        };
        if (!resp.ok || !data.access_token) {
          if (data.error === 'invalid_grant') {
            const desc = String(data.error_description || '');
            if (/AADSTS700084|single page app/i.test(desc)) {
              odLastReconnectHint = 'Microsoft expired the 24-hour SPA browser token. Use "Code Sign-In (No URI)" once for long-term 90-day auto-connect across Desktop, Phone & Telegram.';
            } else {
              odLastReconnectHint = 'Microsoft session expired. Reconnect once using "Code Sign-In (No URI)" for persistent auto-connect.';
            }
            deleteOAuthSession(sessionId);
            return null;
          }
          return Date.now() < session.expiresAt ? { session, accessToken: session.accessToken } : null;
        }
        odLastReconnectHint = '';
        const nextExpires = Date.now() + Math.max(60, Number(data.expires_in) || 3600) * 1000;
        const updated: Omit<OAuthSessionEntry, 'sessionExpiresAt'> = {
          accessToken: data.access_token,
          refreshToken: data.refresh_token || session.refreshToken,
          expiresAt: nextExpires,
          clientId: session.clientId,
          tenant: session.tenant,
          account: session.account,
          source,
          origin: session.origin,
        };
        saveOAuthSession(sessionId, updated, {
          markWorkspacePrimary: getWorkspacePrimarySessionId() === sessionId,
        });
        return {
          session: { ...updated, sessionExpiresAt: Date.now() + SESSION_TTL_MS },
          accessToken: data.access_token,
        };
      } catch {
        return Date.now() < session.expiresAt ? { session, accessToken: session.accessToken } : null;
      } finally {
        odRefreshInFlight.delete(sessionId);
      }
    })();

    odRefreshInFlight.set(sessionId, refreshPromise);
    return refreshPromise;
  }

  async function resolveActiveOneDriveSession(req: Request): Promise<{
    sessionId: string;
    session: OAuthSessionEntry;
    accessToken: string;
    usedFallback: boolean;
  } | null> {
    const cookieSid = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
    if (cookieSid) {
      const fromCookie = await ensureValidOneDriveSession(cookieSid);
      if (fromCookie) {
        // If this browser cookie points to an old short-lived SPA session but the workspace has an active long-lived session, upgrade seamlessly.
        if (!isLongLivedOneDriveSource(fromCookie.session.source) && isTrustedOneDriveReadRequest(req)) {
          const primarySid = getWorkspacePrimarySessionId();
          if (primarySid && primarySid !== cookieSid) {
            const primaryEntry = getOAuthSession(primarySid);
            if (primaryEntry && isLongLivedOneDriveSource(primaryEntry.source)) {
              const fromPrimary = await ensureValidOneDriveSession(primarySid);
              if (fromPrimary) {
                touchOAuthSession(primarySid);
                return { sessionId: primarySid, session: fromPrimary.session, accessToken: fromPrimary.accessToken, usedFallback: true };
              }
            }
          }
        }
        touchOAuthSession(cookieSid);
        return { sessionId: cookieSid, session: fromCookie.session, accessToken: fromCookie.accessToken, usedFallback: false };
      }
    }
    if (!isTrustedOneDriveReadRequest(req)) return null;
    const primarySid = getWorkspacePrimarySessionId();
    if (!primarySid || primarySid === cookieSid) return null;
    const fromPrimary = await ensureValidOneDriveSession(primarySid);
    if (!fromPrimary) return null;
    touchOAuthSession(primarySid);
    return { sessionId: primarySid, session: fromPrimary.session, accessToken: fromPrimary.accessToken, usedFallback: true };
  }

  const odKeepAliveTimer = setInterval(() => {
    const primarySid = getWorkspacePrimarySessionId();
    if (!primarySid) return;
    const entry = getOAuthSession(primarySid);
    if (!entry || !entry.refreshToken) return;
    if (Date.now() >= entry.expiresAt - 25 * 60 * 1000) {
      ensureValidOneDriveSession(primarySid).catch(() => {});
    }
  }, 35 * 60 * 1000);
  if (typeof odKeepAliveTimer.unref === 'function') odKeepAliveTimer.unref();

  async function ensureOneDriveFolderHierarchy(accessToken: string, folderPath: string, forceVerify = false): Promise<void> {
    const cleanRel = sanitizeOneDrivePath(folderPath);
    if (!cleanRel) return;
    const segments = cleanRel.split('/').filter(Boolean);
    const nowMs = Date.now();
    let currentPath = '';
    for (const seg of segments) {
      const nextPath = currentPath ? `${currentPath}/${seg}` : seg;
      const cacheKey = nextPath.toLowerCase();
      if (!forceVerify) {
        const cachedUntil = odVerifiedFolderCache.get(cacheKey);
        if (cachedUntil && cachedUntil > nowMs) {
          currentPath = nextPath;
          continue;
        }
      }
      const checkUrl = `https://graph.microsoft.com/v1.0/me/drive/root:/${encodeGraphPath(nextPath)}?$select=id,name,folder`;
      const checkResp = await fetch(checkUrl, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (checkResp.ok) {
        odVerifiedFolderCache.set(cacheKey, Date.now() + OD_FOLDER_CACHE_TTL_MS);
        currentPath = nextPath;
        continue;
      }
      const parentUrl = currentPath
        ? `https://graph.microsoft.com/v1.0/me/drive/root:/${encodeGraphPath(currentPath)}:/children`
        : 'https://graph.microsoft.com/v1.0/me/drive/root/children';
      const createResp = await fetch(parentUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: seg,
          folder: {},
          '@microsoft.graph.conflictBehavior': 'fail',
        }),
      });
      if (!createResp.ok && createResp.status !== 409) {
        const errTxt = await createResp.text().catch(() => '');
        throw new Error(`OneDrive folder error (${createResp.status}): ${errTxt.slice(0, 220)}`);
      }
      odVerifiedFolderCache.set(cacheKey, Date.now() + OD_FOLDER_CACHE_TTL_MS);
      currentPath = nextPath;
    }
  }

  async function uploadBufferToOneDrive(
    accessToken: string,
    folderPath: string,
    fileName: string,
    buf: Buffer,
    contentType: string,
  ): Promise<{ id?: string; name?: string; webUrl?: string; size?: number; path: string }> {
    const cleanFolder = sanitizeOneDrivePath(folderPath);
    const safeFile = sanitizeOneDriveSegment(fileName, 'TableBot_Data.xlsx');
    if (cleanFolder) {
      await ensureOneDriveFolderHierarchy(accessToken, cleanFolder);
    }
    const fullPath = cleanFolder ? `${cleanFolder}/${safeFile}` : safeFile;
    const encodedFullPath = encodeGraphPath(fullPath);

    if (buf.length <= 4 * 1024 * 1024) {
      const uploadUrl = `https://graph.microsoft.com/v1.0/me/drive/root:/${encodedFullPath}:/content`;
      let resp = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': contentType || 'application/octet-stream',
        },
        body: new Uint8Array(buf),
      });
      if (resp.status === 404 && cleanFolder) {
        clearVerifiedOneDriveFolderCache(cleanFolder);
        await ensureOneDriveFolderHierarchy(accessToken, cleanFolder, true);
        resp = await fetch(uploadUrl, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': contentType || 'application/octet-stream',
          },
          body: new Uint8Array(buf),
        });
      }
      if (resp.status === 429) {
        const retrySec = Number(resp.headers.get('retry-after')) || 2;
        await new Promise((r) => setTimeout(r, Math.min(8000, Math.max(500, retrySec * 1000))));
        resp = await fetch(uploadUrl, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': contentType || 'application/octet-stream',
          },
          body: new Uint8Array(buf),
        });
      }
      const json = (await resp.json().catch(() => ({}))) as {
        id?: string;
        name?: string;
        webUrl?: string;
        size?: number;
        error?: { message?: string };
      };
      if (!resp.ok) {
        throw new Error(json?.error?.message || `OneDrive upload failed (${resp.status})`);
      }
      return {
        id: json.id,
        name: json.name || safeFile,
        webUrl: json.webUrl,
        size: json.size ?? buf.length,
        path: `/${fullPath}`,
      };
    }

    const sessionResp = await fetch(
      `https://graph.microsoft.com/v1.0/me/drive/root:/${encodedFullPath}:/createUploadSession`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          item: {
            '@microsoft.graph.conflictBehavior': 'replace',
            name: safeFile,
          },
        }),
      },
    );
    const sessionJson = (await sessionResp.json().catch(() => ({}))) as {
      uploadUrl?: string;
      error?: { message?: string };
    };
    if (!sessionResp.ok || !sessionJson.uploadUrl) {
      throw new Error(sessionJson?.error?.message || `Could not open OneDrive upload session (${sessionResp.status})`);
    }

    const chunkSize = 327680 * 10; // 3.2 MiB (exact multiple of 320 KiB required by Microsoft Graph)
    const total = buf.length;
    let offset = 0;
    let lastItem: { id?: string; name?: string; webUrl?: string; size?: number } = {};
    while (offset < total) {
      const end = Math.min(offset + chunkSize, total);
      const slice = buf.subarray(offset, end);
      const chunkResp = await fetch(sessionJson.uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Length': String(slice.length),
          'Content-Range': `bytes ${offset}-${end - 1}/${total}`,
        },
        body: new Uint8Array(slice),
      });
      if (!chunkResp.ok) {
        const chunkErr = await chunkResp.text().catch(() => '');
        throw new Error(`OneDrive chunk upload failed (${chunkResp.status}): ${chunkErr.slice(0, 200)}`);
      }
      const chunkBody = (await chunkResp.json().catch(() => ({}))) as {
        id?: string;
        name?: string;
        webUrl?: string;
        size?: number;
      };
      if (chunkBody && chunkBody.id) {
        lastItem = chunkBody;
      }
      offset = end;
    }
    return {
      id: lastItem.id,
      name: lastItem.name || safeFile,
      webUrl: lastItem.webUrl,
      size: lastItem.size ?? total,
      path: `/${fullPath}`,
    };
  }

  app.get(['/api/auth/url', '/api/onedrive/auth/url'], (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const clientSecret = String(process.env['MICROSOFT_CLIENT_SECRET'] || '').trim();
    const envClientId = String(process.env['MICROSOFT_CLIENT_ID'] || '').trim().toLowerCase();
    const clientId = sanitizeMicrosoftClientId(req.query['clientId']);
    if (!clientSecret || (envClientId && clientId !== envClientId)) {
      res.status(400).json({
        ok: false,
        needsSpaPkce: true,
        error: 'No matching MICROSOFT_CLIENT_SECRET for this clientId; use SPA PKCE popup flow.',
      });
      return;
    }
    const tenant = sanitizeMicrosoftTenant(req.query['tenant']);
    const redirectUri = getRedirectUri('/auth/callback');
    const { codeVerifier, codeChallenge } = createPkcePair();
    const { state, nonce } = createOAuthState({
      codeVerifier,
      clientId,
      tenant,
      redirectUri,
    });

    res.cookie(STATE_COOKIE_NAME, nonce, {
      ...STATE_COOKIE_BASE,
      maxAge: 10 * 60 * 1000,
    });

    const params = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      response_mode: 'query',
      scope: MICROSOFT_SCOPES,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    const url = `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize?${params.toString()}`;
    res.json({ ok: true, url, redirectUri, clientId, tenant });
  });

  app.get(
    ['/auth/callback', '/auth/callback/', '/Hiriyaplc.bots/auth/callback', '/Hiriyaplc.bots/auth/callback/'],
    async (req: Request, res: Response) => {
      const error = typeof req.query['error'] === 'string' ? req.query['error'] : undefined;
      const errorDescription = typeof req.query['error_description'] === 'string' ? req.query['error_description'] : undefined;
      const code = typeof req.query['code'] === 'string' ? req.query['code'] : undefined;
      const state = typeof req.query['state'] === 'string' ? req.query['state'] : undefined;
      const stateNonce = req.cookies?.[STATE_COOKIE_NAME] as string | undefined;

      res.clearCookie(STATE_COOKIE_NAME, STATE_COOKIE_BASE);

      const pending = !error && code ? consumeOAuthState(state, stateNonce) : null;
      if (error || !code || !pending) {
        const msg = errorDescription || error || 'Invalid or expired OAuth state. Please try connecting again.';
        res.status(400).type('html').send(renderOAuthCallbackHtml(false, msg));
        return;
      }

      try {
        const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(pending.tenant)}/oauth2/v2.0/token`;
        const form = new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: pending.clientId,
          code,
          redirect_uri: pending.redirectUri,
          code_verifier: pending.codeVerifier,
          scope: MICROSOFT_SCOPES,
        });
        const clientSecret = String(process.env['MICROSOFT_CLIENT_SECRET'] || '').trim();
        const envClientId = String(process.env['MICROSOFT_CLIENT_ID'] || '').trim().toLowerCase();
        if (clientSecret && (!envClientId || pending.clientId.toLowerCase() === envClientId)) {
          form.set('client_secret', clientSecret);
        }

        const tokenResp = await fetch(tokenUrl, {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form,
        });
        const tokenData = (await tokenResp.json().catch(() => ({}))) as {
          access_token?: string;
          refresh_token?: string;
          expires_in?: number;
          error?: string;
          error_description?: string;
        };
        if (!tokenResp.ok || !tokenData.access_token) {
          throw new Error(tokenData.error_description || tokenData.error || 'Token exchange failed');
        }

        const account = await fetchMicrosoftProfile(tokenData.access_token);
        const sessionId = crypto.randomBytes(32).toString('hex');
        odLastReconnectHint = '';
        saveOAuthSession(sessionId, {
          accessToken: tokenData.access_token,
          refreshToken: tokenData.refresh_token || '',
          expiresAt: Date.now() + Math.max(60, Number(tokenData.expires_in) || 3600) * 1000,
          clientId: pending.clientId,
          tenant: pending.tenant,
          account,
          source: 'web',
        }, { markWorkspacePrimary: true });

        res.cookie(SESSION_COOKIE_NAME, sessionId, {
          ...BASE_COOKIE_OPTIONS,
          maxAge: SESSION_TTL_MS,
        });
        res.type('html').send(renderOAuthCallbackHtml(true));
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Token exchange failed';
        console.error('Microsoft OAuth callback error:', message);
        res.status(500).type('html').send(renderOAuthCallbackHtml(false, message));
      }
    },
  );

  app.get(['/api/auth/status', '/api/onedrive/status'], async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const valid = await resolveActiveOneDriveSession(req);
    if (valid) {
      res.cookie(SESSION_COOKIE_NAME, valid.sessionId, {
        ...BASE_COOKIE_OPTIONS,
        maxAge: SESSION_TTL_MS,
      });
    }
    res.json({
      ok: true,
      connected: Boolean(valid),
      account: valid ? valid.session.account : null,
      expiresAt: valid ? valid.session.expiresAt : null,
      sessionSource: valid ? (valid.session.source || 'web') : null,
      persistent: valid ? isLongLivedOneDriveSource(valid.session.source || 'web') : false,
      reconnectHint: valid ? '' : odLastReconnectHint,
      hasServerSecret: Boolean(String(process.env['MICROSOFT_CLIENT_SECRET'] || '').trim()),
      defaultClientId: sanitizeMicrosoftClientId(process.env['MICROSOFT_CLIENT_ID']),
      defaultTenant: sanitizeMicrosoftTenant(process.env['MICROSOFT_TENANT_ID']),
      backendRedirectUri: getRedirectUri('/auth/callback'),
      spaRedirectUri: `${getAppUrl()}/auth-callback.html`,
      appUrl: getAppUrl(),
    });
  });

  app.post('/api/onedrive/session', async (req: Request, res: Response) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ ok: false, error: 'Forbidden origin' });
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      accessToken?: unknown;
      refreshToken?: unknown;
      expiresIn?: unknown;
      clientId?: unknown;
      tenant?: unknown;
      forceReplace?: unknown;
    };
    const accessToken = typeof body.accessToken === 'string' ? body.accessToken.trim() : '';
    const refreshToken = typeof body.refreshToken === 'string' ? body.refreshToken.trim() : '';
    const forceReplace = Boolean(body.forceReplace);
    if (!accessToken || accessToken.length < 20) {
      res.status(400).json({ ok: false, error: 'Invalid access token' });
      return;
    }
    // Never let a silent/background 24-hour SPA vault restore clobber an active 90-day web/device_code primary session.
    if (!forceReplace) {
      const existingPrimarySid = getWorkspacePrimarySessionId();
      const existingPrimary = existingPrimarySid ? getOAuthSession(existingPrimarySid) : null;
      if (existingPrimarySid && existingPrimary && isLongLivedOneDriveSource(existingPrimary.source)) {
        const validPrimary = await ensureValidOneDriveSession(existingPrimarySid);
        if (validPrimary) {
          touchOAuthSession(existingPrimarySid);
          res.cookie(SESSION_COOKIE_NAME, existingPrimarySid, {
            ...BASE_COOKIE_OPTIONS,
            maxAge: SESSION_TTL_MS,
          });
          res.json({
            ok: true,
            connected: true,
            keptPrimary: true,
            sessionSource: validPrimary.session.source || 'device_code',
            persistent: true,
            account: validPrimary.session.account,
          });
          return;
        }
      }
    }
    const clientId = sanitizeMicrosoftClientId(body.clientId);
    const tenant = sanitizeMicrosoftTenant(body.tenant);
    const account = await fetchMicrosoftProfile(accessToken);
    if (!account) {
      res.status(401).json({ ok: false, error: 'Microsoft rejected token verification' });
      return;
    }
    const existingPrimarySidAfter = getWorkspacePrimarySessionId();
    const existingPrimaryAfter = existingPrimarySidAfter ? getOAuthSession(existingPrimarySidAfter) : null;
    const preserveLongLivedPrimary = Boolean(
      !forceReplace && existingPrimaryAfter && isLongLivedOneDriveSource(existingPrimaryAfter.source),
    );
    const prevSid = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
    if (prevSid && prevSid !== existingPrimarySidAfter) {
      deleteOAuthSession(prevSid, { clearPrimary: false });
    }
    const sessionId = crypto.randomBytes(32).toString('hex');
    odLastReconnectHint = '';
    saveOAuthSession(
      sessionId,
      {
        accessToken,
        refreshToken,
        expiresAt: Date.now() + Math.max(60, Number(body.expiresIn) || 3600) * 1000,
        clientId,
        tenant,
        account,
        source: 'spa',
        origin: getExpectedOrigin(),
      },
      { markWorkspacePrimary: !preserveLongLivedPrimary },
    );
    res.cookie(SESSION_COOKIE_NAME, sessionId, {
      ...BASE_COOKIE_OPTIONS,
      maxAge: SESSION_TTL_MS,
    });
    res.json({ ok: true, connected: true, sessionSource: 'spa', persistent: false, account });
  });

  app.post(['/api/auth/logout', '/api/onedrive/logout'], (req: Request, res: Response) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ ok: false, error: 'Forbidden origin' });
      return;
    }
    odLastReconnectHint = '';
    clearAllOAuthSessions();
    res.clearCookie(SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS);
    res.json({ ok: true });
  });

  app.post('/api/onedrive/device-code', async (req: Request, res: Response) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ ok: false, error: 'Forbidden origin' });
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      clientId?: unknown;
      tenant?: unknown;
    };
    const clientId = sanitizeMicrosoftClientId(body.clientId);
    const tenant = sanitizeMicrosoftTenant(body.tenant);
    try {
      const dcUrl = `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/devicecode`;
      const resp = await fetch(dcUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: clientId,
          scope: MICROSOFT_SCOPES,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        device_code?: string;
        user_code?: string;
        verification_uri?: string;
        expires_in?: number;
        interval?: number;
        message?: string;
        error?: string;
        error_description?: string;
      };
      if (!resp.ok || !data.device_code || !data.user_code) {
        res.status(400).json({
          ok: false,
          error: data.error_description || data.error || `Microsoft device code request failed (${resp.status})`,
        });
        return;
      }
      const flowId = crypto.randomBytes(24).toString('hex');
      const ttlMs = Math.max(60, Number(data.expires_in) || 900) * 1000;
      savePendingDeviceCode(flowId, {
        deviceCode: data.device_code,
        clientId,
        tenant,
        expiresAt: Date.now() + ttlMs,
      });
      res.json({
        ok: true,
        flowId,
        userCode: data.user_code,
        verificationUri: data.verification_uri || 'https://microsoft.com/devicelogin',
        expiresIn: Number(data.expires_in) || 900,
        interval: Math.max(2, Number(data.interval) || 5),
        message: data.message || '',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to start device code sign-in';
      res.status(400).json({ ok: false, error: msg });
    }
  });

  app.post('/api/onedrive/device-code/poll', async (req: Request, res: Response) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ ok: false, error: 'Forbidden origin' });
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { flowId?: unknown };
    const flowId = typeof body.flowId === 'string' ? body.flowId.trim() : '';
    const entry = getPendingDeviceCode(flowId);
    if (!entry) {
      res.status(400).json({ ok: false, error: 'Device sign-in code expired or not found. Start again.' });
      return;
    }
    try {
      const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(entry.tenant)}/oauth2/v2.0/token`;
      const resp = await fetch(tokenUrl, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          client_id: entry.clientId,
          device_code: entry.deviceCode,
        }),
      });
      const data = (await resp.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        error?: string;
        error_description?: string;
      };
      if (data.error === 'authorization_pending' || data.error === 'slow_down') {
        res.json({ ok: true, status: 'pending', error: data.error });
        return;
      }
      if (!resp.ok || !data.access_token) {
        deletePendingDeviceCode(flowId);
        res.status(400).json({
          ok: false,
          error: data.error_description || data.error || 'Device sign-in did not complete',
        });
        return;
      }
      deletePendingDeviceCode(flowId);
      const account = await fetchMicrosoftProfile(data.access_token);
      const sessionId = crypto.randomBytes(32).toString('hex');
      odLastReconnectHint = '';
      saveOAuthSession(sessionId, {
        accessToken: data.access_token,
        refreshToken: data.refresh_token || '',
        expiresAt: Date.now() + Math.max(60, Number(data.expires_in) || 3600) * 1000,
        clientId: entry.clientId,
        tenant: entry.tenant,
        account,
        source: 'device_code',
      }, { markWorkspacePrimary: true });
      res.cookie(SESSION_COOKIE_NAME, sessionId, {
        ...BASE_COOKIE_OPTIONS,
        maxAge: SESSION_TTL_MS,
      });
      res.json({ ok: true, status: 'connected', sessionSource: 'device_code', persistent: true, account });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Device sign-in polling failed';
      res.status(400).json({ ok: false, error: msg });
    }
  });

  app.post('/api/onedrive/folder', async (req: Request, res: Response) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ ok: false, error: 'Forbidden origin' });
      return;
    }
    const valid = await resolveActiveOneDriveSession(req);
    if (!valid) {
      res.status(401).json({ ok: false, error: odLastReconnectHint || 'Not connected to OneDrive' });
      return;
    }
    const rawPath = req.body && typeof req.body === 'object' ? (req.body as { folderPath?: unknown }).folderPath : '';
    const cleanPath = sanitizeOneDrivePath(rawPath);
    if (!cleanPath) {
      res.status(400).json({ ok: false, error: 'Invalid OneDrive folder path' });
      return;
    }
    try {
      await ensureOneDriveFolderHierarchy(valid.accessToken, cleanPath);
      res.json({ ok: true, path: `/${cleanPath}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not create OneDrive folder';
      res.status(400).json({ ok: false, error: message });
    }
  });

  app.post('/api/onedrive/sync', async (req: Request, res: Response) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ ok: false, error: 'Forbidden origin' });
      return;
    }
    const valid = await resolveActiveOneDriveSession(req);
    if (!valid) {
      res.status(401).json({ ok: false, error: odLastReconnectHint || 'Not connected to OneDrive' });
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      folderPath?: unknown;
      fileName?: unknown;
      contentBase64?: unknown;
      contentType?: unknown;
    };
    const folderPath = sanitizeOneDrivePath(body.folderPath);
    const fileName = sanitizeOneDriveSegment(body.fileName, 'TableBot_Data.xlsx');
    const b64 = typeof body.contentBase64 === 'string' ? body.contentBase64.trim() : '';
    if (!b64) {
      res.status(400).json({ ok: false, error: 'Missing file content' });
      return;
    }
    const buf = Buffer.from(b64, 'base64');
    if (buf.length === 0 || buf.length > 20 * 1024 * 1024) {
      res.status(400).json({ ok: false, error: 'Invalid or oversized file payload (max 20 MB)' });
      return;
    }
    // Verify real OpenXML (.xlsx) zip container before uploading to OneDrive
    if (/\.xlsx$/i.test(fileName)) {
      const isZip = buf.length >= 22 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
      if (!isZip) {
        res.status(400).json({ ok: false, error: 'Generated Excel file is not a valid OpenXML (.xlsx) archive.' });
        return;
      }
    }
    const contentType =
      typeof body.contentType === 'string' && /^[a-z0-9.+/-]{3,120}(?:;\s*charset=[a-z0-9-]+)?$/i.test(body.contentType.trim())
        ? body.contentType.trim()
        : (/\.xlsx$/i.test(fileName)
            ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
            : 'application/octet-stream');
    try {
      const item = await uploadBufferToOneDrive(valid.accessToken, folderPath, fileName, buf, contentType);
      res.json({ ok: true, item });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'OneDrive sync upload failed';
      res.status(400).json({ ok: false, error: message });
    }
  });

  app.delete('/api/onedrive/file', async (req: Request, res: Response) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      res.status(403).json({ ok: false, error: 'Forbidden origin' });
      return;
    }
    const valid = await resolveActiveOneDriveSession(req);
    if (!valid) {
      res.status(401).json({ ok: false, error: 'Not connected to OneDrive' });
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      folderPath?: unknown;
      fileName?: unknown;
    };
    const folderPath = sanitizeOneDrivePath(body.folderPath ?? req.query['folderPath']);
    const fileName = sanitizeOneDriveSegment(body.fileName ?? req.query['fileName'], '');
    if (!fileName) {
      res.status(400).json({ ok: false, error: 'Missing file name' });
      return;
    }
    const fullPath = folderPath ? `${folderPath}/${fileName}` : fileName;
    try {
      const resp = await fetch(`https://graph.microsoft.com/v1.0/me/drive/root:/${encodeGraphPath(fullPath)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${valid.accessToken}` },
      });
      if (resp.status === 404 || resp.status === 204 || resp.ok) {
        res.json({ ok: true, deleted: resp.status !== 404, path: `/${fullPath}` });
        return;
      }
      const errTxt = await resp.text().catch(() => '');
      res.status(400).json({ ok: false, error: errTxt.slice(0, 200) || `OneDrive delete failed (${resp.status})` });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not delete OneDrive file';
      res.status(400).json({ ok: false, error: message });
    }
  });

  app.get('/api/onedrive/files', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const valid = await resolveActiveOneDriveSession(req);
    if (!valid) {
      res.status(401).json({ ok: false, error: odLastReconnectHint || 'Not connected to OneDrive' });
      return;
    }
    const cleanFolder = sanitizeOneDrivePath(req.query['folderPath']);
    const listUrl = cleanFolder
      ? `https://graph.microsoft.com/v1.0/me/drive/root:/${encodeGraphPath(cleanFolder)}:/children?$top=200&$select=id,name,size,lastModifiedDateTime,webUrl,folder,file`
      : 'https://graph.microsoft.com/v1.0/me/drive/root/children?$top=200&$select=id,name,size,lastModifiedDateTime,webUrl,folder,file';
    try {
      const resp = await fetch(listUrl, {
        headers: { Authorization: `Bearer ${valid.accessToken}` },
      });
      if (resp.status === 404) {
        res.json({ ok: true, items: [], path: cleanFolder ? `/${cleanFolder}` : '/' });
        return;
      }
      const data = (await resp.json().catch(() => ({}))) as {
        value?: Array<{
          id?: string;
          name?: string;
          size?: number;
          lastModifiedDateTime?: string;
          webUrl?: string;
          folder?: { childCount?: number };
          file?: { mimeType?: string };
        }>;
        error?: { message?: string };
      };
      if (!resp.ok) {
        res.status(400).json({ ok: false, error: data?.error?.message || `OneDrive browse error (${resp.status})` });
        return;
      }
      res.json({ ok: true, items: Array.isArray(data.value) ? data.value : [], path: cleanFolder ? `/${cleanFolder}` : '/' });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to list OneDrive files';
      res.status(400).json({ ok: false, error: message });
    }
  });

  app.get('/api/onedrive/file-content', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const valid = await resolveActiveOneDriveSession(req);
    if (!valid) {
      res.status(401).json({ ok: false, error: odLastReconnectHint || 'Not connected to OneDrive' });
      return;
    }
    const itemId = String(req.query['itemId'] || '').trim();
    if (!/^[A-Za-z0-9!_.-]{6,180}$/.test(itemId)) {
      res.status(400).json({ ok: false, error: 'Invalid OneDrive item id' });
      return;
    }
    try {
      const resp = await fetch(`https://graph.microsoft.com/v1.0/me/drive/items/${encodeURIComponent(itemId)}/content`, {
        headers: { Authorization: `Bearer ${valid.accessToken}` },
      });
      if (!resp.ok) {
        res.status(400).json({ ok: false, error: `Could not download OneDrive item (${resp.status})` });
        return;
      }
      const arr = new Uint8Array(await resp.arrayBuffer());
      res.json({
        ok: true,
        contentType: resp.headers.get('content-type') || 'application/octet-stream',
        contentBase64: Buffer.from(arr).toString('base64'),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not download OneDrive file';
      res.status(400).json({ ok: false, error: message });
    }
  });

  registerAdminAiRoutes(app, {
    isAllowedOrigin: (req: Request) => {
      const originHdr = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      if (!originHdr) return true;
      if (isAllowedRequestOrigin(originHdr)) return true;
      try {
        const parsedOrigin = new URL(originHdr);
        if (parsedOrigin.origin === 'https://abdume.github.io') return true;
        const hostHdr = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
        return Boolean(hostHdr && parsedOrigin.host.toLowerCase() === hostHdr.toLowerCase());
      } catch {
        return false;
      }
    },
    getReadOnlySecuritySnapshot: () => ({
      adminEmail: currentSecurityState.adminEmail || '',
      cyberSecurityCode: currentSecurityState.cyberSecurityCode || '',
      cyberSecurityManager: currentSecurityState.cyberSecurityManager || 'Abdulfeta',
      revokedCount: Object.keys(currentSecurityState.revokedUsers || {}).length,
      userRulesCount: Array.isArray(currentSecurityState.userAccessRules) ? currentSecurityState.userAccessRules.length : 0,
      folderLocksCount: Object.keys(currentSecurityState.folderLocks || {}).length,
      hasTelegramTokenConfigured: Boolean(
        currentSecurityState.notifyConfig?.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN,
      ),
    }),
    getReadOnlyActivitySnapshot: () => {
      const nowMs = Date.now();
      const users = Array.isArray(activityStore.users) ? activityStore.users : [];
      const logs = Array.isArray(activityStore.logs) ? activityStore.logs : [];
      return {
        totalTrackedUsers: users.length,
        blockedUsersCount: users.filter((u) => Boolean(u && u.blocked)).length,
        activeLast15mCount: users.filter((u) => {
          const t = u && u.lastSeen ? Date.parse(u.lastSeen) || 0 : 0;
          return t > 0 && nowMs - t <= 15 * 60 * 1000;
        }).length,
        recentLogsCount: logs.length,
        recentLogsSummary: logs.slice(0, 20).map((lg) => ({
          timestamp: String(lg.timestamp || ''),
          action: String(lg.action || ''),
          platform: String(lg.platform || lg.source || ''),
          botName: String(lg.botName || ''),
          summary: String(lg.summary || ''),
        })),
      };
    },
    getReadOnlyHealthLogs: () => {
      const logs = Array.isArray(activityStore.logs) ? activityStore.logs : [];
      return logs.slice(0, 400).map((lg) => ({
        timestamp: String(lg.timestamp || ''),
        action: String(lg.action || ''),
        platform: String(lg.platform || lg.source || ''),
        botName: String(lg.botName || ''),
        summary: String(lg.summary || ''),
      }));
    },
    synthesizeAmharicTts: (rawText: string) =>
      synthesizeTtsAudio(rawText, 'Kore', 'Warm, clear Ethiopian Amharic voice'),
    isUserRevoked: (email: string) => {
      const em = String(email || '').trim().toLowerCase();
      if (!em) return false;
      const rev = currentSecurityState.revokedUsers || {};
      if (Object.keys(rev).some((k) => k.trim().toLowerCase() === em)) return true;
      const users = Array.isArray(activityStore.users) ? activityStore.users : [];
      return users.some((u) => {
        if (!u || !u.blocked) return false;
        return String(u.actor || '').trim().toLowerCase() === em || String(u.label || '').trim().toLowerCase() === em;
      });
    },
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
            ...(process.env.DISABLE_HMR === 'true'
              ? { hmr: false, ws: false as const }
              : { hmr: true, ws: { server: httpServer } }),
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
