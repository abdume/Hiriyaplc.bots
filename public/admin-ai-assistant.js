(function () {
  'use strict';

  if (window.__TB_ADMIN_AI__) return;

  var DEFAULT_BACKEND_ORIGIN = '';
  var LANG_STORAGE_KEY = 'tb_ai_ui_lang';
  var LOCAL_STORE_PREFIX = 'tb_ai_local_v1:';

  var memToken = '';
  var memExpiresAt = 0;
  var memIsAdmin = true;
  var memOwnerId = '';
  var memOwnerLabel = '';
  var memAuthMode = 'workspace_cyber_pin';
  var memAiConfigured = true;
  var memBackendMode = 'express'; // 'express' | 'supabase-edge'
  var memBackendBase = '';
  var memStorageMode = 'cloud'; // 'cloud' | 'device'
  var memVoiceMode = '';
  var memSbAnonKey = '';
  var memAdminToken = '';

  var memConversationId = '';
  var memConversationTitle = '';
  var memHistory = [];
  var memConversations = [];
  var memBookmarks = [];
  var memBookmarkMsgIds = {};
  var memSearchQuery = '';
  var memSearchResults = null;
  var memBookmarkSearch = '';
  var memDailyReport = null;
  var memReportDays = 7;
  var memReportLoading = false;
  var memReportError = '';

  var memScope = 'all';
  var memSending = false;
  var memView = 'chat'; // chat | history | search | saved | reports | voice | language
  var memMenuOpen = false;
  var memConfirmState = null; // { kind: 'single' | 'all' | 'bookmark', id, title, clearBookmarks }

  var memPrefs = {
    language: loadCachedLang(),
    voiceInputEnabled: true,
    voiceOutputEnabled: false,
    voiceLang: 'auto',
    voiceRate: 1,
  };

  var memVoiceRecording = false;
  var memVoiceStatusText = '';
  var memVoiceStatusKind = ''; // '' | 'recording' | 'error' | 'info'
  var memVoiceLangRetried = false;
  var memRecognition = null;
  var memVoiceModeOpen = false;
  var memVoicePhase = 'idle'; // 'idle' | 'starting' | 'recording' | 'transcribing' | 'review' | 'answering' | 'processing' | 'error'
  var memVoiceError = '';
  var memVoiceTranscript = '';
  var memVoiceDetectedLang = '';
  var memVoiceSeconds = 0;
  var memVoiceTimer = null;
  var memMediaRecorder = null;
  var memMediaStream = null;
  var memAudioChunks = [];
  var memRecordedMime = '';
  var memVoiceCancelled = false;
  var memVoiceAudioCtx = null;
  var memVoiceAnalyser = null;
  var memVoiceRaf = 0;
  var memVoiceStartMs = 0;
  var memVoiceSeq = 0;
  var memAudioEl = null;
  var memUnlockedAudio = null;
  var memAudioObjectUrl = '';
  var memSpeakingMsgId = '';
  var memSpeechPaused = false;
  var memVoicesHooked = false;
  var memVoiceChatActive = false;
  var memVoiceChatPhase = 'idle'; // 'idle' | 'listening' | 'thinking' | 'speaking' | 'paused'
  var memClientErrors = [];

  var panelEl = null;
  var backdropEl = null;
  var drawerEl = null;
  var drawerShadeEl = null;
  var mainAreaEl = null;
  var getSnapshotFn = null;
  var checkAdminFn = null;
  var getMetaFn = null;
  var searchTimer = null;
  var bookmarkSearchTimer = null;

  // Lightweight passive error capture (in-memory only, never modifies TableBot)
  try {
    window.addEventListener('error', function (ev) {
      try {
        memClientErrors.unshift({
          timestamp: new Date().toISOString(),
          message: String((ev && ev.message) || 'Runtime error').slice(0, 180),
          source: String((ev && ev.filename) || '').split('/').pop().slice(0, 60),
        });
        if (memClientErrors.length > 25) memClientErrors.pop();
      } catch (eCap) {}
    });
    window.addEventListener('unhandledrejection', function (ev) {
      try {
        var r = ev && ev.reason;
        var msg = r ? (r.message || String(r)) : 'Unhandled promise rejection';
        memClientErrors.unshift({
          timestamp: new Date().toISOString(),
          message: String(msg).slice(0, 180),
          source: 'promise',
        });
        if (memClientErrors.length > 25) memClientErrors.pop();
      } catch (eCap2) {}
    });
  } catch (eLst) {}

  function loadCachedLang() {
    try {
      var saved = window.localStorage && window.localStorage.getItem(LANG_STORAGE_KEY);
      if (saved === 'am' || saved === 'en') return saved;
    } catch (e) {}
    return 'en';
  }

  function saveCachedLang(lang) {
    try {
      if (window.localStorage) window.localStorage.setItem(LANG_STORAGE_KEY, lang === 'am' ? 'am' : 'en');
    } catch (e) {}
  }

  var STRINGS = {
    en: {
      appTitle: 'TableBot AI Assistant',
      appSub: 'Read-only · Private & Secure',
      lockedTitle: 'AI Assistant',
      lockedSub: 'Administrator Verification',
      menuOpen: 'Open menu',
      menuClose: 'Close menu',
      menuTitle: 'Menu',
      lock: 'Lock',
      close: 'Close',
      cancel: 'Cancel',
      confirm: 'Confirm',
      retry: 'Retry',
      copy: 'Copy',
      copied: 'Copied',
      save: 'Save',
      saved: 'Saved',
      remove: 'Remove',
      listen: 'Listen',
      stop: 'Stop',
      pause: 'Pause',
      resume: 'Resume',
      openChat: 'Open Chat',
      deleteBtn: 'Delete',
      deleteAllBtn: 'Delete All History',
      mNewChat: 'New Chat',
      mHistory: 'Chat History',
      mSearch: 'Search Conversations',
      mSaved: 'Saved Answers',
      mReports: 'Daily Reports',
      mVoice: 'Voice Settings',
      mLanguage: 'Language',
      mDeleteChat: 'Delete Chat',
      mDeleteAll: 'Delete All History',
      roLabel: 'Read-Only Mode',
      scopeAllUnified: 'All Data · Read-Only',
      scopeSummary: 'All Data · Read-Only',
      scopeSample: 'All Data · Read-Only',
      scopeActivity: 'All Data · Read-Only',
      emptyChat: 'Ask a question in English or አማርኛ. Conversations are saved privately to your account and never modify TableBot records.',
      aiMissing: 'Server AI key is not configured yet. Add GEMINI_API_KEY in Settings > Secrets to enable replies.',
      thinking: 'Analyzing read-only snapshot…',
      askPlaceholder: 'Ask AI Assistant (English or አማርኛ)…',
      askBtn: 'Send',
      sendingBtn: '…',
      micStart: 'Voice input',
      micStop: 'Stop listening',
      micUnsupported: 'Voice input is not supported on this browser.',
      micPermDenied: 'Microphone permission denied. Allow microphone access in browser settings (or open the app directly outside preview iframe if blocked).',
      micNoSpeech: 'No speech detected. Please speak clearly and try again.',
      micNoDevice: 'No microphone found on this device.',
      micNetwork: 'Speech service unavailable (network error). Check internet connection and try again.',
      micLangFallback: 'Amharic speech recognition is unavailable on this browser; switched to English (en-US).',
      micListeningAm: 'Listening (አማርኛ / am-ET)… Tap mic to stop.',
      micListeningEn: 'Listening (English / en-US)… Tap mic to stop.',
      micError: 'Voice input could not start. Check microphone permission and try again.',
      micLangTitle: 'Voice language (click to cycle Auto / Amharic / English)',
      vmTitle: 'Voice Mode',
      vmStarting: 'Opening microphone…',
      vmListening: 'Listening…',
      vmListeningHint: 'Speak your question clearly, then tap Stop & Review.',
      vmTranscribing: 'Transcribing speech…',
      vmTranscribingHint: 'Converting your voice to text so you can review or edit before sending.',
      vmReviewTitle: 'Review & Edit Question',
      vmReviewHint: 'Check or edit the recognized text, then tap Send Question.',
      vmReviewPlaceholder: 'Your spoken question appears here…',
      vmRecordAgain: 'Record Again',
      vmSendQuestion: 'Send Question',
      vmAnswering: 'Searching all tables & answering…',
      vmAnsweringHint: 'Reading your authorized TableBot tables and preparing a read-only answer.',
      vmProcessing: 'Transcribing & answering…',
      vmProcessingHint: 'Converting your voice to text and preparing a read-only answer.',
      vmTooShort: 'Recording was too short. Hold and speak clearly, then tap Stop & Review.',
      vmErrorTitle: 'Voice unavailable',
      vmTryAgain: 'Try Again',
      vmSendBtn: 'Stop & Review',
      vmTypeInstead: 'Type Instead',
      vmIframeBlocked: 'Microphone access is blocked inside this preview frame. Open the app directly in its own browser tab (or on published GitHub Pages HTTPS) to record voice.',
      vmFallbackDictation: 'Use Browser Dictation',
      vmEndpointMissing: 'Voice chat endpoint is not deployed yet on your Supabase Edge Function. Redeploy supabase/functions/tablebot-ai/index.ts to enable Gemini Voice Mode.',
      vmMaxReached: '60s limit reached — transcribing your voice message…',
      autoSpeakLbl: 'Auto Speak',
      speakingNow: 'Speaking answer…',
      speechPaused: 'Speech paused',
      vcToggle: 'Voice Chat',
      vcStopToggle: 'End Voice',
      vcListening: 'Listening…',
      vcThinking: 'Thinking…',
      vcSpeaking: 'Speaking…',
      vcPaused: 'Paused — Tap Speak to continue',
      vcResumeBtn: 'Speak',
      vcStopBtn: 'Stop',
      amVoiceMissing: 'Text answer ready.',
      amVoiceReady: 'Amharic device voice detected and ready.',
      ttsUnsupported: 'Spoken playback is not supported on this browser.',
      voiceAutoName: 'Auto Detect',
      voiceAutoSub: 'am-ET / en-US',
      freeTierNote: 'Free-Tier Notice: Uses Gemini Free Tier models (rate limits may apply) and free browser/device SpeechSynthesis — no paid voice APIs required.',
      dataAccessLive: 'Supabase live',
      dataAccessSnap: 'cached snapshot',
      dataAccessSearchedPrefix: 'Searched',
      dataAccessTables: 'tables',
      dataAccessRows: 'rows',
      dataAccessMatches: 'matches',
      chipSum: 'Summarize Table',
      chipSumQ: 'Summarize the active table structure, row count, columns, and key totals.',
      chipForm: 'Explain Formulas',
      chipFormQ: 'Explain what each formula column in the active table calculates.',
      chipCheck: 'Data Checks',
      chipCheckQ: 'Suggest read-only data quality checks I should review on this table.',
      chipAct: 'Activity Summary',
      chipActQ: 'Summarize recent workspace user activity and security counts.',
      pinDescBoth: 'Sign in to TableBot to open AI chat automatically, or enter your Admin PIN / Passcode below.',
      pinDescCyber: 'Sign in to TableBot to open AI chat automatically, or enter your TableBot Cyber Security PIN below.',
      pinLblBoth: 'Admin PIN / Passcode (optional for admins)',
      pinLblCyber: 'Cyber Security PIN (for admin access)',
      pinPlaceholder: 'Enter Cyber Security PIN',
      pinRequired: 'Please enter your Cyber Security PIN.',
      verifyBtn: 'Verify & Open',
      verifyingBtn: 'Verifying…',
      connectingTitle: 'Connecting to AI Assistant…',
      connectingDesc: 'Verifying your TableBot session securely with the backend.',
      backendUnreachable: 'Backend unreachable',
      adminUnlockReportsBtn: 'Verify Admin PIN for Reports',
      adminReportLockedDesc: 'Daily App Health Reports contain server logs and security metrics protected for administrators only. Regular AI chat, history, search, bookmarks, and voice remain available without Admin PIN.',
      sessionExpired: 'Session expired. Please verify your PIN again.',
      netErr: 'Could not reach the TableBot AI backend right now. TableBot continues working normally.',
      histEmpty: 'No saved conversations yet. Start a chat and it will appear here automatically.',
      histLoading: 'Loading saved conversations…',
      histMsgs: 'messages',
      histActive: 'Active',
      searchPlaceholder: 'Search questions & answers (English / አማርኛ)…',
      searchHint: 'Type any word in English or Amharic to search across all your saved conversations.',
      searchEmpty: 'No matching conversations found.',
      searchRoleUser: 'Question',
      searchRoleAi: 'Answer',
      searchRoleTitle: 'Title',
      savedEmpty: 'No bookmarked answers yet. Tap "Save" below any AI reply to bookmark it here.',
      savedSearchPh: 'Search saved answers…',
      savedLoading: 'Loading saved answers…',
      repTitle: 'Daily App Health Reports',
      repAdminOnly: 'Administrator-only protected report',
      repLoading: 'Loading health report…',
      repHealthy: 'Healthy',
      repWarning: 'Needs Review',
      repAttention: 'Action Needed',
      repTodayErrors: 'Errors Today',
      repSaveIssues: 'Save Issues',
      repSyncIssues: 'Sync Issues',
      repActiveUsers: 'Active (15m)',
      repAppOpens: 'App Opens',
      repWrites: 'Inserts / Writes',
      repPaidActiveUsers: 'Active / Paid Users',
      repDeviceStatus: 'Current Device & Sync Status',
      repOnline: 'Online',
      repOffline: 'Offline',
      repSyncState: 'Sync Status',
      repTables: 'Tables / Rows',
      repClientErrs: 'Session Errors',
      repRecs: 'Recommendations',
      repDailyLog: 'Daily Timeline',
      repNoEvents: 'No warnings or sync events logged on this day.',
      repAnalyzeBtn: 'Ask AI to Analyze Report',
      repRefresh: 'Refresh',
      repPeriod1: 'Today',
      repPeriod7: '7 Days',
      repPeriod30: '30 Days',
      voiceTitle: 'Voice Settings',
      voiceInputLbl: 'Voice Input (Microphone)',
      voiceInputDesc: 'Speak questions in English or Amharic using the microphone button.',
      voiceOutputLbl: 'Spoken Responses',
      voiceOutputDesc: 'Automatically read new AI replies aloud.',
      voiceLangLbl: 'Voice Language',
      voiceRateLbl: 'Playback Speed',
      voiceTestBtn: 'Test Voice',
      voiceTestAm: 'ሰላም፣ የቴብልቦት ኤአይ ረዳት ዝግጁ ነው።',
      voiceTestEn: 'Hello, TableBot AI Assistant voice playback is ready.',
      voiceSaved: 'Voice settings saved.',
      langTitle: 'Display Language',
      langDesc: 'Choose your preferred language for the AI Assistant menu and controls. Your choice is saved across devices.',
      langEnName: 'English',
      langEnSub: 'Display menu and controls in English',
      langAmName: 'አማርኛ (Amharic)',
      langAmSub: 'ምናሌውን እና መቆጣጠሪያዎችን በአማርኛ አሳይ',
      langSaved: 'Language preference saved.',
      delSingleTitle: 'Delete This Conversation?',
      delSingleDesc: 'This conversation will be permanently removed from your AI history. Bookmarked answers stay saved unless you remove them separately.',
      delAllTitle: 'Delete All Chat History?',
      delAllDesc: 'All saved conversations in your account will be permanently deleted. This cannot be undone.',
      delAllInclBm: 'Also delete all saved bookmarks',
      delNoActive: 'This chat has not been saved yet. Open a saved conversation or send a message first.',
      delDone: 'Deleted successfully.',
      newChatSaved: 'Previous chat saved. Ready for a new conversation.',
      on: 'On',
      off: 'Off',
      activeBadge: 'Selected',
      noBookmarkMatch: 'No saved answers match your search.',
      tableBotSafe: 'TableBot database, sync & records remain untouched.',
      daysLabel: 'day(s)',
    },
    am: {
      appTitle: 'የቴብልቦት ኤአይ ረዳት',
      appSub: 'ንባብ ብቻ · የግል እና ደህንነቱ የተጠበቀ',
      lockedTitle: 'ኤአይ ረዳት',
      lockedSub: 'የአስተዳዳሪ ማረጋገጫ',
      menuOpen: 'ምናሌ ክፈት',
      menuClose: 'ምናሌ ዝጋ',
      menuTitle: 'ምናሌ',
      lock: 'ቆልፍ',
      close: 'ዝጋ',
      cancel: 'ሰርዝ',
      confirm: 'አረጋግጥ',
      retry: 'እንደገና ሞክር',
      copy: 'ቅዳ',
      copied: 'ተቀድቷል',
      save: 'አስቀምጥ',
      saved: 'ተቀምጧል',
      remove: 'አስወግድ',
      listen: 'አዳምጥ',
      stop: 'አቁም',
      pause: 'ለአፍታ አቁም',
      resume: 'ቀጥል',
      openChat: 'ውይይት ክፈት',
      deleteBtn: 'ሰርዝ',
      deleteAllBtn: 'ሁሉንም ታሪክ ሰርዝ',
      mNewChat: 'አዲስ ውይይት',
      mHistory: 'የውይይት ታሪክ',
      mSearch: 'ውይይቶችን ፈልግ',
      mSaved: 'የተቀመጡ መልሶች',
      mReports: 'ዕለታዊ ሪፖርቶች',
      mVoice: 'የድምፅ ቅንብሮች',
      mLanguage: 'ቋንቋ',
      mDeleteChat: 'ውይይት ሰርዝ',
      mDeleteAll: 'ሁሉንም ታሪክ ሰርዝ',
      roLabel: 'ንባብ ብቻ',
      scopeAllUnified: 'ሁሉም መረጃ · ንባብ ብቻ',
      scopeSummary: 'ሁሉም መረጃ · ንባብ ብቻ',
      scopeSample: 'ሁሉም መረጃ · ንባብ ብቻ',
      scopeActivity: 'ሁሉም መረጃ · ንባብ ብቻ',
      emptyChat: 'በአማርኛ ወይም በእንግሊዝኛ ይጠይቁ። ውይይቶች በግል ይቀመጣሉ፣ የቴብልቦት መረጃ ግን አይቀየርም።',
      aiMissing: 'GEMINI_API_KEY በሰርቨር ላይ አልተዘጋጀም። መልስ ለማግኘት በSettings > Secrets ያክሉት።',
      thinking: 'መረጃውን በመተንተን ላይ…',
      askPlaceholder: 'ጥያቄዎን በአማርኛ ወይም በእንግሊዝኛ ይጻፉ…',
      askBtn: 'ላክ',
      sendingBtn: '…',
      micStart: 'በድምፅ ጠይቅ',
      micStop: 'ማዳመጥ አቁም',
      micUnsupported: 'ይህ ብራውዘር የድምፅ ግቤትን አይደግፍም።',
      micPermDenied: 'የማይክሮፎን ፈቃድ ተከልክሏል። በብራውዘር ቅንብሮች ማይክሮፎን ይፍቀዱ (ወይም ከpreview iframe ውጭ መተግበሪያውን በቀጥታ ይክፈቱ)።',
      micNoSpeech: 'ድምፅ አልተሰማም። እባክዎ በግልጽ ይናገሩና እንደገና ይሞክሩ።',
      micNoDevice: 'በዚህ መሳሪያ ላይ ማይክሮፎን አልተገኘም።',
      micNetwork: 'የድምፅ አገልግሎት አልተገኘም (የኢንተርኔት ችግር)። ግንኙነትዎን ያረጋግጡ።',
      micLangFallback: 'የአማርኛ ድምፅ መለየት በዚህ ብራውዘር የለም፤ ወደ እንግሊዝኛ (en-US) ተቀይሯል።',
      micListeningAm: 'በማዳመጥ ላይ (አማርኛ / am-ET)… ለማቆም ማይክሮፎን ይጫኑ።',
      micListeningEn: 'በማዳመጥ ላይ (English / en-US)… ለማቆም ማይክሮፎን ይጫኑ።',
      micError: 'የድምፅ ግቤት መጀመር አልተቻለም። የማይክሮፎን ፈቃድዎን ያረጋግጡ።',
      micLangTitle: 'የድምፅ ቋንቋ (Auto / አማርኛ / እንግሊዝኛ ለመቀየር ይጫኑ)',
      vmTitle: 'የድምፅ ሁኔታ',
      vmStarting: 'ማይክሮፎን በመክፈት ላይ…',
      vmListening: 'በማዳመጥ ላይ…',
      vmListeningHint: 'ጥያቄዎን በግልጽ ይናገሩና «አቁምና አረጋግጥ» የሚለውን ይጫኑ።',
      vmTranscribing: 'ድምፅዎ ወደ ጽሁፍ እየተቀየረ ነው…',
      vmTranscribingHint: 'ከመላክዎ በፊት እንዲያስተካክሉ ንግግርዎ ወደ ጽሁፍ እየተቀየረ ነው።',
      vmReviewTitle: 'ጥያቄዎን ያረጋግጡ / ያስተካክሉ',
      vmReviewHint: 'የተነበበውን ጽሁፍ አስፈላጊ ከሆነ ያስተካክሉና «ጥያቄ ላክ» ይጫኑ።',
      vmReviewPlaceholder: 'የተናገሩት ጥያቄ እዚህ ይታያል…',
      vmRecordAgain: 'እንደገና ቅዳ',
      vmSendQuestion: 'ጥያቄ ላክ',
      vmAnswering: 'ሁሉንም ሠንጠረዦች በመፈተሽ መልስ በማዘጋጀት ላይ…',
      vmAnsweringHint: 'ፈቃድ ያለዎትን የTableBot ሠንጠረዦች በማንበብ መልስ እየተዘጋጀ ነው።',
      vmProcessing: 'ድምፅዎን በማንበብና መልስ በመዘጋጀት ላይ…',
      vmProcessingHint: 'ንግግርዎ ወደ ጽሁፍ ተቀይሮ መልስ እየተዘጋጀ ነው።',
      vmTooShort: 'ቅጂው በጣም አጭር ነው። በግልጽ ይናገሩና እንደገና ይሞክሩ።',
      vmErrorTitle: 'ድምፅ መቅዳት አልተቻለም',
      vmTryAgain: 'እንደገና ሞክር',
      vmSendBtn: 'አቁምና አረጋግጥ',
      vmTypeInstead: 'በጽሁፍ ጠይቅ',
      vmIframeBlocked: 'በዚህ preview frame ውስጥ ማይክሮፎን ተከልክሏል። ድምፅ ለመቅዳት መተግበሪያውን በቀጥታ በብራውዘር ትር ወይም በGitHub Pages HTTPS ይክፈቱ።',
      vmFallbackDictation: 'የብራውዘር ድምፅ መጻፊያ ተጠቀም',
      vmEndpointMissing: 'የVoice Chat አገልግሎት ገና በSupabase Edge Function ላይ አልተጫነም። Gemini Voice Mode ለማስጀመር supabase/functions/tablebot-ai/index.ts እንደገና ይጫኑ (Redeploy)።',
      vmMaxReached: 'የ60 ሰከንድ ገደብ ተሞልቷል — ድምፅዎ ወደ ጽሁፍ እየተቀየረ ነው…',
      autoSpeakLbl: 'ራስ-ሰር ድምፅ',
      speakingNow: 'መልስ በማንበብ ላይ…',
      speechPaused: 'ንባብ ለአፍታ ቆሟል',
      vcToggle: 'የድምፅ ውይይት',
      vcStopToggle: 'ድምፅ አቁም',
      vcListening: 'በማዳመጥ ላይ…',
      vcThinking: 'በማሰብ ላይ…',
      vcSpeaking: 'በመናገር ላይ…',
      vcPaused: 'ቆሟል — ለመቀጠል «ተናገር» ይጫኑ',
      vcResumeBtn: 'ተናገር',
      vcStopBtn: 'አቁም',
      amVoiceMissing: 'መልሱ በጽሁፍ ዝግጁ ነው።',
      amVoiceReady: 'የአማርኛ የመሳሪያ ድምፅ ተገኝቷል፤ ዝግጁ ነው።',
      ttsUnsupported: 'ይህ ብራውዘር የድምፅ ንባብን አይደግፍም።',
      voiceAutoName: 'በራስ-ሰር',
      voiceAutoSub: 'am-ET / en-US',
      freeTierNote: 'የነፃ ደረጃ ማሳሰቢያ፡ Gemini Free Tier ሞዴሎችን (የፍጥነት ገደብ ሊኖር ይችላል) እና ነፃ የመሳሪያ ድምፅ ሞተር (SpeechSynthesis) ይጠቀማል፤ የሚከፈል API የለም።',
      dataAccessLive: 'Supabase ቀጥታ',
      dataAccessSnap: 'የተቀመጠ snapshot',
      dataAccessSearchedPrefix: 'ተፈትሸዋል፦',
      dataAccessTables: 'ሠንጠረዦች',
      dataAccessRows: 'መዝገቦች',
      dataAccessMatches: 'ተዛማጅ',
      chipSum: 'ሰንጠረዥ አጠቃል',
      chipSumQ: 'የተከፈተውን ሰንጠረዥ መዋቅር፣ የረድፍ ብዛት፣ አምዶች እና ዋና ድምሮች አጠቃልልኝ።',
      chipForm: 'ቀመሮችን አብራራ',
      chipFormQ: 'በተከፈተው ሰንጠረዥ ውስጥ ያሉ የቀመር አምዶች ምን እንደሚያሰሉ አብራራልኝ።',
      chipCheck: 'የመረጃ ፍተሻ',
      chipCheckQ: 'በዚህ ሰንጠረዥ ላይ መፈተሽ ያለብኝን የመረጃ ጥራት ፍተሻዎች ጠቁመኝ።',
      chipAct: 'የእንቅስቃሴ ማጠቃለያ',
      chipActQ: 'የቅርብ ጊዜ የተጠቃሚ እንቅስቃሴ እና የደህንነት ቆጠራዎችን አጠቃልልኝ።',
      pinDescBoth: 'በራስ-ሰር ለመክፈት ወደ ቴብልቦት ይግቡ፣ ወይም አስተዳዳሪ ከሆኑ Admin PIN / Passcode ያስገቡ።',
      pinDescCyber: 'በራስ-ሰር ለመክፈት ወደ ቴብልቦት ይግቡ፣ ወይም አስተዳዳሪ ከሆኑ Cyber Security PIN ያስገቡ።',
      pinLblBoth: 'Admin PIN / Passcode (ለአስተዳዳሪዎች)',
      pinLblCyber: 'Cyber Security PIN (ለአስተዳዳሪ መዳረሻ)',
      pinPlaceholder: 'Cyber Security PIN ያስገቡ',
      pinRequired: 'እባክዎ Cyber Security PIN ያስገቡ።',
      verifyBtn: 'አረጋግጥ እና ክፈት',
      verifyingBtn: 'በማረጋገጥ ላይ…',
      connectingTitle: 'ከኤአይ ረዳት ጋር በመገናኘት ላይ…',
      connectingDesc: 'የቴብልቦት መለያዎን ከሰርቨሩ ጋር በደህንነት በማረጋገጥ ላይ ነው።',
      backendUnreachable: 'ሰርቨሩ አልተገኘም',
      adminUnlockReportsBtn: 'ለሪፖርቶች Admin PIN አረጋግጥ',
      adminReportLockedDesc: 'ዕለታዊ የመተግበሪያ ጤና ሪፖርቶች ለአስተዳዳሪዎች ብቻ የተጠበቁ ናቸው። መደበኛ የኤአይ ውይይት፣ ታሪክ፣ ፍለጋ፣ የተቀመጡ መልሶች እና ድምፅ ያለ Admin PIN ይሰራሉ።',
      sessionExpired: 'ጊዜው አልፏል። እባክዎ PIN እንደገና ያረጋግጡ።',
      netErr: 'ከኤአይ ሰርቨር ጋር መገናኘት አልተቻለም። ቴብልቦት በመደበኛ ሁኔታ ይሰራል።',
      histEmpty: 'ገና የተቀመጠ ውይይት የለም። አዲስ ውይይት ሲጀምሩ እዚህ ይታያል።',
      histLoading: 'የተቀመጡ ውይይቶችን በመጫን ላይ…',
      histMsgs: 'መልዕክቶች',
      histActive: 'የአሁኑ',
      searchPlaceholder: 'ጥያቄዎችን እና መልሶችን ፈልግ (አማርኛ / English)…',
      searchHint: 'በተቀመጡ ውይይቶች ውስጥ ለመፈለግ ማንኛውንም ቃል በአማርኛ ወይም በእንግሊዝኛ ይጻፉ።',
      searchEmpty: 'ተዛማጅ ውይይት አልተገኘም።',
      searchRoleUser: 'ጥያቄ',
      searchRoleAi: 'መልስ',
      searchRoleTitle: 'ርዕስ',
      savedEmpty: 'ገና የተቀመጠ መልስ የለም። አስፈላጊ AI መልስ ስር "አስቀምጥ" የሚለውን ይጫኑ።',
      savedSearchPh: 'የተቀመጡ መልሶችን ፈልግ…',
      savedLoading: 'የተቀመጡ መልሶችን በመጫን ላይ…',
      repTitle: 'ዕለታዊ የመተግበሪያ ጤና ሪፖርቶች',
      repAdminOnly: 'ለአስተዳዳሪዎች ብቻ የተጠበቀ ሪፖርት',
      repLoading: 'የጤና ሪፖርት በመጫን ላይ…',
      repHealthy: 'ጤናማ',
      repWarning: 'ትኩረት ይፈልጋል',
      repAttention: 'እርምጃ ያስፈልጋል',
      repTodayErrors: 'የዛሬ ስህተቶች',
      repSaveIssues: 'የማስቀመጥ ችግሮች',
      repSyncIssues: 'የማመሳሰል ችግሮች',
      repActiveUsers: 'ንቁ (15 ደቂቃ)',
      repAppOpens: 'የመተግበሪያ መክፈት',
      repWrites: 'መጨመር / ማስተካከል',
      repPaidActiveUsers: 'ንቁ / የተከፈለ ተጠቃሚ',
      repDeviceStatus: 'የአሁኑ መሳሪያ እና Sync ሁኔታ',
      repOnline: 'መስመር ላይ',
      repOffline: 'ከመስመር ውጭ',
      repSyncState: 'የSync ሁኔታ',
      repTables: 'ሰንጠረዦች / ረድፎች',
      repClientErrs: 'የክፍለ ጊዜ ስህተቶች',
      repRecs: 'ምክሮች',
      repDailyLog: 'ዕለታዊ መዝገብ',
      repNoEvents: 'በዚህ ቀን የተመዘገበ ማስጠንቀቂያ ወይም የSync ችግር የለም።',
      repAnalyzeBtn: 'ኤአይ ሪፖርቱን እንዲተነትን ጠይቅ',
      repRefresh: 'አድስ',
      repPeriod1: 'ዛሬ',
      repPeriod7: '7 ቀናት',
      repPeriod30: '30 ቀናት',
      voiceTitle: 'የድምፅ ቅንብሮች',
      voiceInputLbl: 'የድምፅ ግቤት (ማይክሮፎን)',
      voiceInputDesc: 'በማይክሮፎን በአማርኛ ወይም በእንግሊዝኛ ይጠይቁ።',
      voiceOutputLbl: 'የድምፅ መልሶች',
      voiceOutputDesc: 'አዲስ የAI መልሶችን በድምፅ በራስ-ሰር ያንብብ።',
      voiceLangLbl: 'የድምፅ ቋንቋ',
      voiceRateLbl: 'የማንበብ ፍጥነት',
      voiceTestBtn: 'ድምፅ ሞክር',
      voiceTestAm: 'ሰላም፣ የቴብልቦት ኤአይ ረዳት ዝግጁ ነው።',
      voiceTestEn: 'Hello, TableBot AI Assistant voice playback is ready.',
      voiceSaved: 'የድምፅ ቅንብሮች ተቀምጠዋል።',
      langTitle: 'የማሳያ ቋንቋ',
      langDesc: 'የኤአይ ረዳት ምናሌ እና መቆጣጠሪያዎች ቋንቋ ይምረጡ። ምርጫዎ በሁሉም መሳሪያዎች ይቀመጣል።',
      langEnName: 'English',
      langEnSub: 'Display menu and controls in English',
      langAmName: 'አማርኛ (Amharic)',
      langAmSub: 'ምናሌውን እና መቆጣጠሪያዎችን በአማርኛ አሳይ',
      langSaved: 'የቋንቋ ምርጫ ተቀምጧል።',
      delSingleTitle: 'ይህ ውይይት ይሰረዝ?',
      delSingleDesc: 'ይህ ውይይት ከታሪክዎ እስከመጨረሻው ይሰረዛል። የተቀመጡ (Bookmark) መልሶች ግን እንደተጠበቁ ይቆያሉ።',
      delAllTitle: 'ሁሉም የውይይት ታሪክ ይሰረዝ?',
      delAllDesc: 'በመለያዎ ውስጥ ያሉ ሁሉም የተቀመጡ ውይይቶች እስከመጨረሻው ይሰረዛሉ። መመለስ አይቻልም።',
      delAllInclBm: 'የተቀመጡ መልሶችንም (Bookmarks) ሰርዝ',
      delNoActive: 'ይህ ውይይት ገና አልተቀመጠም። በመጀመሪያ መልዕክት ይላኩ ወይም የተቀመጠ ውይይት ይክፈቱ።',
      delDone: 'በተሳካ ሁኔታ ተሰርዟል።',
      newChatSaved: 'ያለፈው ውይይት ተቀምጧል። ለአዲስ ውይይት ዝግጁ ነው።',
      on: 'በርቷል',
      off: 'ጠፍቷል',
      activeBadge: 'ተመርጧል',
      noBookmarkMatch: 'ከፍለጋዎ ጋር የሚዛመድ የተቀመጠ መልስ የለም።',
      tableBotSafe: 'የቴብልቦት ዳታቤዝ፣ Sync እና መረጃዎች አልተነኩም።',
      daysLabel: 'ቀን',
    },
  };

  function t(key) {
    var lang = memPrefs.language === 'am' ? 'am' : 'en';
    var pack = STRINGS[lang] || STRINGS.en;
    if (pack[key] !== undefined) return pack[key];
    return STRINGS.en[key] !== undefined ? STRINGS.en[key] : key;
  }

  function isGithubPagesHost() {
    try {
      var host = String((window.location && window.location.hostname) || '');
      return host === 'abdume.github.io' || /(^|\.)github\.io$/i.test(host);
    } catch (e) {
      return false;
    }
  }

  function deriveSupabaseEdgeBase(sbUrl) {
    try {
      var raw = String(sbUrl || '').trim();
      if (!raw) return '';
      var m = raw.match(/^(https:\/\/[a-z0-9-]+\.supabase\.co)/i);
      if (!m) return '';
      return m[1].replace(/\/+$/, '') + '/functions/v1/tablebot-ai';
    } catch (e) {
      return '';
    }
  }

  function getApiBase() {
    if (memBackendBase) return memBackendBase;
    try {
      var override = window.__TB_ADMIN_AI_BACKEND_URL__;
      if (typeof override === 'string' && /^https?:\/\//i.test(override.trim())) {
        return override.trim().replace(/\/+$/, '');
      }
      if (isGithubPagesHost()) return DEFAULT_BACKEND_ORIGIN;
    } catch (e) {}
    return '';
  }

  function mapApiPath(path) {
    if (memBackendMode === 'supabase-edge') {
      return String(path || '').replace(/^\/api\/admin-ai/, '') || '/';
    }
    return path;
  }

  function fetchApi(path, opts) {
    var base = getApiBase();
    var finalPath = mapApiPath(path);
    var reqOpts = {};
    if (opts) {
      var keys = Object.keys(opts);
      for (var i = 0; i < keys.length; i++) reqOpts[keys[i]] = opts[keys[i]];
    }
    if (base) {
      reqOpts.mode = 'cors';
      reqOpts.credentials = 'omit';
    }
    return fetch(base + finalPath, reqOpts);
  }

  function authHeaders(withJson) {
    var h = {};
    if (withJson) h['Content-Type'] = 'application/json';
    if (memToken) h.Authorization = 'Bearer ' + memToken;
    if (memBackendMode === 'supabase-edge') {
      if (memSbAnonKey) h.apikey = memSbAnonKey;
      if (memAdminToken) h['x-tb-admin-token'] = memAdminToken;
    }
    return h;
  }

  // ---- Isolated Per-User Device Storage Fallback (used until optional additive SQL tables are approved) ----
  function getLocalStoreKey() {
    var id = String(memOwnerId || memOwnerLabel || 'anon').replace(/[^a-zA-Z0-9._:-]/g, '_').slice(0, 80);
    return LOCAL_STORE_PREFIX + id;
  }

  function readLocalBucket() {
    var empty = { conversations: [], bookmarks: [], preferences: null };
    try {
      if (!window.localStorage) return empty;
      var raw = window.localStorage.getItem(getLocalStoreKey());
      if (!raw) return empty;
      var p = JSON.parse(raw);
      if (!p || typeof p !== 'object') return empty;
      return {
        conversations: Array.isArray(p.conversations) ? p.conversations : [],
        bookmarks: Array.isArray(p.bookmarks) ? p.bookmarks : [],
        preferences: (p.preferences && typeof p.preferences === 'object') ? p.preferences : null,
      };
    } catch (e) {
      return empty;
    }
  }

  function writeLocalBucket(b) {
    try {
      if (!window.localStorage) return;
      window.localStorage.setItem(getLocalStoreKey(), JSON.stringify(b));
    } catch (e) {}
  }

  function localListConversations(query) {
    var b = readLocalBucket();
    var q = String(query || '').trim().toLowerCase();
    var out = [];
    for (var i = 0; i < b.conversations.length; i++) {
      var c = b.conversations[i];
      if (!c) continue;
      var msgs = Array.isArray(c.messages) ? c.messages : [];
      var title = String(c.title || 'Conversation');
      if (q) {
        var tMatch = title.toLowerCase().indexOf(q) !== -1;
        var mMatch = null;
        for (var j = 0; j < msgs.length; j++) {
          if (msgs[j] && String(msgs[j].text || '').toLowerCase().indexOf(q) !== -1) {
            mMatch = msgs[j];
            break;
          }
        }
        if (!tMatch && !mMatch) continue;
        out.push({
          id: c.id,
          title: title,
          createdAt: c.createdAt || c.updatedAt || '',
          updatedAt: c.updatedAt || '',
          language: c.language === 'am' ? 'am' : 'en',
          messageCount: msgs.length,
          matchRole: mMatch ? (mMatch.role === 'assistant' ? 'assistant' : 'user') : 'title',
          snippet: mMatch ? String(mMatch.text || '').slice(0, 140) : '',
        });
      } else {
        out.push({
          id: c.id,
          title: title,
          createdAt: c.createdAt || c.updatedAt || '',
          updatedAt: c.updatedAt || '',
          language: c.language === 'am' ? 'am' : 'en',
          messageCount: msgs.length,
        });
      }
    }
    return out;
  }

  function localUpsertConversation(convId, title, language, messages) {
    var b = readLocalBucket();
    var nowIso = new Date().toISOString();
    var id = convId || ('conv_' + Date.now() + '_' + Math.floor(Math.random() * 1000));
    var found = -1;
    for (var i = 0; i < b.conversations.length; i++) {
      if (b.conversations[i] && b.conversations[i].id === id) { found = i; break; }
    }
    var item = {
      id: id,
      title: String(title || 'Conversation').slice(0, 80),
      language: language === 'am' ? 'am' : 'en',
      messages: Array.isArray(messages) ? messages.slice(-60) : [],
      createdAt: found >= 0 ? (b.conversations[found].createdAt || nowIso) : nowIso,
      updatedAt: nowIso,
    };
    if (found >= 0) b.conversations.splice(found, 1);
    b.conversations.unshift(item);
    if (b.conversations.length > 40) b.conversations = b.conversations.slice(0, 40);
    writeLocalBucket(b);
    return item;
  }

  function parseJsonResponse(r) {
    return r.text().then(function (txt) {
      try {
        return { status: r.status, ok: r.ok, data: txt ? JSON.parse(txt) : {} };
      } catch (e) {
        return {
          status: r.status,
          ok: r.ok,
          data: { ok: false, error: 'AI server returned an unexpected response (HTTP ' + r.status + ').' },
        };
      }
    });
  }

  function handleUnauthorized(status, msg) {
    if (status === 401) {
      clearMemSession(false);
      renderLockedView(msg || t('sessionExpired'));
      return true;
    }
    return false;
  }

  function el(tag, attrs, text) {
    var node = document.createElement(tag);
    if (attrs) {
      var keys = Object.keys(attrs);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k === 'className') node.className = attrs[k];
        else if (k === 'style') node.setAttribute('style', attrs[k]);
        else if (k === 'checked') node.checked = Boolean(attrs[k]);
        else if (k === 'disabled') node.disabled = Boolean(attrs[k]);
        else if (k === 'selected') node.selected = Boolean(attrs[k]);
        else node.setAttribute(k, attrs[k]);
      }
    }
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  // Neutral gray inline SVG icons (zero innerHTML)
  function svgIcon(name, size) {
    var s = size || 18;
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', String(s));
    svg.setAttribute('height', String(s));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.85');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    var add = function (tag, attrs) {
      var p = document.createElementNS(ns, tag);
      var ks = Object.keys(attrs);
      for (var i = 0; i < ks.length; i++) p.setAttribute(ks[i], attrs[ks[i]]);
      svg.appendChild(p);
    };

    if (name === 'menu') {
      add('line', { x1: '4', y1: '7', x2: '20', y2: '7' });
      add('line', { x1: '4', y1: '12', x2: '20', y2: '12' });
      add('line', { x1: '4', y1: '17', x2: '20', y2: '17' });
    } else if (name === 'plus') {
      add('line', { x1: '12', y1: '5', x2: '12', y2: '19' });
      add('line', { x1: '5', y1: '12', x2: '19', y2: '12' });
    } else if (name === 'history') {
      add('path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' });
      add('path', { d: 'M3 3v5h5' });
      add('path', { d: 'M12 7v5l3 2' });
    } else if (name === 'search') {
      add('circle', { cx: '11', cy: '11', r: '7' });
      add('line', { x1: '20', y1: '20', x2: '16.2', y2: '16.2' });
    } else if (name === 'bookmark') {
      add('path', { d: 'M6 4h12a1 1 0 0 1 1 1v15l-7-4-7 4V5a1 1 0 0 1 1-1z' });
    } else if (name === 'bookmarkFilled') {
      svg.setAttribute('fill', 'currentColor');
      add('path', { d: 'M6 4h12a1 1 0 0 1 1 1v15l-7-4-7 4V5a1 1 0 0 1 1-1z' });
    } else if (name === 'report') {
      add('path', { d: 'M3 3v18h18' });
      add('path', { d: 'M7 15l4-4 3 3 5-6' });
    } else if (name === 'voice') {
      add('rect', { x: '9', y: '3', width: '6', height: '11', rx: '3' });
      add('path', { d: 'M5 11a7 7 0 0 0 14 0' });
      add('line', { x1: '12', y1: '18', x2: '12', y2: '21' });
      add('line', { x1: '9', y1: '21', x2: '15', y2: '21' });
    } else if (name === 'globe') {
      add('circle', { cx: '12', cy: '12', r: '9' });
      add('path', { d: 'M3 12h18' });
      add('path', { d: 'M12 3a14 14 0 0 1 0 18' });
      add('path', { d: 'M12 3a14 14 0 0 0 0 18' });
    } else if (name === 'trash') {
      add('path', { d: 'M4 7h16' });
      add('path', { d: 'M9 7V4h6v3' });
      add('path', { d: 'M6 7l1 13h10l1-13' });
      add('line', { x1: '10', y1: '11', x2: '10', y2: '17' });
      add('line', { x1: '14', y1: '11', x2: '14', y2: '17' });
    } else if (name === 'close') {
      add('line', { x1: '6', y1: '6', x2: '18', y2: '18' });
      add('line', { x1: '18', y1: '6', x2: '6', y2: '18' });
    } else if (name === 'lock') {
      add('rect', { x: '5', y: '11', width: '14', height: '10', rx: '2' });
      add('path', { d: 'M8 11V7a4 4 0 0 1 8 0v4' });
    } else if (name === 'speaker') {
      add('polygon', { points: '11 5 6 9 2 9 2 15 6 15 11 19 11 5' });
      add('path', { d: 'M15.5 8.5a5 5 0 0 1 0 7' });
      add('path', { d: 'M19 5a9 9 0 0 1 0 14' });
    } else if (name === 'stop') {
      add('rect', { x: '6', y: '6', width: '12', height: '12', rx: '2' });
    } else if (name === 'play') {
      add('polygon', { points: '7 4 20 12 7 20 7 4' });
    } else if (name === 'pause') {
      add('rect', { x: '6', y: '4', width: '4', height: '16', rx: '1' });
      add('rect', { x: '14', y: '4', width: '4', height: '16', rx: '1' });
    } else if (name === 'copy') {
      add('rect', { x: '9', y: '9', width: '11', height: '11', rx: '2' });
      add('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' });
    } else if (name === 'check') {
      add('polyline', { points: '20 6 9 17 4 12' });
    } else if (name === 'refresh') {
      add('path', { d: 'M21 12a9 9 0 1 1-3-6.7L21 8' });
      add('path', { d: 'M21 3v5h-5' });
    } else if (name === 'send') {
      add('line', { x1: '22', y1: '2', x2: '11', y2: '13' });
      add('polygon', { points: '22 2 15 22 11 13 2 9 22 2' });
    } else if (name === 'chat') {
      add('path', { d: 'M21 12a8 8 0 0 1-8 8H5l-2 2v-6a8 8 0 1 1 18-4z' });
    }
    return svg;
  }

  function fmtDateTime(iso) {
    if (!iso) return '';
    try {
      var d = new Date(iso);
      if (isNaN(d.getTime())) return String(iso).slice(0, 16);
      var loc = memPrefs.language === 'am' ? 'am-ET' : 'en-US';
      return d.toLocaleString(loc, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch (e) {
      return String(iso).slice(0, 16);
    }
  }

  function isDesktopLayout() {
    try {
      return window.innerWidth >= 760;
    } catch (e) {
      return false;
    }
  }

  function injectStylesOnce() {
    var old = document.getElementById('tb-admin-ai-style');
    if (old && old.parentNode) old.parentNode.removeChild(old);
    var css = [
      '#tb-ai-backdrop{position:fixed;inset:0;background:rgba(15,23,42,0.34);z-index:99980;display:flex;align-items:center;justify-content:center;padding:max(8px,env(safe-area-inset-top)) max(8px,env(safe-area-inset-right)) max(8px,env(safe-area-inset-bottom)) max(8px,env(safe-area-inset-left));backdrop-filter:blur(2px);}',
      '#tb-ai-panel{position:relative;width:100%;max-width:940px;height:min(88vh,740px);height:min(88dvh,740px);background:#FFFFFF;border-radius:16px;box-shadow:0 24px 60px rgba(15,23,42,0.18),0 2px 8px rgba(15,23,42,0.06);display:flex;flex-direction:column;overflow:hidden;border:1px solid #E2E8F0;font-family:Inter,"Noto Sans Ethiopic",Arial,sans-serif;color:#0F172A;}',
      '#tb-ai-panel *{box-sizing:border-box;}',

      // Header - clean white-only
      '.tb-ai-hdr{background:#FFFFFF;color:#0F172A;border-bottom:1px solid #E2E8F0;padding:10px 12px;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-shrink:0;z-index:5;}',
      '.tb-ai-hdr-left{display:flex;align-items:center;gap:10px;min-width:0;}',
      '.tb-ai-title-wrap{min-width:0;}',
      '.tb-ai-title{font-size:15px;font-weight:700;letter-spacing:-0.015em;color:#0F172A;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.tb-ai-sub{font-size:11px;color:#64748B;font-weight:500;margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.tb-ai-hdr-btns{display:flex;align-items:center;gap:4px;flex-shrink:0;}',
      '.tb-ai-icon-btn{background:#FFFFFF;color:#475569;border:1px solid #E2E8F0;border-radius:9px;padding:6px 10px;font-size:12px;font-weight:600;cursor:pointer;min-height:36px;display:inline-flex;align-items:center;justify-content:center;gap:5px;transition:background .15s ease,color .15s ease,border-color .15s ease;}',
      '.tb-ai-icon-btn:hover{background:#F8FAFC;color:#0F172A;border-color:#CBD5E1;}',
      '.tb-ai-icon-btn.tb-sq{width:38px;padding:0;}',

      // Shell: Sidebar / Drawer + Main
      '.tb-ai-shell{position:relative;flex:1;display:flex;min-height:0;overflow:hidden;background:#FFFFFF;}',
      '.tb-ai-drawer-shade{position:absolute;inset:0;background:rgba(15,23,42,0.28);opacity:0;pointer-events:none;transition:opacity .22s ease;z-index:20;}',
      '.tb-ai-drawer-shade.open{opacity:1;pointer-events:auto;}',
      '.tb-ai-drawer{position:absolute;top:0;left:0;bottom:0;width:268px;max-width:84%;background:#FFFFFF;border-right:1px solid #E2E8F0;transform:translateX(-100%);transition:transform .24s cubic-bezier(0.22,1,0.36,1);z-index:25;display:flex;flex-direction:column;overflow-y:auto;-webkit-overflow-scrolling:touch;box-shadow:6px 0 24px rgba(15,23,42,0.08);}',
      '.tb-ai-drawer.open{transform:translateX(0);}',
      '@media(min-width:760px){.tb-ai-drawer-shade{display:none;}.tb-ai-drawer{position:relative;transform:none;width:0;border-right:none;box-shadow:none;overflow:hidden;transition:width .22s cubic-bezier(0.22,1,0.36,1);flex-shrink:0;}.tb-ai-drawer.open{width:248px;border-right:1px solid #E2E8F0;overflow-y:auto;}}',
      '.tb-ai-drawer-hdr{padding:12px 14px 8px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid #F1F5F9;flex-shrink:0;}',
      '.tb-ai-drawer-lbl{font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#64748B;}',
      '.tb-ai-nav{padding:8px;display:flex;flex-direction:column;gap:2px;flex:1;}',
      '.tb-ai-nav-item{width:100%;display:flex;align-items:center;gap:11px;padding:10px 11px;border-radius:10px;border:none;background:#FFFFFF;color:#334155;font-size:13.5px;font-weight:500;text-align:left;cursor:pointer;min-height:42px;transition:background .14s ease,color .14s ease;white-space:nowrap;}',
      '.tb-ai-nav-item svg{color:#64748B;flex-shrink:0;transition:color .14s ease;}',
      '.tb-ai-nav-item:hover{background:#F8FAFC;color:#0F172A;}',
      '.tb-ai-nav-item:hover svg{color:#334155;}',
      '.tb-ai-nav-item.active{background:#F1F5F9;color:#0F172A;font-weight:700;}',
      '.tb-ai-nav-item.active svg{color:#0F172A;}',
      '.tb-ai-nav-item.danger{color:#475569;}',
      '.tb-ai-nav-item.danger:hover{background:#FEF2F2;color:#991B1B;}',
      '.tb-ai-nav-item.danger:hover svg{color:#991B1B;}',
      '.tb-ai-nav-sep{height:1px;background:#F1F5F9;margin:6px 6px;}',
      '.tb-ai-nav-foot{padding:10px 14px;border-top:1px solid #F1F5F9;font-size:11px;color:#64748B;line-height:1.4;}',

      '.tb-ai-main{flex:1;min-width:0;display:flex;flex-direction:column;overflow:hidden;background:#FFFFFF;}',

      // Sub-bar
      '.tb-ai-ro-bar{background:#FFFFFF;border-bottom:1px solid #F1F5F9;color:#475569;padding:7px 14px;font-size:11.5px;font-weight:600;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;flex-shrink:0;}',
      '.tb-ai-ro-tag{display:inline-flex;align-items:center;gap:6px;color:#334155;}',
      '.tb-ai-ro-dot{width:7px;height:7px;border-radius:99px;background:#64748B;display:inline-block;}',
      '.tb-ai-scope-sel{font-size:12px;font-weight:600;color:#0F172A;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:8px;padding:4px 8px;min-height:32px;max-width:100%;}',

      // Toast notice inside main panel
      '.tb-ai-toast{margin:8px 14px 0;padding:8px 12px;border-radius:9px;background:#F8FAFC;border:1px solid #E2E8F0;color:#1E293B;font-size:12px;font-weight:600;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-shrink:0;}',
      '.tb-ai-err{margin:4px 0;background:#FEF2F2;color:#991B1B;border:1px solid #FECACA;border-radius:10px;padding:10px 12px;font-size:12.5px;font-weight:600;word-break:break-word;}',

      // Chat messages
      '.tb-ai-body{flex:1;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:16px 14px;display:flex;flex-direction:column;gap:12px;background:#FFFFFF;}',
      '.tb-ai-msg-wrap{display:flex;flex-direction:column;gap:4px;max-width:92%;}',
      '.tb-ai-msg-wrap.user{align-self:flex-end;align-items:flex-end;}',
      '.tb-ai-msg-wrap.assistant{align-self:flex-start;align-items:flex-start;}',
      '.tb-ai-msg{padding:11px 14px;border-radius:14px;font-size:14px;line-height:1.55;white-space:pre-wrap;word-break:break-word;}',
      '.tb-ai-msg-user{background:#F1F5F9;color:#0F172A;border:1px solid #E2E8F0;font-weight:500;border-bottom-right-radius:4px;}',
      '.tb-ai-msg-ai{background:#FFFFFF;color:#0F172A;border:1px solid #E2E8F0;font-weight:400;border-bottom-left-radius:4px;box-shadow:0 1px 2px rgba(15,23,42,0.03);}',
      '.tb-ai-msg-sys{align-self:center;background:#F8FAFC;color:#475569;border:1px solid #E2E8F0;font-size:12.5px;font-weight:500;text-align:center;max-width:92%;padding:12px 14px;border-radius:12px;}',
      '.tb-ai-msg-meta{display:flex;align-items:center;gap:4px;flex-wrap:wrap;padding:0 2px;}',
      '.tb-ai-msg-time{font-size:10.5px;color:#94A3B8;margin-right:4px;}',
      '.tb-ai-mini-btn{background:#FFFFFF;color:#64748B;border:1px solid #E2E8F0;border-radius:7px;padding:3px 7px;font-size:11px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:4px;min-height:26px;}',
      '.tb-ai-mini-btn:hover{background:#F8FAFC;color:#0F172A;border-color:#CBD5E1;}',
      '.tb-ai-mini-btn.active{background:#F1F5F9;color:#0F172A;border-color:#94A3B8;}',

      // Chips & composer
      '.tb-ai-chips{padding:8px 14px 2px;display:flex;gap:6px;flex-wrap:wrap;background:#FFFFFF;border-top:1px solid #F1F5F9;flex-shrink:0;}',
      '.tb-ai-chip{background:#FFFFFF;color:#334155;border:1px solid #E2E8F0;border-radius:9px;padding:6px 10px;font-size:12px;font-weight:600;cursor:pointer;min-height:32px;transition:background .14s ease;}',
      '.tb-ai-chip:hover{background:#F1F5F9;color:#0F172A;}',
      '.tb-ai-foot{padding:10px 12px max(10px,env(safe-area-inset-bottom));background:#FFFFFF;display:flex;gap:8px;align-items:flex-end;flex-shrink:0;}',
      '.tb-ai-input{flex:1;border:1px solid #CBD5E1;border-radius:12px;padding:10px 12px;font-size:15px;font-family:inherit;resize:none;min-height:44px;max-height:112px;color:#0F172A;background:#FFFFFF;line-height:1.4;}',
      '.tb-ai-input:focus{outline:none;border-color:#475569;box-shadow:0 0 0 2px rgba(71,85,105,0.12);}',
      '.tb-ai-send{background:#0F172A;color:#FFFFFF;border:none;border-radius:12px;padding:10px 15px;font-size:13px;font-weight:700;cursor:pointer;white-space:nowrap;min-height:44px;display:inline-flex;align-items:center;justify-content:center;gap:6px;}',
      '.tb-ai-send:hover{background:#1E293B;}',
      '.tb-ai-send:disabled{opacity:0.45;cursor:not-allowed;}',
      '@keyframes tbAiPulse{0%{box-shadow:0 0 0 0 rgba(220,38,38,0.45);}70%{box-shadow:0 0 0 8px rgba(220,38,38,0);}100%{box-shadow:0 0 0 0 rgba(220,38,38,0);}}',
      '.tb-ai-voice-bar{padding:6px 12px;font-size:11.5px;font-weight:600;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-shrink:0;border-top:1px solid #E2E8F0;background:#F8FAFC;color:#334155;}',
      '.tb-ai-voice-bar.recording{background:#FEF2F2;border-top-color:#FECACA;color:#991B1B;}',
      '.tb-ai-voice-bar.error{background:#FEF2F2;border-top-color:#FECACA;color:#991B1B;}',
      '.tb-ai-voice-bar.info{background:#EFF6FF;border-top-color:#BFDBFE;color:#1E40AF;}',
      '.tb-ai-voice-dot{width:8px;height:8px;border-radius:999px;background:#DC2626;flex-shrink:0;animation:tbAiPulse 1.2s infinite;}',
      '.tb-ai-mic{background:#FFFFFF;color:#475569;border:1px solid #CBD5E1;border-radius:12px;width:44px;height:44px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;flex-shrink:0;}',
      '.tb-ai-mic:hover{background:#F8FAFC;color:#0F172A;}',
      '.tb-ai-mic.recording{background:#FEF2F2;color:#DC2626;border-color:#EF4444;animation:tbAiPulse 1.2s infinite;}',
      '.tb-ai-vc-btn{background:#FFFFFF;color:#0F172A;border:1px solid #CBD5E1;border-radius:12px;height:44px;padding:0 10px;font-size:11.5px;font-weight:700;display:inline-flex;align-items:center;justify-content:center;gap:5px;cursor:pointer;flex-shrink:0;white-space:nowrap;}',
      '.tb-ai-vc-btn:hover{background:#F1F5F9;}',
      '.tb-ai-vc-btn.active{background:#0F766E;color:#FFFFFF;border-color:#0F766E;}',
      '.tb-ai-vc-bar{padding:7px 12px;font-size:12px;font-weight:700;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-shrink:0;border-top:1px solid #CCFBF1;background:#F0FDFA;color:#115E59;}',
      '.tb-ai-vc-bar.listening{background:#FEF2F2;border-top-color:#FECACA;color:#991B1B;}',
      '.tb-ai-vc-bar.thinking{background:#EFF6FF;border-top-color:#BFDBFE;color:#1E40AF;}',
      '.tb-ai-vc-bar.speaking{background:#F0F9FF;border-top-color:#BAE6FD;color:#0C4A6E;}',
      '.tb-ai-vc-dot{width:8px;height:8px;border-radius:999px;background:currentColor;flex-shrink:0;}',
      '.tb-ai-vc-dot.pulse{animation:tbAiPulse 1.2s infinite;}',

      // Gemini-style Voice Mode overlay
      '@keyframes tbAiSpin{from{transform:rotate(0deg);}to{transform:rotate(360deg);}}',
      '@keyframes tbAiOrbPulse{0%,100%{transform:scale(1);opacity:0.32;}50%{transform:scale(1.22);opacity:0.12;}}',
      '@keyframes tbAiOrbPulse2{0%,100%{transform:scale(1);opacity:0.22;}50%{transform:scale(1.42);opacity:0.06;}}',
      '.tb-ai-vo-ov{position:absolute;inset:0;background:rgba(255,255,255,0.97);backdrop-filter:blur(10px);z-index:45;display:flex;flex-direction:column;justify-content:space-between;padding:14px 16px max(18px,env(safe-area-inset-bottom));}',
      '.tb-ai-vo-top{display:flex;align-items:center;justify-content:space-between;gap:10px;}',
      '.tb-ai-vo-title{font-size:14px;font-weight:700;color:#0F172A;letter-spacing:-0.01em;}',
      '.tb-ai-vo-lang{background:#F1F5F9;color:#0F172A;border:1px solid #CBD5E1;border-radius:9px;padding:6px 11px;font-size:12px;font-weight:700;cursor:pointer;min-height:36px;}',
      '.tb-ai-vo-lang:hover{background:#E2E8F0;}',
      '.tb-ai-vo-center{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;text-align:center;padding:16px 12px;}',
      '.tb-ai-vo-stage{position:relative;width:184px;height:184px;display:flex;align-items:center;justify-content:center;}',
      '.tb-ai-vo-ring{position:absolute;border-radius:999px;pointer-events:none;}',
      '.tb-ai-vo-ring.r1{inset:18px;background:radial-gradient(circle,#0284C7 0%,#0F766E 70%,transparent 100%);opacity:0.18;}',
      '.tb-ai-vo-ring.r2{inset:0;background:radial-gradient(circle,#0284C7 0%,transparent 72%);opacity:0.1;}',
      '.tb-ai-vo-stage.recording .tb-ai-vo-ring.r1{animation:tbAiOrbPulse 1.8s ease-in-out infinite;}',
      '.tb-ai-vo-stage.recording .tb-ai-vo-ring.r2{animation:tbAiOrbPulse2 2.2s ease-in-out infinite;}',
      '.tb-ai-vo-stage.error .tb-ai-vo-ring.r1{background:#FECACA;opacity:0.45;}',
      '.tb-ai-vo-stage.error .tb-ai-vo-ring.r2{display:none;}',
      '.tb-ai-vo-orb{position:relative;width:96px;height:96px;border-radius:999px;background:linear-gradient(135deg,#0F766E 0%,#0284C7 100%);color:#FFFFFF;display:flex;align-items:center;justify-content:center;box-shadow:0 16px 38px rgba(2,132,199,0.28),0 4px 12px rgba(15,118,110,0.22);transition:transform 0.08s ease-out,background 0.2s ease;}',
      '.tb-ai-vo-orb.starting{background:linear-gradient(135deg,#475569 0%,#64748B 100%);box-shadow:0 12px 26px rgba(15,23,42,0.18);}',
      '.tb-ai-vo-orb.processing{background:linear-gradient(135deg,#0F172A 0%,#0369A1 100%);}',
      '.tb-ai-vo-orb.error{background:#FEF2F2;color:#DC2626;border:2px solid #FCA5A5;box-shadow:none;}',
      '.tb-ai-vo-spinner{position:absolute;inset:-7px;border-radius:999px;border:3px solid rgba(2,132,199,0.16);border-top-color:#0284C7;animation:tbAiSpin 0.9s linear infinite;}',
      '.tb-ai-vo-status{font-size:20px;font-weight:700;color:#0F172A;letter-spacing:-0.015em;}',
      '.tb-ai-vo-timer{font-size:15px;font-weight:700;color:#0F766E;font-variant-numeric:tabular-nums;letter-spacing:0.04em;}',
      '.tb-ai-vo-hint{font-size:13.5px;color:#475569;line-height:1.5;max-width:340px;}',
      '.tb-ai-vo-hint.error{color:#991B1B;background:#FEF2F2;border:1px solid #FECACA;border-radius:11px;padding:10px 14px;}',
      '.tb-ai-vo-actions{display:flex;align-items:center;justify-content:center;gap:12px;flex-wrap:wrap;}',
      '.tb-ai-vo-btn{min-width:128px;min-height:50px;border-radius:14px;padding:0 20px;font-size:14.5px;font-weight:700;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:8px;transition:transform .1s ease,background .15s ease;}',
      '.tb-ai-vo-btn:active{transform:scale(0.98);}',
      '.tb-ai-vo-btn.cancel{background:#FFFFFF;color:#334155;border:1px solid #CBD5E1;}',
      '.tb-ai-vo-btn.cancel:hover{background:#F1F5F9;color:#0F172A;}',
      '.tb-ai-vo-btn.send{background:#0F172A;color:#FFFFFF;border:none;box-shadow:0 8px 20px rgba(15,23,42,0.18);}',
      '.tb-ai-vo-btn.send:hover{background:#1E293B;}',
      '.tb-ai-vo-btn.send:disabled{opacity:0.45;cursor:not-allowed;box-shadow:none;}',
      '.tb-ai-vo-edit-wrap{width:100%;max-width:420px;display:flex;flex-direction:column;gap:8px;margin-top:4px;}',
      '.tb-ai-vo-edit{width:100%;min-height:98px;max-height:190px;resize:vertical;border:1.5px solid #94A3B8;border-radius:14px;padding:12px 14px;font-size:15.5px;line-height:1.45;color:#0F172A;background:#FFFFFF;font-family:inherit;box-shadow:0 4px 14px rgba(15,23,42,0.05);}',
      '.tb-ai-vo-edit:focus{outline:none;border-color:#0284C7;box-shadow:0 0 0 3px rgba(2,132,199,0.16);}',
      '.tb-ai-ro-toggle{display:inline-flex;align-items:center;gap:5px;border:1px solid #CBD5E1;background:#FFFFFF;color:#334155;border-radius:8px;padding:4px 8px;font-size:11px;font-weight:700;cursor:pointer;}',
      '.tb-ai-ro-toggle.on{border-color:#86EFAC;background:#F0FDF4;color:#166534;}',
      '.tb-ai-spk-bar{background:#F0F9FF;border-top:1px solid #BAE6FD;color:#0C4A6E;padding:7px 14px;display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;font-weight:600;flex-shrink:0;flex-wrap:wrap;}',
      '.tb-ai-cov-note{font-size:10.5px;color:#64748B;line-height:1.35;margin-top:2px;padding:0 2px;}',
      '.tb-ai-cov-note.warn{color:#92400E;}',
      '.tb-ai-warn-box{border:1px solid #FCD34D;background:#FFFBEB;color:#92400E;border-radius:10px;padding:9px 11px;font-size:12px;line-height:1.45;}',
      '.tb-ai-ok-box{border:1px solid #86EFAC;background:#F0FDF4;color:#166534;border-radius:10px;padding:9px 11px;font-size:12px;line-height:1.45;}',
      '.tb-ai-opt-grid-3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;}',
      '@media(max-width:440px){.tb-ai-opt-grid-3{grid-template-columns:1fr;}}',

      // Secondary views (History, Search, Saved, Reports, Voice, Language)
      '.tb-ai-view{flex:1;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:16px 14px;display:flex;flex-direction:column;gap:12px;background:#FFFFFF;}',
      '.tb-ai-view-hdr{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding-bottom:8px;border-bottom:1px solid #F1F5F9;}',
      '.tb-ai-view-title{font-size:15.5px;font-weight:700;color:#0F172A;}',
      '.tb-ai-view-sub{font-size:12px;color:#64748B;margin-top:2px;}',
      '.tb-ai-search-box{width:100%;border:1px solid #CBD5E1;border-radius:10px;padding:10px 12px;font-size:15px;color:#0F172A;background:#FFFFFF;}',
      '.tb-ai-search-box:focus{outline:none;border-color:#475569;}',
      '.tb-ai-card{background:#FFFFFF;border:1px solid #E2E8F0;border-radius:12px;padding:12px 13px;display:flex;flex-direction:column;gap:6px;transition:border-color .14s ease,background .14s ease;}',
      '.tb-ai-card:hover{border-color:#CBD5E1;background:#FAFAFA;}',
      '.tb-ai-card.active{border-color:#64748B;background:#F8FAFC;}',
      '.tb-ai-card-row{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;}',
      '.tb-ai-card-title{font-size:13.5px;font-weight:700;color:#0F172A;word-break:break-word;}',
      '.tb-ai-card-preview{font-size:12.5px;color:#475569;line-height:1.45;word-break:break-word;}',
      '.tb-ai-card-meta{font-size:11px;color:#64748B;display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
      '.tb-ai-badge{font-size:10.5px;font-weight:700;padding:2px 7px;border-radius:6px;background:#F1F5F9;color:#334155;border:1px solid #E2E8F0;}',
      '.tb-ai-kpi-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;}',
      '@media(min-width:600px){.tb-ai-kpi-grid{grid-template-columns:repeat(4,minmax(0,1fr));}}',
      '.tb-ai-kpi{background:#FFFFFF;border:1px solid #E2E8F0;border-radius:11px;padding:11px 12px;}',
      '.tb-ai-kpi-lbl{font-size:11px;font-weight:600;color:#64748B;}',
      '.tb-ai-kpi-val{font-size:20px;font-weight:800;color:#0F172A;margin-top:3px;}',
      '.tb-ai-toggle-row{display:flex;align-items:center;justify-content:space-between;gap:12px;border:1px solid #E2E8F0;border-radius:12px;padding:12px 13px;background:#FFFFFF;}',
      '.tb-ai-toggle-btn{min-width:62px;min-height:34px;border-radius:9px;border:1px solid #CBD5E1;background:#FFFFFF;color:#475569;font-size:12px;font-weight:700;cursor:pointer;padding:0 12px;}',
      '.tb-ai-toggle-btn.on{background:#0F172A;color:#FFFFFF;border-color:#0F172A;}',
      '.tb-ai-opt-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;}',
      '.tb-ai-opt-card{border:1px solid #E2E8F0;border-radius:12px;padding:13px;background:#FFFFFF;color:#0F172A;text-align:left;cursor:pointer;display:flex;flex-direction:column;gap:4px;}',
      '.tb-ai-opt-card.active{border:2px solid #0F172A;background:#F8FAFC;}',
      '.tb-ai-btn-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}',
      '.tb-ai-sec-btn{background:#FFFFFF;color:#0F172A;border:1px solid #CBD5E1;border-radius:9px;padding:7px 12px;font-size:12.5px;font-weight:600;cursor:pointer;min-height:36px;display:inline-flex;align-items:center;gap:6px;}',
      '.tb-ai-sec-btn:hover{background:#F1F5F9;}',
      '.tb-ai-sec-btn.danger{color:#991B1B;border-color:#FECACA;}',
      '.tb-ai-sec-btn.danger:hover{background:#FEF2F2;}',
      '.tb-ai-empty{padding:28px 16px;text-align:center;color:#64748B;font-size:13px;line-height:1.5;border:1px dashed #E2E8F0;border-radius:12px;background:#FFFFFF;}',
      '.tb-ai-range{width:100%;accent-color:#0F172A;}',

      // Locked gate
      '.tb-ai-gate{padding:24px 20px;display:flex;flex-direction:column;gap:12px;background:#FFFFFF;overflow-y:auto;max-width:460px;width:100%;margin:auto;}',
      '.tb-ai-gate-lbl{font-size:12.5px;font-weight:700;color:#1E293B;}',
      '.tb-ai-gate-desc{font-size:13px;color:#475569;line-height:1.5;}',
      '.tb-ai-gate-inp{width:100%;border:1px solid #CBD5E1;border-radius:10px;padding:11px 12px;font-size:16px;color:#0F172A;background:#FFFFFF;}',
      '.tb-ai-gate-inp:focus{outline:none;border-color:#475569;}',

      // Confirmation modal inside panel
      '.tb-ai-confirm-ov{position:absolute;inset:0;background:rgba(15,23,42,0.32);z-index:40;display:flex;align-items:center;justify-content:center;padding:14px;}',
      '.tb-ai-confirm-card{width:100%;max-width:380px;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:14px;padding:18px;box-shadow:0 20px 44px rgba(15,23,42,0.18);display:flex;flex-direction:column;gap:12px;}',
      '.tb-ai-confirm-title{font-size:15px;font-weight:700;color:#0F172A;}',
      '.tb-ai-confirm-desc{font-size:13px;color:#475569;line-height:1.45;}',
      '.tb-ai-chk-row{display:flex;align-items:center;gap:8px;font-size:12.5px;color:#334155;cursor:pointer;}',
    ].join('\n');
    var styleEl = document.createElement('style');
    styleEl.id = 'tb-admin-ai-style';
    styleEl.textContent = css;
    document.head.appendChild(styleEl);
  }

  function hasValidMemToken() {
    return Boolean(memToken && memExpiresAt > Date.now() + 10000);
  }

  var SILENT_WAV_DATA_URI = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

  function unlockHtml5Audio() {
    try {
      if (!memUnlockedAudio) {
        memUnlockedAudio = new Audio();
        memUnlockedAudio.setAttribute('playsinline', 'true');
        memUnlockedAudio.preload = 'auto';
      }
      if (memUnlockedAudio.paused && !memSpeakingMsgId) {
        memUnlockedAudio.src = SILENT_WAV_DATA_URI;
        memUnlockedAudio.volume = 0.01;
        var p = memUnlockedAudio.play();
        if (p && typeof p.then === 'function') {
          p.then(function () {
            try {
              if (!memSpeakingMsgId) {
                memUnlockedAudio.pause();
                memUnlockedAudio.volume = 1;
              }
            } catch (eU1) {}
          }).catch(function () {});
        }
      }
    } catch (eU) {}
  }

  function revokeCurrentAudioUrl() {
    if (memAudioObjectUrl) {
      try { URL.revokeObjectURL(memAudioObjectUrl); } catch (eRev) {}
      memAudioObjectUrl = '';
    }
  }

  function stopRecognitionOnly() {
    memVoiceRecording = false;
    try {
      if (memRecognition) {
        var oldRec = memRecognition;
        memRecognition = null;
        oldRec.onresult = null;
        oldRec.onerror = null;
        oldRec.onend = null;
        oldRec.stop();
      }
    } catch (eR) {}
  }

  function stopSpeaking() {
    memSpeakingMsgId = '';
    memSpeechPaused = false;
    try {
      if (memAudioEl) {
        memAudioEl.onended = null;
        memAudioEl.onerror = null;
        memAudioEl.pause();
        memAudioEl.currentTime = 0;
        memAudioEl = null;
      }
    } catch (eA) {}
    revokeCurrentAudioUrl();
    try {
      if (window.speechSynthesis) window.speechSynthesis.cancel();
    } catch (eS) {}
    if (memVoiceChatActive && memVoiceChatPhase === 'speaking') {
      memVoiceChatPhase = 'paused';
    }
  }

  function cleanupMediaResources() {
    if (memVoiceTimer) {
      clearInterval(memVoiceTimer);
      memVoiceTimer = null;
    }
    if (memVoiceRaf) {
      try { cancelAnimationFrame(memVoiceRaf); } catch (eRaf) {}
      memVoiceRaf = 0;
    }
    if (memVoiceAudioCtx) {
      try { memVoiceAudioCtx.close(); } catch (eCtx) {}
      memVoiceAudioCtx = null;
    }
    memVoiceAnalyser = null;
    if (memMediaStream) {
      try {
        var tracks = memMediaStream.getTracks();
        for (var i = 0; i < tracks.length; i++) {
          try { tracks[i].stop(); } catch (eTr) {}
        }
      } catch (eSt) {}
      memMediaStream = null;
    }
  }

  function removeVoiceOverlayDom() {
    var oldOv = document.getElementById('tb-ai-voice-ov');
    if (oldOv && oldOv.parentNode) oldOv.parentNode.removeChild(oldOv);
  }

  function closeVoiceModeOverlay() {
    memVoiceSeq += 1;
    memVoiceCancelled = true;
    memVoiceModeOpen = false;
    memVoicePhase = 'idle';
    memVoiceError = '';
    memVoiceTranscript = '';
    memVoiceDetectedLang = '';
    memVoiceSeconds = 0;
    memVoiceRecording = false;
    try {
      if (memMediaRecorder && memMediaRecorder.state !== 'inactive') {
        memMediaRecorder.onstop = null;
        memMediaRecorder.ondataavailable = null;
        memMediaRecorder.onerror = null;
        memMediaRecorder.stop();
      }
    } catch (eMr) {}
    memMediaRecorder = null;
    memAudioChunks = [];
    cleanupMediaResources();
    removeVoiceOverlayDom();
    updateVoiceUiInPlace();
  }

  function stopRecording(clearStatus) {
    memVoiceRecording = false;
    try {
      if (memRecognition) {
        var oldRec = memRecognition;
        memRecognition = null;
        oldRec.onresult = null;
        oldRec.onerror = null;
        oldRec.onend = null;
        oldRec.stop();
      }
    } catch (eR) {}
    if (memVoiceModeOpen) {
      closeVoiceModeOverlay();
    } else {
      cleanupMediaResources();
    }
    if (clearStatus) {
      memVoiceStatusText = '';
      memVoiceStatusKind = '';
    }
    updateVoiceUiInPlace();
  }

  function updateVoiceUiInPlace() {
    try {
      var micBtn = document.getElementById('tb-ai-mic-btn');
      if (micBtn) {
        micBtn.className = 'tb-ai-mic' + (memVoiceRecording ? ' recording' : '');
        micBtn.title = memVoiceRecording ? t('micStop') : t('micStart');
        micBtn.setAttribute('aria-label', memVoiceRecording ? t('micStop') : t('micStart'));
        micBtn.setAttribute('aria-pressed', memVoiceRecording ? 'true' : 'false');
      }
      var bar = document.getElementById('tb-ai-voice-bar');
      if (!bar) return;
      while (bar.firstChild) bar.removeChild(bar.firstChild);
      if (!memVoiceRecording && !memVoiceStatusText) {
        bar.style.display = 'none';
        bar.className = 'tb-ai-voice-bar';
        return;
      }
      bar.style.display = 'flex';
      var kind = memVoiceRecording ? 'recording' : (memVoiceStatusKind || 'info');
      bar.className = 'tb-ai-voice-bar ' + kind;
      var left = el('span', { style: 'display:inline-flex;align-items:center;gap:6px;line-height:1.35;' });
      if (memVoiceRecording) left.appendChild(el('span', { className: 'tb-ai-voice-dot' }));
      left.appendChild(el('span', null, memVoiceStatusText || (memPrefs.voiceLang === 'en' ? t('micListeningEn') : t('micListeningAm'))));
      bar.appendChild(left);
      var xBtn = el('button', {
        type: 'button',
        className: 'tb-ai-mini-btn',
        style: 'border:none;background:transparent;padding:2px;color:inherit;flex-shrink:0;',
        'aria-label': t('close'),
      });
      xBtn.appendChild(svgIcon('close', 13));
      xBtn.onclick = function () {
        if (memVoiceRecording) stopRecording(true);
        else {
          memVoiceStatusText = '';
          memVoiceStatusKind = '';
          updateVoiceUiInPlace();
        }
      };
      bar.appendChild(xBtn);
    } catch (eUi) {}
  }

  function clearMemSession(notifyServer) {
    var oldTok = memToken;
    memToken = '';
    memExpiresAt = 0;
    memConversationId = '';
    memConversationTitle = '';
    memHistory = [];
    memConversations = [];
    memBookmarks = [];
    memBookmarkMsgIds = {};
    memDailyReport = null;
    memSearchResults = null;
    memConfirmState = null;
    memAdminToken = '';
    memVoiceChatActive = false;
    memVoiceChatPhase = 'idle';
    stopSpeaking();
    stopRecording();
    if (notifyServer && oldTok && memBackendMode === 'express') {
      try {
        fetchApi('/api/admin-ai/logout', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + oldTok },
        }).catch(function () {});
      } catch (e) {}
    }
  }

  function safeClose() {
    memVoiceChatActive = false;
    memVoiceChatPhase = 'idle';
    stopSpeaking();
    stopRecording();
    if (backdropEl && backdropEl.parentNode) backdropEl.parentNode.removeChild(backdropEl);
    backdropEl = null;
    panelEl = null;
    drawerEl = null;
    drawerShadeEl = null;
    mainAreaEl = null;
  }

  function getClientMeta() {
    try {
      if (typeof getMetaFn === 'function') return getMetaFn() || {};
    } catch (e) {}
    return {
      userEmail: '',
      isOnline: navigator.onLine !== false,
      syncStatus: 'local',
      totalTables: 0,
      totalRows: 0,
      lastSyncText: '',
    };
  }

  // ---- Server Sync Helpers (Real Data Only) ----
  function syncBookmarkMap() {
    var map = {};
    for (var i = 0; i < memBookmarks.length; i++) {
      var b = memBookmarks[i];
      if (b && b.messageId) map[b.messageId] = b.id;
    }
    memBookmarkMsgIds = map;
  }

  function loadConversations(query, onDone) {
    if (!hasValidMemToken()) return;
    if (memStorageMode === 'device') {
      var list = localListConversations(query);
      if (query) memSearchResults = list;
      else memConversations = list;
      if (onDone) onDone({ ok: true, conversations: list });
      return;
    }
    var url = '/api/admin-ai/conversations' + (query ? '?q=' + encodeURIComponent(query) : '');
    fetchApi(url, { headers: authHeaders(false), cache: 'no-store' })
      .then(parseJsonResponse)
      .then(function (res) {
        if (handleUnauthorized(res.status, res.data && res.data.error)) return;
        if (res.data && res.data.storageMode === 'device') {
          memStorageMode = 'device';
          var localList = localListConversations(query);
          if (query) memSearchResults = localList;
          else memConversations = localList;
          if (onDone) onDone({ ok: true, conversations: localList });
          return;
        }
        if (res.data && res.data.ok && Array.isArray(res.data.conversations)) {
          if (query) memSearchResults = res.data.conversations;
          else memConversations = res.data.conversations;
        }
        if (onDone) onDone(res);
      })
      .catch(function () {
        if (onDone) onDone({ ok: false });
      });
  }

  function loadBookmarks(query, onDone) {
    if (!hasValidMemToken()) return;
    if (memStorageMode === 'device') {
      var lb = readLocalBucket().bookmarks;
      if (!query) {
        memBookmarks = lb;
        syncBookmarkMap();
      }
      if (onDone) onDone(lb);
      return;
    }
    var url = '/api/admin-ai/bookmarks' + (query ? '?q=' + encodeURIComponent(query) : '');
    fetchApi(url, { headers: authHeaders(false), cache: 'no-store' })
      .then(parseJsonResponse)
      .then(function (res) {
        if (handleUnauthorized(res.status, res.data && res.data.error)) return;
        if (res.data && res.data.storageMode === 'device') {
          memStorageMode = 'device';
          var lb2 = readLocalBucket().bookmarks;
          if (!query) {
            memBookmarks = lb2;
            syncBookmarkMap();
          }
          if (onDone) onDone(lb2);
          return;
        }
        if (res.data && res.data.ok && Array.isArray(res.data.bookmarks)) {
          if (!query) {
            memBookmarks = res.data.bookmarks;
            syncBookmarkMap();
          }
          if (onDone) onDone(res.data.bookmarks);
          return;
        }
        if (onDone) onDone([]);
      })
      .catch(function () {
        if (onDone) onDone(null);
      });
  }

  function loadPreferences(onDone) {
    if (!hasValidMemToken()) return;
    if (memStorageMode === 'device') {
      var lp = readLocalBucket().preferences;
      if (lp) {
        memPrefs.language = lp.language === 'am' ? 'am' : 'en';
        memPrefs.voiceInputEnabled = lp.voiceInputEnabled !== false;
        memPrefs.voiceOutputEnabled = Boolean(lp.voiceOutputEnabled);
        memPrefs.voiceLang = normalizeVoiceLang(lp.voiceLang);
        memPrefs.voiceRate = Number(lp.voiceRate) || 1;
        saveCachedLang(memPrefs.language);
      }
      if (onDone) onDone();
      return;
    }
    fetchApi('/api/admin-ai/preferences', { headers: authHeaders(false), cache: 'no-store' })
      .then(parseJsonResponse)
      .then(function (res) {
        if (handleUnauthorized(res.status, res.data && res.data.error)) return;
        if (res.data && res.data.ok && res.data.preferences) {
          var p = res.data.preferences;
          memPrefs.language = p.language === 'am' ? 'am' : 'en';
          memPrefs.voiceInputEnabled = p.voiceInputEnabled !== false;
          memPrefs.voiceOutputEnabled = Boolean(p.voiceOutputEnabled);
          memPrefs.voiceLang = normalizeVoiceLang(p.voiceLang);
          memPrefs.voiceRate = Number(p.voiceRate) || 1;
          saveCachedLang(memPrefs.language);
        }
        if (onDone) onDone();
      })
      .catch(function () {
        if (onDone) onDone();
      });
  }

  function savePreferences(patch, toastTxt) {
    var keys = Object.keys(patch || {});
    for (var i = 0; i < keys.length; i++) memPrefs[keys[i]] = patch[keys[i]];
    if (patch.language) saveCachedLang(patch.language);
    if (!hasValidMemToken()) {
      renderAppShell(toastTxt);
      return;
    }
    if (memStorageMode === 'device') {
      var b = readLocalBucket();
      b.preferences = {
        language: memPrefs.language,
        voiceInputEnabled: memPrefs.voiceInputEnabled,
        voiceOutputEnabled: memPrefs.voiceOutputEnabled,
        voiceLang: memPrefs.voiceLang,
        voiceRate: memPrefs.voiceRate,
      };
      writeLocalBucket(b);
      renderAppShell(toastTxt || '');
      return;
    }
    fetchApi('/api/admin-ai/preferences', {
      method: 'POST',
      headers: authHeaders(true),
      body: JSON.stringify(memPrefs),
    })
      .then(parseJsonResponse)
      .then(function (res) {
        if (handleUnauthorized(res.status, res.data && res.data.error)) return;
        renderAppShell(toastTxt || '');
      })
      .catch(function () {
        renderAppShell(t('netErr'));
      });
  }

  function saveCurrentConversationIfNeeded(onDone) {
    if (!hasValidMemToken() || memHistory.length === 0) {
      if (onDone) onDone();
      return;
    }
    if (memStorageMode === 'device') {
      var saved = localUpsertConversation(memConversationId, memConversationTitle || (memHistory[0] && memHistory[0].text), memPrefs.language, memHistory);
      memConversationId = saved.id;
      memConversationTitle = saved.title;
      if (onDone) onDone();
      return;
    }
    fetchApi('/api/admin-ai/conversations', {
      method: 'POST',
      headers: authHeaders(true),
      body: JSON.stringify({
        id: memConversationId || undefined,
        title: memConversationTitle || undefined,
        language: memPrefs.language,
        messages: memHistory,
      }),
    })
      .then(parseJsonResponse)
      .then(function (res) {
        if (res.data && res.data.ok && res.data.conversation) {
          memConversationId = res.data.conversation.id;
          memConversationTitle = res.data.conversation.title;
        }
        if (onDone) onDone();
      })
      .catch(function () {
        if (onDone) onDone();
      });
  }

  function openConversationById(id) {
    if (!hasValidMemToken() || !id) return;
    stopSpeaking();
    if (memStorageMode === 'device') {
      var b = readLocalBucket();
      var found = null;
      for (var i = 0; i < b.conversations.length; i++) {
        if (b.conversations[i] && b.conversations[i].id === id) { found = b.conversations[i]; break; }
      }
      if (!found) {
        renderAppShell('Could not open conversation.');
        return;
      }
      memConversationId = found.id;
      memConversationTitle = found.title || '';
      memHistory = Array.isArray(found.messages) ? found.messages.slice() : [];
      memView = 'chat';
      if (!isDesktopLayout()) memMenuOpen = false;
      renderAppShell();
      return;
    }
    fetchApi('/api/admin-ai/conversations/' + encodeURIComponent(id), {
      headers: authHeaders(false),
      cache: 'no-store',
    })
      .then(parseJsonResponse)
      .then(function (res) {
        if (handleUnauthorized(res.status, res.data && res.data.error)) return;
        if (!res.data || !res.data.ok || !res.data.conversation) {
          renderAppShell((res.data && res.data.error) || 'Could not open conversation.');
          return;
        }
        var c = res.data.conversation;
        memConversationId = c.id;
        memConversationTitle = c.title || '';
        memHistory = Array.isArray(c.messages) ? c.messages.slice() : [];
        memView = 'chat';
        if (!isDesktopLayout()) memMenuOpen = false;
        renderAppShell();
      })
      .catch(function () {
        renderAppShell(t('netErr'));
      });
  }

  function scrubAiClientDiag(val, maxLen) {
    var s = String(val === undefined || val === null ? '' : val);
    if (!s) return '';
    s = s.replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer [redacted]');
    s = s.replace(/eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]*/g, '[redacted-jwt]');
    s = s.replace(/(AIza[0-9A-Za-z_\-]{20,}|sb_(?:secret|publishable)_[A-Za-z0-9_\-]+)/g, '[redacted-key]');
    s = s.replace(/((?:password|passwd|secret|token|api[_-]?key|apikey|pin)\s*[:=]\s*)([^\s,;&"']+)/gi, '$1[redacted]');
    s = s.replace(/[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}/gi, '[redacted-email]');
    return s.slice(0, maxLen || 180);
  }

  function getScrubbedSessionErrors() {
    var out = [];
    for (var i = 0; i < memClientErrors.length && i < 15; i++) {
      var e = memClientErrors[i];
      if (!e) continue;
      var msg = scrubAiClientDiag(e.message || '', 180);
      if (!msg) continue;
      out.push({
        timestamp: String(e.timestamp || '').slice(0, 40),
        source: scrubAiClientDiag(e.source || 'session', 40),
        message: msg,
      });
    }
    return out;
  }

  function buildReportErrorMessage(status, data, fallbackUrl) {
    var srvMsg = data && (data.error || data.message || data.code);
    if (status) {
      return 'HTTP ' + String(status) + ': ' + (srvMsg ? String(srvMsg) : 'Could not load report.');
    }
    return 'Network/CORS error reaching ' + String(fallbackUrl || getApiBase() || 'backend') + '.';
  }

  function normalizeDailyReport(raw) {
    if (!raw || typeof raw !== 'object') return null;
    var totalsIn = (raw.totals && typeof raw.totals === 'object') ? raw.totals : {};
    var todayIn = (raw.todaySummary && typeof raw.todaySummary === 'object') ? raw.todaySummary : {};
    var rawDays = Array.isArray(raw.days) ? raw.days : (Array.isArray(raw.daily) ? raw.daily : []);
    var normDays = rawDays.map(function (d) {
      if (!d || typeof d !== 'object') return null;
      var hl = Array.isArray(d.highlights) ? d.highlights : (Array.isArray(d.events) ? d.events : []);
      return {
        date: String(d.date || ''),
        totalEvents: Number(d.totalEvents) || 0,
        appOpens: Number(d.appOpens) || 0,
        writesCount: Number(d.writesCount) || 0,
        errorCount: Number(d.errorCount) || 0,
        saveIssueCount: Number(d.saveIssueCount !== undefined ? d.saveIssueCount : d.saveIssues) || 0,
        syncIssueCount: Number(d.syncIssueCount !== undefined ? d.syncIssueCount : d.syncIssues) || 0,
        syncSuccessCount: Number(d.syncSuccessCount) || 0,
        highlights: hl.map(function (h) {
          return {
            timestamp: String((h && h.timestamp) || ''),
            action: String((h && h.action) || 'EVENT'),
            summary: String((h && h.summary) || (typeof h === 'string' ? h : '')),
          };
        }),
      };
    }).filter(Boolean);

    var recsOut = { en: [], am: [] };
    if (Array.isArray(raw.recommendations)) {
      recsOut.en = raw.recommendations.map(String);
      recsOut.am = raw.recommendations.map(String);
    } else if (raw.recommendations && typeof raw.recommendations === 'object') {
      if (Array.isArray(raw.recommendations.en)) recsOut.en = raw.recommendations.en.map(String);
      if (Array.isArray(raw.recommendations.am)) recsOut.am = raw.recommendations.am.map(String);
    }

    return {
      generatedAt: String(raw.generatedAt || ''),
      periodDays: Number(raw.periodDays) || memReportDays || 7,
      status: String(raw.status || 'healthy'),
      hosting: String(raw.hosting || ''),
      model: String(raw.model || ''),
      todaySummary: {
        errorCount: Number(todayIn.errorCount !== undefined ? todayIn.errorCount : (totalsIn.errorsToday !== undefined ? totalsIn.errorsToday : totalsIn.errorCount)) || 0,
        saveIssueCount: Number(todayIn.saveIssueCount !== undefined ? todayIn.saveIssueCount : (totalsIn.saveIssueCount !== undefined ? totalsIn.saveIssueCount : totalsIn.saveIssues)) || 0,
        syncIssueCount: Number(todayIn.syncIssueCount !== undefined ? todayIn.syncIssueCount : (totalsIn.syncIssueCount !== undefined ? totalsIn.syncIssueCount : totalsIn.syncIssues)) || 0,
        appOpens: Number(todayIn.appOpens) || 0,
        writesCount: Number(todayIn.writesCount) || 0,
      },
      totals: {
        errorCount: Number(totalsIn.errorCount !== undefined ? totalsIn.errorCount : totalsIn.errorsToday) || 0,
        saveIssueCount: Number(totalsIn.saveIssueCount !== undefined ? totalsIn.saveIssueCount : totalsIn.saveIssues) || 0,
        syncIssueCount: Number(totalsIn.syncIssueCount !== undefined ? totalsIn.syncIssueCount : totalsIn.syncIssues) || 0,
        activeLast15mCount: Number(totalsIn.activeLast15mCount !== undefined ? totalsIn.activeLast15mCount : totalsIn.activeUsers15m) || 1,
        appOpens: Number(totalsIn.appOpens) || 0,
        writesCount: Number(totalsIn.writesCount) || 0,
        paidOrActiveUsers: Number(totalsIn.paidOrActiveUsers) || 0,
        totalTrackedUsers: Number(totalsIn.totalTrackedUsers) || 0,
      },
      recommendations: recsOut,
      days: normDays,
    };
  }

  function loadDailyReports(days, onDone) {
    if (!hasValidMemToken()) {
      memReportLoading = false;
      memReportError = t('sessionExpired');
      renderMainArea();
      return;
    }
    memReportLoading = true;
    memReportError = '';
    memReportDays = days || memReportDays || 7;
    renderMainArea();

    var meta = getClientMeta();
    var targetPath = '/api/admin-ai/daily-reports?days=' + encodeURIComponent(String(memReportDays));
    var fullDiagUrl = (getApiBase() || '') + mapApiPath(targetPath);

    var sendReportReq = function (usePost) {
      if (usePost) {
        var usagePayload = null;
        try {
          if (meta && typeof meta.getUsageBreakdown === 'function') {
            usagePayload = meta.getUsageBreakdown(memReportDays);
          }
        } catch (eUsg) { usagePayload = null; }
        return fetchApi(targetPath, {
          method: 'POST',
          headers: authHeaders(true),
          cache: 'no-store',
          body: JSON.stringify({
            days: memReportDays,
            usage: usagePayload,
            sessionErrors: getScrubbedSessionErrors(),
          }),
        });
      }
      return fetchApi(targetPath, {
        method: 'GET',
        headers: authHeaders(false),
        cache: 'no-store',
      });
    };

    var preferPost = memBackendMode === 'supabase-edge';
    sendReportReq(preferPost)
      .then(function (resp) {
        if (preferPost && resp && resp.status === 405) {
          return sendReportReq(false);
        }
        return resp;
      })
      .then(parseJsonResponse)
      .then(function (res) {
        memReportLoading = false;
        if (handleUnauthorized(res.status, res.data && res.data.error)) return;
        if (!res.ok || !res.data || !res.data.ok || !res.data.report) {
          memReportError = buildReportErrorMessage(res.status, res.data, fullDiagUrl);
        } else {
          memDailyReport = normalizeDailyReport(res.data.report);
          if (!memDailyReport) memReportError = 'Invalid report response format from server.';
        }
        renderMainArea();
        if (onDone) onDone();
      })
      .catch(function (err) {
        memReportLoading = false;
        var detail = (err && err.message) ? (' (' + scrubAiClientDiag(err.message, 90) + ')') : '';
        memReportError = buildReportErrorMessage(0, null, fullDiagUrl) + detail;
        renderMainArea();
      });
  }

  function toggleBookmarkForMessage(idx) {
    var msg = memHistory[idx];
    if (!msg || msg.role !== 'assistant') return;
    var existingBmId = memBookmarkMsgIds[msg.id];
    if (existingBmId) {
      if (memStorageMode === 'device') {
        var bDel = readLocalBucket();
        bDel.bookmarks = bDel.bookmarks.filter(function (b) { return b.id !== existingBmId && b.messageId !== msg.id; });
        writeLocalBucket(bDel);
        memBookmarks = bDel.bookmarks;
        syncBookmarkMap();
        renderMainArea();
        return;
      }
      fetchApi('/api/admin-ai/bookmarks/' + encodeURIComponent(existingBmId), {
        method: 'DELETE',
        headers: authHeaders(false),
      })
        .then(parseJsonResponse)
        .then(function (res) {
          if (handleUnauthorized(res.status, res.data && res.data.error)) return;
          memBookmarks = memBookmarks.filter(function (b) { return b.id !== existingBmId && b.messageId !== msg.id; });
          syncBookmarkMap();
          renderMainArea();
        })
        .catch(function () {});
      return;
    }
    var prevQ = '';
    for (var i = idx - 1; i >= 0; i--) {
      if (memHistory[i] && memHistory[i].role === 'user') {
        prevQ = memHistory[i].text;
        break;
      }
    }
    var payload = {
      conversationId: memConversationId || '',
      conversationTitle: memConversationTitle || (prevQ ? prevQ.slice(0, 48) : 'Conversation'),
      messageId: msg.id,
      question: prevQ,
      answer: msg.text,
    };
    if (memStorageMode === 'device') {
      var bmLocal = {
        id: 'bm_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
        conversationId: payload.conversationId,
        conversationTitle: payload.conversationTitle,
        messageId: payload.messageId,
        question: payload.question,
        answer: payload.answer,
        createdAt: new Date().toISOString(),
      };
      var bAdd = readLocalBucket();
      bAdd.bookmarks.unshift(bmLocal);
      if (bAdd.bookmarks.length > 100) bAdd.bookmarks = bAdd.bookmarks.slice(0, 100);
      writeLocalBucket(bAdd);
      memBookmarks = bAdd.bookmarks;
      syncBookmarkMap();
      renderMainArea();
      return;
    }
    fetchApi('/api/admin-ai/bookmarks', {
      method: 'POST',
      headers: authHeaders(true),
      body: JSON.stringify(payload),
    })
      .then(parseJsonResponse)
      .then(function (res) {
        if (handleUnauthorized(res.status, res.data && res.data.error)) return;
        if (res.data && res.data.ok && res.data.bookmark) {
          if (!res.data.duplicate) memBookmarks.unshift(res.data.bookmark);
          syncBookmarkMap();
          renderMainArea();
        }
      })
      .catch(function () {});
  }

  // ---- Voice Helpers (Auto / Bilingual STT am-ET/en-US + Language-Matched TTS) ----
  function normalizeVoiceLang(v) {
    if (v === 'am' || v === 'en' || v === 'auto') return v;
    return 'auto';
  }

  function nextVoiceLang(v) {
    var cur = normalizeVoiceLang(v);
    if (cur === 'auto') return 'am';
    if (cur === 'am') return 'en';
    return 'auto';
  }

  function voiceLangShortLabel(v) {
    var cur = normalizeVoiceLang(v);
    if (cur === 'en') return 'EN';
    if (cur === 'am') return 'አማ';
    return 'AUTO';
  }

  function voiceLangBadgeLabel(v) {
    var cur = normalizeVoiceLang(v);
    if (cur === 'en') return 'EN · English';
    if (cur === 'am') return 'አማ · አማርኛ';
    return 'Auto · አማ/EN';
  }

  function hasAmharicTtsVoice() {
    try {
      if (!window.speechSynthesis || typeof window.speechSynthesis.getVoices !== 'function') return null;
      var voices = window.speechSynthesis.getVoices() || [];
      if (!voices.length) return null;
      for (var i = 0; i < voices.length; i++) {
        var l = String(voices[i].lang || '').toLowerCase();
        if (l.indexOf('am') === 0) return true;
      }
      return false;
    } catch (eV) {
      return null;
    }
  }

  function ensureVoicesChangedHook() {
    if (memVoicesHooked) return;
    try {
      if (window.speechSynthesis && 'onvoiceschanged' in window.speechSynthesis) {
        memVoicesHooked = true;
        var prev = window.speechSynthesis.onvoiceschanged;
        window.speechSynthesis.onvoiceschanged = function () {
          try { if (typeof prev === 'function') prev(); } catch (eP) {}
          try { if (panelEl && memView === 'voice') renderMainArea(); } catch (eR) {}
        };
      }
    } catch (eH) {}
  }

  function formatDataAccessCaption(da) {
    if (!da || typeof da !== 'object') return null;
    var tbls = Number(da.tablesSearched) || 0;
    var rows = Number(da.rowsSearched) || 0;
    var matches = Number(da.matchedTotalCount) || 0;
    var isLive = da.source === 'supabase_user_bots_paginated';
    var srcLabel = isLive ? t('dataAccessLive') : t('dataAccessSnap');
    var line = t('dataAccessSearchedPrefix') + ' ' + tbls + ' ' + t('dataAccessTables') + ' · ' + rows + ' ' + t('dataAccessRows') + ' (' + srcLabel;
    if (matches > 0) line += ', ' + matches + ' ' + t('dataAccessMatches');
    line += ')';
    var note = da.unavailableNote ? String(da.unavailableNote).trim() : '';
    return {
      text: note ? (line + ' — ' + note) : line,
      warn: Boolean(note) || (tbls === 0 && rows === 0),
    };
  }

  function detectMessageLanguage(text) {
    var s = String(text || '');
    if (/[\u1200-\u137F]/.test(s)) return 'am';
    if (/[A-Za-z]{2,}/.test(s)) return 'en';
    if (memPrefs.voiceLang === 'en') return 'en';
    if (memPrefs.voiceLang === 'am') return 'am';
    return memPrefs.language === 'am' ? 'am' : 'en';
  }

  function pickSpeechVoice(targetLang) {
    try {
      if (!window.speechSynthesis || typeof window.speechSynthesis.getVoices !== 'function') return null;
      var voices = window.speechSynthesis.getVoices() || [];
      if (!voices.length) return null;
      var wantPrefix = targetLang === 'am' ? 'am' : 'en';
      var exactTag = targetLang === 'am' ? 'am-et' : 'en-us';
      var altTag = targetLang === 'am' ? 'am-et' : 'en-gb';
      var i, l;
      for (i = 0; i < voices.length; i++) {
        l = String(voices[i].lang || '').toLowerCase();
        if (l === exactTag) return voices[i];
      }
      for (i = 0; i < voices.length; i++) {
        l = String(voices[i].lang || '').toLowerCase();
        if (l === altTag) return voices[i];
      }
      for (i = 0; i < voices.length; i++) {
        l = String(voices[i].lang || '').toLowerCase();
        if (l.indexOf(wantPrefix) === 0) return voices[i];
      }
    } catch (eV) {}
    return null;
  }

  function finishSpeechTurn(msgId) {
    if (memSpeakingMsgId === msgId) {
      memSpeakingMsgId = '';
      memSpeechPaused = false;
      revokeCurrentAudioUrl();
      if (memAudioEl) {
        memAudioEl.onended = null;
        memAudioEl.onerror = null;
        memAudioEl = null;
      }
      if (memVoiceChatActive) {
        memVoiceChatPhase = 'paused';
      }
      renderMainArea();
    }
  }

  function playAudioFromSource(srcUrl, isObjectUrl, msgId, onFailSilent) {
    try {
      if (memSpeakingMsgId !== msgId) {
        if (isObjectUrl) { try { URL.revokeObjectURL(srcUrl); } catch (eRv0) {} }
        return;
      }
      stopRecognitionOnly();
      if (memVoiceChatActive) memVoiceChatPhase = 'speaking';
      revokeCurrentAudioUrl();
      if (isObjectUrl) memAudioObjectUrl = srcUrl;
      var audio = memUnlockedAudio || new Audio();
      audio.onended = null;
      audio.onerror = null;
      audio.src = srcUrl;
      audio.volume = 1;
      audio.playbackRate = Number(memPrefs.voiceRate) || 1;
      memAudioEl = audio;
      audio.onended = function () {
        if (memAudioEl === audio) finishSpeechTurn(msgId);
      };
      audio.onerror = function () {
        if (memAudioEl === audio) {
          revokeCurrentAudioUrl();
          memAudioEl = null;
          onFailSilent();
        }
      };
      var playPromise = audio.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(function () {
          if (memAudioEl === audio) {
            revokeCurrentAudioUrl();
            memAudioEl = null;
            onFailSilent();
          }
        });
      }
    } catch (ePlay) {
      revokeCurrentAudioUrl();
      onFailSilent();
    }
  }

  function requestBackendTts(text, targetLang, msgId) {
    if (!hasValidMemToken()) {
      finishSpeechTurn(msgId);
      return;
    }
    var bcpLang = targetLang === 'am' ? 'am-ET' : 'en-US';
    var cleanTtsText = String(text || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/[*_#`>~]+/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 550);
    if (!cleanTtsText) {
      finishSpeechTurn(msgId);
      return;
    }
    fetchApi('/api/admin-ai/tts', {
      method: 'POST',
      headers: authHeaders(true),
      body: JSON.stringify({ text: cleanTtsText, lang: bcpLang }),
    })
      .then(function (resp) {
        if (!resp || memSpeakingMsgId !== msgId) return;
        if (!resp.ok) {
          // Silently fall back to text (never show red missing-Amharic banner)
          finishSpeechTurn(msgId);
          return;
        }
        var ct = String((resp.headers && resp.headers.get('content-type')) || '').toLowerCase();
        if (ct.indexOf('audio/') === 0 || ct.indexOf('application/octet-stream') === 0) {
          return resp.blob().then(function (blob) {
            if (!blob || blob.size < 100 || memSpeakingMsgId !== msgId) {
              finishSpeechTurn(msgId);
              return;
            }
            var objUrl = URL.createObjectURL(blob);
            playAudioFromSource(objUrl, true, msgId, function () { finishSpeechTurn(msgId); });
          });
        }
        return resp.json().then(function (data) {
          if (memSpeakingMsgId !== msgId) return;
          if (data && data.ok && data.audioBase64) {
            var dataUrl = 'data:' + (data.mimeType || 'audio/mpeg') + ';base64,' + data.audioBase64;
            playAudioFromSource(dataUrl, false, msgId, function () { finishSpeechTurn(msgId); });
            return;
          }
          finishSpeechTurn(msgId);
        });
      })
      .catch(function () {
        // Silent fallback to text on network/TTS failure
        finishSpeechTurn(msgId);
      });
  }

  function speakWithDeviceFallback(text, lang, msgId, allowBackendFallback) {
    try {
      var targetLang = lang === 'am' ? 'am' : 'en';
      // Echo prevention: ensure mic is paused before playing audio
      stopRecognitionOnly();
      if (memVoiceChatActive) memVoiceChatPhase = 'speaking';

      if (!window.speechSynthesis) {
        if (allowBackendFallback !== false && hasValidMemToken()) {
          requestBackendTts(text, targetLang, msgId);
          return;
        }
        finishSpeechTurn(msgId);
        return;
      }
      ensureVoicesChangedHook();
      window.speechSynthesis.cancel();
      var matchedVoice = pickSpeechVoice(targetLang);
      // If Amharic browser voice is unavailable, silently fall back to backend /tts -> text (NO red banner!)
      if (targetLang === 'am' && !matchedVoice) {
        if (allowBackendFallback !== false && hasValidMemToken()) {
          requestBackendTts(text, 'am', msgId);
          return;
        }
        finishSpeechTurn(msgId);
        return;
      }
      var u = new SpeechSynthesisUtterance(String(text || '').slice(0, 1200));
      u.lang = targetLang === 'am' ? 'am-ET' : 'en-US';
      if (matchedVoice) {
        u.voice = matchedVoice;
        if (matchedVoice.lang) u.lang = matchedVoice.lang;
      }
      u.rate = Number(memPrefs.voiceRate) || 1;
      u.onend = function () {
        finishSpeechTurn(msgId);
      };
      u.onerror = function () {
        if (memSpeakingMsgId !== msgId) return;
        if (allowBackendFallback !== false && hasValidMemToken()) {
          requestBackendTts(text, targetLang, msgId);
          return;
        }
        finishSpeechTurn(msgId);
      };
      window.speechSynthesis.speak(u);
    } catch (e) {
      if (allowBackendFallback !== false && hasValidMemToken()) {
        requestBackendTts(text, lang === 'am' ? 'am' : 'en', msgId);
        return;
      }
      finishSpeechTurn(msgId);
    }
  }

  function speakText(text, msgId, explicitLang) {
    if (!text) return;
    var activeId = msgId || 'preview';
    if (memSpeakingMsgId === activeId && memSpeakingMsgId) {
      stopSpeaking();
      renderMainArea();
      return;
    }
    // Echo prevention: always pause listening before speaking
    stopRecognitionOnly();
    stopSpeaking();
    memSpeakingMsgId = activeId;
    memSpeechPaused = false;
    if (memVoiceChatActive) memVoiceChatPhase = 'speaking';
    renderMainArea();

    var hasEth = /[\u1200-\u137F]/.test(String(text || ''));
    var useAm = hasEth || explicitLang === 'am' || memPrefs.voiceLang === 'am' || (explicitLang !== 'en' && detectMessageLanguage(text) === 'am');
    // Check browser am/am-ET (or en/en-US) speechSynthesis FIRST; if missing, silently fall back to backend /tts -> text
    speakWithDeviceFallback(text, useAm ? 'am' : 'en', activeId, true);
  }

  function togglePauseResumeSpeech() {
    if (memAudioEl) {
      if (memAudioEl.paused) {
        memAudioEl.play().catch(function () {});
        memSpeechPaused = false;
      } else {
        memAudioEl.pause();
        memSpeechPaused = true;
      }
      renderMainArea();
      return;
    }
    try {
      if (window.speechSynthesis) {
        if (window.speechSynthesis.paused) {
          window.speechSynthesis.resume();
          memSpeechPaused = false;
        } else {
          window.speechSynthesis.pause();
          memSpeechPaused = true;
        }
        renderMainArea();
      }
    } catch (e) {}
  }

  function startSpeechRecognitionAttempt(textareaEl, bcp47Lang, isFallback, autoSubmitOnEnd) {
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      memVoiceRecording = false;
      memVoiceStatusKind = 'error';
      memVoiceStatusText = t('micUnsupported');
      if (memVoiceChatActive) memVoiceChatPhase = 'paused';
      updateVoiceUiInPlace();
      return;
    }
    var initTarget = document.getElementById('tb-ai-composer') || textareaEl;
    var baseVal = autoSubmitOnEnd ? '' : (initTarget ? String(initTarget.value || '').trim() : '');
    var finalAccum = '';
    var lastLiveText = '';
    var hadError = false;
    var retried = false;

    try {
      var rec = new SR();
      rec.lang = bcp47Lang;
      rec.interimResults = true;
      rec.continuous = false;
      rec.maxAlternatives = 1;

      rec.onstart = function () {
        memVoiceRecording = true;
        if (memVoiceChatActive) memVoiceChatPhase = 'listening';
        if (!isFallback) {
          memVoiceStatusKind = 'recording';
          memVoiceStatusText = bcp47Lang.indexOf('en') === 0 ? t('micListeningEn') : t('micListeningAm');
        }
        updateVoiceUiInPlace();
        if (memVoiceChatActive) renderVoiceChatBarInPlace();
      };

      rec.onresult = function (ev) {
        try {
          var interim = '';
          var finals = '';
          for (var i = 0; i < ev.results.length; i++) {
            var res = ev.results[i];
            var seg = (res && res[0] && res[0].transcript) ? String(res[0].transcript) : '';
            if (res && res.isFinal) finals += seg;
            else interim += seg;
          }
          if (finals) finalAccum = finals.trim();
          var liveText = (finalAccum + ' ' + interim).trim();
          if (liveText) lastLiveText = liveText;
          var combined = (baseVal ? baseVal + ' ' : '') + liveText;
          var target = document.getElementById('tb-ai-composer') || textareaEl;
          if (target) {
            target.value = combined.trim();
            try { target.scrollTop = target.scrollHeight; } catch (eSc) {}
          }
        } catch (eR) {}
      };

      rec.onerror = function (ev) {
        var code = ev && ev.error ? String(ev.error) : '';
        if (code === 'aborted') {
          memVoiceRecording = false;
          memRecognition = null;
          if (memVoiceChatActive && memVoiceChatPhase === 'listening') memVoiceChatPhase = 'paused';
          updateVoiceUiInPlace();
          if (memVoiceChatActive) renderVoiceChatBarInPlace();
          return;
        }
        // Automatically fall back to en-US if browser lacks am-ET speech recognition
        if (code === 'language-not-supported' && bcp47Lang.indexOf('am') === 0 && !memVoiceLangRetried) {
          memVoiceLangRetried = true;
          retried = true;
          memRecognition = null;
          memVoiceStatusKind = 'info';
          memVoiceStatusText = t('micLangFallback');
          updateVoiceUiInPlace();
          try { startSpeechRecognitionAttempt(textareaEl, 'en-US', true, autoSubmitOnEnd); } catch (eFb) {}
          return;
        }
        hadError = true;
        memVoiceRecording = false;
        memRecognition = null;
        if (memVoiceChatActive) memVoiceChatPhase = 'paused';
        var msg = t('micError');
        if (code === 'not-allowed' || code === 'service-not-allowed') msg = t('micPermDenied');
        else if (code === 'no-speech') msg = t('micNoSpeech');
        else if (code === 'audio-capture') msg = t('micNoDevice');
        else if (code === 'network') msg = t('micNetwork');
        else if (code) msg = t('micError') + ' (' + code + ')';
        memVoiceStatusKind = 'error';
        memVoiceStatusText = msg;
        updateVoiceUiInPlace();
        if (memVoiceChatActive) renderVoiceChatBarInPlace();
      };

      rec.onend = function () {
        if (retried) return;
        memVoiceRecording = false;
        memRecognition = null;
        var target = document.getElementById('tb-ai-composer') || textareaEl;
        if (!hadError) {
          var spoken = String(finalAccum || lastLiveText || (target ? target.value : '')).trim();
          if (target && spoken && !autoSubmitOnEnd && !target.value.trim()) {
            target.value = ((baseVal ? baseVal + ' ' : '') + spoken).trim();
          }
          if (memVoiceStatusKind === 'recording') {
            memVoiceStatusText = '';
            memVoiceStatusKind = '';
          }
          // Hands-free Voice Chat: auto-submit immediately when speech ends (no extra Send tap!)
          if (autoSubmitOnEnd && spoken && !memSending) {
            if (target) target.value = '';
            if (memVoiceChatActive) memVoiceChatPhase = 'thinking';
            updateVoiceUiInPlace();
            renderVoiceChatBarInPlace();
            sendPrompt(spoken);
            return;
          }
          if (memVoiceChatActive && !memSending && memVoiceChatPhase === 'listening') {
            memVoiceChatPhase = 'paused';
          }
        }
        updateVoiceUiInPlace();
        if (memVoiceChatActive) renderVoiceChatBarInPlace();
      };

      memRecognition = rec;
      memVoiceRecording = true;
      if (memVoiceChatActive) memVoiceChatPhase = 'listening';
      if (!isFallback) {
        memVoiceStatusKind = 'recording';
        memVoiceStatusText = bcp47Lang.indexOf('en') === 0 ? t('micListeningEn') : t('micListeningAm');
      }
      // Call rec.start() synchronously inside the click gesture BEFORE touching layout
      rec.start();
      updateVoiceUiInPlace();
      if (memVoiceChatActive) renderVoiceChatBarInPlace();
    } catch (eStart) {
      memVoiceRecording = false;
      memRecognition = null;
      if (memVoiceChatActive) memVoiceChatPhase = 'paused';
      var detail = (eStart && eStart.name) ? (' (' + String(eStart.name) + ')') : '';
      memVoiceStatusKind = 'error';
      memVoiceStatusText = t('micError') + detail;
      updateVoiceUiInPlace();
      if (memVoiceChatActive) renderVoiceChatBarInPlace();
    }
  }

  function formatVoiceTimer(sec) {
    var s = Math.max(0, Math.floor(Number(sec) || 0));
    var mm = Math.floor(s / 60);
    var ss = s % 60;
    return (mm < 10 ? '0' : '') + mm + ':' + (ss < 10 ? '0' : '') + ss;
  }

  function pickBestRecorderMime() {
    if (typeof window.MediaRecorder !== 'function') return '';
    var candidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/mp4',
      'audio/ogg;codecs=opus',
      'audio/ogg',
    ];
    for (var i = 0; i < candidates.length; i++) {
      try {
        if (typeof window.MediaRecorder.isTypeSupported !== 'function' || window.MediaRecorder.isTypeSupported(candidates[i])) {
          return candidates[i];
        }
      } catch (eM) {}
    }
    return '';
  }

  function renderVoiceOverlay() {
    removeVoiceOverlayDom();
    if (!panelEl || !memVoiceModeOpen) return;

    var isBusy = memVoicePhase === 'processing' || memVoicePhase === 'transcribing' || memVoicePhase === 'answering';
    var ov = el('div', { id: 'tb-ai-voice-ov', className: 'tb-ai-vo-ov', role: 'dialog', 'aria-label': t('vmTitle') });

    // Top row
    var top = el('div', { className: 'tb-ai-vo-top' });
    var langBtn = el('button', {
      type: 'button',
      className: 'tb-ai-vo-lang',
      title: t('micLangTitle'),
      disabled: isBusy,
    }, voiceLangBadgeLabel(memPrefs.voiceLang));
    langBtn.onclick = function () {
      var nextVL = nextVoiceLang(memPrefs.voiceLang);
      memPrefs.voiceLang = nextVL;
      try { savePreferences({ voiceLang: nextVL }, ''); } catch (ePref) {}
      if (memVoiceModeOpen) renderVoiceOverlay();
    };
    top.appendChild(langBtn);
    top.appendChild(el('div', { className: 'tb-ai-vo-title' }, t('vmTitle')));
    var closeBtn = el('button', { type: 'button', className: 'tb-ai-icon-btn tb-sq', 'aria-label': t('close') });
    closeBtn.appendChild(svgIcon('close', 16));
    closeBtn.onclick = function () { closeVoiceModeOverlay(); };
    top.appendChild(closeBtn);
    ov.appendChild(top);

    // Center stage
    var center = el('div', { className: 'tb-ai-vo-center' });
    var editTextareaEl = null;

    if (memVoicePhase === 'review') {
      center.appendChild(el('div', { className: 'tb-ai-vo-status' }, t('vmReviewTitle')));
      center.appendChild(el('div', { className: 'tb-ai-vo-hint' }, t('vmReviewHint')));
      var editWrap = el('div', { className: 'tb-ai-vo-edit-wrap' });
      editTextareaEl = el('textarea', {
        id: 'tb-ai-vo-edit',
        className: 'tb-ai-vo-edit',
        placeholder: t('vmReviewPlaceholder'),
        rows: '4',
      });
      editTextareaEl.value = memVoiceTranscript || '';
      editTextareaEl.oninput = function () {
        memVoiceTranscript = editTextareaEl.value;
      };
      editTextareaEl.onkeydown = function (ev) {
        if (ev.key === 'Enter' && !ev.shiftKey) {
          ev.preventDefault();
          submitReviewedVoiceTranscript(editTextareaEl.value);
        }
      };
      editWrap.appendChild(editTextareaEl);
      center.appendChild(editWrap);
    } else {
      var stageCls = isBusy ? 'processing' : memVoicePhase;
      var stage = el('div', { className: 'tb-ai-vo-stage ' + stageCls });
      stage.appendChild(el('div', { className: 'tb-ai-vo-ring r2' }));
      stage.appendChild(el('div', { className: 'tb-ai-vo-ring r1' }));
      var orb = el('div', { id: 'tb-ai-vo-orb', className: 'tb-ai-vo-orb ' + stageCls });
      if (isBusy) {
        orb.appendChild(el('div', { className: 'tb-ai-vo-spinner' }));
        orb.appendChild(svgIcon('voice', 32));
      } else if (memVoicePhase === 'error') {
        orb.appendChild(svgIcon('close', 32));
      } else {
        orb.appendChild(svgIcon('voice', 36));
      }
      stage.appendChild(orb);
      center.appendChild(stage);

      var statusText = t('vmStarting');
      var hintText = t('vmListeningHint');
      if (memVoicePhase === 'recording') {
        statusText = t('vmListening');
        hintText = t('vmListeningHint');
      } else if (memVoicePhase === 'transcribing') {
        statusText = t('vmTranscribing');
        hintText = t('vmTranscribingHint');
      } else if (memVoicePhase === 'answering') {
        statusText = t('vmAnswering');
        hintText = t('vmAnsweringHint');
      } else if (memVoicePhase === 'processing') {
        statusText = t('vmProcessing');
        hintText = t('vmProcessingHint');
      } else if (memVoicePhase === 'error') {
        statusText = t('vmErrorTitle');
        hintText = memVoiceError || t('micError');
      }
      center.appendChild(el('div', { className: 'tb-ai-vo-status' }, statusText));

      if (memVoicePhase === 'recording' || memVoicePhase === 'starting') {
        center.appendChild(el('div', { id: 'tb-ai-vo-timer', className: 'tb-ai-vo-timer' }, formatVoiceTimer(memVoiceSeconds) + ' / 01:00'));
      }
      center.appendChild(el('div', { className: 'tb-ai-vo-hint' + (memVoicePhase === 'error' ? ' error' : '') }, hintText));
    }
    ov.appendChild(center);

    // Bottom thumb-friendly action bar
    var actions = el('div', { className: 'tb-ai-vo-actions' });
    if (memVoicePhase === 'review') {
      var againBtn = el('button', { type: 'button', className: 'tb-ai-vo-btn cancel' });
      againBtn.appendChild(svgIcon('voice', 15));
      againBtn.appendChild(el('span', null, t('vmRecordAgain')));
      againBtn.onclick = function () { startGeminiVoiceMode(); };
      actions.appendChild(againBtn);

      var revCancelBtn = el('button', { type: 'button', className: 'tb-ai-vo-btn cancel' }, t('cancel'));
      revCancelBtn.onclick = function () { closeVoiceModeOverlay(); };
      actions.appendChild(revCancelBtn);

      var revSendBtn = el('button', { type: 'button', className: 'tb-ai-vo-btn send' });
      revSendBtn.appendChild(svgIcon('send', 16));
      revSendBtn.appendChild(el('span', null, t('vmSendQuestion')));
      revSendBtn.onclick = function () {
        var finalTxt = editTextareaEl ? editTextareaEl.value : memVoiceTranscript;
        submitReviewedVoiceTranscript(finalTxt);
      };
      actions.appendChild(revSendBtn);
    } else if (memVoicePhase === 'error') {
      var typeBtn = el('button', { type: 'button', className: 'tb-ai-vo-btn cancel' }, t('vmTypeInstead'));
      typeBtn.onclick = function () {
        closeVoiceModeOverlay();
        setTimeout(function () {
          var c = document.getElementById('tb-ai-composer');
          if (c && typeof c.focus === 'function') c.focus();
        }, 50);
      };
      actions.appendChild(typeBtn);

      var retryBtn = el('button', { type: 'button', className: 'tb-ai-vo-btn send' });
      retryBtn.appendChild(svgIcon('voice', 17));
      retryBtn.appendChild(el('span', null, t('vmTryAgain')));
      retryBtn.onclick = function () { startGeminiVoiceMode(); };
      actions.appendChild(retryBtn);

      var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (SR && memVoiceError.indexOf('iframe') === -1 && memVoiceError.indexOf('preview') === -1) {
        var fbBtn = el('button', { type: 'button', className: 'tb-ai-mini-btn', style: 'padding:8px 12px;' }, t('vmFallbackDictation'));
        fbBtn.onclick = function () {
          closeVoiceModeOverlay();
          memVoiceLangRetried = false;
          var targetEl = document.getElementById('tb-ai-composer');
          startSpeechRecognitionAttempt(targetEl, memPrefs.voiceLang === 'en' ? 'en-US' : 'am-ET', false);
        };
        actions.appendChild(fbBtn);
      }
    } else if (isBusy) {
      var procCancel = el('button', { type: 'button', className: 'tb-ai-vo-btn cancel' }, t('cancel'));
      procCancel.onclick = function () { closeVoiceModeOverlay(); };
      actions.appendChild(procCancel);
    } else {
      var cancelBtn = el('button', { type: 'button', className: 'tb-ai-vo-btn cancel' });
      cancelBtn.appendChild(svgIcon('close', 16));
      cancelBtn.appendChild(el('span', null, t('cancel')));
      cancelBtn.onclick = function () { closeVoiceModeOverlay(); };
      actions.appendChild(cancelBtn);

      var sendBtn = el('button', {
        type: 'button',
        className: 'tb-ai-vo-btn send',
        disabled: memVoicePhase !== 'recording',
      });
      sendBtn.appendChild(svgIcon('check', 16));
      sendBtn.appendChild(el('span', null, t('vmSendBtn')));
      sendBtn.onclick = function () { finishAndSendVoiceRecording(); };
      actions.appendChild(sendBtn);
    }
    ov.appendChild(actions);
    panelEl.appendChild(ov);

    if (editTextareaEl) {
      setTimeout(function () {
        try {
          editTextareaEl.focus();
          var endPos = editTextareaEl.value.length;
          if (typeof editTextareaEl.setSelectionRange === 'function') {
            editTextareaEl.setSelectionRange(endPos, endPos);
          }
        } catch (eF) {}
      }, 60);
    }
  }

  function startAudioLevelMeter(stream) {
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      var ctx = new AC();
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        ctx.resume().catch(function () {});
      }
      var src = ctx.createMediaStreamSource(stream);
      var analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      src.connect(analyser);
      memVoiceAudioCtx = ctx;
      memVoiceAnalyser = analyser;
      var data = new Uint8Array(analyser.frequencyBinCount);
      var tick = function () {
        if (!memVoiceModeOpen || memVoicePhase !== 'recording' || !memVoiceAnalyser) return;
        try {
          memVoiceAnalyser.getByteFrequencyData(data);
          var sum = 0;
          for (var i = 0; i < data.length; i++) sum += data[i];
          var avg = data.length ? sum / data.length : 0;
          var scale = 1 + Math.min(0.24, (avg / 255) * 0.42);
          var orbEl = document.getElementById('tb-ai-vo-orb');
          if (orbEl) orbEl.style.transform = 'scale(' + scale.toFixed(3) + ')';
        } catch (eLv) {}
        memVoiceRaf = requestAnimationFrame(tick);
      };
      memVoiceRaf = requestAnimationFrame(tick);
    } catch (eAc) {}
  }

  function applyVoiceChatReply(res, fallbackTranscript) {
    var transcript = String((res.data && res.data.transcript) || fallbackTranscript || '').trim() || '[Voice message]';
    var replyText = String(res.data.reply || '').trim();
    var nowIso = new Date().toISOString();
    if (res.data.conversation) {
      memConversationId = res.data.conversation.id || memConversationId;
      memConversationTitle = res.data.conversation.title || memConversationTitle;
    }
    var uId = res.data.userMessageId || ('msg_u_' + Date.now());
    var aId = res.data.assistantMessageId || ('msg_a_' + Date.now());
    var replyLang = res.data.language || (memPrefs.voiceLang === 'am' ? 'am' : detectMessageLanguage(replyText));
    memHistory.push(
      { id: uId, role: 'user', text: transcript, timestamp: nowIso },
      { id: aId, role: 'assistant', text: replyText, timestamp: nowIso, language: replyLang, dataAccess: res.data.dataAccess || null }
    );
    if (memHistory.length > 60) memHistory = memHistory.slice(-60);
    if (res.data.storageMode === 'device') memStorageMode = 'device';
    if (memStorageMode === 'device') {
      var savedLocal = localUpsertConversation(memConversationId, memConversationTitle || transcript, replyLang || memPrefs.language, memHistory);
      memConversationId = savedLocal.id;
      memConversationTitle = savedLocal.title;
    }
    closeVoiceModeOverlay();
    memView = 'chat';
    renderAppShell();
    loadConversations('');
    if (memPrefs.voiceOutputEnabled || memVoiceChatActive) {
      speakText(replyText, aId, replyLang);
    }
  }

  function submitReviewedVoiceTranscript(rawText) {
    var spokenText = String(rawText || '').trim();
    if (!spokenText) return;
    memVoiceSeq += 1;
    var runSeq = memVoiceSeq;
    memVoiceCancelled = false;
    memVoiceTranscript = spokenText;
    memVoicePhase = 'answering';
    renderVoiceOverlay();

    var detectedLang = detectMessageLanguage(spokenText);
    var meta = getClientMeta();
    var waitReady = (meta && typeof meta.waitForSyncReady === 'function' && !(meta.totalTables > 0))
      ? meta.waitForSyncReady(600).catch(function () { return null; })
      : Promise.resolve(null);

    waitReady.then(function () {
      if (runSeq !== memVoiceSeq || memVoiceCancelled) return null;
      var built = buildSnapshotAndDiagnostics(spokenText);
      return fetchApi('/api/admin-ai/chat', {
        method: 'POST',
        headers: authHeaders(true),
        body: JSON.stringify({
          message: spokenText,
          scope: 'all',
          language: detectedLang,
          voiceLang: memPrefs.voiceLang,
          conversationId: memConversationId || undefined,
          context: built.snap,
          appDiagnostics: built.diag,
          history: memHistory.slice(-8).map(function (m) {
            return { role: m.role, text: m.text };
          }),
        }),
      });
    })
      .then(function (chatResp) {
        if (!chatResp || runSeq !== memVoiceSeq || memVoiceCancelled) return null;
        return parseJsonResponse(chatResp);
      })
      .then(function (res) {
        if (!res || runSeq !== memVoiceSeq || memVoiceCancelled) return;
        if (handleUnauthorized(res.status, res.data && res.data.error)) {
          closeVoiceModeOverlay();
          return;
        }
        if (!res.ok || !res.data || !res.data.ok || !res.data.reply) {
          memVoicePhase = 'error';
          memVoiceError = (res.data && (res.data.error || res.data.message)) || ('AI server returned HTTP ' + res.status + '.');
          renderVoiceOverlay();
          return;
        }
        applyVoiceChatReply(res, spokenText);
      })
      .catch(function (err) {
        if (runSeq !== memVoiceSeq || memVoiceCancelled) return;
        var detail = (err && err.message) ? (' (' + scrubAiClientDiag(err.message, 80) + ')') : '';
        memVoicePhase = 'error';
        memVoiceError = t('netErr') + detail;
        renderVoiceOverlay();
      });
  }

  function sendRecordedVoiceBlob(blob, rawMime, runSeq) {
    if (runSeq !== memVoiceSeq || memVoiceCancelled) return;
    if (!blob || blob.size < 450) {
      memVoicePhase = 'error';
      memVoiceError = t('vmTooShort');
      renderVoiceOverlay();
      return;
    }
    var reader = new FileReader();
    reader.onerror = function () {
      if (runSeq !== memVoiceSeq) return;
      memVoicePhase = 'error';
      memVoiceError = t('micError');
      renderVoiceOverlay();
    };
    reader.onloadend = function () {
      if (runSeq !== memVoiceSeq || memVoiceCancelled) return;
      var dataUrl = String(reader.result || '');
      var idx = dataUrl.indexOf(';base64,');
      var audioBase64 = idx > 0 ? dataUrl.slice(idx + 8) : '';
      if (!audioBase64 || audioBase64.length < 120) {
        memVoicePhase = 'error';
        memVoiceError = t('vmTooShort');
        renderVoiceOverlay();
        return;
      }
      var cleanMime = String(rawMime || blob.type || 'audio/webm').split(';')[0].trim().toLowerCase() || 'audio/webm';
      // Step 1: Transcribe audio first so the user can review & edit before sending to AI!
      fetchApi('/api/admin-ai/voice-chat', {
        method: 'POST',
        headers: authHeaders(true),
        body: JSON.stringify({
          audioBase64: audioBase64,
          mimeType: cleanMime,
          transcribeOnly: true,
          scope: 'all',
          voiceLang: memPrefs.voiceLang,
          language: memPrefs.voiceLang === 'auto' ? memPrefs.language : memPrefs.voiceLang,
        }),
      })
        .then(function (resp) {
          if (!resp || runSeq !== memVoiceSeq || memVoiceCancelled) return null;
          return parseJsonResponse(resp);
        })
        .then(function (trRes) {
          if (!trRes || runSeq !== memVoiceSeq || memVoiceCancelled) return;
          if (handleUnauthorized(trRes.status, trRes.data && trRes.data.error)) {
            closeVoiceModeOverlay();
            return;
          }
          if (trRes.status === 404 && memBackendMode === 'supabase-edge') {
            memVoicePhase = 'error';
            memVoiceError = t('vmEndpointMissing');
            renderVoiceOverlay();
            return;
          }
          // Backward compatibility: if an older backend ignored transcribeOnly and already returned reply
          if (trRes.ok && trRes.data && trRes.data.ok && trRes.data.reply) {
            applyVoiceChatReply(trRes, trRes.data.transcript || '');
            return;
          }
          if (!trRes.ok || !trRes.data || !trRes.data.ok || !trRes.data.transcript) {
            memVoicePhase = 'error';
            memVoiceError = (trRes.data && (trRes.data.error || trRes.data.message)) || ('AI server returned HTTP ' + trRes.status + '.');
            renderVoiceOverlay();
            return;
          }
          memVoiceTranscript = String(trRes.data.transcript || '').trim();
          memVoiceDetectedLang = trRes.data.language || detectMessageLanguage(memVoiceTranscript);
          memVoicePhase = 'review';
          renderVoiceOverlay();
        })
        .catch(function (err) {
          if (runSeq !== memVoiceSeq || memVoiceCancelled) return;
          var detail = (err && err.message) ? (' (' + scrubAiClientDiag(err.message, 80) + ')') : '';
          memVoicePhase = 'error';
          memVoiceError = t('netErr') + detail;
          renderVoiceOverlay();
        });
    };
    reader.readAsDataURL(blob);
  }

  function finishAndSendVoiceRecording() {
    if (!memMediaRecorder || memVoicePhase !== 'recording') return;
    var elapsedMs = Date.now() - memVoiceStartMs;
    if (elapsedMs < 450) {
      closeVoiceModeOverlay();
      memVoiceModeOpen = true;
      memVoicePhase = 'error';
      memVoiceError = t('vmTooShort');
      renderVoiceOverlay();
      return;
    }
    var runSeq = memVoiceSeq;
    var rec = memMediaRecorder;
    memVoicePhase = 'transcribing';
    memVoiceRecording = false;
    memVoiceCancelled = false;
    if (memVoiceTimer) {
      clearInterval(memVoiceTimer);
      memVoiceTimer = null;
    }
    if (memVoiceRaf) {
      try { cancelAnimationFrame(memVoiceRaf); } catch (eR) {}
      memVoiceRaf = 0;
    }
    renderVoiceOverlay();
    updateVoiceUiInPlace();

    var sent = false;
    var dispatchBlob = function () {
      if (sent || runSeq !== memVoiceSeq || memVoiceCancelled) return;
      sent = true;
      var mime = memRecordedMime || (rec && rec.mimeType) || 'audio/webm';
      var blob = new Blob(memAudioChunks, { type: mime });
      memAudioChunks = [];
      memMediaRecorder = null;
      cleanupMediaResources();
      sendRecordedVoiceBlob(blob, mime, runSeq);
    };

    try {
      rec.onstop = dispatchBlob;
      if (rec.state !== 'inactive') {
        rec.stop();
        setTimeout(dispatchBlob, 1200);
      } else {
        dispatchBlob();
      }
    } catch (eStop) {
      dispatchBlob();
    }
  }

  function startGeminiVoiceMode() {
    if (!memPrefs.voiceInputEnabled) return;
    unlockHtml5Audio();
    if (typeof checkAdminFn === 'function' && !checkAdminFn()) {
      clearMemSession(true);
      safeClose();
      return;
    }
    if (!hasValidMemToken()) {
      clearMemSession(false);
      renderLockedView(t('sessionExpired'));
      return;
    }
    stopSpeaking();
    closeVoiceModeOverlay();

    var hasMediaRec = Boolean(
      typeof window.MediaRecorder === 'function' &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === 'function'
    );
    if (!hasMediaRec) {
      var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (SR) {
        memVoiceLangRetried = false;
        startSpeechRecognitionAttempt(document.getElementById('tb-ai-composer'), memPrefs.voiceLang === 'en' ? 'en-US' : 'am-ET', false);
        return;
      }
      memVoiceModeOpen = true;
      memVoicePhase = 'error';
      memVoiceError = t('micUnsupported');
      renderVoiceOverlay();
      return;
    }

    memVoiceSeq += 1;
    var runSeq = memVoiceSeq;
    memVoiceCancelled = false;
    memVoiceModeOpen = true;
    memVoicePhase = 'starting';
    memVoiceError = '';
    memVoiceSeconds = 0;
    memAudioChunks = [];
    memRecordedMime = '';
    renderVoiceOverlay();

    navigator.mediaDevices.getUserMedia({ audio: true })
      .then(function (stream) {
        if (runSeq !== memVoiceSeq || memVoiceCancelled || !memVoiceModeOpen) {
          try {
            var trs = stream.getTracks();
            for (var ti = 0; ti < trs.length; ti++) trs[ti].stop();
          } catch (eTr) {}
          return;
        }
        memMediaStream = stream;
        var chosenMime = pickBestRecorderMime();
        var recOpts = chosenMime ? { mimeType: chosenMime } : undefined;
        var rec;
        try {
          rec = recOpts ? new window.MediaRecorder(stream, recOpts) : new window.MediaRecorder(stream);
        } catch (eOpt) {
          rec = new window.MediaRecorder(stream);
        }
        memMediaRecorder = rec;
        memRecordedMime = rec.mimeType || chosenMime || 'audio/webm';
        rec.ondataavailable = function (ev) {
          if (ev && ev.data && ev.data.size > 0) memAudioChunks.push(ev.data);
        };
        rec.onerror = function () {
          if (runSeq !== memVoiceSeq || memVoiceCancelled) return;
          cleanupMediaResources();
          memMediaRecorder = null;
          memVoiceRecording = false;
          memVoicePhase = 'error';
          memVoiceError = t('micError');
          renderVoiceOverlay();
          updateVoiceUiInPlace();
        };
        rec.start(250);
        memVoiceStartMs = Date.now();
        memVoiceRecording = true;
        memVoicePhase = 'recording';
        renderVoiceOverlay();
        updateVoiceUiInPlace();
        startAudioLevelMeter(stream);

        memVoiceTimer = setInterval(function () {
          if (runSeq !== memVoiceSeq || memVoicePhase !== 'recording') return;
          memVoiceSeconds = Math.floor((Date.now() - memVoiceStartMs) / 1000);
          var tmEl = document.getElementById('tb-ai-vo-timer');
          if (tmEl) tmEl.textContent = formatVoiceTimer(memVoiceSeconds) + ' / 01:00';
          if (memVoiceSeconds >= 60) {
            finishAndSendVoiceRecording();
          }
        }, 250);
      })
      .catch(function (err) {
        if (runSeq !== memVoiceSeq || memVoiceCancelled) return;
        cleanupMediaResources();
        memVoiceRecording = false;
        memVoicePhase = 'error';
        var errName = (err && err.name) ? String(err.name) : '';
        var inIframe = false;
        try { inIframe = window.self !== window.top; } catch (eIf) { inIframe = true; }
        if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError' || errName === 'SecurityError') {
          memVoiceError = inIframe ? t('vmIframeBlocked') : t('micPermDenied');
        } else if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
          memVoiceError = t('micNoDevice');
        } else {
          memVoiceError = t('micError') + (errName ? ' (' + errName + ')' : '');
        }
        renderVoiceOverlay();
        updateVoiceUiInPlace();
      });
  }

  function renderVoiceChatBarInPlace() {
    try {
      var vcBar = document.getElementById('tb-ai-vc-bar');
      var vcBtn = document.getElementById('tb-ai-vc-btn');
      if (vcBtn) {
        vcBtn.className = 'tb-ai-vc-btn' + (memVoiceChatActive ? ' active' : '');
        vcBtn.setAttribute('aria-pressed', memVoiceChatActive ? 'true' : 'false');
        var lbl = vcBtn.querySelector('span');
        if (lbl) lbl.textContent = memVoiceChatActive ? t('vcStopToggle') : t('vcToggle');
      }
      if (!vcBar) return;
      while (vcBar.firstChild) vcBar.removeChild(vcBar.firstChild);
      if (!memVoiceChatActive) {
        vcBar.style.display = 'none';
        vcBar.className = 'tb-ai-vc-bar';
        return;
      }
      vcBar.style.display = 'flex';
      var ph = memVoiceChatPhase || 'paused';
      vcBar.className = 'tb-ai-vc-bar ' + ph;
      var left = el('span', { style: 'display:inline-flex;align-items:center;gap:7px;' });
      left.appendChild(el('span', { className: 'tb-ai-vc-dot' + ((ph === 'listening' || ph === 'thinking' || ph === 'speaking') ? ' pulse' : '') }));
      var txt = t('vcPaused');
      if (ph === 'listening') txt = t('vcListening');
      else if (ph === 'thinking') txt = t('vcThinking');
      else if (ph === 'speaking') txt = t('vcSpeaking');
      left.appendChild(el('span', null, txt));
      vcBar.appendChild(left);

      var ctrls = el('span', { style: 'display:inline-flex;align-items:center;gap:6px;' });
      if (ph === 'paused' || ph === 'speaking') {
        var resumeBtn = el('button', { type: 'button', className: 'tb-ai-mini-btn active' });
        resumeBtn.appendChild(svgIcon('voice', 12));
        resumeBtn.appendChild(el('span', null, t('vcResumeBtn')));
        resumeBtn.onclick = function (ev) {
          try { ev.preventDefault(); } catch (eP) {}
          unlockHtml5Audio();
          stopSpeaking();
          startHandsFreeVoiceTurn(document.getElementById('tb-ai-composer'));
        };
        ctrls.appendChild(resumeBtn);
      }
      var stopVcBtn = el('button', { type: 'button', className: 'tb-ai-mini-btn' });
      stopVcBtn.appendChild(svgIcon('stop', 12));
      stopVcBtn.appendChild(el('span', null, t('vcStopBtn')));
      stopVcBtn.onclick = function () {
        memVoiceChatActive = false;
        memVoiceChatPhase = 'idle';
        stopSpeaking();
        stopRecognitionOnly();
        renderVoiceChatBarInPlace();
        updateVoiceUiInPlace();
      };
      ctrls.appendChild(stopVcBtn);
      vcBar.appendChild(ctrls);
    } catch (eVc) {}
  }

  function startHandsFreeVoiceTurn(textareaEl) {
    if (!memPrefs.voiceInputEnabled) return;
    if (typeof checkAdminFn === 'function' && !checkAdminFn()) {
      clearMemSession(true);
      safeClose();
      return;
    }
    if (!hasValidMemToken()) {
      clearMemSession(false);
      renderLockedView(t('sessionExpired'));
      return;
    }
    unlockHtml5Audio();
    stopSpeaking();
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SR) {
      memVoiceLangRetried = false;
      var targetBcp = memPrefs.voiceLang === 'en' ? 'en-US' : 'am-ET';
      startSpeechRecognitionAttempt(textareaEl, targetBcp, false, true);
      return;
    }
    startGeminiVoiceMode();
  }

  function toggleVoiceChatMode(textareaEl) {
    unlockHtml5Audio();
    if (memVoiceChatActive) {
      memVoiceChatActive = false;
      memVoiceChatPhase = 'idle';
      stopSpeaking();
      stopRecognitionOnly();
      renderVoiceChatBarInPlace();
      updateVoiceUiInPlace();
      return;
    }
    memVoiceChatActive = true;
    memVoiceChatPhase = 'listening';
    renderVoiceChatBarInPlace();
    startHandsFreeVoiceTurn(textareaEl);
  }

  function toggleVoiceInput(textareaEl) {
    if (!memPrefs.voiceInputEnabled) return;
    unlockHtml5Audio();
    if (memVoiceModeOpen) {
      closeVoiceModeOverlay();
      return;
    }
    if (memVoiceRecording) {
      stopRecording(true);
      return;
    }
    // If Voice Chat hands-free mode is ON, use direct SpeechRecognition with auto-submit
    if (memVoiceChatActive) {
      startHandsFreeVoiceTurn(textareaEl);
      return;
    }
    // Prefer direct mic SpeechRecognition when available for fast one-tap auto-submit voice input
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SR) {
      stopSpeaking();
      memVoiceLangRetried = false;
      var bcp = memPrefs.voiceLang === 'en' ? 'en-US' : 'am-ET';
      startSpeechRecognitionAttempt(textareaEl, bcp, false, true);
      return;
    }
    // Fallback to Gemini-style Voice Mode recorder overlay
    startGeminiVoiceMode();
  }

  function renderConnectingView(errText) {
    if (!panelEl) return;
    while (panelEl.firstChild) panelEl.removeChild(panelEl.firstChild);

    var hdr = el('div', { className: 'tb-ai-hdr' });
    var titleWrap = el('div', { className: 'tb-ai-title-wrap' });
    titleWrap.appendChild(el('div', { className: 'tb-ai-title' }, t('appTitle')));
    titleWrap.appendChild(el('div', { className: 'tb-ai-sub' }, t('appSub')));
    hdr.appendChild(titleWrap);
    var closeBtn = el('button', { type: 'button', className: 'tb-ai-icon-btn', 'aria-label': t('close') });
    closeBtn.appendChild(svgIcon('close', 16));
    closeBtn.appendChild(el('span', null, t('close')));
    closeBtn.onclick = safeClose;
    hdr.appendChild(closeBtn);
    panelEl.appendChild(hdr);

    var gate = el('div', { className: 'tb-ai-gate' });
    if (errText) {
      gate.appendChild(el('div', { className: 'tb-ai-card-title' }, t('backendUnreachable')));
      gate.appendChild(el('div', { className: 'tb-ai-err' }, errText));
      var baseShown = getApiBase();
      if (baseShown) {
        gate.appendChild(el('div', { style: 'font-size:11.5px;color:#64748B;word-break:break-all;' }, baseShown));
      }
      var btnRow = el('div', { className: 'tb-ai-btn-row' });
      var rBtn = el('button', { type: 'button', className: 'tb-ai-send' }, t('retry'));
      rBtn.onclick = function () { open(getSnapshotFn, checkAdminFn, getMetaFn); };
      btnRow.appendChild(rBtn);
      var pinFallback = el('button', { type: 'button', className: 'tb-ai-sec-btn' }, t('adminUnlockReportsBtn'));
      pinFallback.onclick = function () { renderLockedView(); };
      btnRow.appendChild(pinFallback);
      gate.appendChild(btnRow);
    } else {
      gate.appendChild(el('div', { className: 'tb-ai-card-title' }, t('connectingTitle')));
      gate.appendChild(el('div', { className: 'tb-ai-gate-desc' }, t('connectingDesc')));
    }
    gate.appendChild(el('div', { style: 'font-size:11.5px;color:#64748B;margin-top:4px;' }, t('tableBotSafe')));
    panelEl.appendChild(gate);
  }

  // ---- Render Locked PIN Gate (Optional Admin Elevation / Fallback only) ----
  function renderLockedView(errorMsg) {
    if (!panelEl) return;
    while (panelEl.firstChild) panelEl.removeChild(panelEl.firstChild);

    var hdr = el('div', { className: 'tb-ai-hdr' });
    var titleWrap = el('div', { className: 'tb-ai-title-wrap' });
    titleWrap.appendChild(el('div', { className: 'tb-ai-title' }, t('lockedTitle')));
    titleWrap.appendChild(el('div', { className: 'tb-ai-sub' }, t('lockedSub')));
    hdr.appendChild(titleWrap);
    var closeBtn = el('button', { type: 'button', className: 'tb-ai-icon-btn', 'aria-label': t('close') });
    closeBtn.appendChild(svgIcon('close', 16));
    closeBtn.appendChild(el('span', null, t('close')));
    closeBtn.onclick = safeClose;
    hdr.appendChild(closeBtn);
    panelEl.appendChild(hdr);

    var gate = el('div', { className: 'tb-ai-gate' });
    var hasPasscodeOption = memAuthMode === 'cyber_pin_or_passcode';
    gate.appendChild(el('div', { className: 'tb-ai-gate-desc' }, hasPasscodeOption ? t('pinDescBoth') : t('pinDescCyber')));

    if (errorMsg) gate.appendChild(el('div', { className: 'tb-ai-err' }, errorMsg));

    gate.appendChild(el('label', { className: 'tb-ai-gate-lbl', for: 'tb-ai-pin-inp' }, hasPasscodeOption ? t('pinLblBoth') : t('pinLblCyber')));

    var inp = el('input', {
      id: 'tb-ai-pin-inp',
      type: 'password',
      className: 'tb-ai-gate-inp',
      placeholder: t('pinPlaceholder'),
      autocomplete: 'off',
    });
    gate.appendChild(inp);

    var unlockBtn = el('button', { type: 'button', className: 'tb-ai-send' }, t('verifyBtn'));
    var doUnlock = function () {
      var code = String(inp.value || '').trim();
      if (!code) {
        renderLockedView(t('pinRequired'));
        return;
      }
      unlockBtn.disabled = true;
      unlockBtn.textContent = t('verifyingBtn');
      var meta = getClientMeta();
      if (memBackendMode === 'supabase-edge') {
        fetchApi('/api/admin-ai/admin-pin-check', {
          method: 'POST',
          headers: authHeaders(true),
          body: JSON.stringify({ passcode: code }),
        })
          .then(parseJsonResponse)
          .then(function (res) {
            if (!res.data || !res.data.ok || !res.data.adminToken) {
              renderLockedView((res.data && res.data.error) || 'Verification failed.');
              return;
            }
            memAdminToken = res.data.adminToken;
            memIsAdmin = true;
            memView = 'reports';
            renderAppShell();
            loadDailyReports(memReportDays);
          })
          .catch(function () {
            renderLockedView(t('netErr'));
          });
        return;
      }
      fetchApi('/api/admin-ai/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: code, userEmail: meta.userEmail || '' }),
      })
        .then(parseJsonResponse)
        .then(function (res) {
          if (!res.data || !res.data.ok || !res.data.token) {
            renderLockedView((res.data && res.data.error) || 'Verification failed.');
            return;
          }
          memToken = res.data.token;
          memExpiresAt = Number(res.data.expiresAt) || (Date.now() + 3600000);
          memIsAdmin = res.data.isAdmin !== false;
          memOwnerLabel = res.data.ownerLabel || '';
          memAiConfigured = res.data.aiConfigured !== false;
          if (res.data.preferences) {
            var p = res.data.preferences;
            memPrefs.language = p.language === 'am' ? 'am' : 'en';
            memPrefs.voiceInputEnabled = p.voiceInputEnabled !== false;
            memPrefs.voiceOutputEnabled = Boolean(p.voiceOutputEnabled);
            memPrefs.voiceLang = normalizeVoiceLang(p.voiceLang);
            memPrefs.voiceRate = Number(p.voiceRate) || 1;
            saveCachedLang(memPrefs.language);
          }
          memMenuOpen = isDesktopLayout();
          memView = 'chat';
          renderAppShell();
          loadConversations('', function () { if (memView === 'history') renderMainArea(); });
          loadBookmarks('', function () { if (memView === 'chat' || memView === 'saved') renderMainArea(); });
        })
        .catch(function () {
          renderLockedView(t('netErr'));
        });
    };
    unlockBtn.onclick = doUnlock;
    inp.onkeydown = function (ev) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        doUnlock();
      }
    };
    gate.appendChild(unlockBtn);
    gate.appendChild(el('div', { style: 'font-size:11.5px;color:#64748B;margin-top:4px;' }, t('tableBotSafe')));
    panelEl.appendChild(gate);
    setTimeout(function () { try { inp.focus(); } catch (e) {} }, 40);
  }

  // ---- Menu Selection & Drawer Control ----
  function toggleMenu(forceState) {
    memMenuOpen = typeof forceState === 'boolean' ? forceState : !memMenuOpen;
    if (drawerEl) {
      drawerEl.className = 'tb-ai-drawer' + (memMenuOpen ? ' open' : '');
    }
    if (drawerShadeEl) {
      drawerShadeEl.className = 'tb-ai-drawer-shade' + (memMenuOpen && !isDesktopLayout() ? ' open' : '');
    }
  }

  function selectMenuItem(id) {
    if (!isDesktopLayout()) toggleMenu(false);

    if (id === 'new') {
      stopSpeaking();
      saveCurrentConversationIfNeeded(function () {
        var hadMsgs = memHistory.length > 0;
        memConversationId = '';
        memConversationTitle = '';
        memHistory = [];
        memView = 'chat';
        renderAppShell(hadMsgs ? t('newChatSaved') : '');
        loadConversations('');
      });
      return;
    }
    if (id === 'history') {
      memView = 'history';
      renderAppShell();
      loadConversations('', function () { if (memView === 'history') renderMainArea(); });
      return;
    }
    if (id === 'search') {
      memView = 'search';
      renderAppShell();
      return;
    }
    if (id === 'saved') {
      memView = 'saved';
      renderAppShell();
      loadBookmarks(memBookmarkSearch, function () { if (memView === 'saved') renderMainArea(); });
      return;
    }
    if (id === 'reports') {
      memView = 'reports';
      renderAppShell();
      loadDailyReports(memReportDays);
      return;
    }
    if (id === 'voice') {
      memView = 'voice';
      renderAppShell();
      return;
    }
    if (id === 'language') {
      memView = 'language';
      renderAppShell();
      return;
    }
    if (id === 'delete_chat') {
      if (!memConversationId && memHistory.length === 0) {
        renderAppShell(t('delNoActive'));
        return;
      }
      memConfirmState = {
        kind: 'single',
        id: memConversationId,
        title: memConversationTitle || '',
      };
      renderConfirmModal();
      return;
    }
    if (id === 'delete_all') {
      memConfirmState = { kind: 'all', clearBookmarks: false };
      renderConfirmModal();
    }
  }

  function buildDrawerContent() {
    if (!drawerEl) return;
    while (drawerEl.firstChild) drawerEl.removeChild(drawerEl.firstChild);

    var dHdr = el('div', { className: 'tb-ai-drawer-hdr' });
    dHdr.appendChild(el('div', { className: 'tb-ai-drawer-lbl' }, t('menuTitle')));
    var dClose = el('button', { type: 'button', className: 'tb-ai-icon-btn tb-sq', 'aria-label': t('menuClose'), style: 'width:32px;min-height:32px;' });
    dClose.appendChild(svgIcon('close', 16));
    dClose.onclick = function () { toggleMenu(false); };
    dHdr.appendChild(dClose);
    drawerEl.appendChild(dHdr);

    var nav = el('nav', { className: 'tb-ai-nav', 'aria-label': 'AI Assistant Menu' });
    var items = [
      { id: 'new', icon: 'plus', label: t('mNewChat'), active: false },
      { id: 'history', icon: 'history', label: t('mHistory'), active: memView === 'history' },
      { id: 'search', icon: 'search', label: t('mSearch'), active: memView === 'search' },
      { id: 'saved', icon: 'bookmark', label: t('mSaved'), active: memView === 'saved' },
      { id: 'sep1', sep: true },
      { id: 'reports', icon: 'report', label: t('mReports'), active: memView === 'reports' },
      { id: 'voice', icon: 'voice', label: t('mVoice'), active: memView === 'voice' },
      { id: 'language', icon: 'globe', label: t('mLanguage'), active: memView === 'language' },
      { id: 'sep2', sep: true },
      { id: 'delete_chat', icon: 'trash', label: t('mDeleteChat'), danger: true },
      { id: 'delete_all', icon: 'trash', label: t('mDeleteAll'), danger: true },
    ];

    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (it.sep) {
        nav.appendChild(el('div', { className: 'tb-ai-nav-sep' }));
        continue;
      }
      (function (item) {
        var cls = 'tb-ai-nav-item' + (item.active ? ' active' : '') + (item.danger ? ' danger' : '');
        var btn = el('button', { type: 'button', className: cls });
        btn.appendChild(svgIcon(item.icon, 18));
        btn.appendChild(el('span', null, item.label));
        btn.onclick = function () { selectMenuItem(item.id); };
        nav.appendChild(btn);
      })(it);
    }

    drawerEl.appendChild(nav);
    var foot = el('div', { className: 'tb-ai-nav-foot' });
    foot.appendChild(el('div', { style: 'font-weight:600;color:#334155;' }, memOwnerLabel || 'Admin'));
    foot.appendChild(el('div', null, t('tableBotSafe')));
    drawerEl.appendChild(foot);
  }

  // ---- Main Shell ----
  function renderAppShell(toastMsg) {
    if (!panelEl) return;
    while (panelEl.firstChild) panelEl.removeChild(panelEl.firstChild);

    // Header
    var hdr = el('div', { className: 'tb-ai-hdr' });
    var hLeft = el('div', { className: 'tb-ai-hdr-left' });
    var menuBtn = el('button', { type: 'button', className: 'tb-ai-icon-btn tb-sq', 'aria-label': t('menuOpen') });
    menuBtn.appendChild(svgIcon('menu', 20));
    menuBtn.onclick = function () { toggleMenu(); };
    hLeft.appendChild(menuBtn);

    var titleWrap = el('div', { className: 'tb-ai-title-wrap' });
    titleWrap.appendChild(el('div', { className: 'tb-ai-title' }, t('appTitle')));
    titleWrap.appendChild(el('div', { className: 'tb-ai-sub' }, memConversationTitle && memView === 'chat' ? memConversationTitle : t('appSub')));
    hLeft.appendChild(titleWrap);
    hdr.appendChild(hLeft);

    var hBtns = el('div', { className: 'tb-ai-hdr-btns' });
    if (memView !== 'chat') {
      var backChat = el('button', { type: 'button', className: 'tb-ai-icon-btn' });
      backChat.appendChild(svgIcon('chat', 15));
      backChat.appendChild(el('span', null, 'Chat'));
      backChat.onclick = function () { memView = 'chat'; renderAppShell(); };
      hBtns.appendChild(backChat);
    }
    var lockBtn = el('button', { type: 'button', className: 'tb-ai-icon-btn tb-sq', title: t('lock'), 'aria-label': t('lock') });
    lockBtn.appendChild(svgIcon('lock', 16));
    lockBtn.onclick = function () { clearMemSession(true); renderLockedView(); };
    hBtns.appendChild(lockBtn);
    var closeBtn = el('button', { type: 'button', className: 'tb-ai-icon-btn tb-sq', title: t('close'), 'aria-label': t('close') });
    closeBtn.appendChild(svgIcon('close', 18));
    closeBtn.onclick = safeClose;
    hBtns.appendChild(closeBtn);
    hdr.appendChild(hBtns);
    panelEl.appendChild(hdr);

    // Shell container
    var shell = el('div', { className: 'tb-ai-shell' });
    drawerShadeEl = el('div', { className: 'tb-ai-drawer-shade' + (memMenuOpen && !isDesktopLayout() ? ' open' : '') });
    drawerShadeEl.onclick = function () { toggleMenu(false); };
    shell.appendChild(drawerShadeEl);

    drawerEl = el('aside', { className: 'tb-ai-drawer' + (memMenuOpen ? ' open' : '') });
    buildDrawerContent();
    shell.appendChild(drawerEl);

    mainAreaEl = el('div', { className: 'tb-ai-main' });
    shell.appendChild(mainAreaEl);
    panelEl.appendChild(shell);

    renderMainArea(toastMsg);
    if (memConfirmState) renderConfirmModal();
  }

  function renderMainArea(toastMsg) {
    if (!mainAreaEl) return;
    while (mainAreaEl.firstChild) mainAreaEl.removeChild(mainAreaEl.firstChild);

    if (toastMsg) {
      var toast = el('div', { className: 'tb-ai-toast' });
      toast.appendChild(el('span', null, toastMsg));
      var tClose = el('button', { type: 'button', className: 'tb-ai-mini-btn', style: 'border:none;padding:2px;' });
      tClose.appendChild(svgIcon('close', 13));
      tClose.onclick = function () { if (toast.parentNode) toast.parentNode.removeChild(toast); };
      toast.appendChild(tClose);
      mainAreaEl.appendChild(toast);
    }

    if (memView === 'history') renderHistoryView();
    else if (memView === 'search') renderSearchView();
    else if (memView === 'saved') renderSavedAnswersView();
    else if (memView === 'reports') renderDailyReportsView();
    else if (memView === 'voice') renderVoiceSettingsView();
    else if (memView === 'language') renderLanguageView();
    else {
      renderChatView();
      if (memVoiceRecording || memVoiceStatusText) updateVoiceUiInPlace();
    }
  }

  // ---- View 1: Chat ----
  function renderChatView() {
    var roBar = el('div', { className: 'tb-ai-ro-bar' });
    var roLeft = el('div', { style: 'display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap;' });
    var roTag = el('span', { className: 'tb-ai-ro-tag' });
    roTag.appendChild(el('span', { className: 'tb-ai-ro-dot' }));
    roTag.appendChild(el('span', null, t('roLabel')));
    roLeft.appendChild(roTag);

    var unifiedBadge = el('span', { className: 'tb-ai-badge', style: 'background:#F0FDF4;color:#166534;border-color:#BBF7D0;' }, t('scopeAllUnified'));
    roLeft.appendChild(unifiedBadge);
    roBar.appendChild(roLeft);

    var autoSpkBtn = el('button', {
      type: 'button',
      className: 'tb-ai-ro-toggle' + (memPrefs.voiceOutputEnabled ? ' on' : ''),
      'aria-pressed': memPrefs.voiceOutputEnabled ? 'true' : 'false',
    });
    autoSpkBtn.appendChild(svgIcon('speaker', 12));
    autoSpkBtn.appendChild(el('span', null, t('autoSpeakLbl') + ': ' + (memPrefs.voiceOutputEnabled ? t('on') : t('off'))));
    autoSpkBtn.onclick = function () {
      var nextAuto = !memPrefs.voiceOutputEnabled;
      if (nextAuto) unlockHtml5Audio();
      if (!nextAuto && memSpeakingMsgId) stopSpeaking();
      savePreferences({ voiceOutputEnabled: nextAuto }, '');
    };
    roBar.appendChild(autoSpkBtn);
    mainAreaEl.appendChild(roBar);

    var body = el('div', { className: 'tb-ai-body' });
    if (!memAiConfigured) {
      body.appendChild(el('div', { className: 'tb-ai-msg-sys' }, t('aiMissing')));
    } else if (memHistory.length === 0) {
      body.appendChild(el('div', { className: 'tb-ai-msg-sys' }, t('emptyChat')));
    }

    for (var i = 0; i < memHistory.length; i++) {
      (function (idx) {
        var item = memHistory[idx];
        var wrap = el('div', { className: 'tb-ai-msg-wrap ' + item.role });
        var bubble = el('div', { className: 'tb-ai-msg ' + (item.role === 'user' ? 'tb-ai-msg-user' : 'tb-ai-msg-ai') }, item.text);
        wrap.appendChild(bubble);

        if (item.role === 'assistant' && item.dataAccess) {
          var cov = formatDataAccessCaption(item.dataAccess);
          if (cov && cov.text) {
            wrap.appendChild(el('div', { className: 'tb-ai-cov-note' + (cov.warn ? ' warn' : '') }, cov.text));
          }
        }

        var metaBar = el('div', { className: 'tb-ai-msg-meta' });
        if (item.timestamp) metaBar.appendChild(el('span', { className: 'tb-ai-msg-time' }, fmtDateTime(item.timestamp)));

        if (item.role === 'assistant') {
          var isSaved = Boolean(memBookmarkMsgIds[item.id]);
          var bmBtn = el('button', { type: 'button', className: 'tb-ai-mini-btn' + (isSaved ? ' active' : '') });
          bmBtn.appendChild(svgIcon(isSaved ? 'bookmarkFilled' : 'bookmark', 12));
          bmBtn.appendChild(el('span', null, isSaved ? t('saved') : t('save')));
          bmBtn.onclick = function () { toggleBookmarkForMessage(idx); };
          metaBar.appendChild(bmBtn);

          var isSpk = memSpeakingMsgId === item.id;
          if (isSpk) {
            var pauseBtn = el('button', { type: 'button', className: 'tb-ai-mini-btn active' });
            pauseBtn.appendChild(svgIcon(memSpeechPaused ? 'play' : 'pause', 12));
            pauseBtn.appendChild(el('span', null, memSpeechPaused ? t('resume') : t('pause')));
            pauseBtn.onclick = togglePauseResumeSpeech;
            metaBar.appendChild(pauseBtn);

            var stopBtn = el('button', { type: 'button', className: 'tb-ai-mini-btn active' });
            stopBtn.appendChild(svgIcon('stop', 12));
            stopBtn.appendChild(el('span', null, t('stop')));
            stopBtn.onclick = function () { stopSpeaking(); renderMainArea(); };
            metaBar.appendChild(stopBtn);
          } else {
            var spkBtn = el('button', { type: 'button', className: 'tb-ai-mini-btn' });
            spkBtn.appendChild(svgIcon('speaker', 12));
            spkBtn.appendChild(el('span', null, t('listen')));
            spkBtn.onclick = function () { speakText(item.text, item.id, item.language); };
            metaBar.appendChild(spkBtn);
          }

          var cpBtn = el('button', { type: 'button', className: 'tb-ai-mini-btn' });
          cpBtn.appendChild(svgIcon('copy', 12));
          cpBtn.appendChild(el('span', null, t('copy')));
          cpBtn.onclick = function () {
            try {
              if (navigator.clipboard && navigator.clipboard.writeText) {
                navigator.clipboard.writeText(item.text).then(function () {
                  cpBtn.lastChild.textContent = t('copied');
                  setTimeout(function () { if (cpBtn.lastChild) cpBtn.lastChild.textContent = t('copy'); }, 1400);
                }).catch(function () {});
              }
            } catch (eCp) {}
          };
          metaBar.appendChild(cpBtn);
        }
        wrap.appendChild(metaBar);
        body.appendChild(wrap);
      })(i);
    }

    if (memSending) {
      body.appendChild(el('div', { className: 'tb-ai-msg-sys' }, t('thinking')));
    }
    mainAreaEl.appendChild(body);

    var chips = el('div', { className: 'tb-ai-chips' });
    var quickPrompts = [
      { label: t('chipSum'), text: t('chipSumQ') },
      { label: t('chipForm'), text: t('chipFormQ') },
      { label: t('chipCheck'), text: t('chipCheckQ') },
    ];
    if (memIsAdmin) {
      quickPrompts.push({ label: t('chipAct'), text: t('chipActQ'), scope: 'activity' });
    }
    for (var qi = 0; qi < quickPrompts.length; qi++) {
      (function (qp) {
        var b = el('button', { type: 'button', className: 'tb-ai-chip' }, qp.label);
        b.onclick = function () {
          memScope = 'all';
          sendPrompt(qp.text);
        };
        chips.appendChild(b);
      })(quickPrompts[qi]);
    }
    mainAreaEl.appendChild(chips);

    if (memSpeakingMsgId) {
      var spkBar = el('div', { className: 'tb-ai-spk-bar' });
      var spkLeft = el('span', { style: 'display:inline-flex;align-items:center;gap:6px;' });
      spkLeft.appendChild(svgIcon('speaker', 14));
      spkLeft.appendChild(el('span', null, memSpeechPaused ? t('speechPaused') : t('speakingNow')));
      spkBar.appendChild(spkLeft);

      var spkCtrls = el('span', { style: 'display:inline-flex;align-items:center;gap:6px;' });
      var barPR = el('button', { type: 'button', className: 'tb-ai-mini-btn active' });
      barPR.appendChild(svgIcon(memSpeechPaused ? 'play' : 'pause', 12));
      barPR.appendChild(el('span', null, memSpeechPaused ? t('resume') : t('pause')));
      barPR.onclick = togglePauseResumeSpeech;
      spkCtrls.appendChild(barPR);

      var barStop = el('button', { type: 'button', className: 'tb-ai-mini-btn' });
      barStop.appendChild(svgIcon('stop', 12));
      barStop.appendChild(el('span', null, t('stop')));
      barStop.onclick = function () { stopSpeaking(); renderMainArea(); };
      spkCtrls.appendChild(barStop);

      spkBar.appendChild(spkCtrls);
      mainAreaEl.appendChild(spkBar);
    }

    var vcBar = el('div', { id: 'tb-ai-vc-bar', className: 'tb-ai-vc-bar', style: 'display:none;' });
    mainAreaEl.appendChild(vcBar);

    var voiceBar = el('div', { id: 'tb-ai-voice-bar', className: 'tb-ai-voice-bar', style: 'display:none;' });
    mainAreaEl.appendChild(voiceBar);

    var foot = el('div', { className: 'tb-ai-foot' });
    var inp = el('textarea', {
      id: 'tb-ai-composer',
      className: 'tb-ai-input',
      placeholder: t('askPlaceholder'),
      rows: '1',
    });
    foot.appendChild(inp);

    if (memPrefs.voiceInputEnabled) {
      var vLangBtn = el('button', {
        type: 'button',
        className: 'tb-ai-mini-btn',
        style: 'min-width:44px;height:44px;justify-content:center;font-weight:700;padding:4px 6px;',
        title: t('micLangTitle'),
        'aria-label': t('micLangTitle'),
      }, voiceLangShortLabel(memPrefs.voiceLang));
      vLangBtn.onclick = function () {
        if (memVoiceRecording) stopRecording(true);
        var nextVL = nextVoiceLang(memPrefs.voiceLang);
        var draft = String(inp.value || '');
        savePreferences({ voiceLang: nextVL }, '');
        var afterInp = document.getElementById('tb-ai-composer');
        if (afterInp && draft) afterInp.value = draft;
      };
      foot.appendChild(vLangBtn);

      var vcBtn = el('button', {
        id: 'tb-ai-vc-btn',
        type: 'button',
        className: 'tb-ai-vc-btn' + (memVoiceChatActive ? ' active' : ''),
        title: memVoiceChatActive ? t('vcStopToggle') : t('vcToggle'),
        'aria-label': memVoiceChatActive ? t('vcStopToggle') : t('vcToggle'),
        'aria-pressed': memVoiceChatActive ? 'true' : 'false',
      });
      vcBtn.appendChild(svgIcon('speaker', 14));
      vcBtn.appendChild(el('span', null, memVoiceChatActive ? t('vcStopToggle') : t('vcToggle')));
      vcBtn.onclick = function (ev) {
        try { ev.preventDefault(); } catch (eP) {}
        toggleVoiceChatMode(inp);
      };
      foot.appendChild(vcBtn);

      var micBtn = el('button', {
        id: 'tb-ai-mic-btn',
        type: 'button',
        className: 'tb-ai-mic' + (memVoiceRecording ? ' recording' : ''),
        title: memVoiceRecording ? t('micStop') : t('micStart'),
        'aria-label': memVoiceRecording ? t('micStop') : t('micStart'),
        'aria-pressed': memVoiceRecording ? 'true' : 'false',
      });
      micBtn.appendChild(svgIcon('voice', 18));
      micBtn.onclick = function (ev) {
        try { ev.preventDefault(); } catch (eP) {}
        toggleVoiceInput(inp);
      };
      foot.appendChild(micBtn);
    }

    var sendBtn = el('button', { type: 'button', className: 'tb-ai-send', disabled: memSending });
    sendBtn.appendChild(svgIcon('send', 15));
    sendBtn.appendChild(el('span', null, memSending ? t('sendingBtn') : t('askBtn')));
    var triggerSend = function () {
      if (memVoiceRecording) stopRecording(true);
      var q = String(inp.value || '').trim();
      if (!q || memSending) return;
      inp.value = '';
      memVoiceStatusText = '';
      memVoiceStatusKind = '';
      sendPrompt(q);
    };
    sendBtn.onclick = triggerSend;
    inp.onkeydown = function (ev) {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        triggerSend();
      }
    };
    foot.appendChild(sendBtn);
    mainAreaEl.appendChild(foot);
    renderVoiceChatBarInPlace();
    updateVoiceUiInPlace();

    setTimeout(function () { body.scrollTop = body.scrollHeight; }, 10);
  }

  // ---- View 2: Chat History ----
  function renderHistoryView() {
    var view = el('div', { className: 'tb-ai-view' });
    var hdr = el('div', { className: 'tb-ai-view-hdr' });
    var hw = el('div');
    hw.appendChild(el('div', { className: 'tb-ai-view-title' }, t('mHistory')));
    hw.appendChild(el('div', { className: 'tb-ai-view-sub' }, String(memConversations.length) + ' · ' + (memOwnerLabel || 'Admin')));
    hdr.appendChild(hw);

    var hAct = el('div', { className: 'tb-ai-btn-row' });
    var refBtn = el('button', { type: 'button', className: 'tb-ai-sec-btn' });
    refBtn.appendChild(svgIcon('refresh', 14));
    refBtn.onclick = function () { loadConversations('', function () { renderMainArea(); }); };
    hAct.appendChild(refBtn);
    if (memConversations.length > 0) {
      var delAllBtn = el('button', { type: 'button', className: 'tb-ai-sec-btn danger' });
      delAllBtn.appendChild(svgIcon('trash', 14));
      delAllBtn.appendChild(el('span', null, t('deleteAllBtn')));
      delAllBtn.onclick = function () {
        memConfirmState = { kind: 'all', clearBookmarks: false };
        renderConfirmModal();
      };
      hAct.appendChild(delAllBtn);
    }
    hdr.appendChild(hAct);
    view.appendChild(hdr);

    if (memConversations.length === 0) {
      view.appendChild(el('div', { className: 'tb-ai-empty' }, t('histEmpty')));
      mainAreaEl.appendChild(view);
      return;
    }

    for (var i = 0; i < memConversations.length; i++) {
      (function (c) {
        var isActive = c.id === memConversationId;
        var card = el('div', { className: 'tb-ai-card' + (isActive ? ' active' : '') });
        var row = el('div', { className: 'tb-ai-card-row' });
        var titleBtn = el('div', { style: 'cursor:pointer;flex:1;min-width:0;' });
        titleBtn.appendChild(el('div', { className: 'tb-ai-card-title' }, c.title || 'Conversation'));
        if (c.preview) titleBtn.appendChild(el('div', { className: 'tb-ai-card-preview' }, c.preview));
        titleBtn.onclick = function () { openConversationById(c.id); };
        row.appendChild(titleBtn);

        var delBtn = el('button', { type: 'button', className: 'tb-ai-mini-btn', title: t('deleteBtn'), 'aria-label': t('deleteBtn') });
        delBtn.appendChild(svgIcon('trash', 13));
        delBtn.onclick = function (ev) {
          ev.stopPropagation();
          memConfirmState = { kind: 'single', id: c.id, title: c.title };
          renderConfirmModal();
        };
        row.appendChild(delBtn);
        card.appendChild(row);

        var meta = el('div', { className: 'tb-ai-card-meta' });
        meta.appendChild(el('span', null, fmtDateTime(c.updatedAt || c.createdAt)));
        meta.appendChild(el('span', { className: 'tb-ai-badge' }, String(c.messageCount || 0) + ' ' + t('histMsgs')));
        if (isActive) meta.appendChild(el('span', { className: 'tb-ai-badge' }, t('histActive')));
        card.appendChild(meta);

        var btnRow = el('div', { className: 'tb-ai-btn-row' });
        var openBtn = el('button', { type: 'button', className: 'tb-ai-mini-btn' }, t('openChat'));
        openBtn.onclick = function () { openConversationById(c.id); };
        btnRow.appendChild(openBtn);
        card.appendChild(btnRow);

        view.appendChild(card);
      })(memConversations[i]);
    }

    mainAreaEl.appendChild(view);
  }

  // ---- View 3: Search Conversations (Amharic & English) ----
  function renderSearchView() {
    var view = el('div', { className: 'tb-ai-view' });
    var hdr = el('div', { className: 'tb-ai-view-hdr' });
    hdr.appendChild(el('div', { className: 'tb-ai-view-title' }, t('mSearch')));
    view.appendChild(hdr);

    var sInp = el('input', {
      type: 'search',
      className: 'tb-ai-search-box',
      placeholder: t('searchPlaceholder'),
      value: memSearchQuery,
    });
    sInp.oninput = function () {
      memSearchQuery = sInp.value;
      if (searchTimer) clearTimeout(searchTimer);
      var q = String(memSearchQuery || '').trim();
      if (!q) {
        memSearchResults = null;
        renderSearchResultsContainer(resultsBox);
        return;
      }
      searchTimer = setTimeout(function () {
        loadConversations(q, function () {
          renderSearchResultsContainer(resultsBox);
        });
      }, 220);
    };
    view.appendChild(sInp);

    var resultsBox = el('div', { style: 'display:flex;flex-direction:column;gap:10px;' });
    renderSearchResultsContainer(resultsBox);
    view.appendChild(resultsBox);
    mainAreaEl.appendChild(view);
    setTimeout(function () { try { sInp.focus(); } catch (e) {} }, 30);
  }

  function renderSearchResultsContainer(box) {
    if (!box) return;
    while (box.firstChild) box.removeChild(box.firstChild);
    var q = String(memSearchQuery || '').trim();
    if (!q) {
      box.appendChild(el('div', { className: 'tb-ai-empty' }, t('searchHint')));
      return;
    }
    var list = memSearchResults || [];
    if (list.length === 0) {
      box.appendChild(el('div', { className: 'tb-ai-empty' }, t('searchEmpty')));
      return;
    }
    for (var i = 0; i < list.length; i++) {
      (function (c) {
        var card = el('div', { className: 'tb-ai-card', style: 'cursor:pointer;' });
        card.onclick = function () { openConversationById(c.id); };
        card.appendChild(el('div', { className: 'tb-ai-card-title' }, c.title));
        if (c.matchSnippet) card.appendChild(el('div', { className: 'tb-ai-card-preview' }, c.matchSnippet));
        var meta = el('div', { className: 'tb-ai-card-meta' });
        var roleLbl = c.matchRole === 'user' ? t('searchRoleUser') : (c.matchRole === 'assistant' ? t('searchRoleAi') : t('searchRoleTitle'));
        meta.appendChild(el('span', { className: 'tb-ai-badge' }, roleLbl));
        meta.appendChild(el('span', null, fmtDateTime(c.updatedAt)));
        card.appendChild(meta);
        box.appendChild(card);
      })(list[i]);
    }
  }

  // ---- View 4: Saved Answers (Bookmarks) ----
  function renderSavedAnswersView() {
    var view = el('div', { className: 'tb-ai-view' });
    var hdr = el('div', { className: 'tb-ai-view-hdr' });
    var hw = el('div');
    hw.appendChild(el('div', { className: 'tb-ai-view-title' }, t('mSaved')));
    hw.appendChild(el('div', { className: 'tb-ai-view-sub' }, String(memBookmarks.length)));
    hdr.appendChild(hw);
    view.appendChild(hdr);

    var sInp = el('input', {
      type: 'search',
      className: 'tb-ai-search-box',
      placeholder: t('savedSearchPh'),
      value: memBookmarkSearch,
    });
    var listBox = el('div', { style: 'display:flex;flex-direction:column;gap:10px;' });
    sInp.oninput = function () {
      memBookmarkSearch = sInp.value;
      if (bookmarkSearchTimer) clearTimeout(bookmarkSearchTimer);
      bookmarkSearchTimer = setTimeout(function () {
        renderSavedListInto(listBox);
      }, 120);
    };
    view.appendChild(sInp);
    renderSavedListInto(listBox);
    view.appendChild(listBox);
    mainAreaEl.appendChild(view);
  }

  function renderSavedListInto(box) {
    while (box.firstChild) box.removeChild(box.firstChild);
    var q = String(memBookmarkSearch || '').trim().toLowerCase();
    var filtered = memBookmarks.filter(function (b) {
      if (!q) return true;
      return (
        String(b.answer || '').toLowerCase().indexOf(q) !== -1 ||
        String(b.question || '').toLowerCase().indexOf(q) !== -1 ||
        String(b.conversationTitle || '').toLowerCase().indexOf(q) !== -1
      );
    });
    if (filtered.length === 0) {
      box.appendChild(el('div', { className: 'tb-ai-empty' }, q ? t('noBookmarkMatch') : t('savedEmpty')));
      return;
    }
    for (var i = 0; i < filtered.length; i++) {
      (function (b) {
        var card = el('div', { className: 'tb-ai-card' });
        if (b.question) card.appendChild(el('div', { className: 'tb-ai-card-title' }, b.question));
        card.appendChild(el('div', { className: 'tb-ai-card-preview', style: 'white-space:pre-wrap;color:#0F172A;' }, b.answer));
        var meta = el('div', { className: 'tb-ai-card-meta' });
        meta.appendChild(el('span', { className: 'tb-ai-badge' }, b.conversationTitle || 'Chat'));
        meta.appendChild(el('span', null, fmtDateTime(b.createdAt)));
        card.appendChild(meta);

        var row = el('div', { className: 'tb-ai-btn-row' });
        if (b.conversationId) {
          var oBtn = el('button', { type: 'button', className: 'tb-ai-mini-btn' }, t('openChat'));
          oBtn.onclick = function () { openConversationById(b.conversationId); };
          row.appendChild(oBtn);
        }
        var spkBtn = el('button', { type: 'button', className: 'tb-ai-mini-btn' });
        var isSpk = memSpeakingMsgId === b.id;
        spkBtn.appendChild(svgIcon(isSpk ? 'stop' : 'speaker', 12));
        spkBtn.appendChild(el('span', null, isSpk ? t('stop') : t('listen')));
        spkBtn.onclick = function () { speakText(b.answer, b.id); };
        row.appendChild(spkBtn);

        var rmBtn = el('button', { type: 'button', className: 'tb-ai-mini-btn' });
        rmBtn.appendChild(svgIcon('trash', 12));
        rmBtn.appendChild(el('span', null, t('remove')));
        rmBtn.onclick = function () {
          if (memStorageMode === 'device') {
            var bRm = readLocalBucket();
            bRm.bookmarks = bRm.bookmarks.filter(function (x) { return x.id !== b.id; });
            writeLocalBucket(bRm);
            memBookmarks = bRm.bookmarks;
            syncBookmarkMap();
            renderMainArea();
            return;
          }
          fetchApi('/api/admin-ai/bookmarks/' + encodeURIComponent(b.id), {
            method: 'DELETE',
            headers: authHeaders(false),
          })
            .then(parseJsonResponse)
            .then(function (res) {
              if (handleUnauthorized(res.status, res.data && res.data.error)) return;
              memBookmarks = memBookmarks.filter(function (x) { return x.id !== b.id; });
              syncBookmarkMap();
              renderMainArea();
            })
            .catch(function () {});
        };
        row.appendChild(rmBtn);
        card.appendChild(row);
        box.appendChild(card);
      })(filtered[i]);
    }
  }

  // ---- View 5: Daily App Health Reports (Admin-only protected) ----
  function renderDailyReportsView() {
    var view = el('div', { className: 'tb-ai-view' });
    var hdr = el('div', { className: 'tb-ai-view-hdr' });
    var hw = el('div');
    hw.appendChild(el('div', { className: 'tb-ai-view-title' }, t('repTitle')));
    hw.appendChild(el('div', { className: 'tb-ai-view-sub' }, t('repAdminOnly')));
    hdr.appendChild(hw);

    var actRow = el('div', { className: 'tb-ai-btn-row' });
    var periods = [
      { d: 1, lbl: t('repPeriod1') },
      { d: 7, lbl: t('repPeriod7') },
      { d: 30, lbl: t('repPeriod30') },
    ];
    for (var pi = 0; pi < periods.length; pi++) {
      (function (p) {
        var pBtn = el('button', { type: 'button', className: 'tb-ai-mini-btn' + (memReportDays === p.d ? ' active' : '') }, p.lbl);
        pBtn.onclick = function () { loadDailyReports(p.d); };
        actRow.appendChild(pBtn);
      })(periods[pi]);
    }
    var rBtn = el('button', { type: 'button', className: 'tb-ai-sec-btn', style: 'min-height:30px;padding:4px 9px;' });
    rBtn.appendChild(svgIcon('refresh', 13));
    rBtn.onclick = function () { loadDailyReports(memReportDays); };
    actRow.appendChild(rBtn);
    hdr.appendChild(actRow);
    view.appendChild(hdr);

    // Live device status card (always real)
    var meta = getClientMeta();
    var devCard = el('div', { className: 'tb-ai-card' });
    devCard.appendChild(el('div', { className: 'tb-ai-card-title' }, t('repDeviceStatus')));
    var dGrid = el('div', { className: 'tb-ai-card-meta', style: 'gap:12px;margin-top:2px;' });
    dGrid.appendChild(el('span', { className: 'tb-ai-badge' }, (meta.isOnline ? t('repOnline') : t('repOffline'))));
    dGrid.appendChild(el('span', null, t('repSyncState') + ': ' + String(meta.syncStatus || 'local')));
    dGrid.appendChild(el('span', null, t('repTables') + ': ' + String(meta.totalTables || 0) + ' / ' + String(meta.totalRows || 0)));
    dGrid.appendChild(el('span', null, t('repClientErrs') + ': ' + String(memClientErrors.length)));
    devCard.appendChild(dGrid);
    if (memClientErrors.length > 0) {
      devCard.appendChild(el('div', { className: 'tb-ai-card-preview' }, memClientErrors[0].message));
    }
    view.appendChild(devCard);

    if (!memIsAdmin) {
      var lockCard = el('div', { className: 'tb-ai-card' });
      lockCard.appendChild(el('div', { className: 'tb-ai-card-title' }, t('repAdminOnly')));
      lockCard.appendChild(el('div', { className: 'tb-ai-card-preview' }, t('adminReportLockedDesc')));
      var elevBtn = el('button', { type: 'button', className: 'tb-ai-sec-btn', style: 'align-self:flex-start;margin-top:4px;' }, t('adminUnlockReportsBtn'));
      elevBtn.onclick = function () { renderLockedView(); };
      lockCard.appendChild(elevBtn);
      view.appendChild(lockCard);
      mainAreaEl.appendChild(view);
      return;
    }

    if (memReportLoading) {
      view.appendChild(el('div', { className: 'tb-ai-empty' }, t('repLoading')));
      mainAreaEl.appendChild(view);
      return;
    }
    if (memReportError) {
      view.appendChild(el('div', { className: 'tb-ai-err' }, memReportError));
      var retry = el('button', { type: 'button', className: 'tb-ai-sec-btn', style: 'align-self:flex-start;' }, t('retry'));
      retry.onclick = function () { loadDailyReports(memReportDays); };
      view.appendChild(retry);
      mainAreaEl.appendChild(view);
      return;
    }
    if (!memDailyReport) {
      mainAreaEl.appendChild(view);
      return;
    }

    var rep = memDailyReport;
    var kpis = el('div', { className: 'tb-ai-kpi-grid' });
    var kpiItems = [
      { lbl: t('repTodayErrors'), val: (rep.todaySummary && rep.todaySummary.errorCount) || 0 },
      { lbl: t('repSaveIssues'), val: (rep.totals && rep.totals.saveIssueCount) || 0 },
      { lbl: t('repSyncIssues'), val: (rep.totals && rep.totals.syncIssueCount) || 0 },
      { lbl: t('repActiveUsers'), val: (rep.totals && rep.totals.activeLast15mCount) || 0 },
    ];
    if (rep.totals && (rep.totals.appOpens || rep.totals.writesCount || rep.totals.paidOrActiveUsers)) {
      kpiItems.push({ lbl: t('repAppOpens'), val: rep.totals.appOpens || 0 });
      kpiItems.push({ lbl: t('repWrites'), val: rep.totals.writesCount || 0 });
      kpiItems.push({ lbl: t('repPaidActiveUsers'), val: rep.totals.paidOrActiveUsers || 0 });
    }
    for (var ki = 0; ki < kpiItems.length; ki++) {
      var kp = el('div', { className: 'tb-ai-kpi' });
      kp.appendChild(el('div', { className: 'tb-ai-kpi-lbl' }, kpiItems[ki].lbl));
      kp.appendChild(el('div', { className: 'tb-ai-kpi-val' }, String(kpiItems[ki].val)));
      kpis.appendChild(kp);
    }
    view.appendChild(kpis);

    // Recommendations
    var recCard = el('div', { className: 'tb-ai-card' });
    var recTitleRow = el('div', { className: 'tb-ai-card-row' });
    recTitleRow.appendChild(el('div', { className: 'tb-ai-card-title' }, t('repRecs')));
    var stLbl = rep.status === 'healthy' ? t('repHealthy') : (rep.status === 'attention' ? t('repAttention') : t('repWarning'));
    recTitleRow.appendChild(el('span', { className: 'tb-ai-badge' }, stLbl));
    recCard.appendChild(recTitleRow);
    var recs = (rep.recommendations && (memPrefs.language === 'am' ? rep.recommendations.am : rep.recommendations.en)) || [];
    for (var ri = 0; ri < recs.length; ri++) {
      recCard.appendChild(el('div', { className: 'tb-ai-card-preview' }, '• ' + recs[ri]));
    }
    var analyzeBtn = el('button', { type: 'button', className: 'tb-ai-sec-btn', style: 'align-self:flex-start;margin-top:4px;' }, t('repAnalyzeBtn'));
    analyzeBtn.onclick = function () {
      memScope = 'all';
      memView = 'chat';
      renderAppShell();
      var q = memPrefs.language === 'am'
        ? 'የዛሬውን የመተግበሪያ ጤና ሪፖርት፣ ስህተቶች፣ የSync ሁኔታ እና መፍትሄዎችን አጠቃልልኝ።'
        : 'Analyze the daily app health report, any errors or sync issues, and give prioritized recommendations.';
      sendPrompt(q);
    };
    recCard.appendChild(analyzeBtn);
    view.appendChild(recCard);

    // Day-by-day timeline
    view.appendChild(el('div', { className: 'tb-ai-card-title', style: 'margin-top:4px;' }, t('repDailyLog')));
    var days = Array.isArray(rep.days) ? rep.days : [];
    for (var di = 0; di < days.length; di++) {
      var d = days[di];
      var dc = el('div', { className: 'tb-ai-card' });
      var dTop = el('div', { className: 'tb-ai-card-row' });
      dTop.appendChild(el('div', { className: 'tb-ai-card-title' }, d.date));
      dTop.appendChild(el('span', { className: 'tb-ai-badge' }, 'E:' + d.errorCount + ' · S:' + d.syncSuccessCount + '/' + d.syncIssueCount));
      dc.appendChild(dTop);
      if (!d.highlights || d.highlights.length === 0) {
        dc.appendChild(el('div', { className: 'tb-ai-card-preview' }, t('repNoEvents')));
      } else {
        for (var hi = 0; hi < d.highlights.length; hi++) {
          var h = d.highlights[hi];
          dc.appendChild(el('div', { className: 'tb-ai-card-preview' }, '[' + h.action + '] ' + h.summary));
        }
      }
      view.appendChild(dc);
    }

    mainAreaEl.appendChild(view);
  }

  // ---- View 6: Voice Settings ----
  function renderVoiceSettingsView() {
    var view = el('div', { className: 'tb-ai-view' });
    var hdr = el('div', { className: 'tb-ai-view-hdr' });
    hdr.appendChild(el('div', { className: 'tb-ai-view-title' }, t('voiceTitle')));
    view.appendChild(hdr);

    var addToggle = function (title, desc, value, onToggle) {
      var row = el('div', { className: 'tb-ai-toggle-row' });
      var tx = el('div');
      tx.appendChild(el('div', { className: 'tb-ai-card-title' }, title));
      tx.appendChild(el('div', { className: 'tb-ai-card-preview' }, desc));
      row.appendChild(tx);
      var btn = el('button', { type: 'button', className: 'tb-ai-toggle-btn' + (value ? ' on' : '') }, value ? t('on') : t('off'));
      btn.onclick = onToggle;
      row.appendChild(btn);
      view.appendChild(row);
    };

    addToggle(t('voiceInputLbl'), t('voiceInputDesc'), memPrefs.voiceInputEnabled, function () {
      savePreferences({ voiceInputEnabled: !memPrefs.voiceInputEnabled }, t('voiceSaved'));
    });
    addToggle(t('voiceOutputLbl'), t('voiceOutputDesc'), memPrefs.voiceOutputEnabled, function () {
      savePreferences({ voiceOutputEnabled: !memPrefs.voiceOutputEnabled }, t('voiceSaved'));
    });

    // Voice language selector (Auto | Amharic | English)
    ensureVoicesChangedHook();
    var vlCard = el('div', { className: 'tb-ai-card' });
    vlCard.appendChild(el('div', { className: 'tb-ai-card-title' }, t('voiceLangLbl')));
    var vlGrid = el('div', { className: 'tb-ai-opt-grid-3', style: 'margin-top:4px;' });
    var vLangs = [
      { code: 'auto', name: t('voiceAutoName'), sub: t('voiceAutoSub') },
      { code: 'am', name: 'አማርኛ', sub: 'am-ET' },
      { code: 'en', name: 'English', sub: 'en-US' },
    ];
    for (var vi = 0; vi < vLangs.length; vi++) {
      (function (vl) {
        var opt = el('button', { type: 'button', className: 'tb-ai-opt-card' + (normalizeVoiceLang(memPrefs.voiceLang) === vl.code ? ' active' : '') });
        opt.appendChild(el('div', { className: 'tb-ai-card-title' }, vl.name));
        opt.appendChild(el('div', { className: 'tb-ai-card-meta' }, vl.sub));
        opt.onclick = function () { savePreferences({ voiceLang: vl.code }, t('voiceSaved')); };
        vlGrid.appendChild(opt);
      })(vLangs[vi]);
    }
    vlCard.appendChild(vlGrid);
    view.appendChild(vlCard);

    // Device SpeechSynthesis Amharic voice availability check (never show red missing-voice warning banner)
    ensureVoicesChangedHook();
    if (window.speechSynthesis && hasAmharicTtsVoice() === true) {
      view.appendChild(el('div', { className: 'tb-ai-ok-box' }, t('amVoiceReady')));
    }

    // Speech playback speed & controls
    var spCard = el('div', { className: 'tb-ai-card' });
    var spTop = el('div', { className: 'tb-ai-card-row' });
    spTop.appendChild(el('div', { className: 'tb-ai-card-title' }, t('voiceRateLbl')));
    var spVal = el('span', { className: 'tb-ai-badge' }, String(memPrefs.voiceRate) + 'x');
    spTop.appendChild(spVal);
    spCard.appendChild(spTop);

    var rng = el('input', {
      type: 'range',
      className: 'tb-ai-range',
      min: '0.75',
      max: '1.5',
      step: '0.05',
      value: String(memPrefs.voiceRate),
    });
    rng.oninput = function () {
      spVal.textContent = rng.value + 'x';
      memPrefs.voiceRate = Number(rng.value) || 1;
    };
    rng.onchange = function () {
      savePreferences({ voiceRate: Number(rng.value) || 1 }, t('voiceSaved'));
    };
    spCard.appendChild(rng);

    var ctrlRow = el('div', { className: 'tb-ai-btn-row', style: 'margin-top:6px;' });
    var testBtn = el('button', { type: 'button', className: 'tb-ai-sec-btn' });
    testBtn.appendChild(svgIcon('speaker', 15));
    testBtn.appendChild(el('span', null, t('voiceTestBtn')));
    testBtn.onclick = function () {
      unlockHtml5Audio();
      var testAm = memPrefs.voiceLang === 'am' || (memPrefs.voiceLang === 'auto' && memPrefs.language === 'am');
      speakText(testAm ? t('voiceTestAm') : t('voiceTestEn'), 'voice_test', testAm ? 'am' : 'en');
    };
    ctrlRow.appendChild(testBtn);

    if (memSpeakingMsgId) {
      var pBtn = el('button', { type: 'button', className: 'tb-ai-sec-btn' });
      pBtn.appendChild(svgIcon(memSpeechPaused ? 'play' : 'pause', 14));
      pBtn.appendChild(el('span', null, memSpeechPaused ? t('resume') : t('pause')));
      pBtn.onclick = togglePauseResumeSpeech;
      ctrlRow.appendChild(pBtn);

      var sBtn = el('button', { type: 'button', className: 'tb-ai-sec-btn' });
      sBtn.appendChild(svgIcon('stop', 14));
      sBtn.appendChild(el('span', null, t('stop')));
      sBtn.onclick = function () { stopSpeaking(); renderMainArea(); };
      ctrlRow.appendChild(sBtn);
    }
    spCard.appendChild(ctrlRow);
    view.appendChild(spCard);

    // Free-tier architecture notice
    view.appendChild(el('div', { className: 'tb-ai-card', style: 'background:#F8FAFC;' }, t('freeTierNote')));

    mainAreaEl.appendChild(view);
  }

  // ---- View 7: Language ----
  function renderLanguageView() {
    var view = el('div', { className: 'tb-ai-view' });
    var hdr = el('div', { className: 'tb-ai-view-hdr' });
    var hw = el('div');
    hw.appendChild(el('div', { className: 'tb-ai-view-title' }, t('langTitle')));
    hw.appendChild(el('div', { className: 'tb-ai-view-sub' }, t('langDesc')));
    hdr.appendChild(hw);
    view.appendChild(hdr);

    var grid = el('div', { className: 'tb-ai-opt-grid' });
    var langs = [
      { code: 'am', name: t('langAmName'), sub: t('langAmSub') },
      { code: 'en', name: t('langEnName'), sub: t('langEnSub') },
    ];
    for (var i = 0; i < langs.length; i++) {
      (function (lg) {
        var isAct = memPrefs.language === lg.code;
        var card = el('button', { type: 'button', className: 'tb-ai-opt-card' + (isAct ? ' active' : '') });
        var top = el('div', { className: 'tb-ai-card-row', style: 'width:100%;align-items:center;' });
        top.appendChild(el('div', { className: 'tb-ai-card-title' }, lg.name));
        if (isAct) top.appendChild(svgIcon('check', 16));
        card.appendChild(top);
        card.appendChild(el('div', { className: 'tb-ai-card-preview' }, lg.sub));
        card.onclick = function () {
          savePreferences({ language: lg.code }, STRINGS[lg.code].langSaved);
        };
        grid.appendChild(card);
      })(langs[i]);
    }
    view.appendChild(grid);
    mainAreaEl.appendChild(view);
  }

  // ---- View 8: Delete Confirm Modal (White-only, no window.confirm) ----
  function renderConfirmModal() {
    if (!panelEl) return;
    var old = document.getElementById('tb-ai-confirm-ov');
    if (old && old.parentNode) old.parentNode.removeChild(old);
    if (!memConfirmState) return;

    var st = memConfirmState;
    var ov = el('div', { id: 'tb-ai-confirm-ov', className: 'tb-ai-confirm-ov' });
    var card = el('div', { className: 'tb-ai-confirm-card', role: 'alertdialog' });
    card.appendChild(el('div', { className: 'tb-ai-confirm-title' }, st.kind === 'all' ? t('delAllTitle') : t('delSingleTitle')));
    card.appendChild(el('div', { className: 'tb-ai-confirm-desc' }, st.kind === 'all' ? t('delAllDesc') : (st.title ? '"' + st.title + '" — ' + t('delSingleDesc') : t('delSingleDesc'))));

    var inclBm = false;
    if (st.kind === 'all') {
      var chkLbl = el('label', { className: 'tb-ai-chk-row' });
      var chk = el('input', { type: 'checkbox' });
      chk.onchange = function () { inclBm = Boolean(chk.checked); };
      chkLbl.appendChild(chk);
      chkLbl.appendChild(el('span', null, t('delAllInclBm')));
      card.appendChild(chkLbl);
    }

    var btns = el('div', { className: 'tb-ai-btn-row', style: 'justify-content:flex-end;margin-top:4px;' });
    var cancelBtn = el('button', { type: 'button', className: 'tb-ai-sec-btn' }, t('cancel'));
    cancelBtn.onclick = function () {
      memConfirmState = null;
      if (ov.parentNode) ov.parentNode.removeChild(ov);
    };
    var okBtn = el('button', { type: 'button', className: 'tb-ai-sec-btn danger', style: 'background:#991B1B;color:#FFFFFF;border-color:#991B1B;' }, t('confirm'));
    okBtn.onclick = function () {
      okBtn.disabled = true;
      if (st.kind === 'single') {
        if (!st.id) {
          memHistory = [];
          memConversationTitle = '';
          memConfirmState = null;
          renderAppShell(t('delDone'));
          return;
        }
        if (memStorageMode === 'device') {
          var bOne = readLocalBucket();
          bOne.conversations = bOne.conversations.filter(function (c) { return c.id !== st.id; });
          writeLocalBucket(bOne);
          memConfirmState = null;
          memConversations = localListConversations('');
          if (memConversationId === st.id) {
            memConversationId = '';
            memConversationTitle = '';
            memHistory = [];
          }
          renderAppShell(t('delDone'));
          return;
        }
        fetchApi('/api/admin-ai/conversations/' + encodeURIComponent(st.id), {
          method: 'DELETE',
          headers: authHeaders(false),
        })
          .then(parseJsonResponse)
          .then(function (res) {
            memConfirmState = null;
            if (handleUnauthorized(res.status, res.data && res.data.error)) return;
            memConversations = memConversations.filter(function (c) { return c.id !== st.id; });
            if (memConversationId === st.id) {
              memConversationId = '';
              memConversationTitle = '';
              memHistory = [];
            }
            renderAppShell(t('delDone'));
          })
          .catch(function () {
            memConfirmState = null;
            renderAppShell(t('netErr'));
          });
      } else {
        if (memStorageMode === 'device') {
          var bAll = readLocalBucket();
          bAll.conversations = [];
          if (inclBm) bAll.bookmarks = [];
          writeLocalBucket(bAll);
          memConfirmState = null;
          memConversations = [];
          memConversationId = '';
          memConversationTitle = '';
          memHistory = [];
          memSearchResults = null;
          if (inclBm) {
            memBookmarks = [];
            memBookmarkMsgIds = {};
          }
          renderAppShell(t('delDone'));
          return;
        }
        fetchApi('/api/admin-ai/conversations' + (inclBm ? '?clearBookmarks=1' : ''), {
          method: 'DELETE',
          headers: authHeaders(false),
        })
          .then(parseJsonResponse)
          .then(function (res) {
            memConfirmState = null;
            if (handleUnauthorized(res.status, res.data && res.data.error)) return;
            memConversations = [];
            memConversationId = '';
            memConversationTitle = '';
            memHistory = [];
            memSearchResults = null;
            if (inclBm) {
              memBookmarks = [];
              memBookmarkMsgIds = {};
            }
            renderAppShell(t('delDone'));
          })
          .catch(function () {
            memConfirmState = null;
            renderAppShell(t('netErr'));
          });
      }
    };
    btns.appendChild(cancelBtn);
    btns.appendChild(okBtn);
    card.appendChild(btns);
    ov.appendChild(card);
    ov.onclick = function (ev) {
      if (ev.target === ov) {
        memConfirmState = null;
        if (ov.parentNode) ov.parentNode.removeChild(ov);
      }
    };
    panelEl.appendChild(ov);
  }

  function buildSnapshotAndDiagnostics(queryText) {
    var snap = {};
    try {
      if (typeof getSnapshotFn === 'function') snap = getSnapshotFn(memScope, queryText || '') || {};
    } catch (eSnap) {
      snap = {};
    }
    var curMeta = getClientMeta();
    var diag = null;
    try {
      if (curMeta && typeof curMeta.getAppDiagnostics === 'function') {
        diag = curMeta.getAppDiagnostics(getScrubbedSessionErrors());
      }
    } catch (eDiag) { diag = null; }
    if (!diag) {
      diag = (snap && snap.appDiagnostics && typeof snap.appDiagnostics === 'object')
        ? snap.appDiagnostics
        : {
            syncStatus: String((curMeta && curMeta.syncStatus) || 'local'),
            syncReady: Boolean(curMeta && curMeta.syncReady),
            tablesCount: Number((curMeta && curMeta.totalTables) || 0),
            rowsCount: Number((curMeta && curMeta.totalRows) || 0),
            lastSyncAt: (curMeta && curMeta.lastSyncAt) || null,
            sessionErrors: getScrubbedSessionErrors(),
          };
    }
    if (snap && typeof snap === 'object') snap.appDiagnostics = diag;
    return { snap: snap, diag: diag };
  }

  // ---- Send Chat Prompt (Auto-saves to server per user) ----
  function sendPrompt(text) {
    if (typeof checkAdminFn === 'function' && !checkAdminFn()) {
      clearMemSession(true);
      safeClose();
      return;
    }
    if (!hasValidMemToken()) {
      clearMemSession(false);
      renderLockedView(t('sessionExpired'));
      return;
    }
    memSending = true;
    if (memVoiceChatActive) memVoiceChatPhase = 'thinking';
    var tempUserId = 'tmp_u_' + Date.now();
    memHistory.push({ id: tempUserId, role: 'user', text: text, timestamp: new Date().toISOString() });
    renderMainArea();

    var meta = getClientMeta();
    var reqLang = detectMessageLanguage(text);
    var buildAndSend = function () {
      var built = buildSnapshotAndDiagnostics(text);
      return fetchApi('/api/admin-ai/chat', {
        method: 'POST',
        headers: authHeaders(true),
        body: JSON.stringify({
          message: text,
          scope: memScope,
          language: reqLang,
          voiceLang: memPrefs.voiceLang,
          conversationId: memConversationId || undefined,
          context: built.snap,
          appDiagnostics: built.diag,
          history: memHistory.slice(0, -1).slice(-8).map(function (m) {
            return { role: m.role, text: m.text };
          }),
        }),
      });
    };

    var waitReady = (meta && typeof meta.waitForSyncReady === 'function' && !(meta.totalTables > 0))
      ? meta.waitForSyncReady(600).catch(function () { return null; })
      : Promise.resolve(null);

    waitReady.then(buildAndSend)
      .then(parseJsonResponse)
      .then(function (res) {
        memSending = false;
        if (handleUnauthorized(res.status, res.data && res.data.error)) return;
        if (!res.data || !res.data.ok || !res.data.reply) {
          memHistory.pop();
          if (memVoiceChatActive) memVoiceChatPhase = 'paused';
          var chatErr = (res.data && (res.data.error || res.data.message)) || ('AI server returned HTTP ' + res.status + '.');
          renderAppShell(chatErr);
          return;
        }
        if (res.data.conversation) {
          memConversationId = res.data.conversation.id || memConversationId;
          memConversationTitle = res.data.conversation.title || memConversationTitle;
        }
        if (res.data.userMessageId && memHistory.length > 0) {
          memHistory[memHistory.length - 1].id = res.data.userMessageId;
        }
        var aiMsgId = res.data.assistantMessageId || ('msg_a_' + Date.now());
        var aiReplyLang = res.data.language || (memPrefs.voiceLang === 'am' ? 'am' : detectMessageLanguage(res.data.reply));
        memHistory.push({
          id: aiMsgId,
          role: 'assistant',
          text: res.data.reply,
          timestamp: new Date().toISOString(),
          language: aiReplyLang,
          dataAccess: res.data.dataAccess || null,
        });
        if (memHistory.length > 60) memHistory = memHistory.slice(-60);
        if (res.data.storageMode === 'device') memStorageMode = 'device';
        if (memStorageMode === 'device') {
          var savedLocal = localUpsertConversation(memConversationId, memConversationTitle || text, memPrefs.language, memHistory);
          memConversationId = savedLocal.id;
          memConversationTitle = savedLocal.title;
        }
        if (memVoiceChatActive) memVoiceChatPhase = 'paused';
        renderAppShell();
        loadConversations('');
        if (memPrefs.voiceOutputEnabled || memVoiceChatActive) {
          speakText(res.data.reply, aiMsgId, aiReplyLang);
        }
      })
      .catch(function (err) {
        memSending = false;
        memHistory.pop();
        if (memVoiceChatActive) memVoiceChatPhase = 'paused';
        var detail = (err && err.message) ? (' (' + scrubAiClientDiag(err.message, 90) + ')') : '';
        renderAppShell(t('netErr') + detail);
      });
  }

  function open(snapshotGetter, adminChecker, metaGetter) {
    getSnapshotFn = snapshotGetter || null;
    checkAdminFn = adminChecker || null;
    getMetaFn = metaGetter || null;
    if (typeof checkAdminFn === 'function' && !checkAdminFn()) {
      clearMemSession(true);
      return;
    }
    injectStylesOnce();
    if (!backdropEl) {
      backdropEl = el('div', { id: 'tb-ai-backdrop' });
      panelEl = el('div', { id: 'tb-ai-panel', role: 'dialog', 'aria-label': t('appTitle') });
      backdropEl.appendChild(panelEl);
      backdropEl.onclick = function (ev) {
        if (ev.target === backdropEl) safeClose();
      };
      document.body.appendChild(backdropEl);
    }

    if (hasValidMemToken()) {
      renderAppShell();
      loadConversations('');
      loadBookmarks('');
      loadPreferences();
      return;
    }

    // Automatically authenticate using existing TableBot Supabase session (NO Admin PIN needed for regular AI chat!)
    renderConnectingView('');
    var meta = getClientMeta();
    var trySupabaseSession = function () {
      if (!meta || typeof meta.getSupabaseAuth !== 'function') {
        return Promise.resolve(null);
      }
      return meta.getSupabaseAuth().catch(function () { return null; });
    };

    trySupabaseSession().then(function (sbAuth) {
      // On GitHub Pages (or when explicitly pointed at Supabase Edge Function), use FREE Supabase Edge Function directly!
      var explicitOverride = '';
      try { explicitOverride = String(window.__TB_ADMIN_AI_BACKEND_URL__ || '').trim(); } catch (eOv) {}
      var edgeFromSb = sbAuth && sbAuth.supabaseUrl ? deriveSupabaseEdgeBase(sbAuth.supabaseUrl) : '';
      var shouldUseSupabaseEdge = Boolean(
        (explicitOverride && /\/functions\/v1\/tablebot-ai/i.test(explicitOverride)) ||
        (isGithubPagesHost() && edgeFromSb)
      );

      if (shouldUseSupabaseEdge) {
        memBackendMode = 'supabase-edge';
        memBackendBase = explicitOverride && /\/functions\/v1\/tablebot-ai/i.test(explicitOverride)
          ? explicitOverride.replace(/\/+$/, '')
          : edgeFromSb;
        memSbAnonKey = (sbAuth && sbAuth.supabaseAnonKey) || '';
        memVoiceMode = 'device_free_web_speech';

        if (!sbAuth || !sbAuth.accessToken || !memSbAnonKey) {
          renderConnectingView('Please sign in to TableBot with your Supabase account to use the free AI Assistant.');
          return;
        }
        memToken = sbAuth.accessToken;
        memExpiresAt = Date.now() + 55 * 60 * 1000;

        fetchApi('/api/admin-ai/user-session', {
          method: 'POST',
          headers: authHeaders(true),
          body: JSON.stringify({}),
        })
          .then(parseJsonResponse)
          .then(function (res) {
            if (res.status === 404 || res.status === 502 || res.status === 503) {
              renderConnectingView('The free Supabase Edge Function is not deployed yet at ' + memBackendBase + '. Deploy supabase/functions/tablebot-ai/index.ts to your Supabase Free project and set GEMINI_API_KEY in Edge Function Secrets.');
              return;
            }
            if (res.data && res.data.source === '@supabase/server') {
              clearMemSession(false);
              renderConnectingView('tablebot-ai is currently running Supabase\'s default starter template (@supabase/server) instead of the TableBot AI code. Open Supabase Dashboard → Edge Functions → tablebot-ai → Code, replace ALL code with supabase/functions/tablebot-ai/index.ts, turn OFF Verify JWT, and click Deploy.');
              return;
            }
            if (!res.data || !res.data.ok) {
              clearMemSession(false);
              var sessErr = (res.data && (res.data.error || res.data.message)) || ('AI backend returned HTTP ' + res.status + '.');
              renderConnectingView(sessErr);
              return;
            }
            memIsAdmin = Boolean(res.data.isAdmin);
            memOwnerId = res.data.ownerId || '';
            memOwnerLabel = res.data.ownerLabel || '';
            memAiConfigured = res.data.aiConfigured !== false;
            memStorageMode = res.data.storageMode === 'cloud' ? 'cloud' : 'device';
            memVoiceMode = res.data.voiceMode || 'device_free_web_speech';
            memMenuOpen = isDesktopLayout();
            memView = 'chat';
            renderAppShell();
            loadPreferences(function () {
              if (memView === 'chat' || memView === 'voice' || memView === 'language') renderAppShell();
            });
            loadConversations('', function () { if (memView === 'history') renderMainArea(); });
            loadBookmarks('', function () { if (memView === 'chat' || memView === 'saved') renderMainArea(); });
          })
          .catch(function () {
            renderConnectingView('Could not reach the free Supabase Edge Function at ' + memBackendBase + '. Confirm tablebot-ai is deployed to your Supabase Free project.');
          });
        return;
      }

      if (isGithubPagesHost() && !edgeFromSb) {
        renderConnectingView('Connect your free Supabase project in Cloud Sync and sign in first. TableBot AI runs free directly on your Supabase Edge Function (no Cloud Run or billing needed).');
        return;
      }

      // Local / workspace preview Express backend
      memBackendMode = 'express';
      memBackendBase = '';
      memStorageMode = 'cloud';
      if (!sbAuth || !sbAuth.accessToken || !sbAuth.supabaseUrl || !sbAuth.supabaseAnonKey) {
        renderLockedView();
        fetchApi('/api/admin-ai/status', { cache: 'no-store' })
          .then(parseJsonResponse)
          .then(function (res) {
            if (!res.ok && res.status >= 400) {
              renderConnectingView('AI backend returned HTTP ' + res.status + '. Please confirm the backend is running.');
              return;
            }
            var st = res && res.data;
            if (st && st.ok) {
              var prevMode = memAuthMode;
              memAuthMode = st.authMode || 'workspace_cyber_pin';
              memAiConfigured = st.aiConfigured !== false;
              var curInp = document.getElementById('tb-ai-pin-inp');
              var hasTyped = Boolean(curInp && curInp.value);
              if (!hasValidMemToken() && panelEl && !hasTyped && prevMode !== memAuthMode) {
                renderLockedView();
              }
            }
          })
          .catch(function () {
            renderConnectingView(t('netErr'));
          });
        return;
      }

      fetchApi('/api/admin-ai/user-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sbAuth),
      })
        .then(parseJsonResponse)
        .then(function (res) {
          if (res.status === 404 || res.status === 502 || res.status === 503) {
            renderConnectingView('AI backend returned HTTP ' + res.status + '. Please confirm the backend is running.');
            return;
          }
          if (!res.data || !res.data.ok || !res.data.token) {
            renderLockedView((res.data && res.data.error) || t('netErr'));
            return;
          }
          memToken = res.data.token;
          memExpiresAt = Number(res.data.expiresAt) || (Date.now() + 3600000);
          memIsAdmin = Boolean(res.data.isAdmin);
          memOwnerLabel = res.data.ownerLabel || '';
          memAiConfigured = res.data.aiConfigured !== false;
          if (res.data.preferences) {
            var p = res.data.preferences;
            memPrefs.language = p.language === 'am' ? 'am' : 'en';
            memPrefs.voiceInputEnabled = p.voiceInputEnabled !== false;
            memPrefs.voiceOutputEnabled = Boolean(p.voiceOutputEnabled);
            memPrefs.voiceLang = normalizeVoiceLang(p.voiceLang);
            memPrefs.voiceRate = Number(p.voiceRate) || 1;
            saveCachedLang(memPrefs.language);
          }
          memMenuOpen = isDesktopLayout();
          memView = 'chat';
          renderAppShell();
          loadConversations('', function () { if (memView === 'history') renderMainArea(); });
          loadBookmarks('', function () { if (memView === 'chat' || memView === 'saved') renderMainArea(); });
        })
        .catch(function () {
          renderConnectingView(t('netErr'));
        });
    });
  }

  window.__TB_ADMIN_AI__ = {
    open: open,
    close: safeClose,
    lock: function () { clearMemSession(true); safeClose(); },
  };
})();
