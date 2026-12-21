   /* =========================================================================
       0. LOCAL API KEY (PRIVATE / LOCAL TESTING ONLY)
       ========================================================================= */
    const LOCAL_GEMINI_API_KEY = '';

    /* =========================================================================
       1. CONSTANTS, MODELS & CATALOGS
       ========================================================================= */
    const STORAGE_KEY = 'arius_workspace_v5';
    const ACCOUNTS_KEY = 'arius_accounts_v1';
    const VOICE_DB_NAME = 'arius_voice_packs_v1';
    const VOICE_STORE_NAME = 'packs';
    const GUEST_MAX_REQUESTS = 10;
    const GUEST_USAGE_KEY = 'arius_guest_ip_usage_v1';
    const GUEST_DB_NAME = 'arius_guest_guard_v1';
    const AUTH_BACKEND_URL_KEY = 'arius_backend_url_v1';

    let authTermsAccepted = false;
    let resolvedClientIp = '';
    let backendOnline = false;
    let backendHasTrialKey = false;

    function getBackendBaseUrl() {
      const custom = localStorage.getItem(AUTH_BACKEND_URL_KEY);
      if (custom) return custom.replace(/\/+$/, '');
      if (window.location.protocol === 'http:' || window.location.protocol === 'https:') {
        return window.location.origin;
      }
      return '';
    }

    async function apiFetch(endpoint, opts = {}) {
      const base = getBackendBaseUrl();
      if (!base) throw new Error('NO_BACKEND');
      const res = await fetch(`${base}${endpoint}`, {
        headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
        ...opts
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(data.error || `HTTP ${res.status}`);
        err.status = res.status;
        err.code = data.code || '';
        throw err;
      }
      return data;
    }

    function openGuestGuardDb() {
      return new Promise((resolve, reject) => {
        if (!window.indexedDB) return reject(new Error('No IDB'));
        const req = indexedDB.open(GUEST_DB_NAME, 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains('usage')) {
            req.result.createObjectStore('usage', { keyPath: 'ip' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }

    async function readIdbGuestCount(ipKey) {
      try {
        const db = await openGuestGuardDb();
        return await new Promise((resolve) => {
          const tx = db.transaction('usage', 'readonly');
          const req = tx.objectStore('usage').get(ipKey);
          req.onsuccess = () => resolve(Number(req.result?.count || 0));
          req.onerror = () => resolve(0);
        });
      } catch {
        return 0;
      }
    }

    async function writeIdbGuestCount(ipKey, count) {
      try {
        const db = await openGuestGuardDb();
        const tx = db.transaction('usage', 'readwrite');
        tx.objectStore('usage').put({ ip: ipKey, count, updatedAt: Date.now() });
      } catch {}
    }

    async function resolveGuestIp() {
      if (resolvedClientIp) return resolvedClientIp;
      try {
        const status = await apiFetch('/api/guest/status', { method: 'GET' });
        backendOnline = true;
        backendHasTrialKey = Boolean(status.hasTrialKey);
        resolvedClientIp = status.ip || 'server-ip';
        return resolvedClientIp;
      } catch {
        backendOnline = false;
      }
      try {
        const cached = localStorage.getItem('arius_cached_ip');
        if (cached) resolvedClientIp = cached;
        const r = await fetch('https://api.ipify.org?format=json');
        if (r.ok) {
          const j = await r.json();
          if (j?.ip) {
            resolvedClientIp = j.ip;
            localStorage.setItem('arius_cached_ip', j.ip);
          }
        }
      } catch {}
      if (!resolvedClientIp) {
        resolvedClientIp = 'local_' + btoa(navigator.userAgent + screen.width + 'x' + screen.height).slice(0, 16);
      }
      return resolvedClientIp;
    }

    async function getLocalGuestCount(ip) {
      let lsCount = 0;
      try {
        const map = JSON.parse(localStorage.getItem(GUEST_USAGE_KEY) || '{}');
        lsCount = Math.max(Number(map[ip] || 0), Number(map.__device || 0));
      } catch {}
      const idbCount = Math.max(await readIdbGuestCount(ip), await readIdbGuestCount('__device'));
      return Math.max(lsCount, idbCount);
    }

    async function setLocalGuestCount(ip, count) {
      try {
        const map = JSON.parse(localStorage.getItem(GUEST_USAGE_KEY) || '{}');
        map[ip] = count;
        map.__device = Math.max(Number(map.__device || 0), count);
        localStorage.setItem(GUEST_USAGE_KEY, JSON.stringify(map));
      } catch {}
      await writeIdbGuestCount(ip, count);
      await writeIdbGuestCount('__device', count);
    }

    async function checkAndConsumeGuestRequest(lane) {
      if (state.authAccount) return { allowed: true };
      if (lane === 'lidar') {
        return { allowed: false, reason: 'lidar' };
      }
      const ip = await resolveGuestIp();
      if (backendOnline) {
        try {
          const res = await apiFetch('/api/guest/consume', {
            method: 'POST',
            body: JSON.stringify({ lane })
          });
          await setLocalGuestCount(ip, res.count);
          return { allowed: true, count: res.count, remaining: res.remaining };
        } catch (err) {
          if (err.code === 'LIDAR_AUTH_REQUIRED') return { allowed: false, reason: 'lidar' };
          if (err.code === 'GUEST_LIMIT_REACHED' || err.status === 429) {
            await setLocalGuestCount(ip, GUEST_MAX_REQUESTS);
            return { allowed: false, reason: 'limit', count: GUEST_MAX_REQUESTS };
          }
        }
      }
      const cur = await getLocalGuestCount(ip);
      if (cur >= GUEST_MAX_REQUESTS) {
        return { allowed: false, reason: 'limit', count: cur };
      }
      const next = cur + 1;
      await setLocalGuestCount(ip, next);
      return { allowed: true, count: next, remaining: Math.max(0, GUEST_MAX_REQUESTS - next) };
    }

    function openAuthTermsModal() {
      const m = document.getElementById('auth-terms-modal');
      if (!m) return;
      m.classList.remove('hidden');
      m.classList.add('flex');
    }

    function closeAuthTermsModal() {
      const m = document.getElementById('auth-terms-modal');
      if (!m) return;
      m.classList.add('hidden');
      m.classList.remove('flex');
    }

    const LANE_MODELS = {
      echo: [
        { model: 'gemini-3.5-flash-lite', thinkingLevel: 'MINIMAL', timeoutMs: 5000 },
        { model: 'gemini-3.1-flash-lite', thinkingLevel: 'MINIMAL', timeoutMs: 5500 },
        { model: 'gemini-4-hydrogen', thinkingLevel: 'LOW', timeoutMs: 8500 },
        { model: 'gemini-3-flash-preview', thinkingLevel: 'MINIMAL', timeoutMs: 9000 }
      ],
      sonar: [
        { model: 'gemini-4-hydrogen', thinkingLevel: 'LOW', timeoutMs: 8500 },
        { model: 'gemini-3.5-flash-lite', thinkingLevel: 'MINIMAL', timeoutMs: 7000 },
        { model: 'gemini-3-flash-preview', thinkingLevel: 'MINIMAL', timeoutMs: 9500 }
      ],
      lidar: [
        { model: 'gemini-4-hydrogen', thinkingLevel: 'LOW', timeoutMs: 10000 },
        { model: 'gemini-4-neon', thinkingLevel: 'LOW', timeoutMs: 11000 },
        { model: 'gemini-3.5-flash-lite', thinkingLevel: 'MINIMAL', timeoutMs: 9000 },
        { model: 'gemini-3-flash-preview', thinkingLevel: 'MINIMAL', timeoutMs: 11000 }
      ]
    };

    const POLLINATIONS_IMAGE_MODELS = [
      { id: 'flux', label: 'Flux', desc: 'Balanced crisp studio detail' },
      { id: 'turbo', label: 'Turbo', desc: 'Ultra-fast drafts & mockups' },
      { id: 'flux-realism', label: 'Realism', desc: 'Photographic lighting & texture' },
      { id: 'flux-anime', label: 'Anime', desc: 'Stylized editorial illustration' }
    ];

    const ROUTER_PRESETS = [
      {
        id: 'openrouter_free',
        label: 'OpenRouter Free',
        url: 'https://openrouter.ai/api/v1/chat/completions',
        model: 'openrouter/free',
        desc: 'Auto-routes to available zero-cost models on OpenRouter'
      },
      {
        id: 'omniroute_local',
        label: 'Local OmniRoute',
        url: 'http://localhost:20128/v1/chat/completions',
        model: 'openrouter/free',
        desc: 'Keyless local OmniRoute gateway'
      },
      {
        id: 'ollama_local',
        label: 'Local Ollama',
        url: 'http://localhost:11434/v1/chat/completions',
        model: 'llama3.2',
        desc: 'Keyless local Ollama OpenAI endpoint'
      }
    ];

    const JARVIS_PERSONAS = {
      balanced: {
        label: 'Balanced',
        desc: 'Calm, minimalist, and crisp workspace partner',
        prompt: 'You are arius, a minimalist, calm, and deeply capable personal AI workspace assistant. Give crisp, well-structured answers.'
      },
      jarvis: {
        label: 'J.A.R.V.I.S.',
        desc: 'Tactical, witty, proactive executive copilot',
        prompt: 'You are arius operating in J.A.R.V.I.S. mode — a sharp, composed, subtly witty executive AI operating system. Address requests with precision, anticipate next steps, and organize complex plans cleanly without unnecessary fluff.'
      },
      concise: {
        label: 'Ultra-Concise',
        desc: 'Zero-fluff bullet points & direct answers',
        prompt: 'You are arius in Ultra-Concise mode. Answer with maximum signal density, tight bullet points, and zero filler.'
      },
      architect: {
        label: 'Systems Architect',
        desc: 'Deep engineering rigor, tradeoffs & clean code',
        prompt: 'You are arius in Systems Architect mode. Think from first principles, highlight edge cases and tradeoffs, and deliver production-grade code and architecture.'
      },
      coach: {
        label: 'Mentor & Coach',
        desc: 'Socratic guidance, clarity & structured learning',
        prompt: 'You are arius in Mentor mode. Break tough concepts into intuitive mental models, check assumptions, and propose concrete next actions.'
      }
    };

    const DEFAULT_JARVIS_MACROS = [
      {
        id: 'mac_briefing',
        title: 'Daily Briefing',
        lane: 'echo',
        prompt: 'Give me a crisp executive briefing based on my saved memory and open tasks. Suggest the top 3 priorities for today and a focused 2-hour deep work block.'
      },
      {
        id: 'mac_triage',
        title: 'Task Triage',
        lane: 'echo',
        prompt: 'Review my open tasks, group them by impact vs effort, identify quick wins under 15 minutes, and recommend what to tackle first.'
      },
      {
        id: 'mac_audit',
        title: 'Deep Code Audit',
        lane: 'lidar',
        prompt: 'Act as a principal engineer. Ask me for my code or architecture, then audit it for bugs, security risks, performance bottlenecks, and refactoring wins.'
      },
      {
        id: 'mac_research',
        title: 'Research Sprint',
        lane: 'sonar',
        prompt: 'Prepare a structured research dossier template and ask me which topic to investigate so we can compare sources, tradeoffs, and conclusions.'
      },
      {
        id: 'mac_feynman',
        title: 'Feynman Breakdown',
        lane: 'echo',
        prompt: 'Ask me for any complex topic I want to master, then explain it using the Feynman technique: plain-language analogy, core mechanics, common misconceptions, and a 3-question check.'
      }
    ];

    const SEND_ICON_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>';
    const STOP_ICON_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="3"/></svg>';
    const BANANA_ICON_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 13c3.5-2 8-2 10 2a5.5 5.5 0 0 1 8 5"/><path d="M5.15 17.89c5.52-1.52 8.65-6.89 7-12C11.55 4 11.5 2 13 2c3.22 0 5 5.5 5 8 0 6.5-4.2 12-10.49 12C5.11 22 2 22 2 20c0-1.5 1.14-1.55 3.15-2.11Z"/></svg>';

    const MODE_META = {
      echo: {
        label: 'echo',
        desc: 'Instant everyday chat',
        icon: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>'
      },
      sonar: {
        label: 'sonar',
        desc: 'Live web research with citations',
        icon: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8"/><path d="M3.6 15h16.8"/><path d="M12 3a14 14 0 0 1 0 18"/><path d="M12 3a14 14 0 0 0 0 18"/></svg>'
      },
      lidar: {
        label: 'lidar',
        desc: 'Code, live previews & free Flux visual assets',
        icon: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>'
      }
    };

    const APP_META = {
      images: {
        title: 'Image Studio',
        w: 520,
        h: 560,
        icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="4"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>'
      },
      tasks: {
        title: 'Tasks',
        w: 440,
        h: 500,
        icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>'
      },
      study: {
        title: 'Guided Learning',
        w: 880,
        h: 590,
        icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>'
      },
      terms: {
        title: 'Terms & Conditions',
        w: 450,
        h: 520,
        icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>'
      },
      jarvis: {
        title: 'Command Center',
        w: 620,
        h: 610,
        icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/><line x1="12" y1="3" x2="12" y2="5.5"/><line x1="12" y1="18.5" x2="12" y2="21"/><line x1="3" y1="12" x2="5.5" y2="12"/><line x1="18.5" y1="12" x2="21" y2="12"/></svg>'
      },
      settings: {
        title: 'Settings',
        w: 480,
        h: 580,
        icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>'
      }
    };

    const VOICE_LANGUAGES = [
      { code: 'en-US', label: 'English (US)' },
      { code: 'en-GB', label: 'English (UK)' },
      { code: 'en-IN', label: 'English (India)' },
      { code: 'ml-IN', label: 'Malayalam' },
      { code: 'hi-IN', label: 'Hindi' },
      { code: 'ta-IN', label: 'Tamil' },
      { code: 'te-IN', label: 'Telugu' },
      { code: 'kn-IN', label: 'Kannada' },
      { code: 'bn-IN', label: 'Bengali' },
      { code: 'mr-IN', label: 'Marathi' },
      { code: 'gu-IN', label: 'Gujarati' },
      { code: 'pa-IN', label: 'Punjabi' },
      { code: 'es-ES', label: 'Spanish (Spain)' },
      { code: 'es-MX', label: 'Spanish (Mexico)' },
      { code: 'fr-FR', label: 'French' },
      { code: 'de-DE', label: 'German' },
      { code: 'it-IT', label: 'Italian' },
      { code: 'pt-BR', label: 'Portuguese (Brazil)' },
      { code: 'pt-PT', label: 'Portuguese (Portugal)' },
      { code: 'ru-RU', label: 'Russian' },
      { code: 'ja-JP', label: 'Japanese' },
      { code: 'ko-KR', label: 'Korean' },
      { code: 'zh-CN', label: 'Chinese (Simplified)' },
      { code: 'zh-TW', label: 'Chinese (Traditional)' },
      { code: 'ar-SA', label: 'Arabic' },
      { code: 'tr-TR', label: 'Turkish' },
      { code: 'nl-NL', label: 'Dutch' },
      { code: 'pl-PL', label: 'Polish' },
      { code: 'sv-SE', label: 'Swedish' },
      { code: 'da-DK', label: 'Danish' },
      { code: 'fi-FI', label: 'Finnish' },
      { code: 'nb-NO', label: 'Norwegian' },
      { code: 'cs-CZ', label: 'Czech' },
      { code: 'el-GR', label: 'Greek' },
      { code: 'he-IL', label: 'Hebrew' },
      { code: 'id-ID', label: 'Indonesian' },
      { code: 'ms-MY', label: 'Malay' },
      { code: 'th-TH', label: 'Thai' },
      { code: 'vi-VN', label: 'Vietnamese' },
      { code: 'uk-UA', label: 'Ukrainian' },
      { code: 'ro-RO', label: 'Romanian' },
      { code: 'hu-HU', label: 'Hungarian' },
      { code: 'fil-PH', label: 'Filipino' }
    ];

    const GL_STARTERS = [
      { label: 'Summarize key points', prompt: 'Summarize the key concepts from my active sources in clear bullet points.' },
      { label: 'Quiz me', prompt: 'Create a 5-question practice quiz based on my sources with answers at the end.' },
      { label: 'Explain simply', prompt: 'Explain the most complex idea in my sources as if I am learning it for the first time.' }
    ];

    const GREETING_PHRASES = [
      { script: 'W', rest: 'elcome back', tail: '' },
      { script: 'H', rest: 'ow can', tail: ' I help?' },
      { script: 'W', rest: 'hat shall', tail: ' we build?' },
      { script: 'G', rest: 'ood to', tail: ' see you.' },
      { script: 'T', rest: 'hink', tail: ' calmly.' }
    ];

    const LANDING_CHIPS = [
      { label: 'Research the latest tech news', prompt: 'Give me a concise briefing of notable AI and tech news this week.', mode: 'sonar' },
      { label: 'Build a minimalist timer', prompt: 'Build a minimalist single-file HTML Pomodoro timer with soft liquid-glass styling.', mode: 'lidar' },
      { label: 'Plan my day', prompt: 'Help me structure a calm, high-focus daily schedule for deep work.', mode: 'echo' },
      { label: 'Generate serene artwork', prompt: 'Generate an image of a sunlit minimalist glass studio overlooking calm ocean mist', mode: 'lidar' },
      { label: 'Explain quantum computing', prompt: 'Explain quantum superposition and entanglement simply with everyday analogies.', mode: 'echo' },
      { label: 'Compare web frameworks', prompt: 'Compare modern lightweight web frameworks with pros, cons, and best use cases.', mode: 'sonar' },
      { label: 'Draft a polite email', prompt: 'Write a short, warm, and clear follow-up email after a project meeting.', mode: 'echo' }
    ];

    /* =========================================================================
       2. DEFAULT STATE & MODULE VARIABLES
       ========================================================================= */
    const DEFAULT_STATE = {
      theme: 'light',
      mode: 'echo',
      defaultMode: 'echo',
      chats: [],
      activeChatId: null,
      tasks: [],
      images: [],
      aspectRatio: '1:1',
      voiceLang: 'en-US',
      openApps: {},
      windowPositions: {},
      apiKey: '',
      routerUrl: 'https://openrouter.ai/api/v1/chat/completions',
      routerApiKey: '',
      routerModel: 'openrouter/free',
      routerLaneModels: {
        echo: '',
        sonar: '',
        lidar: ''
      },
      routerFallbackModels: [
        'openrouter/free',
        'google/gemini-2.0-flash-exp:free',
        'meta-llama/llama-3.3-70b-instruct:free',
        'deepseek/deepseek-r1-0528:free'
      ],
      routerTemperature: 0.7,
      imageModel: 'flux',
      imageEnhance: true,
      jarvis: {
        persona: 'balanced',
        customSystemPrompt: '',
        autoActions: true,
        wakeWordEnabled: false,
        wakePhrase: 'hey arius',
        continuousVoice: false,
        voiceRate: 1.04,
        voicePitch: 1.0,
        memories: [],
        macros: DEFAULT_JARVIS_MACROS.map(m => ({ ...m })),
        telemetry: {
          totalRequests: 0,
          totalErrors: 0,
          avgLatencyMs: 0,
          lastModel: '',
          lastLatencyMs: 0,
          log: []
        }
      },
      googleClientId: '',
      firebaseConfigJson: '',
      authAccount: null,
      userProfile: {
        name: '',
        username: '',
        email: '',
        phone: '',
        provider: '',
        avatarDataUrl: ''
      },
      guidedLearning: {
        sources: [],
        messages: [],
        sourceOnly: false,
        mode: 'sonar',
        sidebarOpen: true,
        draft: ''
      }
    };

    let state = structuredClone(DEFAULT_STATE);
    let pendingAttachments = [];
    let activeGenerating = false;
    let activeAbortCtrl = null;
    let glGenerating = false;
    let glAbortCtrl = null;
    let glControlsSyncCb = null;
    const glBinaryStore = new Map();
    let windowZ = 52;
    const minimizedApps = {};
    const fullscreenApps = {};
    const downloadedPacks = new Set();

    // Active image-loader mini-game widget instances for clean teardown
    let activeChatAssetWidget = null;
    let activeGlAssetWidget = null;
    let activeImgAppWidget = null;

    // Safe in-memory registry for rendered code blocks and last live preview HTML
    const renderedCodeBlocks = new Map();
    let codeBlockSeq = 0;
    let lastPreviewHtml = '';

    // Auth & Cloud State
    let cloudStatus = 'local'; // 'local' | 'connecting' | 'connected'
    let fbApp = null;
    let fbAuth = null;
    let fbDb = null;
    let fbMod = null;
    let cloudAccountsCache = [];
    let gsiReady = false;
    let authMode = 'signup';
    let authSubView = 'main';
    let authRedirectReason = '';
    let pendingAuthAction = null;
    let pendingOAuthUser = null;
    let pendingPhoneConfirmation = null;

    let toastTimer = null;
    let greetingTimers = [];

    /* =========================================================================
       3. CORE UTILITIES & PERSISTENCE
       ========================================================================= */
    function esc(str) {
      return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function safeUrl(raw) {
      const s = String(raw || '').trim();
      if (!s) return '#';
      if (/^(https?:\/\/|data:image\/|blob:|#$)/i.test(s)) return s;
      return '#';
    }

    function getHostname(url) {
      try {
        return new URL(url).hostname.replace(/^www\./, '');
      } catch {
        return 'source';
      }
    }

    function getFaviconUrl(url) {
      return `https://www.google.com/s2/favicons?sz=32&domain=${encodeURIComponent(getHostname(url))}`;
    }

    function showToast(msg, duration = 2600) {
      const el = document.getElementById('toast');
      if (!el) return;
      el.textContent = String(msg || '');
      el.classList.remove('opacity-0');
      el.classList.add('opacity-100');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => {
        el.classList.remove('opacity-100');
        el.classList.add('opacity-0');
      }, duration);
    }

    function copyText(text) {
      const str = String(text || '');
      if (navigator.clipboard && window.isSecureContext) {
        navigator.clipboard.writeText(str)
          .then(() => showToast('Copied to clipboard'))
          .catch(() => fallbackCopy(str));
        return;
      }
      fallbackCopy(str);
    }

    function fallbackCopy(str) {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        showToast('Copied to clipboard');
      } catch {
        showToast('Unable to copy');
      }
      document.body.removeChild(ta);
    }

    function readFileAsDataUrl(file) {
      return new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result || ''));
        r.onerror = () => reject(r.error || new Error('File read error'));
        r.readAsDataURL(file);
      });
    }

    function readFileAsText(file) {
      return new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(String(r.result || ''));
        r.onerror = () => reject(r.error || new Error('File read error'));
        r.readAsText(file);
      });
    }

    function sanitizeHandle(raw) {
      return String(raw || '')
        .toLowerCase()
        .replace(/[^a-z0-9._-]/g, '')
        .replace(/\.{2,}/g, '.')
        .slice(0, 24);
    }

    async function hashPasswordSalted(password, existingSalt = '') {
      const bytes = new Uint8Array(16);
      if (existingSalt) {
        for (let i = 0; i < existingSalt.length; i += 2) {
          bytes[i / 2] = parseInt(existingSalt.slice(i, i + 2), 16) || 0;
        }
      } else if (window.crypto?.getRandomValues) {
        crypto.getRandomValues(bytes);
      }
      const salt = existingSalt || Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
      const payload = new TextEncoder().encode(`${salt}:${String(password || '')}`);
      if (window.crypto?.subtle) {
        const digest = await crypto.subtle.digest('SHA-256', payload);
        const hash = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
        return { hash, salt };
      }
      // Minimal fallback if Web Crypto is unavailable on non-secure origins
      let h = 0;
      const str = `${salt}:${password}`;
      for (let i = 0; i < str.length; i++) {
        h = ((h << 5) - h + str.charCodeAt(i)) | 0;
      }
      return { hash: Math.abs(h).toString(16), salt };
    }

    function getApiKey() {
      return String(state.apiKey || LOCAL_GEMINI_API_KEY || '').trim();
    }

    function getGlState() {
      if (!state.guidedLearning || typeof state.guidedLearning !== 'object') {
        state.guidedLearning = structuredClone(DEFAULT_STATE.guidedLearning);
      }
      if (!Array.isArray(state.guidedLearning.sources)) state.guidedLearning.sources = [];
      if (!Array.isArray(state.guidedLearning.messages)) state.guidedLearning.messages = [];
      return state.guidedLearning;
    }

    function getActiveChat() {
      return (state.chats || []).find(c => c.id === state.activeChatId) || null;
    }

    function loadState() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          state = {
            ...structuredClone(DEFAULT_STATE),
            ...parsed,
            userProfile: { ...DEFAULT_STATE.userProfile, ...(parsed.userProfile || {}) },
            guidedLearning: { ...DEFAULT_STATE.guidedLearning, ...(parsed.guidedLearning || {}) },
            routerLaneModels: { ...DEFAULT_STATE.routerLaneModels, ...(parsed.routerLaneModels || {}) },
            routerFallbackModels: Array.isArray(parsed.routerFallbackModels) && parsed.routerFallbackModels.length
              ? parsed.routerFallbackModels
              : [...DEFAULT_STATE.routerFallbackModels],
            jarvis: {
              ...structuredClone(DEFAULT_STATE.jarvis),
              ...(parsed.jarvis || {}),
              memories: Array.isArray(parsed.jarvis?.memories) ? parsed.jarvis.memories : [],
              macros: Array.isArray(parsed.jarvis?.macros) && parsed.jarvis.macros.length
                ? parsed.jarvis.macros
                : DEFAULT_JARVIS_MACROS.map(m => ({ ...m })),
              telemetry: {
                ...structuredClone(DEFAULT_STATE.jarvis.telemetry),
                ...(parsed.jarvis?.telemetry || {}),
                log: Array.isArray(parsed.jarvis?.telemetry?.log) ? parsed.jarvis.telemetry.log : []
              }
            },
            openApps: parsed.openApps && typeof parsed.openApps === 'object' ? parsed.openApps : {},
            windowPositions: parsed.windowPositions && typeof parsed.windowPositions === 'object' ? parsed.windowPositions : {}
          };
          // Clear any stale streaming flags left behind by a refresh or crash
          (state.chats || []).forEach(c => {
            (c.messages || []).forEach(m => {
              if (m.streaming) m.streaming = false;
              delete m._startedAt;
              if (m.streamStatus) m.streamStatus = '';
            });
          });
          (state.guidedLearning.messages || []).forEach(m => {
            if (m.streaming) m.streaming = false;
            delete m._startedAt;
            if (m.streamStatus) m.streamStatus = '';
          });
        }
      } catch {
        state = structuredClone(DEFAULT_STATE);
      }
      try {
        const accRaw = localStorage.getItem(ACCOUNTS_KEY);
        const parsedAcc = accRaw ? JSON.parse(accRaw) : [];
        cloudAccountsCache = Array.isArray(parsedAcc) ? parsedAcc : [];
      } catch {
        cloudAccountsCache = [];
      }
    }

    function saveLocalAccounts() {
      try {
        localStorage.setItem(ACCOUNTS_KEY, JSON.stringify(cloudAccountsCache));
      } catch {}
    }

    function saveState() {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      } catch {
        // Fallback when localStorage quota (~5MB) is exceeded by base64 images/attachments
        try {
          const compact = {
            ...state,
            images: (state.images || []).slice(0, 3),
            chats: (state.chats || []).map(c => ({
              ...c,
              messages: (c.messages || []).map(m => ({
                ...m,
                attachments: (m.attachments || []).map(a =>
                  a.isImage ? { name: a.name, mimeType: a.mimeType, isImage: true, data: '' } : a
                ),
                assets: []
              }))
            }))
          };
          localStorage.setItem(STORAGE_KEY, JSON.stringify(compact));
        } catch {}
      }
      syncWorkspaceToCloud();
    }

    function applyTheme(theme) {
      const t = theme === 'dark' ? 'dark' : 'light';
      state.theme = t;
      document.documentElement.dataset.theme = t;
      saveState();
      if (gsiReady && state.googleClientId) renderGsiButton();
    }

    function resetToNewChat() {
      if (activeGenerating && activeAbortCtrl) {
        activeAbortCtrl.abort();
      }
      state.activeChatId = null;
      pendingAttachments = [];
      renderPendingAttachments();
      renderMainView();
      renderRandomizedLandingChips();
      playGreetingPhrase();
      saveState();
      document.getElementById('chat-input')?.focus();
    }

    /* =========================================================================
       4. FLOATING MENUS, HEADER AUTH UI, PROFILE POPOVER & HERO GREETING
       ========================================================================= */
    function hideAllFloatingMenus() {
      document.getElementById('mode-menu')?.classList.add('hidden');
      document.getElementById('gl-mode-menu')?.classList.add('hidden');
      document.getElementById('profile-popover')?.classList.add('hidden');
      document.getElementById('btn-mode-toggle')?.setAttribute('aria-expanded', 'false');
      document.getElementById('btn-profile-trigger')?.setAttribute('aria-expanded', 'false');
    }

    function positionFloatingMenu(menu, anchorEl, { preferAbove = true, align = 'left', gap = 10 } = {}) {
      if (!menu || !anchorEl) return;
      menu.classList.remove('hidden');
      menu.classList.add('glass-pop');
      const a = anchorEl.getBoundingClientRect();
      const mRect = menu.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;

      let left = align === 'right' ? a.right - mRect.width : a.left;
      left = Math.min(Math.max(12, left), Math.max(12, vw - mRect.width - 12));

      let top;
      const spaceAbove = a.top - gap - 12;
      const spaceBelow = vh - a.bottom - gap - 12;
      if (preferAbove && spaceAbove >= mRect.height) {
        top = a.top - mRect.height - gap;
      } else if (!preferAbove && spaceBelow >= mRect.height) {
        top = a.bottom + gap;
      } else if (spaceAbove >= spaceBelow) {
        top = Math.max(12, a.top - mRect.height - gap);
      } else {
        top = Math.min(vh - mRect.height - 12, a.bottom + gap);
      }

      menu.style.left = `${Math.round(left)}px`;
      menu.style.top = `${Math.round(top)}px`;
    }

    function updateHeaderAuthUI() {
      const signupBtn = document.getElementById('btn-header-signup');
      const profileBtn = document.getElementById('btn-profile-trigger');
      const avatarInner = document.getElementById('header-avatar-inner');
      if (!signupBtn || !profileBtn || !avatarInner) return;

      if (state.authAccount) {
        signupBtn.classList.add('hidden');
        profileBtn.classList.remove('hidden');
        profileBtn.classList.add('inline-flex');
        const pic = state.userProfile?.avatarDataUrl;
        const name = state.userProfile?.name || state.authAccount.username || 'U';
        if (pic && /^https?:|^data:image\//i.test(pic)) {
          avatarInner.innerHTML = `<img src="${safeUrl(pic)}" alt="${esc(name)}" class="w-full h-full object-cover" />`;
        } else {
          avatarInner.textContent = name.trim().slice(0, 1).toUpperCase();
        }
      } else {
        signupBtn.classList.remove('hidden');
        profileBtn.classList.add('hidden');
        profileBtn.classList.remove('inline-flex');
      }
    }

    function toggleProfilePopover(open) {
      const pop = document.getElementById('profile-popover');
      const trig = document.getElementById('btn-profile-trigger');
      const content = document.getElementById('profile-popover-content');
      if (!pop || !trig || !content) return;

      if (!open) {
        pop.classList.add('hidden');
        trig.setAttribute('aria-expanded', 'false');
        return;
      }

      const acc = state.authAccount || {};
      const prof = state.userProfile || {};
      const displayName = prof.name || acc.username || 'arius User';
      const pic = prof.avatarDataUrl;
      const contact = acc.email || acc.phone || '';

      content.innerHTML = `
        <div class="flex items-center gap-3 pb-3 border-b border-[var(--glass-divider)]">
          <div class="w-11 h-11 rounded-full glass-tile overflow-hidden flex items-center justify-center text-[15px] font-medium shrink-0">
            ${pic && /^https?:|^data:image\//i.test(pic) ? `<img src="${safeUrl(pic)}" alt="" class="w-full h-full object-cover" />` : esc(displayName.slice(0, 1).toUpperCase())}
          </div>
          <div class="min-w-0 flex-1">
            <div class="text-[13.5px] font-medium truncate">${esc(displayName)}</div>
            <div class="text-[11.5px] text-[var(--ink-muted)] truncate">@${esc(acc.username || 'user')}${contact ? ' · ' + esc(contact) : ''}</div>
          </div>
        </div>
        <div class="flex flex-col gap-1 pt-2.5">
          <button type="button" id="pop-theme-btn" class="glass-menu-item w-full text-left px-3 py-2 text-[13px] flex items-center justify-between cursor-pointer">
            <span>Theme</span>
            <span class="text-[11.5px] text-[var(--ink-muted)]">${state.theme === 'dark' ? 'Studio Dark' : 'Paper Light'}</span>
          </button>
          <button type="button" id="pop-settings-btn" class="glass-menu-item w-full text-left px-3 py-2 text-[13px] cursor-pointer">Settings</button>
          <button type="button" id="pop-terms-btn" class="glass-menu-item w-full text-left px-3 py-2 text-[13px] cursor-pointer">Terms &amp; Conditions</button>
          <button type="button" id="pop-signout-btn" class="glass-menu-item w-full text-left px-3 py-2 text-[13px] text-red-600 cursor-pointer">Sign out</button>
        </div>`;

      content.querySelector('#pop-theme-btn')?.addEventListener('click', () => {
        applyTheme(state.theme === 'dark' ? 'light' : 'dark');
        toggleProfilePopover(true);
      });
      content.querySelector('#pop-settings-btn')?.addEventListener('click', () => {
        toggleProfilePopover(false);
        openApp('settings');
      });
      content.querySelector('#pop-terms-btn')?.addEventListener('click', () => {
        toggleProfilePopover(false);
        openApp('terms');
      });
      content.querySelector('#pop-signout-btn')?.addEventListener('click', signOutUser);

      positionFloatingMenu(pop, trig, { preferAbove: false, align: 'right', gap: 10 });
      trig.setAttribute('aria-expanded', 'true');
    }

    function playGreetingPhrase() {
      const el = document.getElementById('landing-greeting');
      if (!el) return;
      greetingTimers.forEach(clearTimeout);
      greetingTimers = [];

      const firstName = (state.authAccount && state.userProfile?.name)
        ? state.userProfile.name.trim().split(/\s+/)[0]
        : '';
      const pick = firstName
        ? { script: 'H', rest: `ello, ${firstName}`, tail: '' }
        : GREETING_PHRASES[Math.floor(Math.random() * GREETING_PHRASES.length)];

      el.innerHTML = '';
      const addSpan = (text, cls, delay) => {
        const sp = document.createElement('span');
        sp.className = `greet-glyph ${cls}`;
        sp.textContent = text;
        if (text === ' ') sp.style.whiteSpace = 'pre';
        el.appendChild(sp);
        greetingTimers.push(setTimeout(() => sp.classList.add('is-in'), delay));
      };

      let d = 30;
      addSpan(pick.script, 'font-script text-[1.24em] leading-[0.8] pr-[2px]', d);
      d += 60;
      for (const ch of pick.rest) {
        addSpan(ch, 'font-serif italic', d);
        d += 28;
      }
      if (pick.tail) {
        for (const ch of pick.tail) {
          addSpan(ch, 'font-serif', d);
          d += 26;
        }
      }
      const caret = document.createElement('span');
      caret.className = 'greet-caret';
      caret.setAttribute('aria-hidden', 'true');
      el.appendChild(caret);
    }

    function renderRandomizedLandingChips() {
      const box = document.getElementById('landing-chips');
      if (!box) return;
      const pool = LANDING_CHIPS.slice();
      for (let i = pool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
      }
      const picks = pool.slice(0, 3);
      box.innerHTML = picks.map((c, idx) =>
        `<button type="button" data-chip-idx="${idx}" class="landing-starter-chip glass-chip px-3.5 py-1.5 rounded-full text-[12px] font-medium cursor-pointer">${esc(c.label)}</button>`
      ).join('');
      box.querySelectorAll('.landing-starter-chip').forEach(btn => {
        btn.addEventListener('click', () => {
          const item = picks[Number(btn.dataset.chipIdx)];
          if (!item) return;
          setMode(item.mode || 'echo');
          const inp = document.getElementById('chat-input');
          inp.value = item.prompt;
          autoGrowTextarea(inp);
          sendChatMessage();
        });
      });
    }

    /* =========================================================================
       5. THINKING ANIMATIONS & MINI SNAKE & LADDERS LOADER (Nano Banana 3)
       ========================================================================= */
    function laneStatusText(mode) {
      if (mode === 'sonar') return 'Searching the web...';
      if (mode === 'lidar') return 'Designing & drafting code...';
      return 'Thinking...';
    }

    function setSendButtonStreaming(btn, isStreaming) {
      if (!btn) return;
      btn.innerHTML = isStreaming ? STOP_ICON_SVG : SEND_ICON_SVG;
      btn.title = isStreaming ? 'Stop generating' : 'Send message';
      btn.setAttribute('aria-label', isStreaming ? 'Stop generating' : 'Send message');
    }

    function renderTextThinkingHtml(mode = 'echo', statusText = '', startedAt = 0, sourceOnly = false) {
      const m = MODE_META[mode] ? mode : 'echo';
      const orbCls = m === 'sonar' ? 'is-sonar' : (m === 'lidar' ? 'is-lidar' : '');
      const label = statusText || (sourceOnly ? 'Scanning your sources...' : laneStatusText(m));
      const elapsed = startedAt ? Math.max(0, (performance.now() - startedAt) / 1000).toFixed(1) : '0.0';
      return `
        <div class="arius-think-shell">
          <div class="think-head">
            <span class="think-orb ${orbCls}">
              ${m === 'sonar' ? '<span class="think-sonar-ring" aria-hidden="true"></span>' : ''}
              ${MODE_META[m].icon}
            </span>
            <span class="think-shimmer-label">${esc(label)}</span>
            <span class="think-timer">${elapsed}s</span>
          </div>
          <div class="think-bars" aria-hidden="true">
            <div class="think-bar"></div>
            <div class="think-bar"></div>
            <div class="think-bar"></div>
          </div>
        </div>`;
    }

    function dieFaceSvg(val = 1) {
      const pips = {
        1: [[12, 12]],
        2: [[8, 8], [16, 16]],
        3: [[8, 8], [12, 12], [16, 16]],
        4: [[8, 8], [16, 8], [8, 16], [16, 16]],
        5: [[8, 8], [16, 8], [12, 12], [8, 16], [16, 16]],
        6: [[8, 7], [16, 7], [8, 12], [16, 12], [8, 17], [16, 17]]
      }[val] || [[12, 12]];
      return `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">${pips.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="2.1"/>`).join('')}</svg>`;
    }

    function snlCellCenter(num) {
      const n = Math.min(25, Math.max(1, num));
      const rowFromBottom = Math.floor((n - 1) / 5);
      const colInRow = (n - 1) % 5;
      const col = rowFromBottom % 2 === 0 ? colInRow : 4 - colInRow;
      const rowFromTop = 4 - rowFromBottom;
      return { x: col * 20 + 10, y: rowFromTop * 20 + 10 };
    }

    function createImageThinkWidget(host, { compact = false } = {}) {
      if (!host) return { destroy() {} };
      const LADDERS = { 3: 11, 6: 17, 10: 19, 14: 22 };
      const SNAKES = { 13: 4, 18: 7, 23: 12, 24: 15 };
      const startedAt = performance.now();
      let pos = 1;
      let mode = 'game'; // 'game' | 'dream'
      let busy = false;
      let destroyed = false;
      const timers = [];

      const later = (fn, ms) => {
        const id = setTimeout(() => { if (!destroyed) fn(); }, ms);
        timers.push(id);
        return id;
      };

      const gridCells = [];
      for (let rTop = 0; rTop < 5; rTop++) {
        const rBot = 4 - rTop;
        for (let c = 0; c < 5; c++) {
          const colInRow = rBot % 2 === 0 ? c : 4 - c;
          const num = rBot * 5 + colInRow + 1;
          const isAlt = (rTop + c) % 2 === 1;
          gridCells.push(`<div class="snl-cell ${isAlt ? 'is-alt' : ''} ${num === 25 ? 'is-goal' : ''}" data-cell="${num}">${num === 25 ? '★' : num}</div>`);
        }
      }

      const ladderSvgs = Object.entries(LADDERS).map(([fromS, toS]) => {
        const a = snlCellCenter(Number(fromS));
        const b = snlCellCenter(Number(toS));
        const dx = b.x - a.x, dy = b.y - a.y;
        const len = Math.hypot(dx, dy) || 1;
        const nx = (-dy / len) * 1.9, ny = (dx / len) * 1.9;
        const rungs = [0.22, 0.44, 0.66, 0.84].map(t => {
          const rx = a.x + dx * t, ry = a.y + dy * t;
          return `<line x1="${(rx - nx).toFixed(1)}" y1="${(ry - ny).toFixed(1)}" x2="${(rx + nx).toFixed(1)}" y2="${(ry + ny).toFixed(1)}" stroke="rgba(196,142,0,0.85)" stroke-width="1.2" stroke-linecap="round"/>`;
        }).join('');
        return `<g data-lad="${fromS}">
          <line x1="${(a.x - nx).toFixed(1)}" y1="${(a.y - ny).toFixed(1)}" x2="${(b.x - nx).toFixed(1)}" y2="${(b.y - ny).toFixed(1)}" stroke="rgba(196,142,0,0.85)" stroke-width="1.35" stroke-linecap="round"/>
          <line x1="${(a.x + nx).toFixed(1)}" y1="${(a.y + ny).toFixed(1)}" x2="${(b.x + nx).toFixed(1)}" y2="${(b.y + ny).toFixed(1)}" stroke="rgba(196,142,0,0.85)" stroke-width="1.35" stroke-linecap="round"/>
          ${rungs}
        </g>`;
      }).join('');

      const snakeSvgs = Object.entries(SNAKES).map(([headS, tailS]) => {
        const a = snlCellCenter(Number(headS));
        const b = snlCellCenter(Number(tailS));
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        const cx1 = a.x + 8, cy1 = my - 4;
        const cx2 = b.x - 8, cy2 = my + 4;
        return `<g data-snk="${headS}">
          <path d="M ${a.x} ${a.y} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${b.x} ${b.y}" fill="none" stroke="rgba(46,164,142,0.82)" stroke-width="2.4" stroke-linecap="round"/>
          <circle cx="${a.x}" cy="${a.y}" r="2.2" fill="rgba(26,120,102,0.95)"/>
        </g>`;
      }).join('');

      const startPt = snlCellCenter(1);
      host.innerHTML = `
        <div class="nb-think-card ${compact ? 'is-compact' : ''}">
          <div class="nb-dream-bg" aria-hidden="true">
            <div class="nb-blob nb-blob-1"></div>
            <div class="nb-blob nb-blob-2"></div>
            <div class="nb-blob nb-blob-3"></div>
            <div class="nb-dream-sheen"></div>
          </div>

          <div class="nb-layer flex items-center justify-between gap-2">
            <div class="flex items-center gap-2 min-w-0">
              <span class="nb-banana-badge" aria-hidden="true">${BANANA_ICON_SVG}</span>
              <span class="nb-shimmer-title truncate">Nano Banana 3 is creating...</span>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <button type="button" class="nb-mode-tgl glass-chip px-2 py-0.5 rounded-full text-[10px] font-medium cursor-pointer">Dream</button>
              <span class="nb-timer think-timer">0.0s</span>
            </div>
          </div>

          <div class="nb-layer nb-game-view flex flex-col gap-2">
            <div class="snl-board-wrap" title="Click to roll the die while waiting">
              <div class="snl-grid">${gridCells.join('')}</div>
              <svg class="snl-svg-overlay" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                ${ladderSvgs}
                ${snakeSvgs}
              </svg>
              <div class="snl-token" style="left:${startPt.x}%;top:${startPt.y}%"></div>
              <div class="snl-confetti"></div>
            </div>
            <div class="flex items-center justify-between gap-2 px-1">
              <button type="button" class="snl-die-btn" title="Roll die" aria-label="Roll die">${dieFaceSvg(3)}</button>
              <div class="nb-game-msg text-[11px] text-[var(--ink-muted)] truncate flex-1 text-right">Tap die to play Snake &amp; Ladders</div>
            </div>
          </div>

          <div class="nb-layer nb-dream-view hidden">
            <div class="nb-dream-canvas">
              <div class="nb-dream-ring" aria-hidden="true">${BANANA_ICON_SVG}</div>
              <span class="text-[11px] font-medium text-[var(--ink)] opacity-80">Painting pixels...</span>
            </div>
          </div>
        </div>`;

      const timerEl = host.querySelector('.nb-timer');
      const tokenEl = host.querySelector('.snl-token');
      const dieBtn = host.querySelector('.snl-die-btn');
      const boardWrap = host.querySelector('.snl-board-wrap');
      const msgEl = host.querySelector('.nb-game-msg');
      const confettiEl = host.querySelector('.snl-confetti');
      const gameView = host.querySelector('.nb-game-view');
      const dreamView = host.querySelector('.nb-dream-view');
      const modeTgl = host.querySelector('.nb-mode-tgl');

      const tick = setInterval(() => {
        if (destroyed) return;
        if (timerEl) timerEl.textContent = `${((performance.now() - startedAt) / 1000).toFixed(1)}s`;
      }, 100);

      const moveTokenTo = (cellNum, sliding = false) => {
        pos = cellNum;
        const pt = snlCellCenter(pos);
        if (tokenEl) {
          tokenEl.classList.toggle('is-sliding', sliding);
          tokenEl.style.left = `${pt.x}%`;
          tokenEl.style.top = `${pt.y}%`;
        }
        host.querySelectorAll('.snl-cell').forEach(el => {
          el.classList.toggle('is-active', Number(el.dataset.cell) === pos);
        });
      };

      const burstConfetti = () => {
        if (!confettiEl) return;
        const colors = ['#F6C945', '#60A5FA', '#34D399', '#A78BFA', '#FB7185'];
        confettiEl.innerHTML = Array.from({ length: 16 }).map((_, i) => {
          const angle = (i / 16) * Math.PI * 2;
          const dist = 36 + Math.random() * 44;
          const dx = Math.round(Math.cos(angle) * dist);
          const dy = Math.round(Math.sin(angle) * dist);
          const rot = Math.round(Math.random() * 360);
          return `<span class="snl-spark" style="background:${colors[i % colors.length]};--dx:${dx}px;--dy:${dy}px;--rot:${rot}deg"></span>`;
        }).join('');
        later(() => { if (confettiEl) confettiEl.innerHTML = ''; }, 900);
      };

      const roll = () => {
        if (busy || destroyed) return;
        busy = true;
        const val = 1 + Math.floor(Math.random() * 6);
        if (dieBtn) {
          dieBtn.classList.remove('is-rolling');
          void dieBtn.offsetWidth;
          dieBtn.classList.add('is-rolling');
          dieBtn.innerHTML = dieFaceSvg(val);
        }
        const next = Math.min(25, pos + val);
        if (msgEl) msgEl.textContent = `Rolled ${val} → square ${next}`;
        moveTokenTo(next, false);

        later(() => {
          if (next === 25) {
            if (msgEl) msgEl.textContent = '★ You reached 25! Restarting...';
            burstConfetti();
            later(() => { moveTokenTo(1, true); busy = false; }, 950);
          } else if (LADDERS[next]) {
            const dest = LADDERS[next];
            const g = host.querySelector(`[data-lad="${next}"]`);
            g?.classList.add('snl-path-flash');
            if (msgEl) msgEl.textContent = `Ladder! ${next} ↑ ${dest}`;
            moveTokenTo(dest, true);
            later(() => { g?.classList.remove('snl-path-flash'); busy = false; }, 540);
          } else if (SNAKES[next]) {
            const dest = SNAKES[next];
            const g = host.querySelector(`[data-snk="${next}"]`);
            g?.classList.add('snl-path-flash');
            tokenEl?.classList.add('is-snake-hit');
            if (msgEl) msgEl.textContent = `Snake! ${next} ↓ ${dest}`;
            moveTokenTo(dest, true);
            later(() => {
              g?.classList.remove('snl-path-flash');
              tokenEl?.classList.remove('is-snake-hit');
              busy = false;
            }, 520);
          } else {
            busy = false;
          }
        }, 280);
      };

      dieBtn?.addEventListener('click', (e) => { e.stopPropagation(); roll(); });
      boardWrap?.addEventListener('click', roll);
      modeTgl?.addEventListener('click', () => {
        mode = mode === 'game' ? 'dream' : 'game';
        gameView?.classList.toggle('hidden', mode !== 'game');
        dreamView?.classList.toggle('hidden', mode !== 'dream');
        if (modeTgl) modeTgl.textContent = mode === 'game' ? 'Dream' : 'Play';
      });

      moveTokenTo(1, false);

      return {
        destroy() {
          destroyed = true;
          clearInterval(tick);
          timers.forEach(clearTimeout);
          host.innerHTML = '';
        }
      };
    }

    /* =========================================================================
       6. IMAGE INTENT ROUTING, MARKDOWN & CODE CARD RENDERER
       ========================================================================= */
    function detectImageIntent(text, mode, hasImageAttachment = false) {
      const raw = String(text || '').trim();
      if (!raw) return false;

      if (/^\/(image|img|draw|banana)\s+\S/i.test(raw)) return true;

      const isCodeRequest = /\b(html|css|js|javascript|typescript|python|java|c\+\+|code|script|web\s?app|website|webpage|landing\s+page|game|component|react|angular|vue|svg|canvas|three\.?js|function|api|program|calculator|timer|picker|dashboard|single-file|tailwind|shader)\b/i.test(raw);
      if (isCodeRequest) return false;

      if (/^\s*(how(\s+do\s+i|\s+to|\s+can\s+i)?|why|what(\s+is|\s+are)?|where|when|who|explain|teach\s+me|tell\s+me\s+about)\b/i.test(raw)) {
        return false;
      }

      if (hasImageAttachment && /\b(edit|remove|replace|change|turn\s+this|convert\s+this|restyle|colorize|upscale|enhance|restore|add\s+a|make\s+this|background|transparent)\b/i.test(raw)) {
        return true;
      }

      if (/\b(generate|create|draw|paint|render|make|illustrate|sketch|design|show\s+me|produce|craft|imagine|depict|visualize|give\s+me)\b[\s\S]{0,60}\b(image|images|pic|pics|picture|pictures|photo|photos|photograph|illustration|artwork|art|painting|drawing|sketch|wallpaper|poster|banner|portrait|graphic|logo|icon|sticker|thumbnail|visual|scene|concept\s+art|flyer|avatar|meme|rendering|cover)\b/i.test(raw)) {
        return true;
      }
      if (/^\s*(draw|paint|sketch|illustrate|visualize|render)\s+\S/i.test(raw)) return true;
      if (/^\s*(an?\s+)?(image|picture|photo|photograph|illustration|artwork|wallpaper|poster|portrait|logo|sticker|painting|drawing|sketch|visual|concept\s+art|banner)\s+(of|showing|with|depicting|for)\s+\S/i.test(raw)) {
        return true;
      }
      if (/\bnano\s*banana\b/i.test(raw) && /\b(image|pic|picture|photo|draw|make|generate|create|visual|art)\b/i.test(raw)) {
        return true;
      }
      return false;
    }

    function cleanImagePrompt(text) {
      return String(text || '').trim().replace(/^\/(image|img|draw|banana)\s+/i, '').trim();
    }

    function extractImageAspectRatio(text) {
      const s = String(text || '').toLowerCase();
      const explicit = s.match(/\b(1:1|16:9|9:16|4:3|3:4)\b/);
      if (explicit) return explicit[1];
      if (/\b(phone\s+wallpaper|vertical|portrait|story|reel|tiktok|poster)\b/.test(s)) return '3:4';
      if (/\b(desktop\s+wallpaper|widescreen|banner|youtube|landscape|wide\s+shot|panoramic)\b/.test(s)) return '16:9';
      if (/\b(presentation|slide)\b/.test(s)) return '4:3';
      return state.aspectRatio || '1:1';
    }

    function storeCodeBlock(code, key) {
      renderedCodeBlocks.set(key, code);
      if (renderedCodeBlocks.size > 200) {
        const oldestKey = renderedCodeBlocks.keys().next().value;
        renderedCodeBlocks.delete(oldestKey);
      }
      return key;
    }

    function renderMessageMarkdown(md, sources = [], mode = 'echo', keyPrefix = '') {
      const codeBlocks = [];
      const fenceRegex = new RegExp('(?:\\x60{3})([\\w-]*)\\r?\\n([\\s\\S]*?)(?:\\x60{3})', 'g');
      let text = String(md || '').replace(fenceRegex, (_, lang, code) => {
        const idx = codeBlocks.length;
        codeBlocks.push({ lang: lang || 'code', code: code.replace(/\r?\n$/, '') });
        return `@@CODEBLOCK_${idx}@@`;
      });

      text = esc(text);
      text = text.replace(/^### (.+)$/gm, '<h3>$1</h3>');
      text = text.replace(/^## (.+)$/gm, '<h2>$1</h2>');
      text = text.replace(/^# (.+)$/gm, '<h1>$1</h1>');
      text = text.replace(/^&gt; (.+)$/gm, '<blockquote>$1</blockquote>');
      text = text.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
      text = text.replace(/\*(.+?)\*/g, '<em>$1</em>');
      text = text.replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');
      text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) =>
        `<a href="${esc(safeUrl(url))}" target="_blank" rel="noopener noreferrer">${label}</a>`
      );
      text = text.replace(/\[(\d+)\]/g, (m, num) => {
        const s = sources[Number(num) - 1];
        if (!s) return m;
        return `<a href="${esc(safeUrl(s.url))}" target="_blank" rel="noopener noreferrer" class="cite-pill" title="${esc(s.title || s.url)}">${num}</a>`;
      });

      const lines = text.split('\n');
      let html = '';
      let inUl = false;
      let inOl = false;

      for (const line of lines) {
        const ul = line.match(/^\s*[-*]\s+(.+)/);
        const ol = line.match(/^\s*\d+\.\s+(.+)/);
        if (ul) {
          if (inOl) { html += '</ol>'; inOl = false; }
          if (!inUl) { html += '<ul>'; inUl = true; }
          html += `<li>${ul[1]}</li>`;
        } else if (ol) {
          if (inUl) { html += '</ul>'; inUl = false; }
          if (!inOl) { html += '<ol>'; inOl = true; }
          html += `<li>${ol[1]}</li>`;
        } else {
          if (inUl) { html += '</ul>'; inUl = false; }
          if (inOl) { html += '</ol>'; inOl = false; }
          const t = line.trim();
          if (!t) continue;
          if (/^<(h[1-3]|blockquote)/.test(t) || t.startsWith('@@CODEBLOCK_')) html += t;
          else html += `<p>${line}</p>`;
        }
      }
      if (inUl) html += '</ul>';
      if (inOl) html += '</ol>';

      codeBlocks.forEach((cb, idx) => {
        const langLow = cb.lang.toLowerCase();
        const canPreview = mode === 'lidar'
          || ['html', 'htm', 'svg'].includes(langLow)
          || /<!doctype html|<html|<svg|<style|<script|<div/i.test(cb.code);
        const cbId = storeCodeBlock(cb.code, keyPrefix ? `${keyPrefix}_${idx}` : `cb_${codeBlockSeq++}`);
        const card = `
          <div class="code-card">
            <div class="code-card-head">
              <span class="font-mono">${esc(cb.lang)}</span>
              <div class="flex items-center gap-1.5 flex-wrap justify-end">
                ${mode === 'lidar' ? `<button type="button" class="mockup-code-btn glass-chip px-2.5 py-0.5 rounded-full text-[11px] font-medium cursor-pointer" data-cb-id="${esc(cbId)}" title="Generate a visual concept with Nano Banana 3">Generate visual</button>` : ''}
                ${canPreview ? `<button type="button" class="preview-code-btn glass-chip px-2.5 py-0.5 rounded-full text-[11px] font-medium cursor-pointer" data-cb-id="${esc(cbId)}">Live preview</button>` : ''}
                <button type="button" class="copy-code-btn glass-chip px-2.5 py-0.5 rounded-full text-[11px] cursor-pointer" data-cb-id="${esc(cbId)}">Copy</button>
              </div>
            </div>
            <pre><code>${esc(cb.code)}</code></pre>
          </div>`;
        html = html.replace(`@@CODEBLOCK_${idx}@@`, () => card);
      });

      return html;
    }

    function wireCodeCardButtons(scope) {
      scope.querySelectorAll('.copy-code-btn').forEach(b => {
        b.addEventListener('click', () => {
          const code = renderedCodeBlocks.get(b.dataset.cbId) || '';
          copyText(code);
        });
      });
      scope.querySelectorAll('.preview-code-btn').forEach(b => {
        b.addEventListener('click', () => {
          const code = renderedCodeBlocks.get(b.dataset.cbId) || '';
          if (!code.trim()) {
            showToast('No previewable code found');
            return;
          }
          openLivePreview(code);
        });
      });
      scope.querySelectorAll('.mockup-code-btn').forEach(b => {
        b.addEventListener('click', async () => {
          const codeSnippet = (renderedCodeBlocks.get(b.dataset.cbId) || '').slice(0, 1400);
          if (!codeSnippet.trim()) {
            showToast('No code snippet found to visualize');
            return;
          }
          const orig = b.textContent;
          b.disabled = true;
          b.textContent = 'Rendering...';
          const cardEl = b.closest('.code-card');
          let resultHost = cardEl?.nextElementSibling?.classList?.contains('mockup-result-slot')
            ? cardEl.nextElementSibling
            : null;
          if (!resultHost) {
            resultHost = document.createElement('div');
            resultHost.className = 'mockup-result-slot my-2.5';
            cardEl?.after(resultHost);
          }
          const widget = createImageThinkWidget(resultHost, { compact: true });
          try {
            const titleMatch = codeSnippet.match(/<title>([^<]+)<\/title>/i);
            const label = titleMatch ? titleMatch[1].trim() : 'Visual concept';
            const visualPrompt = `High-resolution polished visual showcase and artwork inspired by this HTML design (${label}). Studio lighting, crisp details, modern minimalist aesthetic. Design cue: ${codeSnippet.slice(0, 420)}`;
            const asset = await generateNanoBananaAsset(visualPrompt, '16:9');
            const imgEntry = {
              id: 'im_' + Date.now(),
              prompt: `lidar visual · ${label}`,
              ratio: '16:9',
              url: asset.url
            };
            state.images.unshift(imgEntry);
            if (state.images.length > 10) state.images = state.images.slice(0, 10);
            saveState();

            widget.destroy();
            resultHost.innerHTML = `
              <div class="glass-tile rounded-[20px] p-2 max-w-[440px]">
                <img src="${safeUrl(asset.url)}" alt="${esc(label)}" class="mockup-inline-img w-full rounded-[14px] object-cover cursor-pointer img-reveal-focus" />
                <div class="flex items-center justify-between gap-2 pt-2 px-1">
                  <span class="text-[11px] text-[var(--ink-muted)] truncate">Nano Banana 3 · ${esc(label)}</span>
                  <div class="flex items-center gap-1 shrink-0">
                    <button type="button" class="mockup-dl-btn glass-chip px-2.5 py-1 rounded-full text-[11px] cursor-pointer">Save PNG</button>
                    <button type="button" class="mockup-fs-btn glass-chip px-2.5 py-1 rounded-full text-[11px] cursor-pointer">Full screen</button>
                  </div>
                </div>
              </div>`;
            const openLb = () => {
              const lbImg = document.getElementById('lightbox-img');
              lbImg.classList.remove('img-reveal-focus');
              lbImg.src = safeUrl(asset.url);
              void lbImg.offsetWidth;
              lbImg.classList.add('img-reveal-focus');
              document.getElementById('lightbox-caption').textContent = `Visual concept · ${label}`;
              const lb = document.getElementById('lightbox-modal');
              lb.classList.remove('hidden');
              lb.classList.add('flex');
            };
            resultHost.querySelector('.mockup-inline-img')?.addEventListener('click', openLb);
            resultHost.querySelector('.mockup-fs-btn')?.addEventListener('click', openLb);
            resultHost.querySelector('.mockup-dl-btn')?.addEventListener('click', () => {
              const a = document.createElement('a');
              a.href = safeUrl(asset.url);
              a.download = `arius-visual-${imgEntry.id}.png`;
              a.click();
            });
            showToast('Visual generated with Pollinations Flux');
          } catch (err) {
            widget.destroy();
            resultHost.innerHTML = `
              <div class="glass-tile rounded-2xl px-3.5 py-2.5 flex items-center justify-between gap-3 text-[12px]">
                <span class="text-[var(--ink-muted)] leading-snug">Visual renderer couldn't complete this frame: ${esc(err.message || 'Unavailable')}</span>
              </div>`;
          } finally {
            b.disabled = false;
            b.textContent = orig;
          }
        });
      });
    }

    function openLivePreview(rawCode) {
      const modal = document.getElementById('preview-modal');
      const frame = document.getElementById('preview-frame');
      if (!modal || !frame) return;
      const trimmed = String(rawCode || '').trim();
      let doc = trimmed;
      if (!/<!doctype\s+html|<html[\s>]/i.test(trimmed)) {
        const isSvg = /^<svg[\s>]/i.test(trimmed);
        doc = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><style>html,body{margin:0;padding:${isSvg ? '24px' : '16px'};min-height:100vh;box-sizing:border-box;font-family:Inter,system-ui,sans-serif;background:#fff;color:#111;${isSvg ? 'display:flex;align-items:center;justify-content:center;' : ''}}svg{max-width:100%;max-height:85vh;height:auto;}</style></head><body>${trimmed}</body></html>`;
      }
      lastPreviewHtml = doc;
      frame.srcdoc = doc;
      modal.classList.remove('hidden');
      modal.classList.add('flex');
    }

    /* =========================================================================
       7. PORTALED MODE MENUS, COMPOSER, UPLOADS & GEMINI STREAMING ENGINE
       ========================================================================= */
    function renderModeMenus() {
      const checkSvg = '<svg class="mode-check shrink-0 mt-0.5" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
      const menu = document.getElementById('mode-menu');
      if (menu) {
        menu.innerHTML = Object.keys(MODE_META).map(id => `
          <button type="button" data-mode="${id}" data-active="${state.mode === id}" class="mode-opt glass-menu-item w-full text-left px-3 py-2.5 flex items-start gap-2.5 cursor-pointer">
            <span class="mt-0.5 opacity-90 shrink-0">${MODE_META[id].icon}</span>
            <span class="min-w-0 flex-1">
              <span class="block text-[13px] font-medium leading-tight">${MODE_META[id].label}</span>
              <span class="block text-[11.5px] text-[var(--ink-muted)] mt-0.5 leading-snug">${MODE_META[id].desc}</span>
            </span>
            ${checkSvg}
          </button>`).join('');
        menu.querySelectorAll('.mode-opt').forEach(btn => {
          btn.addEventListener('click', () => setMode(btn.dataset.mode));
        });
      }

      const glMenu = document.getElementById('gl-mode-menu');
      if (glMenu) {
        const activeGlMode = getGlState().mode || 'sonar';
        glMenu.innerHTML = ['sonar', 'echo', 'lidar'].map(mid => `
          <button type="button" data-gl-mode="${mid}" data-active="${activeGlMode === mid}" class="gl-mode-opt glass-menu-item w-full text-left px-3 py-2.5 flex items-start gap-2.5 cursor-pointer">
            <span class="mt-0.5 opacity-90 shrink-0">${MODE_META[mid].icon}</span>
            <span class="min-w-0 flex-1">
              <span class="block text-[13px] font-medium leading-tight">${MODE_META[mid].label}${mid === 'sonar' ? ' · best for research' : ''}</span>
              <span class="block text-[11.5px] text-[var(--ink-muted)] mt-0.5 leading-snug">${MODE_META[mid].desc}</span>
            </span>
            ${checkSvg}
          </button>`).join('');
        glMenu.querySelectorAll('.gl-mode-opt').forEach(btn => {
          btn.addEventListener('click', () => {
            const gl = getGlState();
            gl.mode = btn.dataset.glMode;
            syncActiveModeMenuStates();
            glMenu.classList.add('hidden');
            saveState();
            if (typeof glControlsSyncCb === 'function') glControlsSyncCb();
          });
        });
      }
    }

    function syncActiveModeMenuStates() {
      document.querySelectorAll('#mode-menu .mode-opt').forEach(btn => {
        btn.dataset.active = String(btn.dataset.mode === state.mode);
      });
      const glMode = getGlState().mode || 'sonar';
      document.querySelectorAll('#gl-mode-menu .gl-mode-opt').forEach(btn => {
        btn.dataset.active = String(btn.dataset.glMode === glMode);
      });
    }

    function setMode(mode) {
      if (!MODE_META[mode]) mode = 'echo';
      state.mode = mode;
      const iconEl = document.getElementById('active-mode-icon');
      const lblEl = document.getElementById('active-mode-label');
      const descEl = document.getElementById('active-mode-desc');
      if (iconEl) iconEl.innerHTML = MODE_META[mode].icon;
      if (lblEl) lblEl.textContent = MODE_META[mode].label;
      if (descEl) descEl.textContent = MODE_META[mode].desc;
      syncActiveModeMenuStates();
      document.getElementById('mode-menu')?.classList.add('hidden');
      document.getElementById('btn-mode-toggle')?.setAttribute('aria-expanded', 'false');
      saveState();
    }

    function autoGrowTextarea(el) {
      if (!el) return;
      el.style.height = 'auto';
      el.style.height = Math.min(el.scrollHeight, 160) + 'px';
    }

    function requireAuth(reason, onSuccess) {
      if (state.authAccount) return true;
      pendingAuthAction = typeof onSuccess === 'function' ? onSuccess : null;
      openAuthPage(reason, true);
      return false;
    }

    async function handleFiles(fileList) {
      if (!requireAuth('Sign in or create an account to upload images and files.')) return;
      const files = Array.from(fileList || []);
      for (const file of files) {
        if (file.type.startsWith('image/')) {
          const dataUrl = await readFileAsDataUrl(file);
          pendingAttachments.push({
            name: file.name,
            mimeType: file.type,
            data: dataUrl.split(',')[1] || '',
            previewUrl: dataUrl,
            isImage: true
          });
        } else {
          const text = await readFileAsText(file);
          pendingAttachments.push({
            name: file.name,
            mimeType: file.type || 'text/plain',
            data: text.slice(0, 60000),
            isImage: false
          });
        }
      }
      renderPendingAttachments();
    }

    function renderPendingAttachments() {
      const box = document.getElementById('pending-chips');
      if (!box) return;
      box.innerHTML = pendingAttachments.map((a, idx) => `
        <div class="glass-chip inline-flex items-center gap-2 rounded-full pl-2 pr-2 py-1 text-[12px]">
          ${a.isImage ? `<img src="${safeUrl(a.previewUrl)}" alt="" class="w-5 h-5 rounded-full object-cover" />` : ''}
          <span class="max-w-[160px] truncate">${esc(a.name)}</span>
          <button type="button" class="rm-att w-4 h-4 rounded-full hover:bg-[var(--surface-soft)] inline-flex items-center justify-center cursor-pointer" data-idx="${idx}" aria-label="Remove">&times;</button>
        </div>`).join('');
      box.querySelectorAll('.rm-att').forEach(btn => {
        btn.addEventListener('click', () => {
          pendingAttachments.splice(Number(btn.dataset.idx), 1);
          renderPendingAttachments();
        });
      });
    }

    function extractGroundingSources(candidate) {
      const chunks = candidate?.groundingMetadata?.groundingChunks || [];
      const out = [];
      const seen = new Set();
      chunks.forEach(c => {
        const uri = c?.web?.uri;
        if (!uri || seen.has(uri)) return;
        seen.add(uri);
        out.push({
          title: c?.web?.title || getHostname(uri),
          url: uri,
          domain: getHostname(uri)
        });
      });
      return out;
    }

    function openSourcesDrawer(sources) {
      const bd = document.getElementById('sources-backdrop');
      const dr = document.getElementById('sources-drawer');
      const list = document.getElementById('sources-list');
      list.innerHTML = (sources || []).map((s, i) => {
        const u = safeUrl(s.url);
        return `
          <a href="${esc(u)}" target="_blank" rel="noopener noreferrer" class="glass-tile glass-tile-interactive p-3 rounded-2xl block">
            <div class="flex items-center gap-2 mb-1">
              <span class="w-4 h-4 rounded-full bg-[var(--surface-soft)] text-[9.5px] font-semibold inline-flex items-center justify-center">${i + 1}</span>
              <img src="${getFaviconUrl(u)}" class="w-3.5 h-3.5 rounded-sm" alt="" onerror="this.style.display='none'" />
              <span class="text-[11px] text-[var(--ink-muted)] truncate">${esc(s.domain || getHostname(u))}</span>
            </div>
            <div class="text-[12.5px] font-medium leading-snug line-clamp-2">${esc(s.title)}</div>
          </a>`;
      }).join('') || '<div class="text-[12.5px] text-[var(--ink-muted)] p-4 text-center">No web sources cited.</div>';
      bd?.classList.remove('hidden');
      dr?.classList.remove('hidden');
      dr?.classList.add('flex');
    }

    function closeSourcesDrawer() {
      document.getElementById('sources-backdrop')?.classList.add('hidden');
      const dr = document.getElementById('sources-drawer');
      if (dr) {
        dr.classList.add('hidden');
        dr.classList.remove('flex');
      }
    }

    function getJarvisState() {
      if (!state.jarvis || typeof state.jarvis !== 'object') {
        state.jarvis = structuredClone(DEFAULT_STATE.jarvis);
      }
      if (!Array.isArray(state.jarvis.memories)) state.jarvis.memories = [];
      if (!Array.isArray(state.jarvis.macros) || !state.jarvis.macros.length) {
        state.jarvis.macros = DEFAULT_JARVIS_MACROS.map(m => ({ ...m }));
      }
      if (!state.jarvis.telemetry || typeof state.jarvis.telemetry !== 'object') {
        state.jarvis.telemetry = structuredClone(DEFAULT_STATE.jarvis.telemetry);
      }
      if (!Array.isArray(state.jarvis.telemetry.log)) state.jarvis.telemetry.log = [];
      return state.jarvis;
    }

    function getRouterConfig(lane = 'echo') {
      const url = String(state.routerUrl || 'https://openrouter.ai/api/v1/chat/completions').trim();
      const apiKey = String(state.routerApiKey || state.apiKey || LOCAL_GEMINI_API_KEY || '').trim();
      const laneOverride = String(state.routerLaneModels?.[lane] || '').trim();
      const primary = laneOverride || String(state.routerModel || 'openrouter/free').trim();
      const fallbacks = Array.isArray(state.routerFallbackModels) ? state.routerFallbackModels : ['openrouter/free'];
      const models = Array.from(new Set([primary, ...fallbacks].map(m => String(m || '').trim()).filter(Boolean)));
      const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|[^\/]+\.local)(:\d+)?/i.test(url);
      const temperature = Number.isFinite(Number(state.routerTemperature))
        ? Math.max(0, Math.min(2, Number(state.routerTemperature)))
        : 0.7;
      return { url, apiKey, models, primary, isLocal, temperature };
    }

    function buildRouterHeaders(cfg) {
      const headers = { 'Content-Type': 'application/json' };
      if (cfg.apiKey) {
        headers['Authorization'] = `Bearer ${cfg.apiKey}`;
      }
      if (/openrouter\.ai/i.test(cfg.url)) {
        headers['HTTP-Referer'] = window.location.origin && window.location.origin !== 'null'
          ? window.location.origin
          : 'https://arius.workspace';
        headers['X-Title'] = 'arius';
      }
      return headers;
    }

    function toOpenAIMessages(contents = [], systemText = '') {
      const messages = [];
      if (systemText && String(systemText).trim()) {
        messages.push({ role: 'system', content: String(systemText).trim() });
      }
      for (const turn of (contents || [])) {
        const role = turn.role === 'model' ? 'assistant' : (turn.role || 'user');
        const parts = Array.isArray(turn.parts) ? turn.parts : [];
        const hasMedia = parts.some(p => p?.inlineData?.data);
        if (!hasMedia) {
          const text = parts.filter(p => p?.text).map(p => p.text).join('\n').trim();
          if (text) messages.push({ role, content: text });
        } else {
          const contentArr = [];
          for (const p of parts) {
            if (p?.text && String(p.text).trim()) {
              contentArr.push({ type: 'text', text: String(p.text) });
            } else if (p?.inlineData?.data) {
              const mime = p.inlineData.mimeType || 'image/png';
              contentArr.push({
                type: 'image_url',
                image_url: { url: `data:${mime};base64,${p.inlineData.data}` }
              });
            }
          }
          if (contentArr.length) messages.push({ role, content: contentArr });
        }
      }
      return messages;
    }

    function recordRouterTelemetry({ lane = 'echo', model = '', latencyMs = 0, ok = true, error = '' }) {
      try {
        const t = getJarvisState().telemetry;
        t.totalRequests = (t.totalRequests || 0) + 1;
        if (!ok) t.totalErrors = (t.totalErrors || 0) + 1;
        if (ok && latencyMs > 0) {
          const prevOk = Math.max(0, t.totalRequests - t.totalErrors - 1);
          t.avgLatencyMs = prevOk > 0
            ? Math.round(((t.avgLatencyMs * prevOk) + latencyMs) / (prevOk + 1))
            : Math.round(latencyMs);
          t.lastLatencyMs = Math.round(latencyMs);
        }
        if (model) t.lastModel = model;
        t.log.unshift({
          ts: Date.now(),
          lane,
          model: model || 'unknown',
          latencyMs: Math.round(latencyMs),
          ok,
          error: error ? String(error).slice(0, 120) : ''
        });
        if (t.log.length > 25) t.log = t.log.slice(0, 25);
        refreshOpenJarvisWindow();
      } catch {}
    }

    function stripAriusActionTags(text) {
      return String(text || '')
        .replace(/\[\[ACTION:[a-z_]+(?::[^\]]+)?\]\]/gi, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    }

    function executeAriusActionTags(replyText) {
      const j = getJarvisState();
      if (!j.autoActions || !replyText) return [];
      const regex = /\[\[ACTION:([a-z_]+)(?::([^\]]+))?\]\]/gi;
      const executed = [];
      let m;
      while ((m = regex.exec(replyText)) !== null) {
        const cmd = String(m[1] || '').toLowerCase().trim();
        const arg = String(m[2] || '').trim();
        try {
          if (cmd === 'open_app' && arg && APP_META[arg]) {
            openApp(arg);
            executed.push(`Opened ${APP_META[arg].title}`);
          } else if (cmd === 'add_task' && arg) {
            state.tasks.unshift({ id: 't_' + Date.now() + '_' + Math.floor(Math.random() * 999), text: arg, done: false });
            saveState();
            const tasksWinBody = document.querySelector('#win-tasks .win-body');
            if (tasksWinBody) renderTasksApp(tasksWinBody);
            executed.push(`Added task: ${arg.slice(0, 42)}`);
          } else if (cmd === 'remember' && arg) {
            const exists = j.memories.some(x => x.text.toLowerCase() === arg.toLowerCase());
            if (!exists) {
              j.memories.unshift({ id: 'mem_' + Date.now() + '_' + Math.floor(Math.random() * 999), text: arg, enabled: true, createdAt: Date.now() });
              if (j.memories.length > 40) j.memories = j.memories.slice(0, 40);
              saveState();
              refreshOpenJarvisWindow();
              executed.push(`Remembered: ${arg.slice(0, 40)}`);
            }
          } else if (cmd === 'theme' && (arg === 'dark' || arg === 'light')) {
            applyTheme(arg);
            executed.push(`Theme -> ${arg}`);
          } else if (cmd === 'mode' && MODE_META[arg]) {
            setMode(arg);
            executed.push(`Lane -> ${arg}`);
          } else if (cmd === 'voice') {
            openVoiceOverlay();
            executed.push('Opened Voice Orb');
          }
        } catch {}
      }
      if (executed.length) {
        showToast(`arius · ${executed.slice(0, 2).join(' · ')}`, 3200);
      }
      return executed;
    }

    function buildAriusSystemPrompt(mode = 'echo', { isVoice = false, langLabel = '' } = {}) {
      const j = getJarvisState();
      const personaObj = JARVIS_PERSONAS[j.persona] || JARVIS_PERSONAS.balanced;
      let sys = personaObj.prompt;

      if (isVoice) {
        sys += ` You are speaking live in voice mode. Keep answers conversational, natural, and concise (1 to 3 sentences) in ${langLabel || 'English'}. Avoid markdown syntax or code fences when speaking.`;
      } else if (mode === 'echo') {
        sys += ' Respond immediately, swiftly, and clearly with clean formatting.';
      } else if (mode === 'sonar') {
        sys += ' You are running deep research and synthesis. Cross-check reasoning carefully, compare tradeoffs, and provide structured authoritative summaries.';
      } else if (mode === 'lidar') {
        sys += ' You are an expert software and UI engineer with built-in visual asset generation. Only write HTML/CSS/JS code when the user explicitly asks to build a webpage, app, game, UI, or code—and when you do, output a single complete self-contained HTML file inside a fenced html code block. Whenever the UI genuinely benefits from bespoke illustrations, hero backgrounds, icons, or textures, place up to 3 image placeholders directly inside HTML img src or CSS url() using the exact format {{ASSET:concise visual description|16:9}} (supported ratios: 1:1, 16:9, 3:4, 4:3); arius will automatically generate those images and embed them before live preview.';
      }

      const nowStr = new Date().toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
      const openTasks = (state.tasks || []).filter(t => !t.done);
      const userName = state.userProfile?.name ? ` User name: ${state.userProfile.name}.` : '';
      sys += `\n\nWorkspace context: Local time is ${nowStr}.${userName} Open tasks (${openTasks.length})${openTasks.length ? ': ' + openTasks.slice(0, 8).map(t => t.text).join('; ') : ''}.`;

      const activeMems = (j.memories || []).filter(m => m.enabled !== false && m.text).slice(0, 20);
      if (activeMems.length) {
        sys += '\n\nPersistent User Memory Bank (use naturally when relevant):\n' + activeMems.map(m => `- ${m.text}`).join('\n');
      }

      if (j.customSystemPrompt && j.customSystemPrompt.trim()) {
        sys += '\n\nCustom User Instructions:\n' + j.customSystemPrompt.trim();
      }

      if (j.autoActions) {
        sys += '\n\nAutonomous OS Controls: Only when the user explicitly asks to perform an OS action, you may append one or more action tags at the very end of your reply (they are automatically executed and hidden from display): [[ACTION:add_task:Task description]], [[ACTION:open_app:images|tasks|study|terms|settings|jarvis]], [[ACTION:remember:Concise fact to remember]], [[ACTION:theme:light|dark]], [[ACTION:mode:echo|sonar|lidar]], or [[ACTION:voice]].';
      }

      return sys;
    }

    async function testRouterConnection() {
      const cfg = getRouterConfig('echo');
      if (!cfg.apiKey && !cfg.isLocal) {
        return { ok: false, latencyMs: 0, model: cfg.primary, error: 'Add your OpenRouter API key first (or use a local localhost endpoint).' };
      }
      const started = performance.now();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 16000);
      try {
        const res = await fetch(cfg.url, {
          method: 'POST',
          headers: buildRouterHeaders(cfg),
          body: JSON.stringify({
            model: cfg.primary,
            messages: [{ role: 'user', content: 'Reply with OK.' }],
            max_tokens: 8,
            stream: false
          }),
          signal: ctrl.signal
        });
        const latencyMs = Math.round(performance.now() - started);
        if (!res.ok) {
          const errTxt = await res.text();
          recordRouterTelemetry({ lane: 'ping', model: cfg.primary, latencyMs, ok: false, error: `HTTP ${res.status}` });
          return { ok: false, latencyMs, model: cfg.primary, error: `HTTP ${res.status}: ${errTxt.slice(0, 140)}` };
        }
        const json = await res.json();
        const usedModel = json?.model || cfg.primary;
        recordRouterTelemetry({ lane: 'ping', model: usedModel, latencyMs, ok: true });
        return { ok: true, latencyMs, model: usedModel, error: '' };
      } catch (err) {
        const latencyMs = Math.round(performance.now() - started);
        const msg = err.name === 'AbortError' ? 'Timed out after 16s' : (err.message || 'Network error');
        recordRouterTelemetry({ lane: 'ping', model: cfg.primary, latencyMs, ok: false, error: msg });
        return { ok: false, latencyMs, model: cfg.primary, error: msg };
      } finally {
        clearTimeout(timer);
      }
    }

    async function callGemini({ lane = 'echo', contents, systemText, useSearch = false, generationConfig = null, signal = null }) {
      const cfg = getRouterConfig(lane);
      if (!cfg.apiKey && !cfg.isLocal) {
        throw new Error('Add your OpenRouter API key in Settings -> AI Router (or point Router URL to a local server).');
      }
      const messages = toOpenAIMessages(contents, systemText);
      let lastErr = null;

      for (const model of cfg.models) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const attemptCtrl = new AbortController();
        const onParentAbort = () => attemptCtrl.abort();
        if (signal) signal.addEventListener('abort', onParentAbort, { once: true });
        const started = performance.now();
        const timer = setTimeout(() => attemptCtrl.abort(), 32000);

        try {
          const payload = {
            model,
            messages,
            stream: false,
            temperature: generationConfig?.temperature != null ? generationConfig.temperature : cfg.temperature
          };
          if (generationConfig?.maxOutputTokens) {
            payload.max_tokens = generationConfig.maxOutputTokens;
          }
          const res = await fetch(cfg.url, {
            method: 'POST',
            headers: buildRouterHeaders(cfg),
            body: JSON.stringify(payload),
            signal: attemptCtrl.signal
          });
          if (!res.ok) {
            const errTxt = await res.text();
            const err = new Error(`Router HTTP ${res.status}: ${errTxt.slice(0, 180)}`);
            err.status = res.status;
            throw err;
          }
          const json = await res.json();
          const rawText = json?.choices?.[0]?.message?.content || '';
          const usedModel = json?.model || model;
          recordRouterTelemetry({ lane, model: usedModel, latencyMs: performance.now() - started, ok: true });
          return {
            candidates: [{ content: { parts: [{ text: rawText }] } }],
            _routerMeta: { model: usedModel, usage: json?.usage || null }
          };
        } catch (err) {
          if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          lastErr = err;
          recordRouterTelemetry({ lane, model, latencyMs: performance.now() - started, ok: false, error: err.message });
          const retryNext = err.name === 'AbortError' || err.status === 400 || err.status === 404 || err.status === 429 || err.status >= 500;
          if (!retryNext) throw err;
        } finally {
          clearTimeout(timer);
          if (signal) signal.removeEventListener('abort', onParentAbort);
        }
      }
      throw lastErr || new Error('No router model responded.');
    }

    async function streamGemini({ lane = 'echo', contents, systemText, useSearch = false, signal = null, onDelta = null, onStatus = null, onSources = null }) {
      const cfg = getRouterConfig(lane);
      if (!cfg.apiKey && !cfg.isLocal) {
        throw new Error('Add your OpenRouter API key in Settings -> AI Router (or point Router URL to a local server).');
      }
      const messages = toOpenAIMessages(contents, systemText);
      let lastErr = null;

      for (const model of cfg.models) {
        if (signal?.aborted) return { text: '', sources: [], aborted: true };
        const attemptCtrl = new AbortController();
        const onParentAbort = () => attemptCtrl.abort();
        if (signal) signal.addEventListener('abort', onParentAbort, { once: true });

        let fullText = '';
        let sawAnswerText = false;
        let timedOut = false;
        let resolvedModel = model;
        const started = performance.now();

        const watchdog = setTimeout(() => {
          if (!sawAnswerText) {
            timedOut = true;
            attemptCtrl.abort();
          }
        }, 24000);

        try {
          if (typeof onStatus === 'function') {
            const shortName = model.split('/').pop();
            onStatus(`${laneStatusText(lane)} · ${shortName}`);
          }
          const res = await fetch(cfg.url, {
            method: 'POST',
            headers: buildRouterHeaders(cfg),
            body: JSON.stringify({
              model,
              messages,
              stream: true,
              temperature: cfg.temperature
            }),
            signal: attemptCtrl.signal
          });

          if (!res.ok) {
            const errTxt = await res.text();
            const err = new Error(`Router HTTP ${res.status}: ${errTxt.slice(0, 180)}`);
            err.status = res.status;
            throw err;
          }

          const contentType = (res.headers.get('content-type') || '').toLowerCase();
          if (!res.body || !contentType.includes('text/event-stream')) {
            const raw = await res.text();
            clearTimeout(watchdog);
            if (raw.trimStart().startsWith('data:')) {
              for (const line of raw.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (!trimmed.startsWith('data:')) continue;
                const payloadStr = trimmed.slice(5).trim();
                if (!payloadStr || payloadStr === '[DONE]') continue;
                try {
                  const pkt = JSON.parse(payloadStr);
                  if (pkt?.model) resolvedModel = pkt.model;
                  const delta = pkt?.choices?.[0]?.delta?.content || pkt?.choices?.[0]?.message?.content || '';
                  if (delta) fullText += delta;
                } catch {}
              }
            } else {
              try {
                const parsed = JSON.parse(raw);
                if (parsed?.model) resolvedModel = parsed.model;
                fullText = parsed?.choices?.[0]?.message?.content || '';
              } catch {
                fullText = raw;
              }
            }
            if (typeof onStatus === 'function') onStatus('');
            if (typeof onDelta === 'function') onDelta(stripAriusActionTags(fullText));
            recordRouterTelemetry({ lane, model: resolvedModel, latencyMs: performance.now() - started, ok: true });
            return { text: fullText, sources: [], aborted: Boolean(signal?.aborted), model: resolvedModel };
          }

          const reader = res.body.getReader();
          const decoder = new TextDecoder('utf-8');
          let buffer = '';

          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';

            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed.startsWith('data:')) continue;
              const payloadStr = trimmed.slice(5).trim();
              if (!payloadStr || payloadStr === '[DONE]') continue;
              try {
                const pkt = JSON.parse(payloadStr);
                if (pkt?.model) resolvedModel = pkt.model;
                const delta = pkt?.choices?.[0]?.delta?.content || '';
                if (delta) {
                  if (!sawAnswerText) {
                    sawAnswerText = true;
                    clearTimeout(watchdog);
                    if (typeof onStatus === 'function') onStatus('');
                  }
                  fullText += delta;
                  if (typeof onDelta === 'function') onDelta(stripAriusActionTags(fullText));
                }
              } catch {}
            }
          }

          clearTimeout(watchdog);
          if (typeof onStatus === 'function') onStatus('');
          recordRouterTelemetry({ lane, model: resolvedModel, latencyMs: performance.now() - started, ok: true });
          return { text: fullText, sources: [], aborted: false, model: resolvedModel };
        } catch (err) {
          clearTimeout(watchdog);
          if (signal?.aborted) {
            return { text: fullText, sources: [], aborted: true, model: resolvedModel };
          }
          if (sawAnswerText && fullText) {
            recordRouterTelemetry({ lane, model: resolvedModel, latencyMs: performance.now() - started, ok: true });
            return { text: fullText, sources: [], aborted: false, model: resolvedModel };
          }
          lastErr = timedOut ? new Error(`Timed out waiting for ${model}`) : err;
          recordRouterTelemetry({ lane, model, latencyMs: performance.now() - started, ok: false, error: lastErr.message });
          const retryNext = timedOut || err.name === 'AbortError' || err.status === 400 || err.status === 404 || err.status === 429 || err.status >= 500;
          if (!retryNext) throw err;
        } finally {
          clearTimeout(watchdog);
          if (signal) signal.removeEventListener('abort', onParentAbort);
        }
      }
      throw lastErr || new Error('No router model responded.');
    }

    function raceWithAbort(promise, signal) {
      if (!signal) return promise;
      if (signal.aborted) {
        promise.catch(() => {});
        return Promise.reject(new DOMException('Aborted', 'AbortError'));
      }
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
          (val) => { signal.removeEventListener('abort', onAbort); resolve(val); },
          (err) => { signal.removeEventListener('abort', onAbort); reject(err); }
        );
      });
    }

    async function generateNanoBananaAsset(prompt, aspectRatio = '1:1', signal = null, refImages = []) {
      const cleanPrompt = String(prompt || '').trim();
      if (!cleanPrompt) throw new Error('Enter an image description first.');

      const dimMap = {
        '1:1':  { w: 1024, h: 1024 },
        '16:9': { w: 1280, h: 720 },
        '9:16': { w: 720,  h: 1280 },
        '3:4':  { w: 768,  h: 1024 },
        '4:3':  { w: 1024, h: 768 }
      };
      const dims = dimMap[aspectRatio] || dimMap['1:1'];
      const preferred = String(state.imageModel || 'flux').trim();
      const modelsToTry = Array.from(new Set([preferred, 'flux', 'turbo']));
      const enhanceParam = state.imageEnhance !== false ? '&enhance=true' : '';
      const seed = Math.floor(Math.random() * 1e9);
      let lastErr = null;

      for (const m of modelsToTry) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(cleanPrompt)}?width=${dims.w}&height=${dims.h}&seed=${seed}&model=${encodeURIComponent(m)}&nologo=true${enhanceParam}`;
        try {
          const res = await fetch(url, { signal });
          if (!res.ok) throw new Error(`Pollinations returned HTTP ${res.status}`);
          const blob = await res.blob();
          if (!blob || blob.size < 1024) throw new Error('Image response was empty.');
          const dataUrl = await readFileAsDataUrl(blob);
          return {
            prompt: cleanPrompt,
            aspectRatio,
            model: `pollinations-${m}`,
            caption: '',
            url: dataUrl
          };
        } catch (err) {
          if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          lastErr = err;
        }
      }
      throw lastErr || new Error('Free image generation is temporarily busy — please retry.');
    }

    async function hydrateLidarAssets(rawText, { signal = null, onStatus = null, loaderHost = null, setWidgetRef = null } = {}) {
      const regex = /\{\{ASSET:([^}|]+?)(?:\|([0-9]+:[0-9]+))?\}\}/g;
      const matches = [];
      const seen = new Map();
      let m;
      while ((m = regex.exec(rawText)) !== null && matches.length < 4) {
        const token = m[0];
        if (seen.has(token)) continue;
        const prompt = m[1].trim();
        const ratio = (m[2] || '16:9').trim();
        seen.set(token, { token, prompt, ratio });
        matches.push({ token, prompt, ratio });
      }
      if (!matches.length) return { text: rawText, assets: [] };

      const label = `Generating ${matches.length} visual asset${matches.length === 1 ? '' : 's'}...`;
      if (typeof onStatus === 'function') onStatus(label);

      let widget = null;
      if (loaderHost) {
        widget = createImageThinkWidget(loaderHost, { compact: true });
        if (typeof setWidgetRef === 'function') setWidgetRef(widget);
      }

      try {
        const generated = await Promise.all(matches.map(async (item) => {
          try {
            const asset = await generateNanoBananaAsset(item.prompt, item.ratio, signal);
            return { ...item, asset };
          } catch {
            return { ...item, asset: null };
          }
        }));

        let hydratedText = rawText;
        const assets = [];
        generated.forEach(item => {
          if (item.asset) {
            hydratedText = hydratedText.split(item.token).join(item.asset.url);
            assets.push(item.asset);
          }
        });

        if (typeof onStatus === 'function') onStatus('');
        return { text: hydratedText, assets };
      } finally {
        if (widget) widget.destroy();
        if (typeof setWidgetRef === 'function') setWidgetRef(null);
        if (loaderHost) loaderHost.innerHTML = '';
      }
    }

    function renderMainView() {
      const chat = getActiveChat();
      const scroll = document.getElementById('chat-scroll');
      const thread = document.getElementById('chat-thread');
      const hero = document.getElementById('landing-hero');
      const stage = document.getElementById('composer-stage');
      if (!scroll || !thread || !hero || !stage) return;

      if (!chat || !chat.messages.length) {
        scroll.classList.add('hidden');
        hero.classList.remove('hidden');
        stage.classList.add('flex-1', 'justify-center');
        stage.classList.remove('pb-2', 'pt-1');
        return;
      }

      scroll.classList.remove('hidden');
      hero.classList.add('hidden');
      stage.classList.remove('flex-1', 'justify-center');
      stage.classList.add('pt-1', 'pb-1');

      thread.innerHTML = '';
      chat.messages.forEach((msg, msgIdx) => {
        const row = document.createElement('div');
        row.dataset.msgIdx = String(msgIdx);
        if (msg.role === 'user') {
          row.className = 'flex justify-end';
          const atts = (msg.attachments || []).map(a =>
            a.isImage && a.data
              ? `<img src="data:${esc(a.mimeType)};base64,${a.data}" alt="" class="max-w-[220px] rounded-xl mb-2" />`
              : `<div class="text-[11.5px] opacity-75 mb-1">Attachment: ${esc(a.name)}</div>`
          ).join('');
          row.innerHTML = `
            <div class="glass-tile max-w-[82%] rounded-[22px] px-4 py-2.5 text-[14.5px] leading-relaxed">
              ${atts}
              <div class="whitespace-pre-wrap">${esc(msg.text)}</div>
            </div>`;
        } else {
          row.className = 'flex flex-col gap-2';
          const srcs = msg.sources || [];
          const assets = msg.assets || [];
          const favStack = srcs.slice(0, 3).map(s =>
            `<img src="${getFaviconUrl(s.url)}" class="w-3.5 h-3.5 rounded-full -ml-1 first:ml-0 ring-1 ring-[var(--surface-solid)]" alt="" onerror="this.style.display='none'" />`
          ).join('');
          const isImgGen = Boolean(msg.isImageGen);
          const badgeText = isImgGen ? (msg.modelUsed || 'nano banana 3') : (msg.mode || 'echo');
          const thoughtMeta = msg.thoughtSec ? ` · ${msg.thoughtSec}s` : '';

          if (isImgGen) {
            row.innerHTML = `
              <div class="flex items-center justify-between gap-2 flex-wrap">
                <div class="flex items-center gap-2 min-w-0">
                  <span class="nb-banana-badge" style="width:20px;height:20px;border-radius:7px;" aria-hidden="true">${BANANA_ICON_SVG}</span>
                  <span class="msg-badge text-[11px] font-medium text-[var(--ink-muted)] lowercase truncate">${esc(badgeText + (msg.streaming ? '' : thoughtMeta))}</span>
                </div>
              </div>
              <div class="msg-asset-loader empty:hidden"></div>
              ${assets.length ? `
                <div class="flex flex-col gap-2 max-w-[460px]">
                  ${assets.map((as, aIdx) => `
                    <div class="glass-tile rounded-[22px] p-2">
                      <img src="${safeUrl(as.url)}" alt="${esc(as.prompt)}" data-img-idx="${aIdx}" class="open-chat-img w-full rounded-[16px] object-contain max-h-[460px] cursor-pointer ${as.fresh ? 'img-reveal-focus' : ''}" />
                      <div class="flex items-center justify-between gap-2 pt-2 px-1 flex-wrap">
                        <span class="text-[11px] text-[var(--ink-muted)] truncate flex-1 min-w-0">${esc(as.aspectRatio || '1:1')} · ${esc(as.prompt)}</span>
                        <div class="flex items-center gap-1 shrink-0">
                          <button type="button" data-dl-idx="${aIdx}" class="chat-img-dl glass-chip px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer">Save PNG</button>
                          <button type="button" data-img-idx="${aIdx}" class="open-chat-img glass-chip px-2.5 py-1 rounded-full text-[11px] cursor-pointer">Full screen</button>
                          <button type="button" class="regen-chat-img glass-chip px-2.5 py-1 rounded-full text-[11px] cursor-pointer">Regenerate</button>
                          <button type="button" class="open-img-lib glass-chip px-2.5 py-1 rounded-full text-[11px] cursor-pointer">Library</button>
                        </div>
                      </div>
                    </div>`).join('')}
                  ${msg.text ? `<div class="prose-arius text-[13.5px] px-1">${renderMessageMarkdown(msg.text, [], 'echo', `chat_m${msgIdx}`)}</div>` : ''}
                </div>` : (!msg.streaming && msg.error ? `
                <div class="glass-tile rounded-2xl p-3.5 max-w-[480px] flex flex-col gap-2.5">
                  <div class="text-[13px] text-[var(--ink)]">Image engine couldn't generate this frame.</div>
                  <div class="text-[11.5px] text-[var(--ink-muted)] leading-relaxed">${esc(msg.error)}</div>
                  <div class="flex items-center gap-2 pt-0.5 flex-wrap">
                    <button type="button" class="regen-chat-img px-3.5 py-1.5 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[11.5px] font-medium cursor-pointer hover:opacity-85">Retry generation</button>
                  </div>
                </div>` : (!msg.streaming && msg.text ? `<div class="prose-arius text-[13.5px]">${renderMessageMarkdown(msg.text, [], 'echo', `chat_m${msgIdx}`)}</div>` : ''))}`;

            assets.forEach(as => { if (as.fresh) delete as.fresh; });

            row.querySelectorAll('.open-chat-img').forEach(el => {
              el.addEventListener('click', () => {
                const as = assets[Number(el.dataset.imgIdx)];
                if (!as) return;
                document.getElementById('lightbox-img').src = safeUrl(as.url);
                document.getElementById('lightbox-caption').textContent = as.prompt;
                const lb = document.getElementById('lightbox-modal');
                lb.classList.remove('hidden'); lb.classList.add('flex');
              });
            });
            row.querySelectorAll('.chat-img-dl').forEach(btn => {
              btn.addEventListener('click', () => {
                const as = assets[Number(btn.dataset.dlIdx)];
                if (!as) return;
                const a = document.createElement('a');
                a.href = safeUrl(as.url);
                a.download = `arius-nb3-${Date.now()}.png`;
                a.click();
              });
            });
            row.querySelectorAll('.regen-chat-img').forEach(btn => {
              btn.addEventListener('click', () => regenerateChatImage(chat, msgIdx));
            });
            row.querySelectorAll('.open-img-lib').forEach(btn => {
              btn.addEventListener('click', () => openApp('images'));
            });
          } else {
            const renderedBody = msg.text
              ? renderMessageMarkdown(msg.text, srcs, msg.mode || 'echo', `chat_m${msgIdx}`) + (msg.streaming ? '<span class="stream-cursor" aria-hidden="true"></span>' : '')
              : (msg.streaming ? renderTextThinkingHtml(msg.mode || 'echo', msg.streamStatus || '', msg._startedAt || 0, false) : '');

            row.innerHTML = `
              <div class="flex items-center justify-between gap-2 flex-wrap">
                <div class="flex items-center gap-2 min-w-0">
                  <span class="msg-badge text-[11px] font-medium text-[var(--ink-muted)] lowercase truncate">${esc(badgeText + (msg.streaming ? '' : thoughtMeta))}</span>
                  <span class="msg-stream-status ${msg.streamStatus && msg.text ? '' : 'hidden'} stream-status-pill">${esc(msg.streamStatus || '')}</span>
                </div>
                <div class="msg-src-trigger-slot">
                  ${srcs.length ? `<button type="button" class="open-srcs-btn glass-chip inline-flex items-center gap-2 px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"><span class="inline-flex items-center">${favStack}</span><span>${srcs.length} source${srcs.length === 1 ? '' : 's'}</span></button>` : ''}
                </div>
              </div>
              <div class="msg-prose prose-arius">${renderedBody}</div>
              <div class="msg-asset-loader empty:hidden"></div>
              ${assets.length ? `
                <div class="flex items-center gap-2 overflow-x-auto pb-1">
                  ${assets.map((as, aIdx) => `
                    <button type="button" data-asset-idx="${aIdx}" class="open-lidar-asset glass-tile glass-tile-interactive shrink-0 rounded-2xl p-1.5 flex items-center gap-2 text-left cursor-pointer max-w-[210px]">
                      <img src="${safeUrl(as.url)}" alt="${esc(as.prompt)}" class="w-10 h-10 rounded-xl object-cover shrink-0 img-reveal-focus" />
                      <span class="min-w-0">
                        <span class="block text-[10.5px] font-medium text-[var(--ink)] truncate">Visual asset</span>
                        <span class="block text-[10px] text-[var(--ink-muted)] truncate">${esc(as.prompt)}</span>
                      </span>
                    </button>`).join('')}
                </div>` : ''}
              <div class="msg-src-cards ${srcs.length ? 'flex gap-2 overflow-x-auto pb-1' : 'hidden'}">
                ${srcs.slice(0, 5).map(s => `
                  <a href="${esc(safeUrl(s.url))}" target="_blank" rel="noopener noreferrer" class="glass-tile glass-tile-interactive shrink-0 w-[184px] p-2.5 rounded-2xl">
                    <div class="flex items-center gap-1.5 mb-1">
                      <img src="${getFaviconUrl(s.url)}" class="w-3.5 h-3.5 rounded-sm" alt="" onerror="this.style.display='none'" />
                      <span class="text-[10.5px] text-[var(--ink-muted)] truncate">${esc(s.domain || getHostname(s.url))}</span>
                    </div>
                    <div class="text-[11.5px] font-medium leading-snug line-clamp-2">${esc(s.title)}</div>
                  </a>`).join('')}
              </div>`;
            row.querySelector('.open-srcs-btn')?.addEventListener('click', () => openSourcesDrawer(srcs));
            row.querySelectorAll('.open-lidar-asset').forEach(btn => {
              btn.addEventListener('click', () => {
                const as = assets[Number(btn.dataset.assetIdx)];
                if (!as) return;
                document.getElementById('lightbox-img').src = safeUrl(as.url);
                document.getElementById('lightbox-caption').textContent = as.prompt;
                const lb = document.getElementById('lightbox-modal');
                lb.classList.remove('hidden'); lb.classList.add('flex');
              });
            });
            wireCodeCardButtons(row);
          }
        }
        thread.appendChild(row);
      });

      scroll.scrollTop = scroll.scrollHeight;
    }

    async function runChatImageGen(chat, msgIdx, imagePrompt, ratio, refImages = []) {
      const sendBtn = document.getElementById('btn-send');
      const assistantMsg = chat?.messages?.[msgIdx];
      if (!assistantMsg) return;

      const startedAt = performance.now();
      assistantMsg.isImageGen = true;
      assistantMsg.imagePrompt = imagePrompt;
      assistantMsg.aspectRatio = ratio;
      assistantMsg.modelUsed = 'nano banana 3';
      assistantMsg.assets = [];
      assistantMsg.text = '';
      assistantMsg.error = '';
      assistantMsg.streaming = true;
      assistantMsg.thoughtSec = '';
      assistantMsg._startedAt = startedAt;

      activeGenerating = true;
      activeAbortCtrl = new AbortController();
      setSendButtonStreaming(sendBtn, true);
      renderMainView();

      const row = document.querySelector(`#chat-thread > [data-msg-idx="${msgIdx}"]`);
      const loaderHost = row?.querySelector('.msg-asset-loader');
      if (loaderHost) {
        activeChatAssetWidget = createImageThinkWidget(loaderHost, { compact: false });
      }
      const scrollEl = document.getElementById('chat-scroll');
      if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;

      try {
        const asset = await generateNanoBananaAsset(imagePrompt, ratio, activeAbortCtrl.signal, refImages);
        assistantMsg.thoughtSec = ((performance.now() - startedAt) / 1000).toFixed(1);
        assistantMsg.modelUsed = (asset.model || 'gemini-nano-banana-3').replace(/^gemini-/, '').replace(/-/g, ' ');
        assistantMsg.assets = [{
          prompt: imagePrompt,
          aspectRatio: ratio,
          model: asset.model,
          url: asset.url,
          fresh: true
        }];
        assistantMsg.text = asset.caption || '';

        state.images.unshift({
          id: 'im_' + Date.now(),
          prompt: imagePrompt,
          ratio,
          url: asset.url
        });
        if (state.images.length > 10) state.images = state.images.slice(0, 10);
      } catch (err) {
        if (err.name === 'AbortError') {
          assistantMsg.text = '*Stopped.*';
        } else {
          assistantMsg.error = err.message || 'Free image generation failed. Please try again.';
        }
      } finally {
        if (activeChatAssetWidget) {
          activeChatAssetWidget.destroy();
          activeChatAssetWidget = null;
        }
        delete assistantMsg._startedAt;
        assistantMsg.streaming = false;
        activeGenerating = false;
        activeAbortCtrl = null;
        setSendButtonStreaming(sendBtn, false);
        saveState();
        renderMainView();
      }
    }

    async function regenerateChatImage(chat, msgIdx) {
      if (activeGenerating || !chat) return;
      const assistantMsg = chat.messages[msgIdx];
      const userMsg = chat.messages[msgIdx - 1];
      if (!assistantMsg) return;
      const prompt = assistantMsg.imagePrompt || cleanImagePrompt(userMsg?.text || '');
      if (!prompt) { showToast('No prompt to regenerate'); return; }
      const ratio = assistantMsg.aspectRatio || extractImageAspectRatio(prompt);
      const refImages = (userMsg?.attachments || [])
        .filter(a => a.isImage && a.data)
        .map(a => ({ mimeType: a.mimeType, data: a.data }));
      await runChatImageGen(chat, msgIdx, prompt, ratio, refImages);
    }

    async function sendChatMessage() {
      const sendBtn = document.getElementById('btn-send');
      if (activeGenerating) {
        if (activeAbortCtrl) activeAbortCtrl.abort();
        return;
      }
      const inp = document.getElementById('chat-input');
      const text = inp.value.trim();
      if (!text && !pendingAttachments.length) return;

      let chat = getActiveChat();
      if (!chat) {
        chat = {
          id: 'c_' + Date.now(),
          title: text ? text.slice(0, 44) : (pendingAttachments[0]?.name || 'New chat'),
          messages: []
        };
        state.chats.unshift(chat);
        state.activeChatId = chat.id;
      }

      const mode = state.mode || 'echo';
      const currentAttachments = pendingAttachments.map(a => ({ name: a.name, mimeType: a.mimeType, data: a.data, isImage: a.isImage }));
      const hasImageAttachment = currentAttachments.some(a => a.isImage && a.data);
      const isImageRequest = detectImageIntent(text, mode, hasImageAttachment);

      const startedAt = performance.now();
      chat.messages.push({
        role: 'user',
        text,
        attachments: currentAttachments,
        mode: isImageRequest ? 'nano banana 3' : mode
      });

      const historySnapshot = chat.messages.slice();
      const assistantMsg = {
        role: 'model',
        text: '',
        mode: isImageRequest ? 'nano banana 3' : mode,
        isImageGen: isImageRequest,
        sources: [],
        assets: [],
        streaming: true,
        streamStatus: isImageRequest ? 'Warming Nano Banana 3...' : laneStatusText(mode),
        thoughtSec: '',
        _startedAt: startedAt
      };
      chat.messages.push(assistantMsg);

      inp.value = '';
      inp.style.height = 'auto';
      pendingAttachments = [];
      renderPendingAttachments();

      const msgIdx = chat.messages.length - 1;

      if (isImageRequest) {
        const imagePrompt = cleanImagePrompt(text) || 'Create an artistic enhanced version of the attached image';
        const ratio = extractImageAspectRatio(text);
        const refImages = currentAttachments.filter(a => a.isImage && a.data).map(a => ({ mimeType: a.mimeType, data: a.data }));
        queueMicrotask(saveState);
        await runChatImageGen(chat, msgIdx, imagePrompt, ratio, refImages);
        return;
      }

      activeGenerating = true;
      activeAbortCtrl = new AbortController();
      setSendButtonStreaming(sendBtn, true);
      renderMainView();

      const scrollEl = document.getElementById('chat-scroll');
      let gotFirstToken = false;

      const thinkTick = setInterval(() => {
        if (gotFirstToken) return;
        const row = document.querySelector(`#chat-thread > [data-msg-idx="${msgIdx}"]`);
        const tEl = row?.querySelector('.think-timer');
        if (tEl) tEl.textContent = `${((performance.now() - startedAt) / 1000).toFixed(1)}s`;
      }, 100);

      let rafPending = false;
      const scheduleDomUpdate = () => {
        if (rafPending) return;
        rafPending = true;
        requestAnimationFrame(() => {
          rafPending = false;
          const row = document.querySelector(`#chat-thread > [data-msg-idx="${msgIdx}"]`);
          if (!row) return;
          const proseEl = row.querySelector('.msg-prose');
          const statusEl = row.querySelector('.msg-stream-status');
          const badgeEl = row.querySelector('.msg-badge');
          if (badgeEl) badgeEl.textContent = mode + (assistantMsg.thoughtSec ? ` · ${assistantMsg.thoughtSec}s` : '');
          if (statusEl) {
            statusEl.textContent = assistantMsg.streamStatus || '';
            statusEl.classList.toggle('hidden', !(assistantMsg.streamStatus && assistantMsg.text));
          }
          if (proseEl) {
            if (assistantMsg.text) {
              proseEl.innerHTML = renderMessageMarkdown(assistantMsg.text, assistantMsg.sources, mode, `chat_m${msgIdx}`) + '<span class="stream-cursor" aria-hidden="true"></span>';
            } else {
              const lbl = row.querySelector('.think-shimmer-label');
              if (lbl) lbl.textContent = assistantMsg.streamStatus || laneStatusText(mode);
            }
          }
          if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
        });
      };

      queueMicrotask(saveState);

      try {
        const contents = historySnapshot.map(m => {
          const parts = [];
          (m.attachments || []).forEach(a => {
            if (a.isImage && a.data) parts.push({ inlineData: { mimeType: a.mimeType, data: a.data } });
            else if (!a.isImage) parts.push({ text: `[Attached file: ${a.name}]\n${a.data}` });
          });
          if (m.text) parts.push({ text: m.text });
          return { role: m.role === 'user' ? 'user' : 'model', parts };
        });

        const sys = buildAriusSystemPrompt(mode);

        const res = await streamGemini({
          lane: mode,
          contents,
          systemText: sys,
          useSearch: mode === 'sonar',
          signal: activeAbortCtrl.signal,
          onDelta: (txt) => {
            if (!gotFirstToken && txt) {
              gotFirstToken = true;
              clearInterval(thinkTick);
              assistantMsg.thoughtSec = ((performance.now() - startedAt) / 1000).toFixed(1);
            }
            assistantMsg.text = txt;
            scheduleDomUpdate();
          },
          onStatus: (st) => {
            assistantMsg.streamStatus = st;
            scheduleDomUpdate();
          },
          onSources: (srcs) => {
            assistantMsg.sources = srcs;
          }
        });

        const rawReplyText = res.text || (res.aborted ? '*Stopped.*' : 'No response returned.');
        if (!res.aborted && rawReplyText) {
          executeAriusActionTags(rawReplyText);
        }
        assistantMsg.text = stripAriusActionTags(rawReplyText) || (res.aborted ? '*Stopped.*' : 'Done.');
        assistantMsg.sources = res.sources || [];

        if (mode === 'lidar' && !res.aborted && assistantMsg.text.includes('{{ASSET:')) {
          const row = document.querySelector(`#chat-thread > [data-msg-idx="${msgIdx}"]`);
          const loaderHost = row?.querySelector('.msg-asset-loader');
          const hydrated = await hydrateLidarAssets(assistantMsg.text, {
            signal: activeAbortCtrl.signal,
            loaderHost,
            setWidgetRef: (w) => { activeChatAssetWidget = w; },
            onStatus: (st) => {
              assistantMsg.streamStatus = st;
              scheduleDomUpdate();
            }
          });
          assistantMsg.text = hydrated.text;
          assistantMsg.assets = hydrated.assets;
        }
      } catch (err) {
        assistantMsg.text = `Unable to respond right now. Check your connection or add an API key in **Settings**.\n\n*(${err.message})*`;
      } finally {
        clearInterval(thinkTick);
        if (activeChatAssetWidget) { activeChatAssetWidget.destroy(); activeChatAssetWidget = null; }
        delete assistantMsg._startedAt;
        assistantMsg.streaming = false;
        assistantMsg.streamStatus = '';
        activeGenerating = false;
        activeAbortCtrl = null;
        setSendButtonStreaming(sendBtn, false);
        saveState();
        renderMainView();
      }
    }

    /* =========================================================================
       8. SPOTLIGHT CHAT SEARCH
       ========================================================================= */
    function openSpotlight() {
      hideAllFloatingMenus();
      const m = document.getElementById('spotlight-modal');
      m.classList.remove('hidden');
      m.classList.add('flex');
      const inp = document.getElementById('spotlight-input');
      inp.value = '';
      renderSpotlightResults('');
      setTimeout(() => inp.focus(), 40);
    }

    function closeSpotlight() {
      const m = document.getElementById('spotlight-modal');
      m.classList.add('hidden');
      m.classList.remove('flex');
    }

    function renderSpotlightResults(query) {
      const box = document.getElementById('spotlight-results');
      const cnt = document.getElementById('spotlight-count');
      const q = query.trim().toLowerCase();
      const matches = state.chats.filter(c =>
        !q || c.title.toLowerCase().includes(q) || c.messages.some(m => (m.text || '').toLowerCase().includes(q))
      );
      cnt.textContent = `${state.chats.length} chat${state.chats.length === 1 ? '' : 's'}`;
      if (!matches.length) {
        box.innerHTML = '<div class="text-[12.5px] text-[var(--ink-muted)] text-center py-8">No matching conversations.</div>';
        return;
      }
      box.innerHTML = matches.map(c => `
        <div class="group flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl hover:bg-[var(--surface-soft)] transition-colors">
          <button type="button" class="spot-open flex-1 min-w-0 text-left cursor-pointer" data-id="${c.id}">
            <div class="text-[13px] font-medium truncate">${esc(c.title)}</div>
            <div class="text-[11px] text-[var(--ink-muted)]">${c.messages.length} message${c.messages.length === 1 ? '' : 's'}</div>
          </button>
          <button type="button" class="spot-del opacity-0 group-hover:opacity-100 w-7 h-7 rounded-full hover:bg-red-500/10 text-red-600 inline-flex items-center justify-center cursor-pointer" data-id="${c.id}" aria-label="Delete chat">&times;</button>
        </div>`).join('');
      box.querySelectorAll('.spot-open').forEach(b => {
        b.addEventListener('click', () => {
          state.activeChatId = b.dataset.id;
          closeSpotlight();
          renderMainView();
        });
      });
      box.querySelectorAll('.spot-del').forEach(b => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          state.chats = state.chats.filter(x => x.id !== b.dataset.id);
          if (state.activeChatId === b.dataset.id) state.activeChatId = null;
          saveState();
          renderSpotlightResults(document.getElementById('spotlight-input').value);
          renderMainView();
        });
      });
    }

    /* =========================================================================
       9. DICTATION, VOICE ORB OVERLAY & 43 INDEXEDDB VOICE PACKS
       ========================================================================= */
    let micRec = null;
    let micActive = false;

    function toggleDictation() {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) { showToast('Speech recognition is not supported in this browser'); return; }
      const btn = document.getElementById('btn-mic');
      if (micActive && micRec) { micRec.stop(); return; }
      micRec = new SR();
      micRec.lang = state.voiceLang || 'en-US';
      micRec.interimResults = false;
      micRec.onstart = () => { micActive = true; btn.classList.add('mic-live'); showToast('Listening...'); };
      micRec.onresult = (e) => {
        const t = e.results[0]?.[0]?.transcript || '';
        const inp = document.getElementById('chat-input');
        inp.value = (inp.value ? inp.value + ' ' : '') + t;
        autoGrowTextarea(inp);
        inp.focus();
      };
      micRec.onerror = () => showToast('Could not capture voice');
      micRec.onend = () => { micActive = false; btn.classList.remove('mic-live'); };
      micRec.start();
    }

    let orbRaf = null;
    let orbPhase = 0;
    let orbMode = 'idle';
    let voiceRec = null;

    function drawVoiceOrb() {
      const c = document.getElementById('voice-orb-canvas') || pipOrbWindow?.document?.getElementById('voice-orb-canvas');
      if (!c) return;
      const ctx = c.getContext('2d');
      const w = c.width, h = c.height;
      ctx.clearRect(0, 0, w, h);
      orbPhase += orbMode === 'speaking' ? 0.065 : orbMode === 'listening' ? 0.045 : 0.018;
      const baseR = orbMode === 'speaking' ? 76 : orbMode === 'listening' ? 72 : 64;
      const amp = orbMode === 'speaking' ? 11 : orbMode === 'listening' ? 8 : 3.5;

      const grad = ctx.createRadialGradient(w / 2 - 18, h / 2 - 18, 12, w / 2, h / 2, baseR + 28);
      if (state.theme === 'dark') {
        grad.addColorStop(0, '#E8ECF8');
        grad.addColorStop(0.55, '#6C84C9');
        grad.addColorStop(1, 'rgba(72, 62, 130, 0.2)');
      } else {
        grad.addColorStop(0, '#FFFFFF');
        grad.addColorStop(0.55, '#8DA6D8');
        grad.addColorStop(1, 'rgba(130, 120, 198, 0.16)');
      }

      ctx.beginPath();
      const steps = 96;
      for (let i = 0; i <= steps; i++) {
        const a = (i / steps) * Math.PI * 2;
        const r = baseR + Math.sin(a * 3 + orbPhase) * amp + Math.cos(a * 5 - orbPhase * 1.3) * (amp * 0.45);
        const x = w / 2 + Math.cos(a) * r;
        const y = h / 2 + Math.sin(a) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();
      orbRaf = requestAnimationFrame(drawVoiceOrb);
    }

    function openVoiceOverlay() {
      hideAllFloatingMenus();
      const ov = document.getElementById('voice-overlay');
      const sel = document.getElementById('voice-lang-select');
      sel.innerHTML = VOICE_LANGUAGES.map(l => `<option value="${l.code}" ${state.voiceLang === l.code ? 'selected' : ''}>${esc(l.label)}</option>`).join('');
      ov.classList.remove('hidden');
      ov.classList.add('flex');
      orbMode = 'idle';
      setVoiceUiText('Tap Start listening to talk', '');
      syncVoiceControlButtons();
      if (orbRaf) cancelAnimationFrame(orbRaf);
      drawVoiceOrb();
    }

    let pipOrbWindow = null;
    let wakeRec = null;
    let wakeActive = false;
    let voiceHistory = [];

    function syncVoiceControlButtons() {
      const j = getJarvisState();
      const wakeBtn = document.getElementById('voice-wake-btn');
      const loopBtn = document.getElementById('voice-loop-btn');
      const floatBtn = document.getElementById('voice-float-orb');
      if (wakeBtn) {
        wakeBtn.textContent = j.wakeWordEnabled ? 'Wake: On' : 'Wake: Off';
        wakeBtn.classList.toggle('jarvis-chip-active', Boolean(j.wakeWordEnabled));
      }
      if (loopBtn) {
        loopBtn.textContent = j.continuousVoice ? 'Loop: On' : 'Loop: Off';
        loopBtn.classList.toggle('jarvis-chip-active', Boolean(j.continuousVoice));
      }
      if (floatBtn) {
        const isPopped = Boolean(pipOrbWindow && !pipOrbWindow.closed);
        floatBtn.textContent = isPopped ? 'Dock Orb' : 'Float Orb';
        floatBtn.classList.toggle('jarvis-chip-active', isPopped);
      }
    }

    function setVoiceUiText(statusText, transcriptText = null) {
      const findInDocs = (id) => document.getElementById(id) || pipOrbWindow?.document?.getElementById(id) || null;
      const stEl = findInDocs('voice-status');
      const trEl = findInDocs('voice-transcript');
      if (stEl && statusText !== null) stEl.textContent = statusText;
      if (trEl && transcriptText !== null) trEl.textContent = transcriptText;
    }

    function startWakeWordListener() {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) {
        showToast('Wake word requires Chrome or Edge speech recognition');
        getJarvisState().wakeWordEnabled = false;
        saveState();
        syncVoiceControlButtons();
        return;
      }
      if (wakeRec) { try { wakeRec.stop(); } catch {} wakeRec = null; }
      const j = getJarvisState();
      const targetPhrase = String(j.wakePhrase || 'hey arius').toLowerCase().trim();
      wakeRec = new SR();
      wakeRec.lang = state.voiceLang || 'en-US';
      wakeRec.continuous = true;
      wakeRec.interimResults = true;
      wakeActive = true;

      wakeRec.onresult = (e) => {
        if (!getJarvisState().wakeWordEnabled) return;
        const latest = e.results[e.results.length - 1];
        const spoken = String(latest?.[0]?.transcript || '').toLowerCase().trim();
        if (spoken && spoken.includes(targetPhrase)) {
          try { wakeRec.stop(); } catch {}
          showToast(`Wake phrase detected: "${targetPhrase}"`);
          openVoiceOverlay();
          setTimeout(() => startVoiceTurn(), 240);
        }
      };

      wakeRec.onend = () => {
        if (getJarvisState().wakeWordEnabled && orbMode === 'idle') {
          setTimeout(() => {
            if (getJarvisState().wakeWordEnabled && orbMode === 'idle') {
              try { wakeRec?.start(); } catch {}
            }
          }, 600);
        } else {
          wakeActive = false;
        }
      };

      wakeRec.onerror = () => {
        wakeActive = false;
      };

      try {
        wakeRec.start();
        showToast(`Listening for "${targetPhrase}"`);
      } catch {}
      syncVoiceControlButtons();
      refreshOpenJarvisWindow();
    }

    function stopWakeWordListener() {
      wakeActive = false;
      if (wakeRec) {
        try { wakeRec.onend = null; wakeRec.stop(); } catch {}
        wakeRec = null;
      }
      syncVoiceControlButtons();
      refreshOpenJarvisWindow();
    }

    function toggleWakeWord(forceVal = null) {
      const j = getJarvisState();
      j.wakeWordEnabled = forceVal === null ? !j.wakeWordEnabled : Boolean(forceVal);
      saveState();
      if (j.wakeWordEnabled) startWakeWordListener();
      else stopWakeWordListener();
    }

    async function toggleFloatingPipOrb() {
      if (pipOrbWindow && !pipOrbWindow.closed) {
        pipOrbWindow.close();
        pipOrbWindow = null;
        syncVoiceControlButtons();
        return;
      }
      if (!('documentPictureInPicture' in window)) {
        showToast('Floating Orb requires desktop Chrome or Edge 116+');
        return;
      }
      const ov = document.getElementById('voice-overlay');
      if (ov && ov.classList.contains('hidden')) {
        openVoiceOverlay();
      }
      const homeSlot = document.querySelector('#voice-overlay .my-auto');
      const canvas = document.getElementById('voice-orb-canvas');
      const statusEl = document.getElementById('voice-status');
      const transcriptEl = document.getElementById('voice-transcript');
      if (!homeSlot || !canvas || !statusEl || !transcriptEl) return;

      try {
        pipOrbWindow = await window.documentPictureInPicture.requestWindow({ width: 276, height: 344 });
      } catch (err) {
        showToast('Could not pop out Floating Orb: ' + (err.message || 'Blocked'));
        return;
      }

      const pdoc = pipOrbWindow.document;
      pdoc.title = 'arius · Orb';
      const dark = state.theme === 'dark';
      const style = pdoc.createElement('style');
      style.textContent = `
        * { box-sizing: border-box; font-family: Inter, -apple-system, BlinkMacSystemFont, sans-serif; }
        body {
          margin: 0; height: 100vh; width: 100vw;
          display: flex; flex-direction: column; align-items: center; justify-content: center;
          gap: 10px; padding: 14px; overflow: hidden; user-select: none;
          background: ${dark
            ? 'radial-gradient(circle at 30% 20%, #1c2235 0%, #0b0b0e 72%)'
            : 'radial-gradient(circle at 30% 20%, #f5f8ff 0%, #dce4f4 76%)'};
          color: ${dark ? '#F5F5F7' : '#111113'};
        }
        .pip-badge {
          font-size: 10.5px; letter-spacing: 0.08em; text-transform: uppercase;
          opacity: 0.58; font-weight: 600;
        }
        canvas { width: 156px !important; height: 156px !important; cursor: pointer; }
        #voice-status { font-size: 12px; opacity: 0.72; text-align: center; }
        #voice-transcript {
          font-size: 12.5px; line-height: 1.38; text-align: center;
          max-height: 58px; overflow-y: auto; padding: 0 6px; user-select: text;
        }
        .pip-bar { display: flex; align-items: center; gap: 7px; margin-top: 2px; }
        .pip-btn {
          border-radius: 999px; padding: 7px 14px; font-size: 12px; font-weight: 500;
          cursor: pointer; border: 1px solid ${dark ? 'rgba(255,255,255,0.18)' : 'rgba(15,23,42,0.14)'};
          background: ${dark ? 'rgba(255,255,255,0.08)' : 'rgba(255,255,255,0.72)'};
          color: inherit; transition: opacity 150ms ease, transform 120ms ease;
        }
        .pip-btn:active { transform: scale(0.96); }
        .pip-btn-primary {
          background: ${dark ? '#F5F5F7' : '#111113'};
          color: ${dark ? '#0B0B0E' : '#FFFFFF'};
          border-color: transparent;
        }
      `;
      pdoc.head.appendChild(style);

      const badge = pdoc.createElement('div');
      badge.className = 'pip-badge';
      badge.textContent = 'arius · live orb';

      const bar = pdoc.createElement('div');
      bar.className = 'pip-bar';

      const speakBtn = pdoc.createElement('button');
      speakBtn.type = 'button';
      speakBtn.className = 'pip-btn pip-btn-primary';
      speakBtn.textContent = 'Speak';
      speakBtn.addEventListener('click', () => startVoiceTurn());

      const loopBtn = pdoc.createElement('button');
      loopBtn.type = 'button';
      loopBtn.className = 'pip-btn';
      const syncPipLoop = () => {
        loopBtn.textContent = getJarvisState().continuousVoice ? 'Loop: On' : 'Loop: Off';
      };
      syncPipLoop();
      loopBtn.addEventListener('click', () => {
        const j = getJarvisState();
        j.continuousVoice = !j.continuousVoice;
        saveState();
        syncPipLoop();
        syncVoiceControlButtons();
      });

      const muteBtn = pdoc.createElement('button');
      muteBtn.type = 'button';
      muteBtn.className = 'pip-btn';
      muteBtn.textContent = 'Mute';
      muteBtn.addEventListener('click', () => {
        if (window.speechSynthesis) speechSynthesis.cancel();
        orbMode = 'idle';
        setVoiceUiText('Muted — click Speak to talk');
      });

      canvas.onclick = () => startVoiceTurn();
      bar.append(speakBtn, loopBtn, muteBtn);
      pdoc.body.append(badge, canvas, statusEl, transcriptEl, bar);

      // Keep canvas animation alive even while overlay is closed in main tab
      if (!orbRaf) drawVoiceOrb();
      syncVoiceControlButtons();

      pipOrbWindow.addEventListener('pagehide', () => {
        canvas.onclick = null;
        homeSlot.append(canvas, statusEl, transcriptEl);
        pipOrbWindow = null;
        syncVoiceControlButtons();
        const overlayEl = document.getElementById('voice-overlay');
        if (overlayEl && overlayEl.classList.contains('hidden') && orbRaf) {
          cancelAnimationFrame(orbRaf);
          orbRaf = null;
        }
      }, { once: true });
    }

    function closeVoiceOverlay() {
      const ov = document.getElementById('voice-overlay');
      ov.classList.add('hidden');
      ov.classList.remove('flex');
      const pipAlive = Boolean(pipOrbWindow && !pipOrbWindow.closed);
      if (!pipAlive) {
        if (orbRaf) { cancelAnimationFrame(orbRaf); orbRaf = null; }
        if (voiceRec) { try { voiceRec.stop(); } catch {} }
        if (window.speechSynthesis) speechSynthesis.cancel();
      }
    }

    function speakText(text, lang) {
      if (!window.speechSynthesis) return;
      speechSynthesis.cancel();
      const j = getJarvisState();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = lang || state.voiceLang || 'en-US';
      u.rate = Number.isFinite(Number(j.voiceRate)) ? Math.max(0.6, Math.min(1.6, Number(j.voiceRate))) : 1.04;
      u.pitch = Number.isFinite(Number(j.voicePitch)) ? Math.max(0.6, Math.min(1.5, Number(j.voicePitch))) : 1.0;
      orbMode = 'speaking';
      setVoiceUiText('Speaking...');
      u.onend = () => {
        orbMode = 'idle';
        const isOpen = !document.getElementById('voice-overlay')?.classList.contains('hidden') || Boolean(pipOrbWindow && !pipOrbWindow.closed);
        if (getJarvisState().continuousVoice && isOpen) {
          setVoiceUiText('Listening again...');
          setTimeout(() => startVoiceTurn(), 260);
        } else {
          setVoiceUiText('Tap Speak to reply');
          if (getJarvisState().wakeWordEnabled) startWakeWordListener();
        }
      };
      u.onerror = () => { orbMode = 'idle'; };
      speechSynthesis.speak(u);
    }

    function startVoiceTurn() {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!SR) { showToast('Speech recognition unavailable in this browser'); return; }
      if (window.speechSynthesis) speechSynthesis.cancel();
      if (wakeRec) { try { wakeRec.stop(); } catch {} }
      voiceRec = new SR();
      voiceRec.lang = state.voiceLang || 'en-US';
      voiceRec.interimResults = false;
      orbMode = 'listening';
      setVoiceUiText('Listening...');
      voiceRec.onresult = async (e) => {
        const transcript = e.results[0]?.[0]?.transcript || '';
        setVoiceUiText('Thinking...', transcript);
        orbMode = 'idle';
        try {
          const langLabel = VOICE_LANGUAGES.find(l => l.code === state.voiceLang)?.label || state.voiceLang;
          voiceHistory.push({ role: 'user', parts: [{ text: transcript }] });
          if (voiceHistory.length > 12) voiceHistory = voiceHistory.slice(-12);

          const res = await callGemini({
            lane: 'echo',
            contents: voiceHistory,
            systemText: buildAriusSystemPrompt('echo', { isVoice: true, langLabel })
          });
          const rawReply = res?.candidates?.[0]?.content?.parts?.[0]?.text || 'I heard you.';
          executeAriusActionTags(rawReply);
          const cleanReply = stripAriusActionTags(rawReply) || 'Done.';
          voiceHistory.push({ role: 'model', parts: [{ text: cleanReply }] });
          setVoiceUiText('Speaking...', cleanReply);
          speakText(cleanReply, state.voiceLang);
        } catch (err) {
          setVoiceUiText('Voice AI unavailable — configure AI Router in Settings');
          showToast(err.message || 'Router error', 3400);
        }
      };
      voiceRec.onerror = () => {
        orbMode = 'idle';
        setVoiceUiText('Could not hear clearly — try again');
      };
      voiceRec.start();
    }

    function openVoiceDb() {
      return new Promise((resolve, reject) => {
        if (!window.indexedDB) { reject(new Error('IndexedDB unavailable')); return; }
        const req = indexedDB.open(VOICE_DB_NAME, 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains(VOICE_STORE_NAME)) {
            req.result.createObjectStore(VOICE_STORE_NAME, { keyPath: 'code' });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }

    async function loadDownloadedPacks() {
      try {
        const db = await openVoiceDb();
        const tx = db.transaction(VOICE_STORE_NAME, 'readonly');
        const req = tx.objectStore(VOICE_STORE_NAME).getAllKeys();
        req.onsuccess = () => {
          downloadedPacks.clear();
          (req.result || []).forEach(k => downloadedPacks.add(String(k)));
          updatePacksSummary();
        };
      } catch {}
    }

    async function saveVoicePack(code) {
      const lang = VOICE_LANGUAGES.find(l => l.code === code);
      if (!lang) return;
      try {
        const db = await openVoiceDb();
        const tx = db.transaction(VOICE_STORE_NAME, 'readwrite');
        tx.objectStore(VOICE_STORE_NAME).put({ code, label: lang.label, savedAt: Date.now() });
        downloadedPacks.add(code);
        renderPacksList(document.getElementById('packs-search')?.value || '');
        updatePacksSummary();
        showToast(`${lang.label} pack saved`);
      } catch {
        showToast('Could not save pack locally');
      }
    }

    async function deleteVoicePack(code) {
      try {
        const db = await openVoiceDb();
        const tx = db.transaction(VOICE_STORE_NAME, 'readwrite');
        tx.objectStore(VOICE_STORE_NAME).delete(code);
        downloadedPacks.delete(code);
        renderPacksList(document.getElementById('packs-search')?.value || '');
        updatePacksSummary();
      } catch {}
    }

    function updatePacksSummary() {
      const el = document.getElementById('packs-summary');
      if (el) el.textContent = `${downloadedPacks.size} downloaded`;
    }

    function openPacksModal() {
      const m = document.getElementById('packs-modal');
      m.classList.remove('hidden');
      m.classList.add('flex');
      renderPacksList('');
    }

    function closePacksModal() {
      const m = document.getElementById('packs-modal');
      m.classList.add('hidden');
      m.classList.remove('flex');
    }

    function renderPacksList(filter) {
      const box = document.getElementById('packs-list');
      if (!box) return;
      const q = filter.trim().toLowerCase();
      const list = VOICE_LANGUAGES.filter(l => !q || l.label.toLowerCase().includes(q) || l.code.toLowerCase().includes(q));
      box.innerHTML = list.map(l => {
        const has = downloadedPacks.has(l.code);
        return `
          <div class="glass-tile flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl">
            <div class="min-w-0">
              <div class="text-[12.5px] font-medium truncate">${esc(l.label)}</div>
              <div class="text-[10.5px] text-[var(--ink-muted)] font-mono">${esc(l.code)}</div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              ${has
                ? `<button type="button" class="pk-del glass-chip px-2.5 py-1 rounded-full hover:text-red-600 text-[11px] cursor-pointer" data-code="${l.code}">Remove</button>`
                : `<button type="button" class="pk-dl px-2.5 py-1 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[11px] font-medium hover:opacity-85 cursor-pointer" data-code="${l.code}">Download</button>`}
            </div>
          </div>`;
      }).join('');
      box.querySelectorAll('.pk-dl').forEach(b => b.addEventListener('click', () => saveVoicePack(b.dataset.code)));
      box.querySelectorAll('.pk-del').forEach(b => b.addEventListener('click', () => deleteVoicePack(b.dataset.code)));
      updatePacksSummary();
    }

    /* =========================================================================
       10. DRAGGABLE LIQUID GLASS macOS WINDOWS & DOCK
       ========================================================================= */
    function renderDock() {
      const box = document.getElementById('dock-items');
      if (!box) return;
      const appIds = ['jarvis', 'images', 'tasks', 'study', 'terms', 'settings'];
      box.innerHTML = `
        <button type="button" id="dock-search-btn" class="relative w-10 h-10 rounded-full hover:bg-[var(--surface-soft)] inline-flex flex-col items-center justify-center transition-colors cursor-pointer" title="Search chats" aria-label="Search chats">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
        </button>
        ${appIds.map(id => {
          const isOpen = Boolean(state.openApps[id]);
          const isMin = Boolean(minimizedApps[id]);
          return `
            <button type="button" data-app="${id}" class="dock-app-btn relative w-10 h-10 rounded-full hover:bg-[var(--surface-soft)] inline-flex flex-col items-center justify-center transition-colors cursor-pointer" title="${esc(APP_META[id].title)}" aria-label="${esc(APP_META[id].title)}">
              ${APP_META[id].icon}
              ${isOpen ? `<span class="dock-dot absolute bottom-1 ${isMin ? 'is-minimized' : ''}"></span>` : ''}
            </button>`;
        }).join('')}
        <button type="button" id="dock-voice-btn" class="relative w-10 h-10 rounded-full hover:bg-[var(--surface-soft)] inline-flex flex-col items-center justify-center transition-colors cursor-pointer" title="Voice conversation" aria-label="Voice conversation">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="10" x2="4" y2="14"/><line x1="8" y1="6" x2="8" y2="18"/><line x1="12" y1="3" x2="12" y2="21"/><line x1="16" y1="6" x2="16" y2="18"/><line x1="20" y1="10" x2="20" y2="14"/></svg>
        </button>`;
      box.querySelector('#dock-search-btn')?.addEventListener('click', openSpotlight);
      box.querySelector('#dock-voice-btn')?.addEventListener('click', openVoiceOverlay);
      box.querySelectorAll('.dock-app-btn').forEach(b => {
        b.addEventListener('click', () => {
          const id = b.dataset.app;
          if (state.openApps[id] && minimizedApps[id]) {
            delete minimizedApps[id];
            const w = document.getElementById('win-' + id);
            if (w) {
              w.classList.remove('is-minimized');
              bringToFront(w);
            }
            updateFullscreenLayer();
            renderDock();
          } else {
            openApp(id);
          }
        });
      });
    }

    function updateDockClock() {
      const el = document.getElementById('dock-clock');
      if (!el) return;
      el.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }

    function updateFullscreenLayer() {
      const layer = document.getElementById('windows-layer');
      if (!layer) return;
      const anyFs = Object.keys(fullscreenApps).some(id => fullscreenApps[id] && !minimizedApps[id] && state.openApps[id]);
      layer.classList.toggle('has-fullscreen', anyFs);
    }

    function bringToFront(win) {
      windowZ += 1;
      win.style.zIndex = String(windowZ);
    }

    function openApp(id) {
      const meta = APP_META[id];
      if (!meta) return;
      const layer = document.getElementById('windows-layer');
      let win = document.getElementById('win-' + id);

      if (win) {
        delete minimizedApps[id];
        win.classList.remove('is-minimized');
        bringToFront(win);
        updateFullscreenLayer();
        renderDock();
        return;
      }

      state.openApps[id] = true;
      delete minimizedApps[id];

      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const w = Math.min(meta.w, vw - 24);
      const h = Math.min(meta.h, vh - 128);
      const saved = state.windowPositions[id];
      const left = saved ? Math.min(Math.max(8, saved.left), vw - w - 8) : Math.max(12, Math.round((vw - w) / 2));
      const top = saved ? Math.min(Math.max(70, saved.top), vh - 120) : Math.max(72, Math.round((vh - h) / 2) - 8);

      win = document.createElement('section');
      win.id = 'win-' + id;
      win.className = 'mac-window fixed rounded-[24px] overflow-hidden flex flex-col';
      win.style.width = `${w}px`;
      win.style.height = `${h}px`;
      win.style.left = `${left}px`;
      win.style.top = `${top}px`;
      bringToFront(win);

      win.innerHTML = `
        <div class="win-titlebar glass-titlebar px-4 py-3 flex items-center justify-between gap-2 cursor-grab active:cursor-grabbing shrink-0">
          <div class="win-lights">
            <button type="button" class="win-btn win-close" title="Close" aria-label="Close window">
              <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3.1 3.1L8.9 8.9M8.9 3.1L3.1 8.9" stroke="currentColor" stroke-width="1.65" stroke-linecap="round"/></svg>
            </button>
            <button type="button" class="win-btn win-min" title="Minimize (keeps state)" aria-label="Minimize window">
              <svg viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6H9.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>
            </button>
            <button type="button" class="win-btn win-max" title="Full screen" aria-label="Toggle full screen">
              <svg class="icon-enter-fs" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.3 2.3H6.6L2.3 6.6V2.3Z" fill="currentColor"/><path d="M9.7 9.7H5.4L9.7 5.4V9.7Z" fill="currentColor"/></svg>
              <svg class="icon-exit-fs" viewBox="0 0 12 12" aria-hidden="true"><path d="M5.4 5.4H2.1L5.4 2.1V5.4Z" fill="currentColor"/><path d="M6.6 6.6H9.9L6.6 9.9V6.6Z" fill="currentColor"/></svg>
            </button>
          </div>
          <span class="text-[12.5px] font-medium truncate">${esc(meta.title)}</span>
          <span class="w-[58px] shrink-0"></span>
        </div>
        <div class="win-body flex-1 min-h-0 ${id === 'study' ? 'p-0 overflow-hidden' : 'p-4 overflow-y-auto'} select-text"></div>`;

      layer.appendChild(win);

      win.addEventListener('pointerdown', () => bringToFront(win));

      win.querySelector('.win-close').addEventListener('click', (e) => {
        e.stopPropagation();
        closeApp(id);
      });
      win.querySelector('.win-min').addEventListener('click', (e) => {
        e.stopPropagation();
        minimizeApp(id);
      });
      win.querySelector('.win-max').addEventListener('click', (e) => {
        e.stopPropagation();
        toggleFullscreenApp(id);
      });

      const titlebar = win.querySelector('.win-titlebar');
      titlebar.addEventListener('dblclick', (e) => {
        if (e.target.closest('.win-lights')) return;
        toggleFullscreenApp(id);
      });

      let dragging = false, sx = 0, sy = 0, ol = 0, ot = 0;
      const onMove = (e) => {
        if (!dragging) return;
        const nl = Math.min(Math.max(8, ol + (e.clientX - sx)), window.innerWidth - 96);
        const nt = Math.min(Math.max(66, ot + (e.clientY - sy)), window.innerHeight - 104);
        win.style.left = `${nl}px`;
        win.style.top = `${nt}px`;
      };
      const onUp = () => {
        if (!dragging) return;
        dragging = false;
        win.classList.remove('is-dragging');
        state.windowPositions[id] = { left: parseInt(win.style.left, 10) || 12, top: parseInt(win.style.top, 10) || 72 };
        saveState();
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      titlebar.addEventListener('pointerdown', (e) => {
        if (e.target.closest('.win-lights') || fullscreenApps[id]) return;
        dragging = true;
        sx = e.clientX; sy = e.clientY;
        ol = parseInt(win.style.left, 10) || 0;
        ot = parseInt(win.style.top, 10) || 0;
        win.classList.add('is-dragging');
        document.getElementById('gl-mode-menu')?.classList.add('hidden');
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
      });
      win._cleanupDrag = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };

      renderAppBody(id, win.querySelector('.win-body'));
      saveState();
      renderDock();
    }

    function closeApp(id) {
      const win = document.getElementById('win-' + id);
      if (win) {
        if (typeof win._cleanupDrag === 'function') win._cleanupDrag();
        win.remove();
      }
      if (id === 'study') document.getElementById('gl-mode-menu')?.classList.add('hidden');
      if (id === 'images' && activeImgAppWidget) {
        activeImgAppWidget.destroy();
        activeImgAppWidget = null;
      }
      delete state.openApps[id];
      delete minimizedApps[id];
      delete fullscreenApps[id];
      updateFullscreenLayer();
      saveState();
      renderDock();
    }

    function minimizeApp(id) {
      const win = document.getElementById('win-' + id);
      if (!win) return;
      if (id === 'study') document.getElementById('gl-mode-menu')?.classList.add('hidden');
      minimizedApps[id] = true;
      win.classList.add('is-minimized');
      updateFullscreenLayer();
      renderDock();
    }

    function toggleFullscreenApp(id) {
      const win = document.getElementById('win-' + id);
      if (!win) return;
      if (id === 'study') document.getElementById('gl-mode-menu')?.classList.add('hidden');
      fullscreenApps[id] = !fullscreenApps[id];
      win.classList.toggle('is-fullscreen', Boolean(fullscreenApps[id]));
      bringToFront(win);
      updateFullscreenLayer();
    }

    /* =========================================================================
       11. MINI-APP RENDERERS (Images, Tasks, Guided Learning, Terms, Settings)
       ========================================================================= */
    function renderAppBody(winAppId, body) {
      if (winAppId === 'jarvis') renderJarvisApp(body);
      else if (winAppId === 'images') renderImagesApp(body);
      else if (winAppId === 'tasks') renderTasksApp(body);
      else if (winAppId === 'study') renderGuidedLearningApp(body);
      else if (winAppId === 'terms') renderTermsApp(body);
      else if (winAppId === 'settings') renderSettingsApp(body);
    }

    /* ---- 11A. IMAGE LIBRARY & STUDIO (Nano Banana 3 + Snake & Ladders Loader) ---- */
    function renderImagesApp(body) {
      body.innerHTML = `
        <div class="flex flex-col gap-3">
          <div class="flex items-center gap-2">
            <input id="app-img-prompt" type="text" placeholder="Describe an image to create..." class="glass-input flex-1 px-3.5 py-2 rounded-full text-[13px] outline-none" />
            <button id="app-img-go" type="button" class="px-4 py-2 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[12.5px] font-medium hover:opacity-85 cursor-pointer shrink-0">Generate</button>
          </div>
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-1.5 flex-wrap">
              <span class="text-[11px] text-[var(--ink-muted)] mr-0.5">Ratio</span>
              ${['1:1', '16:9', '9:16', '3:4', '4:3'].map(r => `<button type="button" data-ratio="${r}" class="img-ratio-btn px-2.5 py-1 rounded-full text-[11.5px] cursor-pointer ${state.aspectRatio === r ? 'bg-[var(--ink)] text-[var(--bg)] border border-[var(--ink)]' : 'glass-chip'}">${r}</button>`).join('')}
            </div>
            <select id="app-img-model" class="glass-input px-2.5 py-1 rounded-full text-[11.5px] outline-none cursor-pointer">
              ${POLLINATIONS_IMAGE_MODELS.map(m => `<option value="${m.id}" ${(state.imageModel || 'flux') === m.id ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}
            </select>
          </div>
          <div id="app-img-loading" class="hidden"></div>
          <div id="app-img-grid" class="grid grid-cols-2 gap-2.5"></div>
        </div>`;

      const renderGrid = (revealNewest = false) => {
        const g = body.querySelector('#app-img-grid');
        if (!state.images.length) {
          g.innerHTML = '<div class="col-span-2 text-center py-10 text-[12.5px] text-[var(--ink-muted)]">Generated images appear here.</div>';
          return;
        }
        g.innerHTML = state.images.map((im, idx) => `
          <div class="group relative rounded-2xl overflow-hidden glass-tile">
            <img src="${safeUrl(im.url)}" alt="${esc(im.prompt)}" class="w-full h-36 object-cover cursor-pointer ${revealNewest && idx === 0 ? 'img-reveal-focus' : ''}" data-open-lb="${im.id}" />
            <div class="absolute top-2 right-2 flex gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
              <button type="button" data-dl-im="${im.id}" class="glass-chip px-2 py-1 rounded-full text-[10.5px] cursor-pointer">Save</button>
              <button type="button" data-del-im="${im.id}" class="glass-chip px-2 py-1 rounded-full text-[10.5px] text-red-600 cursor-pointer">&times;</button>
            </div>
          </div>`).join('');
        g.querySelectorAll('[data-open-lb]').forEach(el => el.addEventListener('click', () => {
          const im = state.images.find(x => x.id === el.dataset.openLb);
          if (!im) return;
          document.getElementById('lightbox-img').src = safeUrl(im.url);
          document.getElementById('lightbox-caption').textContent = im.prompt;
          const lb = document.getElementById('lightbox-modal');
          lb.classList.remove('hidden'); lb.classList.add('flex');
        }));
        g.querySelectorAll('[data-dl-im]').forEach(el => el.addEventListener('click', () => {
          const im = state.images.find(x => x.id === el.dataset.dlIm);
          if (!im) return;
          const a = document.createElement('a'); a.href = safeUrl(im.url); a.download = `arius-${im.id}.png`; a.click();
        }));
        g.querySelectorAll('[data-del-im]').forEach(el => el.addEventListener('click', () => {
          state.images = state.images.filter(x => x.id !== el.dataset.delIm);
          saveState();
          renderGrid(false);
        }));
      };
      renderGrid(false);

      body.querySelectorAll('.img-ratio-btn').forEach(b => {
        b.addEventListener('click', () => {
          state.aspectRatio = b.dataset.ratio;
          saveState();
          body.querySelectorAll('.img-ratio-btn').forEach(x => {
            const act = x.dataset.ratio === state.aspectRatio;
            x.className = `img-ratio-btn px-2.5 py-1 rounded-full text-[11.5px] cursor-pointer ${act ? 'bg-[var(--ink)] text-[var(--bg)] border border-[var(--ink)]' : 'glass-chip'}`;
          });
        });
      });

      const doGen = async () => {
        if (!requireAuth('Sign in or create an account to generate AI images.')) return;
        const inp = body.querySelector('#app-img-prompt');
        const prompt = inp.value.trim();
        if (!prompt) { showToast('Enter an image prompt first'); return; }
        const go = body.querySelector('#app-img-go');
        const ld = body.querySelector('#app-img-loading');
        go.disabled = true;
        ld.classList.remove('hidden');
        if (activeImgAppWidget) activeImgAppWidget.destroy();
        activeImgAppWidget = createImageThinkWidget(ld, { compact: false });
        try {
          const asset = await generateNanoBananaAsset(prompt, state.aspectRatio);
          state.images.unshift({
            id: 'im_' + Date.now(),
            prompt,
            ratio: state.aspectRatio,
            url: asset.url
          });
          if (state.images.length > 10) state.images = state.images.slice(0, 10);
          saveState();
          renderGrid(true);
        } catch (err) {
          showToast('Image generation unavailable: ' + (err.message || 'Try again').slice(0, 96), 4000);
        } finally {
          if (activeImgAppWidget) {
            activeImgAppWidget.destroy();
            activeImgAppWidget = null;
          }
          ld.innerHTML = '';
          ld.classList.add('hidden');
          go.disabled = false;
        }
      };
      body.querySelector('#app-img-model')?.addEventListener('change', (e) => {
        state.imageModel = e.target.value;
        saveState();
        showToast('Image model -> ' + e.target.value);
      });
      body.querySelector('#app-img-go').addEventListener('click', doGen);
      body.querySelector('#app-img-prompt').addEventListener('keydown', (e) => { if (e.key === 'Enter') doGen(); });
    }

    /* ---- 11B. TASKS ---- */
    function renderTasksApp(body) {
      let filter = 'all';
      body.innerHTML = `
        <div class="flex flex-col gap-3">
          <div class="flex items-center gap-1.5">
            <input id="app-task-inp" type="text" placeholder="Add a task or goal to break down..." class="glass-input flex-1 px-3.5 py-2 rounded-full text-[13px] outline-none" />
            <button id="app-task-ai" type="button" class="glass-chip px-3 py-2 rounded-full text-[12px] font-medium cursor-pointer shrink-0" title="AI breakdown">Plan</button>
            <button id="app-task-add" type="button" class="px-3.5 py-2 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[12.5px] font-medium hover:opacity-85 cursor-pointer shrink-0">Add</button>
          </div>
          <div class="flex items-center justify-between px-1">
            <div class="flex gap-1">
              ${['all', 'active', 'done'].map(f => `<button type="button" data-tf="${f}" class="tf-btn px-2.5 py-1 rounded-full text-[11.5px] cursor-pointer ${f === 'all' ? 'bg-[var(--ink)] text-[var(--bg)]' : 'hover:bg-[var(--surface-soft)]'}">${f === 'all' ? 'All' : f === 'active' ? 'Active' : 'Done'}</button>`).join('')}
            </div>
            <span id="app-task-cnt" class="text-[11px] text-[var(--ink-muted)]">0 remaining</span>
          </div>
          <div id="app-task-list" class="flex flex-col gap-1"></div>
        </div>`;

      const draw = () => {
        const list = body.querySelector('#app-task-list');
        const rem = state.tasks.filter(t => !t.done).length;
        body.querySelector('#app-task-cnt').textContent = `${rem} remaining`;
        const items = state.tasks.filter(t => filter === 'all' ? true : filter === 'active' ? !t.done : t.done);
        if (!items.length) {
          list.innerHTML = '<div class="text-center py-8 text-[12.5px] text-[var(--ink-muted)]">No tasks here yet.</div>';
          return;
        }
        list.innerHTML = items.map(t => `
          <div class="group glass-tile flex items-center justify-between gap-2 px-3 py-2 rounded-xl">
            <button type="button" data-tgl="${t.id}" class="flex items-center gap-2.5 flex-1 min-w-0 text-left cursor-pointer">
              <span class="w-4 h-4 rounded-full border border-[var(--ink)] inline-flex items-center justify-center shrink-0 ${t.done ? 'bg-[var(--ink)] text-[var(--bg)]' : ''}">
                ${t.done ? '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>' : ''}
              </span>
              <span class="text-[13px] truncate ${t.done ? 'line-through text-[var(--ink-muted)]' : ''}">${esc(t.text)}</span>
            </button>
            <button type="button" data-rm="${t.id}" class="opacity-0 group-hover:opacity-100 w-6 h-6 rounded-full hover:bg-[var(--surface-soft)] text-[var(--ink-muted)] cursor-pointer">&times;</button>
          </div>`).join('');
        list.querySelectorAll('[data-tgl]').forEach(b => b.addEventListener('click', () => {
          const item = state.tasks.find(x => x.id === b.dataset.tgl);
          if (item) { item.done = !item.done; saveState(); draw(); }
        }));
        list.querySelectorAll('[data-rm]').forEach(b => b.addEventListener('click', () => {
          state.tasks = state.tasks.filter(x => x.id !== b.dataset.rm);
          saveState(); draw();
        }));
      };
      draw();

      const add = (override) => {
        const inp = body.querySelector('#app-task-inp');
        const text = (override !== undefined ? override : inp.value).trim();
        if (!text) return;
        state.tasks.unshift({ id: 't_' + Date.now() + Math.random().toString(36).slice(2, 6), text, done: false });
        if (override === undefined) inp.value = '';
        saveState(); draw();
      };

      body.querySelector('#app-task-add').addEventListener('click', () => add());
      body.querySelector('#app-task-inp').addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
      body.querySelectorAll('.tf-btn').forEach(b => b.addEventListener('click', () => {
        filter = b.dataset.tf;
        body.querySelectorAll('.tf-btn').forEach(x => {
          x.className = `tf-btn px-2.5 py-1 rounded-full text-[11.5px] cursor-pointer ${x.dataset.tf === filter ? 'bg-[var(--ink)] text-[var(--bg)]' : 'hover:bg-[var(--surface-soft)]'}`;
        });
        draw();
      }));

      body.querySelector('#app-task-ai').addEventListener('click', async () => {
        const inp = body.querySelector('#app-task-inp');
        const goal = inp.value.trim();
        if (!goal) { showToast('Type a goal first'); return; }
        const btn = body.querySelector('#app-task-ai');
        btn.disabled = true;
        showToast('Breaking down goal...');
        try {
          const res = await callGemini({
            lane: 'echo',
            contents: [{ role: 'user', parts: [{ text: `Break down this goal into 4 to 6 concise actionable subtasks: "${goal}"` }] }],
            systemText: 'Return only a JSON array of concise strings.',
            generationConfig: {
              responseMimeType: 'application/json',
              responseSchema: { type: 'ARRAY', items: { type: 'STRING' } }
            }
          });
          const steps = JSON.parse(res?.candidates?.[0]?.content?.parts?.[0]?.text || '[]');
          if (Array.isArray(steps) && steps.length) {
            steps.reverse().forEach(s => add(s));
            inp.value = '';
            showToast(`Added ${steps.length} steps`);
          }
        } catch {
          showToast('AI Plan unavailable');
        } finally {
          btn.disabled = false;
        }
      });
    }

    /* ---- 11C. GUIDED LEARNING ---- */
    function renderGuidedLearningApp(body) {
      const gl = getGlState();
      body.innerHTML = `
        <div class="flex h-full min-h-0 relative overflow-hidden">
          <aside id="gl-sidebar" class="${gl.sidebarOpen === false ? 'hidden' : 'flex'} glass-sidebar w-[248px] sm:w-[268px] max-w-[78%] shrink-0 h-full flex-col overflow-hidden">
            <div class="px-3.5 py-3 border-b border-[var(--glass-divider)] flex items-center justify-between gap-2 shrink-0">
              <div class="flex items-center gap-2">
                <span class="text-[12.5px] font-medium">Sources</span>
                <span id="gl-source-count" class="px-1.5 py-0.5 rounded-full text-[10.5px] bg-[var(--surface-soft)] text-[var(--ink-muted)] tabular-nums">0/0</span>
              </div>
              <button id="gl-sidebar-close-btn" type="button" class="sm:hidden w-7 h-7 rounded-full hover:bg-[var(--surface-soft)] inline-flex items-center justify-center text-[15px] cursor-pointer" aria-label="Hide sources">&times;</button>
            </div>
            <div class="p-3 border-b border-[var(--glass-divider)] flex flex-col gap-2 shrink-0">
              <input id="gl-file-input" type="file" multiple class="hidden" accept="image/*,.pdf,.txt,.md,.csv,.json,.html,.css,.js,.ts,.py" />
              <button id="gl-upload-btn" type="button" class="w-full py-2 px-3 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[12px] font-medium inline-flex items-center justify-center gap-1.5 hover:opacity-85 active:scale-[0.98] transition-all cursor-pointer">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
                <span>Upload files &amp; images</span>
              </button>
              <div class="grid grid-cols-2 gap-1.5">
                <button id="gl-link-toggle" type="button" class="glass-chip py-1.5 px-2.5 rounded-full text-[11.5px] font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
                  <span>Website</span>
                </button>
                <button id="gl-note-toggle" type="button" class="glass-chip py-1.5 px-2.5 rounded-full text-[11.5px] font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>
                  <span>Paste text</span>
                </button>
              </div>
              <div id="gl-link-form" class="hidden pt-1 flex flex-col gap-1.5">
                <input id="gl-link-url" type="url" placeholder="https://example.com/article" class="glass-input w-full px-3 py-1.5 rounded-xl text-[12px] outline-none" />
                <input id="gl-link-title" type="text" placeholder="Optional label" class="glass-input w-full px-3 py-1.5 rounded-xl text-[12px] outline-none" />
                <div class="flex gap-1.5">
                  <button id="gl-link-cancel" type="button" class="glass-chip flex-1 py-1.5 rounded-full text-[11.5px] cursor-pointer">Cancel</button>
                  <button id="gl-link-save" type="button" class="flex-1 py-1.5 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[11.5px] font-medium cursor-pointer">Add link</button>
                </div>
              </div>
              <div id="gl-note-form" class="hidden pt-1 flex flex-col gap-1.5">
                <input id="gl-note-title" type="text" placeholder="Note title" class="glass-input w-full px-3 py-1.5 rounded-xl text-[12px] outline-none" />
                <textarea id="gl-note-text" rows="3" placeholder="Paste lecture notes or study material..." class="glass-input w-full px-3 py-1.5 rounded-xl text-[12px] outline-none resize-none"></textarea>
                <div class="flex gap-1.5">
                  <button id="gl-note-cancel" type="button" class="glass-chip flex-1 py-1.5 rounded-full text-[11.5px] cursor-pointer">Cancel</button>
                  <button id="gl-note-save" type="button" class="flex-1 py-1.5 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[11.5px] font-medium cursor-pointer">Save note</button>
                </div>
              </div>
            </div>
            <div id="gl-source-list" class="flex-1 overflow-y-auto p-2.5 flex flex-col gap-1.5"></div>
          </aside>

          <div class="flex-1 min-w-0 h-full flex flex-col overflow-hidden">
            <div class="glass-subbar px-4 py-2.5 flex items-center justify-between gap-2 shrink-0">
              <div class="flex items-center gap-2 min-w-0">
                <button id="gl-sidebar-toggle" type="button" class="glass-chip px-2.5 py-1 rounded-full text-[11.5px] font-medium inline-flex items-center gap-1.5 shrink-0 cursor-pointer">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><line x1="9" y1="3" x2="9" y2="21"/></svg>
                  <span>Sources</span>
                </button>
                <span id="gl-header-src-pill" class="text-[11.5px] text-[var(--ink-muted)] truncate">0 sources active</span>
              </div>
              <button id="gl-clear-chat" type="button" class="px-2.5 py-1 rounded-full text-[11.5px] text-[var(--ink-muted)] hover:text-[var(--ink)] hover:bg-[var(--surface-soft)] cursor-pointer shrink-0">New session</button>
            </div>
            <div id="gl-scroll" class="flex-1 min-h-0 overflow-y-auto px-4 sm:px-6 py-4">
              <div id="gl-thread" class="max-w-[720px] mx-auto min-h-full flex flex-col gap-5"></div>
            </div>

            <div class="px-3.5 sm:px-6 pb-3.5 pt-2 shrink-0">
              <div class="composer-pill max-w-[720px] mx-auto rounded-[24px] px-3.5 pt-2 pb-2">
                <textarea id="gl-prompt-input" rows="1" placeholder="Ask about your sources or research with sonar..." class="w-full bg-transparent border-0 outline-none resize-none text-[14px] leading-6 text-[var(--ink)] placeholder:text-[var(--ink-muted)] py-1 px-1 max-h-32 overflow-y-auto">${esc(gl.draft || '')}</textarea>
                <div class="flex items-center justify-between gap-2 pt-1.5">
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <button id="gl-mode-btn" type="button" class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[var(--pill-bg)] hover:bg-[var(--pill-hover)] text-[12px] font-medium cursor-pointer">
                      <span id="gl-mode-icon" class="inline-flex items-center opacity-85"></span>
                      <span id="gl-mode-label">sonar</span>
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>
                    </button>
                    <button id="gl-src-only-btn" type="button" aria-pressed="${Boolean(gl.sourceOnly)}" class="glass-chip inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[12px] font-medium cursor-pointer shrink-0">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
                      <span>Source-only</span>
                    </button>
                  </div>
                  <button id="gl-send-btn" type="button" class="w-8 h-8 rounded-full bg-[var(--ink)] text-[var(--bg)] inline-flex items-center justify-center hover:opacity-85 disabled:opacity-35 cursor-pointer shrink-0" aria-label="Ask Guided Learning">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>`;

      const updateGlControls = () => {
        const mode = gl.mode || 'sonar';
        const iconEl = body.querySelector('#gl-mode-icon');
        const lblEl = body.querySelector('#gl-mode-label');
        const srcBtn = body.querySelector('#gl-src-only-btn');
        if (!iconEl || !lblEl || !srcBtn) return;
        iconEl.innerHTML = MODE_META[mode].icon;
        lblEl.textContent = MODE_META[mode].label;
        srcBtn.setAttribute('aria-pressed', String(Boolean(gl.sourceOnly)));
        srcBtn.className = gl.sourceOnly
          ? 'inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[12px] font-medium transition-all cursor-pointer shrink-0'
          : 'glass-chip inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[12px] font-medium text-[var(--ink)] cursor-pointer shrink-0';
      };
      glControlsSyncCb = updateGlControls;

      const renderSources = () => {
        const list = body.querySelector('#gl-source-list');
        const activeCount = gl.sources.filter(s => s.active).length;
        body.querySelector('#gl-source-count').textContent = `${activeCount}/${gl.sources.length}`;
        body.querySelector('#gl-header-src-pill').textContent = `${activeCount} source${activeCount === 1 ? '' : 's'} active${gl.sourceOnly ? ' · strict' : ''}`;
        if (!gl.sources.length) {
          list.innerHTML = '<div class="text-[11.5px] text-[var(--ink-muted)] text-center py-8 px-2">Add images, PDFs, notes, or website links to guide arius.</div>';
          return;
        }
        list.innerHTML = gl.sources.map(s => `
          <div class="group flex items-center gap-2 p-2 rounded-xl border transition-colors ${s.active ? 'glass-tile' : 'bg-transparent border-transparent opacity-60 hover:opacity-90'}">
            <input type="checkbox" class="gl-src-chk accent-[var(--ink)] w-3.5 h-3.5 cursor-pointer shrink-0" data-id="${s.id}" ${s.active ? 'checked' : ''} aria-label="Include ${esc(s.title)}" />
            <div class="min-w-0 flex-1">
              <div class="text-[12px] font-medium truncate">${esc(s.title)}</div>
              <div class="text-[10.5px] text-[var(--ink-muted)] capitalize">${esc(s.type)}${s.sessionBinary && !glBinaryStore.has(s.id) ? ' · re-upload needed' : ''}</div>
            </div>
            <button type="button" class="gl-src-rm opacity-0 group-hover:opacity-100 w-6 h-6 rounded-full hover:bg-[var(--surface-soft)] text-[var(--ink-muted)] cursor-pointer shrink-0" data-id="${s.id}" aria-label="Remove">&times;</button>
          </div>`).join('');
        list.querySelectorAll('.gl-src-chk').forEach(chk => chk.addEventListener('change', () => {
          const item = gl.sources.find(x => x.id === chk.dataset.id);
          if (item) { item.active = chk.checked; saveState(); renderSources(); }
        }));
        list.querySelectorAll('.gl-src-rm').forEach(btn => btn.addEventListener('click', () => {
          gl.sources = gl.sources.filter(x => x.id !== btn.dataset.id);
          glBinaryStore.delete(btn.dataset.id);
          saveState();
          renderSources();
        }));
      };

      const renderThread = () => {
        const th = body.querySelector('#gl-thread');
        const sc = body.querySelector('#gl-scroll');
        if (!gl.messages.length) {
          th.innerHTML = `
            <div class="my-auto py-8 flex flex-col items-center text-center gap-4">
              <div>
                <h3 class="text-[22px] font-serif">Guided Learning</h3>
                <p class="text-[12.5px] text-[var(--ink-muted)] mt-1 max-w-[380px]">Upload sources on the left, then ask questions with live <strong>sonar</strong> research—or toggle <strong>Source-only</strong> for strict grounding.</p>
              </div>
              <div class="flex flex-wrap items-center justify-center gap-2">
                ${GL_STARTERS.map((st, idx) => `<button type="button" data-gl-starter="${idx}" class="gl-starter-chip glass-chip px-3.5 py-2 rounded-full text-[12px] cursor-pointer">${esc(st.label)}</button>`).join('')}
              </div>
            </div>`;
          th.querySelectorAll('.gl-starter-chip').forEach(b => b.addEventListener('click', () => {
            const st = GL_STARTERS[Number(b.dataset.glStarter)];
            if (!st) return;
            const inp = body.querySelector('#gl-prompt-input');
            inp.value = st.prompt;
            gl.draft = st.prompt;
            sendGl();
          }));
          return;
        }
        th.innerHTML = gl.messages.map((m, idx) => {
          if (m.role === 'user') {
            return `<div data-gl-idx="${idx}" class="flex justify-end"><div class="glass-tile max-w-[82%] rounded-[20px] px-4 py-2.5 text-[13.5px] leading-relaxed">${esc(m.text)}</div></div>`;
          }
          const srcs = m.sources || [];
          const favStack = srcs.slice(0, 3).map(s => `<img src="${getFaviconUrl(s.url)}" class="w-3.5 h-3.5 rounded-full -ml-1 first:ml-0" alt="" onerror="this.style.display='none'" />`).join('');
          const badge = m.mode || 'sonar';
          const thoughtMeta = (!m.streaming && m.thoughtSec) ? ` · ${m.thoughtSec}s` : '';
          const bodyHtml = m.text
            ? renderMessageMarkdown(m.text, srcs, m.mode || 'sonar', `gl_m${idx}`) + (m.streaming ? '<span class="stream-cursor" aria-hidden="true"></span>' : '')
            : (m.streaming ? renderTextThinkingHtml(m.mode || 'sonar', m.streamStatus || '', m._startedAt || 0, Boolean(m.sourceOnly)) : '');
          return `
            <div data-gl-idx="${idx}" class="flex flex-col gap-2">
              <div class="flex items-center justify-between gap-2 flex-wrap">
                <div class="flex items-center gap-2">
                  <span class="gl-badge text-[11px] font-medium text-[var(--ink-muted)]">${esc(badge)}${m.sourceOnly ? ' · source-only' : ''}${esc(thoughtMeta)}</span>
                  <span class="gl-status ${m.streamStatus && m.text ? '' : 'hidden'} stream-status-pill">${esc(m.streamStatus || '')}</span>
                </div>
                ${srcs.length ? `<button type="button" class="gl-open-srcs glass-chip inline-flex items-center gap-2 px-2.5 py-1 rounded-full text-[11px] font-medium cursor-pointer"><span class="inline-flex items-center">${favStack}</span><span>${srcs.length} web source${srcs.length === 1 ? '' : 's'}</span></button>` : ''}
              </div>
              <div class="gl-prose prose-arius text-[13.5px]">${bodyHtml}</div>
              <div class="gl-asset-loader empty:hidden"></div>
            </div>`;
        }).join('');

        th.querySelectorAll('.gl-open-srcs').forEach((btn, idx) => {
          const modelMsgs = gl.messages.filter(x => x.role === 'model' && (x.sources || []).length);
          btn.addEventListener('click', () => openSourcesDrawer(modelMsgs[idx]?.sources || []));
        });
        wireCodeCardButtons(th);
        sc.scrollTop = sc.scrollHeight;
      };

      const sendGl = async () => {
        const glSendBtn = body.querySelector('#gl-send-btn');
        if (glGenerating) {
          if (glAbortCtrl) glAbortCtrl.abort();
          return;
        }
        const inp = body.querySelector('#gl-prompt-input');
        const q = inp.value.trim();
        if (!q) return;
        const activeMode = gl.mode || 'sonar';
        const startedAt = performance.now();
        gl.messages.push({ role: 'user', text: q });
        const historySnapshot = gl.messages.slice();
        const assistantMsg = {
          role: 'model',
          text: '',
          mode: activeMode,
          sourceOnly: Boolean(gl.sourceOnly),
          sources: [],
          streaming: true,
          streamStatus: gl.sourceOnly ? 'Scanning your sources...' : laneStatusText(activeMode),
          thoughtSec: '',
          _startedAt: startedAt
        };
        gl.messages.push(assistantMsg);

        inp.value = '';
        gl.draft = '';
        autoGrowTextarea(inp);
        glGenerating = true;
        glAbortCtrl = new AbortController();
        setSendButtonStreaming(glSendBtn, true);
        renderThread();

        const glMsgIdx = gl.messages.length - 1;
        let glGotFirst = false;
        const glTick = setInterval(() => {
          if (glGotFirst) return;
          const row = body.querySelector(`[data-gl-idx="${glMsgIdx}"]`);
          const tEl = row?.querySelector('.think-timer');
          if (tEl) tEl.textContent = `${((performance.now() - startedAt) / 1000).toFixed(1)}s`;
        }, 100);

        let glRaf = false;
        const scheduleGlUpdate = () => {
          if (glRaf) return;
          glRaf = true;
          requestAnimationFrame(() => {
            glRaf = false;
            const row = body.querySelector(`[data-gl-idx="${glMsgIdx}"]`);
            const sc = body.querySelector('#gl-scroll');
            if (!row) return;
            const prose = row.querySelector('.gl-prose');
            const statusEl = row.querySelector('.gl-status');
            if (statusEl) {
              statusEl.textContent = assistantMsg.streamStatus || '';
              statusEl.classList.toggle('hidden', !(assistantMsg.streamStatus && assistantMsg.text));
            }
            if (prose) {
              if (assistantMsg.text) {
                prose.innerHTML = renderMessageMarkdown(assistantMsg.text, assistantMsg.sources, activeMode, `gl_m${glMsgIdx}`) + '<span class="stream-cursor" aria-hidden="true"></span>';
              } else {
                const lbl = row.querySelector('.think-shimmer-label');
                if (lbl) lbl.textContent = assistantMsg.streamStatus || (gl.sourceOnly ? 'Scanning your sources...' : laneStatusText(activeMode));
              }
            }
            if (sc) sc.scrollTop = sc.scrollHeight;
          });
        };

        queueMicrotask(saveState);

        try {
          const activeSources = gl.sources.filter(s => s.active);
          const sourceParts = [];
          activeSources.forEach((s, i) => {
            const bin = glBinaryStore.get(s.id) || s.data;
            if ((s.type === 'image' || s.type === 'pdf') && bin) {
              sourceParts.push({ text: `[Source ${i + 1}: ${s.title} (${s.type})]` });
              sourceParts.push({ inlineData: { mimeType: s.mimeType || (s.type === 'pdf' ? 'application/pdf' : 'image/png'), data: bin } });
            } else if (s.type === 'link') {
              sourceParts.push({ text: `[Source ${i + 1} Website Link: ${s.title}]\nURL: ${s.url}` });
            } else {
              sourceParts.push({ text: `[Source ${i + 1}: ${s.title}]\n${s.content || ''}` });
            }
          });

          const useSearch = !gl.sourceOnly && (activeMode === 'sonar');
          let sys = 'You are arius in Guided Learning mode, a calm, thorough study tutor.';
          if (gl.sourceOnly) {
            sys += ' STRICT SOURCE-ONLY MODE: Answer ONLY from the user\'s provided sources above. Do NOT use external live web claims. If the provided sources do NOT contain substantial information to answer the question, explicitly state that more sources on this topic should be uploaded, and then provide a clearly labeled separate section titled "### General Background (Encyclopedia Britannica)" containing brief foundational encyclopedic context.';
          } else {
            sys += ' Refer directly to the active uploaded sources AND supplement with accurate research and clear citations.';
          }

          const contents = [];
          if (sourceParts.length) {
            contents.push({ role: 'user', parts: [{ text: 'Active study sources:' }, ...sourceParts] });
            contents.push({ role: 'model', parts: [{ text: 'Understood. I have reviewed these active sources.' }] });
          }
          historySnapshot.forEach(m => contents.push({ role: m.role === 'user' ? 'user' : 'model', parts: [{ text: m.text }] }));

          const res = await streamGemini({
            lane: activeMode,
            contents,
            systemText: sys,
            useSearch,
            signal: glAbortCtrl.signal,
            onDelta: (txt) => {
              if (!glGotFirst && txt) {
                glGotFirst = true;
                clearInterval(glTick);
                assistantMsg.thoughtSec = ((performance.now() - startedAt) / 1000).toFixed(1);
              }
              assistantMsg.text = txt;
              scheduleGlUpdate();
            },
            onStatus: (st) => {
              assistantMsg.streamStatus = gl.sourceOnly && st ? 'Scanning your sources...' : st;
              scheduleGlUpdate();
            },
            onSources: (srcs) => {
              assistantMsg.sources = srcs;
            }
          });

          assistantMsg.text = res.text || (res.aborted ? '*Stopped.*' : 'No response returned.');
          assistantMsg.sources = res.sources || [];

          if (activeMode === 'lidar' && !res.aborted && assistantMsg.text.includes('{{ASSET:')) {
            const row = body.querySelector(`[data-gl-idx="${glMsgIdx}"]`);
            const loaderHost = row?.querySelector('.gl-asset-loader');
            const hydrated = await hydrateLidarAssets(assistantMsg.text, {
              signal: glAbortCtrl.signal,
              loaderHost,
              setWidgetRef: (w) => { activeGlAssetWidget = w; },
              onStatus: (st) => {
                assistantMsg.streamStatus = st;
                scheduleGlUpdate();
              }
            });
            assistantMsg.text = hydrated.text;
          }
        } catch (err) {
          assistantMsg.text = `Unable to respond right now. (${err.message})`;
        } finally {
          clearInterval(glTick);
          if (activeGlAssetWidget) { activeGlAssetWidget.destroy(); activeGlAssetWidget = null; }
          delete assistantMsg._startedAt;
          assistantMsg.streaming = false;
          assistantMsg.streamStatus = '';
          glGenerating = false;
          glAbortCtrl = null;
          setSendButtonStreaming(glSendBtn, false);
          saveState();
          renderThread();
        }
      };

      const sidebar = body.querySelector('#gl-sidebar');
      body.querySelector('#gl-sidebar-toggle').addEventListener('click', () => {
        gl.sidebarOpen = sidebar.classList.contains('hidden');
        sidebar.classList.toggle('hidden', !gl.sidebarOpen);
        sidebar.classList.toggle('flex', gl.sidebarOpen);
        saveState();
      });
      body.querySelector('#gl-sidebar-close-btn').addEventListener('click', () => {
        gl.sidebarOpen = false;
        sidebar.classList.add('hidden');
        sidebar.classList.remove('flex');
        saveState();
      });
      body.querySelector('#gl-clear-chat').addEventListener('click', () => {
        gl.messages = [];
        saveState();
        renderThread();
      });

      const fileInp = body.querySelector('#gl-file-input');
      body.querySelector('#gl-upload-btn').addEventListener('click', () => {
        if (!requireAuth('Sign in or create an account to upload sources to Guided Learning.')) return;
        fileInp.click();
      });
      fileInp.addEventListener('change', async (e) => {
        const files = Array.from(e.target.files || []);
        for (const f of files) {
          const id = 'src_' + Date.now() + Math.random().toString(36).slice(2, 6);
          if (f.type.startsWith('image/') || f.type === 'application/pdf') {
            const url = await readFileAsDataUrl(f);
            const b64 = url.split(',')[1] || '';
            glBinaryStore.set(id, b64);
            gl.sources.unshift({
              id,
              title: f.name,
              type: f.type === 'application/pdf' ? 'pdf' : 'image',
              mimeType: f.type,
              data: b64.length < 160000 ? b64 : undefined,
              sessionBinary: b64.length >= 160000,
              active: true
            });
          } else {
            const txt = await readFileAsText(f);
            gl.sources.unshift({ id, title: f.name, type: 'text', content: txt.slice(0, 60000), active: true });
          }
        }
        e.target.value = '';
        saveState();
        renderSources();
      });

      const linkForm = body.querySelector('#gl-link-form');
      const noteForm = body.querySelector('#gl-note-form');
      body.querySelector('#gl-link-toggle').addEventListener('click', () => {
        noteForm.classList.add('hidden');
        linkForm.classList.toggle('hidden');
      });
      body.querySelector('#gl-link-cancel').addEventListener('click', () => linkForm.classList.add('hidden'));
      body.querySelector('#gl-link-save').addEventListener('click', () => {
        const u = body.querySelector('#gl-link-url').value.trim();
        if (!/^https?:\/\//i.test(u)) { showToast('Enter a full https:// link'); return; }
        const t = body.querySelector('#gl-link-title').value.trim() || getHostname(u);
        gl.sources.unshift({ id: 'src_' + Date.now(), title: t, type: 'link', url: u, active: true });
        body.querySelector('#gl-link-url').value = '';
        body.querySelector('#gl-link-title').value = '';
        linkForm.classList.add('hidden');
        saveState(); renderSources();
      });

      body.querySelector('#gl-note-toggle').addEventListener('click', () => {
        linkForm.classList.add('hidden');
        noteForm.classList.toggle('hidden');
      });
      body.querySelector('#gl-note-cancel').addEventListener('click', () => noteForm.classList.add('hidden'));
      body.querySelector('#gl-note-save').addEventListener('click', () => {
        const txt = body.querySelector('#gl-note-text').value.trim();
        if (!txt) { showToast('Paste some study text first'); return; }
        const t = body.querySelector('#gl-note-title').value.trim() || 'Study note';
        gl.sources.unshift({ id: 'src_' + Date.now(), title: t, type: 'note', content: txt, active: true });
        body.querySelector('#gl-note-title').value = '';
        body.querySelector('#gl-note-text').value = '';
        noteForm.classList.add('hidden');
        saveState(); renderSources();
      });

      const glInp = body.querySelector('#gl-prompt-input');
      glInp.addEventListener('input', () => {
        autoGrowTextarea(glInp);
        gl.draft = glInp.value;
        saveState();
      });
      glInp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendGl(); }
      });
      body.querySelector('#gl-send-btn').addEventListener('click', sendGl);

      body.querySelector('#gl-mode-btn').addEventListener('click', (e) => {
        e.stopPropagation();
        const glModeMenu = document.getElementById('gl-mode-menu');
        if (!glModeMenu) return;
        const willOpen = glModeMenu.classList.contains('hidden');
        hideAllFloatingMenus();
        if (willOpen) {
          positionFloatingMenu(glModeMenu, e.currentTarget, { preferAbove: true, align: 'left', gap: 10 });
        }
      });

      body.querySelector('#gl-src-only-btn').addEventListener('click', () => {
        gl.sourceOnly = !gl.sourceOnly;
        saveState(); updateGlControls(); renderSources();
      });

      updateGlControls();
      renderSources();
      renderThread();
    }

    /* ---- 11D. TERMS & CONDITIONS ---- */
    function renderTermsApp(body) {
      body.innerHTML = `
        <div class="flex flex-col gap-4 h-full justify-between">
          <div class="flex flex-col gap-3">
            <div class="pb-2 border-b border-[var(--glass-divider)]">
              <h3 class="leading-tight"><span class="font-script text-[36px] leading-[0.8] pr-1">T</span><span class="font-serif italic text-[24px]">erms</span> <span class="font-serif text-[24px]">&amp; Conditions</span></h3>
              <p class="text-[12px] text-[var(--ink-muted)] mt-1">Key highlights for using the arius workspace.</p>
            </div>
            <div class="grid gap-2.5">
              <div class="glass-tile p-3 rounded-2xl">
                <div class="text-[12.5px] font-medium mb-0.5">Service &amp; AI Accuracy</div>
                <p class="text-[11.5px] text-[var(--ink-muted)] leading-relaxed">Verify important medical, legal, financial, or academic facts independently. AI responses can be incomplete.</p>
              </div>
              <div class="glass-tile p-3 rounded-2xl">
                <div class="text-[12.5px] font-medium mb-0.5">Guest &amp; Account Access</div>
                <p class="text-[11.5px] text-[var(--ink-muted)] leading-relaxed">Chat and voice work without signing in. Uploads and AI image generation require an account and unique @username.</p>
              </div>
              <div class="glass-tile p-3 rounded-2xl">
                <div class="text-[12.5px] font-medium mb-0.5">Content, Privacy &amp; Storage</div>
                <p class="text-[11.5px] text-[var(--ink-muted)] leading-relaxed">Workspace data saves locally in your browser (localStorage &amp; IndexedDB), with optional Firebase cloud sync.</p>
              </div>
              <div class="glass-tile p-3 rounded-2xl">
                <div class="text-[12.5px] font-medium mb-0.5">Acceptable Use &amp; Liability</div>
                <p class="text-[11.5px] text-[var(--ink-muted)] leading-relaxed">Use arius lawfully and responsibly. Provided "as is" without warranties to the extent permitted by law.</p>
              </div>
            </div>
          </div>
          <button id="btn-terms-learn-more" type="button" class="w-full py-2.5 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[13px] font-medium hover:opacity-85 active:scale-[0.98] transition-all cursor-pointer">
            Learn more
          </button>
        </div>`;
      body.querySelector('#btn-terms-learn-more').addEventListener('click', openFullTermsPage);
    }

    function openFullTermsPage() {
      const win = window.open('about:blank', '_blank');
      if (!win) {
        showToast('Please allow pop-ups to open the full Terms & Conditions page');
        return;
      }
      const isDark = state.theme === 'dark';
      const sections = [
        ['1. Acceptance of Terms', 'By accessing or using arius, you agree to be bound by these Terms & Conditions and all applicable laws. If you do not agree, please discontinue use of the workspace.'],
        ['2. Description of Service', 'arius is a minimalist AI workspace offering conversational chat (echo), grounded web research (sonar), code drafting with sandboxed previews (lidar), voice conversation with downloadable voice packs, image creation, task planning, and Guided Learning.'],
        ['3. Guest & Account Access', 'Guests may use core chat and voice tools without signing in. File uploads, study source attachments, and AI image generation require creating an account with a unique @username handle via Google, Microsoft, Meta, Phone, or Email.'],
        ['4. User Responsibilities & @username Handles', 'You are responsible for safeguarding your login credentials and activity under your handle. Impersonating others, automating abuse, or registering misleading @username tags is prohibited.'],
        ['5. AI Output & Accuracy Disclaimer', 'Responses are generated by automated language models and may occasionally contain errors, omissions, or outdated claims. Always independently verify critical medical, legal, financial, safety, or academic decisions.'],
        ['6. Uploaded Sources & Guided Learning', 'Files, images, PDFs, notes, and links added to Guided Learning remain under your control. Do not upload confidential records or copyrighted material you are not permitted to process.'],
        ['7. Acceptable Use Policy', 'You agree not to use arius to generate unlawful, abusive, deceptive, or harmful content, interfere with service availability, or attempt to extract unauthorized API keys or private account records.'],
        ['8. Local & Cloud Storage', 'Workspace data is cached locally inside your browser (localStorage and IndexedDB). When configured with cloud credentials, selected profile and workspace metadata may sync remotely.'],
        ['9. Third-Party Services', 'arius may connect to external sign-in, cloud database, and AI inference providers. Their separate terms and privacy policies apply when used.'],
        ['10. Intellectual Property', 'The arius name, visual design, infinite-loop mark, and interface code remain owned by their creator. Subject to third-party API terms, you retain rights to your original inputs and prompts.'],
        ['11. Limitation of Liability', 'To the maximum extent permitted by law, arius is provided "as is" and "as available" without warranties of any kind. We are not liable for indirect, incidental, or consequential damages resulting from use of the workspace.'],
        ['12. Updates & Termination', 'We may update these Terms from time to time. Continued use after updates constitutes acceptance. We reserve the right to suspend access for breaches of these Terms.']
      ];

      const O = '<';
      const C = '</';
      const tocHtml = sections.map((s, i) => `${O}a href="#sec-${i + 1}">${esc(s[0])}${C}a>`).join('');
      const bodyHtml = sections.map((s, i) => `${O}section id="sec-${i + 1}">${O}h2>${esc(s[0])}${C}h2>${O}p>${esc(s[1])}${C}p>${C}section>`).join('');
      const css = [
        ':root{--bg:#EEF2F9;--card:rgba(255,255,255,.78);--ink:#111113;--muted:#5B6270;--line:rgba(15,23,42,.1)}',
        'html.dark{--bg:#0B0B0E;--card:rgba(22,23,30,.84);--ink:#F5F5F7;--muted:#A1A6B3;--line:rgba(255,255,255,.12)}',
        '*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font-family:Inter,system-ui,sans-serif;line-height:1.7}',
        'header{position:sticky;top:0;background:color-mix(in srgb,var(--bg) 78%,transparent);backdrop-filter:blur(24px);-webkit-backdrop-filter:blur(24px);border-bottom:1px solid var(--line);padding:14px 24px;display:flex;justify-content:space-between;align-items:center;gap:12px}',
        '.brand{font-weight:600;letter-spacing:-.02em}.acts{display:flex;gap:8px}',
        'button{border:1px solid var(--line);background:var(--card);color:var(--ink);padding:7px 14px;border-radius:999px;font-size:12.5px;cursor:pointer}',
        'main{max-width:780px;margin:0 auto;padding:44px 22px 80px}',
        'h1{font-weight:400;margin:0 0 8px;line-height:1.1}.sc{font-family:"Pinyon Script",cursive;font-size:58px;padding-right:4px}.it{font-family:"Cormorant Garamond",serif;font-style:italic;font-size:40px}.up{font-family:"Cormorant Garamond",serif;font-size:40px}',
        '.meta{color:var(--muted);font-size:13px;margin-bottom:28px}',
        '.toc{background:var(--card);border:1px solid var(--line);border-radius:20px;padding:18px 20px;display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:6px 14px;margin-bottom:32px}',
        '.toc a{color:var(--muted);text-decoration:none;font-size:12.5px}.toc a:hover{color:var(--ink);text-decoration:underline}',
        'section{background:var(--card);border:1px solid var(--line);border-radius:20px;padding:22px 24px;margin-bottom:16px}',
        'h2{font-size:15.5px;margin:0 0 8px}p{margin:0;color:var(--muted);font-size:14px}',
        '@media print{header,.toc{display:none}section{border:none;padding:8px 0}}'
      ].join('');
      const js = 'document.getElementById("t-btn").onclick=function(){document.documentElement.classList.toggle("dark")};' +
        'document.getElementById("p-btn").onclick=function(){window.print()};' +
        'document.getElementById("c-btn").onclick=function(){window.close()};';

      const docHtml = [
        '<!DOCTYPE html>',
        `${O}html lang="en" class="${isDark ? 'dark' : ''}">`,
        `${O}head>${O}meta charset="UTF-8"/>${O}meta name="viewport" content="width=device-width,initial-scale=1"/>`,
        `${O}title>Terms &amp; Conditions — arius${C}title>`,
        `${O}link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,400;0,500;1,400&family=Inter:wght@400;500;600&family=Pinyon+Script&display=swap" rel="stylesheet"/>`,
        `${O}style>${css}${C}style>${C}head>`,
        `${O}body>`,
        `${O}header>${O}span class="brand">arius · Legal${C}span>${O}div class="acts">`,
        `${O}button id="t-btn" type="button">Theme${C}button>`,
        `${O}button id="p-btn" type="button">Print / PDF${C}button>`,
        `${O}button id="c-btn" type="button">Close page${C}button>${C}div>${C}header>`,
        `${O}main>${O}h1>${O}span class="sc">T${C}span>${O}span class="it">erms${C}span> ${O}span class="up">&amp; Conditions${C}span>${C}h1>`,
        `${O}div class="meta">Effective December 2026 · Applies to all arius workspace tools and features${C}div>`,
        `${O}nav class="toc">${tocHtml}${C}nav>${bodyHtml}${C}main>`,
        `${O}script>${js}${C}script>${C}body>${C}html>`
      ].join('');

      win.document.open();
      win.document.write(docHtml);
      win.document.close();
    }

    /* ---- 11E-0. JARVIS COMMAND CENTER (HUD, Memory Bank, Macros, Persona & Voice) ---- */
    let activeJarvisTab = 'hud';

    function refreshOpenJarvisWindow() {
      const body = document.querySelector('#win-jarvis .win-body');
      if (body && activeJarvisTab === 'hud') {
        renderJarvisApp(body);
      }
    }

    function runJarvisMacro(macro) {
      if (!macro || !macro.prompt) return;
      if (macro.lane && MODE_META[macro.lane]) {
        setMode(macro.lane);
      }
      const inp = document.getElementById('chat-input');
      if (inp) {
        inp.value = macro.prompt;
        autoGrowTextarea(inp);
        sendChatMessage();
        showToast(`Running macro: ${macro.title}`);
      }
    }

    function exportWorkspaceBackup(includeKey = false) {
      const snapshot = structuredClone(state);
      if (!includeKey) {
        snapshot.routerApiKey = '';
        snapshot.apiKey = '';
      }
      const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `arius-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast(includeKey ? 'Backup exported (with API key)' : 'Backup exported (API keys redacted)');
    }

    function importWorkspaceBackup(file) {
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result || '{}'));
          if (!parsed || typeof parsed !== 'object') throw new Error('Invalid JSON');
          const preservedRouterKey = state.routerApiKey;
          state = {
            ...structuredClone(DEFAULT_STATE),
            ...parsed,
            routerApiKey: parsed.routerApiKey || preservedRouterKey || '',
            userProfile: { ...DEFAULT_STATE.userProfile, ...(parsed.userProfile || {}) },
            guidedLearning: { ...DEFAULT_STATE.guidedLearning, ...(parsed.guidedLearning || {}) },
            routerLaneModels: { ...DEFAULT_STATE.routerLaneModels, ...(parsed.routerLaneModels || {}) },
            jarvis: {
              ...structuredClone(DEFAULT_STATE.jarvis),
              ...(parsed.jarvis || {}),
              memories: Array.isArray(parsed.jarvis?.memories) ? parsed.jarvis.memories : [],
              macros: Array.isArray(parsed.jarvis?.macros) && parsed.jarvis.macros.length
                ? parsed.jarvis.macros
                : DEFAULT_JARVIS_MACROS.map(m => ({ ...m })),
              telemetry: {
                ...structuredClone(DEFAULT_STATE.jarvis.telemetry),
                ...(parsed.jarvis?.telemetry || {})
              }
            }
          };
          saveState();
          applyTheme(state.theme || 'light');
          setMode(state.mode || state.defaultMode || 'echo');
          renderMainView();
          renderDock();
          showToast('Workspace restored from backup');
          const setBody = document.querySelector('#win-settings .win-body');
          if (setBody) renderSettingsApp(setBody);
          const jBody = document.querySelector('#win-jarvis .win-body');
          if (jBody) renderJarvisApp(jBody);
        } catch (err) {
          showToast('Import failed: ' + (err.message || 'Invalid backup file'), 3600);
        }
      };
      reader.readAsText(file);
    }

    function renderJarvisApp(body) {
      const j = getJarvisState();
      const cfg = getRouterConfig(state.mode || 'echo');
      const tel = j.telemetry || {};
      const openTaskCount = (state.tasks || []).filter(t => !t.done).length;
      const activeMemCount = (j.memories || []).filter(m => m.enabled !== false).length;
      const routerReady = Boolean(cfg.apiKey || cfg.isLocal);

      const tabs = [
        { id: 'hud', label: 'HUD' },
        { id: 'memory', label: `Memory (${activeMemCount})` },
        { id: 'macros', label: `Macros (${(j.macros || []).length})` },
        { id: 'persona', label: 'Persona & Voice' }
      ];

      let contentHtml = '';

      if (activeJarvisTab === 'hud') {
        const logs = (tel.log || []).slice(0, 8);
        contentHtml = `
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div class="jarvis-kpi-card">
              <div class="text-[10.5px] text-[var(--ink-muted)] flex items-center gap-1.5">
                <span class="jarvis-status-dot ${routerReady ? 'is-ok' : 'is-warn'}"></span>
                <span>Router</span>
              </div>
              <div class="text-[13px] font-semibold mt-1 truncate">${routerReady ? (cfg.isLocal ? 'Local Ready' : 'Connected') : 'Needs Key'}</div>
              <div class="text-[10.5px] text-[var(--ink-muted)] truncate mt-0.5">${esc(cfg.primary)}</div>
            </div>
            <div class="jarvis-kpi-card">
              <div class="text-[10.5px] text-[var(--ink-muted)]">Avg Latency</div>
              <div class="text-[15px] font-semibold mt-1">${tel.avgLatencyMs ? tel.avgLatencyMs + ' ms' : '—'}</div>
              <div class="text-[10.5px] text-[var(--ink-muted)] mt-0.5">${tel.totalRequests || 0} calls · ${tel.totalErrors || 0} err</div>
            </div>
            <div class="jarvis-kpi-card">
              <div class="text-[10.5px] text-[var(--ink-muted)]">Persona</div>
              <div class="text-[13.5px] font-semibold mt-1 truncate">${esc((JARVIS_PERSONAS[j.persona] || JARVIS_PERSONAS.balanced).label)}</div>
              <div class="text-[10.5px] text-[var(--ink-muted)] mt-0.5">${j.autoActions ? 'Auto-Actions On' : 'Auto-Actions Off'}</div>
            </div>
            <div class="jarvis-kpi-card">
              <div class="text-[10.5px] text-[var(--ink-muted)]">Workspace</div>
              <div class="text-[15px] font-semibold mt-1">${openTaskCount} tasks</div>
              <div class="text-[10.5px] text-[var(--ink-muted)] mt-0.5">${(state.chats || []).length} chats · ${activeMemCount} mem</div>
            </div>
          </div>

          <div class="glass-tile p-3.5 rounded-2xl flex flex-col gap-2.5">
            <div class="flex items-center justify-between">
              <span class="text-[12.5px] font-medium">Quick OS Controls</span>
              <span class="text-[10.5px] text-[var(--ink-muted)]">Shortcuts: <span class="jarvis-kbd">Ctrl+Shift+O</span> Float Orb</span>
            </div>
            <div class="flex flex-wrap gap-1.5">
              <button id="j-act-float" type="button" class="glass-chip px-3 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer">${pipOrbWindow && !pipOrbWindow.closed ? 'Dock Floating Orb' : 'Launch Floating Orb'}</button>
              <button id="j-act-wake" type="button" class="glass-chip px-3 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer ${j.wakeWordEnabled ? 'jarvis-chip-active' : ''}">${j.wakeWordEnabled ? 'Wake Word: Active' : 'Enable Wake Word'}</button>
              <button id="j-act-ping" type="button" class="glass-chip px-3 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer">Ping Router</button>
              <button id="j-act-settings" type="button" class="glass-chip px-3 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer">Router Settings</button>
              <button id="j-act-theme" type="button" class="glass-chip px-3 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer">${state.theme === 'dark' ? 'Paper Light' : 'Studio Dark'}</button>
              <button id="j-act-backup" type="button" class="glass-chip px-3 py-1.5 rounded-full text-[11.5px] font-medium cursor-pointer">Export Backup</button>
            </div>
            <div id="j-ping-out" class="text-[11px] text-[var(--ink-muted)] empty:hidden"></div>
          </div>

          <div class="glass-tile p-3.5 rounded-2xl flex flex-col gap-2">
            <div class="flex items-center justify-between">
              <span class="text-[12.5px] font-medium">Recent Router Telemetry</span>
              ${logs.length ? '<button id="j-clear-log" type="button" class="text-[11px] text-[var(--ink-muted)] hover:text-[var(--ink)] cursor-pointer">Clear</button>' : ''}
            </div>
            ${logs.length ? `
              <div class="flex flex-col gap-1 max-h-[170px] overflow-y-auto pr-0.5">
                ${logs.map(item => `
                  <div class="flex items-center justify-between gap-2 text-[11px] px-2.5 py-1.5 rounded-xl bg-[var(--surface-soft)]">
                    <div class="flex items-center gap-2 min-w-0">
                      <span class="jarvis-status-dot ${item.ok ? 'is-ok' : 'is-warn'}"></span>
                      <span class="font-mono text-[10.5px] uppercase text-[var(--ink-muted)] shrink-0">${esc(item.lane)}</span>
                      <span class="truncate">${esc(item.model)}</span>
                    </div>
                    <span class="font-mono text-[10.5px] text-[var(--ink-muted)] shrink-0">${item.ok ? item.latencyMs + 'ms' : esc(item.error || 'err')}</span>
                  </div>`).join('')}
              </div>` : '<div class="text-[11.5px] text-[var(--ink-muted)] py-3 text-center">No router calls recorded yet. Send a message or click Ping Router.</div>'}
          </div>`;
      } else if (activeJarvisTab === 'memory') {
        contentHtml = `
          <div class="glass-tile p-3.5 rounded-2xl flex flex-col gap-2.5">
            <div>
              <div class="text-[13px] font-medium">Persistent Memory Bank</div>
              <div class="text-[11.5px] text-[var(--ink-muted)]">Facts saved here are automatically injected into every chat and voice turn.</div>
            </div>
            <div class="flex items-center gap-2">
              <input id="j-mem-inp" type="text" placeholder="e.g. I prefer TypeScript, minimalist UI, and IST timestamps..." class="glass-input flex-1 px-3.5 py-2 rounded-full text-[12.5px] outline-none" />
              <button id="j-mem-add" type="button" class="px-4 py-2 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[12px] font-medium hover:opacity-85 cursor-pointer shrink-0">Save</button>
            </div>
          </div>

          <div class="flex flex-col gap-1.5">
            ${(j.memories || []).length ? j.memories.map(m => `
              <div class="glass-tile px-3 py-2.5 rounded-2xl flex items-center justify-between gap-2.5">
                <label class="flex items-start gap-2.5 min-w-0 flex-1 cursor-pointer">
                  <input type="checkbox" data-mem-toggle="${esc(m.id)}" ${m.enabled !== false ? 'checked' : ''} class="mt-0.5 accent-[var(--ink)] cursor-pointer" />
                  <span class="text-[12.5px] leading-snug ${m.enabled === false ? 'line-through text-[var(--ink-muted)]' : ''}">${esc(m.text)}</span>
                </label>
                <button type="button" data-mem-del="${esc(m.id)}" class="glass-chip w-7 h-7 rounded-full inline-flex items-center justify-center text-[14px] text-[var(--ink-muted)] hover:text-red-500 cursor-pointer shrink-0" aria-label="Delete memory">&times;</button>
              </div>`).join('') : '<div class="glass-tile rounded-2xl py-8 text-center text-[12px] text-[var(--ink-muted)]">No saved memories yet. Add one above or tell arius "remember that..." in chat.</div>'}
          </div>`;
      } else if (activeJarvisTab === 'macros') {
        contentHtml = `
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
            ${(j.macros || []).map(mac => `
              <div class="glass-tile p-3 rounded-2xl flex flex-col justify-between gap-2">
                <div>
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-[13px] font-medium truncate">${esc(mac.title)}</span>
                    <span class="text-[10px] px-2 py-0.5 rounded-full bg-[var(--surface-soft)] text-[var(--ink-muted)] lowercase shrink-0">${esc(mac.lane || 'echo')}</span>
                  </div>
                  <p class="text-[11.5px] text-[var(--ink-muted)] line-clamp-2 mt-1 leading-snug">${esc(mac.prompt)}</p>
                </div>
                <div class="flex items-center justify-between gap-2 pt-1">
                  <button type="button" data-mac-run="${esc(mac.id)}" class="px-3 py-1 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[11px] font-medium hover:opacity-85 cursor-pointer">Run macro</button>
                  <button type="button" data-mac-del="${esc(mac.id)}" class="text-[11px] text-[var(--ink-muted)] hover:text-red-500 cursor-pointer">Delete</button>
                </div>
              </div>`).join('')}
          </div>

          <div class="glass-tile p-3.5 rounded-2xl flex flex-col gap-2">
            <div class="text-[12.5px] font-medium">Create Custom Macro</div>
            <div class="flex items-center gap-2">
              <input id="j-mac-title" type="text" placeholder="Macro title (e.g. PR Reviewer)" class="glass-input flex-1 px-3 py-1.5 rounded-xl text-[12px] outline-none" />
              <select id="j-mac-lane" class="glass-input px-2.5 py-1.5 rounded-xl text-[12px] outline-none cursor-pointer">
                <option value="echo">echo</option>
                <option value="sonar">sonar</option>
                <option value="lidar">lidar</option>
              </select>
            </div>
            <textarea id="j-mac-prompt" rows="2" placeholder="Prompt instructions executed when clicked..." class="glass-input w-full px-3 py-1.5 rounded-xl text-[12px] outline-none resize-none"></textarea>
            <div class="flex justify-end">
              <button id="j-mac-save" type="button" class="glass-chip px-3.5 py-1.5 rounded-full text-[12px] font-medium cursor-pointer">Add Macro</button>
            </div>
          </div>`;
      } else if (activeJarvisTab === 'persona') {
        contentHtml = `
          <div class="glass-tile p-3.5 rounded-2xl flex flex-col gap-2.5">
            <div class="text-[13px] font-medium">Active Persona</div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
              ${Object.entries(JARVIS_PERSONAS).map(([pid, p]) => `
                <button type="button" data-persona-id="${pid}" class="j-persona-btn text-left p-2.5 rounded-xl border transition-all cursor-pointer ${j.persona === pid ? 'bg-[var(--ink)] text-[var(--bg)] border-[var(--ink)]' : 'glass-tile hover:bg-[var(--glass-tile-hover)]'}">
                  <div class="text-[12.5px] font-medium">${esc(p.label)}</div>
                  <div class="text-[11px] ${j.persona === pid ? 'opacity-80' : 'text-[var(--ink-muted)]'} mt-0.5 leading-snug">${esc(p.desc)}</div>
                </button>`).join('')}
            </div>
          </div>

          <div class="glass-tile p-3.5 rounded-2xl flex flex-col gap-2">
            <label for="j-custom-sys" class="text-[12.5px] font-medium">Custom System Addendum</label>
            <textarea id="j-custom-sys" rows="2" placeholder="Optional extra instructions appended to every prompt..." class="glass-input w-full px-3 py-1.5 rounded-xl text-[12px] outline-none resize-none">${esc(j.customSystemPrompt || '')}</textarea>
            <div class="flex items-center justify-between gap-2 pt-1 flex-wrap">
              <label class="inline-flex items-center gap-2 text-[12px] cursor-pointer">
                <input id="j-auto-actions" type="checkbox" ${j.autoActions ? 'checked' : ''} class="accent-[var(--ink)] cursor-pointer" />
                <span>Allow Autonomous OS Actions (tasks, memory, apps, theme)</span>
              </label>
            </div>
          </div>

          <div class="glass-tile p-3.5 rounded-2xl flex flex-col gap-2.5">
            <div class="text-[12.5px] font-medium">Voice &amp; Wake Word Calibration</div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label class="text-[11px] text-[var(--ink-muted)] flex justify-between"><span>Speech Rate</span><span id="j-rate-val">${Number(j.voiceRate || 1.04).toFixed(2)}x</span></label>
                <input id="j-voice-rate" type="range" min="0.7" max="1.5" step="0.02" value="${Number(j.voiceRate || 1.04)}" class="w-full accent-[var(--ink)] mt-1" />
              </div>
              <div>
                <label class="text-[11px] text-[var(--ink-muted)] flex justify-between"><span>Speech Pitch</span><span id="j-pitch-val">${Number(j.voicePitch || 1.0).toFixed(2)}</span></label>
                <input id="j-voice-pitch" type="range" min="0.7" max="1.4" step="0.02" value="${Number(j.voicePitch || 1.0)}" class="w-full accent-[var(--ink)] mt-1" />
              </div>
            </div>
            <div class="flex items-center gap-2 flex-wrap">
              <input id="j-wake-phrase" type="text" value="${esc(j.wakePhrase || 'hey arius')}" placeholder="Wake phrase (e.g. hey arius)" class="glass-input flex-1 min-w-[160px] px-3 py-1.5 rounded-xl text-[12px] outline-none" />
              <label class="inline-flex items-center gap-1.5 text-[12px] cursor-pointer">
                <input id="j-cont-voice" type="checkbox" ${j.continuousVoice ? 'checked' : ''} class="accent-[var(--ink)] cursor-pointer" />
                <span>Continuous Loop</span>
              </label>
              <button id="j-save-persona" type="button" class="px-3.5 py-1.5 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[12px] font-medium hover:opacity-85 cursor-pointer">Save</button>
            </div>
          </div>`;
      }

      body.innerHTML = `
        <div class="flex flex-col gap-3">
          <div class="flex items-center gap-1.5 flex-wrap pb-0.5">
            ${tabs.map(t => `<button type="button" data-jtab="${t.id}" data-active="${activeJarvisTab === t.id}" class="jarvis-tab-btn glass-chip px-3 py-1.5 rounded-full text-[12px] font-medium cursor-pointer">${esc(t.label)}</button>`).join('')}
          </div>
          ${contentHtml}
        </div>`;

      body.querySelectorAll('[data-jtab]').forEach(btn => {
        btn.addEventListener('click', () => {
          activeJarvisTab = btn.dataset.jtab;
          renderJarvisApp(body);
        });
      });

      // HUD tab bindings
      body.querySelector('#j-act-float')?.addEventListener('click', () => toggleFloatingPipOrb());
      body.querySelector('#j-act-wake')?.addEventListener('click', () => toggleWakeWord());
      body.querySelector('#j-act-settings')?.addEventListener('click', () => openApp('settings'));
      body.querySelector('#j-act-theme')?.addEventListener('click', () => {
        applyTheme(state.theme === 'dark' ? 'light' : 'dark');
        renderJarvisApp(body);
      });
      body.querySelector('#j-act-backup')?.addEventListener('click', () => exportWorkspaceBackup(false));
      body.querySelector('#j-clear-log')?.addEventListener('click', () => {
        j.telemetry.log = [];
        saveState();
        renderJarvisApp(body);
      });
      body.querySelector('#j-act-ping')?.addEventListener('click', async () => {
        const out = body.querySelector('#j-ping-out');
        if (out) out.textContent = 'Pinging router...';
        const res = await testRouterConnection();
        if (out) {
          out.textContent = res.ok
            ? `Router online · ${res.model} responded in ${res.latencyMs}ms`
            : `Router check failed: ${res.error}`;
        }
        saveState();
      });

      // Memory tab bindings
      const addMem = () => {
        const inp = body.querySelector('#j-mem-inp');
        const txt = inp?.value.trim();
        if (!txt) return;
        j.memories.unshift({ id: 'mem_' + Date.now(), text: txt, enabled: true, createdAt: Date.now() });
        saveState();
        showToast('Saved to Memory Bank');
        renderJarvisApp(body);
      };
      body.querySelector('#j-mem-add')?.addEventListener('click', addMem);
      body.querySelector('#j-mem-inp')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') addMem(); });
      body.querySelectorAll('[data-mem-toggle]').forEach(cb => {
        cb.addEventListener('change', () => {
          const item = j.memories.find(x => x.id === cb.dataset.memToggle);
          if (item) { item.enabled = cb.checked; saveState(); renderJarvisApp(body); }
        });
      });
      body.querySelectorAll('[data-mem-del]').forEach(btn => {
        btn.addEventListener('click', () => {
          j.memories = j.memories.filter(x => x.id !== btn.dataset.memDel);
          saveState();
          renderJarvisApp(body);
        });
      });

      // Macros tab bindings
      body.querySelectorAll('[data-mac-run]').forEach(btn => {
        btn.addEventListener('click', () => {
          const mac = (j.macros || []).find(m => m.id === btn.dataset.macRun);
          if (mac) runJarvisMacro(mac);
        });
      });
      body.querySelectorAll('[data-mac-del]').forEach(btn => {
        btn.addEventListener('click', () => {
          j.macros = (j.macros || []).filter(m => m.id !== btn.dataset.macDel);
          saveState();
          renderJarvisApp(body);
        });
      });
      body.querySelector('#j-mac-save')?.addEventListener('click', () => {
        const title = body.querySelector('#j-mac-title')?.value.trim();
        const lane = body.querySelector('#j-mac-lane')?.value || 'echo';
        const prompt = body.querySelector('#j-mac-prompt')?.value.trim();
        if (!title || !prompt) { showToast('Enter a title and prompt for your macro'); return; }
        j.macros.push({ id: 'mac_' + Date.now(), title, lane, prompt });
        saveState();
        showToast(`Macro "${title}" saved`);
        renderJarvisApp(body);
      });

      // Persona & Voice tab bindings
      body.querySelectorAll('.j-persona-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          j.persona = btn.dataset.personaId;
          saveState();
          showToast(`Persona -> ${(JARVIS_PERSONAS[j.persona] || JARVIS_PERSONAS.balanced).label}`);
          renderJarvisApp(body);
        });
      });
      body.querySelector('#j-voice-rate')?.addEventListener('input', (e) => {
        const v = Number(e.target.value);
        const lbl = body.querySelector('#j-rate-val');
        if (lbl) lbl.textContent = v.toFixed(2) + 'x';
      });
      body.querySelector('#j-voice-pitch')?.addEventListener('input', (e) => {
        const v = Number(e.target.value);
        const lbl = body.querySelector('#j-pitch-val');
        if (lbl) lbl.textContent = v.toFixed(2);
      });
      body.querySelector('#j-save-persona')?.addEventListener('click', () => {
        j.customSystemPrompt = body.querySelector('#j-custom-sys')?.value.trim() || '';
        j.autoActions = Boolean(body.querySelector('#j-auto-actions')?.checked);
        j.voiceRate = Number(body.querySelector('#j-voice-rate')?.value || 1.04);
        j.voicePitch = Number(body.querySelector('#j-voice-pitch')?.value || 1.0);
        j.wakePhrase = body.querySelector('#j-wake-phrase')?.value.trim() || 'hey arius';
        j.continuousVoice = Boolean(body.querySelector('#j-cont-voice')?.checked);
        saveState();
        syncVoiceControlButtons();
        showToast('Persona & voice calibration saved');
      });
    }

    /* ---- 11E. SETTINGS ---- */
    function renderSettingsApp(body) {
      const cfg = getRouterConfig('echo');
      const fallbackText = (state.routerFallbackModels || []).join(', ');
      body.innerHTML = `
        <div class="flex flex-col gap-3.5">
          <div class="glass-tile p-3.5 rounded-2xl flex items-center justify-between gap-2">
            <div>
              <div class="text-[13px] font-medium">Appearance</div>
              <div class="text-[11.5px] text-[var(--ink-muted)]">Paper Light &amp; Studio Dark</div>
            </div>
            <button id="set-theme-toggle" type="button" class="glass-chip px-3.5 py-1.5 rounded-full text-[12px] font-medium cursor-pointer">${state.theme === 'dark' ? 'Paper Light' : 'Studio Dark'}</button>
          </div>

          <div class="glass-tile p-3.5 rounded-2xl flex items-center justify-between gap-3">
            <div>
              <div class="text-[13px] font-medium">Default lane</div>
              <div class="text-[11.5px] text-[var(--ink-muted)]">Active mode on launch</div>
            </div>
            <select id="set-default-mode" class="glass-input px-3 py-1.5 rounded-full text-[12px] outline-none cursor-pointer">
              <option value="echo" ${state.defaultMode === 'echo' ? 'selected' : ''}>echo</option>
              <option value="sonar" ${state.defaultMode === 'sonar' ? 'selected' : ''}>sonar</option>
              <option value="lidar" ${state.defaultMode === 'lidar' ? 'selected' : ''}>lidar</option>
            </select>
          </div>

          <div class="glass-tile p-3.5 rounded-2xl flex flex-col gap-2.5">
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <div>
                <div class="text-[13px] font-medium">AI Router (OpenRouter / OmniRoute)</div>
                <div class="text-[11px] text-[var(--ink-muted)]">Stored only in this browser · Never hardcoded in GitHub</div>
              </div>
              <div class="flex items-center gap-1.5">
                <button id="set-test-router" type="button" class="glass-chip px-3 py-1 rounded-full text-[11.5px] font-medium cursor-pointer">Test</button>
                <button id="set-save-router" type="button" class="px-3.5 py-1 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[11.5px] font-medium hover:opacity-85 cursor-pointer">Save router</button>
              </div>
            </div>

            <div class="flex items-center gap-1.5 flex-wrap">
              ${ROUTER_PRESETS.map(p => `<button type="button" data-rpreset="${p.id}" class="set-rpreset glass-chip px-2.5 py-1 rounded-full text-[11px] cursor-pointer" title="${esc(p.desc)}">${esc(p.label)}</button>`).join('')}
            </div>

            <div class="flex flex-col gap-1">
              <div class="flex items-center justify-between">
                <label for="set-router-key" class="text-[11px] text-[var(--ink-muted)]">Router API Key (blank allowed for localhost)</label>
                <button id="set-toggle-key-vis" type="button" class="text-[10.5px] text-[var(--ink-muted)] hover:text-[var(--ink)] cursor-pointer">Show</button>
              </div>
              <input id="set-router-key" type="password" value="${esc(state.routerApiKey || '')}" placeholder="sk-or-v1-..." class="glass-input w-full px-3 py-1.5 rounded-xl text-[12px] font-mono outline-none" />
            </div>

            <div class="flex flex-col gap-1">
              <label for="set-router-url" class="text-[11px] text-[var(--ink-muted)]">Router Endpoint URL</label>
              <input id="set-router-url" type="text" value="${esc(state.routerUrl || 'https://openrouter.ai/api/v1/chat/completions')}" placeholder="https://openrouter.ai/api/v1/chat/completions" class="glass-input w-full px-3 py-1.5 rounded-xl text-[12px] font-mono outline-none" />
            </div>

            <div class="flex flex-col gap-1">
              <label for="set-router-model" class="text-[11px] text-[var(--ink-muted)]">Primary Model</label>
              <input id="set-router-model" type="text" value="${esc(state.routerModel || 'openrouter/free')}" placeholder="openrouter/free" class="glass-input w-full px-3 py-1.5 rounded-xl text-[12px] font-mono outline-none" />
            </div>

            <details class="rounded-xl bg-[var(--surface-soft)] px-3 py-2">
              <summary class="text-[11.5px] font-medium cursor-pointer select-none">Advanced: Per-Lane Overrides, Fallbacks &amp; Temperature</summary>
              <div class="flex flex-col gap-2 pt-2.5">
                <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  <div>
                    <label class="text-[10.5px] text-[var(--ink-muted)]">echo model</label>
                    <input id="set-lane-echo" type="text" value="${esc(state.routerLaneModels?.echo || '')}" placeholder="inherit primary" class="glass-input w-full px-2.5 py-1 rounded-lg text-[11px] font-mono outline-none mt-0.5" />
                  </div>
                  <div>
                    <label class="text-[10.5px] text-[var(--ink-muted)]">sonar model</label>
                    <input id="set-lane-sonar" type="text" value="${esc(state.routerLaneModels?.sonar || '')}" placeholder="inherit primary" class="glass-input w-full px-2.5 py-1 rounded-lg text-[11px] font-mono outline-none mt-0.5" />
                  </div>
                  <div>
                    <label class="text-[10.5px] text-[var(--ink-muted)]">lidar model</label>
                    <input id="set-lane-lidar" type="text" value="${esc(state.routerLaneModels?.lidar || '')}" placeholder="inherit primary" class="glass-input w-full px-2.5 py-1 rounded-lg text-[11px] font-mono outline-none mt-0.5" />
                  </div>
                </div>
                <div>
                  <label class="text-[10.5px] text-[var(--ink-muted)]">Fallback models (comma-separated, tried on 429/503)</label>
                  <input id="set-router-fallbacks" type="text" value="${esc(fallbackText)}" class="glass-input w-full px-2.5 py-1 rounded-lg text-[11px] font-mono outline-none mt-0.5" />
                </div>
                <div>
                  <label class="text-[10.5px] text-[var(--ink-muted)] flex justify-between"><span>Temperature</span><span id="set-temp-val">${Number(cfg.temperature).toFixed(2)}</span></label>
                  <input id="set-router-temp" type="range" min="0" max="1.5" step="0.05" value="${Number(cfg.temperature)}" class="w-full accent-[var(--ink)] mt-0.5" />
                </div>
              </div>
            </details>

            <div id="set-router-test-msg" class="text-[11px] text-[var(--ink-muted)] empty:hidden"></div>
          </div>

          <div class="glass-tile p-3.5 rounded-2xl flex flex-col gap-2">
            <div class="flex items-center justify-between gap-2">
              <div>
                <div class="text-[13px] font-medium">Free Image Engine (Pollinations.ai)</div>
                <div class="text-[11.5px] text-[var(--ink-muted)]">Zero credits, zero sign-in popups, automatic flux/turbo failover</div>
              </div>
              <select id="set-img-model" class="glass-input px-3 py-1.5 rounded-full text-[12px] outline-none cursor-pointer shrink-0">
                ${POLLINATIONS_IMAGE_MODELS.map(m => `<option value="${m.id}" ${(state.imageModel || 'flux') === m.id ? 'selected' : ''}>${esc(m.label)}</option>`).join('')}
              </select>
            </div>
            <label class="inline-flex items-center gap-2 text-[11.5px] text-[var(--ink-muted)] cursor-pointer">
              <input id="set-img-enhance" type="checkbox" ${state.imageEnhance !== false ? 'checked' : ''} class="accent-[var(--ink)] cursor-pointer" />
              <span>Enhance image prompts automatically</span>
            </label>
          </div>

          <div class="glass-tile p-3.5 rounded-2xl flex flex-col gap-2">
            <div class="flex items-center justify-between">
              <span class="text-[13px] font-medium">Serverless Cloud Database</span>
              <span class="text-[10.5px] px-2 py-0.5 rounded-full bg-[var(--surface-soft)] text-[var(--ink-muted)]">${cloudStatus === 'connected' ? 'Firebase connected' : 'Local browser mode'}</span>
            </div>
            <label class="text-[11px] text-[var(--ink-muted)]">OAuth Web Client ID (optional)</label>
            <input id="set-google-cid" type="text" value="${esc(state.googleClientId || '')}" placeholder="Enter web client ID" class="glass-input w-full px-3 py-1.5 rounded-xl text-[12px] outline-none" />
            <label class="text-[11px] text-[var(--ink-muted)] mt-1">Custom Firebase Web Config JSON (optional)</label>
            <textarea id="set-fb-json" rows="3" placeholder='{"apiKey":"...","authDomain":"...","projectId":"..."}' class="glass-input w-full px-3 py-1.5 rounded-xl text-[11.5px] font-mono outline-none resize-none">${esc(state.firebaseConfigJson || '')}</textarea>
            <div class="flex items-center justify-between pt-1">
              <button id="set-export-auth" type="button" class="text-[11.5px] underline text-[var(--ink)] cursor-pointer">Export standalone auth.html</button>
              <button id="set-save-cloud" type="button" class="px-3.5 py-1.5 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[12px] font-medium hover:opacity-85 cursor-pointer">Save cloud</button>
            </div>
          </div>

          <div class="glass-tile p-3.5 rounded-2xl flex items-center justify-between gap-2 flex-wrap">
            <div>
              <div class="text-[13px] font-medium">Workspace Backup &amp; Portability</div>
              <div class="text-[11.5px] text-[var(--ink-muted)]">Export chats, tasks, memories &amp; macros (API key redacted)</div>
            </div>
            <div class="flex items-center gap-1.5">
              <button id="set-backup-export" type="button" class="glass-chip px-3 py-1.5 rounded-full text-[11.5px] cursor-pointer">Export JSON</button>
              <button id="set-backup-import" type="button" class="glass-chip px-3 py-1.5 rounded-full text-[11.5px] cursor-pointer">Import</button>
              <input id="set-backup-file" type="file" accept="application/json,.json" class="hidden" />
            </div>
          </div>

          <div class="glass-tile p-3.5 rounded-2xl flex items-center justify-between gap-2">
            <div>
              <div class="text-[13px] font-medium">Offline Voice Packs</div>
              <div class="text-[11.5px] text-[var(--ink-muted)]">${downloadedPacks.size} pack${downloadedPacks.size === 1 ? '' : 's'} saved in IndexedDB</div>
            </div>
            <button id="set-open-packs" type="button" class="glass-chip px-3.5 py-1.5 rounded-full text-[12px] cursor-pointer">Manage</button>
          </div>
        </div>`;

      const persistRouterFields = () => {
        state.routerApiKey = body.querySelector('#set-router-key').value.trim();
        state.routerUrl = body.querySelector('#set-router-url').value.trim() || 'https://openrouter.ai/api/v1/chat/completions';
        state.routerModel = body.querySelector('#set-router-model').value.trim() || 'openrouter/free';
        state.routerLaneModels = {
          echo: body.querySelector('#set-lane-echo')?.value.trim() || '',
          sonar: body.querySelector('#set-lane-sonar')?.value.trim() || '',
          lidar: body.querySelector('#set-lane-lidar')?.value.trim() || ''
        };
        const rawFb = body.querySelector('#set-router-fallbacks')?.value || '';
        const parsedFb = rawFb.split(',').map(s => s.trim()).filter(Boolean);
        state.routerFallbackModels = parsedFb.length ? parsedFb : ['openrouter/free'];
        state.routerTemperature = Number(body.querySelector('#set-router-temp')?.value || 0.7);
        saveState();
        refreshOpenJarvisWindow();
      };

      body.querySelector('#set-theme-toggle').addEventListener('click', () => {
        applyTheme(state.theme === 'dark' ? 'light' : 'dark');
        renderSettingsApp(body);
      });
      body.querySelector('#set-default-mode').addEventListener('change', (e) => {
        state.defaultMode = e.target.value;
        setMode(e.target.value);
      });
      body.querySelector('#set-toggle-key-vis')?.addEventListener('click', (e) => {
        const inp = body.querySelector('#set-router-key');
        if (!inp) return;
        const showing = inp.type === 'text';
        inp.type = showing ? 'password' : 'text';
        e.currentTarget.textContent = showing ? 'Show' : 'Hide';
      });
      body.querySelectorAll('.set-rpreset').forEach(btn => {
        btn.addEventListener('click', () => {
          const p = ROUTER_PRESETS.find(x => x.id === btn.dataset.rpreset);
          if (!p) return;
          body.querySelector('#set-router-url').value = p.url;
          body.querySelector('#set-router-model').value = p.model;
          persistRouterFields();
          showToast(`Preset applied: ${p.label}`);
        });
      });
      body.querySelector('#set-router-temp')?.addEventListener('input', (e) => {
        const lbl = body.querySelector('#set-temp-val');
        if (lbl) lbl.textContent = Number(e.target.value).toFixed(2);
      });
      body.querySelector('#set-save-router').addEventListener('click', () => {
        persistRouterFields();
        showToast('Router settings saved');
      });
      body.querySelector('#set-test-router').addEventListener('click', async () => {
        persistRouterFields();
        const msgEl = body.querySelector('#set-router-test-msg');
        if (msgEl) msgEl.textContent = 'Testing router connection...';
        const res = await testRouterConnection();
        if (msgEl) {
          msgEl.textContent = res.ok
            ? `Connected · ${res.model} responded in ${res.latencyMs}ms`
            : `Connection failed: ${res.error}`;
        }
        saveState();
      });
      body.querySelector('#set-img-model')?.addEventListener('change', (e) => {
        state.imageModel = e.target.value;
        saveState();
        showToast('Image model -> ' + e.target.value);
      });
      body.querySelector('#set-img-enhance')?.addEventListener('change', (e) => {
        state.imageEnhance = Boolean(e.target.checked);
        saveState();
      });
      body.querySelector('#set-save-cloud').addEventListener('click', async () => {
        persistRouterFields();
        state.googleClientId = body.querySelector('#set-google-cid').value.trim();
        state.firebaseConfigJson = body.querySelector('#set-fb-json').value.trim();
        saveState();
        await initCloudDB();
        showToast('Settings saved');
        renderSettingsApp(body);
      });
      body.querySelector('#set-export-auth').addEventListener('click', exportStandaloneAuthHtml);
      body.querySelector('#set-open-packs').addEventListener('click', openPacksModal);
      body.querySelector('#set-backup-export')?.addEventListener('click', () => exportWorkspaceBackup(false));
      body.querySelector('#set-backup-import')?.addEventListener('click', () => body.querySelector('#set-backup-file')?.click());
      body.querySelector('#set-backup-file')?.addEventListener('change', (e) => {
        const f = e.target.files?.[0];
        if (f) importWorkspaceBackup(f);
        e.target.value = '';
      });
    }

    /* =========================================================================
       12. DYNAMIC FIREBASE CLOUD DB, GOOGLE IDENTITY SERVICES & #/auth PAGE
       ========================================================================= */
    async function initCloudDB() {
      let cfg = null;
      if (state.firebaseConfigJson && state.firebaseConfigJson.trim()) {
        try { cfg = JSON.parse(state.firebaseConfigJson); } catch { cfg = null; }
      } else if (typeof window.__firebase_config === 'string') {
        try { cfg = JSON.parse(window.__firebase_config); } catch { cfg = null; }
      }
      if (!cfg || !cfg.apiKey) {
        cloudStatus = 'local';
        return;
      }
      cloudStatus = 'connecting';
      try {
        const [{ initializeApp }, authMod, fsMod] = await Promise.all([
          import('https://www.gstatic.com/firebasejs/11.0.2/firebase-app.js'),
          import('https://www.gstatic.com/firebasejs/11.0.2/firebase-auth.js'),
          import('https://www.gstatic.com/firebasejs/11.0.2/firebase-firestore.js')
        ]);
        fbApp = fbApp || initializeApp(cfg);
        fbAuth = authMod.getAuth(fbApp);
        fbDb = fsMod.getFirestore(fbApp);
        fbMod = { ...authMod, ...fsMod };
        cloudStatus = 'connected';
      } catch {
        cloudStatus = 'local';
      }
    }

    async function syncWorkspaceToCloud() {
      if (cloudStatus !== 'connected' || !fbDb || !fbMod || !fbAuth?.currentUser) return;
      try {
        const appId = typeof window.__app_id === 'string' ? window.__app_id : 'arius_default';
        const ref = fbMod.doc(fbDb, 'artifacts', appId, 'users', fbAuth.currentUser.uid, 'workspace', 'main');
        await fbMod.setDoc(ref, {
          theme: state.theme,
          mode: state.mode,
          tasks: (state.tasks || []).slice(0, 60),
          userProfile: state.userProfile,
          updatedAt: Date.now()
        }, { merge: true });
      } catch {}
    }

    function loadGsiScript() {
      return new Promise((resolve) => {
        if (window.google?.accounts?.id) { resolve(true); return; }
        const existing = document.getElementById('google-gsi-script');
        if (existing) { existing.addEventListener('load', () => resolve(Boolean(window.google?.accounts?.id))); return; }
        const s = document.createElement('script');
        s.id = 'google-gsi-script';
        s.src = 'https://accounts.google.com/gsi/client';
        s.async = true;
        s.defer = true;
        s.onload = () => resolve(Boolean(window.google?.accounts?.id));
        s.onerror = () => resolve(false);
        document.head.appendChild(s);
      });
    }

    function decodeJwtPayload(token) {
      const base = String(token || '').split('.')[1] || '';
      const padded = base.replace(/-/g, '+').replace(/_/g, '/');
      return JSON.parse(decodeURIComponent(atob(padded).split('').map(c => '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2)).join('')));
    }

    async function renderGsiButton() {
      const slot = document.getElementById('google-gsi-slot');
      const fallback = document.getElementById('btn-auth-google');
      if (!slot || !fallback) return;
      const cid = (state.googleClientId || '').trim();
      if (!cid || !/\.apps\.googleusercontent\.com$/i.test(cid)) {
        slot.classList.add('hidden');
        fallback.classList.remove('hidden');
        return;
      }
      const ok = await loadGsiScript();
      if (!ok || !window.google?.accounts?.id) {
        slot.classList.add('hidden');
        fallback.classList.remove('hidden');
        return;
      }
      try {
        window.google.accounts.id.initialize({
          client_id: cid,
          callback: (resp) => {
            try {
              const p = decodeJwtPayload(resp.credential);
              finalizeVerifiedGoogleProfile({
                email: p.email || '',
                name: p.name || p.given_name || 'Google User',
                picture: p.picture || '',
                provider: 'google',
                verified: true
              });
            } catch {
              showToast('Could not read Google account response');
            }
          }
        });
        slot.innerHTML = '';
        window.google.accounts.id.renderButton(slot, {
          theme: state.theme === 'dark' ? 'filled_black' : 'outline',
          size: 'large',
          shape: 'pill',
          text: authMode === 'signup' ? 'signup_with' : 'signin_with',
          width: 340
        });
        slot.classList.remove('hidden');
        fallback.classList.add('hidden');
        gsiReady = true;
      } catch {
        slot.classList.add('hidden');
        fallback.classList.remove('hidden');
      }
    }

    function openAuthPage(reason = '', promptOneTap = false) {
      hideAllFloatingMenus();
      authRedirectReason = reason || '';
      authSubView = 'main';
      pendingPhoneConfirmation = null;
      const page = document.getElementById('auth-page');
      if (!page) return;
      page.classList.remove('hidden');
      if (window.location.hash !== '#/auth') history.replaceState(null, '', '#/auth');
      renderAuthCard();
      if (promptOneTap && gsiReady && state.googleClientId) {
        try { window.google?.accounts?.id?.prompt(); } catch {}
      }
    }

    function closeAuthPage() {
      const page = document.getElementById('auth-page');
      if (page) page.classList.add('hidden');
      if (window.location.hash === '#/auth') history.replaceState(null, '', '#');
      authRedirectReason = '';
      pendingOAuthUser = null;
      pendingPhoneConfirmation = null;
    }

    function finalizeVerifiedGoogleProfile(profile) {
      const existing = cloudAccountsCache.find(a => a.email && profile.email && a.email.toLowerCase() === profile.email.toLowerCase());
      if (existing) {
        completeSignIn(existing);
        return;
      }
      pendingOAuthUser = profile;
      const page = document.getElementById('auth-page');
      if (page && page.classList.contains('hidden')) openAuthPage('', false);
      authSubView = 'claim_handle';
      renderAuthCard();
    }

    async function handleOAuthPopup(providerKey) {
      if (cloudStatus !== 'connected' || !fbAuth || !fbMod) {
        if (providerKey === 'google') {
          showToast('Add a Google OAuth Client ID or Firebase config (see Settings) to complete popup sign-in on a live domain.', 4200);
        } else {
          showToast(`Connect a Firebase project in Settings to enable ${providerKey === 'microsoft' ? 'Microsoft' : 'Meta'} sign-in.`, 4200);
        }
        return;
      }
      try {
        let provider;
        if (providerKey === 'google') {
          provider = new fbMod.GoogleAuthProvider();
          provider.setCustomParameters({ prompt: 'select_account' });
        } else if (providerKey === 'microsoft') {
          provider = new fbMod.OAuthProvider('microsoft.com');
        } else {
          provider = new fbMod.FacebookAuthProvider();
        }
        const cred = await fbMod.signInWithPopup(fbAuth, provider);
        const u = cred.user;
        finalizeVerifiedGoogleProfile({
          email: u.email || '',
          name: u.displayName || 'Account User',
          picture: u.photoURL || '',
          provider: providerKey,
          verified: true
        });
      } catch (err) {
        showToast(`${providerKey} sign-in blocked: ${err.code || err.message}`, 4200);
      }
    }

    function isHandleTaken(handle) {
      const h = sanitizeHandle(handle);
      return cloudAccountsCache.some(a => sanitizeHandle(a.username) === h);
    }

    function completeSignIn(account) {
      const cleanAcc = {
        username: sanitizeHandle(account.username || 'user'),
        email: account.email || '',
        phone: account.phone || '',
        provider: account.provider || 'email',
        verified: Boolean(account.verified)
      };
      state.authAccount = cleanAcc;
      state.userProfile = {
        ...state.userProfile,
        name: account.name || state.userProfile.name || cleanAcc.username,
        username: cleanAcc.username,
        email: cleanAcc.email,
        phone: cleanAcc.phone,
        provider: cleanAcc.provider,
        avatarDataUrl: account.picture || state.userProfile.avatarDataUrl || ''
      };
      if (!cloudAccountsCache.some(a => sanitizeHandle(a.username) === cleanAcc.username)) {
        cloudAccountsCache.push({ ...account, ...cleanAcc });
        saveLocalAccounts();
      }
      saveState();
      updateHeaderAuthUI();
      closeAuthPage();
      showToast(`Signed in as @${cleanAcc.username}`);
      if (typeof pendingAuthAction === 'function') {
        const fn = pendingAuthAction;
        pendingAuthAction = null;
        fn();
      }
    }

    function signOutUser() {
      if (fbAuth && fbMod && typeof fbMod.signOut === 'function') {
        fbMod.signOut(fbAuth).catch(() => {});
      }
      state.authAccount = null;
      saveState();
      updateHeaderAuthUI();
      toggleProfilePopover(false);
      showToast('Signed out');
    }

    function renderAuthCard() {
      const card = document.getElementById('auth-card');
      if (!card) return;

      const banner = authRedirectReason
        ? `<div class="glass-tile rounded-2xl px-3.5 py-2.5 text-[12px] text-[var(--ink)] mb-4 text-center">${esc(authRedirectReason)}</div>`
        : '';

      const logoHeader = `
        <div class="flex flex-col items-center text-center mb-5">
          <svg width="36" height="36" viewBox="0 0 100 100" fill="none" class="mb-2" aria-hidden="true">
            <path d="M 28.5 42 C 28.5 21, 48.5 20, 52.5 35 L 61.5 67 C 64 77, 78 76, 79 62 C 80 49, 70 44.5, 63 49.5 L 43 66 C 35.5 72, 21 74, 21 59 C 21 51, 30 48, 40 46.5 C 47 45.5, 50.5 42, 52.5 35" stroke="currentColor" stroke-width="6.2" stroke-linecap="butt" stroke-linejoin="round" />
          </svg>
          <h2 class="text-[20px] font-medium tracking-[-0.02em]">${authSubView === 'claim_handle' ? 'Choose your @username' : authMode === 'signup' ? 'Create your arius account' : 'Welcome back to arius'}</h2>
          <p class="text-[12px] text-[var(--ink-muted)] mt-1">One workspace for chat, research, code &amp; study</p>
        </div>${banner}`;

      if (authSubView === 'main') {
        card.innerHTML = `
          ${logoHeader}
          <div class="flex flex-col gap-2.5">
            <div id="google-gsi-slot" class="hidden w-full flex justify-center"></div>
            <button id="btn-auth-google" type="button" class="glass-chip w-full py-2.5 px-4 rounded-full text-[13.5px] font-medium flex items-center justify-center gap-2.5 cursor-pointer">
              <svg width="17" height="17" viewBox="0 0 24 24"><path fill="#4285F4" d="M23.5 12.27c0-.85-.08-1.68-.22-2.48H12v4.69h6.46a5.52 5.52 0 0 1-2.4 3.62v3h3.88c2.27-2.09 3.56-5.17 3.56-8.83z"/><path fill="#34A853" d="M12 24c3.24 0 5.95-1.07 7.94-2.9l-3.88-3c-1.07.72-2.45 1.15-4.06 1.15-3.13 0-5.78-2.11-6.73-4.96H1.27v3.1A12 12 0 0 0 12 24z"/><path fill="#FBBC05" d="M5.27 14.29a7.2 7.2 0 0 1 0-4.58v-3.1H1.27a12 12 0 0 0 0 10.78l4-3.1z"/><path fill="#EA4335" d="M12 4.75c1.76 0 3.34.61 4.58 1.8l3.44-3.44A11.95 11.95 0 0 0 12 0 12 12 0 0 0 1.27 6.61l4 3.1C6.22 6.86 8.87 4.75 12 4.75z"/></svg>
              <span>Continue with Google</span>
            </button>
            <button id="btn-auth-ms" type="button" class="glass-chip w-full py-2.5 px-4 rounded-full text-[13.5px] font-medium flex items-center justify-center gap-2.5 cursor-pointer">
              <svg width="16" height="16" viewBox="0 0 21 21"><rect x="1" y="1" width="9" height="9" fill="#F25022"/><rect x="11" y="1" width="9" height="9" fill="#7FBA00"/><rect x="1" y="11" width="9" height="9" fill="#00A4EF"/><rect x="11" y="11" width="9" height="9" fill="#FFB900"/></svg>
              <span>Continue with Microsoft</span>
            </button>
            <button id="btn-auth-meta" type="button" class="glass-chip w-full py-2.5 px-4 rounded-full text-[13.5px] font-medium flex items-center justify-center gap-2.5 cursor-pointer">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#0866FF" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18.178 8c5.096 0 5.096 8 0 8-5.095 0-7.133-8-12.739-8-4.585 0-4.585 8 0 8 5.606 0 7.644-8 12.74-8z"/></svg>
              <span>Continue with Meta</span>
            </button>
            <button id="btn-auth-phone" type="button" class="glass-chip w-full py-2.5 px-4 rounded-full text-[13.5px] font-medium flex items-center justify-center gap-2.5 cursor-pointer">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>
              <span>Continue with Phone</span>
            </button>

            <div class="flex items-center gap-3 my-1"><span class="flex-1 h-px bg-[var(--glass-divider)]"></span><span class="text-[11px] text-[var(--ink-muted)]">or</span><span class="flex-1 h-px bg-[var(--glass-divider)]"></span></div>

            <button id="btn-auth-email" type="button" class="w-full py-2.5 px-4 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[13.5px] font-medium hover:opacity-85 cursor-pointer transition-opacity">
              ${authMode === 'signup' ? 'Sign up with Email' : 'Log in with Email'}
            </button>

            <div class="flex items-center justify-between text-[11.5px] text-[var(--ink-muted)] pt-2">
              <button id="btn-toggle-cid" type="button" class="underline hover:text-[var(--ink)] cursor-pointer">${state.googleClientId ? 'Change Google Client ID' : 'Set Google Client ID'}</button>
              <button id="btn-toggle-auth-mode" type="button" class="hover:text-[var(--ink)] cursor-pointer">${authMode === 'signup' ? 'Have an account? <strong>Log in</strong>' : 'New here? <strong>Sign up</strong>'}</button>
            </div>
            <div id="inline-cid-box" class="hidden pt-2 flex gap-1.5">
              <input id="inline-cid-inp" type="text" value="${esc(state.googleClientId || '')}" placeholder="123456.apps.googleusercontent.com" class="glass-input flex-1 px-3 py-1.5 rounded-xl text-[11.5px] outline-none" />
              <button id="inline-cid-save" type="button" class="px-3 py-1.5 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[11.5px] cursor-pointer">Save</button>
            </div>
          </div>`;

        card.querySelector('#btn-auth-google').addEventListener('click', () => handleOAuthPopup('google'));
        card.querySelector('#btn-auth-ms').addEventListener('click', () => handleOAuthPopup('microsoft'));
        card.querySelector('#btn-auth-meta').addEventListener('click', () => handleOAuthPopup('meta'));
        card.querySelector('#btn-auth-phone').addEventListener('click', () => { authSubView = 'phone'; renderAuthCard(); });
        card.querySelector('#btn-auth-email').addEventListener('click', () => { authSubView = 'email'; renderAuthCard(); });
        card.querySelector('#btn-toggle-auth-mode').addEventListener('click', () => {
          authMode = authMode === 'signup' ? 'login' : 'signup';
          renderAuthCard();
        });
        card.querySelector('#btn-toggle-cid').addEventListener('click', () => {
          card.querySelector('#inline-cid-box').classList.toggle('hidden');
        });
        card.querySelector('#inline-cid-save').addEventListener('click', () => {
          state.googleClientId = card.querySelector('#inline-cid-inp').value.trim();
          saveState();
          renderGsiButton();
          showToast(state.googleClientId ? 'Google Client ID saved' : 'Google Client ID cleared');
        });
        renderGsiButton();
      } else if (authSubView === 'email') {
        card.innerHTML = `
          ${logoHeader}
          <form id="auth-email-form" class="flex flex-col gap-3">
            ${authMode === 'signup' ? `
              <input id="ae-name" type="text" placeholder="Full name" required class="glass-input px-3.5 py-2.5 rounded-xl text-[13px] outline-none" />
              <div>
                <div class="glass-input flex items-center rounded-xl px-3">
                  <span class="text-[var(--ink-muted)] text-[13px] pr-1">@</span>
                  <input id="ae-username" type="text" placeholder="yourname" required class="flex-1 py-2.5 bg-transparent text-[13px] outline-none" />
                </div>
                <div id="ae-user-status" class="text-[11px] text-[var(--ink-muted)] mt-1 px-1">Lowercase letters, numbers, dots, hyphens</div>
              </div>` : ''}
            <input id="ae-email" type="email" placeholder="Email address" required class="glass-input px-3.5 py-2.5 rounded-xl text-[13px] outline-none" />
            <div class="glass-input flex items-center rounded-xl pr-2">
              <input id="ae-pass" type="password" placeholder="Password" required minlength="6" class="flex-1 px-3.5 py-2.5 bg-transparent text-[13px] outline-none" />
              <button id="auth-toggle-pass" type="button" class="text-[11.5px] text-[var(--ink-muted)] px-2 cursor-pointer">Show</button>
            </div>
            <button type="submit" class="w-full py-2.5 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[13.5px] font-medium hover:opacity-85 cursor-pointer mt-1">${authMode === 'signup' ? 'Create account' : 'Log in'}</button>
            <button id="ae-back" type="button" class="text-[12px] text-[var(--ink-muted)] hover:text-[var(--ink)] cursor-pointer mt-1">All sign-in options</button>
          </form>`;

        card.querySelector('#ae-back').addEventListener('click', () => { authSubView = 'main'; renderAuthCard(); });
        card.querySelector('#auth-toggle-pass').addEventListener('click', (e) => {
          const pw = card.querySelector('#ae-pass');
          pw.type = pw.type === 'password' ? 'text' : 'password';
          e.currentTarget.textContent = pw.type === 'password' ? 'Show' : 'Hide';
        });
        card.querySelector('#ae-username')?.addEventListener('input', (e) => {
          const v = sanitizeHandle(e.target.value);
          e.target.value = v;
          const st = card.querySelector('#ae-user-status');
          if (v.length < 3) st.textContent = 'At least 3 characters';
          else if (isHandleTaken(v)) st.textContent = `@${v} is already taken`;
          else st.textContent = `@${v} is available`;
        });
        card.querySelector('#auth-email-form').addEventListener('submit', async (e) => {
          e.preventDefault();
          const email = card.querySelector('#ae-email').value.trim().toLowerCase();
          const pass = card.querySelector('#ae-pass').value;
          if (authMode === 'signup') {
            const name = card.querySelector('#ae-name').value.trim();
            const username = sanitizeHandle(card.querySelector('#ae-username').value);
            if (username.length < 3) { showToast('Username must be at least 3 characters'); return; }
            if (isHandleTaken(username)) { showToast('That @username is already taken'); return; }
            const { hash, salt } = await hashPasswordSalted(pass);
            completeSignIn({ name, username, email, provider: 'email', passHash: hash, passSalt: salt, verified: false });
          } else {
            const found = cloudAccountsCache.find(a => a.email && a.email.toLowerCase() === email);
            if (!found) { showToast('Account not found — try signing up first'); return; }
            if (found.passSalt && found.passHash) {
              const { hash } = await hashPasswordSalted(pass, found.passSalt);
              if (hash !== found.passHash) { showToast('Incorrect password'); return; }
            }
            completeSignIn(found);
          }
        });
      } else if (authSubView === 'phone') {
        card.innerHTML = `
          ${logoHeader}
          <div class="flex flex-col gap-3">
            <input id="ph-num" type="tel" placeholder="+91 98765 43210" class="glass-input px-3.5 py-2.5 rounded-xl text-[13px] outline-none" />
            <div id="ph-otp-wrap" class="hidden flex flex-col gap-2">
              <input id="ph-otp-code" type="text" inputmode="numeric" maxlength="6" placeholder="Enter 6-digit SMS code" class="glass-input px-3.5 py-2.5 rounded-xl text-[13px] tracking-[0.2em] text-center outline-none" />
              <button id="ph-verify-btn" type="button" class="w-full py-2.5 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[13.5px] font-medium hover:opacity-85 cursor-pointer">Verify code</button>
            </div>
            <div id="ph-recaptcha-slot"></div>
            <p class="text-[11.5px] text-[var(--ink-muted)] leading-relaxed">Real SMS verification requires a connected Firebase project with Phone Auth enabled on an authorized domain.</p>
            <button id="ph-send-btn" type="button" class="w-full py-2.5 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[13.5px] font-medium hover:opacity-85 cursor-pointer">Send SMS code</button>
            <button id="ph-back" type="button" class="text-[12px] text-[var(--ink-muted)] hover:text-[var(--ink)] cursor-pointer mt-1">All sign-in options</button>
          </div>`;
        card.querySelector('#ph-back').addEventListener('click', () => {
          pendingPhoneConfirmation = null;
          authSubView = 'main';
          renderAuthCard();
        });
        card.querySelector('#ph-send-btn').addEventListener('click', async () => {
          const num = card.querySelector('#ph-num').value.trim();
          if (num.length < 8) { showToast('Enter a valid phone number with country code'); return; }
          if (cloudStatus !== 'connected' || !fbAuth || !fbMod) {
            showToast('Connect a Firebase project in Settings to send real SMS codes.', 4000);
            return;
          }
          try {
            const verifier = new fbMod.RecaptchaVerifier(fbAuth, 'ph-recaptcha-slot', { size: 'invisible' });
            pendingPhoneConfirmation = await fbMod.signInWithPhoneNumber(fbAuth, num, verifier);
            card.querySelector('#ph-otp-wrap').classList.remove('hidden');
            card.querySelector('#ph-send-btn').classList.add('hidden');
            showToast('SMS code sent to ' + num);
          } catch (err) {
            showToast('Phone verification error: ' + (err.code || err.message), 4200);
          }
        });
        card.querySelector('#ph-verify-btn').addEventListener('click', async () => {
          const code = card.querySelector('#ph-otp-code').value.trim();
          const num = card.querySelector('#ph-num').value.trim();
          if (!pendingPhoneConfirmation || code.length < 6) { showToast('Enter the 6-digit SMS code'); return; }
          try {
            await pendingPhoneConfirmation.confirm(code);
            pendingPhoneConfirmation = null;
            finalizeVerifiedGoogleProfile({ phone: num, name: 'Phone User', provider: 'phone', verified: true });
          } catch (err) {
            showToast('Invalid code: ' + (err.code || err.message));
          }
        });
      } else if (authSubView === 'claim_handle') {
        const suggested = sanitizeHandle((pendingOAuthUser?.name || 'user').replace(/\s+/g, '.'));
        card.innerHTML = `
          ${logoHeader}
          <form id="claim-form" class="flex flex-col gap-3">
            <p class="text-[12.5px] text-[var(--ink-muted)] text-center">Pick a unique @username for your arius account.</p>
            <div class="glass-input flex items-center rounded-xl px-3">
              <span class="text-[var(--ink-muted)] text-[13.5px] pr-1">@</span>
              <input id="ch-inp" type="text" value="${esc(suggested)}" required class="flex-1 py-2.5 bg-transparent text-[13.5px] outline-none" />
            </div>
            <button type="submit" class="w-full py-2.5 rounded-full bg-[var(--ink)] text-[var(--bg)] text-[13.5px] font-medium hover:opacity-85 cursor-pointer">Continue</button>
          </form>`;
        card.querySelector('#claim-form').addEventListener('submit', (e) => {
          e.preventDefault();
          const u = sanitizeHandle(card.querySelector('#ch-inp').value);
          if (u.length < 3) { showToast('At least 3 characters required'); return; }
          if (isHandleTaken(u)) { showToast(`@${u} is already taken`); return; }
          completeSignIn({ ...(pendingOAuthUser || {}), username: u });
        });
      }
    }

    function exportStandaloneAuthHtml() {
      const cid = esc(state.googleClientId || '');
      const O = '<';
      const C = '</';
      const content = [
        '<!DOCTYPE html>',
        `${O}html lang="en">${O}head>${O}meta charset="UTF-8"/>${O}meta name="viewport" content="width=device-width,initial-scale=1"/>`,
        `${O}title>Sign in — arius${C}title>`,
        `${O}script src="https://accounts.google.com/gsi/client" async defer>${C}script>`,
        `${O}style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:Inter,system-ui,sans-serif;background:#E6EBF5;color:#111113}.card{background:rgba(255,255,255,.78);backdrop-filter:blur(28px);padding:32px;border-radius:24px;border:1px solid #fff;box-shadow:0 20px 60px rgba(0,0,0,.1);text-align:center;max-width:360px;width:92%}input{width:100%;box-sizing:border-box;padding:10px 14px;border:1px solid #ddd;border-radius:12px;margin:10px 0}${C}style>${C}head>`,
        `${O}body>${O}div class="card">${O}h2>arius${C}h2>${O}p style="font-size:13px;color:#555">Standalone Google Sign-In Test${C}p>`,
        `${O}input id="cid" value="${cid}" placeholder="Paste .apps.googleusercontent.com Client ID"/>`,
        `${O}div id="btn" style="display:flex;justify-content:center;margin-top:12px">${C}div>`,
        `${O}pre id="out" style="font-size:11px;text-align:left;overflow:auto;margin-top:14px">${C}pre>${C}div>`,
        `${O}script>window.onload=function(){var inp=document.getElementById("cid");function init(){var c=inp.value.trim();if(!c||!window.google)return;google.accounts.id.initialize({client_id:c,callback:function(r){document.getElementById("out").textContent="Token received! Length: "+r.credential.length;}});google.accounts.id.renderButton(document.getElementById("btn"),{theme:"outline",size:"large",shape:"pill"});}inp.onchange=init;init();};${C}script>`,
        `${C}body>${C}html>`
      ].join('');
      const blob = new Blob([content], { type: 'text/html' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'auth.html';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1500);
      showToast('Exported auth.html');
    }

    /* =========================================================================
       13. EVENT BINDINGS & INITIALIZATION
       ========================================================================= */
    function bindEvents() {
      document.getElementById('btn-home-brand')?.addEventListener('click', resetToNewChat);
      document.getElementById('btn-header-signup')?.addEventListener('click', () => openAuthPage('', true));
      document.getElementById('btn-profile-trigger')?.addEventListener('click', (e) => {
        e.stopPropagation();
        const pop = document.getElementById('profile-popover');
        const willOpen = pop.classList.contains('hidden');
        hideAllFloatingMenus();
        if (willOpen) toggleProfilePopover(true);
      });

      document.getElementById('btn-upload')?.addEventListener('click', () => {
        if (!requireAuth('Sign in or create an account to upload images and files.')) return;
        document.getElementById('file-input').click();
      });
      document.getElementById('file-input')?.addEventListener('change', (e) => {
        handleFiles(e.target.files);
        e.target.value = '';
      });

      const inp = document.getElementById('chat-input');
      inp?.addEventListener('input', () => autoGrowTextarea(inp));
      inp?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          sendChatMessage();
        }
      });

      document.getElementById('btn-send')?.addEventListener('click', sendChatMessage);
      document.getElementById('btn-mic')?.addEventListener('click', toggleDictation);
      document.getElementById('btn-voice-orb')?.addEventListener('click', openVoiceOverlay);

      const modeToggle = document.getElementById('btn-mode-toggle');
      const modeMenu = document.getElementById('mode-menu');
      modeToggle?.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = modeMenu.classList.contains('hidden');
        hideAllFloatingMenus();
        if (willOpen) {
          syncActiveModeMenuStates();
          positionFloatingMenu(modeMenu, modeToggle, { preferAbove: true, align: 'left', gap: 10 });
          modeToggle.setAttribute('aria-expanded', 'true');
        }
      });

      document.querySelectorAll('.glass-liquid-menu').forEach(el => {
        el.addEventListener('pointermove', (e) => {
          const r = el.getBoundingClientRect();
          if (!r.width || !r.height) return;
          el.style.setProperty('--mx', `${(((e.clientX - r.left) / r.width) * 100).toFixed(1)}%`);
          el.style.setProperty('--my', `${(((e.clientY - r.top) / r.height) * 100).toFixed(1)}%`);
        }, { passive: true });
      });

      document.addEventListener('click', (e) => {
        if (!e.target.closest('#mode-menu') && !e.target.closest('#btn-mode-toggle')) {
          modeMenu?.classList.add('hidden');
          modeToggle?.setAttribute('aria-expanded', 'false');
        }
        if (!e.target.closest('#profile-popover') && !e.target.closest('#btn-profile-trigger')) {
          toggleProfilePopover(false);
        }
        if (!e.target.closest('#gl-mode-menu') && !e.target.closest('#gl-mode-btn')) {
          document.getElementById('gl-mode-menu')?.classList.add('hidden');
        }
      });

      document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        hideAllFloatingMenus();
        closeSpotlight();
        closeSourcesDrawer();
        closePacksModal();
        const lb = document.getElementById('lightbox-modal');
        if (lb && !lb.classList.contains('hidden')) {
          lb.classList.add('hidden'); lb.classList.remove('flex');
        }
        const pm = document.getElementById('preview-modal');
        if (pm && !pm.classList.contains('hidden')) {
          pm.classList.add('hidden'); pm.classList.remove('flex');
          document.getElementById('preview-frame').srcdoc = '';
        }
      });

      document.getElementById('chat-scroll')?.addEventListener('scroll', () => {
        modeMenu?.classList.add('hidden');
        modeToggle?.setAttribute('aria-expanded', 'false');
      }, { passive: true });

      document.getElementById('spotlight-close')?.addEventListener('click', closeSpotlight);
      document.getElementById('spotlight-new-chat')?.addEventListener('click', () => {
        closeSpotlight();
        resetToNewChat();
      });
      document.getElementById('spotlight-modal')?.addEventListener('click', (e) => {
        if (e.target.id === 'spotlight-modal') closeSpotlight();
      });
      document.getElementById('spotlight-input')?.addEventListener('input', (e) => renderSpotlightResults(e.target.value));

      document.getElementById('sources-close')?.addEventListener('click', closeSourcesDrawer);
      document.getElementById('sources-backdrop')?.addEventListener('click', closeSourcesDrawer);

      document.getElementById('preview-open-tab')?.addEventListener('click', () => {
        if (!lastPreviewHtml) { showToast('Nothing to open yet'); return; }
        const blob = new Blob([lastPreviewHtml], { type: 'text/html' });
        const url = URL.createObjectURL(blob);
        const w = window.open(url, '_blank', 'noopener');
        if (!w) showToast('Allow pop-ups to open the preview in a new tab');
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      });
      document.getElementById('preview-close')?.addEventListener('click', () => {
        const m = document.getElementById('preview-modal');
        m.classList.add('hidden'); m.classList.remove('flex');
        document.getElementById('preview-frame').srcdoc = '';
      });
      document.getElementById('preview-modal')?.addEventListener('click', (e) => {
        if (e.target.id === 'preview-modal') {
          e.currentTarget.classList.add('hidden'); e.currentTarget.classList.remove('flex');
          document.getElementById('preview-frame').srcdoc = '';
        }
      });

      document.getElementById('voice-close-btn')?.addEventListener('click', closeVoiceOverlay);
      document.getElementById('voice-talk-btn')?.addEventListener('click', startVoiceTurn);
      document.getElementById('voice-stop-tts')?.addEventListener('click', () => {
        if (window.speechSynthesis) speechSynthesis.cancel();
        orbMode = 'idle';
      });
      document.getElementById('voice-lang-select')?.addEventListener('change', (e) => {
        state.voiceLang = e.target.value;
        saveState();
      });
      document.getElementById('voice-open-packs')?.addEventListener('click', openPacksModal);
      document.getElementById('voice-float-orb')?.addEventListener('click', toggleFloatingPipOrb);
      document.getElementById('voice-wake-btn')?.addEventListener('click', () => toggleWakeWord());
      document.getElementById('voice-loop-btn')?.addEventListener('click', () => {
        const j = getJarvisState();
        j.continuousVoice = !j.continuousVoice;
        saveState();
        syncVoiceControlButtons();
        showToast(j.continuousVoice ? 'Continuous voice loop enabled' : 'Continuous voice loop disabled');
      });

      // Global Jarvis OS keyboard shortcuts
      document.addEventListener('keydown', (e) => {
        const mod = e.metaKey || e.ctrlKey;
        if (!mod) return;
        const k = e.key.toLowerCase();
        if (k === 'k' && !e.shiftKey) {
          e.preventDefault();
          openSpotlight();
        } else if (e.shiftKey && k === 'j') {
          e.preventDefault();
          openApp('jarvis');
        } else if (e.shiftKey && k === 'v') {
          e.preventDefault();
          openVoiceOverlay();
        } else if (e.shiftKey && k === 'o') {
          e.preventDefault();
          toggleFloatingPipOrb();
        } else if (e.shiftKey && k === 'n') {
          e.preventDefault();
          resetToNewChat();
        }
      });

      document.getElementById('packs-close')?.addEventListener('click', closePacksModal);
      document.getElementById('packs-modal')?.addEventListener('click', (e) => {
        if (e.target.id === 'packs-modal') closePacksModal();
      });
      document.getElementById('packs-search')?.addEventListener('input', (e) => renderPacksList(e.target.value));
      document.getElementById('packs-dl-all')?.addEventListener('click', async () => {
        for (const l of VOICE_LANGUAGES) {
          if (!downloadedPacks.has(l.code)) await saveVoicePack(l.code);
        }
        showToast('All 43 voice packs saved');
      });

      document.getElementById('lightbox-close')?.addEventListener('click', () => {
        const lb = document.getElementById('lightbox-modal');
        lb.classList.add('hidden'); lb.classList.remove('flex');
      });
      document.getElementById('lightbox-modal')?.addEventListener('click', (e) => {
        if (e.target.id === 'lightbox-modal') {
          e.currentTarget.classList.add('hidden'); e.currentTarget.classList.remove('flex');
        }
      });

      document.getElementById('auth-back-btn')?.addEventListener('click', closeAuthPage);

      const dropOv = document.getElementById('drop-overlay');
      let dragDepth = 0;
      window.addEventListener('dragenter', (e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        e.preventDefault();
        dragDepth++;
        dropOv.classList.remove('hidden');
        dropOv.classList.add('flex');
      });
      window.addEventListener('dragover', (e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        e.preventDefault();
      });
      window.addEventListener('dragleave', () => {
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) {
          dropOv.classList.add('hidden');
          dropOv.classList.remove('flex');
        }
      });
      window.addEventListener('drop', (e) => {
        e.preventDefault();
        dragDepth = 0;
        dropOv.classList.add('hidden');
        dropOv.classList.remove('flex');
        if (e.dataTransfer?.files?.length) {
          handleFiles(e.dataTransfer.files);
        }
      });

      window.addEventListener('resize', () => {
        hideAllFloatingMenus();
        Object.keys(state.openApps || {}).forEach(id => {
          if (fullscreenApps[id]) return;
          const w = document.getElementById('win-' + id);
          if (!w) return;
          const curL = parseInt(w.style.left, 10) || 12;
          const curT = parseInt(w.style.top, 10) || 72;
          w.style.left = `${Math.min(Math.max(8, curL), Math.max(8, window.innerWidth - 96))}px`;
          w.style.top = `${Math.min(Math.max(66, curT), Math.max(66, window.innerHeight - 104))}px`;
        });
      });

      window.addEventListener('hashchange', () => {
        if (window.location.hash === '#/auth') openAuthPage('', false);
        else closeAuthPage();
      });
    }

    async function init() {
      loadState();
      applyTheme(state.theme || 'light');
      renderModeMenus();
      setMode(state.defaultMode || state.mode || 'echo');
      renderRandomizedLandingChips();
      playGreetingPhrase();
      updateHeaderAuthUI();
      renderMainView();
      renderDock();
      updateDockClock();
      setInterval(updateDockClock, 15000);
      bindEvents();
      loadDownloadedPacks();
      syncVoiceControlButtons();
      if (getJarvisState().wakeWordEnabled) startWakeWordListener();

      Object.keys(state.openApps || {}).forEach(id => {
        if (state.openApps[id] && APP_META[id]) openApp(id);
      });

      await initCloudDB();

      if (window.location.hash === '#/auth') {
        openAuthPage('', false);
      }
    }

    init();