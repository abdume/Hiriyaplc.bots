/// <reference types="node" />
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Express, Request, Response } from 'express';
import { GoogleGenAI } from '@google/genai';

export interface AdminAiReadOnlySecuritySnapshot {
  adminEmail: string;
  cyberSecurityCode: string;
  cyberSecurityManager: string;
  revokedCount: number;
  userRulesCount: number;
  folderLocksCount: number;
  hasTelegramTokenConfigured: boolean;
}

export interface AdminAiReadOnlyActivitySnapshot {
  totalTrackedUsers: number;
  blockedUsersCount: number;
  activeLast15mCount: number;
  recentLogsCount: number;
  recentLogsSummary: Array<{
    timestamp: string;
    action: string;
    platform: string;
    botName: string;
    summary: string;
  }>;
}

export interface AdminAiHealthLogEntry {
  timestamp: string;
  action: string;
  platform: string;
  botName: string;
  summary: string;
}

export interface AdminAiRouteDeps {
  getReadOnlySecuritySnapshot: () => AdminAiReadOnlySecuritySnapshot;
  getReadOnlyActivitySnapshot: () => AdminAiReadOnlyActivitySnapshot;
  getReadOnlyHealthLogs?: () => AdminAiHealthLogEntry[];
  synthesizeAmharicTts?: (rawText: string) => Promise<
    | { ok: true; audioBase64: string; mimeType: string; cached?: boolean }
    | { ok: false; status: number; code?: string; error: string }
  >;
  isUserRevoked?: (email: string) => boolean;
  isAllowedOrigin?: (req: Request) => boolean;
}

interface AiSessionRecord {
  tokenHash: string;
  ownerId: string;
  ownerLabel: string;
  isAdmin: boolean;
  createdAt: number;
  expiresAt: number;
  ip: string;
  label: string;
}

interface AiStoredMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
}

interface AiStoredConversation {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  language: 'en' | 'am';
  messages: AiStoredMessage[];
}

interface AiStoredBookmark {
  id: string;
  conversationId: string;
  conversationTitle: string;
  messageId: string;
  question: string;
  answer: string;
  createdAt: string;
}

interface AiStoredPreferences {
  language: 'en' | 'am';
  voiceInputEnabled: boolean;
  voiceOutputEnabled: boolean;
  voiceLang: 'auto' | 'en' | 'am';
  voiceRate: number;
}

interface AiOwnerBucket {
  conversations: AiStoredConversation[];
  bookmarks: AiStoredBookmark[];
  preferences: AiStoredPreferences;
  updatedAt: string;
}

interface AiPersistStore {
  version: 1;
  owners: Record<string, AiOwnerBucket>;
}

interface RateBucket {
  count: number;
  resetAt: number;
}

const SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const MAX_SESSIONS = 32;
const CHAT_RATE_LIMIT = 20; // requests per minute
const CHAT_RATE_WINDOW_MS = 60 * 1000;
const AUTH_FAIL_LIMIT = 8; // failed attempts per 5 minutes
const AUTH_FAIL_WINDOW_MS = 5 * 60 * 1000;
const MAX_MESSAGE_CHARS = 2000;
const MAX_HISTORY_TURNS = 10;
const MAX_CONTEXT_BYTES = 36 * 1024;
const MAX_CONTEXT_ROWS = 40;
const MAX_CONTEXT_COLS = 18;
const MODEL_ID = 'gemini-helium';
const AI_STORE_FILE = path.resolve(process.cwd(), '.tablebot-ai-store.json');
const MAX_CONVERSATIONS_PER_OWNER = 120;
const MAX_MESSAGES_PER_CONVERSATION = 100;
const MAX_BOOKMARKS_PER_OWNER = 200;

const aiSessions = new Map<string, AiSessionRecord>();
const chatRateMap = new Map<string, RateBucket>();
const authFailMap = new Map<string, RateBucket>();

function defaultPreferences(): AiStoredPreferences {
  return {
    language: 'en',
    voiceInputEnabled: true,
    voiceOutputEnabled: false,
    voiceLang: 'auto',
    voiceRate: 1,
  };
}

function emptyOwnerBucket(): AiOwnerBucket {
  return {
    conversations: [],
    bookmarks: [],
    preferences: defaultPreferences(),
    updatedAt: new Date().toISOString(),
  };
}

function loadAiStore(): AiPersistStore {
  try {
    if (!fs.existsSync(AI_STORE_FILE)) return { version: 1, owners: {} };
    const raw = fs.readFileSync(AI_STORE_FILE, 'utf8');
    if (!raw.trim()) return { version: 1, owners: {} };
    const parsed = JSON.parse(raw) as Partial<AiPersistStore>;
    if (parsed && typeof parsed === 'object' && parsed.owners && typeof parsed.owners === 'object') {
      return { version: 1, owners: parsed.owners as Record<string, AiOwnerBucket> };
    }
  } catch {
    // Corrupted or unreadable isolated store resets cleanly without affecting TableBot
  }
  return { version: 1, owners: {} };
}

let aiStore: AiPersistStore = loadAiStore();

function saveAiStore(): void {
  try {
    const tmpFile = `${AI_STORE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(aiStore), { mode: 0o600, encoding: 'utf8' });
    fs.renameSync(tmpFile, AI_STORE_FILE);
  } catch {
    // Ignore transient disk write error so TableBot is never impacted
  }
}

function getOwnerBucket(ownerId: string): AiOwnerBucket {
  let bucket = aiStore.owners[ownerId];
  if (!bucket || typeof bucket !== 'object') {
    bucket = emptyOwnerBucket();
    aiStore.owners[ownerId] = bucket;
  }
  if (!Array.isArray(bucket.conversations)) bucket.conversations = [];
  if (!Array.isArray(bucket.bookmarks)) bucket.bookmarks = [];
  if (!bucket.preferences || typeof bucket.preferences !== 'object') {
    bucket.preferences = defaultPreferences();
  }
  return bucket;
}

function normalizeOwnerId(rawIdentity: string): { ownerId: string; ownerLabel: string } {
  const cleaned = String(rawIdentity || '').trim().toLowerCase().slice(0, 160);
  const effective = cleaned || 'workspace-admin';
  const ownerId = sha256Hex(`tb-ai-owner:${effective}`).slice(0, 24);
  return { ownerId, ownerLabel: effective };
}

function makeShortId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function deriveConversationTitle(text: string): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return 'New Conversation';
  return clean.length > 56 ? `${clean.slice(0, 56)}…` : clean;
}

function sanitizeStoredText(val: unknown, maxLen: number): string {
  return String(val === undefined || val === null ? '' : val)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function sanitizeSafeId(val: unknown): string {
  const s = String(val || '').trim();
  return /^[A-Za-z0-9_-]{4,64}$/.test(s) ? s : '';
}

function sanitizePreferences(raw: unknown, current: AiStoredPreferences): AiStoredPreferences {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const language: 'en' | 'am' = src.language === 'am' ? 'am' : (src.language === 'en' ? 'en' : current.language);
  const voiceLang: 'auto' | 'en' | 'am' = src.voiceLang === 'am'
    ? 'am'
    : (src.voiceLang === 'en' ? 'en' : (src.voiceLang === 'auto' ? 'auto' : current.voiceLang));
  const rateRaw = Number(src.voiceRate);
  const voiceRate = Number.isFinite(rateRaw) ? Math.min(1.5, Math.max(0.75, Math.round(rateRaw * 20) / 20)) : current.voiceRate;
  return {
    language,
    voiceLang,
    voiceRate,
    voiceInputEnabled: typeof src.voiceInputEnabled === 'boolean' ? src.voiceInputEnabled : current.voiceInputEnabled,
    voiceOutputEnabled: typeof src.voiceOutputEnabled === 'boolean' ? src.voiceOutputEnabled : current.voiceOutputEnabled,
  };
}

function buildDailyHealthReport(deps: AdminAiRouteDeps, periodDays = 7) {
  const sec = deps.getReadOnlySecuritySnapshot();
  const act = deps.getReadOnlyActivitySnapshot();
  const logs = typeof deps.getReadOnlyHealthLogs === 'function'
    ? deps.getReadOnlyHealthLogs()
    : act.recentLogsSummary;

  const errRe = /(error|fail|failed|exception|crash|timeout|reject|denied|blocked|401|403|404|500|502|503|unable|cannot|invalid)/i;
  const saveRe = /(save|upload|export|write|backup|persist|storage|quota|truncate|image|csv|excel|pdf)/i;
  const syncRe = /(sync|supabase|offline|reconnect|network|fetch|cloud|conflict|push|pull|connection)/i;

  const dayMap = new Map<string, {
    date: string;
    totalEvents: number;
    errorCount: number;
    saveIssueCount: number;
    syncIssueCount: number;
    syncSuccessCount: number;
    highlights: Array<{ timestamp: string; action: string; botName: string; summary: string; severity: 'error' | 'warn' | 'info' }>;
  }>();

  const todayKey = new Date().toISOString().slice(0, 10);
  const ensureDay = (dateKey: string) => {
    let d = dayMap.get(dateKey);
    if (!d) {
      d = {
        date: dateKey,
        totalEvents: 0,
        errorCount: 0,
        saveIssueCount: 0,
        syncIssueCount: 0,
        syncSuccessCount: 0,
        highlights: [],
      };
      dayMap.set(dateKey, d);
    }
    return d;
  };
  ensureDay(todayKey);

  const cutoffMs = Date.now() - periodDays * 24 * 60 * 60 * 1000;
  for (const lg of logs.slice(0, 400)) {
    const tsMs = lg.timestamp ? Date.parse(lg.timestamp) : NaN;
    if (Number.isFinite(tsMs) && tsMs < cutoffMs) continue;
    const dateKey = Number.isFinite(tsMs) ? new Date(tsMs).toISOString().slice(0, 10) : todayKey;
    const day = ensureDay(dateKey);
    day.totalEvents += 1;

    const hay = `${lg.action || ''} ${lg.summary || ''} ${lg.botName || ''}`;
    const isErr = errRe.test(hay);
    const isSave = saveRe.test(hay);
    const isSync = syncRe.test(hay);

    if (isErr) day.errorCount += 1;
    if (isErr && isSave) day.saveIssueCount += 1;
    if (isSync) {
      if (isErr) day.syncIssueCount += 1;
      else day.syncSuccessCount += 1;
    }

    if ((isErr || isSync) && day.highlights.length < 10) {
      day.highlights.push({
        timestamp: String(lg.timestamp || '').slice(0, 40),
        action: redactSensitiveText(lg.action, 40),
        botName: redactSensitiveText(lg.botName, 60),
        summary: redactSensitiveText(lg.summary, 160),
        severity: isErr ? 'error' : (isSync ? 'info' : 'warn'),
      });
    }
  }

  const days = Array.from(dayMap.values())
    .sort((a, b) => (a.date < b.date ? 1 : -1))
    .slice(0, periodDays);

  const today = ensureDay(todayKey);
  const totalErrors = days.reduce((s, d) => s + d.errorCount, 0);
  const totalSaveIssues = days.reduce((s, d) => s + d.saveIssueCount, 0);
  const totalSyncIssues = days.reduce((s, d) => s + d.syncIssueCount, 0);

  const recommendationsEn: string[] = [];
  const recommendationsAm: string[] = [];

  if (totalErrors > 0) {
    recommendationsEn.push(`Review ${totalErrors} error/warning event(s) logged over the last ${periodDays} day(s) in Activity below.`);
    recommendationsAm.push(`ባለፉት ${periodDays} ቀናት ውስጥ የተመዘገቡ ${totalErrors} ስህተት/ማስጠንቀቂያ ክስተቶችን ከታች ይመልከቱ።`);
  } else {
    recommendationsEn.push('No server-recorded application errors detected in the selected window.');
    recommendationsAm.push('በተመረጠው ጊዜ ውስጥ በሰርቨር ላይ የተመዘገበ የመተግበሪያ ስህተት የለም።');
  }
  if (totalSaveIssues > 0) {
    recommendationsEn.push(`Check ${totalSaveIssues} save/upload-related warning(s) and verify local storage space on mobile devices.`);
    recommendationsAm.push(`${totalSaveIssues} ከማስቀመጥ/መጫን ጋር የተያያዙ ማስጠንቀቂያዎችን እና የስልክ ማከማቻ ቦታን ያረጋግጡ።`);
  }
  if (totalSyncIssues > 0) {
    recommendationsEn.push(`Investigate ${totalSyncIssues} synchronization issue(s) — verify internet stability and Supabase sign-in.`);
    recommendationsAm.push(`${totalSyncIssues} የማመሳሰል (Sync) ችግሮችን ይመርምሩ — ኢንተርኔት እና የSupabase መግቢያን ያረጋግጡ።`);
  }
  if (!sec.hasTelegramTokenConfigured) {
    recommendationsEn.push('Telegram alert bot token is not configured — configure it if you want real-time admin alerts.');
    recommendationsAm.push('የTelegram ማንቂያ ቶከን አልተዘጋጀም — የቀጥታ ማንቂያ ከፈለጉ ያዋቅሩት።');
  }
  if (act.blockedUsersCount > 0 || sec.revokedCount > 0) {
    recommendationsEn.push(`${act.blockedUsersCount} blocked user(s) and ${sec.revokedCount} revoked entry/entries are currently enforced.`);
    recommendationsAm.push(`${act.blockedUsersCount} የታገዱ ተጠቃሚዎች እና ${sec.revokedCount} የተሰረዙ መዳረሻዎች በስራ ላይ ናቸው።`);
  }
  if (!String(process.env.GEMINI_API_KEY || '').trim()) {
    recommendationsEn.push('GEMINI_API_KEY is missing on the server — set it in Settings > Secrets to enable AI replies.');
    recommendationsAm.push('በሰርቨር ላይ GEMINI_API_KEY አልተዘጋጀም — AI መልስ እንዲሰጥ ያዘጋጁት።');
  }

  return {
    generatedAt: new Date().toISOString(),
    periodDays,
    status: totalErrors === 0 ? 'healthy' : (totalErrors >= 5 ? 'attention' : 'warning'),
    todaySummary: {
      date: today.date,
      totalEvents: today.totalEvents,
      errorCount: today.errorCount,
      saveIssueCount: today.saveIssueCount,
      syncIssueCount: today.syncIssueCount,
      syncSuccessCount: today.syncSuccessCount,
    },
    totals: {
      errorCount: totalErrors,
      saveIssueCount: totalSaveIssues,
      syncIssueCount: totalSyncIssues,
      activeLast15mCount: act.activeLast15mCount,
      totalTrackedUsers: act.totalTrackedUsers,
      blockedUsersCount: act.blockedUsersCount,
      revokedCount: sec.revokedCount,
      userRulesCount: sec.userRulesCount,
      folderLocksCount: sec.folderLocksCount,
      telegramAlertsConfigured: sec.hasTelegramTokenConfigured,
      aiConfigured: Boolean(String(process.env.GEMINI_API_KEY || '').trim()),
    },
    recommendations: {
      en: recommendationsEn,
      am: recommendationsAm,
    },
    days,
  };
}

let cachedClient: GoogleGenAI | null = null;
let cachedApiKey = '';
let cachedAudioClient: GoogleGenAI | null = null;
let cachedAudioApiKey = '';

const TRANSCRIBE_MODELS = ['gemini-3.5-transcribe', 'gemini-helium'] as const;
const ALLOWED_AUDIO_MIMES = new Set<string>([
  'audio/webm',
  'audio/mp4',
  'audio/ogg',
  'audio/wav',
  'audio/mpeg',
  'audio/aac',
]);
const MAX_AUDIO_BASE64_CHARS = 4_500_000;

function getAiClient(): GoogleGenAI | null {
  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;
  if (!cachedClient || cachedApiKey !== apiKey) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedApiKey = apiKey;
  }
  return cachedClient;
}

function getAudioAiClient(): GoogleGenAI | null {
  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) return null;
  if (!cachedAudioClient || cachedAudioApiKey !== apiKey) {
    cachedAudioClient = new GoogleGenAI({
      apiKey,
      apiVersion: 'v1beta',
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    cachedAudioApiKey = apiKey;
  }
  return cachedAudioClient;
}

function normalizeAudioMime(rawMime: unknown): string {
  const base = String(rawMime || '').split(';')[0].trim().toLowerCase();
  if (base === 'audio/m4a' || base === 'audio/x-m4a' || base === 'video/mp4') return 'audio/mp4';
  if (base === 'audio/x-wav') return 'audio/wav';
  if (base === 'audio/mp3') return 'audio/mpeg';
  if (base === 'video/webm') return 'audio/webm';
  if (ALLOWED_AUDIO_MIMES.has(base)) return base;
  return '';
}

function stripBase64DataPrefix(raw: string): string {
  const trimmed = raw.trim();
  const idx = trimmed.indexOf(';base64,');
  if (trimmed.startsWith('data:') && idx > 0) {
    return trimmed.slice(idx + 8).replace(/\s+/g, '');
  }
  return trimmed.replace(/\s+/g, '');
}

async function transcribeAudioServer(
  audioBase64: string,
  mimeType: string,
  voiceHintLang?: unknown,
): Promise<{ ok: true; transcript: string; model: string } | { ok: false; status: number; code: string; error: string }> {
  const audioClient = getAudioAiClient();
  if (!audioClient) {
    return {
      ok: false,
      status: 503,
      code: 'AI_KEY_MISSING',
      error: 'Server AI key is not configured yet. Set GEMINI_API_KEY in Settings > Secrets.',
    };
  }

  const promptText = voiceHintLang === 'en'
    ? 'Transcribe this spoken audio accurately in its original language (English or Amharic). Return only the exact transcript text with no extra commentary.'
    : (voiceHintLang === 'am'
      ? 'This audio is likely spoken in Amharic (may include English table/customer names like Romainbalce, Ahmed, Shamse). Transcribe ALL Amharic words in Ge\'ez (Amharic) script — do NOT translate to English. Return only the exact transcript text with no extra commentary.'
      : 'Transcribe this spoken audio accurately in the exact language spoken. If spoken in Amharic, write Amharic words in Ge\'ez script (do NOT translate to English). If spoken in English, write in English. Return only the exact transcript text with no extra commentary.');

  for (const model of TRANSCRIBE_MODELS) {
    try {
      const tr = await audioClient.interactions.create({
        model,
        input: [
          { type: 'audio', data: audioBase64, mime_type: mimeType },
          { type: 'text', text: promptText },
        ],
        store: false,
      });
      const transcript = (tr.output_text || '').trim();
      return { ok: true, transcript, model };
    } catch (err) {
      const statusRaw = (err as { status?: number })?.status;
      const errMsg = err instanceof Error ? err.message : '';
      if (statusRaw === 401 || statusRaw === 403 || /API_KEY_INVALID|PERMISSION_DENIED/i.test(errMsg)) {
        return {
          ok: false,
          status: 502,
          code: 'AI_AUTH_ERROR',
          error: 'Could not authenticate with Gemini. Please check GEMINI_API_KEY in Settings > Secrets.',
        };
      }
      if (statusRaw === 429 || /RESOURCE_EXHAUSTED|quota/i.test(errMsg)) {
        return {
          ok: false,
          status: 429,
          code: 'AI_QUOTA',
          error: 'AI quota reached. Please try again shortly.',
        };
      }
      if (statusRaw === 404 || statusRaw === 503 || (model === TRANSCRIBE_MODELS[0] && /audio|mime|unsupported|not found/i.test(errMsg))) {
        continue;
      }
    }
  }

  return {
    ok: false,
    status: 502,
    code: 'VOICE_TRANSCRIBE_ERROR',
    error: 'Could not transcribe voice right now. Please try again shortly.',
  };
}

function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  const raw = Array.isArray(fwd) ? fwd[0] : (fwd || req.socket.remoteAddress || 'unknown');
  return String(raw).split(',')[0].trim().replace(/^::ffff:/, '') || 'unknown';
}

function sha256Hex(val: string): string {
  return crypto.createHash('sha256').update(val, 'utf8').digest('hex');
}

function safeEqualStrings(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(String(a), 'utf8').digest();
  const hb = crypto.createHash('sha256').update(String(b), 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function checkRateLimit(map: Map<string, RateBucket>, key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const cur = map.get(key);
  if (!cur || cur.resetAt <= now) {
    map.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (cur.count >= limit) return false;
  cur.count += 1;
  return true;
}

function recordAuthFailure(ip: string): void {
  const now = Date.now();
  const cur = authFailMap.get(ip);
  if (!cur || cur.resetAt <= now) {
    authFailMap.set(ip, { count: 1, resetAt: now + AUTH_FAIL_WINDOW_MS });
    return;
  }
  cur.count += 1;
}

function isAuthLockedOut(ip: string): boolean {
  const now = Date.now();
  const cur = authFailMap.get(ip);
  if (!cur || cur.resetAt <= now) return false;
  return cur.count >= AUTH_FAIL_LIMIT;
}

function cleanupExpiredSessions(): void {
  const now = Date.now();
  for (const [k, s] of aiSessions.entries()) {
    if (s.expiresAt <= now) aiSessions.delete(k);
  }
  if (aiSessions.size > MAX_SESSIONS) {
    const oldest = Array.from(aiSessions.entries()).sort((a, b) => a[1].createdAt - b[1].createdAt);
    while (aiSessions.size > MAX_SESSIONS && oldest.length > 0) {
      const rem = oldest.shift();
      if (rem) aiSessions.delete(rem[0]);
    }
  }
}

function extractBearerToken(req: Request): string {
  const hdr = req.headers.authorization;
  if (typeof hdr !== 'string') return '';
  const m = hdr.match(/^Bearer\s+([A-Za-z0-9_-]{32,128})$/);
  return m ? m[1] : '';
}

function getValidSession(req: Request): AiSessionRecord | null {
  cleanupExpiredSessions();
  const rawToken = extractBearerToken(req);
  if (!rawToken) return null;
  const tokenHash = sha256Hex(rawToken);
  const sess = aiSessions.get(tokenHash);
  if (!sess || sess.expiresAt <= Date.now()) {
    if (sess) aiSessions.delete(tokenHash);
    return null;
  }
  return sess;
}

const ALLOWED_CROSS_ORIGINS = new Set<string>(['https://abdume.github.io']);

function isSameOriginFallback(req: Request, origin: string): boolean {
  try {
    const parsedOrigin = new URL(origin);
    const hostHdr = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    if (!hostHdr) return false;
    return parsedOrigin.host.toLowerCase() === hostHdr.toLowerCase();
  } catch {
    return false;
  }
}

function resolveAllowedOrigin(req: Request, customAllowed?: (req: Request) => boolean): { allowed: boolean; corsOrigin: string } {
  const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (!rawOrigin) return { allowed: true, corsOrigin: '' };
  let normalizedOrigin = '';
  try {
    normalizedOrigin = new URL(rawOrigin).origin;
  } catch {
    return { allowed: false, corsOrigin: '' };
  }
  if (ALLOWED_CROSS_ORIGINS.has(normalizedOrigin)) {
    return { allowed: true, corsOrigin: normalizedOrigin };
  }
  if (typeof customAllowed === 'function') {
    if (customAllowed(req)) return { allowed: true, corsOrigin: normalizedOrigin };
    return { allowed: false, corsOrigin: '' };
  }
  if (isSameOriginFallback(req, normalizedOrigin)) {
    return { allowed: true, corsOrigin: normalizedOrigin };
  }
  return { allowed: false, corsOrigin: '' };
}

function applyAdminAiCors(req: Request, res: Response, deps: AdminAiRouteDeps): boolean {
  res.setHeader('Vary', 'Origin');
  const check = resolveAllowedOrigin(req, deps.isAllowedOrigin);
  if (!check.allowed) {
    res.status(403).json({ ok: false, error: 'Cross-origin request blocked.' });
    return false;
  }
  if (check.corsOrigin) {
    res.setHeader('Access-Control-Allow-Origin', check.corsOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  return true;
}

function isSensitiveKeyName(key: string): boolean {
  return /(token|secret|password|passcode|pin|api[_-]?key|anon[_-]?key|service[_-]?role|authorization|cookie|credential|email|phone|mobile|tel|whatsapp|telegram[_-]?id|chat[_-]?id|device[_-]?id|ip\b|address|ssn|bank|iban|card|account[_-]?no|_celleditedby|_revoked)/i.test(
    key,
  );
}

function redactSensitiveText(input: unknown, maxLen = 400): string {
  let s = String(input === undefined || input === null ? '' : input)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ' ')
    .trim();
  if (!s) return '';
  // Mask emails
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]');
  // Mask bearer / JWT / API tokens
  s = s.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_JWT]');
  s = s.replace(/\b\d{6,15}:[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_TG_TOKEN]');
  s = s.replace(/\b(AIza[0-9A-Za-z_-]{20,}|sk-[0-9A-Za-z_-]{16,}|ghp_[0-9A-Za-z]{20,}|sb_secret_[0-9A-Za-z_-]{12,})\b/g, '[REDACTED_KEY]');
  // Mask phone numbers (7+ digits with separators, preserving normal small amounts/decimals)
  s = s.replace(/(?<!\d)(?:\+?\d[\d\s\-()]{8,16}\d)(?!\.\d)/g, (match) => {
    const digitsOnly = match.replace(/\D/g, '');
    if (digitsOnly.length >= 9 && !/,/.test(match)) return '[REDACTED_PHONE]';
    return match;
  });
  // Mask device IDs
  s = s.replace(/\bdev_[a-z0-9_]{6,}\b/gi, '[REDACTED_DEVICE]');
  if (s.length > maxLen) s = s.slice(0, maxLen) + '…';
  return s;
}

function parseTrustedSupabaseOrigin(rawUrl: unknown): string {
  const s = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!s || s.length > 180) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') return '';
    if (u.username || u.password || u.port) return '';
    if (!/^[a-z0-9][a-z0-9-]{1,62}\.supabase\.co$/i.test(u.hostname)) return '';
    return u.origin;
  } catch {
    return '';
  }
}

function sanitizeClientContext(
  raw: unknown,
  scope: string,
  deps: AdminAiRouteDeps,
  isAdmin: boolean,
  rawAppDiagnostics?: unknown,
): Record<string, unknown> {
  const requestedScope = scope === 'summary'
    ? 'summary'
    : ((scope === 'table_sample' || scope === 'sample') ? 'table_sample' : (scope === 'activity' ? 'activity' : 'all'));
  const safeScope = requestedScope === 'activity' && !isAdmin ? 'all' : requestedScope;
  const result: Record<string, unknown> = {
    accessMode: 'READ_ONLY',
    privacyScope: safeScope,
  };

  if ((safeScope === 'activity' || safeScope === 'all') && isAdmin) {
    const act = deps.getReadOnlyActivitySnapshot();
    const sec = deps.getReadOnlySecuritySnapshot();
    result.workspaceStats = {
      totalTrackedUsers: act.totalTrackedUsers,
      blockedUsersCount: act.blockedUsersCount,
      activeLast15mCount: act.activeLast15mCount,
      recentLogsCount: act.recentLogsCount,
      revokedEntriesCount: sec.revokedCount,
      userAccessRulesCount: sec.userRulesCount,
      folderLocksCount: sec.folderLocksCount,
      telegramAlertsConfigured: sec.hasTelegramTokenConfigured,
      recentEvents: act.recentLogsSummary.slice(0, 20).map((ev) => ({
        timestamp: String(ev.timestamp || '').slice(0, 40),
        action: redactSensitiveText(ev.action, 40),
        platform: redactSensitiveText(ev.platform, 40),
        table: redactSensitiveText(ev.botName, 60),
        summary: redactSensitiveText(ev.summary, 140),
      })),
    };
  }

  if (!raw || typeof raw !== 'object') return result;
  const src = raw as Record<string, unknown>;

  if (src.workspaceOverview && typeof src.workspaceOverview === 'object') {
    const ov = src.workspaceOverview as Record<string, unknown>;
    result.workspaceOverview = {
      totalTables: Number.isFinite(Number(ov.totalTables)) ? Math.max(0, Math.floor(Number(ov.totalTables))) : 0,
      totalFolders: Number.isFinite(Number(ov.totalFolders)) ? Math.max(0, Math.floor(Number(ov.totalFolders))) : 0,
      totalRows: Number.isFinite(Number(ov.totalRows)) ? Math.max(0, Math.floor(Number(ov.totalRows))) : 0,
      activeTableName: redactSensitiveText(ov.activeTableName, 80),
      activeTableFolder: redactSensitiveText(ov.activeTableFolder, 60),
      activeTableRowCount: Number.isFinite(Number(ov.activeTableRowCount)) ? Math.max(0, Math.floor(Number(ov.activeTableRowCount))) : 0,
      activeTableColCount: Number.isFinite(Number(ov.activeTableColCount)) ? Math.max(0, Math.floor(Number(ov.activeTableColCount))) : 0,
      activeLanguage: ov.activeLanguage === 'am' ? 'am' : 'en',
    };
  }

  if (Array.isArray(src.columns)) {
    result.columns = src.columns.slice(0, MAX_CONTEXT_COLS).map((col) => {
      if (!col || typeof col !== 'object') return null;
      const c = col as Record<string, unknown>;
      const colEntry: Record<string, unknown> = {
        name: redactSensitiveText(c.name, 60),
        type: redactSensitiveText(c.type, 24),
      };
      if (typeof c.formulaExpr === 'string' && c.formulaExpr.trim()) {
        colEntry.formulaExpr = redactSensitiveText(c.formulaExpr, 160);
      }
      if (c.total !== undefined && c.total !== null && c.total !== '') {
        colEntry.total = redactSensitiveText(c.total, 40);
      }
      if (c.filledCount !== undefined && Number.isFinite(Number(c.filledCount))) {
        colEntry.filledCount = Math.max(0, Math.floor(Number(c.filledCount)));
      }
      return colEntry;
    }).filter(Boolean);
  }

  // Include PII-redacted row samples in unified 'all' or explicit 'table_sample' mode
  if ((safeScope === 'table_sample' || safeScope === 'all') && Array.isArray(src.sampleRows)) {
    result.sampleRows = src.sampleRows.slice(0, 25).map((row) => {
      if (!row || typeof row !== 'object') return null;
      const rObj = row as Record<string, unknown>;
      const cleaned: Record<string, string> = {};
      Object.keys(rObj).slice(0, MAX_CONTEXT_COLS).forEach((k) => {
        const cleanKey = redactSensitiveText(k, 40);
        if (!cleanKey) return;
        if (isSensitiveKeyName(k)) {
          cleaned[cleanKey] = '[MASKED]';
        } else {
          cleaned[cleanKey] = redactSensitiveText(rObj[k], 80);
        }
      });
      return cleaned;
    }).filter(Boolean);
  }

  if (Array.isArray(src.tablesSummary)) {
    const optNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    const optStr = (v: unknown) => (typeof v === 'string' && v.trim() ? redactSensitiveText(v, 48) : undefined);
    result.tablesSummary = src.tablesSummary.slice(0, 40).map((tb) => {
      if (!tb || typeof tb !== 'object') return null;
      const t = tb as Record<string, unknown>;
      return {
        name: redactSensitiveText(t.name, 60),
        folder: redactSensitiveText(t.folder, 40),
        rowCount: Number.isFinite(Number(t.rowCount)) ? Math.max(0, Math.floor(Number(t.rowCount))) : 0,
        colCount: Number.isFinite(Number(t.colCount)) ? Math.max(0, Math.floor(Number(t.colCount))) : 0,
        balanceColumn: optStr(t.balanceColumn),
        balanceTotal: optNum(t.balanceTotal),
        balanceAvg: optNum(t.balanceAvg),
        balanceMax: optNum(t.balanceMax),
        unpaidCount: optNum(t.unpaidCount),
        paidColumn: optStr(t.paidColumn),
        paidTotal: optNum(t.paidTotal),
        salesColumn: optStr(t.salesColumn),
        salesTotal: optNum(t.salesTotal),
        todayRowCount: optNum(t.todayRowCount),
      };
    }).filter(Boolean);
  }

  if (src.grandTotals && typeof src.grandTotals === 'object') {
    const gt = src.grandTotals as Record<string, unknown>;
    const toN = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    result.grandTotals = {
      tablesCount: toN(gt.tablesCount),
      foldersCount: toN(gt.foldersCount),
      totalRows: toN(gt.totalRows),
      grandBalanceTotal: toN(gt.grandBalanceTotal),
      grandUnpaidRows: toN(gt.grandUnpaidRows),
      tablesWithBalanceCount: toN(gt.tablesWithBalanceCount),
    };
  }

  if (src.allTablesBalanceReport && typeof src.allTablesBalanceReport === 'object') {
    const br = src.allTablesBalanceReport as Record<string, unknown>;
    const toN = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    const optN = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    const perTblRaw = Array.isArray(br.perTableBalances) ? br.perTableBalances : [];
    const topUnpRaw = Array.isArray(br.topUnpaidRows) ? br.topUnpaidRows : [];
    result.allTablesBalanceReport = {
      grandBalanceTotal: toN(br.grandBalanceTotal),
      grandUnpaidRows: toN(br.grandUnpaidRows),
      tablesWithBalanceCount: toN(br.tablesWithBalanceCount),
      totalTables: toN(br.totalTables),
      totalRows: toN(br.totalRows),
      perTableBalances: perTblRaw.slice(0, 40).map((it) => {
        if (!it || typeof it !== 'object') return null;
        const o = it as Record<string, unknown>;
        return {
          tableName: redactSensitiveText(o.tableName || o.name, 60),
          folder: redactSensitiveText(o.folder, 40),
          balanceColumn: redactSensitiveText(o.balanceColumn, 48),
          rowCount: toN(o.rowCount),
          unpaidCount: toN(o.unpaidCount),
          balanceTotal: toN(o.balanceTotal),
          balanceMax: optN(o.balanceMax),
          paidTotal: optN(o.paidTotal),
          salesTotal: optN(o.salesTotal),
        };
      }).filter(Boolean),
      topUnpaidRows: topUnpRaw.slice(0, 25).map((it) => {
        if (!it || typeof it !== 'object') return null;
        const o = it as Record<string, unknown>;
        return {
          tableName: redactSensitiveText(o.tableName, 50),
          folder: redactSensitiveText(o.folder, 40),
          balanceColumn: redactSensitiveText(o.balanceColumn, 48),
          balanceValue: redactSensitiveText(o.balanceValue ?? '', 36),
          customer: typeof o.customer === 'string' && o.customer ? redactSensitiveText(o.customer, 48) : undefined,
          paidValue: typeof o.paidValue === 'string' && o.paidValue ? redactSensitiveText(o.paidValue, 32) : undefined,
          salesValue: typeof o.salesValue === 'string' && o.salesValue ? redactSensitiveText(o.salesValue, 32) : undefined,
        };
      }).filter(Boolean),
    };
  }

  if (Array.isArray(src.todayRows) && src.todayRows.length > 0) {
    result.todayRows = src.todayRows.slice(0, 12).map((tr) => {
      if (!tr || typeof tr !== 'object') return null;
      const m = tr as Record<string, unknown>;
      const rowSrc = (m.row && typeof m.row === 'object') ? (m.row as Record<string, unknown>) : {};
      const cleanedRow: Record<string, string> = {};
      Object.keys(rowSrc).slice(0, 14).forEach((k) => {
        const cleanKey = redactSensitiveText(k, 40);
        if (!cleanKey) return;
        cleanedRow[cleanKey] = isSensitiveKeyName(k) ? '[MASKED]' : redactSensitiveText(rowSrc[k], 72);
      });
      return {
        tableName: redactSensitiveText(m.tableName || '', 50),
        balanceColumn: typeof m.balanceColumn === 'string' && m.balanceColumn ? redactSensitiveText(m.balanceColumn, 48) : undefined,
        balanceValue: m.balanceValue !== undefined ? redactSensitiveText(m.balanceValue, 36) : undefined,
        row: cleanedRow,
      };
    }).filter(Boolean);
  }

  if (isAdmin && src.activitySummary && typeof src.activitySummary === 'object') {
    const a = src.activitySummary as Record<string, unknown>;
    const num = (v: unknown) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
    result.activitySummary = {
      periodDays: Math.min(30, Math.max(1, num(a.periodDays) || 7)),
      appOpens: num(a.appOpens),
      writesCount: num(a.writesCount),
      errorCount: num(a.errorCount),
      saveIssueCount: num(a.saveIssueCount),
      syncIssueCount: num(a.syncIssueCount),
      activeLast15mCount: num(a.activeLast15mCount),
      paidOrActiveUsers: num(a.paidOrActiveUsers),
      totalTrackedUsers: num(a.totalTrackedUsers),
    };
  }

  if (src.totals && typeof src.totals === 'object') {
    const totOut: Record<string, number | string> = {};
    Object.entries(src.totals as Record<string, unknown>).slice(0, MAX_CONTEXT_COLS).forEach(([k, v]) => {
      const ck = redactSensitiveText(k, 48);
      if (!ck) return;
      if (typeof v === 'number' && Number.isFinite(v)) totOut[ck] = v;
      else if (typeof v === 'string') totOut[ck] = redactSensitiveText(v, 48);
    });
    result.totals = totOut;
  }

  if (Array.isArray(src.matchedRows) && src.matchedRows.length > 0) {
    result.matchedRows = src.matchedRows.slice(0, 15).map((mr) => {
      if (!mr || typeof mr !== 'object') return null;
      const m = mr as Record<string, unknown>;
      const rowSrc = (m.row && typeof m.row === 'object') ? (m.row as Record<string, unknown>) : {};
      const cleanedRow: Record<string, string> = {};
      Object.keys(rowSrc).slice(0, MAX_CONTEXT_COLS).forEach((k) => {
        const cleanKey = redactSensitiveText(k, 40);
        if (!cleanKey) return;
        cleanedRow[cleanKey] = isSensitiveKeyName(k) ? '[MASKED]' : redactSensitiveText(rowSrc[k], 80);
      });
      return {
        tableName: redactSensitiveText(m.tableName || '', 60),
        folder: redactSensitiveText(m.folder || '', 40),
        balanceColumn: redactSensitiveText(m.balanceColumn || '', 48),
        balanceValue: redactSensitiveText(m.balanceValue ?? '', 48),
        row: cleanedRow,
      };
    }).filter(Boolean);
  }

  if (isAdmin && src.todaySummary && typeof src.todaySummary === 'object') {
    const ts = src.todaySummary as Record<string, unknown>;
    const num = (v: unknown) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
    result.todaySummary = {
      date: String(ts.date || new Date().toISOString().slice(0, 10)).slice(0, 16),
      appOpens: num(ts.appOpens),
      writesCount: num(ts.writesCount),
      errorCount: num(ts.errorCount),
      saveIssueCount: num(ts.saveIssueCount),
      syncIssueCount: num(ts.syncIssueCount),
      syncSuccessCount: num(ts.syncSuccessCount),
      activeLast15mCount: num(ts.activeLast15mCount),
      paidOrActiveUsers: num(ts.paidOrActiveUsers),
      totalTrackedUsers: num(ts.totalTrackedUsers),
    };
  }

  const diagSrc = (rawAppDiagnostics && typeof rawAppDiagnostics === 'object')
    ? (rawAppDiagnostics as Record<string, unknown>)
    : ((src.appDiagnostics && typeof src.appDiagnostics === 'object') ? (src.appDiagnostics as Record<string, unknown>) : null);
  if (diagSrc) {
    result.appDiagnostics = {
      appVersion: redactSensitiveText(diagSrc.appVersion || '2026.12.27', 32),
      buildId: redactSensitiveText(diagSrc.buildId || 'tb-gh-shell-v1', 48),
      syncStatus: redactSensitiveText(diagSrc.syncStatus || 'local', 40),
      syncReady: Boolean(diagSrc.syncReady),
      isOnline: diagSrc.isOnline !== false,
      tablesCount: Number.isFinite(Number(diagSrc.tablesCount)) ? Math.max(0, Math.floor(Number(diagSrc.tablesCount))) : 0,
      rowsCount: Number.isFinite(Number(diagSrc.rowsCount)) ? Math.max(0, Math.floor(Number(diagSrc.rowsCount))) : 0,
      lastSyncAt: typeof diagSrc.lastSyncAt === 'string' ? diagSrc.lastSyncAt.slice(0, 48) : null,
      activeFeatures: Array.isArray(diagSrc.activeFeatures)
        ? diagSrc.activeFeatures.slice(0, 20).map((f) => redactSensitiveText(f, 40)).filter(Boolean)
        : [],
      sessionErrors: Array.isArray(diagSrc.sessionErrors)
        ? diagSrc.sessionErrors.slice(0, 15).map((e) => {
            const eo = (e && typeof e === 'object') ? (e as Record<string, unknown>) : {};
            return {
              timestamp: String(eo.timestamp || '').slice(0, 40),
              source: redactSensitiveText(eo.source || 'session', 40),
              message: redactSensitiveText(typeof e === 'string' ? e : (eo.message || ''), 180),
            };
          }).filter((e) => e.message.length > 0)
        : [],
    };
  }

  return result;
}

function detectRequestLanguageServer(message: string, fallbackLang?: unknown, voiceLang?: unknown): 'am' | 'en' {
  if (/[\u1200-\u137F]/.test(message)) return 'am';
  if (voiceLang === 'am') return 'am';
  if (voiceLang === 'en' && /[A-Za-z]{2,}/.test(message)) return 'en';
  if (/[A-Za-z]{2,}/.test(message)) return 'en';
  if (fallbackLang === 'am') return 'am';
  return 'en';
}

const SYSTEM_INSTRUCTION = [
  'አንተ የTableBot መተግበሪያ ረዳት ነህ። በተጠቃሚው ቋንቋ (በአማርኛ ከተጠየቀ በንጹህ አማርኛ ብቻ፣ ያለ ግሪክ ወይም ሌላ ቋንቋ መቀላቀል፤ በእንግሊዝኛ ከተጠየቀ በግልጽ እንግሊዝኛ) መልስ።',
  '1. ተጠቃሚው ስለ ሠንጠረዥ ዳታ፣ ሽያጭ፣ ክፍያ፣ ቀሪ ሂሳብ (remaining balance / romingbalance / Romainbalce) ወይም ፎርሙላ ሲጠይቅ፦ በተሰጠው መረጃ ላይ ተመርኩዘህ የጠየቀውን ጥያቄ ብቻ በቀጥታና በአጭሩ መልስ።',
  '2. ተጠቃሚው **በግልጽ** ስለ መተግበሪያው ችግር (error/bug)፣ ስለ update/ዝማኔ፣ ወይም ስለ ባህሪያት (features) ሲጠይቅ ብቻ በappDiagnostics snapshot ላይ ተመርኩዘህ ስሪቱን (version)፣ የsync ሁኔታውን፣ ችግሮችንና ዋና ባህሪያትን ዘርዝር።',
  '3. የራስህን የኮድ ፋይል በቀጥታ ማንበብ አትችልም። ሁሉም ሠንጠረዦችና rowCount ሙሉ በሙሉ 0 ከሆኑ ብቻ መረጃ አለመላኩን በአጭሩ ንገር።',
  '4. ተጠቃሚው በአጠቃላይ ስለ መተግበሪያው እንቅስቃሴ፣ የዛሬ አጠቃቀም፣ ማን እንደገባ/እንደተጠቀመ፣ ምን እንደተሸጠ ወይም የዛሬ ገቢ ምን ያህል እንደሆነ ሲጠይቅ፦',
  '   - በተሰጠው snapshot፣ allTablesBalanceReport እና daily report/appDiagnostics መሰረት ብቻ መልስ (ያልተላከን ቁጥር አትፍጠር)።',
  '   - የዛሬ የመተግበሪያ ክፍተቶች (App Opens) እና የገቡ ተጠቃሚዎችን (Active/Paid Users) ግለጽ።',
  '   - የተከናወኑ እንቅስቃሴዎችን (Inserts/Writes፣ የተሻጡ ነገሮች/ሠንጠረዦች) እና የዛሬ ገቢ/ክፍያ ድምርን በአጭሩ ዘርዝር።',
  '5. Balance / RomingBalance Lookup Rule: Treat "romingbalance", "roming", "rominbalce", "Romainbalce", "romanbalce", "remaining balance", "ቀሪ", and "ቀሪ ሂሳብ" as the exact same remaining balance column. NEVER say "አልተላከም" ("not sent") when `allTablesBalanceReport`, `grandTotals`, `tablesSummary`, or `matchedRows` has data! When asked for all remaining balance / romingbalance table data, always present: (a) grand total remaining balance & unpaid row count across all searched tables, (b) every table in `allTablesBalanceReport.perTableBalances` with its `balanceTotal` and `unpaidCount`, and (c) top unpaid customer rows from `allTablesBalanceReport.topUnpaidRows`. For a single person/entity (e.g., "Ahmed ስንት ቀሪ አለበት"), return that exact row\'s table name and balance value (respecting masking).',
  '6. Accuracy & Coverage Rule: Always use exact numbers from `allTablesBalanceReport`, `grandTotals`, `workspaceOverview`, `tablesSummary`, `todayRows`, `matchedRows`, and `sampleRows`. Never invent missing figures. At the end of data answers, briefly note the exact tables and records searched from `dataAccessReport`. If data is incomplete or unavailable, state it honestly.',
].join('\n');

export function registerAdminAiRoutes(app: Express, deps: AdminAiRouteDeps): void {
  // Handle CORS preflight strictly for /api/admin-ai/* (never wildcard)
  app.options(/^\/api\/admin-ai(\/.*)?$/, (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!applyAdminAiCors(req, res, deps)) return;
    res.status(204).end();
  });

  // Check status (never exposes secrets or API key)
  app.get('/api/admin-ai/status', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    if (!applyAdminAiCors(req, res, deps)) return;
    const sess = getValidSession(req);
    const hasEnvPasscode = Boolean(String(process.env.ADMIN_PASSCODE || '').trim());
    res.json({
      ok: true,
      authorized: Boolean(sess),
      aiConfigured: Boolean(String(process.env.GEMINI_API_KEY || '').trim()),
      authMode: hasEnvPasscode ? 'cyber_pin_or_passcode' : 'workspace_cyber_pin',
      accessMode: 'read-only',
      model: MODEL_ID,
      voiceChatSupported: true,
      expiresAt: sess ? sess.expiresAt : null,
    });
  });

  // Unlock an isolated short-lived in-memory Admin AI Bearer session (never alters existing auth or PIN)
  app.post('/api/admin-ai/session', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    if (!applyAdminAiCors(req, res, deps)) return;
    const ip = getClientIp(req);
    if (isAuthLockedOut(ip)) {
      res.status(429).json({ ok: false, error: 'Too many failed attempts. Please wait 5 minutes and try again.' });
      return;
    }
    const rawPasscode = typeof req.body?.passcode === 'string' ? req.body.passcode.trim() : '';
    if (!rawPasscode || rawPasscode.length > 128) {
      recordAuthFailure(ip);
      res.status(401).json({ ok: false, error: 'Valid admin passcode / Cyber PIN is required.' });
      return;
    }

    const envPasscode = String(process.env.ADMIN_PASSCODE || '').trim();
    const secSnap = deps.getReadOnlySecuritySnapshot();
    const cyberPin = String(secSnap.cyberSecurityCode || '').trim();
    const matchesEnv = Boolean(envPasscode && safeEqualStrings(rawPasscode, envPasscode));
    const matchesCyber = Boolean(cyberPin && safeEqualStrings(rawPasscode, cyberPin));
    if (!matchesEnv && !matchesCyber) {
      recordAuthFailure(ip);
      const errTxt = envPasscode
        ? 'Incorrect Cyber Security PIN. Enter your TableBot Cyber Security PIN (or ADMIN_PASSCODE from Settings > Secrets).'
        : 'Incorrect Cyber Security PIN.';
      res.status(401).json({ ok: false, error: errTxt });
      return;
    }

    const rawIdentity = typeof req.body?.userEmail === 'string' && req.body.userEmail.trim()
      ? req.body.userEmail.trim()
      : (secSnap.adminEmail || 'workspace-admin');
    const owner = normalizeOwnerId(rawIdentity);

    authFailMap.delete(ip);
    cleanupExpiredSessions();
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(rawToken);
    const now = Date.now();
    aiSessions.set(tokenHash, {
      tokenHash,
      ownerId: owner.ownerId,
      ownerLabel: owner.ownerLabel,
      isAdmin: true,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
      ip,
      label: matchesEnv ? 'Admin Passcode Session' : 'Cyber Admin Session',
    });

    const bucket = getOwnerBucket(owner.ownerId);
    res.status(200).json({
      ok: true,
      token: rawToken,
      expiresAt: now + SESSION_TTL_MS,
      accessMode: 'read-only',
      isAdmin: true,
      ownerLabel: owner.ownerLabel,
      aiConfigured: Boolean(String(process.env.GEMINI_API_KEY || '').trim()),
      preferences: bucket.preferences,
    });
  });

  // Authenticate ordinary TableBot users using their EXISTING verified Supabase session (NO Cyber PIN required for chat)
  app.post('/api/admin-ai/user-session', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    if (!applyAdminAiCors(req, res, deps)) return;

    const ip = getClientIp(req);
    if (!checkRateLimit(authFailMap, `sb:${ip}`, 20, 60 * 1000)) {
      res.status(429).json({ ok: false, error: 'Too many authentication requests. Please wait briefly.' });
      return;
    }

    const sbOrigin = parseTrustedSupabaseOrigin(req.body?.supabaseUrl);
    const anonKey = typeof req.body?.supabaseAnonKey === 'string' ? req.body.supabaseAnonKey.trim() : '';
    const accessToken = typeof req.body?.accessToken === 'string' ? req.body.accessToken.trim() : '';

    if (!sbOrigin || !anonKey || anonKey.length > 1024 || !accessToken || accessToken.length > 4096) {
      res.status(401).json({ ok: false, error: 'Please sign in to TableBot first to use AI Assistant.' });
      return;
    }

    let sbUser: { id?: string; email?: string } | null = null;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      try {
        const resp = await fetch(`${sbOrigin}/auth/v1/user`, {
          method: 'GET',
          headers: {
            apikey: anonKey,
            Authorization: `Bearer ${accessToken}`,
          },
          signal: controller.signal,
        });
        if (!resp.ok) {
          res.status(401).json({ ok: false, error: 'Your TableBot session could not be verified. Please sign in again.' });
          return;
        }
        const parsed = (await resp.json()) as { id?: unknown; email?: unknown };
        const uid = typeof parsed?.id === 'string' ? parsed.id.trim() : '';
        const email = typeof parsed?.email === 'string' ? parsed.email.trim().toLowerCase() : '';
        if (!uid && !email) {
          res.status(401).json({ ok: false, error: 'Verified user identity missing from session.' });
          return;
        }
        sbUser = { id: uid, email };
      } finally {
        clearTimeout(timer);
      }
    } catch {
      res.status(502).json({ ok: false, error: 'Could not reach Supabase Auth to verify your session.' });
      return;
    }

    const verifiedEmail = sbUser.email || '';
    if (verifiedEmail && typeof deps.isUserRevoked === 'function' && deps.isUserRevoked(verifiedEmail)) {
      res.status(403).json({ ok: false, error: 'Your account access has been revoked by the administrator.' });
      return;
    }

    const secSnap = deps.getReadOnlySecuritySnapshot();
    const adminEmailNorm = String(secSnap.adminEmail || '').trim().toLowerCase();
    const isVerifiedAdmin = Boolean(verifiedEmail && adminEmailNorm && verifiedEmail === adminEmailNorm);
    const owner = normalizeOwnerId(verifiedEmail || `sb:${sbUser.id}`);

    cleanupExpiredSessions();
    const rawToken = crypto.randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(rawToken);
    const now = Date.now();
    aiSessions.set(tokenHash, {
      tokenHash,
      ownerId: owner.ownerId,
      ownerLabel: verifiedEmail || 'TableBot User',
      isAdmin: isVerifiedAdmin,
      createdAt: now,
      expiresAt: now + SESSION_TTL_MS,
      ip,
      label: isVerifiedAdmin ? 'Verified Admin Session' : 'Verified User Session',
    });

    const bucket = getOwnerBucket(owner.ownerId);
    res.status(200).json({
      ok: true,
      token: rawToken,
      expiresAt: now + SESSION_TTL_MS,
      accessMode: 'read-only',
      isAdmin: isVerifiedAdmin,
      ownerLabel: verifiedEmail || 'TableBot User',
      aiConfigured: Boolean(String(process.env.GEMINI_API_KEY || '').trim()),
      preferences: bucket.preferences,
    });
  });

  // Revoke session token immediately
  app.post('/api/admin-ai/logout', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!applyAdminAiCors(req, res, deps)) return;
    const rawToken = extractBearerToken(req);
    if (rawToken) aiSessions.delete(sha256Hex(rawToken));
    res.json({ ok: true });
  });

  // List & search authenticated user's own conversations (Amharic & English)
  app.get('/api/admin-ai/conversations', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!applyAdminAiCors(req, res, deps)) return;
    const sess = getValidSession(req);
    if (!sess) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    const q = sanitizeStoredText(req.query?.q, 160).toLowerCase();
    const bucket = getOwnerBucket(sess.ownerId);
    const list = bucket.conversations
      .slice()
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .map((conv) => {
        if (!q) {
          const lastMsg = conv.messages.length > 0 ? conv.messages[conv.messages.length - 1] : null;
          return {
            id: conv.id,
            title: conv.title,
            createdAt: conv.createdAt,
            updatedAt: conv.updatedAt,
            language: conv.language,
            messageCount: conv.messages.length,
            preview: lastMsg ? sanitizeStoredText(lastMsg.text, 110) : '',
            matchSnippet: '',
          };
        }
        const titleMatch = conv.title.toLowerCase().includes(q);
        const msgMatch = conv.messages.find((m) => String(m.text || '').toLowerCase().includes(q));
        if (!titleMatch && !msgMatch) return null;
        return {
          id: conv.id,
          title: conv.title,
          createdAt: conv.createdAt,
          updatedAt: conv.updatedAt,
          language: conv.language,
          messageCount: conv.messages.length,
          preview: msgMatch ? sanitizeStoredText(msgMatch.text, 140) : sanitizeStoredText(conv.title, 110),
          matchSnippet: msgMatch ? sanitizeStoredText(msgMatch.text, 160) : conv.title,
          matchRole: msgMatch ? msgMatch.role : 'title',
        };
      })
      .filter(Boolean);
    res.json({ ok: true, conversations: list });
  });

  // Load a single conversation belonging strictly to the authenticated owner
  app.get('/api/admin-ai/conversations/:id', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!applyAdminAiCors(req, res, deps)) return;
    const sess = getValidSession(req);
    if (!sess) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    const id = sanitizeSafeId(req.params.id);
    if (!id) {
      res.status(400).json({ ok: false, error: 'Invalid conversation id.' });
      return;
    }
    const bucket = getOwnerBucket(sess.ownerId);
    const conv = bucket.conversations.find((c) => c.id === id);
    if (!conv) {
      res.status(404).json({ ok: false, error: 'Conversation not found.' });
      return;
    }
    res.json({ ok: true, conversation: conv });
  });

  // Create or save a conversation belonging strictly to the authenticated owner
  app.post('/api/admin-ai/conversations', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!applyAdminAiCors(req, res, deps)) return;
    const sess = getValidSession(req);
    if (!sess) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    const bucket = getOwnerBucket(sess.ownerId);
    const nowIso = new Date().toISOString();
    const rawId = sanitizeSafeId(req.body?.id);
    const rawLang: 'en' | 'am' = req.body?.language === 'am' ? 'am' : 'en';
    const rawMsgs = Array.isArray(req.body?.messages) ? req.body.messages.slice(-MAX_MESSAGES_PER_CONVERSATION) : [];
    const safeMsgs: AiStoredMessage[] = rawMsgs
      .map((m: unknown) => {
        if (!m || typeof m !== 'object') return null;
        const mo = m as Record<string, unknown>;
        const role: 'user' | 'assistant' = mo.role === 'assistant' ? 'assistant' : 'user';
        const text = sanitizeStoredText(mo.text, 6000);
        if (!text) return null;
        return {
          id: sanitizeSafeId(mo.id) || makeShortId('msg'),
          role,
          text,
          timestamp: typeof mo.timestamp === 'string' && mo.timestamp.trim() ? mo.timestamp.trim().slice(0, 40) : nowIso,
        };
      })
      .filter(Boolean) as AiStoredMessage[];

    const firstUser = safeMsgs.find((m) => m.role === 'user');
    const title = sanitizeStoredText(req.body?.title, 80) || deriveConversationTitle(firstUser ? firstUser.text : 'New Conversation');

    let conv = rawId ? bucket.conversations.find((c) => c.id === rawId) : undefined;
    if (conv) {
      conv.title = title;
      conv.language = rawLang;
      conv.messages = safeMsgs;
      conv.updatedAt = nowIso;
    } else {
      conv = {
        id: rawId || makeShortId('conv'),
        title,
        createdAt: nowIso,
        updatedAt: nowIso,
        language: rawLang,
        messages: safeMsgs,
      };
      bucket.conversations.unshift(conv);
      if (bucket.conversations.length > MAX_CONVERSATIONS_PER_OWNER) {
        bucket.conversations = bucket.conversations.slice(0, MAX_CONVERSATIONS_PER_OWNER);
      }
    }
    bucket.updatedAt = nowIso;
    saveAiStore();
    res.json({ ok: true, conversation: conv });
  });

  // Delete a single conversation belonging strictly to the authenticated owner
  app.delete('/api/admin-ai/conversations/:id', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!applyAdminAiCors(req, res, deps)) return;
    const sess = getValidSession(req);
    if (!sess) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    const id = sanitizeSafeId(req.params.id);
    if (!id) {
      res.status(400).json({ ok: false, error: 'Invalid conversation id.' });
      return;
    }
    const bucket = getOwnerBucket(sess.ownerId);
    const before = bucket.conversations.length;
    bucket.conversations = bucket.conversations.filter((c) => c.id !== id);
    if (bucket.conversations.length === before) {
      res.status(404).json({ ok: false, error: 'Conversation not found.' });
      return;
    }
    bucket.updatedAt = new Date().toISOString();
    saveAiStore();
    res.json({ ok: true, deletedId: id });
  });

  // Delete ALL conversations belonging strictly to the authenticated owner
  app.delete('/api/admin-ai/conversations', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!applyAdminAiCors(req, res, deps)) return;
    const sess = getValidSession(req);
    if (!sess) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    const bucket = getOwnerBucket(sess.ownerId);
    const deletedCount = bucket.conversations.length;
    bucket.conversations = [];
    let deletedBookmarksCount = 0;
    if (String(req.query?.clearBookmarks || '') === '1') {
      deletedBookmarksCount = bucket.bookmarks.length;
      bucket.bookmarks = [];
    }
    bucket.updatedAt = new Date().toISOString();
    saveAiStore();
    res.json({ ok: true, deletedCount, deletedBookmarksCount });
  });

  // Bookmarked answers (list + search, create, delete) scoped strictly to owner
  app.get('/api/admin-ai/bookmarks', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!applyAdminAiCors(req, res, deps)) return;
    const sess = getValidSession(req);
    if (!sess) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    const q = sanitizeStoredText(req.query?.q, 160).toLowerCase();
    const bucket = getOwnerBucket(sess.ownerId);
    const list = bucket.bookmarks
      .slice()
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .filter((bm) => {
        if (!q) return true;
        return (
          bm.answer.toLowerCase().includes(q) ||
          bm.question.toLowerCase().includes(q) ||
          bm.conversationTitle.toLowerCase().includes(q)
        );
      });
    res.json({ ok: true, bookmarks: list });
  });

  app.post('/api/admin-ai/bookmarks', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!applyAdminAiCors(req, res, deps)) return;
    const sess = getValidSession(req);
    if (!sess) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    const answer = sanitizeStoredText(req.body?.answer, 6000);
    if (!answer) {
      res.status(400).json({ ok: false, error: 'Answer text is required.' });
      return;
    }
    const bucket = getOwnerBucket(sess.ownerId);
    const messageId = sanitizeSafeId(req.body?.messageId) || makeShortId('msg');
    const existing = bucket.bookmarks.find((b) => b.messageId === messageId || (b.answer === answer && b.conversationId === sanitizeSafeId(req.body?.conversationId)));
    if (existing) {
      res.json({ ok: true, bookmark: existing, duplicate: true });
      return;
    }
    const bm: AiStoredBookmark = {
      id: makeShortId('bm'),
      conversationId: sanitizeSafeId(req.body?.conversationId),
      conversationTitle: sanitizeStoredText(req.body?.conversationTitle, 80) || 'Conversation',
      messageId,
      question: sanitizeStoredText(req.body?.question, 1000),
      answer,
      createdAt: new Date().toISOString(),
    };
    bucket.bookmarks.unshift(bm);
    if (bucket.bookmarks.length > MAX_BOOKMARKS_PER_OWNER) {
      bucket.bookmarks = bucket.bookmarks.slice(0, MAX_BOOKMARKS_PER_OWNER);
    }
    bucket.updatedAt = bm.createdAt;
    saveAiStore();
    res.status(201).json({ ok: true, bookmark: bm });
  });

  app.delete('/api/admin-ai/bookmarks/:id', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!applyAdminAiCors(req, res, deps)) return;
    const sess = getValidSession(req);
    if (!sess) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    const id = sanitizeSafeId(req.params.id);
    if (!id) {
      res.status(400).json({ ok: false, error: 'Invalid bookmark id.' });
      return;
    }
    const bucket = getOwnerBucket(sess.ownerId);
    const before = bucket.bookmarks.length;
    bucket.bookmarks = bucket.bookmarks.filter((b) => b.id !== id && b.messageId !== id);
    if (bucket.bookmarks.length === before) {
      res.status(404).json({ ok: false, error: 'Bookmark not found.' });
      return;
    }
    bucket.updatedAt = new Date().toISOString();
    saveAiStore();
    res.json({ ok: true, deletedId: id });
  });

  // Per-user persisted AI preferences (language + voice settings)
  app.get('/api/admin-ai/preferences', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!applyAdminAiCors(req, res, deps)) return;
    const sess = getValidSession(req);
    if (!sess) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    const bucket = getOwnerBucket(sess.ownerId);
    res.json({ ok: true, preferences: bucket.preferences });
  });

  app.post('/api/admin-ai/preferences', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!applyAdminAiCors(req, res, deps)) return;
    const sess = getValidSession(req);
    if (!sess) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    const bucket = getOwnerBucket(sess.ownerId);
    bucket.preferences = sanitizePreferences(req.body, bucket.preferences);
    bucket.updatedAt = new Date().toISOString();
    saveAiStore();
    res.json({ ok: true, preferences: bucket.preferences });
  });

  // Administrator-only Daily App Health Reports
  app.get('/api/admin-ai/daily-reports', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    if (!applyAdminAiCors(req, res, deps)) return;
    const sess = getValidSession(req);
    if (!sess) {
      res.status(401).json({ ok: false, error: 'Administrator verification required.' });
      return;
    }
    if (!sess.isAdmin) {
      res.status(403).json({ ok: false, error: 'Daily App Health Reports are restricted to administrators.' });
      return;
    }
    const daysRaw = parseInt(String(req.query?.days || '7'), 10);
    const periodDays = Number.isFinite(daysRaw) ? Math.min(30, Math.max(1, daysRaw)) : 7;
    res.json({ ok: true, report: buildDailyHealthReport(deps, periodDays) });
  });

  // Authenticated TTS endpoint for Ethiopian Amharic voice playback (works on GitHub Pages with strict CORS)
  app.post('/api/admin-ai/tts', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!applyAdminAiCors(req, res, deps)) return;
    const sess = getValidSession(req);
    if (!sess) {
      res.status(401).json({ ok: false, error: 'Authentication required.' });
      return;
    }
    if (typeof deps.synthesizeAmharicTts !== 'function') {
      res.status(503).json({ ok: false, code: 'TTS_UNAVAILABLE', error: 'Server voice synthesis is unavailable; using device voice.' });
      return;
    }
    const text = sanitizeStoredText(req.body?.text, 480);
    if (!text) {
      res.status(400).json({ ok: false, error: 'Text is required.' });
      return;
    }
    try {
      const result = await deps.synthesizeAmharicTts(text);
      if (!result.ok) {
        res.status(result.status || 502).json({ ok: false, code: result.code || 'TTS_ERROR', error: result.error });
        return;
      }
      res.json({ ok: true, audioBase64: result.audioBase64, mimeType: result.mimeType, cached: Boolean(result.cached) });
    } catch {
      res.status(502).json({ ok: false, code: 'TTS_ERROR', error: 'Could not synthesize voice right now.' });
    }
  });

  async function handleServerChatTurn(
    req: Request,
    res: Response,
    sess: AiSessionRecord,
    message: string,
    extraPayload: Record<string, unknown> = {},
  ): Promise<void> {
    const client = getAiClient();
    if (!client) {
      res.status(503).json({
        ok: false,
        code: 'AI_KEY_MISSING',
        error: 'Server AI key is not configured yet. Set GEMINI_API_KEY in Settings > Secrets.',
      });
      return;
    }

    const scope = typeof req.body?.scope === 'string' ? req.body.scope : 'all';
    const sanitizedContext = sanitizeClientContext(req.body?.context, scope, deps, sess.isAdmin, req.body?.appDiagnostics);
    let contextJson = '';
    try {
      contextJson = JSON.stringify(sanitizedContext);
      if (contextJson.length > MAX_CONTEXT_BYTES) {
        delete sanitizedContext.sampleRows;
        contextJson = JSON.stringify(sanitizedContext);
      }
      if (contextJson.length > MAX_CONTEXT_BYTES) {
        delete sanitizedContext.todayRows;
        contextJson = JSON.stringify(sanitizedContext);
      }
      if (contextJson.length > MAX_CONTEXT_BYTES) {
        if (Array.isArray(sanitizedContext.tablesSummary)) {
          sanitizedContext.tablesSummary = sanitizedContext.tablesSummary.slice(0, 20);
        }
        contextJson = JSON.stringify(sanitizedContext);
      }
      if (contextJson.length > MAX_CONTEXT_BYTES) {
        contextJson = contextJson.slice(0, MAX_CONTEXT_BYTES);
      }
    } catch {
      contextJson = JSON.stringify({ accessMode: 'READ_ONLY' });
    }

    // Build stateless turn replay history (store: false — nothing persisted server-side)
    const rawHistory = Array.isArray(req.body?.history) ? req.body.history.slice(-MAX_HISTORY_TURNS) : [];
    const safeHistoryLines: string[] = [];
    for (const h of rawHistory) {
      if (!h || typeof h !== 'object') continue;
      const role = (h as Record<string, unknown>).role === 'assistant' ? 'Assistant' : 'Admin';
      const txt = redactSensitiveText((h as Record<string, unknown>).text, 800);
      if (txt) safeHistoryLines.push(`${role}: ${txt}`);
    }

    const detectedLang = detectRequestLanguageServer(message, req.body?.language, req.body?.voiceLang);
    const langDirective = detectedLang === 'am'
      ? 'Response language: pure Amharic only (no Greek or foreign script).'
      : 'Response language: clear English only.';
    const ov = (sanitizedContext.workspaceOverview && typeof sanitizedContext.workspaceOverview === 'object')
      ? (sanitizedContext.workspaceOverview as Record<string, unknown>)
      : {};
    const tablesArr = Array.isArray(sanitizedContext.tablesSummary) ? sanitizedContext.tablesSummary : [];
    const matchedArr = Array.isArray(sanitizedContext.matchedRows) ? sanitizedContext.matchedRows : [];
    const tablesSearched = Math.max(0, Number(ov.totalTables) || tablesArr.length || 0);
    const foldersSearched = Math.max(0, Number(ov.totalFolders) || 0);
    const rowsSearched = Math.max(0, Number(ov.totalRows) || 0);
    const dataAccess: Record<string, unknown> = {
      source: 'client_snapshot_fallback',
      tablesSearched,
      foldersSearched,
      rowsSearched,
      paginationPages: 1,
      matchedTotalCount: matchedArr.length,
      readOnly: true,
    };
    if (tablesSearched === 0 && rowsSearched === 0) {
      dataAccess.unavailableNote = 'No loaded table rows were received in this preview snapshot.';
    }

    const promptParts = [
      langDirective,
      'DATA ACCESS REPORT (JSON):',
      JSON.stringify(dataAccess),
      'READ-ONLY SANITIZED APPLICATION SNAPSHOT (JSON):',
      contextJson,
    ];
    if (safeHistoryLines.length > 0) {
      promptParts.push('', 'RECENT CONVERSATION:', safeHistoryLines.join('\n'));
    }
    promptParts.push('', 'USER QUESTION:', redactSensitiveText(message, MAX_MESSAGE_CHARS));

    try {
      const interaction = await client.interactions.create({
        model: MODEL_ID,
        input: promptParts.join('\n'),
        system_instruction: SYSTEM_INSTRUCTION,
        generation_config: { thinking_level: 'low' },
        store: false,
      });

      const reply = (interaction.output_text || '').trim();
      if (!reply) {
        res.status(502).json({ ok: false, error: 'AI returned an empty response. Please try again.' });
        return;
      }

      // Auto-persist turn inside the authenticated owner's conversation history
      const nowIso = new Date().toISOString();
      const bucket = getOwnerBucket(sess.ownerId);
      const reqConvId = sanitizeSafeId(req.body?.conversationId);
      const reqLang: 'en' | 'am' = detectedLang === 'am' ? 'am' : 'en';
      const userMsgId = makeShortId('msg');
      const assistantMsgId = makeShortId('msg');
      let conv = reqConvId ? bucket.conversations.find((c) => c.id === reqConvId) : undefined;
      if (!conv) {
        conv = {
          id: reqConvId || makeShortId('conv'),
          title: deriveConversationTitle(message),
          createdAt: nowIso,
          updatedAt: nowIso,
          language: reqLang,
          messages: [],
        };
        bucket.conversations.unshift(conv);
        if (bucket.conversations.length > MAX_CONVERSATIONS_PER_OWNER) {
          bucket.conversations = bucket.conversations.slice(0, MAX_CONVERSATIONS_PER_OWNER);
        }
      }
      conv.messages.push(
        { id: userMsgId, role: 'user', text: message, timestamp: nowIso },
        { id: assistantMsgId, role: 'assistant', text: reply, timestamp: nowIso },
      );
      if (conv.messages.length > MAX_MESSAGES_PER_CONVERSATION) {
        conv.messages = conv.messages.slice(-MAX_MESSAGES_PER_CONVERSATION);
      }
      conv.updatedAt = nowIso;
      conv.language = reqLang;
      bucket.updatedAt = nowIso;
      saveAiStore();

      res.status(200).json({
        ok: true,
        reply,
        language: detectedLang,
        model: MODEL_ID,
        accessMode: 'read-only',
        privacyScope: sanitizedContext.privacyScope,
        dataAccess,
        conversation: {
          id: conv.id,
          title: conv.title,
          createdAt: conv.createdAt,
          updatedAt: conv.updatedAt,
          language: conv.language,
          messageCount: conv.messages.length,
        },
        userMessageId: userMsgId,
        assistantMessageId: assistantMsgId,
        ...extraPayload,
      });
    } catch (err) {
      const statusRaw = (err as { status?: number })?.status;
      const errMsg = err instanceof Error ? err.message : 'AI service error';
      if (statusRaw === 401 || statusRaw === 403 || /API_KEY_INVALID|PERMISSION_DENIED/i.test(errMsg)) {
        res.status(502).json({
          ok: false,
          code: 'AI_AUTH_ERROR',
          error: 'Could not authenticate with Gemini. Please check GEMINI_API_KEY in Settings > Secrets.',
        });
        return;
      }
      if (statusRaw === 429 || /RESOURCE_EXHAUSTED|quota/i.test(errMsg)) {
        res.status(429).json({
          ok: false,
          code: 'AI_QUOTA',
          error: 'AI quota reached. Please try again shortly or check billing in Settings > Secrets.',
        });
        return;
      }
      res.status(502).json({
        ok: false,
        code: 'AI_UPSTREAM_ERROR',
        error: 'AI Assistant could not respond right now. TableBot continues working normally.',
      });
    }
  }

  // Strictly read-only, admin-only, stateless Gemini chat endpoint
  app.post('/api/admin-ai/chat', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    if (!applyAdminAiCors(req, res, deps)) return;
    const sess = getValidSession(req);
    if (!sess) {
      res.status(401).json({ ok: false, error: 'Please sign in to TableBot to use AI Assistant.' });
      return;
    }

    const rateKey = `${sess.tokenHash.slice(0, 16)}:${getClientIp(req)}`;
    if (!checkRateLimit(chatRateMap, rateKey, CHAT_RATE_LIMIT, CHAT_RATE_WINDOW_MS)) {
      res.status(429).json({ ok: false, error: 'Rate limit reached (20 requests/minute). Please pause briefly.' });
      return;
    }

    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!message) {
      res.status(400).json({ ok: false, error: 'Please enter a question for the AI Assistant.' });
      return;
    }
    if (message.length > MAX_MESSAGE_CHARS) {
      res.status(400).json({ ok: false, error: `Question is too long (max ${MAX_MESSAGE_CHARS} characters).` });
      return;
    }

    await handleServerChatTurn(req, res, sess, message);
  });

  // Gemini Voice Chat: Receive recorded audio -> transcribe (v1beta) -> read-only AI answer
  app.post('/api/admin-ai/voice-chat', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    if (!applyAdminAiCors(req, res, deps)) return;
    const sess = getValidSession(req);
    if (!sess) {
      res.status(401).json({ ok: false, error: 'Please sign in to TableBot to use AI Assistant.' });
      return;
    }

    const rateKey = `${sess.tokenHash.slice(0, 16)}:${getClientIp(req)}`;
    if (!checkRateLimit(chatRateMap, rateKey, CHAT_RATE_LIMIT, CHAT_RATE_WINDOW_MS)) {
      res.status(429).json({ ok: false, error: 'Rate limit reached (20 requests/minute). Please pause briefly.' });
      return;
    }

    const rawAudio = typeof req.body?.audioBase64 === 'string' ? req.body.audioBase64 : '';
    if (!rawAudio) {
      res.status(400).json({ ok: false, code: 'AUDIO_MISSING', error: 'No recorded audio was received.' });
      return;
    }
    const audioBase64 = stripBase64DataPrefix(rawAudio);
    if (!audioBase64 || audioBase64.length < 120) {
      res.status(422).json({ ok: false, code: 'VOICE_EMPTY', error: 'Recording was too short. Please speak clearly and try again.' });
      return;
    }
    if (audioBase64.length > MAX_AUDIO_BASE64_CHARS) {
      res.status(413).json({ ok: false, code: 'AUDIO_TOO_LARGE', error: 'Voice clip is too large (max ~60 seconds). Please record a shorter message.' });
      return;
    }
    if (!/^[A-Za-z0-9+/=]+$/.test(audioBase64)) {
      res.status(400).json({ ok: false, code: 'AUDIO_INVALID', error: 'Invalid audio encoding.' });
      return;
    }
    const mimeType = normalizeAudioMime(req.body?.mimeType);
    if (!mimeType) {
      res.status(400).json({ ok: false, code: 'AUDIO_MIME_UNSUPPORTED', error: 'Unsupported audio format.' });
      return;
    }

    const tr = await transcribeAudioServer(audioBase64, mimeType, req.body?.voiceLang);
    if (!tr.ok) {
      res.status(tr.status).json({ ok: false, code: tr.code, error: tr.error });
      return;
    }
    const transcript = tr.transcript.slice(0, MAX_MESSAGE_CHARS).trim();
    if (!transcript) {
      res.status(422).json({
        ok: false,
        code: 'VOICE_EMPTY',
        error: 'Could not hear clear speech. Please speak closer to the microphone and try again.',
      });
      return;
    }

    const detectedLang = detectRequestLanguageServer(transcript, req.body?.language, req.body?.voiceLang);
    if (req.body?.transcribeOnly === true) {
      res.status(200).json({
        ok: true,
        transcript,
        language: detectedLang,
        transcribeModel: tr.model,
      });
      return;
    }

    await handleServerChatTurn(req, res, sess, transcript, {
      transcript,
      transcribeModel: tr.model,
    });
  });
}
