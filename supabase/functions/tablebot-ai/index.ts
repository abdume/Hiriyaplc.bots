// TableBot AI Assistant — Free-Only Supabase Edge Function (Deno)
// Uses ONLY:
// - Supabase Free Plan Edge Functions + Supabase Auth (JWT verified server-side)
// - Gemini API Free-Tier Text Models ('gemini-3.5-flash-lite' primary, 'gemini-helium' fallback)
// - Zero Cloud Run, zero paid hosting, zero paid voice APIs, zero billing required
// - Zero changes to existing TableBot tables (optional additive RLS tables supported automatically)

const FREE_MODELS = ['gemini-3.5-flash-lite', 'gemini-helium'] as const;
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
const DEFAULT_ALLOWED_ORIGIN = 'https://abdume.github.io';
const MAX_MESSAGE_CHARS = 2000;
const MAX_TTS_CHARS = 600;
const MAX_HISTORY_TURNS = 8;
const MAX_CONTEXT_BYTES = 36 * 1024;
const MAX_CONTEXT_ROWS = 40;
const MAX_CONTEXT_COLS = 18;
const USER_RATE_LIMIT = 12; // requests per minute per verified user
const IP_RATE_LIMIT = 30; // requests per minute per IP
const RATE_WINDOW_MS = 60 * 1000;

interface RateEntry {
  count: number;
  resetAt: number;
}

const rateBuckets = new Map<string, RateEntry>();

function checkRateLimit(key: string, limit: number): boolean {
  const now = Date.now();
  const entry = rateBuckets.get(key);
  if (!entry || now >= entry.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    if (rateBuckets.size > 500) {
      for (const [k, v] of rateBuckets.entries()) {
        if (now >= v.resetAt) rateBuckets.delete(k);
      }
    }
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count += 1;
  return true;
}

function getAllowedOrigins(): Set<string> {
  const out = new Set<string>([DEFAULT_ALLOWED_ORIGIN]);
  const extra = (Deno.env.get('ALLOWED_ORIGIN') || '').trim();
  if (extra) {
    for (const part of extra.split(',')) {
      const cleaned = part.trim().replace(/\/+$/, '');
      if (/^https:\/\/[a-z0-9.-]+$/i.test(cleaned)) {
        out.add(cleaned);
      }
    }
  }
  return out;
}

function corsHeaders(req: Request): { allowed: boolean; headers: Record<string, string> } {
  const origin = (req.headers.get('origin') || '').trim().replace(/\/+$/, '');
  const base: Record<string, string> = {
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    Vary: 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, apikey, x-client-info, x-tb-admin-token',
    'Access-Control-Max-Age': '600',
  };
  if (!origin) {
    return { allowed: true, headers: base };
  }
  const allowlist = getAllowedOrigins();
  if (allowlist.has(origin)) {
    return {
      allowed: true,
      headers: { ...base, 'Access-Control-Allow-Origin': origin },
    };
  }
  return { allowed: false, headers: base };
}

function jsonResp(body: unknown, status: number, extraHeaders: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

function getClientIp(req: Request): string {
  const fwd = req.headers.get('x-forwarded-for') || req.headers.get('cf-connecting-ip') || '';
  return fwd.split(',')[0].trim().slice(0, 64) || 'unknown';
}

function getSupabaseEnv() {
  const url = (Deno.env.get('SUPABASE_URL') || '').trim().replace(/\/+$/, '');
  const anonKey = (Deno.env.get('SUPABASE_ANON_KEY') || '').trim();
  return { url, anonKey };
}

function extractBearer(req: Request): string {
  const auth = req.headers.get('authorization') || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  const len = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < len; i++) {
    diff |= (ab[i] || 0) ^ (bb[i] || 0);
  }
  return diff === 0;
}

async function hmacSign(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  const bytes = new Uint8Array(sig);
  let b64 = '';
  for (let i = 0; i < bytes.length; i++) b64 += String.fromCharCode(bytes[i]);
  return btoa(b64).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function getAdminSecretKey(): string {
  const explicit = (Deno.env.get('ADMIN_SESSION_SECRET') || '').trim();
  if (explicit) return explicit;
  const pass = (Deno.env.get('ADMIN_PASSCODE') || Deno.env.get('CYBER_SECURITY_PIN') || '').trim();
  const gemini = (Deno.env.get('GEMINI_API_KEY') || '').trim();
  return pass ? `tb-adm:${pass}:${gemini.slice(0, 8)}` : '';
}

async function createAdminToken(userId: string): Promise<string> {
  const secret = getAdminSecretKey();
  if (!secret) return '';
  const exp = Date.now() + 2 * 60 * 60 * 1000;
  const payload = `${userId}.${exp}`;
  const sig = await hmacSign(secret, payload);
  return `${payload}.${sig}`;
}

async function verifyAdminToken(token: string, expectedUserId: string): Promise<boolean> {
  if (!token) return false;
  const secret = getAdminSecretKey();
  if (!secret) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [uid, expStr, sig] = parts;
  if (uid !== expectedUserId) return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || Date.now() > exp) return false;
  const expectedSig = await hmacSign(secret, `${uid}.${expStr}`);
  return constantTimeEqual(sig, expectedSig);
}

interface VerifiedUser {
  id: string;
  email: string;
  jwt: string;
  isAdmin: boolean;
}

async function verifySupabaseUser(req: Request): Promise<VerifiedUser | null> {
  const jwt = extractBearer(req);
  if (!jwt || jwt.length > 4096) return null;
  const { url, anonKey } = getSupabaseEnv();
  if (!url || !anonKey) return null;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    try {
      const resp = await fetch(`${url}/auth/v1/user`, {
        method: 'GET',
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${jwt}`,
        },
        signal: controller.signal,
      });
      if (!resp.ok) return null;
      const data = await resp.json() as { id?: unknown; email?: unknown };
      const id = typeof data?.id === 'string' ? data.id.trim() : '';
      const email = typeof data?.email === 'string' ? data.email.trim().toLowerCase() : '';
      if (!id) return null;

      const adminEmailsRaw = (Deno.env.get('ADMIN_EMAIL') || '').trim().toLowerCase();
      const adminEmails = adminEmailsRaw
        ? adminEmailsRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : [];
      let isAdmin = Boolean(email && adminEmails.includes(email));
      if (!isAdmin) {
        const admToken = (req.headers.get('x-tb-admin-token') || '').trim();
        if (admToken && (await verifyAdminToken(admToken, id))) {
          isAdmin = true;
        }
      }
      return { id, email, jwt, isAdmin };
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

function maskPiiValue(val: unknown): string {
  const s = String(val ?? '');
  if (!s) return '';
  let out = s;
  out = out.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]');
  out = out.replace(/(\+?\d[\d\s\-()]{6,}\d)/g, '[redacted-number]');
  return out.slice(0, 80);
}

function scrubDiagText(val: unknown, maxLen = 180): string {
  const s = String(val ?? '');
  if (!s) return '';
  let out = s;
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer [redacted]');
  out = out.replace(/eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]*/g, '[redacted-jwt]');
  out = out.replace(/(AIza[0-9A-Za-z_\-]{20,}|sb_(?:secret|publishable)_[A-Za-z0-9_\-]+)/g, '[redacted-key]');
  out = out.replace(/((?:password|passwd|secret|token|api[_-]?key|apikey|pin)\s*[:=]\s*)([^\s,;&"']+)/gi, '$1[redacted]');
  out = out.replace(/[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}/gi, '[redacted-email]');
  return out.slice(0, maxLen);
}

function sanitizeAppDiagnostics(rawDiag: unknown, fallback: Record<string, unknown> = {}): Record<string, unknown> {
  const d = (rawDiag && typeof rawDiag === 'object') ? (rawDiag as Record<string, unknown>) : {};
  const errsRaw = Array.isArray(d.sessionErrors) ? d.sessionErrors : [];
  const sessionErrors = errsRaw.slice(0, 15).map((item) => {
    const obj = (item && typeof item === 'object') ? (item as Record<string, unknown>) : {};
    return {
      timestamp: String(obj.timestamp || '').slice(0, 40),
      source: scrubDiagText(obj.source || 'session', 40),
      message: scrubDiagText(typeof item === 'string' ? item : (obj.message || ''), 180),
    };
  }).filter((e) => e.message.length > 0);
  const featsRaw = Array.isArray(d.activeFeatures) ? d.activeFeatures : [];
  const activeFeatures = featsRaw.slice(0, 20).map((f) => scrubDiagText(f, 40)).filter(Boolean);
  const numOr = (v: unknown, fb: number) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : fb);
  return {
    appVersion: scrubDiagText(d.appVersion || '2026.12.27', 32),
    buildId: scrubDiagText(d.buildId || 'tb-gh-shell-v1', 48),
    syncStatus: scrubDiagText(d.syncStatus || fallback.syncStatus || 'local', 40),
    syncReady: d.syncReady !== undefined ? Boolean(d.syncReady) : Boolean(fallback.syncReady),
    isOnline: d.isOnline !== undefined ? d.isOnline !== false : fallback.isOnline !== false,
    tablesCount: numOr(d.tablesCount, numOr(fallback.tablesCount, 0)),
    rowsCount: numOr(d.rowsCount, numOr(fallback.rowsCount, 0)),
    lastSyncAt: (typeof d.lastSyncAt === 'string' && d.lastSyncAt) ? d.lastSyncAt.slice(0, 48) : (typeof fallback.lastSyncAt === 'string' ? fallback.lastSyncAt.slice(0, 48) : null),
    activeFeatures,
    sessionErrors,
  };
}

function sanitizeContext(raw: unknown, requestedScope: string, isAdmin: boolean, rawAppDiagnostics?: unknown) {
  let effectiveScope: 'all' | 'summary' | 'table_sample' | 'activity' = 'all';
  if (requestedScope === 'summary') effectiveScope = 'summary';
  else if (requestedScope === 'sample' || requestedScope === 'table_sample') effectiveScope = 'table_sample';
  else if (requestedScope === 'activity' && isAdmin) effectiveScope = 'activity';
  else effectiveScope = 'all';

  const ctx = (raw && typeof raw === 'object') ? (raw as Record<string, unknown>) : {};
  const ov = (ctx.workspaceOverview && typeof ctx.workspaceOverview === 'object')
    ? (ctx.workspaceOverview as Record<string, unknown>)
    : {};

  const tablesSummary = Array.isArray(ctx.tablesSummary)
    ? ctx.tablesSummary.slice(0, 30).map((tb) => {
        const obj = (tb && typeof tb === 'object') ? (tb as Record<string, unknown>) : {};
        return {
          name: String(obj.name || '').slice(0, 60),
          folder: String(obj.folder || '').slice(0, 40),
          rowCount: Number.isFinite(Number(obj.rowCount)) ? Math.max(0, Math.floor(Number(obj.rowCount))) : 0,
          colCount: Number.isFinite(Number(obj.colCount)) ? Math.max(0, Math.floor(Number(obj.colCount))) : 0,
        };
      }).filter((tb) => tb.name.length > 0)
    : [];

  let tableName = typeof ctx.tableName === 'string' && ctx.tableName.trim()
    ? ctx.tableName.trim().slice(0, 80)
    : (typeof ov.activeTableName === 'string' ? ov.activeTableName.trim().slice(0, 80) : '');
  let folder = typeof ctx.folder === 'string' && ctx.folder.trim()
    ? ctx.folder.trim().slice(0, 60)
    : (typeof ov.activeTableFolder === 'string' ? ov.activeTableFolder.trim().slice(0, 60) : '');

  const rawRowCount = ctx.rowCount !== undefined ? Number(ctx.rowCount) : Number(ov.activeTableRowCount);
  let rowCount = Number.isFinite(rawRowCount) ? Math.max(0, Math.floor(rawRowCount)) : 0;
  const rawColCount = ctx.colCount !== undefined ? Number(ctx.colCount) : Number(ov.activeTableColCount);
  let colCount = Number.isFinite(rawColCount) ? Math.max(0, Math.floor(rawColCount)) : 0;

  // Fallback to matching/non-empty entry from tablesSummary (ANY table, never hardcoded) so we never report rowCount: 0 when rows are loaded
  if ((!tableName || rowCount === 0) && tablesSummary.length > 0) {
    const matchedByName = tableName
      ? tablesSummary.find((t) => t.name.toLowerCase() === tableName.toLowerCase() && t.rowCount > 0)
      : undefined;
    const largest = [...tablesSummary].sort((a, b) => b.rowCount - a.rowCount)[0];
    const chosen = matchedByName || largest;
    if (chosen && chosen.rowCount > 0) {
      tableName = chosen.name;
      folder = folder || chosen.folder;
      rowCount = chosen.rowCount;
      colCount = colCount || chosen.colCount;
    }
  }

  const totalTables = Number.isFinite(Number(ov.totalTables)) ? Math.max(0, Math.floor(Number(ov.totalTables))) : tablesSummary.length;
  const totalRowsFromList = tablesSummary.reduce((sum, t) => sum + t.rowCount, 0);
  const totalRows = Number.isFinite(Number(ov.totalRows)) && Number(ov.totalRows) > 0
    ? Math.floor(Number(ov.totalRows))
    : totalRowsFromList;
  const totalFolders = Number.isFinite(Number(ov.totalFolders)) ? Math.max(0, Math.floor(Number(ov.totalFolders))) : 0;
  const syncStatus = scrubDiagText(ctx.syncStatus || ov.syncStatus || 'local', 40);
  const syncReady = ctx.syncReady !== undefined ? Boolean(ctx.syncReady) : Boolean(ov.syncReady ?? (totalRows > 0));
  const lastSyncAt = (typeof ctx.lastSyncAt === 'string' && ctx.lastSyncAt)
    ? ctx.lastSyncAt.slice(0, 48)
    : ((typeof ov.lastSyncAt === 'string' && ov.lastSyncAt) ? ov.lastSyncAt.slice(0, 48) : null);

  const mergedDiag = sanitizeAppDiagnostics(rawAppDiagnostics || ctx.appDiagnostics, {
    syncStatus,
    syncReady,
    isOnline: ctx.isOnline !== false,
    tablesCount: totalTables,
    rowsCount: totalRows,
    lastSyncAt,
  });

  const totalsOut: Record<string, number | string> = {};
  if (ctx.totals && typeof ctx.totals === 'object') {
    for (const [k, v] of Object.entries(ctx.totals as Record<string, unknown>).slice(0, MAX_CONTEXT_COLS)) {
      if (typeof v === 'number' && Number.isFinite(v)) totalsOut[scrubDiagText(k, 48)] = v;
      else if (typeof v === 'string') totalsOut[scrubDiagText(k, 48)] = maskPiiValue(v);
    }
  }

  const out: Record<string, unknown> = {
    accessMode: 'READ_ONLY',
    privacyScope: effectiveScope,
    tableName,
    folder,
    rowCount,
    colCount,
    syncStatus,
    syncReady,
    lastSyncAt,
    isOnline: ctx.isOnline !== false,
    workspaceOverview: {
      totalTables,
      totalFolders,
      totalRows,
      activeTableName: tableName,
      activeTableFolder: folder,
      activeTableRowCount: rowCount,
      activeTableColCount: colCount,
      syncStatus,
      syncReady,
      lastSyncAt,
    },
    tablesSummary: tablesSummary.map((tb, idx) => {
      const orig = Array.isArray(ctx.tablesSummary) && ctx.tablesSummary[idx] && typeof ctx.tablesSummary[idx] === 'object'
        ? (ctx.tablesSummary[idx] as Record<string, unknown>)
        : {};
      const optNum = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
      const optStr = (v: unknown) => (typeof v === 'string' && v.trim() ? scrubDiagText(v, 48) : undefined);
      return {
        ...tb,
        balanceColumn: optStr(orig.balanceColumn),
        balanceTotal: optNum(orig.balanceTotal),
        paidColumn: optStr(orig.paidColumn),
        paidTotal: optNum(orig.paidTotal),
        salesColumn: optStr(orig.salesColumn),
        salesTotal: optNum(orig.salesTotal),
        todayRowCount: optNum(orig.todayRowCount),
      };
    }),
    columns: Array.isArray(ctx.columns)
      ? ctx.columns.slice(0, MAX_CONTEXT_COLS).map((c) => {
          const obj = (c && typeof c === 'object') ? (c as Record<string, unknown>) : {};
          const fExpr = typeof obj.formulaExpr === 'string'
            ? obj.formulaExpr
            : (typeof obj.formula === 'string' ? obj.formula : '');
          const colEntry: Record<string, unknown> = {
            name: String(obj.name || '').slice(0, 48),
            type: String(obj.type || 'text').slice(0, 24),
          };
          if (fExpr) {
            colEntry.formula = fExpr.slice(0, 120);
            colEntry.formulaExpr = fExpr.slice(0, 120);
          }
          if (obj.filledCount !== undefined && Number.isFinite(Number(obj.filledCount))) {
            colEntry.filledCount = Math.max(0, Math.floor(Number(obj.filledCount)));
          }
          if (obj.total !== undefined && obj.total !== null && obj.total !== '') {
            colEntry.total = typeof obj.total === 'number' ? obj.total : maskPiiValue(obj.total);
          }
          return colEntry;
        })
      : [],
    totals: totalsOut,
    appDiagnostics: mergedDiag,
  };

  // Preserve PII-masked exact row/balance lookups across any loaded table
  if (Array.isArray(ctx.matchedRows) && ctx.matchedRows.length > 0) {
    out.matchedRows = ctx.matchedRows.slice(0, 15).map((mr) => {
      const m = (mr && typeof mr === 'object') ? (mr as Record<string, unknown>) : {};
      const rowSrc = (m.row && typeof m.row === 'object') ? (m.row as Record<string, unknown>) : {};
      const cleanedRow: Record<string, string> = {};
      for (const [k, v] of Object.entries(rowSrc).slice(0, MAX_CONTEXT_COLS)) {
        cleanedRow[scrubDiagText(k, 40)] = maskPiiValue(v);
      }
      return {
        tableName: scrubDiagText(m.tableName || '', 60),
        folder: scrubDiagText(m.folder || '', 40),
        balanceColumn: scrubDiagText(m.balanceColumn || '', 48),
        balanceValue: maskPiiValue(m.balanceValue ?? ''),
        row: cleanedRow,
      };
    });
  }

  // Preserve admin-only todaySummary for accurate daily usage / activity questions
  if (isAdmin && ctx.todaySummary && typeof ctx.todaySummary === 'object') {
    const ts = ctx.todaySummary as Record<string, unknown>;
    const num = (v: unknown) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
    out.todaySummary = {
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

  if ((effectiveScope === 'activity' || effectiveScope === 'all') && isAdmin && ctx.activitySummary && typeof ctx.activitySummary === 'object') {
    const a = ctx.activitySummary as Record<string, unknown>;
    const num = (v: unknown) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);
    out.activitySummary = {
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

  if (Array.isArray(ctx.todayRows) && ctx.todayRows.length > 0) {
    out.todayRows = ctx.todayRows.slice(0, 12).map((tr) => {
      const m = (tr && typeof tr === 'object') ? (tr as Record<string, unknown>) : {};
      const rowSrc = (m.row && typeof m.row === 'object') ? (m.row as Record<string, unknown>) : {};
      const cleanedRow: Record<string, string> = {};
      for (const [k, v] of Object.entries(rowSrc).slice(0, 14)) {
        cleanedRow[scrubDiagText(k, 40)] = maskPiiValue(v);
      }
      return {
        tableName: scrubDiagText(m.tableName || '', 50),
        balanceColumn: typeof m.balanceColumn === 'string' && m.balanceColumn ? scrubDiagText(m.balanceColumn, 48) : undefined,
        balanceValue: m.balanceValue !== undefined ? maskPiiValue(m.balanceValue) : undefined,
        row: cleanedRow,
      };
    });
  }

  if ((effectiveScope === 'table_sample' || effectiveScope === 'all') && Array.isArray(ctx.sampleRows)) {
    out.sampleRows = ctx.sampleRows.slice(0, 25).map((r) => {
      const src = (r && typeof r === 'object') ? (r as Record<string, unknown>) : {};
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(src).slice(0, MAX_CONTEXT_COLS)) {
        cleaned[k.slice(0, 40)] = maskPiiValue(v);
      }
      return cleaned;
    });
  }

  let json = JSON.stringify(out);
  if (json.length > MAX_CONTEXT_BYTES) {
    delete out.sampleRows;
    json = JSON.stringify(out);
  }
  if (json.length > MAX_CONTEXT_BYTES) {
    delete out.todayRows;
    json = JSON.stringify(out);
  }
  if (json.length > MAX_CONTEXT_BYTES) {
    out.tablesSummary = (out.tablesSummary as unknown[]).slice(0, 20);
    json = JSON.stringify(out);
  }
  if (json.length > MAX_CONTEXT_BYTES) {
    json = JSON.stringify(out).slice(0, MAX_CONTEXT_BYTES);
  }
  return { privacyScope: effectiveScope, json };
}

function getSelectedFreeModel(): (typeof FREE_MODELS)[number] {
  const configured = (Deno.env.get('GEMINI_MODEL') || '').trim();
  if (configured === 'gemini-helium' || configured === 'gemini-3.5-flash-lite') {
    return configured;
  }
  return 'gemini-3.5-flash-lite';
}

function extractInteractionText(data: Record<string, unknown>): string {
  if (typeof data.output_text === 'string' && data.output_text.trim()) {
    return data.output_text.trim();
  }
  if (Array.isArray(data.steps)) {
    const parts: string[] = [];
    for (const step of data.steps) {
      if (step && typeof step === 'object' && (step as Record<string, unknown>).type === 'model_output') {
        const content = (step as Record<string, unknown>).content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block && typeof block === 'object' && (block as Record<string, unknown>).type === 'text') {
              parts.push(String((block as Record<string, unknown>).text || ''));
            }
          }
        }
      }
    }
    const joined = parts.join('').trim();
    if (joined) return joined;
  }
  return '';
}

async function callGeminiFreeModel(
  systemInstruction: string,
  inputPayload: unknown,
): Promise<{ ok: true; text: string; model: string } | { ok: false; status: number; code: string; error: string }> {
  const apiKey = (Deno.env.get('GEMINI_API_KEY') || '').trim();
  if (!apiKey) {
    return {
      ok: false,
      status: 503,
      code: 'AI_KEY_MISSING',
      error: 'GEMINI_API_KEY is not configured in Supabase Edge Function Secrets yet.',
    };
  }

  const primary = getSelectedFreeModel();
  const secondary = primary === 'gemini-3.5-flash-lite' ? 'gemini-helium' : 'gemini-3.5-flash-lite';
  const candidates = [primary, secondary];

  for (const model of candidates) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 22000);
      try {
        const resp = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
            'User-Agent': 'aistudio-build',
          },
          body: JSON.stringify({
            model,
            input: inputPayload,
            system_instruction: systemInstruction,
            store: false,
          }),
          signal: controller.signal,
        });
        const raw = await resp.text();
        let parsed: Record<string, unknown> = {};
        try {
          parsed = raw ? JSON.parse(raw) : {};
        } catch {
          parsed = {};
        }
        if (resp.ok) {
          const text = extractInteractionText(parsed);
          if (text) return { ok: true, text, model };
        }
        if (resp.status === 503) {
          // Temporary demand spike on one free-tier model -> try the other free-tier model
          continue;
        }
        if (resp.status === 429) {
          return {
            ok: false,
            status: 429,
            code: 'AI_QUOTA',
            error: 'Gemini free-tier quota reached right now. Please wait a minute and try again.',
          };
        }
        if (resp.status === 401 || resp.status === 403 || resp.status === 400) {
          const errObj = parsed.error as Record<string, unknown> | undefined;
          const msg = String(errObj?.message || '');
          if (/API_KEY_INVALID|PERMISSION_DENIED|key/i.test(msg)) {
            return {
              ok: false,
              status: 502,
              code: 'AI_AUTH_ERROR',
              error: 'Could not authenticate with Gemini. Check GEMINI_API_KEY in Supabase Edge Function Secrets.',
            };
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Retry next free-tier candidate
    }
  }

  return {
    ok: false,
    status: 502,
    code: 'AI_UPSTREAM_ERROR',
    error: 'Free-tier AI service is busy right now. Please retry shortly.',
  };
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

async function transcribeAudioWithGemini(
  audioBase64: string,
  mimeType: string,
  voiceHintLang?: unknown,
): Promise<{ ok: true; transcript: string; model: string } | { ok: false; status: number; code: string; error: string }> {
  const apiKey = (Deno.env.get('GEMINI_API_KEY') || '').trim();
  if (!apiKey) {
    return {
      ok: false,
      status: 503,
      code: 'AI_KEY_MISSING',
      error: 'GEMINI_API_KEY is not configured in Supabase Edge Function Secrets yet.',
    };
  }

  const promptText = voiceHintLang === 'en'
    ? 'Transcribe this spoken audio accurately in its original language (English or Amharic). Return only the exact transcript text with no extra commentary.'
    : (voiceHintLang === 'am'
      ? 'This audio is likely spoken in Amharic (may include English table/customer names like Romainbalce, Ahmed, Shamse). Transcribe ALL Amharic words in Ge\'ez (Amharic) script — do NOT translate to English. Return only the exact transcript text with no extra commentary.'
      : 'Transcribe this spoken audio accurately in the exact language spoken. If spoken in Amharic, write Amharic words in Ge\'ez script (do NOT translate to English). If spoken in English, write in English. Return only the exact transcript text with no extra commentary.');

  for (const model of TRANSCRIBE_MODELS) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 28000);
      try {
        const resp = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
            'User-Agent': 'aistudio-build',
          },
          body: JSON.stringify({
            model,
            input: [
              { type: 'audio', data: audioBase64, mime_type: mimeType },
              { type: 'text', text: promptText },
            ],
            store: false,
          }),
          signal: controller.signal,
        });
        const raw = await resp.text();
        let parsed: Record<string, unknown> = {};
        try {
          parsed = raw ? JSON.parse(raw) : {};
        } catch {
          parsed = {};
        }
        if (resp.ok) {
          const transcript = extractInteractionText(parsed).trim();
          return { ok: true, transcript, model };
        }
        if (resp.status === 404 || resp.status === 503) {
          continue;
        }
        if (resp.status === 429) {
          return {
            ok: false,
            status: 429,
            code: 'AI_QUOTA',
            error: 'Gemini free-tier quota reached right now. Please wait a minute and try again.',
          };
        }
        if (resp.status === 401 || resp.status === 403 || resp.status === 400) {
          const errObj = parsed.error as Record<string, unknown> | undefined;
          const msg = String(errObj?.message || '');
          if (/API_KEY_INVALID|PERMISSION_DENIED|key/i.test(msg)) {
            return {
              ok: false,
              status: 502,
              code: 'AI_AUTH_ERROR',
              error: 'Could not authenticate with Gemini. Check GEMINI_API_KEY in Supabase Edge Function Secrets.',
            };
          }
          if (model === TRANSCRIBE_MODELS[0] && /audio|mime|unsupported/i.test(msg)) {
            continue;
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      continue;
    }
  }

  return {
    ok: false,
    status: 502,
    code: 'VOICE_TRANSCRIBE_ERROR',
    error: 'Could not transcribe voice right now. Please try again shortly.',
  };
}

// Optional isolated additive Supabase Postgres storage (only active IF user approves & runs OPTIONAL_tablebot_ai_schema.sql)
async function restQuery(
  user: VerifiedUser,
  tablePath: string,
  init: RequestInit = {},
): Promise<{ ok: boolean; tableMissing: boolean; status: number; data: unknown }> {
  const { url, anonKey } = getSupabaseEnv();
  if (!url || !anonKey) return { ok: false, tableMissing: true, status: 500, data: null };
  const headers: Record<string, string> = {
    apikey: anonKey,
    Authorization: `Bearer ${user.jwt}`,
    'Content-Type': 'application/json',
    ...((init.headers as Record<string, string>) || {}),
  };
  try {
    const resp = await fetch(`${url}/rest/v1/${tablePath}`, { ...init, headers });
    const raw = await resp.text();
    let data: unknown = null;
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = null;
    }
    const code = (data && typeof data === 'object' && 'code' in data)
      ? String((data as Record<string, unknown>).code || '')
      : '';
    const tableMissing = resp.status === 404 || code === '42P01' || code === 'PGRST205';
    return { ok: resp.ok, tableMissing, status: resp.status, data };
  } catch {
    return { ok: false, tableMissing: false, status: 502, data: null };
  }
}

async function detectCloudStorage(user: VerifiedUser): Promise<boolean> {
  const probe = await restQuery(user, 'tablebot_ai_conversations?select=id&limit=1', { method: 'GET' });
  return probe.ok && !probe.tableMissing;
}

function detectRequestLanguage(message: string, fallbackLang?: unknown, voiceLang?: unknown): 'am' | 'en' {
  if (/[\u1200-\u137F]/.test(message)) return 'am';
  if (voiceLang === 'am') return 'am';
  if (voiceLang === 'en' && /[A-Za-z]{2,}/.test(message)) return 'en';
  if (/[A-Za-z]{2,}/.test(message)) return 'en';
  if (fallbackLang === 'am') return 'am';
  return 'en';
}

const SYSTEM_BOT_IDS = new Set<string>([
  '__tablebot_security_config__',
  '__tablebot_notifications_feed__',
  '__tablebot_shared_activity__',
]);
const USER_BOTS_CACHE_TTL_MS = 30 * 1000;
const USER_BOTS_PAGE_SIZE = 25;
const USER_BOTS_MAX_PAGES = 40; // up to 1,000 authorized tables

interface ParsedBotCol {
  id: string;
  name: string;
  type: string;
  formulaExpr?: string;
}

interface ParsedBot {
  id: string;
  name: string;
  folder: string;
  columns: ParsedBotCol[];
  rows: Array<Record<string, unknown>>;
  updatedAt: string;
}

const userBotsCache = new Map<string, { fetchedAt: number; bots: ParsedBot[]; pages: number }>();

function normalizeHeaderKey(name: unknown): string {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\s_\-\/\\.:]+/g, '');
}

function isRawFormulaString(val: unknown): boolean {
  if (typeof val !== 'string') return false;
  return val.trim().startsWith('=');
}

function parseNumLoose(val: unknown): number {
  if (val === undefined || val === null || val === '' || typeof val === 'boolean') return NaN;
  if (typeof val === 'number') return Number.isFinite(val) ? val : NaN;
  if (typeof val !== 'string') return NaN;
  const trimmed = val.trim();
  if (!trimmed || trimmed.startsWith('=') || /^#(?:REF|DIV\/0|VALUE|NAME\?|N\/A|ERROR|NUM)!?$/i.test(trimmed)) return NaN;
  // Strip currency labels (ETB, ብር, birr, USD, $), commas, and spaces before strict numeric parsing
  let s = trimmed
    .replace(/\u00A0/g, ' ')
    .replace(/\b(?:etb|birr|usd|eur|gbp)\b/gi, '')
    .replace(/ብር|\$|€|£/g, '')
    .replace(/,/g, '')
    .replace(/\s+/g, '')
    .trim();
  if (!s || s === '-' || s === '+' || s === '.') return NaN;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(s)) return NaN;
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : NaN;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function extractIsoDate(raw: unknown): string {
  if (!raw) return '';
  const s = String(raw).trim();
  const iso = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    const mm = iso[2].padStart(2, '0');
    const dd = iso[3].padStart(2, '0');
    return `${iso[1]}-${mm}-${dd}`;
  }
  const sl = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (sl) {
    const a = Number(sl[1]);
    const b = Number(sl[2]);
    // Assume MM/DD/YYYY if first <= 12 and second > 12, else DD/MM/YYYY when first > 12
    if (a > 12 && b <= 12) return `${sl[3]}-${sl[2].padStart(2, '0')}-${sl[1].padStart(2, '0')}`;
    return `${sl[3]}-${sl[1].padStart(2, '0')}-${sl[2].padStart(2, '0')}`;
  }
  return '';
}

const EXACT_BALANCE_KEYS = new Set<string>([
  'romainbalce',
  'romainbalance',
  'romingbalance',
  'romingbalce',
  'rominbalce',
  'rominbalance',
  'romanbalce',
  'romanbalance',
  'remainbalance',
  'remainbalce',
  'remainingbalance',
  'remainingbalce',
  'runningbalance',
  'reamingbalance',
  'reamingbalce',
  'balance',
  'balce',
  'balnce',
  'unpaidbalance',
  'ቀሪ',
  'ቀሪሂሳብ',
  'ቀሪብር',
  'ያልተከፈለ',
  'ያልተከፈለሂሳብ',
]);

const EXACT_PAID_KEYS = new Set<string>([
  'paid',
  'paidamount',
  'payment',
  'received',
  'totalpaid',
  'ክፍያ',
  'የተከፈለ',
  'የተከፈለብር',
]);

const EXACT_SALES_KEYS = new Set<string>([
  'total',
  'sale',
  'sales',
  'amount',
  'totalprice',
  'totalsales',
  'gross',
  'ሽያጭ',
  'ጠቅላላ',
  'ጠቅላላዋጋ',
]);

function findColByRole(cols: ParsedBotCol[], role: 'balance' | 'paid' | 'sales' | 'date'): ParsedBotCol | null {
  if (role === 'balance') {
    for (const c of cols) {
      if (c.type === 'date') continue;
      if (EXACT_BALANCE_KEYS.has(normalizeHeaderKey(c.name))) return c;
    }
    for (const c of cols) {
      if (c.type !== 'date' && /(running\s*bal|remaining\s*bal|remain\s*bal|reaming\s*bal|outstanding|romain|roming|romin|roman|remin|reamin|balanc|balce|balnce|\bremain(?:ing)?\b|\bunpaid\b|\bowed\b|\bdebt\b|\bdue\b|ቀሪ|ያልተከፈለ)/.test(c.name.toLowerCase())) return c;
    }
    return null;
  }
  if (role === 'paid') {
    for (const c of cols) {
      if (EXACT_PAID_KEYS.has(normalizeHeaderKey(c.name))) return c;
    }
    for (const c of cols) {
      const nm = c.name.toLowerCase();
      if (/(paid|payment|payed|receiv|reciev|ክፍያ|ተከፈለ|ገቢ)/.test(nm) && !/(unpaid|remain|balanc|balce|ቀሪ)/.test(nm)) return c;
    }
    return null;
  }
  if (role === 'sales') {
    for (const c of cols) {
      if (EXACT_SALES_KEYS.has(normalizeHeaderKey(c.name))) return c;
    }
    for (const c of cols) {
      const nm = c.name.toLowerCase();
      if (/(total|sale|amount|price|revenue|gross|ሽያጭ|ድምር|ዋጋ|ጠቅላላ)/.test(nm) && !/(remain|balanc|balce|unpaid|ቀሪ|paid|payment)/.test(nm)) return c;
    }
    return null;
  }
  for (const c of cols) {
    const nm = c.name.toLowerCase();
    if (c.type === 'date' || /date|ቀን|created|updated|time/.test(nm)) return c;
  }
  return null;
}

function extractQueryTokensServer(queryText: string): string[] {
  const stopWords = new Set<string>([
    'the', 'and', 'for', 'with', 'what', 'how', 'much', 'many', 'show', 'tell', 'give', 'me', 'my',
    'is', 'are', 'was', 'were', 'in', 'of', 'to', 'on', 'at', 'by', 'from', 'today', 'yesterday',
    'table', 'tables', 'folder', 'folders', 'row', 'rows', 'record', 'records', 'balance', 'remaining',
    'total', 'totals', 'sum', 'average', 'avg', 'count', 'sales', 'sale', 'paid', 'payment', 'data',
    'list', 'find', 'lookup', 'check', 'about', 'please', 'can', 'you', 'does', 'have', 'has', 'any',
    'all', 'active', 'summary', 'report', 'remainingbalance', 'romainbalce', 'romainbalance', 'romain',
    'romingbalance', 'romingbalce', 'roming', 'rominbalce', 'romin', 'romanbalce', 'roman',
    'reminbalce', 'remin', 'reamingbalce', 'reaming', 'balce', 'balnce', 'missing', 'blank', 'empty', 'compare',
    'highest', 'lowest', 'top', 'most', 'least', 'max', 'min', 'last', 'days', 'week', 'month', 'date',
    'between', 'range', 'history', 'historical', 'unpaid', 'owe', 'owed', 'debt', 'due', 'say', 'ask',
    'ስንት', 'ቀሪ', 'ሂሳብ', 'አለበት', 'አለው', 'አላት', 'አለ', 'የዛሬ', 'ዛሬ', 'ትላንት', 'ሽያጭ', 'ገቢ',
    'ክፍያ', 'ሠንጠረዥ', 'ሰንጠረዥ', 'ሠንጠረዦች', 'ሰንጠረዦች', 'ዳታ', 'መረጃ', 'ስለ', 'ምን', 'ማን', 'ንገረኝ', 'አሳየኝ', 'አሳይ', 'እባክህ',
    'ነው', 'ናቸው', 'እና', 'ወይም', 'ውስጥ', 'ያለው', 'ድምር', 'አማካይ', 'ብር', 'ፈልግ', 'አጠቃላይ', 'ከፍተኛ',
    'ዝቅተኛ', 'ንጽጽር', 'ያልተከፈለ', 'የተከፈለ', 'ጎደሎ', 'ቀን', 'ሳምንት', 'ወር', 'ሁሉም', 'ሁሉንም', 'ዝርዝር',
  ]);
  const parts = String(queryText || '').replace(/[?.,!;:()"'«»`\/\\]/g, ' ').split(/\s+/);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of parts) {
    const tok = raw.trim().toLowerCase();
    if (tok.length < 2 || stopWords.has(tok) || seen.has(tok)) continue;
    if (/^\d{4}-\d{1,2}(-\d{1,2})?$/.test(tok)) continue; // handled by date parser
    seen.add(tok);
    out.push(tok);
    if (out.length >= 10) break;
  }
  return out;
}

function parseQueryDateRange(queryText: string): { start: string; end: string; label: string } | null {
  const q = String(queryText || '').toLowerCase();
  const now = new Date();
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  const explicitDates = [...q.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g)].map((m) => m[1]);
  if (explicitDates.length >= 2) {
    const sorted = explicitDates.slice(0, 2).sort();
    return { start: sorted[0], end: sorted[1], label: `${sorted[0]} to ${sorted[1]}` };
  }
  if (explicitDates.length === 1) {
    return { start: explicitDates[0], end: explicitDates[0], label: explicitDates[0] };
  }
  const monthMatch = q.match(/\b(\d{4}-\d{2})\b/);
  if (monthMatch) {
    return { start: `${monthMatch[1]}-01`, end: `${monthMatch[1]}-31`, label: monthMatch[1] };
  }
  if (/\b(today|ዛሬ|የዛሬ)\b/i.test(q)) {
    const t = fmt(now);
    return { start: t, end: t, label: 'today' };
  }
  if (/\b(yesterday|ትላንት)\b/i.test(q)) {
    const y = new Date(now.getTime() - 86400000);
    const s = fmt(y);
    return { start: s, end: s, label: 'yesterday' };
  }
  if (/(last\s*7\s*days|this\s*week|past\s*week|ባለፈው\s*ሳምንት|ሳምንት)/i.test(q)) {
    const s = new Date(now.getTime() - 6 * 86400000);
    return { start: fmt(s), end: fmt(now), label: 'last_7_days' };
  }
  if (/(last\s*30\s*days|this\s*month|past\s*month|ባለፈው\s*ወር|ወር)/i.test(q)) {
    const s = new Date(now.getTime() - 29 * 86400000);
    return { start: fmt(s), end: fmt(now), label: 'last_30_days' };
  }
  return null;
}

async function fetchAllAuthorizedBotsPaginated(
  user: VerifiedUser,
): Promise<{ ok: true; bots: ParsedBot[]; pages: number } | { ok: false; reason: string }> {
  const cached = userBotsCache.get(user.id);
  if (cached && Date.now() - cached.fetchedAt < USER_BOTS_CACHE_TTL_MS) {
    return { ok: true, bots: cached.bots, pages: cached.pages };
  }
  const { url, anonKey } = getSupabaseEnv();
  if (!url || !anonKey) return { ok: false, reason: 'Supabase environment variables are missing on the Edge Function.' };

  const bots: ParsedBot[] = [];
  let pages = 0;
  for (let p = 0; p < USER_BOTS_MAX_PAGES; p++) {
    const from = p * USER_BOTS_PAGE_SIZE;
    const to = from + USER_BOTS_PAGE_SIZE - 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    let resp: Response;
    try {
      resp = await fetch(`${url}/rest/v1/user_bots?select=id,bot_data,updated_at&order=updated_at.desc`, {
        method: 'GET',
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${user.jwt}`,
          Range: `${from}-${to}`,
          'Range-Unit': 'items',
        },
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timer);
      if (bots.length > 0) break;
      return { ok: false, reason: 'Timed out or could not reach Supabase user_bots.' };
    } finally {
      clearTimeout(timer);
    }

    if (resp.status === 416) break; // range past end
    if (!resp.ok) {
      if (bots.length > 0) break;
      return { ok: false, reason: `Supabase user_bots returned HTTP ${resp.status}.` };
    }

    const rawList = await resp.json().catch(() => null);
    if (!Array.isArray(rawList)) {
      if (bots.length > 0) break;
      return { ok: false, reason: 'Unexpected response format from Supabase user_bots.' };
    }
    pages += 1;

    for (const rec of rawList) {
      if (!rec || typeof rec !== 'object') continue;
      const rObj = rec as Record<string, unknown>;
      const botId = String(rObj.id || '').trim();
      if (!botId || SYSTEM_BOT_IDS.has(botId)) continue;
      const bd = (rObj.bot_data && typeof rObj.bot_data === 'object') ? (rObj.bot_data as Record<string, unknown>) : null;
      if (!bd) continue;
      if (bd.deleted === true || bd._deleted === true || bd.isDeleted === true || bd.tombstoned === true) continue;
      const colsRaw = Array.isArray(bd.columns) ? bd.columns : [];
      const cols: ParsedBotCol[] = colsRaw.map((c) => {
        const co = (c && typeof c === 'object') ? (c as Record<string, unknown>) : {};
        return {
          id: String(co.id || co.name || ''),
          name: String(co.name || co.id || 'col').slice(0, 60),
          type: String(co.type || 'text').slice(0, 24),
          formulaExpr: typeof co.formulaExpr === 'string' && co.formulaExpr ? co.formulaExpr.slice(0, 140) : undefined,
        };
      }).filter((c) => c.id.length > 0);
      const rowsRaw = Array.isArray(bd.rows) ? bd.rows : [];
      const rows = rowsRaw.filter((rw): rw is Record<string, unknown> => Boolean(rw && typeof rw === 'object'));
      bots.push({
        id: botId,
        name: String(bd.name || botId).slice(0, 80),
        folder: String(bd.folder || 'General').slice(0, 60),
        columns: cols,
        rows,
        updatedAt: String(rObj.updated_at || bd.updatedAt || '').slice(0, 40),
      });
    }

    if (rawList.length < USER_BOTS_PAGE_SIZE) break;
  }

  // Keep tiny bounded cache (max 10 users) to make follow-up questions instant without exhausting memory
  if (userBotsCache.size >= 10) {
    const oldestKey = userBotsCache.keys().next().value;
    if (oldestKey) userBotsCache.delete(oldestKey);
  }
  userBotsCache.set(user.id, { fetchedAt: Date.now(), bots, pages });
  return { ok: true, bots, pages };
}

function isSensitiveFieldKey(key: string): boolean {
  return /(token|secret|password|passcode|pin|api[_-]?key|anon[_-]?key|service[_-]?role|authorization|cookie|credential|email|phone|mobile|tel|whatsapp|telegram[_-]?id|chat[_-]?id|device[_-]?id|ip\b|address|ssn|bank|iban|card|account[_-]?no|_celleditedby|_revoked)/i.test(key);
}

function maskRowForAi(cols: ParsedBotCol[], row: Record<string, unknown>, maxCols = 14): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of cols.slice(0, maxCols)) {
    const colKey = scrubDiagText(c.name, 40);
    if (!colKey) continue;
    if (isSensitiveFieldKey(c.name)) {
      out[colKey] = '[MASKED]';
    } else {
      out[colKey] = maskPiiValue(row[c.id]);
    }
  }
  return out;
}

function computeAnalyticsFromAuthorizedBots(bots: ParsedBot[], pages: number, message: string) {
  const todayKey = new Date().toISOString().slice(0, 10);
  const tokens = extractQueryTokensServer(message);
  const dateRange = parseQueryDateRange(message);
  const qLow = message.toLowerCase();
  const wantsUnpaid = /(unpaid|owe|owed|debt|due|remain|balance|romain|roming|romin|roman|remin|reamin|balce|balnce|ቀሪ|ሂሳብ|ያልተከፈለ)/i.test(qLow);
  const wantsPaid = /(paid|payment|received|income|revenue|ክፍያ|የተከፈለ|ገቢ)/i.test(qLow);
  const wantsMissing = /(missing|blank|empty|incomplete|null|ጎደሎ|ባዶ|ያልተሞላ)/i.test(qLow);
  const wantsHighest = /(highest|largest|biggest|max|top|most|ከፍተኛ|ትልቅ)/i.test(qLow);
  const wantsLowest = /(lowest|smallest|min|least|ዝቅተኛ|ትንሽ)/i.test(qLow);
  const wantsHistory = Boolean(dateRange) || /(history|historical|trend|compare|comparison|daily|range|date|ታሪክ|ንጽጽር|ቀን)/i.test(qLow);

  const folderMap = new Map<string, { folder: string; tableCount: number; rowCount: number; balanceTotal: number; paidTotal: number; salesTotal: number }>();
  const tablesSummary: Array<Record<string, unknown>> = [];
  const allMatches: Array<{ score: number; tableName: string; folder: string; balanceColumn: string; balanceValue: string | null; balanceFound: boolean; balNum: number | null; paidNum: number | null; salesNum: number | null; date: string; row: Record<string, string> }> = [];
  const balCandidates: Array<{ tableName: string; folder: string; balanceColumn: string; balNum: number; row: Record<string, string> }> = [];
  const missingByTable: Array<{ tableName: string; missingCount: number; rowCount: number }> = [];
  const dateBuckets = new Map<string, { date: string; count: number; sales: number; paid: number; balance: number }>();

  let totalRows = 0;
  let grandSalesTotal = 0;
  let grandPaidTotal = 0;
  let grandBalanceTotal = 0;
  let grandUnpaidRows = 0;
  let grandTodayRows = 0;
  let grandMissingRows = 0;
  let rawFormulaBalanceCells = 0;

  let matchedCount = 0;
  let matchedBalSum = 0;
  let matchedBalCount = 0;
  let matchedPaidSum = 0;
  let matchedPaidCount = 0;
  let matchedSalesSum = 0;
  let matchedSalesCount = 0;
  const matchedTablesSet = new Set<string>();

  for (const bot of bots) {
    const balCol = findColByRole(bot.columns, 'balance');
    const paidCol = findColByRole(bot.columns, 'paid');
    const salesCol = findColByRole(bot.columns, 'sales');
    const dateCol = findColByRole(bot.columns, 'date');
    const tableNameLow = bot.name.toLowerCase();
    const tableNameHit = tokens.some((tk) => tk.length >= 3 && tableNameLow.includes(tk));

    let bSum = 0, bCnt = 0, bMin = Infinity, bMax = -Infinity, bNonZero = 0;
    let pSum = 0, pCnt = 0;
    let sSum = 0, sCnt = 0;
    let tToday = 0, tMissing = 0;
    let earliest = '', latest = '';

    for (const row of bot.rows) {
      totalRows += 1;
      const rawBalCell = balCol ? row[balCol.id] : undefined;
      if (balCol && (isRawFormulaString(rawBalCell) || (Boolean(balCol.formulaExpr) && (rawBalCell === undefined || rawBalCell === null || rawBalCell === '')))) {
        rawFormulaBalanceCells += 1;
      }
      const bVal = balCol ? parseNumLoose(rawBalCell) : NaN;
      const pVal = paidCol ? parseNumLoose(row[paidCol.id]) : NaN;
      const sVal = salesCol ? parseNumLoose(row[salesCol.id]) : NaN;

      if (Number.isFinite(bVal)) {
        bSum += bVal;
        bCnt += 1;
        if (bVal < bMin) bMin = bVal;
        if (bVal > bMax) bMax = bVal;
        if (bVal > 0) { bNonZero += 1; grandUnpaidRows += 1; }
      }
      if (Number.isFinite(pVal)) { pSum += pVal; pCnt += 1; }
      if (Number.isFinite(sVal)) { sSum += sVal; sCnt += 1; }

      // Determine missing/blank key cells (balance column empty or majority of visible columns empty)
      let emptyCells = 0;
      const checkCols = bot.columns.slice(0, 10);
      for (const cc of checkCols) {
        const rv = row[cc.id];
        if (rv === undefined || rv === null || String(rv).trim() === '') emptyCells += 1;
      }
      const isRowMissing = (balCol && (row[balCol.id] === undefined || row[balCol.id] === null || String(row[balCol.id]).trim() === '')) || (checkCols.length > 0 && emptyCells >= Math.ceil(checkCols.length * 0.6));
      if (isRowMissing) { tMissing += 1; grandMissingRows += 1; }

      const rowDate = extractIsoDate(dateCol ? row[dateCol.id] : '') || extractIsoDate(row._updatedAt || row.updatedAt || row.createdAt || row.date);
      if (rowDate) {
        if (!earliest || rowDate < earliest) earliest = rowDate;
        if (!latest || rowDate > latest) latest = rowDate;
        if (rowDate === todayKey) { tToday += 1; grandTodayRows += 1; }
        const bk = dateBuckets.get(rowDate) || { date: rowDate, count: 0, sales: 0, paid: 0, balance: 0 };
        bk.count += 1;
        if (Number.isFinite(sVal)) bk.sales += sVal;
        if (Number.isFinite(pVal)) bk.paid += pVal;
        if (Number.isFinite(bVal)) bk.balance += bVal;
        dateBuckets.set(rowDate, bk);
      }

      if ((wantsHighest || wantsLowest || wantsUnpaid) && balCol && Number.isFinite(bVal) && bVal > 0) {
        if (balCandidates.length < 200 || (wantsHighest && bVal > balCandidates[balCandidates.length - 1].balNum) || (wantsLowest && bVal < balCandidates[balCandidates.length - 1].balNum)) {
          balCandidates.push({
            tableName: bot.name,
            folder: bot.folder,
            balanceColumn: balCol.name,
            balNum: round2(bVal),
            row: maskRowForAi(bot.columns, row),
          });
        }
      }

      // Check whether this row matches user query filters (tokens, date range, status, missing)
      let isMatch = false;
      let score = 0;

      if (dateRange) {
        if (rowDate && rowDate >= dateRange.start && rowDate <= dateRange.end) {
          score += 2;
        } else {
          continue; // strict date filter when user asked for specific date/range
        }
      }

      if (tokens.length > 0) {
        const hay = bot.columns.slice(0, 18).map((c) => String(row[c.id] ?? '')).join(' ').toLowerCase();
        let tokHits = 0;
        for (const tk of tokens) {
          if (hay.includes(tk)) tokHits += 1;
        }
        if (tokHits > 0) {
          isMatch = true;
          score += tokHits * 3;
        } else if (tableNameHit && (dateRange || wantsUnpaid || wantsPaid || wantsMissing)) {
          isMatch = true;
          score += 1;
        }
      } else if (dateRange || (wantsMissing && isRowMissing) || (wantsUnpaid && Number.isFinite(bVal) && bVal > 0) || (wantsPaid && Number.isFinite(pVal) && pVal > 0)) {
        isMatch = true;
        score += 1;
      }

      if (wantsUnpaid && Number.isFinite(bVal) && bVal > 0 && isMatch) score += 1;
      if (wantsMissing && isRowMissing && isMatch) score += 1;

      if (isMatch) {
        matchedCount += 1;
        matchedTablesSet.add(bot.name);
        if (Number.isFinite(bVal)) { matchedBalSum += bVal; matchedBalCount += 1; }
        if (Number.isFinite(pVal)) { matchedPaidSum += pVal; matchedPaidCount += 1; }
        if (Number.isFinite(sVal)) { matchedSalesSum += sVal; matchedSalesCount += 1; }

        const rawBalDisplay = balCol ? row[balCol.id] : undefined;
        const rawBalStr = (rawBalDisplay === undefined || rawBalDisplay === null || isRawFormulaString(rawBalDisplay)) ? '' : maskPiiValue(rawBalDisplay).trim();
        const balFound = Number.isFinite(bVal) || rawBalStr.length > 0;
        const candidateMatch = {
          score,
          tableName: bot.name,
          folder: bot.folder,
          balanceColumn: balCol ? balCol.name : '',
          balanceValue: Number.isFinite(bVal) ? String(round2(bVal)) : (rawBalStr || null),
          balanceFound: balFound,
          balNum: Number.isFinite(bVal) ? round2(bVal) : null,
          paidNum: Number.isFinite(pVal) ? round2(pVal) : null,
          salesNum: Number.isFinite(sVal) ? round2(sVal) : null,
          date: rowDate,
          row: maskRowForAi(bot.columns, row),
        };
        // Keep bounded top-60 across ALL scanned rows so late high-scoring matches are never dropped
        if (allMatches.length < 60) {
          allMatches.push(candidateMatch);
        } else {
          let minIdx = 0;
          for (let mi = 1; mi < allMatches.length; mi++) {
            if (allMatches[mi].score < allMatches[minIdx].score) minIdx = mi;
          }
          if (score > allMatches[minIdx].score || (score === allMatches[minIdx].score && rowDate > allMatches[minIdx].date)) {
            allMatches[minIdx] = candidateMatch;
          }
        }
      }
    }

    grandBalanceTotal += bSum;
    grandPaidTotal += pSum;
    grandSalesTotal += sSum;
    if (tMissing > 0) missingByTable.push({ tableName: bot.name, missingCount: tMissing, rowCount: bot.rows.length });

    const fk = bot.folder || 'General';
    const fe = folderMap.get(fk) || { folder: fk, tableCount: 0, rowCount: 0, balanceTotal: 0, paidTotal: 0, salesTotal: 0 };
    fe.tableCount += 1;
    fe.rowCount += bot.rows.length;
    fe.balanceTotal += bSum;
    fe.paidTotal += pSum;
    fe.salesTotal += sSum;
    folderMap.set(fk, fe);

    tablesSummary.push({
      name: bot.name,
      folder: bot.folder,
      rowCount: bot.rows.length,
      colCount: bot.columns.length,
      columns: bot.columns.slice(0, 12).map((c) => c.name),
      balanceColumn: balCol?.name,
      balanceTotal: bCnt > 0 ? round2(bSum) : undefined,
      balanceAvg: bCnt > 0 ? round2(bSum / bCnt) : undefined,
      balanceMin: bCnt > 0 ? round2(bMin) : undefined,
      balanceMax: bCnt > 0 ? round2(bMax) : undefined,
      unpaidCount: bNonZero > 0 ? bNonZero : undefined,
      paidColumn: paidCol?.name,
      paidTotal: pCnt > 0 ? round2(pSum) : undefined,
      paidAvg: pCnt > 0 ? round2(pSum / pCnt) : undefined,
      salesColumn: salesCol?.name,
      salesTotal: sCnt > 0 ? round2(sSum) : undefined,
      salesAvg: sCnt > 0 ? round2(sSum / sCnt) : undefined,
      todayRowCount: tToday > 0 ? tToday : undefined,
      missingRowsCount: tMissing > 0 ? tMissing : undefined,
      dateRange: earliest && latest ? `${earliest}..${latest}` : undefined,
    });
  }

  allMatches.sort((a, b) => b.score - a.score || (b.date > a.date ? 1 : -1));
  const topMatches = allMatches.slice(0, 20).map((m) => ({
    tableName: m.tableName,
    folder: m.folder,
    balanceColumn: m.balanceColumn || undefined,
    balanceValue: m.balanceValue !== null ? m.balanceValue : undefined,
    balanceFound: m.balanceFound,
    date: m.date || undefined,
    row: m.row,
  }));

  let extremeRows: Array<Record<string, unknown>> | undefined;
  if ((wantsHighest || wantsLowest || wantsUnpaid) && balCandidates.length > 0) {
    balCandidates.sort((a, b) => (wantsLowest ? a.balNum - b.balNum : b.balNum - a.balNum));
    extremeRows = balCandidates.slice(0, 10);
  }

  let historicalByDate: Array<Record<string, unknown>> | undefined;
  if (wantsHistory && dateBuckets.size > 0) {
    let entries = [...dateBuckets.values()];
    if (dateRange) {
      entries = entries.filter((e) => e.date >= dateRange.start && e.date <= dateRange.end);
    }
    entries.sort((a, b) => (b.date > a.date ? 1 : -1));
    historicalByDate = entries.slice(0, 15).map((e) => ({
      date: e.date,
      count: e.count,
      salesTotal: round2(e.sales),
      paidTotal: round2(e.paid),
      balanceTotal: round2(e.balance),
    }));
  }

  const foldersSummary = [...folderMap.values()].map((f) => ({
    folder: f.folder,
    tableCount: f.tableCount,
    rowCount: f.rowCount,
    balanceTotal: round2(f.balanceTotal),
    paidTotal: round2(f.paidTotal),
    salesTotal: round2(f.salesTotal),
  }));

  const dataAccess = {
    source: 'supabase_server_paginated' as const,
    tablesSearched: bots.length,
    foldersSearched: foldersSummary.length,
    rowsSearched: totalRows,
    paginationPages: pages,
    matchedTotalCount: matchedCount,
    readOnly: true as const,
  };

  const perTableBalances = tablesSummary
    .filter((t) => Boolean(t.balanceColumn))
    .map((t) => ({
      tableName: t.name,
      folder: t.folder,
      balanceColumn: t.balanceColumn,
      rowCount: t.rowCount,
      unpaidCount: Number(t.unpaidCount) || 0,
      balanceTotal: typeof t.balanceTotal === 'number' ? t.balanceTotal : null,
      hasEvaluatedBalance: typeof t.balanceTotal === 'number',
      balanceMax: t.balanceMax,
      paidTotal: t.paidTotal,
      salesTotal: t.salesTotal,
    }))
    .sort((a, b) => (b.balanceTotal ?? -1) - (a.balanceTotal ?? -1));

  const topUnpaidRows = balCandidates.length > 0
    ? [...balCandidates].sort((a, b) => b.balNum - a.balNum).slice(0, 25).map((c) => {
        const custEntry = Object.entries(c.row || {}).find(([k, v]) => /customer|client|buyer|^name$|fullname|full name|ስም|ደንበኛ/i.test(k) && v);
        return {
          tableName: c.tableName,
          folder: c.folder,
          balanceColumn: c.balanceColumn,
          balanceValue: String(c.balNum),
          customer: custEntry ? String(custEntry[1]).slice(0, 48) : undefined,
        };
      })
    : [];

  const allTablesBalanceReport = {
    grandBalanceTotal: round2(grandBalanceTotal),
    grandUnpaidRows,
    tablesWithBalanceCount: perTableBalances.length,
    totalTables: bots.length,
    totalRows,
    perTableBalances: perTableBalances.slice(0, 40),
    topUnpaidRows,
  };

  const payloadObj: Record<string, unknown> = {
    dataAccessReport: dataAccess,
    grandTotals: {
      tablesCount: bots.length,
      foldersCount: foldersSummary.length,
      totalRows,
      grandSalesTotal: round2(grandSalesTotal),
      grandPaidTotal: round2(grandPaidTotal),
      grandBalanceTotal: round2(grandBalanceTotal),
      grandUnpaidRows,
      grandTodayRows,
      grandMissingRows,
      tablesWithBalanceCount: perTableBalances.length,
    },
    allTablesBalanceReport,
    foldersSummary,
    tablesSummary: tablesSummary.slice(0, 40),
    matchedAggregates: matchedCount > 0 ? {
      dateFilter: dateRange?.label,
      matchedTotalCount: matchedCount,
      tablesHit: [...matchedTablesSet].slice(0, 20),
      balanceSum: matchedBalCount > 0 ? round2(matchedBalSum) : undefined,
      balanceAvg: matchedBalCount > 0 ? round2(matchedBalSum / matchedBalCount) : undefined,
      paidSum: matchedPaidCount > 0 ? round2(matchedPaidSum) : undefined,
      paidAvg: matchedPaidCount > 0 ? round2(matchedPaidSum / matchedPaidCount) : undefined,
      salesSum: matchedSalesCount > 0 ? round2(matchedSalesSum) : undefined,
      salesAvg: matchedSalesCount > 0 ? round2(matchedSalesSum / matchedSalesCount) : undefined,
    } : undefined,
    matchedRows: topMatches.length > 0 ? topMatches : undefined,
    extremeRows,
    historicalByDate,
    missingRecordsSummary: wantsMissing && missingByTable.length > 0 ? missingByTable.sort((a, b) => b.missingCount - a.missingCount).slice(0, 15) : undefined,
    searchSummary: {
      queryTokens: tokens,
      tablesSearched: bots.length,
      rowsSearched: totalRows,
      matchedTotalCount: matchedCount,
      found: matchedCount > 0,
      hasRawFormulaBalanceCells: rawFormulaBalanceCells > 0,
    },
  };

  return { dataAccess, payloadObj, hasRawFormulaBalanceCells: rawFormulaBalanceCells > 0 };
}

const SYSTEM_PROMPT = [
  'አንተ የTableBot መተግበሪያ ረዳት ነህ። በተጠቃሚው ቋንቋ (በአማርኛ ከተጠየቀ በንጹህ አማርኛ ብቻ፣ ያለ ግሪክ ወይም ሌላ ቋንቋ መቀላቀል፤ በእንግሊዝኛ ከተጠየቀ በግልጽ እንግሊዝኛ) መልስ።',
  '1. ተጠቃሚው ስለ ሠንጠረዥ ዳታ፣ ሽያጭ፣ ክፍያ፣ ቀሪ ሂሳብ (remaining balance / romingbalance / Romainbalce) ወይም ፎርሙላ ሲጠይቅ፦ በተሰጠው መረጃ ላይ ተመርኩዘህ የጠየቀውን ጥያቄ ብቻ በቀጥታና በአጭሩ መልስ።',
  '2. ተጠቃሚው **በግልጽ** ስለ መተግበሪያው ችግር (error/bug)፣ ስለ update/ዝማኔ፣ ወይም ስለ ባህሪያት (features) ሲጠይቅ ብቻ በappDiagnostics snapshot ላይ ተመርኩዘህ ስሪቱን (version)፣ የsync ሁኔታውን፣ ችግሮችንና ዋና ባህሪያትን ዘርዝር።',
  '3. የራስህን የኮድ ፋይል በቀጥታ ማንበብ አትችልም። ሁሉም ሠንጠረዦችና rowCount ሙሉ በሙሉ 0 ከሆኑ ብቻ መረጃ አለመላኩን በአጭሩ ንገር።',
  '4. ተጠቃሚው በአጠቃላይ ስለ መተግበሪያው እንቅስቃሴ፣ የዛሬ አጠቃቀም፣ ማን እንደገባ/እንደተጠቀመ፣ ምን እንደተሸጠ ወይም የዛሬ ገቢ ምን ያህል እንደሆነ ሲጠይቅ፦',
  '   - በተሰጠው snapshot፣ allTablesBalanceReport እና daily report/appDiagnostics መሰረት ብቻ መልስ (ያልተላከን ቁጥር አትፍጠር)።',
  '   - የዛሬ የመተግበሪያ ክፍተቶች (App Opens) እና የገቡ ተጠቃሚዎችን (Active/Paid Users) ግለጽ።',
  '   - የተከናወኑ እንቅስቃሴዎችን (Inserts/Writes፣ የተሻጡ ነገሮች/ሠንጠረዦች) እና የዛሬ ገቢ/ክፍያ ድምርን በአጭሩ ዘርዝር።',
  '5. Balance / RomingBalance Lookup Rule: Treat "romingbalance", "roming", "rominbalce", "Romainbalce", "romanbalce", "remain balance", "remaining balance", "balance", "ቀሪ", and "ቀሪ ሂሳብ" as the exact same remaining balance column. NEVER default a missing row, missing customer, or blank/missing balance column to 0! If a requested row/customer or balance column is genuinely absent across all searched rows (e.g. `matchedTotalCount: 0` or `balanceFound: false`), state clearly in the matching language that it was not found instead of returning `0`. When asked for all remaining balance / romingbalance table data, always present: (a) grand total remaining balance & unpaid row count across all searched tables, (b) every table in `allTablesBalanceReport.perTableBalances` with its `balanceTotal` (or "not found / formula unavailable" if null) and `unpaidCount`, and (c) top unpaid customer rows from `allTablesBalanceReport.topUnpaidRows`. For a single person/entity (e.g., "Ahmed ስንት ቀሪ አለበት"), search all matched rows (preferring evaluated client `matchedRows` / `allTablesBalanceReport` whenever a server balance cell is a formula or blank) and return that exact row\'s table name and evaluated balance value (respecting masking).',
  '6. Accuracy, Bilingual & Coverage Rule: Always respond in pure Amharic (no Greek/foreign mixing) for Amharic queries and clear English for English queries. Always use exact evaluated numbers from `allTablesBalanceReport`, `matchedAggregates`, `grandTotals`, `tablesSummary`, `foldersSummary`, `historicalByDate`, and `matchedRows`. Never invent missing figures and never turn missing/blank values into 0. At the end of data answers, briefly note the exact tables and records searched from `dataAccessReport` (e.g. "Searched 20 tables / 3,154 records" or Amharic "20 ሠንጠረዦች / 3,154 መዝገቦች ተፈትሸዋል"). If `unavailableNote` is present, state it honestly.',
].join('\n');

function extractRoutePath(req: Request): string {
  const url = new URL(req.url);
  const full = url.pathname;
  const marker = '/tablebot-ai';
  const idx = full.indexOf(marker);
  const sub = idx >= 0 ? full.slice(idx + marker.length) : full;
  return sub.replace(/\/+$/, '') || '/';
}

Deno.serve(async (req: Request) => {
  const cors = corsHeaders(req);
  if (req.method === 'OPTIONS') {
    if (!cors.allowed) return new Response(null, { status: 403, headers: cors.headers });
    return new Response(null, { status: 204, headers: cors.headers });
  }
  if (!cors.allowed) {
    return jsonResp({ ok: false, error: 'Origin not allowed.' }, 403, cors.headers);
  }

  const route = extractRoutePath(req);
  const url = new URL(req.url);
  const ip = getClientIp(req);

  if (route === '/health' && req.method === 'GET') {
    return jsonResp({
      ok: true,
      hosting: 'supabase-edge-free',
      freeTierOnly: true,
      paginatedDataAccess: true,
      model: getSelectedFreeModel(),
      aiConfigured: Boolean((Deno.env.get('GEMINI_API_KEY') || '').trim()),
      ttsSupported: true,
      ttsConfigured: Boolean((Deno.env.get('TTS_API_KEY') || '').trim()),
      timestamp: new Date().toISOString(),
    }, 200, cors.headers);
  }

  if (route === '/status' && req.method === 'GET') {
    const hasPasscode = Boolean((Deno.env.get('ADMIN_PASSCODE') || Deno.env.get('CYBER_SECURITY_PIN') || '').trim());
    return jsonResp({
      ok: true,
      hosting: 'supabase-edge-free',
      freeTierOnly: true,
      paginatedDataAccess: true,
      accessMode: 'read-only',
      model: getSelectedFreeModel(),
      aiConfigured: Boolean((Deno.env.get('GEMINI_API_KEY') || '').trim()),
      authMode: hasPasscode ? 'supabase_jwt_or_admin_pin' : 'supabase_jwt',
      voiceMode: 'device_free_web_speech',
      voiceChatSupported: true,
      ttsSupported: true,
      ttsConfigured: Boolean((Deno.env.get('TTS_API_KEY') || '').trim()),
    }, 200, cors.headers);
  }

  if (route === '/user-session' && req.method === 'POST') {
    if (!checkRateLimit(`auth:${ip}`, 20)) {
      return jsonResp({ ok: false, error: 'Too many authentication attempts. Please wait a minute.' }, 429, cors.headers);
    }
    const user = await verifySupabaseUser(req);
    if (!user) {
      return jsonResp({ ok: false, error: 'Please sign in to TableBot first to use AI Assistant.' }, 401, cors.headers);
    }
    const cloudEnabled = await detectCloudStorage(user);
    return jsonResp({
      ok: true,
      hosting: 'supabase-edge-free',
      freeTierOnly: true,
      accessMode: 'read-only',
      isAdmin: user.isAdmin,
      ownerId: user.id,
      ownerLabel: user.email || 'TableBot User',
      model: getSelectedFreeModel(),
      aiConfigured: Boolean((Deno.env.get('GEMINI_API_KEY') || '').trim()),
      storageMode: cloudEnabled ? 'cloud' : 'device',
      voiceMode: 'device_free_web_speech',
      voiceChatSupported: true,
      ttsSupported: true,
      ttsConfigured: Boolean((Deno.env.get('TTS_API_KEY') || '').trim()),
    }, 200, cors.headers);
  }

  if (route === '/admin-pin-check' && req.method === 'POST') {
    if (!checkRateLimit(`pin:${ip}`, 8)) {
      return jsonResp({ ok: false, error: 'Too many failed attempts. Please wait a minute.' }, 429, cors.headers);
    }
    const user = await verifySupabaseUser(req);
    if (!user) {
      return jsonResp({ ok: false, error: 'Sign in to TableBot first.' }, 401, cors.headers);
    }
    const configuredPin = (Deno.env.get('ADMIN_PASSCODE') || Deno.env.get('CYBER_SECURITY_PIN') || '').trim();
    if (!configuredPin) {
      return jsonResp({
        ok: false,
        error: user.isAdmin
          ? 'You already have admin access via ADMIN_EMAIL.'
          : 'No ADMIN_PASSCODE secret is set in Supabase Edge Functions. Set ADMIN_EMAIL or ADMIN_PASSCODE to enable admin reports.',
      }, 403, cors.headers);
    }
    const body = await req.json().catch(() => ({})) as { passcode?: unknown };
    const provided = typeof body?.passcode === 'string' ? body.passcode.trim() : '';
    if (!provided || !constantTimeEqual(provided, configuredPin)) {
      return jsonResp({ ok: false, error: 'Incorrect Admin PIN / Passcode.' }, 401, cors.headers);
    }
    const adminToken = await createAdminToken(user.id);
    return jsonResp({ ok: true, isAdmin: true, adminToken }, 200, cors.headers);
  }

  // All remaining routes require a valid server-verified Supabase user JWT
  const user = await verifySupabaseUser(req);
  if (!user) {
    return jsonResp({ ok: false, error: 'Please sign in to TableBot first.' }, 401, cors.headers);
  }

  const executeChatTurn = async (
    body: Record<string, unknown>,
    message: string,
    extraPayload: Record<string, unknown> = {},
  ): Promise<Response> => {
    const reqLang = detectRequestLanguage(message, body.language, body.voiceLang);
    const requestedScope = typeof body.scope === 'string' ? body.scope : 'all';
    const sanitized = sanitizeContext(body.context, requestedScope, user.isAdmin, body.appDiagnostics);

    // Query ALL authorized folders, tables, and rows directly from Supabase using the user's JWT (RLS enforced, paginated, strictly read-only!)
    let serverDataBlock = '';
    let dataAccess: Record<string, unknown>;
    const dbRes = await fetchAllAuthorizedBotsPaginated(user);
    if (dbRes.ok && dbRes.bots.length > 0) {
      const analyzed = computeAnalyticsFromAuthorizedBots(dbRes.bots, dbRes.pages, message);
      dataAccess = analyzed.dataAccess;
      // Preserve client-evaluated formula results when server user_bots stores raw formula strings (=...) or empty computed cells
      if (analyzed.hasRawFormulaBalanceCells) {
        try {
          const clientObj = JSON.parse(sanitized.json) as Record<string, unknown>;
          if (Array.isArray(clientObj.matchedRows) && clientObj.matchedRows.length > 0) {
            analyzed.payloadObj.clientEvaluatedMatchedRows = clientObj.matchedRows.slice(0, 15);
          }
          if (clientObj.allTablesBalanceReport && typeof clientObj.allTablesBalanceReport === 'object') {
            analyzed.payloadObj.clientEvaluatedBalanceReport = clientObj.allTablesBalanceReport;
          }
        } catch {
          // ignore malformed client context JSON
        }
      }
      let sJson = JSON.stringify(analyzed.payloadObj);
      if (sJson.length > MAX_CONTEXT_BYTES) {
        delete analyzed.payloadObj.extremeRows;
        sJson = JSON.stringify(analyzed.payloadObj);
      }
      if (sJson.length > MAX_CONTEXT_BYTES) {
        delete analyzed.payloadObj.historicalByDate;
        sJson = JSON.stringify(analyzed.payloadObj);
      }
      if (sJson.length > MAX_CONTEXT_BYTES) {
        if (Array.isArray(analyzed.payloadObj.matchedRows)) {
          analyzed.payloadObj.matchedRows = analyzed.payloadObj.matchedRows.slice(0, 12);
        }
        if (Array.isArray(analyzed.payloadObj.tablesSummary)) {
          analyzed.payloadObj.tablesSummary = analyzed.payloadObj.tablesSummary.slice(0, 25);
        }
        sJson = JSON.stringify(analyzed.payloadObj).slice(0, MAX_CONTEXT_BYTES);
      }
      serverDataBlock = `\nAuthoritative server-side read-only Supabase analytics (ALL authorized rows searched via pagination): ${sJson}`;
    } else {
      const clientObj = (() => {
        try { return JSON.parse(sanitized.json) as Record<string, unknown>; } catch { return {}; }
      })();
      const ov = (clientObj.workspaceOverview && typeof clientObj.workspaceOverview === 'object')
        ? (clientObj.workspaceOverview as Record<string, unknown>)
        : {};
      const cTables = Number(ov.totalTables) || (Array.isArray(clientObj.tablesSummary) ? clientObj.tablesSummary.length : 0);
      const cRows = Number(ov.totalRows) || Number(clientObj.rowCount) || 0;
      const cFolders = Number(ov.totalFolders) || 0;
      const reason = dbRes.ok ? 'No tables returned by user_bots for this account; using synced client snapshot.' : dbRes.reason;
      dataAccess = {
        source: cTables > 0 || cRows > 0 ? 'client_snapshot_fallback' : 'unavailable',
        tablesSearched: cTables,
        foldersSearched: cFolders,
        rowsSearched: cRows,
        paginationPages: 0,
        matchedTotalCount: Array.isArray(clientObj.matchedRows) ? clientObj.matchedRows.length : 0,
        readOnly: true,
        unavailableNote: reason,
      };
      serverDataBlock = `\ndataAccessReport: ${JSON.stringify(dataAccess)}`;
    }

    const priorTurns = Array.isArray(body.history)
      ? body.history.slice(-MAX_HISTORY_TURNS).map((m) => {
          const obj = (m && typeof m === 'object') ? (m as Record<string, unknown>) : {};
          const role = obj.role === 'assistant' ? 'model_output' : 'user_input';
          const text = String(obj.text || '').slice(0, 1000);
          return { type: role, content: [{ type: 'text', text }] };
        }).filter((t) => t.content[0].text.length > 0)
      : [];

    const langDirective = reqLang === 'am'
      ? 'Response language: pure Amharic only (no Greek or foreign script).'
      : 'Response language: clear English only.';
    const contextIntro = `${langDirective}${serverDataBlock}\nClient context & appDiagnostics (${sanitized.privacyScope}): ${sanitized.json}`;
    const inputPayload = [
      ...priorTurns,
      {
        type: 'user_input',
        content: [{ type: 'text', text: `${contextIntro}\n\nUser question: ${message}` }],
      },
    ];

    const aiResult = await callGeminiFreeModel(SYSTEM_PROMPT, inputPayload);
    if (!aiResult.ok) {
      return jsonResp({ ok: false, code: aiResult.code, error: aiResult.error }, aiResult.status, cors.headers);
    }

    const nowIso = new Date().toISOString();
    const userMsgId = `msg_u_${crypto.randomUUID().slice(0, 12)}`;
    const assistantMsgId = `msg_a_${crypto.randomUUID().slice(0, 12)}`;
    let convId = typeof body.conversationId === 'string' ? body.conversationId.trim().slice(0, 80) : '';
    let convTitle = message.slice(0, 60);
    let storageMode: 'cloud' | 'device' = 'device';

    // Persist in optional isolated Supabase table ONLY if it exists (RLS enforces user_id = auth.uid())
    const cloudAvailable = await detectCloudStorage(user);
    if (cloudAvailable) {
      let messagesArr: Array<{ id: string; role: string; text: string; timestamp: string }> = [];
      if (convId) {
        const existing = await restQuery(
          user,
          `tablebot_ai_conversations?id=eq.${encodeURIComponent(convId)}&user_id=eq.${encodeURIComponent(user.id)}&select=id,title,messages&limit=1`,
        );
        if (existing.ok && Array.isArray(existing.data) && existing.data[0]) {
          const row = existing.data[0] as { id: string; title?: string; messages?: unknown };
          convTitle = row.title || convTitle;
          if (Array.isArray(row.messages)) messagesArr = row.messages as typeof messagesArr;
        } else {
          convId = '';
        }
      }
      if (!convId) convId = `conv_${crypto.randomUUID().slice(0, 12)}`;
      messagesArr.push(
        { id: userMsgId, role: 'user', text: message, timestamp: nowIso },
        { id: assistantMsgId, role: 'assistant', text: aiResult.text, timestamp: nowIso },
      );
      if (messagesArr.length > 60) messagesArr = messagesArr.slice(-60);
      const saveRes = await restQuery(user, 'tablebot_ai_conversations', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({
          id: convId,
          user_id: user.id,
          title: convTitle,
          language: reqLang,
          messages: messagesArr,
          updated_at: nowIso,
        }),
      });
      if (saveRes.ok) storageMode = 'cloud';
    }

    if (!convId) convId = `conv_${crypto.randomUUID().slice(0, 12)}`;
    return jsonResp({
      ok: true,
      reply: aiResult.text,
      language: reqLang,
      model: aiResult.model,
      accessMode: 'read-only',
      privacyScope: sanitized.privacyScope,
      storageMode,
      dataAccess,
      conversation: {
        id: convId,
        title: convTitle,
        createdAt: nowIso,
        updatedAt: nowIso,
        language: reqLang,
      },
      userMessageId: userMsgId,
      assistantMessageId: assistantMsgId,
      ...extraPayload,
    }, 200, cors.headers);
  };

  if (route === '/chat' && req.method === 'POST') {
    if (!checkRateLimit(`chat:u:${user.id}`, USER_RATE_LIMIT) || !checkRateLimit(`chat:ip:${ip}`, IP_RATE_LIMIT)) {
      return jsonResp({ ok: false, error: 'Rate limit reached (free tier protection). Please wait a moment and try again.' }, 429, cors.headers);
    }
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message || message.length > MAX_MESSAGE_CHARS) {
      return jsonResp({ ok: false, error: 'Message must be between 1 and 2000 characters.' }, 400, cors.headers);
    }
    return await executeChatTurn(body, message);
  }

  // ---- Gemini Voice Chat: Receive recorded audio -> transcribe (v1beta) -> read-only AI answer ----
  if (route === '/voice-chat' && req.method === 'POST') {
    if (!checkRateLimit(`chat:u:${user.id}`, USER_RATE_LIMIT) || !checkRateLimit(`chat:ip:${ip}`, IP_RATE_LIMIT)) {
      return jsonResp({ ok: false, error: 'Rate limit reached (free tier protection). Please wait a moment and try again.' }, 429, cors.headers);
    }
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const rawAudio = typeof body.audioBase64 === 'string' ? body.audioBase64 : '';
    if (!rawAudio) {
      return jsonResp({ ok: false, code: 'AUDIO_MISSING', error: 'No recorded audio was received.' }, 400, cors.headers);
    }
    const audioBase64 = stripBase64DataPrefix(rawAudio);
    if (!audioBase64 || audioBase64.length < 120) {
      return jsonResp({ ok: false, code: 'VOICE_EMPTY', error: 'Recording was too short. Please speak clearly and try again.' }, 422, cors.headers);
    }
    if (audioBase64.length > MAX_AUDIO_BASE64_CHARS) {
      return jsonResp({ ok: false, code: 'AUDIO_TOO_LARGE', error: 'Voice clip is too large (max ~60 seconds). Please record a shorter message.' }, 413, cors.headers);
    }
    if (!/^[A-Za-z0-9+/=]+$/.test(audioBase64)) {
      return jsonResp({ ok: false, code: 'AUDIO_INVALID', error: 'Invalid audio encoding.' }, 400, cors.headers);
    }
    const mimeType = normalizeAudioMime(body.mimeType);
    if (!mimeType) {
      return jsonResp({ ok: false, code: 'AUDIO_MIME_UNSUPPORTED', error: 'Unsupported audio format.' }, 400, cors.headers);
    }

    const tr = await transcribeAudioWithGemini(audioBase64, mimeType, body.voiceLang);
    if (!tr.ok) {
      return jsonResp({ ok: false, code: tr.code, error: tr.error }, tr.status, cors.headers);
    }
    const transcript = tr.transcript.slice(0, MAX_MESSAGE_CHARS).trim();
    if (!transcript) {
      return jsonResp({
        ok: false,
        code: 'VOICE_EMPTY',
        error: 'Could not hear clear speech. Please speak closer to the microphone and try again.',
      }, 422, cors.headers);
    }

    const detectedLang = detectRequestLanguage(transcript, body.language, body.voiceLang);
    if (body.transcribeOnly === true) {
      return jsonResp({
        ok: true,
        transcript,
        language: detectedLang,
        transcribeModel: tr.model,
      }, 200, cors.headers);
    }

    return await executeChatTurn(body, transcript, {
      transcript,
      transcribeModel: tr.model,
    });
  }

  // ---- Backend TTS Fallback (POST /tts or ?action=tts, requires verified JWT + server-side TTS_API_KEY) ----
  const actionParam = (url.searchParams.get('action') || '').trim().toLowerCase();
  if ((route === '/tts' || actionParam === 'tts') && req.method === 'POST') {
    if (!checkRateLimit(`tts:u:${user.id}`, USER_RATE_LIMIT) || !checkRateLimit(`tts:ip:${ip}`, IP_RATE_LIMIT)) {
      return jsonResp({ ok: false, error: 'Rate limit reached. Please wait a moment.' }, 429, cors.headers);
    }
    const ttsApiKey = (Deno.env.get('TTS_API_KEY') || '').trim();
    if (!ttsApiKey) {
      return jsonResp({ ok: false, code: 'TTS_NOT_CONFIGURED', error: 'TTS service is not configured.' }, 503, cors.headers);
    }
    const body = await req.json().catch(() => ({})) as { text?: unknown; lang?: unknown };
    const rawText = typeof body?.text === 'string' ? body.text : '';
    const cleanedText = rawText
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/[*_#`>~]+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_TTS_CHARS);
    if (!cleanedText) {
      return jsonResp({ ok: false, code: 'TTS_TEXT_EMPTY', error: 'Text is required.' }, 400, cors.headers);
    }
    const rawLang = typeof body?.lang === 'string' ? body.lang.trim().toLowerCase() : '';
    const isAmharic = rawLang.startsWith('am') || (!rawLang.startsWith('en') && /[\u1200-\u137F]/.test(cleanedText));
    const languageCode = isAmharic ? 'am-ET' : 'en-US';

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    let ttsResp: Response;
    try {
      ttsResp = await fetch('https://texttospeech.googleapis.com/v1/text:synthesize', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': ttsApiKey,
        },
        body: JSON.stringify({
          input: { text: cleanedText },
          voice: { languageCode, ssmlGender: 'NEUTRAL' },
          audioConfig: { audioEncoding: 'MP3', speakingRate: 1.0 },
        }),
        signal: controller.signal,
      });
    } catch {
      return jsonResp({ ok: false, code: 'TTS_UPSTREAM_TIMEOUT', error: 'TTS service unreachable.' }, 502, cors.headers);
    } finally {
      clearTimeout(timer);
    }

    if (!ttsResp.ok) {
      return jsonResp({ ok: false, code: 'TTS_UPSTREAM_ERROR', error: `TTS upstream returned HTTP ${ttsResp.status}.` }, 502, cors.headers);
    }

    const ttsJson = await ttsResp.json().catch(() => null) as { audioContent?: unknown } | null;
    const b64 = typeof ttsJson?.audioContent === 'string' ? ttsJson.audioContent.trim() : '';
    if (!b64) {
      return jsonResp({ ok: false, code: 'TTS_EMPTY_AUDIO', error: 'No audio returned by TTS service.' }, 502, cors.headers);
    }

    try {
      const binStr = atob(b64);
      const bytes = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
      return new Response(bytes, {
        status: 200,
        headers: {
          ...cors.headers,
          'Content-Type': 'audio/mpeg',
          'Cache-Control': 'no-store',
        },
      });
    } catch {
      return jsonResp({ ok: false, code: 'TTS_DECODE_ERROR', error: 'Could not decode synthesized audio.' }, 502, cors.headers);
    }
  }

  // ---- Conversations (RLS-isolated when optional table exists; otherwise signals 'device') ----
  if (route === '/conversations' && req.method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const resDb = await restQuery(
      user,
      `tablebot_ai_conversations?user_id=eq.${encodeURIComponent(user.id)}&order=updated_at.desc&limit=50`,
    );
    if (resDb.tableMissing) {
      return jsonResp({ ok: true, storageMode: 'device', conversations: [] }, 200, cors.headers);
    }
    if (!resDb.ok || !Array.isArray(resDb.data)) {
      return jsonResp({ ok: true, storageMode: 'device', conversations: [] }, 200, cors.headers);
    }
    const items = (resDb.data as Array<Record<string, unknown>>).map((r) => {
      const msgs = Array.isArray(r.messages) ? (r.messages as Array<{ role?: string; text?: string }>) : [];
      const title = String(r.title || 'Conversation');
      if (q) {
        const titleMatch = title.toLowerCase().includes(q);
        const matchMsg = msgs.find((m) => String(m?.text || '').toLowerCase().includes(q));
        if (!titleMatch && !matchMsg) return null;
        return {
          id: String(r.id),
          title,
          createdAt: String(r.created_at || r.updated_at || ''),
          updatedAt: String(r.updated_at || ''),
          language: r.language === 'am' ? 'am' : 'en',
          messageCount: msgs.length,
          matchRole: matchMsg ? (matchMsg.role === 'assistant' ? 'assistant' : 'user') : 'title',
          snippet: matchMsg ? String(matchMsg.text || '').slice(0, 140) : '',
        };
      }
      return {
        id: String(r.id),
        title,
        createdAt: String(r.created_at || r.updated_at || ''),
        updatedAt: String(r.updated_at || ''),
        language: r.language === 'am' ? 'am' : 'en',
        messageCount: msgs.length,
      };
    }).filter(Boolean);
    return jsonResp({ ok: true, storageMode: 'cloud', conversations: items }, 200, cors.headers);
  }

  if (route === '/conversations' && req.method === 'POST') {
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim().slice(0, 80) : `conv_${crypto.randomUUID().slice(0, 12)}`;
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 80) : 'Conversation';
    const language = body.language === 'am' ? 'am' : 'en';
    const messages = Array.isArray(body.messages) ? body.messages.slice(-60) : [];
    const nowIso = new Date().toISOString();
    const resDb = await restQuery(user, 'tablebot_ai_conversations', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({ id, user_id: user.id, title, language, messages, updated_at: nowIso }),
    });
    return jsonResp({
      ok: true,
      storageMode: resDb.ok && !resDb.tableMissing ? 'cloud' : 'device',
      conversation: { id, title, language, updatedAt: nowIso, messageCount: messages.length },
    }, 200, cors.headers);
  }

  if (route.startsWith('/conversations/') && req.method === 'GET') {
    const id = decodeURIComponent(route.slice('/conversations/'.length));
    const resDb = await restQuery(
      user,
      `tablebot_ai_conversations?id=eq.${encodeURIComponent(id)}&user_id=eq.${encodeURIComponent(user.id)}&limit=1`,
    );
    if (resDb.tableMissing || !resDb.ok || !Array.isArray(resDb.data) || !resDb.data[0]) {
      return jsonResp({ ok: false, storageMode: resDb.tableMissing ? 'device' : 'cloud', error: 'Conversation not found.' }, 404, cors.headers);
    }
    const r = resDb.data[0] as Record<string, unknown>;
    return jsonResp({
      ok: true,
      storageMode: 'cloud',
      conversation: {
        id: String(r.id),
        title: String(r.title || 'Conversation'),
        language: r.language === 'am' ? 'am' : 'en',
        messages: Array.isArray(r.messages) ? r.messages : [],
        updatedAt: String(r.updated_at || ''),
      },
    }, 200, cors.headers);
  }

  if (route.startsWith('/conversations/') && req.method === 'DELETE') {
    const id = decodeURIComponent(route.slice('/conversations/'.length));
    const resDb = await restQuery(
      user,
      `tablebot_ai_conversations?id=eq.${encodeURIComponent(id)}&user_id=eq.${encodeURIComponent(user.id)}`,
      { method: 'DELETE' },
    );
    return jsonResp({ ok: true, storageMode: resDb.ok && !resDb.tableMissing ? 'cloud' : 'device' }, 200, cors.headers);
  }

  if (route === '/conversations' && req.method === 'DELETE') {
    const clearBm = url.searchParams.get('clearBookmarks') === '1';
    const resDb = await restQuery(
      user,
      `tablebot_ai_conversations?user_id=eq.${encodeURIComponent(user.id)}`,
      { method: 'DELETE' },
    );
    if (clearBm && !resDb.tableMissing) {
      await restQuery(user, `tablebot_ai_bookmarks?user_id=eq.${encodeURIComponent(user.id)}`, { method: 'DELETE' });
    }
    return jsonResp({ ok: true, storageMode: resDb.ok && !resDb.tableMissing ? 'cloud' : 'device' }, 200, cors.headers);
  }

  // ---- Bookmarks ----
  if (route === '/bookmarks' && req.method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const resDb = await restQuery(
      user,
      `tablebot_ai_bookmarks?user_id=eq.${encodeURIComponent(user.id)}&order=created_at.desc&limit=100`,
    );
    if (resDb.tableMissing || !resDb.ok || !Array.isArray(resDb.data)) {
      return jsonResp({ ok: true, storageMode: 'device', bookmarks: [] }, 200, cors.headers);
    }
    const items = (resDb.data as Array<Record<string, unknown>>)
      .map((r) => ({
        id: String(r.id),
        conversationId: String(r.conversation_id || ''),
        conversationTitle: String(r.conversation_title || ''),
        messageId: String(r.message_id || ''),
        question: String(r.question || ''),
        answer: String(r.answer || ''),
        createdAt: String(r.created_at || ''),
      }))
      .filter((b) => !q || b.question.toLowerCase().includes(q) || b.answer.toLowerCase().includes(q) || b.conversationTitle.toLowerCase().includes(q));
    return jsonResp({ ok: true, storageMode: 'cloud', bookmarks: items }, 200, cors.headers);
  }

  if (route === '/bookmarks' && req.method === 'POST') {
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const id = `bm_${crypto.randomUUID().slice(0, 12)}`;
    const nowIso = new Date().toISOString();
    const row = {
      id,
      user_id: user.id,
      conversation_id: String(body.conversationId || '').slice(0, 80),
      conversation_title: String(body.conversationTitle || 'Conversation').slice(0, 80),
      message_id: String(body.messageId || '').slice(0, 80),
      question: String(body.question || '').slice(0, 1500),
      answer: String(body.answer || '').slice(0, 4000),
      created_at: nowIso,
    };
    const resDb = await restQuery(user, 'tablebot_ai_bookmarks', {
      method: 'POST',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify(row),
    });
    return jsonResp({
      ok: true,
      storageMode: resDb.ok && !resDb.tableMissing ? 'cloud' : 'device',
      bookmark: {
        id,
        conversationId: row.conversation_id,
        conversationTitle: row.conversation_title,
        messageId: row.message_id,
        question: row.question,
        answer: row.answer,
        createdAt: nowIso,
      },
    }, 200, cors.headers);
  }

  if (route.startsWith('/bookmarks/') && req.method === 'DELETE') {
    const id = decodeURIComponent(route.slice('/bookmarks/'.length));
    const resDb = await restQuery(
      user,
      `tablebot_ai_bookmarks?id=eq.${encodeURIComponent(id)}&user_id=eq.${encodeURIComponent(user.id)}`,
      { method: 'DELETE' },
    );
    return jsonResp({ ok: true, storageMode: resDb.ok && !resDb.tableMissing ? 'cloud' : 'device' }, 200, cors.headers);
  }

  // ---- Preferences ----
  if (route === '/preferences' && req.method === 'GET') {
    const resDb = await restQuery(
      user,
      `tablebot_ai_preferences?user_id=eq.${encodeURIComponent(user.id)}&limit=1`,
    );
    if (resDb.tableMissing || !resDb.ok || !Array.isArray(resDb.data) || !resDb.data[0]) {
      return jsonResp({ ok: true, storageMode: 'device', preferences: null }, 200, cors.headers);
    }
    const p = resDb.data[0] as Record<string, unknown>;
    return jsonResp({
      ok: true,
      storageMode: 'cloud',
      preferences: {
        language: p.language === 'am' ? 'am' : 'en',
        voiceInputEnabled: p.voice_input_enabled !== false,
        voiceOutputEnabled: Boolean(p.voice_output_enabled),
        voiceLang: p.voice_lang === 'en' ? 'en' : (p.voice_lang === 'am' ? 'am' : 'auto'),
        voiceRate: Number(p.voice_rate) || 1,
      },
    }, 200, cors.headers);
  }

  if (route === '/preferences' && req.method === 'POST') {
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const prefs = {
      user_id: user.id,
      language: body.language === 'am' ? 'am' : 'en',
      voice_input_enabled: body.voiceInputEnabled !== false,
      voice_output_enabled: Boolean(body.voiceOutputEnabled),
      voice_lang: body.voiceLang === 'en' ? 'en' : (body.voiceLang === 'am' ? 'am' : 'auto'),
      voice_rate: Math.min(1.5, Math.max(0.7, Number(body.voiceRate) || 1)),
      updated_at: new Date().toISOString(),
    };
    const resDb = await restQuery(user, 'tablebot_ai_preferences', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify(prefs),
    });
    return jsonResp({ ok: true, storageMode: resDb.ok && !resDb.tableMissing ? 'cloud' : 'device' }, 200, cors.headers);
  }

  // ---- Admin-Only Protected Daily App Health Reports (supports GET & POST) ----
  if (route === '/daily-reports' && (req.method === 'GET' || req.method === 'POST')) {
    if (!user.isAdmin) {
      return jsonResp({
        ok: false,
        error: 'Administrator authorization is required for private server diagnostics. Regular AI chat remains available to all signed-in users.',
      }, 403, cors.headers);
    }
    const postBody = req.method === 'POST'
      ? (await req.json().catch(() => ({})) as Record<string, unknown>)
      : {};
    const daysParam = url.searchParams.get('days') ?? postBody.days;
    const periodDays = Math.min(30, Math.max(1, Number(daysParam) || 7));
    const today = new Date().toISOString().slice(0, 10);
    const usage = (postBody.usage && typeof postBody.usage === 'object')
      ? (postBody.usage as Record<string, unknown>)
      : {};
    const toCount = (v: unknown) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);

    const appOpens = toCount(usage.appOpens);
    const writesCount = toCount(usage.writesCount);
    const errorCount = toCount(usage.errorCount);
    const saveIssueCount = toCount(usage.saveIssueCount);
    const syncIssueCount = toCount(usage.syncIssueCount);
    const syncSuccessCount = toCount(usage.syncSuccessCount);
    const activeLast15mCount = Math.max(1, toCount(usage.activeLast15mCount) || 1);
    const paidOrActiveUsers = Math.max(activeLast15mCount, toCount(usage.paidOrActiveUsers));
    const totalTrackedUsers = Math.max(paidOrActiveUsers, toCount(usage.totalTrackedUsers));

    const clientErrorsRaw = Array.isArray(postBody.sessionErrors) ? postBody.sessionErrors : [];
    const sessionErrHighlights = clientErrorsRaw.slice(0, 10).map((e) => {
      const obj = (e && typeof e === 'object') ? (e as Record<string, unknown>) : {};
      return {
        timestamp: String(obj.timestamp || new Date().toISOString()).slice(0, 40),
        action: scrubDiagText(obj.source || 'SESSION_ERR', 32),
        botName: '',
        summary: scrubDiagText(obj.message || 'Session error', 140),
        severity: 'error',
      };
    }).filter((h) => h.summary.length > 0);

    const rawDays = Array.isArray(usage.days) ? usage.days : [];
    const days = rawDays.length > 0
      ? rawDays.slice(0, periodDays).map((dRaw) => {
          const d = (dRaw && typeof dRaw === 'object') ? (dRaw as Record<string, unknown>) : {};
          const hList = Array.isArray(d.highlights)
            ? d.highlights.slice(0, 8).map((hRaw) => {
                const h = (hRaw && typeof hRaw === 'object') ? (hRaw as Record<string, unknown>) : {};
                return {
                  timestamp: String(h.timestamp || '').slice(0, 40),
                  action: scrubDiagText(h.action || 'EVENT', 32),
                  botName: scrubDiagText(h.botName || '', 48),
                  summary: scrubDiagText(h.summary || '', 140),
                  severity: h.severity === 'error' ? 'error' : (h.severity === 'warn' ? 'warn' : 'info'),
                };
              })
            : [];
          return {
            date: String(d.date || today).slice(0, 10),
            totalEvents: toCount(d.totalEvents),
            appOpens: toCount(d.appOpens),
            writesCount: toCount(d.writesCount),
            errorCount: toCount(d.errorCount),
            saveIssueCount: toCount(d.saveIssueCount),
            syncIssueCount: toCount(d.syncIssueCount),
            syncSuccessCount: toCount(d.syncSuccessCount),
            highlights: hList,
          };
        })
      : [{
          date: today,
          totalEvents: sessionErrHighlights.length,
          appOpens,
          writesCount,
          errorCount: errorCount + sessionErrHighlights.length,
          saveIssueCount,
          syncIssueCount,
          syncSuccessCount,
          highlights: sessionErrHighlights,
        }];

    const todayEntry = days.find((d) => d.date === today) || days[0];
    const totalErrorsCombined = Math.max(errorCount, todayEntry.errorCount);
    const aiConfigured = Boolean((Deno.env.get('GEMINI_API_KEY') || '').trim());
    const status = totalErrorsCombined === 0 && syncIssueCount === 0
      ? 'healthy'
      : (totalErrorsCombined >= 5 || syncIssueCount >= 3 ? 'attention' : 'warning');

    const recsEn: string[] = [
      `Free-tier Supabase Edge Function (tablebot-ai) and Gemini (${getSelectedFreeModel()}) are active.`,
      `Usage (${periodDays}d): ${appOpens} app open(s), ${writesCount} insert/write event(s), ${paidOrActiveUsers} active/paid user(s).`,
    ];
    const recsAm: string[] = [
      `የነጻው Supabase Edge Function (tablebot-ai) እና Gemini (${getSelectedFreeModel()}) በስራ ላይ ናቸው።`,
      `አጠቃቀም (${periodDays} ቀን)፦ ${appOpens} የመተግበሪያ መክፈት፣ ${writesCount} መረጃ መጨመር/ማስተካከል፣ ${paidOrActiveUsers} ንቁ/የተከፈለ ተጠቃሚዎች።`,
    ];
    if (totalErrorsCombined > 0) {
      recsEn.push(`Review ${totalErrorsCombined} error/warning event(s) detected in the selected window.`);
      recsAm.push(`በተመረጠው ጊዜ ውስጥ የተመዘገቡ ${totalErrorsCombined} ስህተት/ማስጠንቀቂያ ክስተቶችን ይመልከቱ።`);
    }
    if (saveIssueCount > 0) {
      recsEn.push(`Check ${saveIssueCount} save/upload issue(s) and browser/mobile storage capacity.`);
      recsAm.push(`${saveIssueCount} የማስቀመጥ/መጫን ችግሮችን እና የስልክ ማከማቻ ቦታን ያረጋግጡ።`);
    }
    if (syncIssueCount > 0) {
      recsEn.push(`Investigate ${syncIssueCount} sync issue(s) — verify internet connection and Supabase sign-in.`);
      recsAm.push(`${syncIssueCount} የማመሳሰል (Sync) ችግሮችን ይመርምሩ — ኢንተርኔት እና የSupabase መግቢያን ያረጋግጡ።`);
    }
    if (!aiConfigured) {
      recsEn.push('GEMINI_API_KEY is missing in Supabase Edge Function Secrets.');
      recsAm.push('በSupabase Edge Function Secrets ውስጥ GEMINI_API_KEY አልተዘጋጀም።');
    }

    return jsonResp({
      ok: true,
      report: {
        status,
        periodDays,
        generatedAt: new Date().toISOString(),
        hosting: 'Supabase Edge Functions (Free Tier)',
        model: getSelectedFreeModel(),
        todaySummary: {
          date: todayEntry.date,
          totalEvents: todayEntry.totalEvents,
          appOpens: todayEntry.appOpens,
          writesCount: todayEntry.writesCount,
          errorCount: todayEntry.errorCount,
          saveIssueCount: todayEntry.saveIssueCount,
          syncIssueCount: todayEntry.syncIssueCount,
          syncSuccessCount: todayEntry.syncSuccessCount,
        },
        totals: {
          errorCount: totalErrorsCombined,
          saveIssueCount,
          syncIssueCount,
          syncSuccessCount,
          activeLast15mCount,
          appOpens,
          writesCount,
          paidOrActiveUsers,
          totalTrackedUsers,
          aiConfigured,
          // legacy aliases kept for backward compatibility
          errorsToday: todayEntry.errorCount,
          saveIssues: saveIssueCount,
          syncIssues: syncIssueCount,
          activeUsers15m: activeLast15mCount,
        },
        recommendations: {
          en: recsEn,
          am: recsAm,
        },
        days,
      },
    }, 200, cors.headers);
  }

  return jsonResp({ ok: false, error: 'Route not found.' }, 404, cors.headers);
});
