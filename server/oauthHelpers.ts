import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const STATE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PENDING_STATES = 1000;
export const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 days sliding persistent session
const MAX_SESSIONS = 5000;

export const DEFAULT_MICROSOFT_CLIENT_ID = '3357ece6-1125-48d5-abf3-577f58cd3ca7';
export const DEFAULT_MICROSOFT_TENANT = 'common';
export const MICROSOFT_SCOPES = 'offline_access Files.ReadWrite User.Read';

const SESSION_STORE_FILE = path.resolve(process.cwd(), '.tablebot-onedrive-sessions.enc');
const SESSION_KEY_FILE = path.resolve(process.cwd(), '.tablebot-onedrive-session.key');

export interface OAuthAccountProfile {
  name?: string;
  email?: string;
  id?: string;
}

export interface PendingOAuthState {
  nonceHash: string;
  codeVerifier: string;
  clientId: string;
  tenant: string;
  redirectUri: string;
  expiresAt: number;
}

export interface OAuthSessionEntry {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  clientId: string;
  tenant: string;
  account: OAuthAccountProfile | null;
  source?: 'web' | 'device_code' | 'spa';
  origin?: string;
  sessionExpiresAt: number;
}

export interface PendingDeviceCode {
  deviceCode: string;
  clientId: string;
  tenant: string;
  expiresAt: number;
}

const globalStore = globalThis as typeof globalThis & {
  __oauthPendingStates?: Map<string, PendingOAuthState>;
  __oauthSessions?: Map<string, OAuthSessionEntry>;
  __oauthDeviceCodes?: Map<string, PendingDeviceCode>;
  __oauthSessionsLoaded?: boolean;
  __oauthPrimarySessionId?: string | null;
  __oauthEncKey?: Buffer;
};

const pendingStates = (globalStore.__oauthPendingStates ??= new Map<string, PendingOAuthState>());
const sessions = (globalStore.__oauthSessions ??= new Map<string, OAuthSessionEntry>());
const pendingDeviceCodes = (globalStore.__oauthDeviceCodes ??= new Map<string, PendingDeviceCode>());

export const STATE_COOKIE_NAME = 'oauth_state_nonce';
export const SESSION_COOKIE_NAME = 'oauth_session';

function getSessionEncryptionKey(): Buffer {
  if (globalStore.__oauthEncKey) return globalStore.__oauthEncKey;
  const envSecret = String(process.env['SESSION_SECRET'] || process.env['ADMIN_PASSCODE'] || '').trim();
  if (envSecret && envSecret.length >= 16) {
    const derived = crypto.createHash('sha256').update(`tb-od-v1:${envSecret}`, 'utf8').digest();
    globalStore.__oauthEncKey = derived;
    return derived;
  }
  try {
    if (fs.existsSync(SESSION_KEY_FILE)) {
      const hex = fs.readFileSync(SESSION_KEY_FILE, 'utf8').trim();
      if (/^[0-9a-f]{64}$/i.test(hex)) {
        const buf = Buffer.from(hex, 'hex');
        globalStore.__oauthEncKey = buf;
        return buf;
      }
    }
    const fresh = crypto.randomBytes(32);
    fs.writeFileSync(SESSION_KEY_FILE, fresh.toString('hex'), { mode: 0o600, encoding: 'utf8' });
    globalStore.__oauthEncKey = fresh;
    return fresh;
  } catch {
    const fallback = crypto.createHash('sha256').update(`tb-od-fb:${process.cwd()}`, 'utf8').digest();
    globalStore.__oauthEncKey = fallback;
    return fallback;
  }
}

function loadSessionsFromDiskOnce(): void {
  if (globalStore.__oauthSessionsLoaded) return;
  globalStore.__oauthSessionsLoaded = true;
  try {
    if (!fs.existsSync(SESSION_STORE_FILE)) return;
    const raw = fs.readFileSync(SESSION_STORE_FILE, 'utf8').trim();
    if (!raw) return;
    const parts = raw.split('.');
    if (parts.length !== 3) return;
    const iv = Buffer.from(parts[0], 'base64');
    const tag = Buffer.from(parts[1], 'base64');
    const ciphertext = Buffer.from(parts[2], 'base64');
    const key = getSessionEncryptionKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plaintext) as
      | Record<string, OAuthSessionEntry>
      | { version?: number; primarySessionId?: string | null; sessions?: Record<string, OAuthSessionEntry> };
    const now = Date.now();
    const isEnvelope =
      parsed &&
      typeof parsed === 'object' &&
      (parsed as { version?: number }).version === 2 &&
      (parsed as { sessions?: unknown }).sessions &&
      typeof (parsed as { sessions?: unknown }).sessions === 'object';
    const rawMap = isEnvelope
      ? ((parsed as { sessions: Record<string, OAuthSessionEntry> }).sessions || {})
      : (parsed as Record<string, OAuthSessionEntry>);
    if (rawMap && typeof rawMap === 'object') {
      for (const [sid, entry] of Object.entries(rawMap)) {
        if (
          sid &&
          entry &&
          typeof entry.accessToken === 'string' &&
          typeof entry.sessionExpiresAt === 'number' &&
          entry.sessionExpiresAt > now
        ) {
          sessions.set(sid, entry);
        }
      }
    }
    const storedPrimary = isEnvelope
      ? (parsed as { primarySessionId?: string | null }).primarySessionId
      : null;
    if (storedPrimary && sessions.has(storedPrimary)) {
      globalStore.__oauthPrimarySessionId = storedPrimary;
    } else if (!globalStore.__oauthPrimarySessionId && sessions.size > 0) {
      let latestSid: string | null = null;
      let latestExp = -1;
      for (const [sid, entry] of sessions.entries()) {
        if (entry.refreshToken && entry.sessionExpiresAt > latestExp) {
          latestExp = entry.sessionExpiresAt;
          latestSid = sid;
        }
      }
      if (!latestSid) {
        for (const [sid, entry] of sessions.entries()) {
          if (entry.sessionExpiresAt > latestExp) {
            latestExp = entry.sessionExpiresAt;
            latestSid = sid;
          }
        }
      }
      globalStore.__oauthPrimarySessionId = latestSid;
    }
  } catch {
    // Ignore missing/unreadable session store on cold start
  }
}

function persistSessionsToDisk(): void {
  try {
    const obj: Record<string, OAuthSessionEntry> = {};
    const now = Date.now();
    for (const [sid, entry] of sessions.entries()) {
      if (entry.sessionExpiresAt > now) {
        obj[sid] = entry;
      }
    }
    const primarySid =
      globalStore.__oauthPrimarySessionId && obj[globalStore.__oauthPrimarySessionId]
        ? globalStore.__oauthPrimarySessionId
        : null;
    const envelope = {
      version: 2,
      primarySessionId: primarySid,
      sessions: obj,
    };
    const key = getSessionEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(envelope), 'utf8');
    const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const payload = `${iv.toString('base64')}.${tag.toString('base64')}.${enc.toString('base64')}`;
    const tmpFile = `${SESSION_STORE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, payload, { mode: 0o600, encoding: 'utf8' });
    fs.renameSync(tmpFile, SESSION_STORE_FILE);
  } catch {
    // Ignore transient disk persistence errors
  }
}

export function getAppUrl(): string {
  const raw = String(process.env['APP_URL'] || 'http://localhost:3000').trim();
  return raw.replace(/\/+$/, '');
}

export function getExpectedOrigin(): string {
  return new URL(getAppUrl()).origin;
}

export function isAllowedRequestOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return false;
  try {
    return new URL(originHeader).origin === getExpectedOrigin();
  } catch {
    return false;
  }
}

export function getRedirectUri(callbackPath = '/auth/callback'): string {
  const configured = String(process.env['MICROSOFT_REDIRECT_URI'] || '').trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.toString();
      }
    } catch {
      // fall through to APP_URL-derived URI
    }
  }
  const normalizedPath = callbackPath.startsWith('/') ? callbackPath : `/${callbackPath}`;
  return `${getAppUrl()}${normalizedPath}`;
}

export function sanitizeMicrosoftClientId(raw: unknown): string {
  const val = String(raw || '').trim();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val)) {
    return val.toLowerCase();
  }
  const envId = String(process.env['MICROSOFT_CLIENT_ID'] || '').trim();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(envId)) {
    return envId.toLowerCase();
  }
  return DEFAULT_MICROSOFT_CLIENT_ID;
}

export function sanitizeMicrosoftTenant(raw: unknown): string {
  const candidate = String(raw || process.env['MICROSOFT_TENANT_ID'] || DEFAULT_MICROSOFT_TENANT).trim();
  if (/^(common|consumers|organizations|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(candidate)) {
    return candidate.toLowerCase();
  }
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(candidate)) {
    return candidate.toLowerCase();
  }
  return DEFAULT_MICROSOFT_TENANT;
}

export function sanitizeOneDriveSegment(raw: unknown, fallback = 'Item'): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[\x00-\x1f\\/:*?"<>|#%]+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  if (!cleaned || cleaned === '.' || cleaned === '..') return fallback;
  return cleaned;
}

export function sanitizeOneDrivePath(rawPath: unknown): string {
  const parts = String(rawPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && p !== '.' && p !== '..')
    .map((p) => sanitizeOneDriveSegment(p, ''))
    .filter((p) => p.length > 0);
  return parts.join('/');
}

export function encodeGraphPath(relativePath: string): string {
  return sanitizeOneDrivePath(relativePath)
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function toBase64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = toBase64Url(crypto.randomBytes(48));
  const codeChallenge = toBase64Url(crypto.createHash('sha256').update(codeVerifier, 'ascii').digest());
  return { codeVerifier, codeChallenge };
}

export function createOAuthState(meta: {
  codeVerifier: string;
  clientId: string;
  tenant: string;
  redirectUri: string;
}): { state: string; nonce: string } {
  const now = Date.now();
  for (const [key, entry] of pendingStates.entries()) {
    if (entry.expiresAt <= now) pendingStates.delete(key);
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldestKey = pendingStates.keys().next().value;
    if (!oldestKey) break;
    pendingStates.delete(oldestKey);
  }
  const state = crypto.randomBytes(32).toString('hex');
  const nonce = crypto.randomBytes(32).toString('hex');
  pendingStates.set(state, {
    nonceHash: sha256Hex(nonce),
    codeVerifier: meta.codeVerifier,
    clientId: meta.clientId,
    tenant: meta.tenant,
    redirectUri: meta.redirectUri,
    expiresAt: now + STATE_TTL_MS,
  });
  return { state, nonce };
}

export function consumeOAuthState(
  incomingState: string | undefined,
  cookieNonce: string | undefined,
): PendingOAuthState | null {
  if (!incomingState || !cookieNonce) return null;
  const entry = pendingStates.get(incomingState);
  if (!entry) return null;
  pendingStates.delete(incomingState); // Single-use
  if (entry.expiresAt <= Date.now()) return null;

  const expectedBuf = Buffer.from(entry.nonceHash, 'utf8');
  const actualBuf = Buffer.from(sha256Hex(cookieNonce), 'utf8');
  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    return null;
  }
  return entry;
}

export function saveOAuthSession(
  sessionId: string,
  data: Omit<OAuthSessionEntry, 'sessionExpiresAt'>,
  opts?: { markWorkspacePrimary?: boolean },
): void {
  loadSessionsFromDiskOnce();
  const now = Date.now();
  for (const [key, entry] of sessions.entries()) {
    if (entry.sessionExpiresAt <= now) {
      sessions.delete(key);
      if (globalStore.__oauthPrimarySessionId === key) globalStore.__oauthPrimarySessionId = null;
    }
  }
  while (sessions.size >= MAX_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (!oldestKey) break;
    sessions.delete(oldestKey);
    if (globalStore.__oauthPrimarySessionId === oldestKey) globalStore.__oauthPrimarySessionId = null;
  }
  sessions.set(sessionId, {
    ...data,
    sessionExpiresAt: now + SESSION_TTL_MS,
  });
  if (opts?.markWorkspacePrimary !== false) {
    globalStore.__oauthPrimarySessionId = sessionId;
  }
  persistSessionsToDisk();
}

export function getWorkspacePrimarySessionId(): string | null {
  loadSessionsFromDiskOnce();
  const sid = globalStore.__oauthPrimarySessionId;
  if (!sid) return null;
  const entry = getOAuthSession(sid);
  if (!entry) {
    globalStore.__oauthPrimarySessionId = null;
    persistSessionsToDisk();
    return null;
  }
  return sid;
}

export function getOAuthSession(sessionId: string | undefined): OAuthSessionEntry | null {
  if (!sessionId) return null;
  loadSessionsFromDiskOnce();
  const entry = sessions.get(sessionId);
  if (!entry) return null;
  if (entry.sessionExpiresAt <= Date.now()) {
    sessions.delete(sessionId);
    if (globalStore.__oauthPrimarySessionId === sessionId) {
      globalStore.__oauthPrimarySessionId = null;
    }
    persistSessionsToDisk();
    return null;
  }
  return entry;
}

export function touchOAuthSession(sessionId: string | undefined, minRemainingMs = 75 * 24 * 60 * 60 * 1000): void {
  if (!sessionId) return;
  loadSessionsFromDiskOnce();
  const entry = sessions.get(sessionId);
  if (!entry) return;
  const now = Date.now();
  if (entry.sessionExpiresAt - now < minRemainingMs) {
    entry.sessionExpiresAt = now + SESSION_TTL_MS;
    persistSessionsToDisk();
  }
}

export function isLongLivedOneDriveSource(source?: OAuthSessionEntry['source']): boolean {
  return source === 'web' || source === 'device_code';
}

export function deleteOAuthSession(sessionId: string | undefined, opts?: { clearPrimary?: boolean }): void {
  if (!sessionId) return;
  loadSessionsFromDiskOnce();
  let changed = sessions.delete(sessionId);
  if (globalStore.__oauthPrimarySessionId === sessionId && opts?.clearPrimary !== false) {
    globalStore.__oauthPrimarySessionId = null;
    changed = true;
  }
  if (changed) {
    persistSessionsToDisk();
  }
}

export function clearAllOAuthSessions(): void {
  loadSessionsFromDiskOnce();
  sessions.clear();
  globalStore.__oauthPrimarySessionId = null;
  persistSessionsToDisk();
}

export function savePendingDeviceCode(flowId: string, entry: PendingDeviceCode): void {
  const now = Date.now();
  for (const [k, v] of pendingDeviceCodes.entries()) {
    if (v.expiresAt <= now) pendingDeviceCodes.delete(k);
  }
  while (pendingDeviceCodes.size >= 500) {
    const oldest = pendingDeviceCodes.keys().next().value;
    if (!oldest) break;
    pendingDeviceCodes.delete(oldest);
  }
  pendingDeviceCodes.set(flowId, entry);
}

export function getPendingDeviceCode(flowId: string | undefined): PendingDeviceCode | null {
  if (!flowId) return null;
  const entry = pendingDeviceCodes.get(flowId);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    pendingDeviceCodes.delete(flowId);
    return null;
  }
  return entry;
}

export function deletePendingDeviceCode(flowId: string | undefined): void {
  if (flowId) pendingDeviceCodes.delete(flowId);
}

export function renderOAuthCallbackHtml(success: boolean, errorMessage?: string): string {
  const payload = success
    ? { type: 'OAUTH_AUTH_SUCCESS' }
    : { type: 'OAUTH_AUTH_ERROR', error: String(errorMessage || 'Authentication failed') };
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const statusText = success
    ? 'OneDrive connected successfully. This window will close automatically.'
    : 'OneDrive authentication failed. You can close this window and try again.';

  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>OneDrive Authentication</title></head>
  <body style="font-family:system-ui,-apple-system,sans-serif;padding:24px;text-align:center;color:#0F172A;background:#F8FAFC;">
    <script>
      (function () {
        var msg = ${safeJson};
        if (window.opener && window.opener !== window) {
          try { window.opener.postMessage(msg, window.location.origin); } catch (e) {}
          try { window.close(); } catch (e2) {}
        } else {
          window.location.replace('/');
        }
      })();
    </script>
    <p style="font-size:14px;font-weight:600;">${statusText.replace(/</g, '&lt;')}</p>
  </body>
</html>`;
}
