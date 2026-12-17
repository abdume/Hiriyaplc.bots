import React, {
  useState,
  useEffect,
  useMemo,
  useCallback,
  useRef,
  lazy,
  Suspense,
} from 'react';
import { BotCardGrid } from './components/BotCardGrid';
import { NavigationDrawer } from './components/NavigationDrawer';
import { initialBots } from './data/initialBots';
import { BotTable, ColumnDef, SupabaseConfig, SyncStatus } from './types';
import {
  getSavedSupabaseConfig,
  saveSupabaseConfig,
  getSupabaseClient,
  fetchBotsFromSupabase,
  syncBotToSupabase,
  deleteBotFromSupabase,
  subscribeToRealtimeChanges,
} from './services/supabase';
import { CheckCircle2, AlertCircle, X, WifiOff } from 'lucide-react';

// Heavy screens/modals are loaded only when needed (code-split).
const TableView = lazy(() =>
  import('./components/TableView').then((m) => ({ default: m.TableView })),
);
const ColumnPropertiesModal = lazy(() =>
  import('./components/ColumnPropertiesModal').then((m) => ({ default: m.ColumnPropertiesModal })),
);
const TelegramModal = lazy(() =>
  import('./components/TelegramModal').then((m) => ({ default: m.TelegramModal })),
);
const FilterModal = lazy(() =>
  import('./components/FilterModal').then((m) => ({ default: m.FilterModal })),
);
const PivotGraphModal = lazy(() =>
  import('./components/PivotGraphModal').then((m) => ({ default: m.PivotGraphModal })),
);
const SupabaseModal = lazy(() =>
  import('./components/SupabaseModal').then((m) => ({ default: m.SupabaseModal })),
);
const NewBotModal = lazy(() =>
  import('./components/NewBotModal').then((m) => ({ default: m.NewBotModal })),
);
const HelpModal = lazy(() =>
  import('./components/HelpModal').then((m) => ({ default: m.HelpModal })),
);
const ReportsModal = lazy(() =>
  import('./components/ReportsModal').then((m) => ({ default: m.ReportsModal })),
);
const BotSettingsModal = lazy(() =>
  import('./components/BotSettingsModal').then((m) => ({ default: m.BotSettingsModal })),
);

const LOCAL_STORAGE_BOTS_KEY = 'tablebot_bots_v1';

function loadInitialBots(): BotTable[] {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_BOTS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed as BotTable[];
      }
    }
  } catch {
    // ignore corrupt localStorage
  }
  return initialBots;
}

/** Run work after first paint, when the browser is idle. Returns a cancel function. */
function runWhenIdle(fn: () => void, timeout = 1500): () => void {
  const w = window as unknown as {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof w.requestIdleCallback === 'function') {
    const id = w.requestIdleCallback(fn, { timeout });
    return () => {
      if (typeof w.cancelIdleCallback === 'function') w.cancelIdleCallback(id);
    };
  }
  const id = window.setTimeout(fn, 50);
  return () => window.clearTimeout(id);
}

/** True once `open` has been true at least once (keeps a lazy modal mounted afterward). */
function useEverOpen(open: boolean): boolean {
  const ref = useRef(open);
  if (open) ref.current = true;
  return ref.current;
}

export default function App() {
  const [bots, setBots] = useState<BotTable[]>(loadInitialBots);
  const [view, setView] = useState<'grid' | 'table'>('grid');
  const [activeBotId, setActiveBotId] = useState<string | null>(null);
  const [filterPreviewBot, setFilterPreviewBot] = useState<BotTable | null>(null);

  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isNewBotOpen, setIsNewBotOpen] = useState(false);
  const [isReportsOpen, setIsReportsOpen] = useState(false);
  const [isSupabaseOpen, setIsSupabaseOpen] = useState(false);
  const [isHelpOpen, setIsHelpOpen] = useState(false);
  const [isFilterOpen, setIsFilterOpen] = useState(false);
  const [isPivotOpen, setIsPivotOpen] = useState(false);
  const [pivotColumn, setPivotColumn] = useState<ColumnDef | undefined>(undefined);
  const [editingColumn, setEditingColumn] = useState<ColumnDef | null>(null);

  const [isTelegramOpen, setIsTelegramOpen] = useState(false);
  const [telegramInitialTab, setTelegramInitialTab] = useState<'token' | 'broadcast' | 'simulator'>('token');
  const [telegramBotId, setTelegramBotId] = useState<string | null>(null);

  const [isBotSettingsOpen, setIsBotSettingsOpen] = useState(false);
  const [settingsBotId, setSettingsBotId] = useState<string | null>(null);

  const [supabaseConfig, setSupabaseConfig] = useState<SupabaseConfig>(getSavedSupabaseConfig);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>(() =>
    getSavedSupabaseConfig().isConnected ? 'synced' : 'local',
  );
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true,
  );
  const [toast, setToast] = useState<{ type: 'success' | 'info' | 'error'; text: string } | null>(null);

  // Mount each lazy modal only after its first open.
  const mountNewBot = useEverOpen(isNewBotOpen);
  const mountReports = useEverOpen(isReportsOpen);
  const mountSupabase = useEverOpen(isSupabaseOpen);
  const mountHelp = useEverOpen(isHelpOpen);
  const mountFilter = useEverOpen(isFilterOpen);
  const mountPivot = useEverOpen(isPivotOpen);
  const mountTelegram = useEverOpen(isTelegramOpen);
  const mountBotSettings = useEverOpen(isBotSettingsOpen);

  const showToast = useCallback((text: string, type: 'success' | 'info' | 'error' = 'success') => {
    setToast({ type, text });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(t);
  }, [toast]);

  // Track browser online/offline status
  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // Preload the table screen in the background so opening a bot feels instant.
  useEffect(() => {
    return runWhenIdle(() => {
      import('./components/TableView').catch(() => {});
    }, 3000);
  }, []);

  // Persist bots to localStorage (debounced idle, off the critical UI frame)
  const botsRef = useRef<BotTable[]>(bots);
  botsRef.current = bots;

  const activeBotIdRef = useRef<string | null>(activeBotId);
  activeBotIdRef.current = activeBotId;

  const filterPreviewBotRef = useRef<BotTable | null>(filterPreviewBot);
  filterPreviewBotRef.current = filterPreviewBot;

  const supabaseConfigRef = useRef<SupabaseConfig>(supabaseConfig);
  supabaseConfigRef.current = supabaseConfig;

  const localSaveDirtyRef = useRef(false);
  const localSaveTimerRef = useRef<number | null>(null);
  const localIdleCancelRef = useRef<(() => void) | null>(null);

  const pendingRemoteBotsRef = useRef<Map<string, BotTable>>(new Map());
  const remoteSyncTimerRef = useRef<number | null>(null);
  const remoteIdleCancelRef = useRef<(() => void) | null>(null);

  const persistLocal = useCallback(() => {
    if (!localSaveDirtyRef.current) return;
    localSaveDirtyRef.current = false;
    try {
      localStorage.setItem(LOCAL_STORAGE_BOTS_KEY, JSON.stringify(botsRef.current));
    } catch {
      // ignore quota errors
    }
  }, []);

  const scheduleLocalPersist = useCallback(() => {
    localSaveDirtyRef.current = true;
    if (localSaveTimerRef.current !== null) {
      window.clearTimeout(localSaveTimerRef.current);
      localSaveTimerRef.current = null;
    }
    if (localIdleCancelRef.current) {
      localIdleCancelRef.current();
      localIdleCancelRef.current = null;
    }
    localSaveTimerRef.current = window.setTimeout(() => {
      localSaveTimerRef.current = null;
      localIdleCancelRef.current = runWhenIdle(() => {
        localIdleCancelRef.current = null;
        persistLocal();
      }, 1200);
    }, 450);
  }, [persistLocal]);

  const flushRemoteQueue = useCallback((isUnloadFlush = false) => {
    if (remoteSyncTimerRef.current !== null) {
      window.clearTimeout(remoteSyncTimerRef.current);
      remoteSyncTimerRef.current = null;
    }
    if (remoteIdleCancelRef.current) {
      remoteIdleCancelRef.current();
      remoteIdleCancelRef.current = null;
    }
    if (pendingRemoteBotsRef.current.size === 0) return;

    const batch = Array.from(pendingRemoteBotsRef.current.values());
    pendingRemoteBotsRef.current.clear();

    const cfg = supabaseConfigRef.current;
    const actor = cfg.userEmail || 'Workspace';

    for (let i = 0; i < batch.length; i++) {
      const bot = batch[i];
      fetch('/api/workspace/bot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bot, actor }),
        keepalive: isUnloadFlush,
      }).catch(() => {
        // ignore when server unavailable
      });
    }

    if (cfg.isConnected) {
      if (!isUnloadFlush) setSyncStatus('syncing');
      Promise.all(batch.map((bot) => syncBotToSupabase(bot, cfg.userId)))
        .then((results) => {
          if (isUnloadFlush) return;
          const allOk = results.every(Boolean);
          setSyncStatus(allOk ? 'synced' : 'local');
        })
        .catch(() => {
          if (!isUnloadFlush) setSyncStatus('error');
        });
    }
  }, []);

  const scheduleRemoteBotSync = useCallback(
    (bot: BotTable) => {
      pendingRemoteBotsRef.current.set(bot.id, bot);
      if (remoteSyncTimerRef.current !== null) {
        window.clearTimeout(remoteSyncTimerRef.current);
        remoteSyncTimerRef.current = null;
      }
      if (remoteIdleCancelRef.current) {
        remoteIdleCancelRef.current();
        remoteIdleCancelRef.current = null;
      }
      remoteSyncTimerRef.current = window.setTimeout(() => {
        remoteSyncTimerRef.current = null;
        remoteIdleCancelRef.current = runWhenIdle(() => {
          remoteIdleCancelRef.current = null;
          flushRemoteQueue(false);
        }, 1200);
      }, 500);
    },
    [flushRemoteQueue],
  );

  const isInitialMountRef = useRef(true);
  useEffect(() => {
    if (isInitialMountRef.current) {
      isInitialMountRef.current = false;
      return;
    }
    scheduleLocalPersist();
  }, [bots, scheduleLocalPersist]);

  // Flush any pending local/remote saves when the app is hidden or closed
  useEffect(() => {
    const flushAllPending = () => {
      if (localSaveTimerRef.current !== null) {
        window.clearTimeout(localSaveTimerRef.current);
        localSaveTimerRef.current = null;
      }
      if (localIdleCancelRef.current) {
        localIdleCancelRef.current();
        localIdleCancelRef.current = null;
      }
      persistLocal();
      flushRemoteQueue(true);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        flushAllPending();
      }
    };
    window.addEventListener('pagehide', flushAllPending);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flushAllPending);
      document.removeEventListener('visibilitychange', onVisibility);
      flushAllPending();
    };
  }, [persistLocal, flushRemoteQueue]);

  // Sync with backend workspace API if available (background, non-blocking)
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const abortTimer = window.setTimeout(() => controller.abort(), 8000);

    const cancelIdle = runWhenIdle(() => {
      fetch('/api/workspace/data', { cache: 'no-store', signal: controller.signal })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (cancelled || !data || !data.ok || !Array.isArray(data.bots)) return;
          if (data.bots.length > 0) {
            setBots((prev) => {
              const byId = new Map<string, BotTable>();
              prev.forEach((b) => byId.set(b.id, b));
              (data.bots as BotTable[]).forEach((srvBot) => {
                const local = byId.get(srvBot.id);
                const srvTs = Date.parse(srvBot.updatedAt || '') || 0;
                const locTs = Date.parse(local?.updatedAt || '') || 0;
                if (!local || srvTs >= locTs) {
                  byId.set(srvBot.id, srvBot);
                }
              });
              return Array.from(byId.values());
            });
          }
        })
        .catch(() => {
          // Offline or static hosting — rely on localStorage + Supabase
        })
        .finally(() => window.clearTimeout(abortTimer));
    });

    return () => {
      cancelled = true;
      cancelIdle();
      window.clearTimeout(abortTimer);
      controller.abort();
    };
  }, []);

  const handleSyncAllFromOrToSupabase = useCallback(async () => {
    const cfg = supabaseConfigRef.current;
    if (!cfg.isConnected) {
      setSyncStatus('local');
      return;
    }
    setSyncStatus('syncing');
    try {
      const remoteBots = await fetchBotsFromSupabase();
      if (remoteBots && remoteBots.length > 0) {
        setBots((prev) => {
          const map = new Map<string, BotTable>();
          prev.forEach((b) => map.set(b.id, b));
          remoteBots.forEach((rb) => {
            const existing = map.get(rb.id);
            const rTs = Date.parse(rb.updatedAt || '') || 0;
            const eTs = Date.parse(existing?.updatedAt || '') || 0;
            if (!existing || rTs >= eTs) {
              map.set(rb.id, rb);
            }
          });
          return Array.from(map.values());
        });
      } else {
        const client = getSupabaseClient();
        const userId = client ? (await client.auth.getUser()).data.user?.id : undefined;
        if (userId) {
          await Promise.all(botsRef.current.map((b) => syncBotToSupabase(b, userId)));
        }
      }
      setSyncStatus('synced');
    } catch {
      setSyncStatus('error');
    }
  }, []);

  // Supabase fetch + realtime subscription (deferred until after first paint)
  useEffect(() => {
    if (!supabaseConfig.isConnected) {
      setSyncStatus('local');
      return;
    }
    setSyncStatus('syncing');

    let cancelled = false;
    let unsubscribe: ReturnType<typeof subscribeToRealtimeChanges> | null = null;

    const cancelIdle = runWhenIdle(() => {
      if (cancelled) return;

      fetchBotsFromSupabase()
        .then((remote) => {
          if (cancelled) return;
          if (remote && remote.length > 0) {
            setBots((prev) => {
              const map = new Map<string, BotTable>();
              prev.forEach((b) => map.set(b.id, b));
              remote.forEach((rb) => {
                const existing = map.get(rb.id);
                const rTs = Date.parse(rb.updatedAt || '') || 0;
                const eTs = Date.parse(existing?.updatedAt || '') || 0;
                if (!existing || rTs >= eTs) {
                  map.set(rb.id, rb);
                }
              });
              return Array.from(map.values());
            });
          }
          setSyncStatus('synced');
        })
        .catch(() => {
          if (!cancelled) setSyncStatus('error');
        });

      unsubscribe = subscribeToRealtimeChanges(
        (upsertedBot) => {
          setBots((prev) => {
            const idx = prev.findIndex((b) => b.id === upsertedBot.id);
            if (idx === -1) return [upsertedBot, ...prev];
            const next = [...prev];
            next[idx] = upsertedBot;
            return next;
          });
          setSyncStatus('synced');
        },
        (deletedId) => {
          setBots((prev) => prev.filter((b) => b.id !== deletedId));
          if (activeBotIdRef.current === deletedId) {
            setActiveBotId(null);
            setView('grid');
          }
        },
      );
    });

    return () => {
      cancelled = true;
      cancelIdle();
      if (unsubscribe) unsubscribe();
    };
  }, [supabaseConfig.isConnected, supabaseConfig.url, supabaseConfig.anonKey]);

  const existingFolders = useMemo(() => {
    const set = new Set<string>(['General', 'Customer Ledger', 'Sales & Orders', 'Crypto Alerts', 'Support Tickets']);
    bots.forEach((b) => {
      if (b.folder) set.add(b.folder);
    });
    return Array.from(set);
  }, [bots]);

  const activeBot = useMemo(
    () => bots.find((b) => b.id === activeBotId) || null,
    [bots, activeBotId],
  );
  const activeBotRef = useRef<BotTable | null>(activeBot);
  activeBotRef.current = activeBot;

  const displayedBot = filterPreviewBot && activeBot && filterPreviewBot.id === activeBot.id
    ? filterPreviewBot
    : activeBot;
  const displayedBotRef = useRef<BotTable | null>(displayedBot);
  displayedBotRef.current = displayedBot;

  const settingsBot = useMemo(
    () => bots.find((b) => b.id === settingsBotId) || activeBot || bots[0] || null,
    [bots, settingsBotId, activeBot],
  );

  const telegramBot = useMemo(
    () => bots.find((b) => b.id === telegramBotId) || activeBot || bots[0] || null,
    [bots, telegramBotId, activeBot],
  );

  const persistBotToServer = useCallback((bot: BotTable) => {
    fetch('/api/workspace/bot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bot, actor: supabaseConfigRef.current.userEmail || 'Workspace' }),
    }).catch(() => {
      // ignore when server unavailable
    });
  }, []);

  const handleUpdateBot = useCallback((updatedBot: BotTable) => {
    const withTimestamp: BotTable = {
      ...updatedBot,
      updatedAt: updatedBot.updatedAt || new Date().toISOString(),
    };
    const preview = filterPreviewBotRef.current;
    let botToPersist = withTimestamp;
    let nextPreview: BotTable | null = null;

    if (preview && preview.id === withTimestamp.id) {
      const baseBot = botsRef.current.find((b) => b.id === withTimestamp.id);
      if (baseBot) {
        const updatedById = new Map(withTimestamp.rows.map((r) => [r.id, r]));
        const deletedFromPreview = new Set(
          preview.rows.filter((r) => !updatedById.has(r.id)).map((r) => r.id),
        );
        const existingIds = new Set(baseBot.rows.map((r) => r.id));
        const mergedExisting = baseBot.rows
          .filter((r) => !deletedFromPreview.has(r.id))
          .map((r) => updatedById.get(r.id) ?? r);
        const addedRows = withTimestamp.rows.filter((r) => !existingIds.has(r.id));

        botToPersist = {
          ...withTimestamp,
          rows: [...mergedExisting, ...addedRows],
        };
        nextPreview = withTimestamp;
      }
    }

    const nextBots = botsRef.current.map((b) => (b.id === botToPersist.id ? botToPersist : b));
    botsRef.current = nextBots;
    setBots(nextBots);

    if (preview && preview.id === botToPersist.id) {
      setFilterPreviewBot(nextPreview);
    }

    scheduleLocalPersist();
    scheduleRemoteBotSync(botToPersist);
  }, [scheduleLocalPersist, scheduleRemoteBotSync]);

  const handleCreateBot = (newBot: BotTable) => {
    setBots((prev) => [newBot, ...prev]);
    setActiveBotId(newBot.id);
    setView('table');
    setFilterPreviewBot(null);
    persistBotToServer(newBot);
    if (supabaseConfig.isConnected) {
      setSyncStatus('syncing');
      syncBotToSupabase(newBot, supabaseConfig.userId)
        .then((ok) => setSyncStatus(ok ? 'synced' : 'local'))
        .catch(() => setSyncStatus('error'));
    }
    showToast(`Created "${newBot.name}"`);
  };

  const handleCreateBlankBot = () => {
    const existingNames = new Set(bots.map((b) => b.name));
    let botName = 'New Bot';
    if (existingNames.has(botName)) {
      let counter = 2;
      while (existingNames.has(`New Bot ${counter}`)) counter++;
      botName = `New Bot ${counter}`;
    }

    const newBot: BotTable = {
      id: `bot_${Date.now()}`,
      name: botName,
      description: 'Telegram Bot & Live Table',
      folder: 'General',
      telegramToken: '',
      botStatus: 'simulator',
      isFavorite: false,
      updatedAt: new Date().toISOString(),
      columns: [
        {
          id: 'c_user',
          name: 'User ID / Name',
          type: 'text',
          widthMultiplier: 1.3,
          currency: 'None',
          thousandSeparator: false,
          decimals: 0,
          style: { bold: false, italic: false, align: 'left', color: '#1E293B', bgColor: '#FFFFFF' },
          includeInGraph: true,
        },
        {
          id: 'c_item',
          name: 'Item / Message',
          type: 'text',
          widthMultiplier: 1.4,
          currency: 'None',
          thousandSeparator: false,
          decimals: 0,
          style: { bold: false, italic: false, align: 'left', color: '#1E293B', bgColor: '#FFFFFF' },
          includeInGraph: true,
        },
        {
          id: 'c_amount',
          name: 'Amount',
          type: 'amount',
          widthMultiplier: 1.1,
          currency: '$',
          thousandSeparator: true,
          decimals: 2,
          style: { bold: true, italic: false, align: 'right', color: '#E65100', bgColor: '#FFFFFF' },
          includeInGraph: true,
        },
        {
          id: 'c_status',
          name: 'Status',
          type: 'text',
          widthMultiplier: 1.0,
          currency: 'None',
          thousandSeparator: false,
          decimals: 0,
          style: { bold: false, italic: false, align: 'center', color: '#2E7D32', bgColor: '#FFFFFF' },
          includeInGraph: true,
        },
      ],
      rows: [],
    };
    handleCreateBot(newBot);
  };

  const handleDeleteBot = (botId: string) => {
    const target = bots.find((b) => b.id === botId);
    pendingRemoteBotsRef.current.delete(botId);
    setBots((prev) => prev.filter((b) => b.id !== botId));
    if (activeBotId === botId) {
      setActiveBotId(null);
      setView('grid');
      setFilterPreviewBot(null);
    }
    fetch(`/api/workspace/bot/${encodeURIComponent(botId)}`, { method: 'DELETE' }).catch(() => {});
    if (supabaseConfig.isConnected) {
      deleteBotFromSupabase(botId).catch(() => {});
    }
    if (target) showToast(`Deleted "${target.name}"`, 'info');
  };

  const handleDuplicateBot = (botId: string) => {
    const source = bots.find((b) => b.id === botId);
    if (!source) return;
    const copy: BotTable = {
      ...source,
      id: `bot_${Date.now()}`,
      name: `${source.name} (Copy)`,
      updatedAt: new Date().toISOString(),
      columns: source.columns.map((c) => ({ ...c, style: { ...c.style } })),
      rows: source.rows.map((r) => ({ ...r })),
    };
    setBots((prev) => [copy, ...prev]);
    persistBotToServer(copy);
    if (supabaseConfig.isConnected) {
      syncBotToSupabase(copy, supabaseConfig.userId).catch(() => {});
    }
    showToast(`Duplicated "${source.name}"`);
  };

  const handleRenameBot = (botId: string) => {
    setSettingsBotId(botId);
    setIsBotSettingsOpen(true);
  };

  const handleExportCsv = useCallback((bot: BotTable) => {
    const headers = ['#', ...bot.columns.map((c) => c.name)];
    const csvLines = [headers.map((h) => `"${String(h).replace(/"/g, '""')}"`).join(',')];
    bot.rows.forEach((row, idx) => {
      const vals = [
        String(idx + 1),
        ...bot.columns.map((col) => {
          const val = row[col.id];
          const str = val === undefined || val === null ? '' : String(val);
          return `"${str.replace(/"/g, '""')}"`;
        }),
      ];
      csvLines.push(vals.join(','));
    });

    const blob = new Blob([csvLines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${bot.name.replace(/[^a-zA-Z0-9_-]+/g, '_')}_${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast(`Exported ${bot.name}.csv`);
  }, [showToast]);

  const handleBackupJson = () => {
    const payload = JSON.stringify({ exportedAt: new Date().toISOString(), bots }, null, 2);
    const blob = new Blob([payload], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `TableBot_Backup_${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    showToast('JSON backup downloaded');
  };

  // Loaded only when the user actually exports
  const handleExportHtml = async () => {
    const { downloadStandaloneHtmlFile } = await import('./utils/exportHtml');
    downloadStandaloneHtmlFile(bots);
    showToast('Standalone HTML exported');
  };

  const handleAddColumn = useCallback(() => {
    const current = activeBotRef.current;
    if (!current) return;
    const newCol: ColumnDef = {
      id: `col_${Date.now()}`,
      name: `Column ${current.columns.length + 1}`,
      type: 'text',
      widthMultiplier: 1.0,
      currency: 'None',
      thousandSeparator: false,
      decimals: 0,
      style: { bold: false, italic: false, align: 'left', color: '#1E293B', bgColor: '#FFFFFF' },
      includeInGraph: true,
    };
    const updatedBot: BotTable = {
      ...current,
      columns: [...current.columns, newCol],
      updatedAt: new Date().toISOString(),
    };
    handleUpdateBot(updatedBot);
    setEditingColumn(newCol);
  }, [handleUpdateBot]);

  const handleSaveColumn = useCallback((updatedCol: ColumnDef) => {
    const current = activeBotRef.current;
    if (!current) return;
    const updatedBot: BotTable = {
      ...current,
      columns: current.columns.map((c) => (c.id === updatedCol.id ? updatedCol : c)),
      updatedAt: new Date().toISOString(),
    };
    handleUpdateBot(updatedBot);
    setEditingColumn(null);
  }, [handleUpdateBot]);

  const handleTableBack = useCallback(() => {
    setView('grid');
    setFilterPreviewBot(null);
  }, []);

  const handleOpenColumnProperties = useCallback((col: ColumnDef) => {
    setEditingColumn(col);
  }, []);

  const handleOpenLiveTester = useCallback(() => {
    const current = displayedBotRef.current;
    if (!current) return;
    setTelegramBotId(current.id);
    setTelegramInitialTab('simulator');
    setIsTelegramOpen(true);
  }, []);

  const handleOpenFilterModal = useCallback(() => {
    setIsFilterOpen(true);
  }, []);

  const handleOpenPivotGraph = useCallback(() => {
    setPivotColumn(undefined);
    setIsPivotOpen(true);
  }, []);

  const handleOpenReports = useCallback(() => {
    setIsReportsOpen(true);
  }, []);

  const handleOpenBotSettings = useCallback(() => {
    const current = displayedBotRef.current;
    if (!current) return;
    setSettingsBotId(current.id);
    setIsBotSettingsOpen(true);
  }, []);

  const handleExportDisplayedCsv = useCallback(() => {
    const current = displayedBotRef.current;
    if (current) handleExportCsv(current);
  }, [handleExportCsv]);

  const handleDrawerNavigate = (
    target: 'all_bots' | 'reports' | 'supabase' | 'telegram' | 'backup' | 'settings' | 'help' | 'export_html',
  ) => {
    switch (target) {
      case 'all_bots':
        setView('grid');
        setActiveBotId(null);
        setFilterPreviewBot(null);
        break;
      case 'reports':
        setIsReportsOpen(true);
        break;
      case 'supabase':
        setIsSupabaseOpen(true);
        break;
      case 'telegram':
        setTelegramBotId(activeBot?.id || bots[0]?.id || null);
        setTelegramInitialTab('token');
        setIsTelegramOpen(true);
        break;
      case 'backup':
        handleBackupJson();
        break;
      case 'export_html':
        void handleExportHtml();
        break;
      case 'settings':
        setSettingsBotId(activeBot?.id || bots[0]?.id || null);
        setIsBotSettingsOpen(true);
        break;
      case 'help':
        setIsHelpOpen(true);
        break;
    }
  };

  const handleSignOut = async () => {
    const client = getSupabaseClient();
    if (client) {
      await client.auth.signOut().catch(() => {});
    }
    saveSupabaseConfig('', '', 'umery1969@gmail.com');
    setSupabaseConfig({ url: '', anonKey: '', userEmail: 'umery1969@gmail.com', isConnected: false });
    setSyncStatus('local');
    showToast('Switched to Local Mode', 'info');
  };

  const handleShareApp = async () => {
    const shareUrl = window.location.href;
    if (navigator.share) {
      try {
        await navigator.share({
          title: 'TableBot - Telegram Bot Manager & Cloud Database',
          text: 'Manage Telegram bots, customer ledgers, and live spreadsheet tables.',
          url: shareUrl,
        });
        return;
      } catch {
        // user cancelled or unsupported in iframe — fallback to clipboard
      }
    }
    try {
      await navigator.clipboard.writeText(shareUrl);
      showToast('App link copied to clipboard');
    } catch {
      showToast('Ready to share from your browser address bar', 'info');
    }
  };

  return (
    <div className="min-h-screen bg-[#F4F6F9] text-[#1E293B] relative">
      {/* Main View: Card Grid or Spreadsheet Table */}
      {view === 'table' && displayedBot ? (
        <Suspense fallback={<div className="min-h-screen bg-[#F4F6F9]" />}>
          <TableView
            bot={displayedBot}
            onBack={handleTableBack}
            onUpdateBot={handleUpdateBot}
            onOpenColumnProperties={handleOpenColumnProperties}
            onOpenLiveTester={handleOpenLiveTester}
            onOpenFilterModal={handleOpenFilterModal}
            onOpenPivotGraph={handleOpenPivotGraph}
            onOpenReports={handleOpenReports}
            onOpenBotSettings={handleOpenBotSettings}
            onExportCsv={handleExportDisplayedCsv}
            onAddColumn={handleAddColumn}
          />
        </Suspense>
      ) : (
        <BotCardGrid
          bots={bots}
          onOpenDrawer={() => setIsDrawerOpen(true)}
          onOpenReports={handleOpenReports}
          onSelectBot={(id) => {
            setActiveBotId(id);
            setFilterPreviewBot(null);
            setView('table');
          }}
          onCreateBlankBot={handleCreateBlankBot}
          onCreateNewBot={() => setIsNewBotOpen(true)}
          onDeleteBot={handleDeleteBot}
          onDuplicateBot={handleDuplicateBot}
          onRenameBot={handleRenameBot}
          onExportCsv={handleExportCsv}
          syncStatus={syncStatus}
        />
      )}

      {/* Navigation Drawer */}
      <NavigationDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        supabaseConfig={supabaseConfig}
        onNavigate={handleDrawerNavigate}
        onSignOut={handleSignOut}
        onShareApp={handleShareApp}
      />

      {/* Modals — loaded on first open, then kept mounted */}
      <Suspense fallback={null}>
        {/* Create New Bot Modal */}
        {mountNewBot && (
          <NewBotModal
            isOpen={isNewBotOpen}
            onClose={() => setIsNewBotOpen(false)}
            onCreateBot={handleCreateBot}
          />
        )}

        {/* Bot Settings Modal */}
        {mountBotSettings && settingsBot && (
          <BotSettingsModal
            isOpen={isBotSettingsOpen}
            onClose={() => setIsBotSettingsOpen(false)}
            bot={settingsBot}
            existingFolders={existingFolders}
            onSave={handleUpdateBot}
          />
        )}

        {/* Edit Column Properties Modal */}
        {editingColumn && (
          <ColumnPropertiesModal
            column={editingColumn}
            isOpen={Boolean(editingColumn)}
            onClose={() => setEditingColumn(null)}
            onSave={handleSaveColumn}
            onOpenPivotGraph={(col) => {
              setEditingColumn(null);
              setPivotColumn(col);
              setIsPivotOpen(true);
            }}
          />
        )}

        {/* Telegram Token / Live Tester / Broadcast Modal */}
        {mountTelegram && telegramBot && (
          <TelegramModal
            isOpen={isTelegramOpen}
            onClose={() => setIsTelegramOpen(false)}
            bot={telegramBot}
            onUpdateBot={handleUpdateBot}
            initialTab={telegramInitialTab}
          />
        )}

        {/* Filter Rows Modal */}
        {mountFilter && activeBot && (
          <FilterModal
            isOpen={isFilterOpen}
            onClose={() => setIsFilterOpen(false)}
            bot={activeBot}
            onApplyFilter={(filtered) => setFilterPreviewBot(filtered)}
            onResetFilter={() => setFilterPreviewBot(null)}
          />
        )}

        {/* Pivot Summary Graph Modal */}
        {mountPivot && activeBot && (
          <PivotGraphModal
            isOpen={isPivotOpen}
            onClose={() => setIsPivotOpen(false)}
            bot={activeBot}
            selectedColumn={pivotColumn}
          />
        )}

        {/* Supabase Cloud Sync Modal */}
        {mountSupabase && (
          <SupabaseModal
            isOpen={isSupabaseOpen}
            onClose={() => setIsSupabaseOpen(false)}
            config={supabaseConfig}
            onConfigSaved={(cfg) => {
              setSupabaseConfig(cfg);
              setSyncStatus(cfg.isConnected ? 'synced' : 'local');
            }}
            onTriggerSync={handleSyncAllFromOrToSupabase}
          />
        )}

        {/* Daily / Weekly / Monthly Reports Modal */}
        {mountReports && (
          <ReportsModal
            isOpen={isReportsOpen}
            onClose={() => setIsReportsOpen(false)}
            bots={bots}
            onSendTelegramReminder={(customerName, remainingBalance, quality) => {
              const msg = `Payment Reminder for ${customerName}: Remaining balance $${remainingBalance.toFixed(2)} on order ${quality}`;
              navigator.clipboard?.writeText(msg).catch(() => {});
              showToast(`Reminder copied for ${customerName}`);
            }}
          />
        )}

        {/* Help & Setup Guide Modal */}
        {mountHelp && (
          <HelpModal
            isOpen={isHelpOpen}
            onClose={() => setIsHelpOpen(false)}
          />
        )}
      </Suspense>

      {/* Offline Indicator */}
      {!isOnline && (
        <div className="fixed bottom-4 left-4 z-50 flex items-center gap-2 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white shadow-lg">
          <WifiOff size={14} />
          <span>Offline Mode — Changes saved locally</span>
        </div>
      )}

      {/* Non-blocking Toast Banner */}
      {toast && (
        <div className="fixed top-16 right-4 z-50 max-w-xs bg-slate-900 text-white px-4 py-2.5 rounded-xl shadow-xl border border-slate-700 flex items-center gap-2.5 text-xs font-medium animate-in fade-in slide-in-from-top-2">
          {toast.type === 'error' ? (
            <AlertCircle size={15} className="text-red-400 shrink-0" />
          ) : (
            <CheckCircle2 size={15} className="text-emerald-400 shrink-0" />
          )}
          <span className="flex-1">{toast.text}</span>
          <button
            onClick={() => setToast(null)}
            className="text-slate-400 hover:text-white transition"
            aria-label="Dismiss"
          >
            <X size={14} />
          </button>
        </div>
      )}
    </div>
  );
}
