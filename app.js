(() => {
  'use strict';

  // =========================================================================
  // 1. CONSTANTS & SETTINGS
  // =========================================================================
  const SETTINGS_KEY = 'truyen_ai_settings_v1';
  const PROGRESS_KEY = 'truyen_ai_progress_v1';
  const DB_NAME = 'TruyenAIDB';
  const DB_VERSION = 2;

  const GENRE_PROMPTS = {
    'tien-hiep': 'Văn phong Tiên hiệp / Huyền huyễn: dùng từ Hán Việt phù hợp, mượt mà, trang trọng, giữ nguyên tên chiêu thức, cảnh giới, pháp bảo.',
    'kiem-hiep': 'Văn phong Kiếm hiệp / Cổ trang: khí chất giang hồ, câu văn gãy gọn, hào sảng, xưng hô cổ trang chuẩn mực.',
    'do-thi': 'Văn phong Đô thị / Hiện đại: tự nhiên, trôi chảy như tiếng Việt hiện đại, đối thoại đời thường, không bị cứng nhắc.',
    'ngon-tinh': 'Văn phong Ngôn tình / Lãng mạn: nhẹ nhàng, tinh tế, truyền cảm, chú trọng cảm xúc nhân vật.',
    'sat-nghia': 'Văn phong tự nhiên, sát nghĩa gốc, câu văn rõ ràng, dễ hiểu, không thêm bớt tình tiết.'
  };

  const DEFAULT_SETTINGS = {
    apiKey: '',
    model: 'gemini-3.5-flash',
    customPrompt: '',
    cloudSyncUrl: './data/library.json',
    gistId: '',
    gistToken: '',
    theme: 'dark',
    fontSize: 18,
    lineHeight: 1.7,
    paraGap: 0.75,
    brightness: 95,
    readerPadding: 'normal',
    textIndent: false,
    fontFamily: 'sans',
    autoScrollSpeed: 25,
    autoNext: true,
    preTranslateNext: true,
    dismissApiWarning: false,
    ttsRate: 1.1,
    ttsVoiceURI: '',
    lastNovelId: null,
    lastChapterId: null,
    lastProgressAt: 0
  };

  const AI_TTS_VOICES = [
    { id: 'ai:Charon', name: 'Charon', desc: 'Nam - Trầm, kể chuyện' },
    { id: 'ai:Algenib', name: 'Algenib', desc: 'Nam - Trầm khàn, có chiều sâu' },
    { id: 'ai:Iapetus', name: 'Iapetus', desc: 'Nam - Trung, sáng rõ' },
    { id: 'ai:Fenrir', name: 'Fenrir', desc: 'Nam - Mạnh mẽ, nội lực' },
    { id: 'ai:Rasalgethi', name: 'Rasalgethi', desc: 'Nam - Chững chạc, điềm đạm' },
    { id: 'ai:Despina', name: 'Despina', desc: 'Nữ - Mượt mà, cảm xúc' },
    { id: 'ai:Aoede', name: 'Aoede', desc: 'Nữ - Truyền cảm, tự nhiên' },
    { id: 'ai:Kore', name: 'Kore', desc: 'Nữ - Dịu dàng, đọc đêm' },
    { id: 'ai:Zephyr', name: 'Zephyr', desc: 'Nữ - Sáng, trẻ trung' },
    { id: 'ai:Leda', name: 'Leda', desc: 'Nữ - Nhẹ nhàng, thanh thoát' },
    { id: 'ai:Sulafat', name: 'Sulafat', desc: 'Nữ - Ấm áp, đều giọng' }
  ];

  let settings = loadSettings();
  let db = null;
  let state = {
    novels: [],
    currentNovelId: null,
    currentChapterId: null,
    editingNovelId: null,
    showRawInReader: false,
    barsVisible: true,
    batchCancel: false,
    batchRunning: false,
    preTranslatingId: null,
    chapterSortDesc: false,
    autoScroll: {
      active: false,
      pausedByUser: false,
      touching: false,
      resumeTimer: null,
      rafId: null,
      lastTime: 0,
      exactTop: 0,
      autoNextTimer: null,
      wakeLock: null
    },
    tts: {
      active: false,
      paused: false,
      mode: 'sys', // 'ai' | 'sys'
      nodes: [],
      index: 0,
      activeNodeIdx: -1,
      utterance: null,
      speakTimer: null,
      abortController: null,
      audio: null,
      audioUrl: null,
      chunks: [],
      chunkIdx: 0,
      cache: new Map(), // chunkIdx -> Promise<Blob>
      sessionToken: 0
    },
    sleepTimer: {
      mode: '0',
      endAt: 0,
      intervalId: null
    }
  };

  function saveProgressSync(novelId, chapterId, scrollPercent) {
    try {
      const map = JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}');
      map[`${novelId}:${chapterId}`] = { scrollPercent, ts: Date.now() };
      localStorage.setItem(PROGRESS_KEY, JSON.stringify(map));
    } catch {
      // Ignore quota errors
    }
  }

  function getProgressSync(novelId, chapterId) {
    try {
      const map = JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}');
      return map[`${novelId}:${chapterId}`] || null;
    } catch {
      return null;
    }
  }

  // Minimal silent video stream fallback (NoSleep) for browsers/HTTP/MIUI where Screen Wake Lock API fails or is blocked
  let noSleepVideo = null;

  function ensureNoSleepVideo() {
    if (noSleepVideo) return noSleepVideo;
    const c = document.createElement('canvas');
    c.width = 16;
    c.height = 16;
    const ctx = c.getContext('2d');
    if (ctx) {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, 16, 16);
    }
    const v = document.createElement('video');
    v.setAttribute('playsinline', '');
    v.setAttribute('muted', '');
    v.muted = true;
    v.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0.001;pointer-events:none;bottom:0;right:0;z-index:-1;';
    if (c.captureStream) {
      v.srcObject = c.captureStream(1);
    }
    document.body.appendChild(v);
    noSleepVideo = v;
    return v;
  }

  async function requestWakeLock() {
    let locked = false;
    if ('wakeLock' in navigator) {
      try {
        if (!state.autoScroll.wakeLock) {
          state.autoScroll.wakeLock = await navigator.wakeLock.request('screen');
          state.autoScroll.wakeLock.addEventListener('release', () => {
            state.autoScroll.wakeLock = null;
            if ((state.autoScroll.active || state.tts.active) && document.visibilityState === 'visible') {
              setTimeout(() => requestWakeLock(), 300);
            }
          });
        }
        locked = Boolean(state.autoScroll.wakeLock);
      } catch {
        locked = false;
      }
    }
    // Always engage silent video fallback if WakeLock API is unsupported/blocked (e.g. HTTP LAN, Cốc Cốc, Battery Saver)
    if (!locked) {
      try {
        const v = ensureNoSleepVideo();
        if (v.paused) await v.play();
      } catch {}
    }
  }

  function releaseWakeLock() {
    if (state.autoScroll.wakeLock) {
      state.autoScroll.wakeLock.release().catch(() => {});
      state.autoScroll.wakeLock = null;
    }
    if (noSleepVideo && !noSleepVideo.paused) {
      try { noSleepVideo.pause(); } catch {}
    }
  }

  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      return raw ? { ...DEFAULT_SETTINGS, ...JSON.parse(raw) } : { ...DEFAULT_SETTINGS };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function saveSettings() {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }

  // =========================================================================
  // 2. INDEXEDDB STORAGE
  // =========================================================================
  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const database = e.target.result;
        if (!database.objectStoreNames.contains('novels')) {
          database.createObjectStore('novels', { keyPath: 'id' });
        }
        if (!database.objectStoreNames.contains('tts_audio')) {
          database.createObjectStore('tts_audio', { keyPath: 'key' });
        }
        if (!database.objectStoreNames.contains('epub_images')) {
          database.createObjectStore('epub_images', { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function dbGetAllNovels() {
    return new Promise((resolve, reject) => {
      const tx = db.transaction('novels', 'readonly');
      const req = tx.objectStore('novels').getAll();
      req.onsuccess = () => {
        const list = req.result || [];
        list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        resolve(list);
      };
      req.onerror = () => reject(req.error);
    });
  }

  function dbSaveNovel(novel) {
    novel.updatedAt = Date.now();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('novels', 'readwrite');
      tx.objectStore('novels').put(novel);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function dbDeleteNovel(novelId) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction('novels', 'readwrite');
      tx.objectStore('novels').delete(novelId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function dbGetMedia(storeName, key) {
    return new Promise((resolve) => {
      if (!db || !db.objectStoreNames.contains(storeName)) return resolve(null);
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  }

  function dbPutMedia(storeName, record) {
    return new Promise((resolve) => {
      if (!db || !db.objectStoreNames.contains(storeName)) return resolve();
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  async function pruneTTSAudioCache() {
    if (!db || !db.objectStoreNames.contains('tts_audio')) return;
    const cutoff = Date.now() - 5 * 24 * 60 * 60 * 1000;
    const tx = db.transaction('tts_audio', 'readwrite');
    const store = tx.objectStore('tts_audio');
    const req = store.getAll();
    req.onsuccess = () => {
      const items = (req.result || []).sort((a, b) => (b.ts || 0) - (a.ts || 0));
      items.forEach((item, idx) => {
        if ((item.ts || 0) < cutoff || idx >= 60) {
          store.delete(item.key);
        }
      });
    };
  }

  function extractChapterNumber(chap) {
    const title = String(chap.title || '');
    const volMatch = title.match(/(?:tập|vol\.?|quyển)\s*(\d+)/i);
    const chapMatch = title.match(/(?:chương|chapter|hồi|tiết|ch\.?)\s*(\d+(?:\.\d+)?)/i);
    if (volMatch && chapMatch) {
      return parseInt(volMatch[1], 10) * 10000 + parseFloat(chapMatch[1]);
    }
    if (chapMatch) return parseFloat(chapMatch[1]);
    if (volMatch) return parseInt(volMatch[1], 10) * 10000;
    const idMatch = String(chap.id || '').match(/(\d+)/);
    if (idMatch) return parseFloat(idMatch[1]);
    return Number.MAX_SAFE_INTEGER;
  }

  function sortChaptersInPlace(chapters) {
    if (!Array.isArray(chapters)) return;
    chapters.sort((a, b) => {
      const na = extractChapterNumber(a);
      const nb = extractChapterNumber(b);
      if (na !== nb) return na - nb;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
  }

  function getNovel(id) {
    return state.novels.find((n) => n.id === id) || null;
  }

  function getChapter(novel, chapId) {
    if (!novel || !novel.chapters) return null;
    return novel.chapters.find((c) => c.id === chapId) || null;
  }

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  // =========================================================================
  // 2B. CLOUD SYNC (MERGE WITHOUT OVERWRITING LOCAL READING PROGRESS)
  // =========================================================================
  async function syncFromCloud(silent = false) {
    const url = (settings.cloudSyncUrl || './data/library.json').trim();
    if (!url) return;
    if (location.protocol === 'file:' && url.startsWith('./')) {
      if (!silent) showToast('Mở qua web (GitHub Pages / localhost) để dùng Đồng bộ Cloud');
      return;
    }

    const syncBtn = $('btn-cloud-sync');
    if (syncBtn) syncBtn.disabled = true;
    try {
      const sep = url.includes('?') ? '&' : '?';
      const res = await fetch(`${url}${sep}_t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) {
        if (!silent) showToast(`Chưa tải được dữ liệu Cloud (HTTP ${res.status})`);
        return;
      }
      const data = await res.json();
      if (!Array.isArray(data.novels)) {
        if (!silent) showToast('File library.json không đúng định dạng');
        return;
      }

      let addedNovels = 0;
      let updatedChapters = 0;

      for (const cloudNovel of data.novels) {
        if (!cloudNovel.id || !cloudNovel.title) continue;
        const localNovel = getNovel(cloudNovel.id);
        if (!localNovel) {
          await dbSaveNovel({
            ...cloudNovel,
            chapters: Array.isArray(cloudNovel.chapters) ? cloudNovel.chapters : [],
            glossary: Array.isArray(cloudNovel.glossary) ? cloudNovel.glossary : []
          });
          addedNovels++;
          updatedChapters += (cloudNovel.chapters || []).length;
        } else {
          // Merge chapters while preserving local scrollPercent & lastChapterId
          const localMap = new Map((localNovel.chapters || []).map((c) => [c.id, c]));
          let changed = false;

          for (const cc of cloudNovel.chapters || []) {
            const lc = localMap.get(cc.id);
            if (!lc) {
              localNovel.chapters.push(cc);
              updatedChapters++;
              changed = true;
            } else {
              if (cc.translated && cc.translated !== lc.translated) {
                lc.translated = cc.translated;
                lc.translatedAt = cc.translatedAt || Date.now();
                updatedChapters++;
                changed = true;
              }
              if (cc.raw && !lc.raw) {
                lc.raw = cc.raw;
                changed = true;
              }
              if (cc.title && cc.title !== lc.title) {
                lc.title = cc.title;
                changed = true;
              }
            }
          }

          // Merge glossary without duplicates
          if (Array.isArray(cloudNovel.glossary) && cloudNovel.glossary.length > 0) {
            localNovel.glossary = localNovel.glossary || [];
            const existingKeys = new Set(localNovel.glossary.map((g) => `${g.src}=>${g.dst}`));
            for (const g of cloudNovel.glossary) {
              const k = `${g.src}=>${g.dst}`;
              if (!existingKeys.has(k)) {
                localNovel.glossary.push(g);
                existingKeys.add(k);
                changed = true;
              }
            }
          }

          if (changed) {
            sortChaptersInPlace(localNovel.chapters);
            await dbSaveNovel(localNovel);
          } else {
            // Also fix any previously unsorted local chapters
            const beforeIds = (localNovel.chapters || []).map((c) => c.id).join(',');
            sortChaptersInPlace(localNovel.chapters);
            const afterIds = (localNovel.chapters || []).map((c) => c.id).join(',');
            if (beforeIds !== afterIds) {
              await dbSaveNovel(localNovel);
            }
          }
        }
      }

      state.novels = await dbGetAllNovels();
      renderLibrary();
      if (state.currentNovelId && $('view-novel').classList.contains('active')) {
        const cur = getNovel(state.currentNovelId);
        if (cur) {
          renderChaptersTab(cur);
          renderGlossaryTab(cur);
        }
      }

      if (addedNovels > 0 || updatedChapters > 0) {
        showToast(`☁️ Đã đồng bộ ${addedNovels} truyện mới, ${updatedChapters} chương mới!`);
      } else if (!silent) {
        showToast('☁️ Thư viện đã ở bản mới nhất');
      }
    } catch (err) {
      if (!silent) showToast(`Lỗi đồng bộ Cloud: ${err.message}`, 3500);
    } finally {
      if (syncBtn) syncBtn.disabled = false;
    }
  }

  // =========================================================================
  // 2C. GITHUB GIST 2-WAY PROGRESS & GLOSSARY SYNC
  // =========================================================================
  let gistPushTimer = null;
  function scheduleGistPush(delayMs = 12000) {
    if (!(settings.gistId || '').trim() || !(settings.gistToken || '').trim()) return;
    clearTimeout(gistPushTimer);
    gistPushTimer = setTimeout(() => syncGistPush(true), delayMs);
  }

  async function syncGistPush(silent = true) {
    const gistId = (settings.gistId || '').trim();
    const token = (settings.gistToken || '').trim();
    if (!gistId || !token) {
      if (!silent) showToast('Vui lòng nhập đủ Gist ID và GitHub Token');
      return;
    }
    clearTimeout(gistPushTimer);
    const payloadData = {
      updatedAt: settings.lastProgressAt || Date.now(),
      lastNovelId: settings.lastNovelId,
      lastChapterId: settings.lastChapterId,
      novels: state.novels.map((n) => ({
        id: n.id,
        lastChapterId: n.lastChapterId,
        glossary: n.glossary || [],
        progress: Object.fromEntries(
          (n.chapters || [])
            .filter((c) => (c.scrollPercent || 0) > 0)
            .map((c) => [c.id, Number((c.scrollPercent || 0).toFixed(4))])
        )
      }))
    };
    try {
      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
        method: 'PATCH',
        keepalive: true,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          files: {
            'sync_data.json': { content: JSON.stringify(payloadData, null, 2) }
          }
        })
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (!silent) showToast('⬆️ Đã đẩy tiến độ & từ điển lên Gist!');
    } catch (err) {
      if (!silent) showToast(`Lỗi đẩy Gist: ${err.message}`, 3500);
    }
  }

  async function syncGistPull(silent = true) {
    const gistId = (settings.gistId || '').trim();
    const token = (settings.gistToken || '').trim();
    if (!gistId || !token) {
      if (!silent) showToast('Vui lòng nhập đủ Gist ID và GitHub Token');
      return;
    }
    try {
      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json'
        },
        cache: 'no-store'
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const gist = await res.json();
      const rawContent = gist?.files?.['sync_data.json']?.content;
      if (!rawContent) {
        if (!silent) showToast('Gist chưa có file sync_data.json — bấm "Đẩy tiến độ lên" trước');
        return;
      }
      const remote = JSON.parse(rawContent);
      const remoteUpdated = Number(remote.updatedAt || 0);
      // On silent auto-pull, only overwrite current reading target if remote is newer than local activity
      const isRemoteNewer = !silent || remoteUpdated > (settings.lastProgressAt || 0);
      if (isRemoteNewer && remote.lastNovelId && remote.lastChapterId) {
        settings.lastNovelId = remote.lastNovelId;
        settings.lastChapterId = remote.lastChapterId;
        if (remoteUpdated > (settings.lastProgressAt || 0)) {
          settings.lastProgressAt = remoteUpdated;
        }
        saveSettings();
      }
      for (const rn of remote.novels || []) {
        const ln = getNovel(rn.id);
        if (!ln) continue;
        if (isRemoteNewer && rn.lastChapterId) ln.lastChapterId = rn.lastChapterId;
        if (Array.isArray(rn.glossary)) {
          ln.glossary = ln.glossary || [];
          const keys = new Set(ln.glossary.map((g) => `${g.src}=>${g.dst}`));
          for (const g of rn.glossary) {
            const k = `${g.src}=>${g.dst}`;
            if (!keys.has(k)) {
              ln.glossary.push(g);
              keys.add(k);
            }
          }
        }
        if (isRemoteNewer) {
          const prog = rn.progress || {};
          for (const c of ln.chapters || []) {
            if (typeof prog[c.id] === 'number') {
              c.scrollPercent = prog[c.id];
              saveProgressSync(ln.id, c.id, prog[c.id]);
            }
          }
        }
        await dbSaveNovel(ln);
      }
      state.novels = await dbGetAllNovels();
      renderLibrary();
      if (state.currentNovelId && $('view-novel').classList.contains('active')) {
        const cur = getNovel(state.currentNovelId);
        if (cur) renderChaptersTab(cur);
      }
      // If user is inside Reader on an older chapter and another phone is ahead, jump or notify
      if (isRemoteNewer && $('view-reader').classList.contains('active') && remote.lastNovelId === state.currentNovelId) {
        if (remote.lastChapterId && remote.lastChapterId !== state.currentChapterId) {
          openReader(remote.lastNovelId, remote.lastChapterId);
          showToast('☁️ Đã đồng bộ tới chương mới nhất từ máy kia!', 2800);
        }
      }
      if (!silent) showToast('⬇️ Đã đồng bộ tiến độ từ Gist!');
    } catch (err) {
      if (!silent) showToast(`Lỗi tải Gist: ${err.message}`, 3500);
    }
  }

  // =========================================================================
  // 3. UI HELPERS & THEME
  // =========================================================================
  const $ = (id) => document.getElementById(id);

  let toastTimer = null;
  function showToast(msg, duration = 2600) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), duration);
  }

  function applyAppearance() {
    document.documentElement.setAttribute('data-theme', settings.theme);
    const metaTheme = $('meta-theme-color');
    const themeColors = {
      light: '#ffffff',
      sepia: '#f4ecd8',
      dark: '#12151c',
      amoled: '#000000'
    };
    if (metaTheme) metaTheme.setAttribute('content', themeColors[settings.theme] || '#12151c');

    const root = document.documentElement.style;
    root.setProperty('--reader-size', `${settings.fontSize}px`);
    root.setProperty('--reader-lh', String(settings.lineHeight));
    root.setProperty('--reader-para-gap', `${settings.paraGap}em`);
    root.setProperty('--reader-brightness', String((settings.brightness || 95) / 100));
    const padMap = { narrow: '0.7rem', normal: '1.15rem', wide: '1.85rem' };
    root.setProperty('--reader-pad', padMap[settings.readerPadding] || '1.15rem');
    root.setProperty('--reader-indent', settings.textIndent ? '1.5em' : '0em');
    root.setProperty(
      '--reader-font',
      settings.fontFamily === 'serif'
        ? 'Georgia, "Times New Roman", Times, serif'
        : 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
    );

    document.querySelectorAll('.theme-chip').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.themePick === settings.theme);
    });
    $('range-font-size').value = settings.fontSize;
    $('val-font-size').textContent = settings.fontSize;
    $('range-line-height').value = settings.lineHeight;
    $('val-line-height').textContent = settings.lineHeight;
    $('range-para-gap').value = settings.paraGap;
    $('val-para-gap').textContent = settings.paraGap;
    $('range-brightness').value = settings.brightness;
    $('val-brightness').textContent = settings.brightness;
    $('select-font-family').value = settings.fontFamily;
    $('select-reader-padding').value = settings.readerPadding || 'normal';
    $('chk-text-indent').checked = Boolean(settings.textIndent);
    $('chk-auto-next').checked = Boolean(settings.autoNext);
    $('tts-rate').value = settings.ttsRate;
    $('tts-rate-val').textContent = `${settings.ttsRate}x`;
  }

  function switchView(viewId) {
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    $(viewId).classList.add('active');
    if (viewId !== 'view-reader') {
      stopAutoScroll();
      stopTTS();
      clearSleepTimer();
      closeTocDrawer();
    }
  }

  function openModal(id) {
    $(id).classList.remove('hidden');
  }

  function closeModal(id) {
    $(id).classList.add('hidden');
  }

  // =========================================================================
  // 4. CHAPTER SPLITTER & WEB LINK FETCHER
  // =========================================================================
  function splitChapters(rawText, fallbackTitle) {
    const text = rawText.replace(/\r\n/g, '\n').trim();
    if (!text) return [];

    // Match common chapter header lines (allow leading spaces, avoid long narrative paragraphs)
    const chapterRegex = /^[ \t]*(?:(?:Quyển|Q\.?)\s*\d+\s*[-–—:.]?\s*)?(?:Chương|Hồi|Tiết|Chapter|Ch\.?)\s*\d+[^\n]*|^[ \t]*第\s*[0-9零一二三四五六七八九十百千]+\s*[章节回][^\n]*/gim;
    const matches = [];
    let m;
    while ((m = chapterRegex.exec(text)) !== null) {
      const header = m[0].trim();
      if ((m.index === 0 || text[m.index - 1] === '\n') && header.length <= 120) {
        matches.push({ index: m.index, title: header });
      }
    }

    if (matches.length === 0) {
      return [{
        title: fallbackTitle || '',
        raw: text
      }];
    }

    const result = [];
    // If there is text before the first matched chapter header
    if (matches[0].index > 30) {
      const intro = text.slice(0, matches[0].index).trim();
      if (intro) {
        result.push({ title: fallbackTitle || 'Mở đầu', raw: intro });
      }
    }

    for (let i = 0; i < matches.length; i++) {
      const start = matches[i].index;
      const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
      const chunk = text.slice(start, end).trim();
      const firstNewline = chunk.indexOf('\n');
      const title = matches[i].title;
      const body = firstNewline !== -1 ? chunk.slice(firstNewline + 1).trim() : '';
      result.push({
        title,
        raw: body || chunk
      });
    }
    return result;
  }

  async function fetchWebChapter(url) {
    const proxies = [
      (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
      (u) => `https://corsproxy.io/?${encodeURIComponent(u)}`
    ];

    let html = null;
    let lastErr = null;
    for (const makeProxy of proxies) {
      try {
        const res = await fetch(makeProxy(url));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const text = await res.text();
        if (text && text.length > 200) {
          html = text;
          break;
        }
      } catch (err) {
        lastErr = err;
      }
    }

    if (!html) {
      throw new Error(
        `Không thể tải trang qua proxy (${lastErr?.message || 'bị chặn CORS/Cloudflare'}). Hãy copy chữ trực tiếp và dán vào ô bên dưới.`
      );
    }

    const doc = new DOMParser().parseFromString(html, 'text/html');
    // Remove noise elements
    doc.querySelectorAll('script, style, noscript, nav, header, footer, aside, iframe, .ads, .advertisement, .comment, #comments').forEach((el) => el.remove());

    const titleEl =
      doc.querySelector('.chapter-title, .truyen-title, h1, h2') ||
      doc.querySelector('title');
    const title = titleEl ? titleEl.textContent.trim() : '';

    // Try common novel content selectors first
    const selectors = [
      '#chapter-c',
      '.chapter-c',
      '.chapter-content',
      '#chapter-content',
      '#content',
      '.content',
      '.reading-content',
      'article',
      'main'
    ];

    let contentEl = null;
    for (const sel of selectors) {
      const found = doc.querySelector(sel);
      if (found && found.textContent.trim().length > 150) {
        contentEl = found;
        break;
      }
    }

    // Fallback: pick container with most text in paragraphs/divs
    if (!contentEl) {
      let bestScore = 0;
      doc.querySelectorAll('div, section').forEach((el) => {
        const len = el.textContent.trim().length;
        if (len > bestScore && el.children.length < 80) {
          bestScore = len;
          contentEl = el;
        }
      });
    }

    const target = contentEl || doc.body;
    // Convert <br> and <p> to clean newlines
    target.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    target.querySelectorAll('p, div').forEach((p) => p.append('\n'));

    const cleanText = target.textContent
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    if (!cleanText || cleanText.length < 50) {
      throw new Error('Trang web trả về quá ít nội dung (có thể bị chặn chống bot). Hãy copy-paste văn bản trực tiếp.');
    }

    return { title, text: cleanText };
  }

  // =========================================================================
  // 4B. PURE-JS BROWSER EPUB PARSER (ZERO EXTERNAL DEPENDENCIES)
  // =========================================================================
  async function unzipEntries(arrayBuffer) {
    const view = new DataView(arrayBuffer);
    const bytes = new Uint8Array(arrayBuffer);
    const len = bytes.length;

    // Find End of Central Directory (0x06054b50)
    let eocdPos = -1;
    const minPos = Math.max(0, len - 65557);
    for (let i = len - 22; i >= minPos; i--) {
      if (view.getUint32(i, true) === 0x06054b50) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos === -1) throw new Error('File không phải định dạng ZIP/EPUB hợp lệ');

    const totalEntries = view.getUint16(eocdPos + 10, true);
    const cdOffset = view.getUint32(eocdPos + 16, true);
    const decoder = new TextDecoder('utf-8');
    const entries = new Map();

    let pos = cdOffset;
    for (let i = 0; i < totalEntries; i++) {
      if (view.getUint32(pos, true) !== 0x02014b50) break;
      const method = view.getUint16(pos + 10, true);
      const compSize = view.getUint32(pos + 20, true);
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const commentLen = view.getUint16(pos + 32, true);
      const localOffset = view.getUint32(pos + 42, true);
      const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
      entries.set(name, { method, compSize, localOffset });
      pos += 46 + nameLen + extraLen + commentLen;
    }

    async function readBytes(name) {
      const entry = entries.get(name);
      if (!entry) return null;
      const lNameLen = view.getUint16(entry.localOffset + 26, true);
      const lExtraLen = view.getUint16(entry.localOffset + 28, true);
      const dataStart = entry.localOffset + 30 + lNameLen + lExtraLen;
      const slice = bytes.subarray(dataStart, dataStart + entry.compSize);

      if (entry.method === 0) {
        return slice;
      }
      if (entry.method === 8) {
        if (typeof DecompressionStream === 'undefined') {
          throw new Error('Trình duyệt quá cũ không hỗ trợ giải nén EPUB (DecompressionStream)');
        }
        const ds = new DecompressionStream('deflate-raw');
        const stream = new Blob([slice]).stream().pipeThrough(ds);
        return new Uint8Array(await new Response(stream).arrayBuffer());
      }
      throw new Error(`Không hỗ trợ phương thức nén ZIP (${entry.method})`);
    }

    async function readText(name) {
      const raw = await readBytes(name);
      return raw ? decoder.decode(raw) : null;
    }

    return { names: Array.from(entries.keys()), readText, readBytes };
  }

  function normalizeZipPath(baseDir, relHref) {
    const cleanHref = decodeURIComponent(relHref.split('#')[0]);
    const combined = baseDir ? `${baseDir}/${cleanHref}` : cleanHref;
    const parts = [];
    for (const seg of combined.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') parts.pop();
      else parts.push(seg);
    }
    return parts.join('/');
  }

  async function parseEpubFile(file) {
    const buf = await file.arrayBuffer();
    const zip = await unzipEntries(buf);
    const parser = new DOMParser();

    let bookTitle = file.name.replace(/\.epub$/i, '');
    let spinePaths = [];

    const containerXml = await zip.readText('META-INF/container.xml');
    if (containerXml) {
      const cDoc = parser.parseFromString(containerXml, 'application/xml');
      const rootfile = cDoc.querySelector('rootfile');
      const opfPath = rootfile?.getAttribute('full-path');
      if (opfPath) {
        const opfXml = await zip.readText(opfPath);
        if (opfXml) {
          const opfDoc = parser.parseFromString(opfXml, 'application/xml');
          const titleNode = opfDoc.querySelector('title');
          if (titleNode?.textContent?.trim()) bookTitle = titleNode.textContent.trim();

          const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';
          const manifest = new Map();
          opfDoc.querySelectorAll('manifest > item').forEach((item) => {
            const id = item.getAttribute('id');
            const href = item.getAttribute('href');
            if (id && href) manifest.set(id, normalizeZipPath(opfDir, href));
          });
          opfDoc.querySelectorAll('spine > itemref').forEach((ref) => {
            const target = manifest.get(ref.getAttribute('idref'));
            if (target) spinePaths.push(target);
          });
        }
      }
    }

    if (spinePaths.length === 0) {
      spinePaths = zip.names.filter((n) => /\.(xhtml|html|htm)$/i.test(n)).sort();
    }

    const epubId = uid();
    const imgCache = new Map();
    const chapters = [];
    let idx = 1;
    for (const path of spinePaths) {
      const htmlText = await zip.readText(path);
      if (!htmlText) continue;
      const doc = parser.parseFromString(htmlText, 'text/html');
      doc.querySelectorAll('script, style, nav').forEach((el) => el.remove());

      const baseDir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
      const imgNodes = Array.from(doc.querySelectorAll('img, image'));
      for (const imgEl of imgNodes) {
        const src = imgEl.getAttribute('src') || imgEl.getAttribute('xlink:href') || imgEl.getAttribute('href');
        if (!src) continue;
        const zipImgPath = normalizeZipPath(baseDir, src);
        let mediaKey = imgCache.get(zipImgPath);
        if (!mediaKey) {
          const imgBytes = await zip.readBytes(zipImgPath);
          if (imgBytes && imgBytes.length > 0) {
            mediaKey = `${epubId}:${zipImgPath}`;
            const ext = zipImgPath.split('.').pop().toLowerCase();
            const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg';
            await dbPutMedia('epub_images', { key: mediaKey, blob: new Blob([imgBytes], { type: mime }) });
            imgCache.set(zipImgPath, mediaKey);
          }
        }
        if (mediaKey) {
          const marker = doc.createTextNode(`\n[[IMG:${mediaKey}]]\n`);
          imgEl.replaceWith(marker);
        }
      }

      const headingEl = doc.querySelector('h1, h2, h3');
      const heading = headingEl ? headingEl.textContent.trim() : '';
      const target = doc.body || doc.documentElement;
      // Preserve <table> skill/status/dialog boxes as blockquote lines (>)
      target.querySelectorAll('table').forEach((tbl) => {
        const rows = Array.from(tbl.querySelectorAll('tr, p'))
          .map((el) => el.textContent.replace(/\s+/g, ' ').trim())
          .filter(Boolean);
        // Deduplicate if tr and p inside tr both matched
        const uniqueLines = [];
        for (const r of rows) {
          if (!uniqueLines.includes(r)) uniqueLines.push(r);
        }
        if (uniqueLines.length > 0) {
          const boxText = '\n\n' + uniqueLines.map((l) => `> ${l}`).join('\n') + '\n\n';
          tbl.replaceWith(doc.createTextNode(boxText));
        }
      });
      target.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
      target.querySelectorAll('p, div, h1, h2, h3, li').forEach((el) => el.append('\n'));

      let body = (target.textContent || '')
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

      if (body.length < 250 && !body.includes('[[IMG:')) continue;
      const chapTitle = heading || `Chương ${idx}`;
      const lowerTitle = chapTitle.toLowerCase();
      if (
        lowerTitle === 'table of contents' ||
        lowerTitle === 'contents' ||
        lowerTitle === 'mục lục' ||
        lowerTitle === 'cover' ||
        lowerTitle === bookTitle.toLowerCase()
      ) {
        continue;
      }
      if (body.startsWith(chapTitle)) {
        body = body.slice(chapTitle.length).trim();
      }
      chapters.push({ title: chapTitle, raw: body });
      idx++;
    }

    return { title: bookTitle, chapters };
  }

  // =========================================================================
  // 5. GEMINI API TRANSLATOR
  // =========================================================================
  function buildSystemPrompt(novel) {
    const genreRule = GENRE_PROMPTS[novel.genre] || GENRE_PROMPTS['tien-hiep'];
    const glossary = novel.glossary || [];
    let glossaryText = '';
    if (glossary.length > 0) {
      const pairs = glossary.map((g) => `- "${g.src}" => "${g.dst}"`).join('\n');
      glossaryText = `\n\nBẮT BUỘC tuân thủ từ điển tên riêng sau đây (không tự ý đổi tên):\n${pairs}`;
    }
    const extra = settings.customPrompt?.trim()
      ? `\n\nYêu cầu bổ sung từ người đọc:\n${settings.customPrompt.trim()}`
      : '';

    return `Bạn là một biên tập viên dịch thuật tiểu thuyết mạng chuyên nghiệp.
Nhiệm vụ: Dịch / biên tập lại đoạn truyện dưới đây (có thể là tiếng Anh, tiếng Trung hoặc bản convert tiếng Việt) sang tiếng Việt mượt mà, tự nhiên, dễ đọc, đúng ngữ pháp.
Quy tắc:
1. ${genreRule}
2. Giữ nguyên toàn bộ tình tiết, hội thoại, ý nghĩa gốc. Tuyệt đối KHÔNG tóm tắt, KHÔNG cắt xén nội dung.
3. Chia đoạn văn rõ ràng, xuống dòng hợp lý để dễ đọc trên điện thoại.
4. Chỉ trả về nội dung truyện đã biên dịch (không thêm lời chào, giải thích hay ghi chú thừa).${glossaryText}${extra}`;
  }

  async function callGemini(systemPrompt, userText, attempt = 0) {
    if (!settings.apiKey) {
      throw new Error('Chưa có Gemini API Key. Vui lòng vào Cài đặt để nhập key.');
    }

    const model = settings.model || 'gemini-3.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(settings.apiKey)}`;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userText }] }],
        generationConfig: {
          temperature: 0.35
        },
        safetySettings: [
          { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_ONLY_HIGH' },
          { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_ONLY_HIGH' }
        ]
      })
    });

    // Auto-retry once on 429 Too Many Requests (free-tier rate limit)
    if (res.status === 429 && attempt < 2) {
      const waitMs = (attempt + 1) * 4000;
      await new Promise((r) => setTimeout(r, waitMs));
      return callGemini(systemPrompt, userText, attempt + 1);
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error?.message || `Lỗi API (${res.status})`;
      throw new Error(msg);
    }

    const output = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!output) {
      const reason = data?.candidates?.[0]?.finishReason || 'Không có phản hồi';
      throw new Error(`Gemini không trả về văn bản (${reason}).`);
    }
    return output.trim();
  }

  function splitIntoChunks(text, maxChars = 25000) {
    if (text.length <= maxChars) return [text];
    const paragraphs = text.split(/\n+/);
    const chunks = [];
    let current = '';
    for (const p of paragraphs) {
      if (current.length + p.length + 1 > maxChars && current.length > 0) {
        chunks.push(current.trim());
        current = p;
      } else {
        current += (current ? '\n' : '') + p;
      }
    }
    if (current.trim()) chunks.push(current.trim());
    return chunks;
  }

  async function translateChapter(novel, chapter) {
    const sysPrompt = buildSystemPrompt(novel);
    const chapters = novel.chapters || [];
    const idx = chapters.findIndex((c) => c.id === chapter.id);
    let contextPrefix = '';
    if (idx > 0) {
      const prev = chapters[idx - 1];
      const prevText = (prev?.translated || prev?.raw || '').trim();
      if (prevText) {
        const tail = prevText.slice(-500).trim();
        contextPrefix = `[Ngữ cảnh cuối chương trước để giữ đúng xưng hô & mạch văn — KHÔNG dịch lại phần này]:\n${tail}\n\n[Nội dung cần biên dịch]:\n`;
      }
    }

    const chunks = splitIntoChunks(chapter.raw, 25000);
    const translatedParts = [];

    for (let i = 0; i < chunks.length; i++) {
      const payload = i === 0 && contextPrefix ? `${contextPrefix}${chunks[i]}` : chunks[i];
      const part = await callGemini(sysPrompt, payload);
      translatedParts.push(part);
    }

    let fullTranslated = translatedParts.join('\n\n').trim();
    const lines = fullTranslated.split('\n');
    if (lines.length > 0) {
      const firstClean = lines[0].replace(/^[#*\s]+|[*\s]+$/g, '').trim();
      if (/^(?:Chương|Hồi|Chapter)\s*\d+/i.test(firstClean) && firstClean.length <= 120) {
        chapter.title = firstClean;
        fullTranslated = lines.slice(1).join('\n').trimStart();
      }
    }

    chapter.translated = fullTranslated;
    chapter.translatedAt = Date.now();
    await dbSaveNovel(novel);
  }

  async function maybePreTranslateNextChapter() {
    if (!settings.preTranslateNext || !settings.apiKey || state.batchRunning) return;
    if (!$('view-reader').classList.contains('active')) return;
    const novel = getNovel(state.currentNovelId);
    if (!novel) return;
    const idx = novel.chapters.findIndex((c) => c.id === state.currentChapterId);
    if (idx < 0 || idx >= novel.chapters.length - 1) return;

    const nextChap = novel.chapters[idx + 1];
    if (!nextChap || nextChap.translated) return;
    if (state.preTranslatingId === nextChap.id) return;

    state.preTranslatingId = nextChap.id;
    try {
      await translateChapter(novel, nextChap);
      showToast(`⚡ Đã dịch sẵn chương sau: ${nextChap.title}`, 2200);
    } catch {
      // Fail silently in background so reading is never interrupted
    } finally {
      if (state.preTranslatingId === nextChap.id) {
        state.preTranslatingId = null;
      }
    }
  }

  // =========================================================================
  // 6. RENDER: LIBRARY VIEW
  // =========================================================================
  function renderLibrary() {
    $('api-warning').classList.toggle('hidden', Boolean(settings.apiKey) || Boolean(settings.dismissApiWarning));
    $('novel-count').textContent = state.novels.length;

    // Resume banner
    const lastNovel = getNovel(settings.lastNovelId);
    const lastChap = lastNovel ? getChapter(lastNovel, settings.lastChapterId) : null;
    if (lastNovel && lastChap) {
      $('resume-banner').classList.remove('hidden');
      $('resume-novel-title').textContent = lastNovel.title;
      const syncProg = getProgressSync(lastNovel.id, lastChap.id);
      const pctVal = syncProg ? syncProg.scrollPercent : (lastChap.scrollPercent || 0);
      const pct = Math.round(pctVal * 100);
      $('resume-chapter-title').textContent = `${lastChap.title} (${pct}%)`;
    } else {
      $('resume-banner').classList.add('hidden');
    }

    const listEl = $('novel-list');
    listEl.innerHTML = '';

    if (state.novels.length === 0) {
      $('empty-library').classList.remove('hidden');
      return;
    }
    $('empty-library').classList.add('hidden');

    for (const novel of state.novels) {
      const chapters = novel.chapters || [];
      const total = chapters.length;
      const translatedCount = chapters.filter((c) => Boolean(c.translated)).length;
      const readingIdx = novel.lastChapterId ? chapters.findIndex((c) => c.id === novel.lastChapterId) : -1;
      const readingChap = readingIdx >= 0 ? chapters[readingIdx] : null;
      const overallPct = total > 0 && readingIdx >= 0 ? Math.round(((readingIdx + 1) / total) * 100) : 0;

      const card = document.createElement('div');
      card.className = 'novel-card';
      card.innerHTML = `
        <div style="min-width:0; flex:1;">
          <div class="novel-card-title truncate">${escapeHtml(novel.title)}</div>
          <div class="novel-card-meta">
            ${total} chương • Đã dịch ${translatedCount}/${total}
            ${readingChap ? ` • Đang đọc: <b>${escapeHtml(readingChap.title)}</b> (${overallPct}%)` : ''}
          </div>
          ${overallPct > 0 ? `<div class="novel-progress-track"><div class="novel-progress-fill" style="width:${overallPct}%"></div></div>` : ''}
        </div>
        <span class="muted">›</span>
      `;
      card.addEventListener('click', () => openNovelDetail(novel.id));
      listEl.appendChild(card);
    }
  }

  // =========================================================================
  // 7. RENDER: NOVEL DETAIL / TOC / GLOSSARY
  // =========================================================================
  function openNovelDetail(novelId) {
    state.currentNovelId = novelId;
    const novel = getNovel(novelId);
    if (!novel) return;

    $('novel-detail-title').textContent = novel.title;
    renderChaptersTab(novel);
    renderGlossaryTab(novel);
    switchView('view-novel');
  }

  function renderChaptersTab(novel) {
    sortChaptersInPlace(novel.chapters);
    const chapters = novel.chapters || [];
    const query = ($('chapter-search')?.value || '').trim().toLowerCase();
    $('chapter-count').textContent = chapters.length;
    const sortBtn = $('btn-sort-chapters');
    if (sortBtn) sortBtn.textContent = state.chapterSortDesc ? '↕️ Mới nhất' : '↕️ Tăng dần';

    const continueBtn = $('btn-novel-continue');
    const lastChap = getChapter(novel, novel.lastChapterId);
    continueBtn.classList.toggle('hidden', !lastChap);

    const listEl = $('chapter-list');
    listEl.innerHTML = '';

    if (chapters.length === 0) {
      $('empty-chapters').classList.remove('hidden');
      return;
    }
    $('empty-chapters').classList.add('hidden');

    const indexed = chapters.map((chap, idx) => ({ chap, idx }));
    if (state.chapterSortDesc) indexed.reverse();

    indexed.forEach(({ chap, idx }) => {
      if (query && !chap.title.toLowerCase().includes(query) && !String(idx + 1).includes(query)) {
        return;
      }
      const isCurrent = novel.lastChapterId === chap.id;
      const isTranslated = Boolean(chap.translated);
      const item = document.createElement('div');
      item.className = `chapter-item ${isCurrent ? 'is-current' : ''}`;

      const syncProg = getProgressSync(novel.id, chap.id);
      const pctVal = syncProg ? syncProg.scrollPercent : (chap.scrollPercent || 0);
      const pct = Math.round(pctVal * 100);
      const readingBadge = isCurrent
        ? `<span class="badge badge-reading">Đang đọc ${pct}%</span>`
        : '';
      const transBadge = isTranslated
        ? `<span class="badge badge-translated">Đã dịch</span>`
        : `<span class="badge badge-raw">Convert</span>`;

      item.innerHTML = `
        <div class="chapter-title">${idx + 1}. ${escapeHtml(chap.title)}</div>
        <div class="chapter-meta-row">
          <div class="chapter-badges">
            ${readingBadge}
            ${transBadge}
          </div>
          <button class="icon-btn chapter-del-btn" title="Xóa chương" aria-label="Xóa chương">🗑️</button>
        </div>
      `;
      item.addEventListener('click', (e) => {
        if (e.target.closest('.chapter-del-btn')) return;
        openReader(novel.id, chap.id);
      });
      item.querySelector('.chapter-del-btn').addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm(`Xóa "${chap.title}"?`)) return;
        novel.chapters.splice(idx, 1);
        if (novel.lastChapterId === chap.id) {
          novel.lastChapterId = novel.chapters[Math.max(0, idx - 1)]?.id || null;
        }
        await dbSaveNovel(novel);
        renderChaptersTab(novel);
        showToast('Đã xóa chương');
      });
      listEl.appendChild(item);
    });
  }

  function renderGlossaryTab(novel) {
    const glossary = novel.glossary || [];
    $('glossary-count').textContent = glossary.length;
    const listEl = $('glossary-list');
    listEl.innerHTML = '';

    if (glossary.length === 0) {
      $('empty-glossary').classList.remove('hidden');
      return;
    }
    $('empty-glossary').classList.add('hidden');

    glossary.forEach((g, idx) => {
      const row = document.createElement('div');
      row.className = 'glossary-item';
      row.innerHTML = `
        <div><b>${escapeHtml(g.src)}</b> → ${escapeHtml(g.dst)}</div>
        <button class="icon-btn" title="Xóa" aria-label="Xóa">🗑️</button>
      `;
      row.querySelector('button').addEventListener('click', async () => {
        novel.glossary.splice(idx, 1);
        await dbSaveNovel(novel);
        renderGlossaryTab(novel);
      });
      listEl.appendChild(row);
    });
  }

  // =========================================================================
  // 8. READER VIEW, POSITION SAVING & AUTO-SCROLL
  // =========================================================================
  function openReader(novelId, chapterId, opts = {}) {
    const novel = getNovel(novelId);
    const chap = getChapter(novel, chapterId);
    if (!novel || !chap) return;

    state.currentNovelId = novelId;
    state.currentChapterId = chapterId;
    state.showRawInReader = !chap.translated;

    novel.lastChapterId = chapterId;
    settings.lastNovelId = novelId;
    settings.lastChapterId = chapterId;
    settings.lastProgressAt = Date.now();
    saveSettings();
    dbSaveNovel(novel);
    scheduleGistPush(3000);

    renderReaderContent(novel, chap);
    switchView('view-reader');
    setBarsVisible(true);

    // Reset scroll immediately so auto-scroll / chapter transitions never inherit previous chapter's bottom scrollTop
    const scroller = $('reader-scroll-area');
    scroller.scrollTop = 0;
    state.autoScroll.exactTop = 0;

    // Restore exact scroll position (unless explicitly starting from top on next-chapter transition)
    requestAnimationFrame(() => {
      const maxScroll = scroller.scrollHeight - scroller.clientHeight;
      const syncProg = getProgressSync(novel.id, chap.id);
      const savedPct = syncProg ? syncProg.scrollPercent : (chap.scrollPercent || 0);
      if (!opts.startFromTop && maxScroll > 0 && savedPct > 0 && savedPct < 0.98) {
        const target = Math.round(savedPct * maxScroll);
        scroller.scrollTop = target;
        state.autoScroll.exactTop = target;
      } else {
        scroller.scrollTop = 0;
        state.autoScroll.exactTop = 0;
      }
      updateReaderProgressUI();
    });
  }

  function renderReaderContent(novel, chap) {
    const idx = novel.chapters.findIndex((c) => c.id === chap.id);
    const total = novel.chapters.length;

    $('reader-novel-name').textContent = novel.title;
    $('reader-chapter-name').textContent = chap.title;
    $('reader-heading').textContent = chap.title;
    $('reader-chapter-index').textContent = `${idx + 1}/${total}`;

    const hasTrans = Boolean(chap.translated);
    const showingTranslated = hasTrans && !state.showRawInReader;
    const text = showingTranslated ? chap.translated : chap.raw;

    const pill = $('reader-status-pill');
    pill.classList.remove('hidden');
    if (showingTranslated) {
      pill.textContent = '✨ Bản biên dịch Gemini (bấm 🔄 ở trên để xem bản gốc)';
    } else if (hasTrans) {
      pill.textContent = '📄 Bản gốc Convert (bấm 🔄 ở trên để xem bản dịch)';
    } else {
      pill.textContent = '📄 Bản gốc Convert — Bấm "✨ Biên dịch" bên dưới để dịch';
    }

    const bodyEl = $('reader-body');
    const paragraphs = text.split(/\n+/).map((p) => p.trim()).filter(Boolean);
    bodyEl.innerHTML = renderFormattedParagraphs(paragraphs);
    // Hydrate any embedded EPUB images from IndexedDB
    bodyEl.querySelectorAll('img[data-epub-img]').forEach(async (imgEl) => {
      const key = imgEl.dataset.epubImg;
      const rec = await dbGetMedia('epub_images', key);
      if (rec?.blob) {
        imgEl.src = URL.createObjectURL(rec.blob);
      }
    });

    const hasPrev = idx > 0;
    const hasNext = idx < total - 1;
    $('btn-prev-chapter').disabled = !hasPrev;
    $('btn-end-prev').disabled = !hasPrev;
    $('btn-next-chapter').disabled = !hasNext;
    $('btn-end-next').disabled = !hasNext;

    $('btn-translate-current').textContent = hasTrans ? '✨ Dịch lại' : '✨ Biên dịch';
    const spd = Math.min(100, Math.max(1, Number(settings.autoScrollSpeed) || 25));
    $('autoscroll-speed').value = spd;
    $('autoscroll-speed-val').textContent = `${spd}%`;
  }

  function setBarsVisible(visible) {
    state.barsVisible = visible;
    $('reader-top-bar').classList.toggle('bars-hidden', !visible);
    $('reader-bottom-bar').classList.toggle('bars-hidden', !visible);
    updateAutoScrollPill();
  }

  let scrollSaveTimer = null;
  function saveCurrentScrollPosition(persistDB = true) {
    if (!$('view-reader').classList.contains('active')) return;
    const novel = getNovel(state.currentNovelId);
    const chap = getChapter(novel, state.currentChapterId);
    if (!novel || !chap) return;

    const scroller = $('reader-scroll-area');
    const maxScroll = scroller.scrollHeight - scroller.clientHeight;
    const pct = maxScroll > 0 ? Math.min(1, Math.max(0, scroller.scrollTop / maxScroll)) : 0;
    chap.scrollPercent = pct;
    settings.lastProgressAt = Date.now();
    // Always mirror synchronously to localStorage so sudden mobile app exit never loses place
    saveProgressSync(novel.id, chap.id, pct);
    if (persistDB) {
      saveSettings();
      dbSaveNovel(novel);
      scheduleGistPush(8000);
    }
  }

  function updateReaderProgressUI() {
    const scroller = $('reader-scroll-area');
    const maxScroll = scroller.scrollHeight - scroller.clientHeight;
    const pct = maxScroll > 0 ? Math.round((scroller.scrollTop / maxScroll) * 100) : 0;
    $('reader-percent').textContent = `${pct}%`;
    $('reader-progress-slider').value = pct;
    const miniFill = $('reader-mini-progress-fill');
    if (miniFill) miniFill.style.width = `${pct}%`;
  }

  // Map 1%..100% smoothly to px/sec (fine control at slow reading speeds, fast at high %)
  function getAutoScrollPxPerSec(pct) {
    const p = Math.min(100, Math.max(1, Number(pct) || 25));
    const t = p / 100;
    return 6 + 90 * t + 144 * t * t; // 1% ≈ 7px/s, 25% ≈ 37px/s, 50% ≈ 87px/s, 100% ≈ 240px/s
  }

  // Silky sub-pixel Auto-Scroll + Screen Wake Lock (zero main-thread I/O per frame)
  function startAutoScroll() {
    const scroller = $('reader-scroll-area');
    state.autoScroll.active = true;
    state.autoScroll.pausedByUser = false;
    state.autoScroll.touching = false;
    state.autoScroll.lastTime = performance.now();
    state.autoScroll.exactTop = scroller.scrollTop;
    $('btn-toggle-autoscroll').textContent = '⏸ Tạm dừng';
    updateAutoScrollPill();
    requestWakeLock();
    // Auto-hide toolbars after 1.5s so reader gets full-screen immediately
    clearTimeout(state.autoScroll.hideBarsTimer);
    state.autoScroll.hideBarsTimer = setTimeout(() => {
      if (state.autoScroll.active && state.barsVisible) {
        setBarsVisible(false);
      }
    }, 1500);

    const step = (now) => {
      if (!state.autoScroll.active) return;
      const dt = Math.min(0.05, Math.max(0, (now - state.autoScroll.lastTime) / 1000));
      state.autoScroll.lastTime = now;

      if (!state.autoScroll.pausedByUser && !state.autoScroll.touching) {
        const speedPxPerSec = getAutoScrollPxPerSec(settings.autoScrollSpeed);
        state.autoScroll.exactTop += speedPxPerSec * dt;
        scroller.scrollTop = state.autoScroll.exactTop;

        // At bottom: respect "end of chapter" sleep timer, else auto-next if enabled
        if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) {
          if (state.sleepTimer.mode === 'chapter') {
            stopAutoScroll();
            clearSleepTimer();
            showToast('⏰ Hết chương — đã tự dừng theo hẹn giờ');
            return;
          }
          const novel = getNovel(state.currentNovelId);
          const idx = novel ? novel.chapters.findIndex((c) => c.id === state.currentChapterId) : -1;
          const hasNext = novel && idx >= 0 && idx < novel.chapters.length - 1;
          if (settings.autoNext && hasNext) {
            state.autoScroll.pausedByUser = true;
            showToast('Hết chương! Tự chuyển chương sau trong 3 giây...', 2800);
            clearTimeout(state.autoScroll.autoNextTimer);
            state.autoScroll.autoNextTimer = setTimeout(() => {
              if (!state.autoScroll.active) return;
              navigateChapter(1, { keepAutoScroll: true });
            }, 3000);
            return;
          }
          stopAutoScroll();
          showToast('Đã cuộn đến cuối chương');
          return;
        }
      }
      state.autoScroll.rafId = requestAnimationFrame(step);
    };

    cancelAnimationFrame(state.autoScroll.rafId);
    state.autoScroll.rafId = requestAnimationFrame(step);
  }

  function stopAutoScroll() {
    state.autoScroll.active = false;
    state.autoScroll.pausedByUser = false;
    state.autoScroll.touching = false;
    clearTimeout(state.autoScroll.resumeTimer);
    clearTimeout(state.autoScroll.autoNextTimer);
    clearTimeout(state.autoScroll.hideBarsTimer);
    cancelAnimationFrame(state.autoScroll.rafId);
    if (!state.tts.active) releaseWakeLock();
    $('btn-toggle-autoscroll').textContent = '▶ Cuộn';
    updateAutoScrollPill();
  }

  function formatSleepRemaining() {
    if (state.sleepTimer.mode === 'chapter') return 'Hết chương';
    if (!state.sleepTimer.endAt) return '';
    const remSec = Math.max(0, Math.ceil((state.sleepTimer.endAt - Date.now()) / 1000));
    const m = Math.floor(remSec / 60);
    const s = remSec % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function clearSleepTimer() {
    clearInterval(state.sleepTimer.intervalId);
    state.sleepTimer.intervalId = null;
    state.sleepTimer.mode = '0';
    state.sleepTimer.endAt = 0;
    const sel = $('sleep-timer-select');
    if (sel) sel.value = '0';
    const badge = $('sleep-timer-badge');
    if (badge) {
      badge.textContent = '';
      badge.classList.add('hidden');
    }
    updateAutoScrollPill();
  }

  function setSleepTimer(mode) {
    clearInterval(state.sleepTimer.intervalId);
    state.sleepTimer.intervalId = null;
    state.sleepTimer.mode = mode;
    const badge = $('sleep-timer-badge');

    if (mode === '0') {
      state.sleepTimer.endAt = 0;
      badge.classList.add('hidden');
      updateAutoScrollPill();
      showToast('Đã tắt hẹn giờ');
      return;
    }

    if (mode === 'chapter') {
      state.sleepTimer.endAt = 0;
      badge.textContent = '⏰ Hết chương';
      badge.classList.remove('hidden');
      updateAutoScrollPill();
      showToast('⏰ Sẽ tự dừng khi hết chương này');
      return;
    }

    const mins = Number(mode) || 15;
    state.sleepTimer.endAt = Date.now() + mins * 60 * 1000;
    const tick = () => {
      const rem = state.sleepTimer.endAt - Date.now();
      if (rem <= 0) {
        stopAutoScroll();
        stopTTS();
        clearSleepTimer();
        saveCurrentScrollPosition(true);
        showToast('⏰ Đã hết giờ hẹn — tự động dừng đọc!', 4000);
        return;
      }
      badge.textContent = `⏰ ${formatSleepRemaining()}`;
      badge.classList.remove('hidden');
      updateAutoScrollPill();
    };
    tick();
    state.sleepTimer.intervalId = setInterval(tick, 1000);
    showToast(`⏰ Đã hẹn tắt sau ${mins} phút`);
  }

  function updateAutoScrollPill() {
    const pill = $('autoscroll-pill');
    const timerSuffix = state.sleepTimer.mode !== '0' ? ` • ⏰ ${formatSleepRemaining()}` : '';
    if (state.tts.active && !state.barsVisible) {
      pill.classList.remove('hidden');
      $('autoscroll-pill-text').textContent = (state.tts.paused ? '🔊 Tiếp tục' : '⏸ Đang đọc') + timerSuffix;
      return;
    }
    if (state.autoScroll.active && !state.barsVisible) {
      pill.classList.remove('hidden');
      $('autoscroll-pill-text').textContent = (state.autoScroll.pausedByUser ? '▶ Tiếp tục' : '⏸ Đang cuộn') + timerSuffix;
    } else {
      pill.classList.add('hidden');
    }
  }

  // =========================================================================
  // 8B. QUICK TOC DRAWER & TTS (NGHE TRUYỆN)
  // =========================================================================
  function renderTocDrawerList() {
    const novel = getNovel(state.currentNovelId);
    if (!novel) return;
    const query = ($('drawer-chapter-search')?.value || '').trim().toLowerCase();
    const listEl = $('drawer-chapter-list');
    listEl.innerHTML = '';
    (novel.chapters || []).forEach((chap, idx) => {
      if (query && !chap.title.toLowerCase().includes(query) && !String(idx + 1).includes(query)) {
        return;
      }
      const isCur = chap.id === state.currentChapterId;
      const item = document.createElement('div');
      item.className = `drawer-item ${isCur ? 'is-current' : ''}`;
      item.innerHTML = `<span class="drawer-item-text">${idx + 1}. ${escapeHtml(chap.title)}</span>`;
      item.addEventListener('click', () => {
        closeTocDrawer();
        if (!isCur) {
          saveCurrentScrollPosition(true);
          stopAutoScroll();
          stopTTS();
          openReader(novel.id, chap.id);
        }
      });
      listEl.appendChild(item);
    });
  }

  function openTocDrawer() {
    const searchEl = $('drawer-chapter-search');
    if (searchEl) searchEl.value = '';
    renderTocDrawerList();
    $('reader-toc-drawer').classList.remove('hidden');
    requestAnimationFrame(() => {
      const activeItem = $('drawer-chapter-list').querySelector('.is-current');
      if (activeItem) activeItem.scrollIntoView({ block: 'center' });
    });
  }

  function closeTocDrawer() {
    $('reader-toc-drawer').classList.add('hidden');
  }

  function populateTTSVoices() {
    const sel = $('tts-voice-select');
    if (!sel) return;
    sel.innerHTML = '';

    // 1. Free device voice FIRST so clicking TTS defaults to free voice
    const sysGroup = document.createElement('optgroup');
    sysGroup.label = '📱 Giọng máy (Miễn phí)';
    const allVoices = window.speechSynthesis ? window.speechSynthesis.getVoices() || [] : [];
    const viVoices = allVoices.filter(
      (v) => (v.lang && v.lang.toLowerCase().startsWith('vi')) || (v.name && v.name.toLowerCase().includes('viet'))
    );
    const list = viVoices.length > 0 ? viVoices : allVoices.slice(0, 8);
    if (list.length === 0) {
      const opt = document.createElement('option');
      opt.value = 'sys:default';
      opt.textContent = '📱 Mặc định hệ thống (Tiếng Việt)';
      sysGroup.appendChild(opt);
    } else {
      list.forEach((v) => {
        const opt = document.createElement('option');
        opt.value = `sys:${v.voiceURI}`;
        opt.textContent = `📱 ${v.name} (${v.lang})`;
        sysGroup.appendChild(opt);
      });
    }
    sel.appendChild(sysGroup);

    // 2. Gemini AI voices SECOND (opt-in)
    const aiGroup = document.createElement('optgroup');
    aiGroup.label = '🎙️ Giọng AI (10 lượt/ngày Free)';
    AI_TTS_VOICES.forEach((v) => {
      const opt = document.createElement('option');
      opt.value = v.id;
      opt.textContent = `🎙️ ${v.name} (${v.desc})`;
      aiGroup.appendChild(opt);
    });
    sel.appendChild(aiGroup);

    const saved = settings.ttsVoiceURI || '';
    const hasOption = Array.from(sel.options).some((o) => o.value === saved);
    if (hasOption) {
      sel.value = saved;
    } else {
      sel.value = sysGroup.querySelector('option')?.value || 'sys:default';
    }
  }

  // Clean decorative symbols/brackets ONLY when feeding TTS (keeps visible text untouched)
  function cleanTextForTTS(rawText) {
    return String(rawText || '')
      .replace(/\[\[IMG:[^\]]+\]\]/g, '')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/[*_~`#>+=|✦•·]+/g, ' ')
      .replace(/[\[\]【】「」『』]/g, ' ')
      .replace(/[-–—]{3,}/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function hashString(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) {
      h = ((h << 5) + h) ^ str.charCodeAt(i);
    }
    return (h >>> 0).toString(36);
  }

  function pickVietnameseVoice() {
    const voices = window.speechSynthesis ? window.speechSynthesis.getVoices() : [];
    const rawURI = (settings.ttsVoiceURI || '').replace(/^sys:/, '');
    if (rawURI && rawURI !== 'default') {
      const chosen = voices.find((v) => v.voiceURI === rawURI);
      if (chosen) return chosen;
    }
    return (
      voices.find((v) => v.lang && v.lang.toLowerCase().startsWith('vi')) ||
      voices.find((v) => v.name && v.name.toLowerCase().includes('viet')) ||
      null
    );
  }

  // Convert Gemini raw PCM (L16) base64 audio to playable WAV Blob
  function geminiAudioToBlob(base64Data, mimeType) {
    const bin = atob(base64Data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    const lowerMime = (mimeType || '').toLowerCase();
    if (lowerMime.includes('wav') || lowerMime.includes('mp3') || lowerMime.includes('mpeg') || lowerMime.includes('ogg')) {
      return new Blob([bytes], { type: mimeType });
    }

    const rateMatch = lowerMime.match(/rate=(\d+)/);
    const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
    const buffer = new ArrayBuffer(44 + bytes.length);
    const view = new DataView(buffer);
    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + bytes.length, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true); // PCM chunk size
    view.setUint16(20, 1, true); // Linear PCM
    view.setUint16(22, 1, true); // Mono
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true); // Byte rate
    view.setUint16(32, 2, true); // Block align
    view.setUint16(34, 16, true); // Bits per sample
    writeStr(36, 'data');
    view.setUint32(40, bytes.length, true);
    new Uint8Array(buffer, 44).set(bytes);
    return new Blob([buffer], { type: 'audio/wav' });
  }

  async function fetchGeminiTTSBlob(text, voiceName, signal) {
    if (!settings.apiKey) {
      throw new Error('Cần nhập Gemini API Key trong Cài đặt để dùng giọng đọc AI');
    }
    const model = 'gemini-2.5-flash-preview-tts';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(settings.apiKey)}`;
    const promptText = `Đọc diễn cảm bằng tiếng Việt đoạn truyện sau, giữ nguyên từng chữ:\n\n${text}`;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: promptText }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName }
            }
          }
        }
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data?.error?.message || `Lỗi TTS (${res.status})`);
    }
    const part = data?.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
    if (!part) throw new Error('Gemini TTS không trả về âm thanh');
    return geminiAudioToBlob(part.inlineData.data, part.inlineData.mimeType);
  }

  function buildAITTSChunks(nodes, startIndex) {
    const chunks = [];
    let i = startIndex;
    while (i < nodes.length) {
      let text = '';
      const start = i;
      const offsets = [];
      while (i < nodes.length) {
        const t = cleanTextForTTS(nodes[i].textContent || '');
        if (t) {
          // ~3800 chars per request (~3-4 requests per full chapter instead of 12)
          if (text && text.length + t.length > 3800) break;
          const startChar = text.length;
          text += (text ? '\n' : '') + t;
          offsets.push({ nodeIdx: i, startChar, endChar: text.length });
        }
        i++;
      }
      if (text) {
        chunks.push({ start, end: i - 1, text, offsets, totalChars: text.length });
      }
    }
    return chunks;
  }

  function getOrFetchAIChunk(chunkIdx, voiceId, signal) {
    if (chunkIdx < 0 || chunkIdx >= state.tts.chunks.length) return null;
    if (!state.tts.cache.has(chunkIdx)) {
      const rawText = state.tts.chunks[chunkIdx].text;
      const cacheKey = `${voiceId}:${hashString(rawText)}`;
      const p = (async () => {
        const cached = await dbGetMedia('tts_audio', cacheKey);
        if (cached?.blob) return cached.blob;

        const blob = await fetchGeminiTTSBlob(rawText, voiceId.replace(/^ai:/, '') || 'Charon', signal);
        await dbPutMedia('tts_audio', { key: cacheKey, blob, ts: Date.now() });
        return blob;
      })();
      state.tts.cache.set(chunkIdx, p);
    }
    return state.tts.cache.get(chunkIdx);
  }

  async function playCurrentAIChunk() {
    const token = state.tts.sessionToken;
    if (!state.tts.active || state.tts.paused || state.tts.mode !== 'ai') return;

    if (state.tts.chunkIdx >= state.tts.chunks.length) {
      clearTTSHighlight();
      if (state.sleepTimer.mode === 'chapter') {
        stopTTS();
        clearSleepTimer();
        showToast('⏰ Hết chương — đã tự tắt giọng đọc theo hẹn giờ');
        return;
      }
      const novel = getNovel(state.currentNovelId);
      const idx = novel ? novel.chapters.findIndex((c) => c.id === state.currentChapterId) : -1;
      const hasNext = novel && idx >= 0 && idx < novel.chapters.length - 1;
      if (settings.autoNext && hasNext) {
        showToast('Đọc xong chương! Chuyển sang chương sau...');
        navigateChapter(1, { keepTTS: true });
      } else {
        stopTTS();
        showToast('Đã đọc hết chương');
      }
      return;
    }

    const chunk = state.tts.chunks[state.tts.chunkIdx];
    const voiceId = settings.ttsVoiceURI || 'ai:Charon';
    state.tts.activeNodeIdx = chunk.start;
    const firstNode = state.tts.nodes[chunk.start];
    if (firstNode) {
      clearTTSHighlight();
      firstNode.classList.add('tts-active');
      firstNode.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    $('btn-tts-playpause').textContent = '⏳ Đang tạo...';
    try {
      const signal = state.tts.abortController?.signal;
      const blob = await getOrFetchAIChunk(state.tts.chunkIdx, voiceId, signal);
      if (token !== state.tts.sessionToken || !state.tts.active || state.tts.paused) return;

      // Pre-fetch next chunk immediately so transition is gapless
      if (state.tts.chunkIdx + 1 < state.tts.chunks.length) {
        getOrFetchAIChunk(state.tts.chunkIdx + 1, voiceId, signal)?.catch(() => {});
      }

      if (!state.tts.audio) {
        state.tts.audio = new Audio();
        state.tts.audio.addEventListener('timeupdate', () => {
          if (!state.tts.active || state.tts.paused || state.tts.mode !== 'ai') return;
          const dur = state.tts.audio.duration;
          if (!dur || !Number.isFinite(dur)) return;
          const curChunk = state.tts.chunks[state.tts.chunkIdx];
          if (!curChunk || !curChunk.offsets?.length) return;
          const ratio = Math.min(1, Math.max(0, state.tts.audio.currentTime / dur));
          const charPos = ratio * curChunk.totalChars;
          let activeOff = curChunk.offsets[curChunk.offsets.length - 1];
          for (const off of curChunk.offsets) {
            if (charPos <= off.endChar) {
              activeOff = off;
              break;
            }
          }
          if (activeOff && state.tts.activeNodeIdx !== activeOff.nodeIdx) {
            state.tts.activeNodeIdx = activeOff.nodeIdx;
            const node = state.tts.nodes[activeOff.nodeIdx];
            if (node) {
              clearTTSHighlight();
              node.classList.add('tts-active');
              node.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
          }
        });
        state.tts.audio.addEventListener('ended', () => {
          if (!state.tts.active || state.tts.paused || state.tts.mode !== 'ai') return;
          state.tts.chunkIdx++;
          playCurrentAIChunk();
        });
        state.tts.audio.addEventListener('error', () => {
          if (!state.tts.active || state.tts.mode !== 'ai') return;
          stopTTS();
          showToast('Lỗi phát âm thanh AI');
        });
      }

      if (state.tts.audioUrl) URL.revokeObjectURL(state.tts.audioUrl);
      state.tts.audioUrl = URL.createObjectURL(blob);
      state.tts.audio.src = state.tts.audioUrl;
      state.tts.audio.playbackRate = settings.ttsRate || 1.1;
      await state.tts.audio.play();
      $('btn-tts-playpause').textContent = '⏸ Dừng';
      updateMediaSession(true);
    } catch (err) {
      if (err?.name === 'AbortError' || token !== state.tts.sessionToken || !state.tts.active) return;
      const resumeIdx = chunk.start;
      const isQuota = /quota|429|limit/i.test(err.message || '');
      if (isQuota && 'speechSynthesis' in window) {
        // Persist switch to sys voice BEFORE restarting so populateTTSVoices() never loops back to AI!
        const sysOpt = Array.from($('tts-voice-select').options).find((o) => o.value.startsWith('sys:'));
        const sysVal = sysOpt ? sysOpt.value : 'sys:default';
        settings.ttsVoiceURI = sysVal;
        saveSettings();
        $('tts-voice-select').value = sysVal;
        showToast('Giọng AI đã hết 10 lượt/ngày — đã chuyển sang giọng máy miễn phí!', 3500);
        startTTS(false, resumeIdx, sysVal);
        return;
      }
      stopTTS();
      showToast(`Giọng AI: ${isQuota ? 'Đã hết 10 lượt/ngày (Free Tier)' : err.message}`, 4000);
    }
  }

  function updateMediaSession(isPlaying) {
    if (!('mediaSession' in navigator)) return;
    const novel = getNovel(state.currentNovelId);
    const chap = getChapter(novel, state.currentChapterId);
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: chap ? chap.title : 'Truyện AI',
        artist: novel ? novel.title : 'Đọc Truyện AI'
      });
      navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
      navigator.mediaSession.setActionHandler('play', () => {
        if (state.tts.active && state.tts.paused) togglePauseTTS();
        else if (!state.tts.active) startTTS(false);
      });
      navigator.mediaSession.setActionHandler('pause', () => {
        if (state.tts.active && !state.tts.paused) togglePauseTTS();
      });
      navigator.mediaSession.setActionHandler('previoustrack', () => navigateChapter(-1, { keepTTS: state.tts.active }));
      navigator.mediaSession.setActionHandler('nexttrack', () => navigateChapter(1, { keepTTS: state.tts.active }));
    } catch {
      // Ignore unsupported mediaSession actions
    }
  }

  function findFirstVisibleNodeIndex(nodes) {
    const scroller = $('reader-scroll-area');
    const topEdge = scroller.getBoundingClientRect().top + 50;
    for (let i = 0; i < nodes.length; i++) {
      const rect = nodes[i].getBoundingClientRect();
      if (rect.bottom > topEdge) return i;
    }
    return 0;
  }

  function clearTTSHighlight() {
    document.querySelectorAll('#reader-body .tts-active').forEach((el) => el.classList.remove('tts-active'));
  }

  function speakNextParagraph(needsCancel = false) {
    if (!state.tts.active || state.tts.paused) return;
    if (state.tts.index >= state.tts.nodes.length) {
      clearTTSHighlight();
      if (state.sleepTimer.mode === 'chapter') {
        stopTTS();
        clearSleepTimer();
        showToast('⏰ Hết chương — đã tự tắt giọng đọc theo hẹn giờ');
        return;
      }
      const novel = getNovel(state.currentNovelId);
      const idx = novel ? novel.chapters.findIndex((c) => c.id === state.currentChapterId) : -1;
      const hasNext = novel && idx >= 0 && idx < novel.chapters.length - 1;
      if (settings.autoNext && hasNext) {
        showToast('Đọc xong chương! Chuyển sang chương sau...');
        navigateChapter(1, { keepTTS: true });
      } else {
        stopTTS();
        showToast('Đã đọc hết chương');
      }
      return;
    }

    const node = state.tts.nodes[state.tts.index];
    const text = cleanTextForTTS(node.textContent || '');
    if (!text) {
      state.tts.index++;
      speakNextParagraph(needsCancel);
      return;
    }

    clearTTSHighlight();
    node.classList.add('tts-active');
    node.scrollIntoView({ behavior: 'smooth', block: 'center' });

    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'vi-VN';
    utter.rate = settings.ttsRate || 1.1;
    const viVoice = pickVietnameseVoice();
    if (viVoice) utter.voice = viVoice;

    utter.onend = () => {
      if (!state.tts.active || state.tts.paused) return;
      state.tts.index++;
      speakNextParagraph(false);
    };
    utter.onerror = (ev) => {
      if (ev.error === 'interrupted' || ev.error === 'canceled') return;
      stopTTS();
      showToast('Không thể phát giọng đọc trên trình duyệt này');
    };

    state.tts.utterance = utter;
    clearTimeout(state.tts.speakTimer);
    const tok = state.tts.sessionToken;
    if (needsCancel) {
      window.speechSynthesis.cancel();
      state.tts.speakTimer = setTimeout(() => {
        if (state.tts.active && !state.tts.paused && state.tts.sessionToken === tok && state.tts.utterance === utter) {
          window.speechSynthesis.speak(utter);
        }
      }, 80);
    } else {
      window.speechSynthesis.speak(utter);
    }
  }

  function startTTS(fromStart = false, jumpIndex = null, forcedVoice = null) {
    stopAutoScroll();
    const nodes = Array.from(document.querySelectorAll('#reader-body p, #reader-body .quote-line'));
    if (nodes.length === 0) return;

    // Abort any previous in-flight AI TTS request cleanly
    if (state.tts.abortController) {
      try { state.tts.abortController.abort(); } catch {}
    }
    state.tts.abortController = new AbortController();
    clearTimeout(state.tts.speakTimer);

    populateTTSVoices();
    if (forcedVoice) {
      $('tts-voice-select').value = forcedVoice;
    }
    const selectedVoice = $('tts-voice-select').value || settings.ttsVoiceURI || 'sys:default';
    if (selectedVoice.startsWith('ai:') && !settings.apiKey) {
      showToast('Chưa có Gemini API Key — tự chuyển sang giọng máy miễn phí', 3000);
      const fallbackOpt = Array.from($('tts-voice-select').options).find((o) => o.value.startsWith('sys:'));
      if (fallbackOpt) $('tts-voice-select').value = fallbackOpt.value;
    }

    const finalVoice = $('tts-voice-select').value || 'sys:default';
    settings.ttsVoiceURI = finalVoice;
    saveSettings();

    const startIndex = jumpIndex !== null ? jumpIndex : (fromStart ? 0 : findFirstVisibleNodeIndex(nodes));
    state.tts.active = true;
    state.tts.paused = false;
    state.tts.nodes = nodes;
    state.tts.index = startIndex;
    state.tts.sessionToken++;
    state.tts.cache.clear();
    if (state.tts.audio) {
      state.tts.audio.pause();
    }

    $('tts-control-row').classList.remove('hidden');
    $('btn-tts-playpause').textContent = '⏸ Dừng';
    requestWakeLock();
    updateMediaSession(true);
    updateAutoScrollPill();

    if (finalVoice.startsWith('ai:')) {
      state.tts.mode = 'ai';
      state.tts.chunks = buildAITTSChunks(nodes, startIndex);
      state.tts.chunkIdx = 0;
      playCurrentAIChunk();
    } else {
      if (!('speechSynthesis' in window)) {
        stopTTS();
        showToast('Trình duyệt không hỗ trợ giọng máy (TTS)');
        return;
      }
      state.tts.mode = 'sys';
      speakNextParagraph(true);
    }
  }

  function togglePauseTTS() {
    if (!state.tts.active) return;
    if (state.tts.mode === 'ai') {
      if (state.tts.paused) {
        state.tts.paused = false;
        $('btn-tts-playpause').textContent = '⏸ Dừng';
        updateMediaSession(true);
        updateAutoScrollPill();
        if (state.tts.audio && state.tts.audio.src) {
          state.tts.audio.play().catch(() => playCurrentAIChunk());
        } else {
          playCurrentAIChunk();
        }
      } else {
        state.tts.paused = true;
        state.tts.audio?.pause();
        $('btn-tts-playpause').textContent = '▶ Tiếp tục';
        updateMediaSession(false);
        updateAutoScrollPill();
      }
      return;
    }

    if (state.tts.paused) {
      state.tts.paused = false;
      $('btn-tts-playpause').textContent = '⏸ Dừng';
      updateMediaSession(true);
      updateAutoScrollPill();
      speakNextParagraph(true);
    } else {
      state.tts.paused = true;
      window.speechSynthesis.cancel();
      $('btn-tts-playpause').textContent = '▶ Tiếp tục';
      updateMediaSession(false);
      updateAutoScrollPill();
    }
  }

  function stopTTS() {
    state.tts.active = false;
    state.tts.paused = false;
    state.tts.sessionToken++;
    clearTimeout(state.tts.speakTimer);
    if (state.tts.abortController) {
      try { state.tts.abortController.abort(); } catch {}
      state.tts.abortController = null;
    }
    state.tts.nodes = [];
    state.tts.chunks = [];
    state.tts.cache.clear();
    state.tts.utterance = null;
    if (state.tts.audio) {
      state.tts.audio.pause();
      state.tts.audio.removeAttribute('src');
    }
    if (state.tts.audioUrl) {
      URL.revokeObjectURL(state.tts.audioUrl);
      state.tts.audioUrl = null;
    }
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    clearTTSHighlight();
    $('tts-control-row').classList.add('hidden');
    if (!state.autoScroll.active) releaseWakeLock();
    if ('mediaSession' in navigator) {
      try { navigator.mediaSession.playbackState = 'none'; } catch {}
    }
    updateAutoScrollPill();
  }

  function navigateChapter(delta, opts = {}) {
    saveCurrentScrollPosition(true);
    const novel = getNovel(state.currentNovelId);
    if (!novel) return;
    const idx = novel.chapters.findIndex((c) => c.id === state.currentChapterId);
    const nextIdx = idx + delta;
    if (nextIdx >= 0 && nextIdx < novel.chapters.length) {
      if (!opts.keepAutoScroll) stopAutoScroll();
      if (!opts.keepTTS) stopTTS();
      openReader(novel.id, novel.chapters[nextIdx].id, { startFromTop: delta > 0 });
      if (opts.keepAutoScroll) {
        setTimeout(() => startAutoScroll(), 60);
      } else if (opts.keepTTS) {
        setTimeout(() => startTTS(true), 400);
      }
    }
  }

  // =========================================================================
  // 9. EVENT LISTENERS
  // =========================================================================
  function bindEvents() {
    // Cloud Sync button
    $('btn-cloud-sync').addEventListener('click', () => syncFromCloud(false));

    // Quick theme toggle
    $('btn-quick-theme').addEventListener('click', () => {
      settings.theme = settings.theme === 'dark' || settings.theme === 'amoled' ? 'light' : 'dark';
      saveSettings();
      applyAppearance();
    });

    // Settings modal
    const openSettingsModal = () => {
      $('setting-api-key').value = settings.apiKey;
      const presetModels = ['gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-flash-latest'];
      if (presetModels.includes(settings.model)) {
        $('setting-model').value = settings.model;
        $('setting-custom-model').classList.add('hidden');
      } else {
        $('setting-model').value = 'custom';
        $('setting-custom-model').value = settings.model;
        $('setting-custom-model').classList.remove('hidden');
      }
      $('setting-custom-prompt').value = settings.customPrompt || '';
      $('setting-pretranslate').checked = Boolean(settings.preTranslateNext);
      $('setting-cloud-url').value = settings.cloudSyncUrl || './data/library.json';
      $('setting-gist-id').value = settings.gistId || '';
      $('setting-gist-token').value = settings.gistToken || '';
      openModal('modal-settings');
    };

    $('btn-open-settings').addEventListener('click', openSettingsModal);
    $('btn-goto-api').addEventListener('click', openSettingsModal);
    $('btn-dismiss-api-warn').addEventListener('click', () => {
      settings.dismissApiWarning = true;
      saveSettings();
      $('api-warning').classList.add('hidden');
    });

    $('setting-model').addEventListener('change', (e) => {
      $('setting-custom-model').classList.toggle('hidden', e.target.value !== 'custom');
    });

    $('btn-save-settings').addEventListener('click', () => {
      settings.apiKey = $('setting-api-key').value.trim();
      const selModel = $('setting-model').value;
      settings.model =
        selModel === 'custom'
          ? $('setting-custom-model').value.trim() || 'gemini-3.5-flash'
          : selModel;
      settings.customPrompt = $('setting-custom-prompt').value.trim();
      settings.preTranslateNext = $('setting-pretranslate').checked;
      settings.cloudSyncUrl = $('setting-cloud-url').value.trim() || './data/library.json';
      settings.gistId = $('setting-gist-id').value.trim();
      settings.gistToken = $('setting-gist-token').value.trim();
      saveSettings();
      populateTTSVoices();
      closeModal('modal-settings');
      renderLibrary();
      showToast('Đã lưu cài đặt');
    });

    // GitHub Gist 2-way progress sync
    $('btn-gist-pull').addEventListener('click', () => {
      settings.gistId = $('setting-gist-id').value.trim();
      settings.gistToken = $('setting-gist-token').value.trim();
      saveSettings();
      syncGistPull(false);
    });
    $('btn-gist-push').addEventListener('click', () => {
      settings.gistId = $('setting-gist-id').value.trim();
      settings.gistToken = $('setting-gist-token').value.trim();
      saveSettings();
      syncGistPush(false);
    });

    // Backup Export / Import
    $('btn-export-backup').addEventListener('click', () => {
      const payload = {
        version: 1,
        exportedAt: new Date().toISOString(),
        novels: state.novels
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `truyen-ai-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('Đã xuất file sao lưu');
    });

    $('input-import-backup').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        if (!Array.isArray(parsed.novels)) throw new Error('File không đúng định dạng');
        for (const n of parsed.novels) {
          if (n.id && n.title) await dbSaveNovel(n);
        }
        state.novels = await dbGetAllNovels();
        renderLibrary();
        closeModal('modal-settings');
        showToast(`Đã khôi phục ${parsed.novels.length} truyện`);
      } catch (err) {
        showToast(`Lỗi nhập sao lưu: ${err.message}`, 3500);
      }
      e.target.value = '';
    });

    // Import EPUB / TXT directly from Library View (creates new novel)
    $('input-library-epub').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      showToast('Đang đọc file truyện, vui lòng chờ...', 3000);
      try {
        let parsedTitle = file.name.replace(/\.(epub|txt)$/i, '');
        let parsedChapters = [];
        if (/\.epub$/i.test(file.name)) {
          const res = await parseEpubFile(file);
          parsedTitle = res.title;
          parsedChapters = res.chapters;
        } else {
          const text = await file.text();
          parsedChapters = splitChapters(text, 'Chương 1');
        }
        if (parsedChapters.length === 0) throw new Error('Không tìm thấy chương nào trong file');

        const newNovel = {
          id: uid(),
          title: parsedTitle,
          genre: 'sat-nghia',
          chapters: parsedChapters.map((c, idx) => ({
            id: `ch-${String(idx + 1).padStart(4, '0')}`,
            title: c.title || `Chương ${idx + 1}`,
            raw: c.raw,
            translated: '',
            scrollPercent: 0
          })),
          glossary: [],
          lastChapterId: null,
          updatedAt: Date.now()
        };
        await dbSaveNovel(newNovel);
        state.novels = await dbGetAllNovels();
        renderLibrary();
        openNovelDetail(newNovel.id);
        showToast(`📂 Đã nhập "${parsedTitle}" (${parsedChapters.length} chương)!`, 3500);
      } catch (err) {
        showToast(`Lỗi nhập file: ${err.message}`, 4000);
      }
      e.target.value = '';
    });

    // Import EPUB / TXT into current novel
    $('input-novel-epub').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      const novel = getNovel(state.currentNovelId);
      if (!file || !novel) return;
      $('epub-import-status').textContent = 'Đang giải nén và tách chương...';
      try {
        let parsedChapters = [];
        if (/\.epub$/i.test(file.name)) {
          const res = await parseEpubFile(file);
          parsedChapters = res.chapters;
        } else {
          const text = await file.text();
          parsedChapters = splitChapters(text, `Chương ${(novel.chapters?.length || 0) + 1}`);
        }
        if (parsedChapters.length === 0) throw new Error('Không tách được chương nào');

        const base = novel.chapters.length;
        novel.chapters.push(
          ...parsedChapters.map((c, idx) => ({
            id: `ch-${String(base + idx + 1).padStart(4, '0')}-${uid().slice(-3)}`,
            title: c.title || `Chương ${base + idx + 1}`,
            raw: c.raw,
            translated: '',
            scrollPercent: 0
          }))
        );
        await dbSaveNovel(novel);
        renderChaptersTab(novel);
        document.querySelector('.tab[data-tab="chapters"]').click();
        $('epub-import-status').textContent = '';
        showToast(`📂 Đã thêm ${parsedChapters.length} chương vào mục lục!`, 3500);
      } catch (err) {
        $('epub-import-status').textContent = `❌ ${err.message}`;
      }
      e.target.value = '';
    });

    // Resume reading
    $('btn-resume-now').addEventListener('click', () => {
      if (settings.lastNovelId && settings.lastChapterId) {
        openReader(settings.lastNovelId, settings.lastChapterId);
      }
    });

    // New / Edit Novel Modal
    $('btn-new-novel').addEventListener('click', () => {
      state.editingNovelId = null;
      $('modal-novel-heading').textContent = 'Thêm truyện mới';
      $('novel-title-input').value = '';
      $('novel-genre-input').value = 'tien-hiep';
      $('btn-delete-novel').classList.add('hidden');
      openModal('modal-novel');
    });

    $('btn-novel-settings').addEventListener('click', () => {
      const novel = getNovel(state.currentNovelId);
      if (!novel) return;
      state.editingNovelId = novel.id;
      $('modal-novel-heading').textContent = 'Sửa thông tin truyện';
      $('novel-title-input').value = novel.title;
      $('novel-genre-input').value = novel.genre || 'tien-hiep';
      $('btn-delete-novel').classList.remove('hidden');
      openModal('modal-novel');
    });

    $('btn-save-novel').addEventListener('click', async () => {
      const title = $('novel-title-input').value.trim();
      if (!title) {
        showToast('Vui lòng nhập tên truyện');
        return;
      }
      const genre = $('novel-genre-input').value;

      if (state.editingNovelId) {
        const novel = getNovel(state.editingNovelId);
        if (novel) {
          novel.title = title;
          novel.genre = genre;
          await dbSaveNovel(novel);
          $('novel-detail-title').textContent = title;
        }
      } else {
        const newNovel = {
          id: uid(),
          title,
          genre,
          chapters: [],
          glossary: [],
          lastChapterId: null,
          updatedAt: Date.now()
        };
        await dbSaveNovel(newNovel);
        state.novels = await dbGetAllNovels();
        closeModal('modal-novel');
        renderLibrary();
        openNovelDetail(newNovel.id);
        return;
      }

      state.novels = await dbGetAllNovels();
      closeModal('modal-novel');
      renderLibrary();
    });

    $('btn-delete-novel').addEventListener('click', async () => {
      if (!state.editingNovelId) return;
      if (!confirm('Bạn có chắc muốn xóa bộ truyện này và toàn bộ các chương bên trong?')) return;
      await dbDeleteNovel(state.editingNovelId);
      state.novels = await dbGetAllNovels();
      closeModal('modal-novel');
      renderLibrary();
      switchView('view-library');
      showToast('Đã xóa truyện');
    });

    // Novel Detail navigation & tabs
    $('btn-back-library').addEventListener('click', () => {
      renderLibrary();
      switchView('view-library');
    });

    document.querySelectorAll('.tab').forEach((tabBtn) => {
      tabBtn.addEventListener('click', () => {
        const target = tabBtn.dataset.tab;
        document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
        tabBtn.classList.add('active');
        $(`tab-${target}`).classList.add('active');
      });
    });

    // Fetch URL
    $('btn-fetch-url').addEventListener('click', async () => {
      const url = $('import-url').value.trim();
      if (!url) {
        showToast('Hãy dán link web vào ô');
        return;
      }
      const btn = $('btn-fetch-url');
      btn.disabled = true;
      $('fetch-status').textContent = 'Đang tải nội dung trang web...';
      try {
        const { title, text } = await fetchWebChapter(url);
        if (title && !$('import-title').value.trim()) {
          $('import-title').value = title;
        }
        $('import-text').value = text;
        $('fetch-status').textContent = '✅ Đã lấy được nội dung! Kiểm tra rồi bấm Lưu / Dịch.';
      } catch (err) {
        $('fetch-status').textContent = `❌ ${err.message}`;
      } finally {
        btn.disabled = false;
      }
    });

    // Add chapters (Save only / Save & Translate)
    const handleAddChapters = async (translateNow) => {
      const novel = getNovel(state.currentNovelId);
      if (!novel) return;
      const rawText = $('import-text').value.trim();
      if (!rawText) {
        showToast('Vui lòng dán nội dung truyện');
        return;
      }

      const fallbackTitle =
        $('import-title').value.trim() ||
        `Chương ${(novel.chapters?.length || 0) + 1}`;
      const split = splitChapters(rawText, fallbackTitle);

      const newChapters = split.map((item, i) => ({
        id: uid(),
        title: item.title || `Chương ${(novel.chapters?.length || 0) + i + 1}`,
        raw: item.raw,
        translated: '',
        scrollPercent: 0
      }));

      novel.chapters.push(...newChapters);
      await dbSaveNovel(novel);

      $('import-title').value = '';
      $('import-text').value = '';
      $('import-url').value = '';
      $('fetch-status').textContent = '';

      renderChaptersTab(novel);
      // Switch to chapters tab
      document.querySelector('.tab[data-tab="chapters"]').click();
      showToast(`Đã thêm ${newChapters.length} chương vào mục lục`);

      if (translateNow) {
        await runBatchTranslate(novel, newChapters);
      }
    };

    $('btn-add-only').addEventListener('click', () => handleAddChapters(false));
    $('btn-add-and-translate').addEventListener('click', () => handleAddChapters(true));

    // Batch translate
    $('btn-batch-translate').addEventListener('click', async () => {
      const novel = getNovel(state.currentNovelId);
      if (!novel) return;
      const pending = (novel.chapters || []).filter((c) => !c.translated);
      if (pending.length === 0) {
        showToast('Tất cả chương đều đã được dịch!');
        return;
      }
      await runBatchTranslate(novel, pending);
    });

    $('btn-batch-cancel').addEventListener('click', () => {
      state.batchCancel = true;
      showToast('Đang dừng sau chương hiện tại...');
    });

    $('btn-novel-continue').addEventListener('click', () => {
      const novel = getNovel(state.currentNovelId);
      if (novel && novel.lastChapterId) {
        openReader(novel.id, novel.lastChapterId);
      }
    });

    $('btn-sort-chapters').addEventListener('click', async () => {
      const novel = getNovel(state.currentNovelId);
      if (!novel) return;
      state.chapterSortDesc = !state.chapterSortDesc;
      sortChaptersInPlace(novel.chapters);
      await dbSaveNovel(novel);
      renderChaptersTab(novel);
      showToast(state.chapterSortDesc ? 'Đang xếp: Chương mới nhất lên đầu' : 'Đang xếp: Thứ tự tăng dần');
    });

    $('chapter-search').addEventListener('input', () => {
      const novel = getNovel(state.currentNovelId);
      if (novel) renderChaptersTab(novel);
    });

    // Glossary
    $('btn-add-glossary').addEventListener('click', async () => {
      const novel = getNovel(state.currentNovelId);
      if (!novel) return;
      const src = $('glossary-src').value.trim();
      const dst = $('glossary-dst').value.trim();
      if (!src || !dst) {
        showToast('Nhập cả tên gốc và tên chuẩn');
        return;
      }
      novel.glossary = novel.glossary || [];
      novel.glossary.push({ src, dst });
      await dbSaveNovel(novel);
      $('glossary-src').value = '';
      $('glossary-dst').value = '';
      renderGlossaryTab(novel);
    });

    $('btn-add-glossary-bulk').addEventListener('click', async () => {
      const novel = getNovel(state.currentNovelId);
      if (!novel) return;
      const raw = $('glossary-bulk').value.trim();
      if (!raw) {
        showToast('Hãy dán danh sách tên vào ô');
        return;
      }
      novel.glossary = novel.glossary || [];
      let added = 0;
      for (const line of raw.split(/\r?\n/)) {
        const sepIdx = line.includes('=') ? line.indexOf('=') : line.indexOf(':');
        if (sepIdx > 0) {
          const src = line.slice(0, sepIdx).trim();
          const dst = line.slice(sepIdx + 1).trim();
          if (src && dst) {
            novel.glossary.push({ src, dst });
            added++;
          }
        }
      }
      if (added === 0) {
        showToast('Không tìm thấy dòng hợp lệ dạng "Tên gốc = Tên chuẩn"');
        return;
      }
      await dbSaveNovel(novel);
      $('glossary-bulk').value = '';
      renderGlossaryTab(novel);
      showToast(`Đã thêm ${added} mục vào từ điển`);
    });

    // Reader controls
    $('btn-reader-back').addEventListener('click', () => {
      saveCurrentScrollPosition(true);
      openNovelDetail(state.currentNovelId);
    });
    $('btn-reader-toc').addEventListener('click', openTocDrawer);
    $('btn-close-drawer').addEventListener('click', closeTocDrawer);
    $('drawer-backdrop').addEventListener('click', closeTocDrawer);
    $('drawer-chapter-search').addEventListener('input', renderTocDrawerList);

    $('btn-reader-tts').addEventListener('click', () => {
      if (state.tts.active) stopTTS();
      else startTTS(false);
    });
    $('btn-tts-playpause').addEventListener('click', togglePauseTTS);
    $('btn-tts-stop').addEventListener('click', stopTTS);
    $('tts-rate').addEventListener('input', (e) => {
      settings.ttsRate = Number(e.target.value);
      $('tts-rate-val').textContent = `${settings.ttsRate}x`;
      saveSettings();
      if (state.tts.active && !state.tts.paused) {
        if (state.tts.mode === 'ai' && state.tts.audio) {
          state.tts.audio.playbackRate = settings.ttsRate;
        } else {
          speakNextParagraph(true);
        }
      }
    });
    $('tts-voice-select').addEventListener('change', (e) => {
      settings.ttsVoiceURI = e.target.value;
      saveSettings();
      if (state.tts.active) {
        const curIdx = state.tts.mode === 'ai'
          ? (state.tts.chunks[state.tts.chunkIdx]?.start ?? 0)
          : state.tts.index;
        stopTTS();
        startTTS(false, curIdx);
      }
    });
    if ('speechSynthesis' in window) {
      window.speechSynthesis.addEventListener('voiceschanged', populateTTSVoices);
    }
    $('chk-auto-next').addEventListener('change', (e) => {
      settings.autoNext = e.target.checked;
      saveSettings();
    });
    $('sleep-timer-select').addEventListener('change', (e) => setSleepTimer(e.target.value));

    $('btn-reader-toggle-src').addEventListener('click', () => {
      const novel = getNovel(state.currentNovelId);
      const chap = getChapter(novel, state.currentChapterId);
      if (!chap || !chap.translated) {
        showToast('Chương này chưa có bản dịch');
        return;
      }
      state.showRawInReader = !state.showRawInReader;
      renderReaderContent(novel, chap);
    });

    $('btn-reader-appearance').addEventListener('click', () => openModal('modal-appearance'));

    // Tap reading area: if TTS active & tapped a paragraph -> jump TTS there; else toggle floating bars
    $('reader-content-wrap').addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      if (state.tts.active) {
        let tappedNode = e.target.closest('#reader-body p, #reader-body .quote-line');
        if (!tappedNode) {
          const quoteBlock = e.target.closest('#reader-body .reader-quote');
          if (quoteBlock) tappedNode = quoteBlock.querySelector('.quote-line');
        }
        if (tappedNode) {
          const idx = state.tts.nodes.indexOf(tappedNode);
          if (idx !== -1) {
            if (state.tts.mode === 'ai') {
              startTTS(false, idx);
            } else {
              state.tts.index = idx;
              state.tts.paused = false;
              $('btn-tts-playpause').textContent = '⏸ Dừng';
              updateMediaSession(true);
              updateAutoScrollPill();
              speakNextParagraph(true);
            }
            return;
          }
        }
      }
      setBarsVisible(!state.barsVisible);
    });

    // Horizontal swipe left/right to switch chapters
    let swipeStartX = 0;
    let swipeStartY = 0;
    let swipeStartTime = 0;
    const scroller = $('reader-scroll-area');
    scroller.addEventListener('touchstart', (e) => {
      if (e.touches.length === 1) {
        swipeStartX = e.touches[0].clientX;
        swipeStartY = e.touches[0].clientY;
        swipeStartTime = Date.now();
      }
      if (state.autoScroll.active) {
        clearTimeout(state.autoScroll.resumeTimer);
        state.autoScroll.touching = true;
      }
    }, { passive: true });

    scroller.addEventListener('touchend', (e) => {
      if (e.changedTouches.length === 1) {
        const dx = e.changedTouches[0].clientX - swipeStartX;
        const dy = e.changedTouches[0].clientY - swipeStartY;
        const dt = Date.now() - swipeStartTime;
        if (dt < 500 && Math.abs(dx) > 80 && Math.abs(dx) > Math.abs(dy) * 2.2) {
          if (dx < 0) navigateChapter(1);
          else navigateChapter(-1);
        }
      }
      if (state.autoScroll.active && state.autoScroll.touching) {
        clearTimeout(state.autoScroll.resumeTimer);
        state.autoScroll.resumeTimer = setTimeout(() => {
          state.autoScroll.exactTop = scroller.scrollTop;
          state.autoScroll.touching = false;
          state.autoScroll.lastTime = performance.now();
        }, 700);
      }
      saveCurrentScrollPosition(false);
    }, { passive: true });

    // Scroll position tracking: throttle UI & storage writes so auto-scroll stays silky 60/120fps
    let lastUiUpdate = 0;
    let lastSyncSave = 0;
    scroller.addEventListener('scroll', () => {
      const now = performance.now();
      if (now - lastUiUpdate >= 200) {
        lastUiUpdate = now;
        updateReaderProgressUI();
        const maxScroll = scroller.scrollHeight - scroller.clientHeight;
        if (maxScroll > 0 && scroller.scrollTop / maxScroll >= 0.25) {
          maybePreTranslateNextChapter();
        }
      }
      if (now - lastSyncSave >= 1200) {
        lastSyncSave = now;
        saveCurrentScrollPosition(false);
      }
      clearTimeout(scrollSaveTimer);
      scrollSaveTimer = setTimeout(() => saveCurrentScrollPosition(true), 5000);
    }, { passive: true });

    $('autoscroll-pill').addEventListener('click', () => {
      if (state.tts.active) {
        togglePauseTTS();
        return;
      }
      if (!state.autoScroll.active) return;
      state.autoScroll.pausedByUser = !state.autoScroll.pausedByUser;
      state.autoScroll.exactTop = scroller.scrollTop;
      state.autoScroll.lastTime = performance.now();
      updateAutoScrollPill();
    });

    $('reader-progress-slider').addEventListener('input', (e) => {
      const pct = Number(e.target.value) / 100;
      const maxScroll = scroller.scrollHeight - scroller.clientHeight;
      const targetTop = Math.round(pct * maxScroll);
      scroller.scrollTop = targetTop;
      state.autoScroll.exactTop = targetTop;
    });

    $('btn-toggle-autoscroll').addEventListener('click', () => {
      if (state.autoScroll.active) stopAutoScroll();
      else startAutoScroll();
    });

    const applySpeedPct = (val) => {
      const clamped = Math.min(100, Math.max(1, Number(val) || 25));
      settings.autoScrollSpeed = clamped;
      $('autoscroll-speed').value = clamped;
      $('autoscroll-speed-val').textContent = `${clamped}%`;
      saveSettings();
    };
    $('autoscroll-speed').addEventListener('input', (e) => applySpeedPct(e.target.value));
    $('btn-speed-down').addEventListener('click', () => applySpeedPct((Number(settings.autoScrollSpeed) || 25) - 1));
    $('btn-speed-up').addEventListener('click', () => applySpeedPct((Number(settings.autoScrollSpeed) || 25) + 1));

    $('btn-prev-chapter').addEventListener('click', () => navigateChapter(-1));
    $('btn-end-prev').addEventListener('click', () => navigateChapter(-1));
    $('btn-next-chapter').addEventListener('click', () => navigateChapter(1));
    $('btn-end-next').addEventListener('click', () => navigateChapter(1));

    $('btn-translate-current').addEventListener('click', async () => {
      const novel = getNovel(state.currentNovelId);
      const chap = getChapter(novel, state.currentChapterId);
      if (!novel || !chap) return;
      const btn = $('btn-translate-current');
      btn.disabled = true;
      btn.textContent = '⏳ Đang dịch...';
      try {
        await translateChapter(novel, chap);
        state.showRawInReader = false;
        renderReaderContent(novel, chap);
        showToast('Biên dịch hoàn tất!');
        // Immediately warm up next chapter in background if enabled
        maybePreTranslateNextChapter();
      } catch (err) {
        showToast(`Lỗi dịch: ${err.message}`, 4000);
      } finally {
        btn.disabled = false;
        btn.textContent = chap.translated ? '✨ Dịch lại' : '✨ Biên dịch';
      }
    });

    // Appearance modal controls
    document.querySelectorAll('.theme-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        settings.theme = btn.dataset.themePick;
        saveSettings();
        applyAppearance();
      });
    });

    const applyAppearancePreservingScroll = () => {
      const scroller = $('reader-scroll-area');
      const oldMax = scroller.scrollHeight - scroller.clientHeight;
      const pct = oldMax > 0 ? scroller.scrollTop / oldMax : 0;
      saveSettings();
      applyAppearance();
      requestAnimationFrame(() => {
        const newMax = scroller.scrollHeight - scroller.clientHeight;
        if (newMax > 0 && pct > 0) {
          const t = Math.round(pct * newMax);
          scroller.scrollTop = t;
          state.autoScroll.exactTop = t;
        }
      });
    };

    $('range-font-size').addEventListener('input', (e) => {
      settings.fontSize = Number(e.target.value);
      applyAppearancePreservingScroll();
    });

    $('range-line-height').addEventListener('input', (e) => {
      settings.lineHeight = Number(e.target.value);
      applyAppearancePreservingScroll();
    });

    $('range-para-gap').addEventListener('input', (e) => {
      settings.paraGap = Number(e.target.value);
      applyAppearancePreservingScroll();
    });

    $('range-brightness').addEventListener('input', (e) => {
      settings.brightness = Number(e.target.value);
      saveSettings();
      applyAppearance();
    });

    $('select-font-family').addEventListener('change', (e) => {
      settings.fontFamily = e.target.value;
      applyAppearancePreservingScroll();
    });

    $('select-reader-padding').addEventListener('change', (e) => {
      settings.readerPadding = e.target.value;
      applyAppearancePreservingScroll();
    });

    $('chk-text-indent').addEventListener('change', (e) => {
      settings.textIndent = e.target.checked;
      applyAppearancePreservingScroll();
    });

    // Modal close buttons & backdrops
    document.querySelectorAll('.modal-close').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.close));
    });
    document.querySelectorAll('.modal-backdrop').forEach((bg) => {
      bg.addEventListener('click', () => bg.closest('.modal').classList.add('hidden'));
    });

    // Save reading position when leaving app / switching tabs, and auto-pull when returning
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        saveCurrentScrollPosition(true);
        if ((settings.lastProgressAt || 0) > 0) syncGistPush(true);
        releaseWakeLock();
      } else {
        if (location.protocol.startsWith('http')) syncGistPull(true);
        if (state.autoScroll.active || state.tts.active) requestWakeLock();
      }
    });
    window.addEventListener('pagehide', () => {
      saveCurrentScrollPosition(true);
      if ((settings.lastProgressAt || 0) > 0) syncGistPush(true);
    });
  }

  async function runBatchTranslate(novel, chaptersToTranslate) {
    if (state.batchRunning) return;
    if (!settings.apiKey) {
      showToast('Vui lòng nhập Gemini API Key trong Cài đặt trước');
      return;
    }

    state.batchRunning = true;
    state.batchCancel = false;
    $('btn-batch-translate').disabled = true;
    $('btn-batch-cancel').classList.remove('hidden');
    $('batch-progress').classList.remove('hidden');

    let done = 0;
    for (const chap of chaptersToTranslate) {
      if (state.batchCancel) break;
      $('batch-progress').textContent = `Đang dịch ${done + 1}/${chaptersToTranslate.length}: ${chap.title}...`;
      try {
        await translateChapter(novel, chap);
        done++;
        renderChaptersTab(novel);
        // Small pacing delay between chapters to stay friendly with free-tier rate limits
        if (!state.batchCancel && done < chaptersToTranslate.length) {
          await new Promise((r) => setTimeout(r, 1200));
        }
      } catch (err) {
        showToast(`Dừng dịch vì lỗi: ${err.message}`, 4500);
        break;
      }
    }

    state.batchRunning = false;
    $('btn-batch-translate').disabled = false;
    $('btn-batch-cancel').classList.add('hidden');
    $('batch-progress').classList.add('hidden');
    showToast(`Đã dịch xong ${done}/${chaptersToTranslate.length} chương`);
  }

  function formatInlineMarkdown(safeStr) {
    return safeStr
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>');
  }

  function renderFormattedParagraphs(paragraphs) {
    const out = [];
    let quoteGroup = [];

    const flushQuotes = () => {
      if (quoteGroup.length === 0) return;
      const isShortBox = quoteGroup.length <= 4 && quoteGroup.every((l) => l.length <= 70);
      const cls = isShortBox ? 'reader-box' : 'reader-quote';
      const inner = quoteGroup
        .map((line) => `<div class="quote-line">${formatInlineMarkdown(escapeHtml(line))}</div>`)
        .join('');
      out.push(`<blockquote class="${cls}">${inner}</blockquote>`);
      quoteGroup = [];
    };

    for (const raw of paragraphs) {
      const imgMatch = raw.match(/^\[\[IMG:([^\]]+)\]\]$/);
      if (imgMatch) {
        flushQuotes();
        out.push(`<div class="epub-image-wrap"><img data-epub-img="${escapeHtml(imgMatch[1])}" alt="Minh họa" loading="lazy" /></div>`);
        continue;
      }
      if (/^(?:[-*_~=✦•·]\s*){3,}$/.test(raw)) {
        flushQuotes();
        out.push('<div class="scene-break">✦ &nbsp; ✦ &nbsp; ✦</div>');
        continue;
      }

      const isMarkdownQuote = raw.startsWith('>');
      const isSystemBox = /^\[.+\]$/.test(raw) || /^【.+】$/.test(raw) || /^「.+」$/.test(raw);

      if (isMarkdownQuote || isSystemBox) {
        const cleaned = isMarkdownQuote ? raw.replace(/^>\s*/, '') : raw;
        quoteGroup.push(cleaned);
      } else {
        flushQuotes();
        out.push(`<p>${formatInlineMarkdown(escapeHtml(raw))}</p>`);
      }
    }
    flushQuotes();
    return out.join('');
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // =========================================================================
  // 10. INIT
  // =========================================================================
  async function init() {
    applyAppearance();
    bindEvents();

    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }

    // Request persistent browser storage so Coc Coc won't evict IndexedDB under low space
    if (navigator.storage?.persist) {
      navigator.storage.persist().catch(() => {});
    }

    try {
      db = await openDB();
      pruneTTSAudioCache();
      state.novels = await dbGetAllNovels();
      renderLibrary();
      // Auto-sync silently from cloud + Gist when opened over HTTP(S)
      if (location.protocol.startsWith('http')) {
        syncFromCloud(true).then(() => syncGistPull(true));
      }
    } catch (err) {
      showToast('Không thể khởi tạo bộ nhớ trình duyệt: ' + err.message, 4000);
    }
  }

  init();
})();
