import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Express, Request, RequestHandler, Response } from 'express';

export interface OneDriveWorkspaceBot {
  id: string;
  name: string;
  folder?: string;
  description?: string;
  updatedAt?: string;
  lastEditedBy?: string;
  _rev?: number;
  columns?: Array<Record<string, unknown> & { id: string }>;
  rows?: Array<Record<string, unknown> & { id: string }>;
  [key: string]: unknown;
}

export interface OneDriveWorkspaceSnapshot {
  bots: OneDriveWorkspaceBot[];
  customFolders: string[];
  updatedAt: string;
  deletedFolders?: Record<string, { name?: string; deletedAt: string; deletedBy?: string }>;
  deletedBotIds?: Record<string, { folder?: string; deletedAt: string }>;
}

export interface OneDriveQueueItem {
  id: string;
  reason: string;
  revision: number;
  queuedAt: string;
  attempts: number;
  nextRetryAt: number;
  lastError: string;
}

export interface OneDrivePersistedState {
  connected: boolean;
  accountEmail: string;
  accountName: string;
  accountId: string;
  driveId: string;
  driveType: string;
  accessToken: string;
  refreshToken: string;
  tokenExpiresAt: number;
  scope: string;
  folderName: string;
  folderId: string;
  backupFileName: string;
  remoteItemId: string;
  remoteETag: string;
  currentRevision: number;
  lastSyncedRevision: number;
  lastSyncedAt: string;
  lastAttemptAt: string;
  lastError: string;
  pendingQueue: OneDriveQueueItem[];
}

export interface OneDrivePublicStatus {
  configured: boolean;
  connected: boolean;
  accountEmail: string;
  accountName: string;
  driveType: string;
  folderName: string;
  backupFileName: string;
  lastSyncedAt: string;
  lastAttemptAt: string;
  lastError: string;
  syncing: boolean;
  pendingCount: number;
  nextRetryAt: string;
  currentRevision: number;
  lastSyncedRevision: number;
  redirectUri: string;
  tenant: string;
  scopes: string;
}

export interface OneDriveBackupFilePayload {
  format: 'tablebot-onedrive-backup-v1';
  revision: number;
  exportedAt: string;
  customFolders: string[];
  bots: OneDriveWorkspaceBot[];
  deletedFolders: Record<string, { name?: string; deletedAt: string; deletedBy?: string }>;
  deletedBotIds: Record<string, { folder?: string; deletedAt: string }>;
}

export interface OneDriveEngineOptions {
  stateFilePath: string;
  getWorkspaceSnapshot: () => OneDriveWorkspaceSnapshot;
  applyMergedWorkspaceSnapshot: (
    next: OneDriveWorkspaceSnapshot,
    source: 'onedrive_conflict_merge' | 'onedrive_restore',
  ) => void;
  authenticateSession: RequestHandler;
  requireAdmin: RequestHandler;
  onStatusChange?: (status: OneDrivePublicStatus) => void;
  logActivity?: (entry: {
    actor: string;
    action: string;
    summary: string;
  }) => void;
  getActorFromReq?: (req: Request) => string;
  oauthBaseUrl?: string;
  graphBaseUrl?: string;
  clientId?: string;
  clientSecret?: string;
  tenantId?: string;
  redirectUriOverride?: string;
  debounceMs?: number;
  baseRetryMs?: number;
}

interface PendingPkceEntry {
  codeVerifier: string;
  redirectUri: string;
  createdAt: number;
  userId: string;
  email: string;
}

const DEFAULT_FOLDER_NAME = 'TableBotBackups';
const DEFAULT_FILE_NAME = 'tablebot-workspace-latest.json';
const REQUIRED_SCOPES = 'Files.ReadWrite.AppFolder offline_access openid profile email';

function defaultState(): OneDrivePersistedState {
  return {
    connected: false,
    accountEmail: '',
    accountName: '',
    accountId: '',
    driveId: '',
    driveType: '',
    accessToken: '',
    refreshToken: '',
    tokenExpiresAt: 0,
    scope: REQUIRED_SCOPES,
    folderName: DEFAULT_FOLDER_NAME,
    folderId: '',
    backupFileName: DEFAULT_FILE_NAME,
    remoteItemId: '',
    remoteETag: '',
    currentRevision: 0,
    lastSyncedRevision: 0,
    lastSyncedAt: '',
    lastAttemptAt: '',
    lastError: '',
    pendingQueue: [],
  };
}

function normalizeFolder(raw: unknown): string {
  const s = String(raw === undefined || raw === null ? '' : raw).trim();
  return s || 'General';
}

function parseIsoMs(raw: unknown): number {
  if (!raw || typeof raw !== 'string') return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function getRowTimestampMs(row: Record<string, unknown>): number {
  return Math.max(
    parseIsoMs(row._updatedAt),
    parseIsoMs(row.updatedAt),
    parseIsoMs(row._createdAt),
    parseIsoMs(row.createdAt),
  );
}

function getBotTimestampMs(bot: OneDriveWorkspaceBot): number {
  let maxMs = parseIsoMs(bot.updatedAt);
  for (const r of bot.rows || []) {
    if (!r) continue;
    const rm = getRowTimestampMs(r);
    if (rm > maxMs) maxMs = rm;
  }
  return maxMs;
}

function cloneJson<T>(val: T): T {
  return JSON.parse(JSON.stringify(val)) as T;
}

export function mergeBotsNonDestructive(
  localBot: OneDriveWorkspaceBot,
  remoteBot: OneDriveWorkspaceBot,
): OneDriveWorkspaceBot {
  const localTs = getBotTimestampMs(localBot);
  const remoteTs = getBotTimestampMs(remoteBot);
  const localRev = Number(localBot._rev || 0);
  const remoteRev = Number(remoteBot._rev || 0);
  const remoteIsNewer = remoteTs > localTs || (remoteTs === localTs && remoteRev > localRev);

  const primary = cloneJson(remoteIsNewer ? remoteBot : localBot);
  const secondary = remoteIsNewer ? localBot : remoteBot;

  // Merge columns without dropping columns created concurrently on the other side
  const colMap = new Map<string, Record<string, unknown> & { id: string }>();
  for (const c of primary.columns || []) {
    if (c && c.id) colMap.set(String(c.id), cloneJson(c));
  }
  for (const c of secondary.columns || []) {
    if (c && c.id && !colMap.has(String(c.id))) {
      colMap.set(String(c.id), cloneJson(c));
    }
  }

  // Merge rows without duplicates (deduplicated strictly by row.id) and keeping the newer row version
  const rowMap = new Map<string, Record<string, unknown> & { id: string }>();
  for (const r of secondary.rows || []) {
    if (r && r.id) rowMap.set(String(r.id), cloneJson(r));
  }
  for (const r of primary.rows || []) {
    if (!r || !r.id) continue;
    const rid = String(r.id);
    const prev = rowMap.get(rid);
    if (!prev) {
      rowMap.set(rid, cloneJson(r));
    } else {
      const prevTs = getRowTimestampMs(prev);
      const curTs = getRowTimestampMs(r);
      rowMap.set(rid, cloneJson(curTs >= prevTs ? r : prev));
    }
  }

  const maxRev = Math.max(localRev, remoteRev);
  const maxIso = new Date(Math.max(localTs, remoteTs, Date.now())).toISOString();

  return {
    ...primary,
    folder: normalizeFolder(primary.folder || secondary.folder),
    columns: Array.from(colMap.values()),
    rows: Array.from(rowMap.values()),
    _rev: maxRev,
    updatedAt: maxIso,
  };
}

export function mergeWorkspaceSnapshotsNonDestructive(
  localSnap: OneDriveWorkspaceSnapshot,
  remotePayload: Partial<OneDriveBackupFilePayload>,
  mode: 'conflict' | 'restore',
): {
  merged: OneDriveWorkspaceSnapshot;
  addedBots: number;
  addedRows: number;
  updatedRows: number;
} {
  const localDeletedFolders = localSnap.deletedFolders || {};
  const localDeletedBots = localSnap.deletedBotIds || {};
  const remoteDeletedFolders = remotePayload.deletedFolders || {};
  const remoteDeletedBots = remotePayload.deletedBotIds || {};

  const localBotsMap = new Map<string, OneDriveWorkspaceBot>();
  for (const b of localSnap.bots || []) {
    if (b && b.id) localBotsMap.set(String(b.id), cloneJson(b));
  }

  const remoteBotsMap = new Map<string, OneDriveWorkspaceBot>();
  for (const b of remotePayload.bots || []) {
    if (b && b.id) remoteBotsMap.set(String(b.id), cloneJson(b));
  }

  const resultMap = new Map<string, OneDriveWorkspaceBot>();
  let addedBots = 0;
  let addedRows = 0;
  let updatedRows = 0;

  // Keep all local bots unless a newer remote tombstone explicitly deleted them in conflict mode
  for (const [id, lBot] of localBotsMap.entries()) {
    const lTs = getBotTimestampMs(lBot);
    const rTombTs = parseIsoMs(remoteDeletedBots[id]?.deletedAt);
    if (mode === 'conflict' && rTombTs > lTs) {
      continue;
    }
    const rBot = remoteBotsMap.get(id);
    if (!rBot) {
      resultMap.set(id, lBot);
      continue;
    }

    const beforeIds = new Set((lBot.rows || []).map((r) => String(r.id)));
    const beforeTsMap = new Map<string, number>();
    for (const r of lBot.rows || []) {
      if (r && r.id) beforeTsMap.set(String(r.id), getRowTimestampMs(r));
    }

    const mergedBot = mergeBotsNonDestructive(lBot, rBot);
    for (const r of mergedBot.rows || []) {
      if (!r || !r.id) continue;
      const rid = String(r.id);
      if (!beforeIds.has(rid)) addedRows++;
      else if (getRowTimestampMs(r) > (beforeTsMap.get(rid) || 0)) updatedRows++;
    }
    resultMap.set(id, mergedBot);
  }

  // Bring in remote bots not present locally
  for (const [id, rBot] of remoteBotsMap.entries()) {
    if (localBotsMap.has(id)) continue;
    const rTs = getBotTimestampMs(rBot);
    const lTombTs = parseIsoMs(localDeletedBots[id]?.deletedAt);
    if (mode === 'conflict' && lTombTs > rTs) {
      continue;
    }
    resultMap.set(id, cloneJson(rBot));
    addedBots++;
    addedRows += (rBot.rows || []).length;
  }

  const folderMap = new Map<string, string>();
  const addFolder = (fn: string) => {
    const clean = normalizeFolder(fn);
    const key = clean.toLowerCase();
    if (!folderMap.has(key)) folderMap.set(key, clean);
  };

  for (const f of localSnap.customFolders || []) {
    const fk = normalizeFolder(f).toLowerCase();
    const hasActiveBotInFolder = Array.from(resultMap.values()).some(
      (b) => normalizeFolder(b.folder).toLowerCase() === fk,
    );
    const rFolderTomb = parseIsoMs(remoteDeletedFolders[fk]?.deletedAt);
    const localUpdated = parseIsoMs(localSnap.updatedAt);
    if (mode === 'conflict' && !hasActiveBotInFolder && rFolderTomb > localUpdated) continue;
    addFolder(f);
  }

  for (const f of remotePayload.customFolders || []) {
    const fk = normalizeFolder(f).toLowerCase();
    const hasActiveBotInFolder = Array.from(resultMap.values()).some(
      (b) => normalizeFolder(b.folder).toLowerCase() === fk,
    );
    const lFolderTomb = parseIsoMs(localDeletedFolders[fk]?.deletedAt);
    const remoteExported = parseIsoMs(remotePayload.exportedAt);
    if (mode === 'conflict' && !hasActiveBotInFolder && lFolderTomb > remoteExported) continue;
    addFolder(f);
  }

  for (const b of resultMap.values()) {
    addFolder(b.folder || 'General');
  }

  const nextDeletedBots: Record<string, { folder?: string; deletedAt: string }> = {
    ...(mode === 'restore' ? {} : remoteDeletedBots),
    ...localDeletedBots,
  };
  const nextDeletedFolders: Record<string, { name?: string; deletedAt: string; deletedBy?: string }> = {
    ...(mode === 'restore' ? {} : remoteDeletedFolders),
    ...localDeletedFolders,
  };
  // Clear tombstones for restored/active items
  for (const b of resultMap.values()) {
    delete nextDeletedBots[b.id];
    delete nextDeletedFolders[normalizeFolder(b.folder).toLowerCase()];
  }

  return {
    merged: {
      bots: Array.from(resultMap.values()),
      customFolders: Array.from(folderMap.values()),
      updatedAt: new Date().toISOString(),
      deletedFolders: nextDeletedFolders,
      deletedBotIds: nextDeletedBots,
    },
    addedBots,
    addedRows,
    updatedRows,
  };
}

function decodeJwtPayload(jwtToken: string): Record<string, unknown> | null {
  try {
    const parts = String(jwtToken || '').split('.');
    if (parts.length < 2) return null;
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function escapeHtmlText(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderPopupCallbackHtml(opts: {
  ok: boolean;
  title: string;
  message: string;
  postMessagePayload: Record<string, unknown>;
}): string {
  const safeJson = JSON.stringify(opts.postMessagePayload).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtmlText(opts.title)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .card { background: #1e293b; border: 1px solid ${opts.ok ? '#10b981' : '#ef4444'}; border-radius: 14px; padding: 24px; max-width: 420px; width: 100%; text-align: center; box-shadow: 0 20px 45px rgba(0,0,0,0.45); }
    h1 { margin: 0 0 10px; font-size: 18px; color: ${opts.ok ? '#34d399' : '#fca5a5'}; }
    p { margin: 0 0 16px; font-size: 13.5px; color: #cbd5e1; line-height: 1.5; word-break: break-word; }
    button { background: #2563eb; color: #fff; border: 0; border-radius: 8px; padding: 9px 16px; font-weight: 700; cursor: pointer; font-size: 13px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtmlText(opts.title)}</h1>
    <p>${escapeHtmlText(opts.message)}</p>
    <button type="button" onclick="window.close()">Close Window</button>
  </div>
  <script>
    (function () {
      var payload = ${safeJson};
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(payload, '*');
        }
      } catch (e) {}
      try {
        if (typeof BroadcastChannel !== 'undefined') {
          var bc = new BroadcastChannel('tablebot_onedrive_auth');
          bc.postMessage(payload);
          bc.close();
        }
      } catch (e2) {}
      setTimeout(function () {
        try { window.close(); } catch (e3) {}
      }, ${opts.ok ? '900' : '2500'});
    })();
  </script>
</body>
</html>`;
}

export function createOneDriveSyncEngine(opts: OneDriveEngineOptions) {
  const oauthBaseUrl = (opts.oauthBaseUrl || 'https://login.microsoftonline.com').replace(/\/+$/, '');
  const graphBaseUrl = (opts.graphBaseUrl || 'https://graph.microsoft.com').replace(/\/+$/, '');
  const debounceMs = typeof opts.debounceMs === 'number' && opts.debounceMs >= 0 ? opts.debounceMs : 1200;
  const baseRetryMs = typeof opts.baseRetryMs === 'number' && opts.baseRetryMs >= 50 ? opts.baseRetryMs : 5000;

  const getClientId = () => String(opts.clientId ?? process.env.MICROSOFT_CLIENT_ID ?? '').trim();
  const getClientSecret = () => String(opts.clientSecret ?? process.env.MICROSOFT_CLIENT_SECRET ?? '').trim();
  const getTenant = () => String(opts.tenantId ?? process.env.MICROSOFT_TENANT_ID ?? 'consumers').trim() || 'consumers';
  const getRedirectOverride = () => String(opts.redirectUriOverride ?? process.env.MICROSOFT_REDIRECT_URI ?? '').trim();

  let state: OneDrivePersistedState = loadStateFromDisk();
  let syncing = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let activeSyncPromise: Promise<{ ok: boolean; error?: string; conflictMerged?: boolean }> | null = null;
  const pendingPkce = new Map<string, PendingPkceEntry>();

  function loadStateFromDisk(): OneDrivePersistedState {
    try {
      if (fs.existsSync(opts.stateFilePath)) {
        const raw = fs.readFileSync(opts.stateFilePath, 'utf8');
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<OneDrivePersistedState>;
          return {
            ...defaultState(),
            ...parsed,
            folderName: String(parsed.folderName || DEFAULT_FOLDER_NAME),
            backupFileName: String(parsed.backupFileName || DEFAULT_FILE_NAME),
            pendingQueue: Array.isArray(parsed.pendingQueue) ? parsed.pendingQueue : [],
          };
        }
      }
    } catch (err) {
      console.error('Failed to load OneDrive state:', err);
    }
    return defaultState();
  }

  function saveStateToDisk(): void {
    try {
      const dir = path.dirname(opts.stateFilePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = `${opts.stateFilePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
      fs.renameSync(tmp, opts.stateFilePath);
    } catch {
      try {
        fs.writeFileSync(opts.stateFilePath, JSON.stringify(state, null, 2), 'utf8');
      } catch (innerErr) {
        console.error('Failed to save OneDrive state:', innerErr);
      }
    }
  }

  function resolveRedirectUri(req?: Request): string {
    const explicit = getRedirectOverride();
    if (explicit) return explicit;
    const appUrl = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
    if (appUrl) return `${appUrl}/api/onedrive/callback`;

    if (req) {
      const fwdHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
      const rawHost = fwdHost || String(req.headers.host || '').split(',')[0].trim();
      const hostOnly = rawHost.split(':')[0].toLowerCase();
      const isTrustedHost =
        hostOnly === 'localhost' ||
        hostOnly === '127.0.0.1' ||
        hostOnly.endsWith('.run.app') ||
        hostOnly.endsWith('.web.app') ||
        hostOnly.endsWith('.firebaseapp.com');
      if (rawHost && isTrustedHost) {
        const fwdProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
        const proto = hostOnly.endsWith('.run.app')
          ? 'https'
          : fwdProto === 'https' || fwdProto === 'http'
            ? fwdProto
            : req.protocol || 'http';
        return `${proto}://${rawHost}/api/onedrive/callback`;
      }
    }
    const port = process.env.PORT || 3000;
    return `http://localhost:${port}/api/onedrive/callback`;
  }

  function getPublicStatus(req?: Request): OneDrivePublicStatus {
    const earliestRetry = (state.pendingQueue || []).reduce((min, q) => {
      if (!q.nextRetryAt) return min;
      return min === 0 || q.nextRetryAt < min ? q.nextRetryAt : min;
    }, 0);
    return {
      configured: Boolean(getClientId()),
      connected: Boolean(state.connected && (state.refreshToken || state.accessToken)),
      accountEmail: state.accountEmail,
      accountName: state.accountName,
      driveType: state.driveType,
      folderName: state.folderName || DEFAULT_FOLDER_NAME,
      backupFileName: state.backupFileName || DEFAULT_FILE_NAME,
      lastSyncedAt: state.lastSyncedAt,
      lastAttemptAt: state.lastAttemptAt,
      lastError: state.lastError,
      syncing,
      pendingCount: (state.pendingQueue || []).length,
      nextRetryAt: earliestRetry > 0 ? new Date(earliestRetry).toISOString() : '',
      currentRevision: state.currentRevision,
      lastSyncedRevision: state.lastSyncedRevision,
      redirectUri: resolveRedirectUri(req),
      tenant: getTenant(),
      scopes: REQUIRED_SCOPES,
    };
  }

  function emitStatus(): void {
    if (opts.onStatusChange) {
      opts.onStatusChange(getPublicStatus());
    }
  }

  function clearTimers(): void {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function cleanupExpiredPkce(): void {
    const cutoff = Date.now() - 10 * 60_000;
    for (const [k, v] of pendingPkce.entries()) {
      if (v.createdAt < cutoff) pendingPkce.delete(k);
    }
  }

  async function refreshAccessTokenIfNeeded(force = false): Promise<string> {
    if (!state.connected) throw new Error('OneDrive is not connected.');
    if (!force && state.accessToken && state.tokenExpiresAt > Date.now() + 60_000) {
      return state.accessToken;
    }
    if (!state.refreshToken) {
      throw new Error('Microsoft session expired. Please reconnect OneDrive.');
    }
    const clientId = getClientId();
    if (!clientId) throw new Error('MICROSOFT_CLIENT_ID is not configured on the server.');

    const params = new URLSearchParams();
    params.set('client_id', clientId);
    params.set('grant_type', 'refresh_token');
    params.set('refresh_token', state.refreshToken);
    params.set('scope', REQUIRED_SCOPES);
    const clientSecret = getClientSecret();
    if (clientSecret) {
      params.set('client_secret', clientSecret);
    }

    const tokenUrl = `${oauthBaseUrl}/${encodeURIComponent(getTenant())}/oauth2/v2.0/token`;
    const res = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      // non-json error body
    }

    if (!res.ok || typeof json.access_token !== 'string') {
      const errCode = String(json.error || '');
      const errDesc = String(json.error_description || text || `HTTP ${res.status}`);
      if (res.status === 400 || errCode === 'invalid_grant' || errCode === 'interaction_required') {
        state.lastError = `Microsoft authorization expired (${errCode || 'invalid_grant'}). Please click Connect OneDrive again.`;
        saveStateToDisk();
        emitStatus();
      }
      throw new Error(`Token refresh failed: ${errDesc.slice(0, 220)}`);
    }

    state.accessToken = json.access_token;
    if (typeof json.refresh_token === 'string' && json.refresh_token) {
      state.refreshToken = json.refresh_token;
    }
    const expiresInSec = Number(json.expires_in || 3600);
    state.tokenExpiresAt = Date.now() + Math.max(60, expiresInSec) * 1000;
    if (typeof json.scope === 'string' && json.scope) {
      state.scope = json.scope;
    }
    saveStateToDisk();
    return state.accessToken;
  }

  async function graphFetch(
    apiPath: string,
    init: RequestInit = {},
    retryOn401 = true,
  ): Promise<globalThis.Response> {
    const token = await refreshAccessTokenIfNeeded(false);
    const headers = new Headers(init.headers || {});
    headers.set('Authorization', `Bearer ${token}`);
    const url = apiPath.startsWith('http') ? apiPath : `${graphBaseUrl}${apiPath}`;
    const res = await fetch(url, { ...init, headers });
    if (res.status === 401 && retryOn401 && state.refreshToken) {
      const fresh = await refreshAccessTokenIfNeeded(true);
      const retryHeaders = new Headers(init.headers || {});
      retryHeaders.set('Authorization', `Bearer ${fresh}`);
      return fetch(url, { ...init, headers: retryHeaders });
    }
    return res;
  }

  let directAppRootFallback = false;

  async function resolveAppRootId(): Promise<string> {
    const arRes = await graphFetch('/v1.0/me/drive/special/approot?$select=id,name,parentReference', { method: 'GET' });
    if (!arRes.ok) {
      const errTxt = await arRes.text().catch(() => '');
      throw new Error(`Unable to inspect OneDrive AppFolder (${arRes.status}): ${errTxt.slice(0, 180)}`);
    }
    const arJson = (await arRes.json()) as { id?: string; parentReference?: { driveId?: string } };
    if (arJson.parentReference?.driveId && !state.driveId) {
      state.driveId = arJson.parentReference.driveId;
    }
    return String(arJson.id || '');
  }

  async function findChildItem(
    parentId: string,
    targetName: string,
  ): Promise<{ ok: boolean; item?: { id: string; name?: string; eTag?: string; lastModifiedDateTime?: string } }> {
    const listPath = parentId
      ? `/v1.0/me/drive/items/${encodeURIComponent(parentId)}/children?$select=id,name,folder,eTag,lastModifiedDateTime`
      : '/v1.0/me/drive/special/approot/children?$select=id,name,folder,eTag,lastModifiedDateTime';
    const listRes = await graphFetch(listPath, { method: 'GET' });
    if (!listRes.ok) return { ok: false };
    const listJson = (await listRes.json().catch(() => ({}))) as {
      value?: Array<{ id?: string; name?: string; eTag?: string; lastModifiedDateTime?: string }>;
    };
    const low = targetName.trim().toLowerCase();
    for (const item of listJson.value || []) {
      if (item?.id && typeof item.name === 'string' && item.name.trim().toLowerCase() === low) {
        return {
          ok: true,
          item: {
            id: item.id,
            name: item.name,
            eTag: item.eTag,
            lastModifiedDateTime: item.lastModifiedDateTime,
          },
        };
      }
    }
    return { ok: true };
  }

  async function ensureBackupFolderExists(): Promise<string> {
    const folderName = state.folderName || DEFAULT_FOLDER_NAME;
    const appRootId = await resolveAppRootId();

    const listed = await findChildItem(appRootId, folderName);
    if (listed.item?.id) {
      directAppRootFallback = false;
      state.folderId = listed.item.id;
      saveStateToDisk();
      return state.folderId;
    }

    const probeRes = await graphFetch(
      `/v1.0/me/drive/special/approot:/${encodeURIComponent(folderName)}?$select=id,name`,
      { method: 'GET' },
    );
    if (probeRes.ok) {
      const info = (await probeRes.json()) as { id?: string };
      if (info.id) {
        directAppRootFallback = false;
        state.folderId = info.id;
        saveStateToDisk();
        return info.id;
      }
    } else if (probeRes.status !== 404 && !listed.ok) {
      const errTxt = await probeRes.text().catch(() => '');
      throw new Error(`Unable to inspect OneDrive AppFolder (${probeRes.status}): ${errTxt.slice(0, 180)}`);
    }

    const createPath = appRootId
      ? `/v1.0/me/drive/items/${encodeURIComponent(appRootId)}/children`
      : '/v1.0/me/drive/special/approot/children';

    let createRes = await graphFetch(createPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: folderName,
        folder: {},
        '@microsoft.graph.conflictBehavior': 'fail',
      }),
    });
    if (createRes.status === 400) {
      createRes = await graphFetch(createPath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: folderName,
          folder: {},
        }),
      });
    }
    if (createRes.ok) {
      const created = (await createRes.json()) as { id?: string };
      directAppRootFallback = false;
      state.folderId = created.id || '';
      saveStateToDisk();
      return state.folderId;
    }
    if (createRes.status === 409) {
      const retryListed = await findChildItem(appRootId, folderName);
      if (retryListed.item?.id) {
        directAppRootFallback = false;
        state.folderId = retryListed.item.id;
        saveStateToDisk();
        return state.folderId;
      }
      const retryProbe = await graphFetch(
        `/v1.0/me/drive/special/approot:/${encodeURIComponent(folderName)}?$select=id,name`,
        { method: 'GET' },
      );
      if (retryProbe.ok) {
        const info = (await retryProbe.json()) as { id?: string };
        directAppRootFallback = false;
        state.folderId = info.id || '';
        saveStateToDisk();
        return state.folderId;
      }
    }
    if (appRootId && (createRes.status === 400 || createRes.status === 403)) {
      directAppRootFallback = true;
      state.folderId = appRootId;
      saveStateToDisk();
      return appRootId;
    }
    const bodyTxt = await createRes.text().catch(() => '');
    throw new Error(`Failed creating OneDrive backup folder (${createRes.status}): ${bodyTxt.slice(0, 180)}`);
  }

  async function findRemoteBackupMeta(folderId?: string): Promise<{
    id: string;
    eTag: string;
    lastModifiedDateTime: string;
  } | null> {
    const folderName = state.folderName || DEFAULT_FOLDER_NAME;
    const fileName = state.backupFileName || DEFAULT_FILE_NAME;
    const targetParentId = folderId || state.folderId || '';
    if (targetParentId) {
      const listed = await findChildItem(targetParentId, fileName);
      if (listed.item?.id) {
        return {
          id: listed.item.id,
          eTag: String(listed.item.eTag || ''),
          lastModifiedDateTime: String(listed.item.lastModifiedDateTime || ''),
        };
      }
      if (listed.ok && !directAppRootFallback) {
        const rootListed = await findChildItem('', fileName);
        if (rootListed.item?.id) {
          return {
            id: rootListed.item.id,
            eTag: String(rootListed.item.eTag || ''),
            lastModifiedDateTime: String(rootListed.item.lastModifiedDateTime || ''),
          };
        }
      }
      if (listed.ok) return null;
    }
    const metaPath = directAppRootFallback
      ? `/v1.0/me/drive/special/approot:/${encodeURIComponent(fileName)}?$select=id,eTag,lastModifiedDateTime,size`
      : `/v1.0/me/drive/special/approot:/${encodeURIComponent(folderName)}/${encodeURIComponent(fileName)}?$select=id,eTag,lastModifiedDateTime,size`;
    const metaRes = await graphFetch(metaPath, { method: 'GET' });
    if (metaRes.status === 404) return null;
    if (!metaRes.ok) {
      const errTxt = await metaRes.text().catch(() => '');
      throw new Error(`OneDrive metadata read failed (${metaRes.status}): ${errTxt.slice(0, 180)}`);
    }
    const meta = (await metaRes.json()) as { id?: string; eTag?: string; lastModifiedDateTime?: string };
    if (!meta?.id) return null;
    return {
      id: String(meta.id),
      eTag: String(meta.eTag || ''),
      lastModifiedDateTime: String(meta.lastModifiedDateTime || ''),
    };
  }

  async function fetchRemoteBackupFile(): Promise<{
    exists: boolean;
    id: string;
    eTag: string;
    lastModifiedDateTime: string;
    payload: OneDriveBackupFilePayload | null;
  }> {
    let folderId = state.folderId || '';
    if (!folderId) {
      try {
        folderId = await ensureBackupFolderExists();
      } catch {
        // fallback to path probe
      }
    }
    const meta = await findRemoteBackupMeta(folderId);
    if (!meta || !meta.id) {
      return { exists: false, id: '', eTag: '', lastModifiedDateTime: '', payload: null };
    }
    const itemId = meta.id;
    const eTag = meta.eTag;
    const contentPath = `/v1.0/me/drive/items/${encodeURIComponent(itemId)}/content`;
    const contentRes = await graphFetch(contentPath, { method: 'GET' });
    if (!contentRes.ok) {
      const errTxt = await contentRes.text().catch(() => '');
      throw new Error(`OneDrive content download failed (${contentRes.status}): ${errTxt.slice(0, 180)}`);
    }
    const rawJson = (await contentRes.json()) as Partial<OneDriveBackupFilePayload>;
    const payload: OneDriveBackupFilePayload = {
      format: 'tablebot-onedrive-backup-v1',
      revision: Number(rawJson.revision || 0),
      exportedAt: String(rawJson.exportedAt || meta.lastModifiedDateTime || ''),
      customFolders: Array.isArray(rawJson.customFolders) ? rawJson.customFolders : [],
      bots: Array.isArray(rawJson.bots) ? rawJson.bots : [],
      deletedFolders: rawJson.deletedFolders && typeof rawJson.deletedFolders === 'object' ? rawJson.deletedFolders : {},
      deletedBotIds: rawJson.deletedBotIds && typeof rawJson.deletedBotIds === 'object' ? rawJson.deletedBotIds : {},
    };
    return {
      exists: true,
      id: itemId,
      eTag,
      lastModifiedDateTime: meta.lastModifiedDateTime,
      payload,
    };
  }

  function scheduleRetryIfPending(): void {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (!state.connected || !state.pendingQueue.length) return;
    const now = Date.now();
    const earliest = state.pendingQueue.reduce((min, q) => {
      const t = q.nextRetryAt || now + baseRetryMs;
      return min === 0 || t < min ? t : min;
    }, 0);
    const waitMs = Math.max(50, earliest - now);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void processQueueNow('retry_timer');
    }, waitMs);
  }

  function enqueueSync(reason: string, immediate = false): void {
    state.currentRevision = (Number(state.currentRevision) || 0) + 1;
    const rev = state.currentRevision;
    const nowIso = new Date().toISOString();

    if (state.connected) {
      // Collapse unattempted queue entries into the latest revision while keeping backoff attempts if already retrying
      const existing = state.pendingQueue[0];
      if (existing && existing.attempts > 0) {
        existing.revision = rev;
        existing.reason = reason;
        existing.queuedAt = nowIso;
      } else {
        state.pendingQueue = [
          {
            id: `odq_${Date.now()}_${rev}`,
            reason,
            revision: rev,
            queuedAt: nowIso,
            attempts: 0,
            nextRetryAt: 0,
            lastError: '',
          },
        ];
      }
      saveStateToDisk();
      emitStatus();

      if (immediate) {
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = null;
        }
        void processQueueNow(reason);
      } else {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          void processQueueNow(reason);
        }, debounceMs);
      }
    } else {
      saveStateToDisk();
    }
  }

  async function uploadSnapshotWithConflictResolution(targetRevision: number): Promise<{
    eTag: string;
    itemId: string;
    conflictMerged: boolean;
  }> {
    const activeFolderId = await ensureBackupFolderExists();
    const folderName = state.folderName || DEFAULT_FOLDER_NAME;
    const fileName = state.backupFileName || DEFAULT_FILE_NAME;

    let conflictMerged = false;

    for (let attempt = 0; attempt < 3; attempt++) {
      const meta = await findRemoteBackupMeta(activeFolderId);
      let expectedETag = '';

      if (meta && meta.id) {
        state.remoteItemId = meta.id;
        expectedETag = meta.eTag || '';
        const isFirstSyncOrConcurrentChange = Boolean(
          expectedETag && (!state.remoteETag || state.remoteETag !== expectedETag || attempt > 0),
        );
        if (isFirstSyncOrConcurrentChange) {
          const remote = await fetchRemoteBackupFile();
          if (remote.exists && remote.payload) {
            const localSnap = opts.getWorkspaceSnapshot();
            const mergedRes = mergeWorkspaceSnapshotsNonDestructive(localSnap, remote.payload, 'conflict');
            if (mergedRes.addedBots > 0 || mergedRes.addedRows > 0 || mergedRes.updatedRows > 0) {
              opts.applyMergedWorkspaceSnapshot(mergedRes.merged, 'onedrive_conflict_merge');
              conflictMerged = true;
            }
            expectedETag = remote.eTag || expectedETag;
          }
        }
      } else {
        state.remoteItemId = '';
        state.remoteETag = '';
      }

      const currentSnap = opts.getWorkspaceSnapshot();
      const payload: OneDriveBackupFilePayload = {
        format: 'tablebot-onedrive-backup-v1',
        revision: Math.max(targetRevision, state.currentRevision),
        exportedAt: new Date().toISOString(),
        customFolders: currentSnap.customFolders || [],
        bots: currentSnap.bots || [],
        deletedFolders: currentSnap.deletedFolders || {},
        deletedBotIds: currentSnap.deletedBotIds || {},
      };

      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (expectedETag && state.remoteItemId) {
        headers['If-Match'] = expectedETag;
      }

      const contentPath = state.remoteItemId
        ? `/v1.0/me/drive/items/${encodeURIComponent(state.remoteItemId)}/content`
        : activeFolderId
          ? `/v1.0/me/drive/items/${encodeURIComponent(activeFolderId)}:/${encodeURIComponent(fileName)}:/content`
          : `/v1.0/me/drive/special/approot:/${directAppRootFallback ? '' : `${encodeURIComponent(folderName)}/`}${encodeURIComponent(fileName)}:/content`;

      let putRes = await graphFetch(contentPath, {
        method: 'PUT',
        headers,
        body: JSON.stringify(payload, null, 2),
      });

      if (putRes.status === 412) {
        // Concurrent upload happened between preflight GET and PUT — loop, re-fetch, merge, and retry
        state.remoteETag = '';
        continue;
      }
      if ((putRes.status === 404 || putRes.status === 400) && state.remoteItemId) {
        state.remoteItemId = '';
        state.remoteETag = '';
        continue;
      }
      if (!putRes.ok && (putRes.status === 400 || putRes.status === 404) && !state.remoteItemId && activeFolderId) {
        const createFileRes = await graphFetch(`/v1.0/me/drive/items/${encodeURIComponent(activeFolderId)}/children`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: fileName, file: {} }),
        });
        if (createFileRes.ok) {
          const cfJson = (await createFileRes.json().catch(() => null)) as { id?: string } | null;
          if (cfJson?.id) {
            state.remoteItemId = cfJson.id;
            putRes = await graphFetch(`/v1.0/me/drive/items/${encodeURIComponent(cfJson.id)}/content`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload, null, 2),
            });
          }
        }
      }

      if (!putRes.ok) {
        const retryAfter = Number(putRes.headers.get('retry-after') || 0);
        const errTxt = await putRes.text().catch(() => '');
        const msg = `Microsoft Graph upload failed (${putRes.status})${retryAfter ? ` [Retry-After ${retryAfter}s]` : ''}: ${errTxt.slice(0, 200)}`;
        const err = new Error(msg) as Error & { retryAfterMs?: number };
        if (retryAfter > 0) err.retryAfterMs = retryAfter * 1000;
        throw err;
      }

      const uploaded = (await putRes.json()) as { id?: string; eTag?: string };
      if (!uploaded || (!uploaded.id && !uploaded.eTag)) {
        throw new Error('Microsoft Graph returned an incomplete upload confirmation.');
      }
      return {
        itemId: String(uploaded.id || state.remoteItemId || ''),
        eTag: String(uploaded.eTag || ''),
        conflictMerged,
      };
    }

    throw new Error('Simultaneous OneDrive edit conflict could not settle after 3 merge retries.');
  }

  async function processQueueNow(
    triggerReason = 'manual',
  ): Promise<{ ok: boolean; error?: string; conflictMerged?: boolean }> {
    if (activeSyncPromise) {
      return activeSyncPromise;
    }
    if (!state.connected) {
      return { ok: false, error: 'OneDrive is not connected.' };
    }

    activeSyncPromise = (async () => {
      syncing = true;
      state.lastAttemptAt = new Date().toISOString();
      emitStatus();

      try {
        const targetRevision = Math.max(
          state.currentRevision,
          ...state.pendingQueue.map((q) => q.revision || 0),
          1,
        );
        const res = await uploadSnapshotWithConflictResolution(targetRevision);

        state.remoteItemId = res.itemId;
        state.remoteETag = res.eTag;
        state.lastSyncedAt = new Date().toISOString();
        state.lastSyncedRevision = Math.max(state.currentRevision, targetRevision);
        state.lastError = '';
        state.pendingQueue = state.pendingQueue.filter((q) => (q.revision || 0) > state.lastSyncedRevision);
        saveStateToDisk();
        syncing = false;
        emitStatus();

        // If new local mutations queued mid-upload, run one follow-up pass promptly
        if (state.currentRevision > state.lastSyncedRevision || state.pendingQueue.length > 0) {
          debounceTimer = setTimeout(() => {
            debounceTimer = null;
            void processQueueNow('post_upload_followup');
          }, 250);
        }
        return { ok: true, conflictMerged: res.conflictMerged };
      } catch (err: unknown) {
        const errObj = err as Error & { retryAfterMs?: number };
        const msg = String(errObj?.message || err || 'Unknown OneDrive synchronization error');
        const currentItem = state.pendingQueue[0] || {
          id: `odq_${Date.now()}`,
          reason: triggerReason,
          revision: Math.max(state.currentRevision, 1),
          queuedAt: new Date().toISOString(),
          attempts: 0,
          nextRetryAt: 0,
          lastError: '',
        };
        currentItem.attempts = (currentItem.attempts || 0) + 1;
        const backoffMs = errObj?.retryAfterMs
          ? Math.max(baseRetryMs, errObj.retryAfterMs)
          : Math.min(5 * 60_000, baseRetryMs * Math.pow(3, Math.min(currentItem.attempts - 1, 4)));
        currentItem.nextRetryAt = Date.now() + backoffMs;
        currentItem.lastError = msg;
        state.pendingQueue = [currentItem];
        state.lastError = msg;
        saveStateToDisk();
        syncing = false;
        emitStatus();
        scheduleRetryIfPending();
        return { ok: false, error: msg };
      } finally {
        syncing = false;
        activeSyncPromise = null;
      }
    })();

    return activeSyncPromise;
  }

  async function restoreFromOneDrive(actor = 'admin'): Promise<{
    ok: boolean;
    error?: string;
    addedBots?: number;
    addedRows?: number;
    updatedRows?: number;
    totalBots?: number;
  }> {
    if (!state.connected) {
      return { ok: false, error: 'Connect OneDrive first before restoring a backup.' };
    }
    try {
      const remote = await fetchRemoteBackupFile();
      if (!remote.exists || !remote.payload) {
        return { ok: false, error: 'No TableBot backup file found in OneDrive AppFolder yet.' };
      }
      const localSnap = opts.getWorkspaceSnapshot();
      const mergedRes = mergeWorkspaceSnapshotsNonDestructive(localSnap, remote.payload, 'restore');
      opts.applyMergedWorkspaceSnapshot(mergedRes.merged, 'onedrive_restore');

      if (remote.eTag) state.remoteETag = remote.eTag;
      if (remote.id) state.remoteItemId = remote.id;
      saveStateToDisk();

      if (opts.logActivity) {
        opts.logActivity({
          actor,
          action: 'SYNC',
          summary: `Restored/merged OneDrive backup (+${mergedRes.addedBots} table(s), +${mergedRes.addedRows} row(s), ${mergedRes.updatedRows} updated)`,
        });
      }

      // Sync the newly merged canonical set back up to OneDrive if local had extra records
      await processQueueNow('post_restore_merge');

      return {
        ok: true,
        addedBots: mergedRes.addedBots,
        addedRows: mergedRes.addedRows,
        updatedRows: mergedRes.updatedRows,
        totalBots: mergedRes.merged.bots.length,
      };
    } catch (err: unknown) {
      const msg = String((err as Error)?.message || err || 'OneDrive restore failed');
      state.lastError = msg;
      saveStateToDisk();
      emitStatus();
      return { ok: false, error: msg };
    }
  }

  function disconnect(): void {
    clearTimers();
    const rev = state.currentRevision;
    state = {
      ...defaultState(),
      currentRevision: rev,
    };
    saveStateToDisk();
    emitStatus();
  }

  function registerRoutes(app: Express): void {
    app.get('/api/onedrive/status', opts.authenticateSession, (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.json({ ok: true, status: getPublicStatus(req) });
    });

    app.get('/api/onedrive/auth-url', opts.authenticateSession, opts.requireAdmin, (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      cleanupExpiredPkce();
      const clientId = getClientId();
      const redirectUri = resolveRedirectUri(req);
      if (!clientId) {
        res.status(400).json({
          ok: false,
          code: 'MICROSOFT_NOT_CONFIGURED',
          error: 'MICROSOFT_CLIENT_ID is missing on the server. Add your Azure App Registration Client ID in Secrets/env first.',
          redirectUri,
        });
        return;
      }

      const codeVerifier = crypto.randomBytes(48).toString('base64url');
      const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
      const pkceState = crypto.randomBytes(24).toString('hex');
      const actor = opts.getActorFromReq ? opts.getActorFromReq(req) : 'admin';

      pendingPkce.set(pkceState, {
        codeVerifier,
        redirectUri,
        createdAt: Date.now(),
        userId: actor,
        email: actor,
      });

      const params = new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        redirect_uri: redirectUri,
        response_mode: 'query',
        scope: REQUIRED_SCOPES,
        state: pkceState,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        prompt: 'select_account',
      });

      const url = `${oauthBaseUrl}/${encodeURIComponent(getTenant())}/oauth2/v2.0/authorize?${params.toString()}`;
      res.json({ ok: true, url, redirectUri });
    });

    app.get(['/api/onedrive/callback', '/api/onedrive/callback/'], async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');

      const oauthError = String(req.query.error || '').trim();
      const oauthErrorDesc = String(req.query.error_description || '').trim();
      if (oauthError) {
        const msg = oauthErrorDesc || oauthError;
        res.status(400).send(
          renderPopupCallbackHtml({
            ok: false,
            title: 'OneDrive Connection Cancelled',
            message: msg,
            postMessagePayload: { type: 'ONEDRIVE_AUTH_ERROR', error: msg },
          }),
        );
        return;
      }

      const code = String(req.query.code || '').trim();
      const stateParam = String(req.query.state || '').trim();
      cleanupExpiredPkce();
      const pkceEntry = stateParam ? pendingPkce.get(stateParam) : undefined;
      if (stateParam) pendingPkce.delete(stateParam);

      if (!code || !pkceEntry) {
        const msg = 'Invalid or expired Microsoft OAuth authorization state. Please try connecting again.';
        res.status(400).send(
          renderPopupCallbackHtml({
            ok: false,
            title: 'OneDrive Authorization Expired',
            message: msg,
            postMessagePayload: { type: 'ONEDRIVE_AUTH_ERROR', error: msg },
          }),
        );
        return;
      }

      const clientId = getClientId();
      if (!clientId) {
        const msg = 'MICROSOFT_CLIENT_ID is not configured on the server.';
        res.status(500).send(
          renderPopupCallbackHtml({
            ok: false,
            title: 'Server Configuration Missing',
            message: msg,
            postMessagePayload: { type: 'ONEDRIVE_AUTH_ERROR', error: msg },
          }),
        );
        return;
      }

      try {
        const tokenParams = new URLSearchParams({
          client_id: clientId,
          grant_type: 'authorization_code',
          code,
          redirect_uri: pkceEntry.redirectUri,
          code_verifier: pkceEntry.codeVerifier,
          scope: REQUIRED_SCOPES,
        });
        const clientSecret = getClientSecret();
        if (clientSecret) {
          tokenParams.set('client_secret', clientSecret);
        }

        const tokenUrl = `${oauthBaseUrl}/${encodeURIComponent(getTenant())}/oauth2/v2.0/token`;
        const tokenRes = await fetch(tokenUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: tokenParams.toString(),
        });
        const tokenRaw = await tokenRes.text();
        let tokenData: Record<string, unknown> = {};
        try {
          tokenData = tokenRaw ? (JSON.parse(tokenRaw) as Record<string, unknown>) : {};
        } catch {
          // ignore
        }

        if (!tokenRes.ok || typeof tokenData.access_token !== 'string') {
          const msg = String(tokenData.error_description || tokenData.error || `Token exchange failed (${tokenRes.status})`);
          res.status(400).send(
            renderPopupCallbackHtml({
              ok: false,
              title: 'OneDrive Token Exchange Failed',
              message: msg,
              postMessagePayload: { type: 'ONEDRIVE_AUTH_ERROR', error: msg },
            }),
          );
          return;
        }

        const claims = typeof tokenData.id_token === 'string' ? decodeJwtPayload(tokenData.id_token) : null;
        let accountEmail = String(claims?.email || claims?.preferred_username || claims?.upn || '').trim();
        let accountName = String(claims?.name || '').trim();
        let accountId = String(claims?.oid || claims?.sub || '').trim();

        const accessToken = tokenData.access_token;
        const refreshToken = typeof tokenData.refresh_token === 'string' ? tokenData.refresh_token : '';
        const expiresInSec = Number(tokenData.expires_in || 3600);

        // Verify OneDrive drive metadata via Graph API using minimum AppFolder permissions
        let driveId = '';
        let driveType = 'personal';
        const driveRes = await fetch(`${graphBaseUrl}/v1.0/me/drive?$select=id,driveType,owner`, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (driveRes.ok) {
          const driveJson = (await driveRes.json()) as {
            id?: string;
            driveType?: string;
            owner?: { user?: { displayName?: string; email?: string; id?: string } };
          };
          driveId = String(driveJson.id || '');
          driveType = String(driveJson.driveType || 'personal');
          if (!accountName && driveJson.owner?.user?.displayName) accountName = driveJson.owner.user.displayName;
          if (!accountEmail && driveJson.owner?.user?.email) accountEmail = driveJson.owner.user.email;
          if (!accountId && driveJson.owner?.user?.id) accountId = driveJson.owner.user.id;
        }

        state = {
          ...state,
          connected: true,
          accountEmail: accountEmail || accountName || 'Microsoft Account',
          accountName: accountName || accountEmail || 'OneDrive Personal',
          accountId,
          driveId,
          driveType,
          accessToken,
          refreshToken,
          tokenExpiresAt: Date.now() + Math.max(60, expiresInSec) * 1000,
          scope: typeof tokenData.scope === 'string' && tokenData.scope ? tokenData.scope : REQUIRED_SCOPES,
          folderName: state.folderName || DEFAULT_FOLDER_NAME,
          backupFileName: state.backupFileName || DEFAULT_FILE_NAME,
          remoteETag: '',
          lastError: '',
        };
        saveStateToDisk();

        if (opts.logActivity) {
          opts.logActivity({
            actor: pkceEntry.email || 'admin',
            action: 'AUTH',
            summary: `Connected Microsoft OneDrive (${state.accountEmail})`,
          });
        }

        // Kick off initial safe sync right away (wait up to 4s for immediate status, continue in background if slow)
        await Promise.race([
          enqueueSyncAndReturnPromise('onedrive_connected'),
          new Promise((resolve) => setTimeout(resolve, 4000)),
        ]);

        emitStatus();
        res.status(200).send(
          renderPopupCallbackHtml({
            ok: true,
            title: 'OneDrive Connected',
            message: `Connected to ${state.accountEmail}. Automatic backup sync to Apps/${state.folderName} is now active.`,
            postMessagePayload: {
              type: 'ONEDRIVE_AUTH_SUCCESS',
              accountEmail: state.accountEmail,
              accountName: state.accountName,
            },
          }),
        );
      } catch (err: unknown) {
        const msg = String((err as Error)?.message || err || 'Unexpected OAuth callback error');
        state.lastError = msg;
        saveStateToDisk();
        emitStatus();
        res.status(500).send(
          renderPopupCallbackHtml({
            ok: false,
            title: 'OneDrive Setup Error',
            message: msg,
            postMessagePayload: { type: 'ONEDRIVE_AUTH_ERROR', error: msg },
          }),
        );
      }
    });

    app.post('/api/onedrive/sync-now', opts.authenticateSession, opts.requireAdmin, async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      if (!state.connected) {
        res.status(400).json({ ok: false, error: 'Connect your Microsoft OneDrive account first.', status: getPublicStatus(req) });
        return;
      }
      const result = await processQueueNow('manual_sync_now');
      const status = getPublicStatus(req);
      if (!result.ok) {
        res.status(502).json({ ok: false, error: result.error || 'OneDrive sync failed', status });
        return;
      }
      if (opts.logActivity) {
        const actor = opts.getActorFromReq ? opts.getActorFromReq(req) : 'admin';
        opts.logActivity({
          actor,
          action: 'SYNC',
          summary: `Manual OneDrive sync succeeded (${status.accountEmail})`,
        });
      }
      res.json({ ok: true, conflictMerged: Boolean(result.conflictMerged), status });
    });

    app.post('/api/onedrive/restore', opts.authenticateSession, opts.requireAdmin, async (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const actor = opts.getActorFromReq ? opts.getActorFromReq(req) : 'admin';
      const result = await restoreFromOneDrive(actor);
      const status = getPublicStatus(req);
      if (!result.ok) {
        res.status(result.error?.includes('Connect') ? 400 : 502).json({ ok: false, error: result.error, status });
        return;
      }
      res.json({ ...result, status });
    });

    app.post('/api/onedrive/disconnect', opts.authenticateSession, opts.requireAdmin, (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      const prevEmail = state.accountEmail;
      disconnect();
      if (opts.logActivity && prevEmail) {
        const actor = opts.getActorFromReq ? opts.getActorFromReq(req) : 'admin';
        opts.logActivity({
          actor,
          action: 'AUTH',
          summary: `Disconnected Microsoft OneDrive (${prevEmail})`,
        });
      }
      res.json({ ok: true, status: getPublicStatus(req) });
    });
  }

  function enqueueSyncAndReturnPromise(reason: string): Promise<{ ok: boolean; error?: string; conflictMerged?: boolean }> {
    enqueueSync(reason, true);
    return activeSyncPromise || processQueueNow(reason);
  }

  // Resume pending retries across server restarts cleanly
  if (state.connected && state.pendingQueue.length > 0) {
    scheduleRetryIfPending();
  }

  return {
    registerRoutes,
    enqueueSync,
    processQueueNow,
    restoreFromOneDrive,
    disconnect,
    getPublicStatus,
    destroy: clearTimers,
  };
}
