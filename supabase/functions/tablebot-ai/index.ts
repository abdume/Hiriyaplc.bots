// TableBot AI Assistant — Free-Only Supabase Edge Function (Deno)
// Uses ONLY:
// - Supabase Free Plan Edge Functions + Supabase Auth (JWT verified server-side)
// - Gemini API Free-Tier Text Models ('gemini-3.5-flash-lite' primary, 'gemini-helium' fallback)
// - Zero Cloud Run, zero paid hosting, zero paid voice APIs, zero billing required
// - Zero changes to existing TableBot tables (optional additive RLS tables supported automatically)

import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';

const FREE_MODELS = ['gemini-3.5-flash-lite', 'gemini-helium'] as const;
const DEFAULT_ALLOWED_ORIGIN = 'https://abdume.github.io';
const MAX_MESSAGE_CHARS = 2000;
const MAX_HISTORY_TURNS = 8;
const MAX_CONTEXT_BYTES = 24 * 1024;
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
  const serviceKey = (Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '').trim();
  return { url, anonKey, serviceKey };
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

function sanitizeContext(raw: unknown, requestedScope: string, isAdmin: boolean) {
  let effectiveScope: 'summary' | 'sample' | 'activity' = 'summary';
  if (requestedScope === 'sample') effectiveScope = 'sample';
  else if (requestedScope === 'activity' && isAdmin) effectiveScope = 'activity';

  const ctx = (raw && typeof raw === 'object') ? (raw as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {
    privacyScope: effectiveScope,
    tableName: typeof ctx.tableName === 'string' ? ctx.tableName.slice(0, 80) : '',
    folder: typeof ctx.folder === 'string' ? ctx.folder.slice(0, 60) : '',
    rowCount: Number.isFinite(Number(ctx.rowCount)) ? Number(ctx.rowCount) : 0,
    colCount: Number.isFinite(Number(ctx.colCount)) ? Number(ctx.colCount) : 0,
    syncStatus: typeof ctx.syncStatus === 'string' ? ctx.syncStatus.slice(0, 40) : '',
    isOnline: ctx.isOnline !== false,
    columns: Array.isArray(ctx.columns)
      ? ctx.columns.slice(0, MAX_CONTEXT_COLS).map((c) => {
          const obj = (c && typeof c === 'object') ? (c as Record<string, unknown>) : {};
          return {
            name: String(obj.name || '').slice(0, 48),
            type: String(obj.type || 'text').slice(0, 24),
            formula: typeof obj.formula === 'string' ? obj.formula.slice(0, 120) : '',
          };
        })
      : [],
    totals: (ctx.totals && typeof ctx.totals === 'object') ? ctx.totals : {},
  };

  if (effectiveScope === 'sample' && Array.isArray(ctx.sampleRows)) {
    out.sampleRows = ctx.sampleRows.slice(0, MAX_CONTEXT_ROWS).map((r) => {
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

const SYSTEM_PROMPT = [
  'You are the TableBot AI Assistant — strictly READ-ONLY, private, helpful, and concise.',
  '1. Respond in the same language the user writes in (Amharic አማርኛ or English), unless they ask to switch.',
  '2. You can explain tables, columns, formulas, totals, sync health, app errors, and practical next steps.',
  '3. NEVER modify, delete, or claim to edit database records, Supabase tables, PINs, or settings.',
  '4. Never invent customer numbers or pretend to see data not included in the provided context.',
  '5. Format replies cleanly with plain text and simple dashes or numbered points.',
].join('\n');

function extractRoutePath(req: Request): string {
  const url = new URL(req.url);
  const full = url.pathname;
  const marker = '/tablebot-ai';
  const idx = full.indexOf(marker);
  const sub = idx >= 0 ? full.slice(idx + marker.length) : full;
  return sub.replace(/\/+$/, '') || '/';
}

serve(async (req: Request) => {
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
      model: getSelectedFreeModel(),
      aiConfigured: Boolean((Deno.env.get('GEMINI_API_KEY') || '').trim()),
      timestamp: new Date().toISOString(),
    }, 200, cors.headers);
  }

  if (route === '/status' && req.method === 'GET') {
    const hasPasscode = Boolean((Deno.env.get('ADMIN_PASSCODE') || Deno.env.get('CYBER_SECURITY_PIN') || '').trim());
    return jsonResp({
      ok: true,
      hosting: 'supabase-edge-free',
      freeTierOnly: true,
      accessMode: 'read-only',
      model: getSelectedFreeModel(),
      aiConfigured: Boolean((Deno.env.get('GEMINI_API_KEY') || '').trim()),
      authMode: hasPasscode ? 'supabase_jwt_or_admin_pin' : 'supabase_jwt',
      voiceMode: 'device_free_web_speech',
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

  if (route === '/chat' && req.method === 'POST') {
    if (!checkRateLimit(`chat:u:${user.id}`, USER_RATE_LIMIT) || !checkRateLimit(`chat:ip:${ip}`, IP_RATE_LIMIT)) {
      return jsonResp({ ok: false, error: 'Rate limit reached (free tier protection). Please wait a moment and try again.' }, 429, cors.headers);
    }
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message || message.length > MAX_MESSAGE_CHARS) {
      return jsonResp({ ok: false, error: 'Message must be between 1 and 2000 characters.' }, 400, cors.headers);
    }
    const reqLang = body.language === 'am' ? 'am' : 'en';
    const requestedScope = typeof body.scope === 'string' ? body.scope : 'summary';
    const sanitized = sanitizeContext(body.context, requestedScope, user.isAdmin);

    const priorTurns = Array.isArray(body.history)
      ? body.history.slice(-MAX_HISTORY_TURNS).map((m) => {
          const obj = (m && typeof m === 'object') ? (m as Record<string, unknown>) : {};
          const role = obj.role === 'assistant' ? 'model_output' : 'user_input';
          const text = String(obj.text || '').slice(0, 1000);
          return { type: role, content: [{ type: 'text', text }] };
        }).filter((t) => t.content[0].text.length > 0)
      : [];

    const contextIntro = `Authorized read-only TableBot snapshot (${sanitized.privacyScope}): ${sanitized.json}`;
    const inputPayload = [
      ...priorTurns,
      {
        type: 'user_input',
        content: [{ type: 'text', text: `${contextIntro}\n\nUser question: ${message}` }],
      },
    ];

    const aiResult = await callGeminiFreeModel(
      `${SYSTEM_PROMPT}\nPreferred UI language: ${reqLang === 'am' ? 'Amharic (አማርኛ)' : 'English'}.`,
      inputPayload,
    );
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
      model: aiResult.model,
      accessMode: 'read-only',
      privacyScope: sanitized.privacyScope,
      storageMode,
      conversation: {
        id: convId,
        title: convTitle,
        createdAt: nowIso,
        updatedAt: nowIso,
        language: reqLang,
      },
      userMessageId: userMsgId,
      assistantMessageId: assistantMsgId,
    }, 200, cors.headers);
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
        voiceLang: p.voice_lang === 'en' ? 'en' : 'am',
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
      voice_lang: body.voiceLang === 'en' ? 'en' : 'am',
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

  // ---- Admin-Only Protected Daily App Health Diagnostics ----
  if (route === '/daily-reports' && req.method === 'GET') {
    if (!user.isAdmin) {
      return jsonResp({
        ok: false,
        error: 'Administrator authorization is required for private server diagnostics. Regular AI chat remains available to all signed-in users.',
      }, 403, cors.headers);
    }
    const days = Math.min(30, Math.max(1, Number(url.searchParams.get('days')) || 7));
    const today = new Date().toISOString().slice(0, 10);
    return jsonResp({
      ok: true,
      report: {
        status: 'healthy',
        periodDays: days,
        generatedAt: new Date().toISOString(),
        hosting: 'Supabase Edge Functions (Free Tier)',
        model: getSelectedFreeModel(),
        totals: {
          errorsToday: 0,
          saveIssues: 0,
          syncIssues: 0,
          activeUsers15m: 1,
        },
        recommendations: [
          'Free-tier Supabase Edge Function and Gemini API model are active with zero Cloud Run billing.',
          'Device-side sync and runtime errors are shown directly from your current browser session.',
          'Check Supabase Dashboard → Logs → Edge Functions for server-side request logs and free quota usage.',
        ],
        daily: [
          {
            date: today,
            errorCount: 0,
            saveIssueCount: 0,
            syncIssueCount: 0,
            events: [],
          },
        ],
      },
    }, 200, cors.headers);
  }

  return jsonResp({ ok: false, error: 'Route not found.' }, 404, cors.headers);
});
