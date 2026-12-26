(() => {
  'use strict';

  const SETTINGS_KEY = 'truyen_ai_v2_settings';
  const PROGRESS_KEY = 'truyen_ai_v2_progress';
  const DB_NAME = 'TruyenAIDB_v2';
  const DB_VERSION = 1;
  const MAX_AUDIO_CACHE_BYTES = 240 * 1024 * 1024; // 240 MB
  const MAX_AUDIO_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

  const GENRE_PROMPTS = {
    'tien-hiep': 'Văn phong Tiên hiệp / Huyền huyễn: dùng từ Hán Việt phù hợp, mượt mà, trang trọng, giữ nguyên tên chiêu thức, cảnh giới, pháp bảo.',
    'kiem-hiep': 'Văn phong Kiếm hiệp / Cổ trang: khí chất giang hồ, câu văn gãy gọn, hào sảng, xưng hô cổ trang chuẩn mực.',
    'do-thi': 'Văn phong Đô thị / Hiện đại: tự nhiên, trôi chảy như tiếng Việt hiện đại, đối thoại đời thường, không bị cứng nhắc.',
    'ngon-tinh': 'Văn phong Ngôn tình / Lãng mạn: nhẹ nhàng, tinh tế, truyền cảm, chú trọng cảm xúc nhân vật.',
    'sat-nghia': 'Văn phong tự nhiên, sát nghĩa gốc, câu văn rõ ràng, dễ hiểu, không thêm bớt tình tiết.'
  };

  const DEFAULT_SETTINGS = {
    apiKey: '',
    model: 'gemini-3.5-flash-lite',
    catalogSyncUrl: './data/catalog.json',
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
    preTranslateNext: false,
    preGenerateNext: false,
    migratedV2Audio: true,
    dismissApiWarning: false,
    ttsVoice: 'system',
    ttsRate: 1.0,
    geminiTtsDailyLimit: 0,
    geminiTtsDate: '',
    geminiTtsCount: 0,
    lastNovelId: null,
    lastChapterId: null,
    lastListenNovelId: null,
    lastListenChapterId: null,
    lastProgressAt: 0
  };

  let settings = loadSettings();
  let db = null;

  const state = {
    novels: [],
    bookmarks: [],
    trash: [],
    shelfFilter: 'all',
    currentNovelId: null,
    currentChapterId: null,
    editingNovelId: null,
    pendingCoverUrl: '',
    showRawInReader: false,
    barsVisible: true,
    chapterSortDesc: false,
    batchCancel: false,
    batchRunning: false,
    preTranslateBlocked: false,
    preTranslatingId: null,
    selectedParaIdx: -1,
    autoScroll: {
      active: false,
      pausedByUser: false,
      touching: false,
      resumeTimer: null,
      hideBarsTimer: null,
      rafId: null,
      lastTime: 0,
      exactTop: 0,
      autoNextTimer: null,
      wakeLock: null
    },
    player: {
      track: null,
      audio: new Audio(),
      novelId: null,
      chapterId: null,
      chapterTitle: '',
      voice: 'system',
      nodes: [],
      activeNode: -1,
      ready: false,
      metricsText: ''
    },
    sleepTimer: {
      mode: '0',
      endAt: 0,
      intervalId: null
    }
  };

  const $ = (id) => document.getElementById(id);
  const Speech = window.TruyenSpeech;

  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY) || localStorage.getItem('truyen_ai_settings_v1');
      const parsed = raw ? { ...DEFAULT_SETTINGS, ...JSON.parse(raw) } : { ...DEFAULT_SETTINGS };
      // One-time reset on upgrade: turn off preGenerateNext & force diem-dam default
      if (!parsed.migratedV2Audio) {
        parsed.preGenerateNext = false;
        parsed.ttsVoice = 'system';
        parsed.migratedV2Audio = true;
      }
      if (parsed.ttsVoice && !parsed.ttsVoice.startsWith('ai:') && parsed.ttsVoice !== 'diem-dam' && parsed.ttsVoice !== 'system') {
        parsed.ttsVoice = 'system';
      }
      return parsed;
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function saveSettings() {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  let toastTimer = null;
  function showToast(msg, duration = 2600) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), duration);
  }

  // =========================================================================
  // 1. INDEXEDDB & SEPARATED USER STATE / AUDIO CACHE (240 MB CAP)
  // =========================================================================
  function openDB() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const d = e.target.result;
        if (!d.objectStoreNames.contains('novels')) d.createObjectStore('novels', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('user_state')) d.createObjectStore('user_state', { keyPath: 'key' });
        if (!d.objectStoreNames.contains('bookmarks')) d.createObjectStore('bookmarks', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('trash')) d.createObjectStore('trash', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('epub_images')) d.createObjectStore('epub_images', { keyPath: 'key' });
        if (!d.objectStoreNames.contains('tts_audio')) d.createObjectStore('tts_audio', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function dbGetAll(store) {
    return new Promise((resolve) => {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
  }

  function dbGet(store, key) {
    return new Promise((resolve) => {
      const tx = db.transaction(store, 'readonly');
      const req = tx.objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  }

  function dbPut(store, obj) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).put(obj);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  function dbDelete(store, key) {
    return new Promise((resolve) => {
      const tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }

  async function dbSaveNovel(novel) {
    novel.updatedAt = Date.now();
    await dbPut('novels', novel);
  }

  // Purge deprecated VAIS1000 / Trầm Vang / old 25hours_single (v1) voice caches
  async function purgeDeprecatedVoiceCaches() {
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        for (const k of keys) {
          if (k.includes('truyen-voice-vi-1') || k.includes('vais1000') || k.includes('tram-vang') || k.includes('truyen-piper-v2') || k === 'truyen-diem-dam-v1') {
            await caches.delete(k);
          }
        }
      }
      indexedDB.deleteDatabase('truyen-voice-vi-1');
      indexedDB.deleteDatabase('truyen-diem-dam-v1');
    } catch {}
  }

  async function migrateFromV1IfNeeded() {
    const existing = await dbGetAll('novels');
    if (existing.length > 0) return;
    try {
      const v1Novels = await new Promise((resolve) => {
        const req = indexedDB.open('TruyenAIDB', 2);
        req.onupgradeneeded = () => {
          // Don't create empty v1 DB
          req.transaction.abort();
          resolve([]);
        };
        req.onsuccess = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains('novels')) { d.close(); return resolve([]); }
          const tx = d.transaction('novels', 'readonly');
          const r = tx.objectStore('novels').getAll();
          r.onsuccess = () => { d.close(); resolve(r.result || []); };
          r.onerror = () => { d.close(); resolve([]); };
        };
        req.onerror = () => resolve([]);
      });
      for (const n of v1Novels) {
        await dbPut('novels', n);
      }
    } catch {}
  }

  async function getAudioCacheStats() {
    const items = await dbGetAll('tts_audio');
    const totalBytes = items.reduce((s, x) => s + (x.size || x.body?.size || 0), 0);
    return { count: items.length, totalBytes };
  }

  let lastAudioPruneAt = 0;
  async function pruneAudioCache(force = false) {
    const now = Date.now();
    if (!force && now - lastAudioPruneAt < 5 * 60 * 1000) return;
    lastAudioPruneAt = now;
    const cutoff = now - MAX_AUDIO_AGE_MS;
    const meta = [];
    let total = 0;
    await new Promise((resolve, reject) => {
      const tx = db.transaction('tts_audio', 'readonly');
      const req = tx.objectStore('tts_audio').openCursor();
      req.onsuccess = (e) => {
        const cursor = e.target.result;
        if (!cursor) { resolve(); return; }
        const v = cursor.value;
        const sz = v?.size || v?.body?.size || 0;
        const ts = v?.ts || 0;
        meta.push({ key: v.key, sz, ts });
        total += sz;
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
    if (meta.length === 0) return;
    meta.sort((a, b) => a.ts - b.ts);
    for (const item of meta) {
      if (item.ts < cutoff || total > MAX_AUDIO_CACHE_BYTES) {
        await dbDelete('tts_audio', item.key);
        total -= item.sz;
      }
    }
  }

  async function getReadProgress(novelId, chapterId) {
    let lsItem = null;
    try {
      const map = JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}');
      lsItem = map[`${novelId}:${chapterId}`] || null;
    } catch {}
    const dbRec = await dbGet('user_state', `read:${novelId}:${chapterId}`);
    if (lsItem && dbRec) {
      return (dbRec.ts || 0) >= (lsItem.ts || 0) ? (dbRec.scrollPercent || 0) : (lsItem.scrollPercent || 0);
    }
    if (dbRec) return dbRec.scrollPercent || 0;
    return lsItem?.scrollPercent || 0;
  }

  function isValidReadPercent(v) {
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
  }

  function isValidListenSeconds(v) {
    return typeof v === 'number' && Number.isFinite(v) && v >= 0;
  }

  function saveReadProgress(novelId, chapterId, scrollPercent, persistDB = true, customTs = null) {
    if (!isValidReadPercent(scrollPercent)) return;
    const ts = Number.isFinite(customTs) && customTs > 0 ? customTs : Date.now();
    try {
      const map = JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}');
      map[`${novelId}:${chapterId}`] = { scrollPercent, ts };
      localStorage.setItem(PROGRESS_KEY, JSON.stringify(map));
    } catch {}
    if (persistDB) {
      dbPut('user_state', { key: `read:${novelId}:${chapterId}`, scrollPercent, ts });
    }
  }

  let lastListenDbAt = 0;
  let lastListenVal = -1;
  async function getListenPosition(novelId, chapterId, voice) {
    const key = `listen:${novelId}:${chapterId}:${voice}`;
    let lsItem = null;
    try {
      const map = JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}');
      lsItem = map[key] || null;
    } catch {}
    const dbRec = await dbGet('user_state', key);
    if (lsItem && dbRec) {
      return (dbRec.ts || 0) >= (lsItem.ts || 0) ? (dbRec.seconds || 0) : (lsItem.seconds || 0);
    }
    if (dbRec) return dbRec.seconds || 0;
    return lsItem?.seconds || 0;
  }

  function saveListenPosition(novelId, chapterId, voice, seconds, forceDB = false, customTs = null) {
    if (!isValidListenSeconds(seconds)) return;
    const now = Number.isFinite(customTs) && customTs > 0 ? customTs : Date.now();
    const key = `listen:${novelId}:${chapterId}:${voice}`;
    if (!forceDB && Math.abs(seconds - lastListenVal) < 2 && now - lastListenDbAt < 2000) return;
    lastListenVal = seconds;
    try {
      const map = JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}');
      map[key] = { seconds, ts: now };
      localStorage.setItem(PROGRESS_KEY, JSON.stringify(map));
    } catch {}
    if (forceDB || now - lastListenDbAt >= 5000) {
      lastListenDbAt = now;
      dbPut('user_state', { key, seconds, ts: now });
    }
  }

  function getNovel(id) {
    return state.novels.find((n) => n.id === id) || null;
  }

  function getChapter(novel, chapId) {
    return novel?.chapters?.find((c) => c.id === chapId) || null;
  }

  function extractChapterNumber(chap) {
    const title = String(chap.title || '');
    const volMatch = title.match(/(?:tập|vol\.?|quyển)\s*(\d+)/i);
    const chapMatch = title.match(/(?:chương|chapter|hồi|tiết|ch\.?)\s*(\d+(?:\.\d+)?)/i);
    if (volMatch && chapMatch) return parseInt(volMatch[1], 10) * 10000 + parseFloat(chapMatch[1]);
    if (chapMatch) return parseFloat(chapMatch[1]);
    if (volMatch) return parseInt(volMatch[1], 10) * 10000;
    const idMatch = String(chap.id || '').match(/(\d+)/);
    return idMatch ? parseFloat(idMatch[1]) : Number.MAX_SAFE_INTEGER;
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

  // =========================================================================
  // 2. INCREMENTAL GITHUB SYNC (CATALOG.JSON + SHA-256 + CONFLICT PROTECTION)
  // =========================================================================
  async function verifySha256(text, expectedHex) {
    if (!expectedHex || !crypto?.subtle) return true;
    const buf = new TextEncoder().encode(text);
    const digest = await crypto.subtle.digest('SHA-256', buf);
    const actual = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    return actual === expectedHex;
  }

  async function syncFromCloud(silent = false) {
    const catUrl = (settings.catalogSyncUrl || './data/catalog.json').trim();
    if (!catUrl || (location.protocol === 'file:' && catUrl.startsWith('./'))) {
      if (!silent) showToast('Mở qua HTTPS hoặc localhost để đồng bộ GitHub');
      return;
    }

    const syncBtn = $('btn-cloud-sync');
    if (syncBtn) syncBtn.disabled = true;

    try {
      const sep = catUrl.includes('?') ? '&' : '?';
      const res = await fetch(`${catUrl}${sep}_t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) {
        if (!silent) showToast(`Không tải được catalog.json (HTTP ${res.status})`);
        return;
      }
      const catalog = await res.json();
      if (!Array.isArray(catalog.novels)) {
        if (!silent) showToast('catalog.json không đúng định dạng');
        return;
      }

      const baseDir = catUrl.slice(0, catUrl.lastIndexOf('/') + 1);
      let newOrUpdated = 0;
      let conflicts = 0;
      let totalFailedChaps = 0;

      for (const cNovel of catalog.novels) {
        let localNovel = getNovel(cNovel.id);
        let infoData = null;
        let novelChanged = false;

        // Fetch info.json only if novel is new or metadata updated
        if (!localNovel || (cNovel.updatedAt || 0) > (localNovel.remoteUpdatedAt || 0)) {
          try {
            const infoRes = await fetch(`${baseDir}novels/${encodeURIComponent(cNovel.id)}/info.json?_t=${Date.now()}`, { cache: 'no-store' });
            if (infoRes.ok) infoData = await infoRes.json();
          } catch {}
        }

        if (!localNovel) {
          localNovel = {
            id: cNovel.id,
            title: infoData?.title || cNovel.title,
            genre: infoData?.genre || cNovel.genre || 'sat-nghia',
            cover: infoData?.cover || cNovel.cover || '', catalogCover: true,
            category: infoData?.category || cNovel.category || 'reading',
            glossary: infoData?.glossary || [],
            illustrations: infoData?.illustrations || [],
            characters: Array.isArray(infoData?.characters) ? infoData.characters.filter(c=>c?.name).map(c=>({...c,fromCatalog:true,localEdited:false})) : [],
            chapters: [],
            lastChapterId: null,
            remoteUpdatedAt: infoData ? cNovel.updatedAt || 0 : 0,
            updatedAt: Date.now()
          };
        } else if (infoData) {
          if (mergeProfiles(localNovel,infoData.characters,'catalog')) novelChanged = true;
          if (typeof infoData.cover === 'string' && (infoData.cover || localNovel.catalogCover) &&
              infoData.cover !== localNovel.cover && !localNovel.localCoverEdited) {
            localNovel.catalogCover = true;
            localNovel.cover = infoData.cover;
            novelChanged = true;
          }
          if (infoData.category && infoData.category !== localNovel.category && !localNovel.localCategoryEdited) {
            localNovel.category = infoData.category;
            novelChanged = true;
          }
          if (Array.isArray(infoData.glossary)) {
            const { merged, changed } = mergeGlossaryEntries(localNovel.glossary || [], infoData.glossary, 0);
            if (changed) { localNovel.glossary = merged; novelChanged = true; }
          }
          if ((cNovel.updatedAt || 0) > (localNovel.remoteUpdatedAt || 0)) {
            localNovel.remoteUpdatedAt = cNovel.updatedAt || localNovel.remoteUpdatedAt;
            novelChanged = true;
          }
        }

        const localMap = new Map((localNovel.chapters || []).map((c) => [c.id, c]));
        let failedChaps = 0;

        const pendingEntries = (cNovel.chapters || []).filter((cEntry) => {
          const lc = localMap.get(cEntry.id);
          return !(lc && ((lc.contentHash && lc.contentHash === cEntry.contentHash) || (lc.remoteHash && lc.remoteHash === cEntry.contentHash)));
        });

        let fetchedCount = 0;
        const CONCURRENCY = 6;
        const fetchOne = async (cEntry) => {
          let chapRes;
          try {
            chapRes = await fetch(`${baseDir}novels/${encodeURIComponent(cNovel.id)}/chapters/${encodeURIComponent(cEntry.id)}.json?_t=${Date.now()}`, { cache: 'no-store' });
          } catch {
            return { cEntry, ok: false };
          }
          if (!chapRes.ok) return { cEntry, ok: false };
          const rawChapText = await chapRes.text();
          let remoteChap;
          try {
            remoteChap = JSON.parse(rawChapText);
          } catch {
            return { cEntry, ok: false };
          }
          if (!remoteChap || remoteChap.id !== cEntry.id) return { cEntry, ok: false };
          if (cEntry.contentHash) {
            const canonical = JSON.stringify({
              id: remoteChap.id,
              title: remoteChap.title ?? remoteChap.id,
              raw: remoteChap.raw ?? '',
              translated: remoteChap.translated ?? '',
              translatedAt: remoteChap.translatedAt || 0,
              updatedAt: remoteChap.updatedAt || 0,
              version: remoteChap.version || 1
            });
            const okHash = await verifySha256(canonical, cEntry.contentHash);
            if (!okHash) return { cEntry, ok: false };
          }
          return { cEntry, ok: true, remoteChap };
        };

        const results = new Array(pendingEntries.length);
        let cursor = 0;
        const worker = async () => {
          while (cursor < pendingEntries.length) {
            const idx = cursor++;
            results[idx] = await fetchOne(pendingEntries[idx]);
            fetchedCount++;
            if (pendingEntries.length > 5 && (fetchedCount === 1 || fetchedCount % 12 === 0 || fetchedCount === pendingEntries.length)) {
              showToast(`☁️ Đang tải ${fetchedCount}/${pendingEntries.length} chương…`, 2500);
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pendingEntries.length) }, worker));

        for (const item of results) {
          if (!item || !item.ok) { failedChaps++; continue; }
          const { cEntry, remoteChap } = item;
          const lc = localMap.get(cEntry.id);

          if (!lc) {
            localNovel.chapters.push({
              id: remoteChap.id,
              title: remoteChap.title,
              raw: remoteChap.raw || '',
              translated: remoteChap.translated || '',
              translatedAt: remoteChap.translatedAt || 0,
              updatedAt: remoteChap.updatedAt || 0,
              contentHash: cEntry.contentHash || remoteChap.contentHash || '',
              version: remoteChap.version || 1
            });
            newOrUpdated++;
            novelChanged = true;
          } else {
            // Protect newer or locally-edited translations
            const localNewer = (lc.translatedAt || 0) > (remoteChap.translatedAt || 0);
            const bothDifferent = lc.localEdited && lc.translated && remoteChap.translated && lc.translated !== remoteChap.translated;
            const missingTimestamp = !lc.translatedAt && lc.translated && remoteChap.translated && lc.translated !== remoteChap.translated;

            if (localNewer) {
              // Keep local newer translation, only update hash marker so we don't re-fetch endlessly
              lc.remoteHash = cEntry.contentHash;
              novelChanged = true;
            } else if (bothDifferent || missingTimestamp) {
              lc.conflictTranslation = remoteChap.translated;
              lc.conflictTitle = remoteChap.title;
              lc.conflictTranslatedAt = remoteChap.translatedAt || 0;
              lc.contentHash = cEntry.contentHash || lc.contentHash;
              conflicts++;
              novelChanged = true;
            } else {
              lc.title = remoteChap.title || lc.title;
              if (remoteChap.raw) lc.raw = remoteChap.raw;
              if (remoteChap.translated) {
                lc.translated = remoteChap.translated;
                lc.translatedAt = remoteChap.translatedAt || Date.now();
              }
              lc.contentHash = cEntry.contentHash || remoteChap.contentHash || '';
              lc.version = remoteChap.version || lc.version || 1;
              newOrUpdated++;
              novelChanged = true;
            }
          }
        }

        if (novelChanged || !getNovel(localNovel.id)) {
          sortChaptersInPlace(localNovel.chapters);
          await dbSaveNovel(localNovel);
        }
        totalFailedChaps += failedChaps;
      }

      state.novels = (await dbGetAll('novels')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      renderLibrary();
      if (state.currentNovelId && $('view-novel').classList.contains('active')) {
        const cur = getNovel(state.currentNovelId);
        if (cur) { renderChaptersTab(cur); drawCover(cur); drawCast(cur); }
      }

      if (totalFailedChaps > 0) {
        if (!silent) {
          const parts = [];
          if (newOrUpdated > 0) parts.push(`đã cập nhật ${newOrUpdated} chương`);
          if (conflicts > 0) parts.push(`${conflicts} xung đột`);
          parts.push(`${totalFailedChaps} chương lỗi tải/SHA-256 (đã giữ bản cũ, sẽ thử lại lần sau)`);
          showToast(`⚠️ Đồng bộ chưa đủ: ${parts.join(', ')}.`, 4200);
        }
      } else if (newOrUpdated > 0 || conflicts > 0) {
        const msg = conflicts > 0
          ? `☁️ Đã tải ${newOrUpdated} chương mới (${conflicts} chương có bản đối chiếu)`
          : `☁️ Đã tải ${newOrUpdated} chương mới!`;
        showToast(msg, 3200);
      } else if (!silent) {
        showToast('☁️ Đã ở bản mới nhất');
      }
    } catch (err) {
      if (!silent) showToast(`Lỗi đồng bộ: ${err.message}`, 3500);
    } finally {
      if (syncBtn) syncBtn.disabled = false;
    }
  }

  // =========================================================================
  // 3. GITHUB GIST PROGRESS SYNC (SEPARATE FROM CONTENT)
  // =========================================================================
  let gistPushTimer = null;
  function scheduleGistPush(delayMs = 10000) {
    if (!(settings.gistId || '').trim() || !(settings.gistToken || '').trim()) return;
    clearTimeout(gistPushTimer);
    gistPushTimer = setTimeout(() => syncGistPush(true), delayMs);
  }

  function isPlainObject(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }

  function mergeGlossaryEntries(baseList, incomingList, fallbackIncomingTs = 0) {
    const bySrc = new Map();
    const out = [];
    const norm = (g, fallbackTs) => {
      if (!g || typeof g !== 'object' || !g.src) return null;
      const src = String(g.src).trim();
      if (!src) return null;
      const isDel = g.deleted === true;
      const dst = isDel ? '' : String(g.dst || '').trim();
      if (!isDel && !dst) return null;
      const ts = Number(g.updatedAt || g.deletedAt || fallbackTs || 0);
      const item = { src, dst, updatedAt: Number.isFinite(ts) ? ts : 0 };
      if (isDel) {
        item.deleted = true;
        item.deletedAt = Number(g.deletedAt || item.updatedAt || 0);
      } else if (g.conflictDst && g.conflictDst !== dst) {
        item.conflictDst = g.conflictDst;
      }
      return item;
    };

    for (const raw of baseList || []) {
      const item = norm(raw, 0);
      if (!item) continue;
      if (!bySrc.has(item.src)) {
        bySrc.set(item.src, item);
        out.push(item);
      } else {
        const prev = bySrc.get(item.src);
        if (item.updatedAt > prev.updatedAt || (item.updatedAt === prev.updatedAt && item.deleted && !prev.deleted)) {
          prev.dst = item.dst;
          prev.updatedAt = item.updatedAt;
          if (item.deleted) {
            prev.deleted = true;
            prev.deletedAt = item.deletedAt || item.updatedAt;
            delete prev.conflictDst;
          } else {
            delete prev.deleted;
            delete prev.deletedAt;
            delete prev.conflictDst;
          }
        }
      }
    }

    let changed = false;
    let conflicts = 0;
    for (const raw of incomingList || []) {
      const inc = norm(raw, fallbackIncomingTs);
      if (!inc) continue;
      const cur = bySrc.get(inc.src);
      if (!cur) {
        bySrc.set(inc.src, inc);
        out.push(inc);
        changed = true;
        continue;
      }
      const curAt = Number(cur.updatedAt || 0);
      const incAt = Number(inc.updatedAt || 0);

      if (inc.deleted) {
        if (cur.deleted) {
          if (incAt > curAt) {
            cur.updatedAt = incAt;
            cur.deletedAt = inc.deletedAt || incAt;
            changed = true;
          }
        } else if (incAt >= curAt) {
          cur.deleted = true;
          cur.deletedAt = inc.deletedAt || incAt;
          cur.updatedAt = incAt;
          cur.dst = '';
          delete cur.conflictDst;
          changed = true;
        }
        continue;
      }

      // Incoming is active (!inc.deleted)
      if (cur.deleted) {
        if (incAt > curAt) {
          delete cur.deleted;
          delete cur.deletedAt;
          cur.dst = inc.dst;
          cur.updatedAt = incAt;
          delete cur.conflictDst;
          changed = true;
        }
        // If incAt <= curAt: tombstone wins — do NOT revive deleted glossary entry!
        continue;
      }

      if (cur.dst === inc.dst) {
        if (incAt > curAt) { cur.updatedAt = incAt; changed = true; }
        if (cur.conflictDst === inc.dst) { delete cur.conflictDst; changed = true; }
      } else {
        if (incAt > curAt) {
          cur.dst = inc.dst;
          cur.updatedAt = incAt;
          delete cur.conflictDst;
          changed = true;
        } else if (curAt === incAt && !cur.conflictDst) {
          cur.conflictDst = inc.dst;
          conflicts++;
          changed = true;
        }
      }
    }
    return { merged: out, changed, conflicts };
  }

  const GIST_PENDING_KEY = 'truyen_ai_v2_pending_gist';
  const DEVICE_ID_KEY = 'truyen_ai_v2_device_id';
  let gistPushInFlight = false;
  let gistPushQueued = false;
  let gistPushGen = 0;

  function getDeviceId() {
    try {
      let id = localStorage.getItem(DEVICE_ID_KEY);
      if (!id) {
        id = 'dev_' + uid();
        localStorage.setItem(DEVICE_ID_KEY, id);
      }
      return id;
    } catch {
      return 'dev_default';
    }
  }

  async function buildLocalGistPayload() {
    const progressEntries = {};
    for (const u of await dbGetAll('user_state')) {
      if (u.key.startsWith('read:') && isValidReadPercent(u.scrollPercent)) {
        progressEntries[u.key] = { scrollPercent: u.scrollPercent, ts: u.ts || 0 };
      } else if (u.key.startsWith('listen:') && isValidListenSeconds(u.seconds)) {
        progressEntries[u.key] = { seconds: u.seconds, ts: u.ts || 0 };
      }
    }
    try {
      const lsMap = JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}');
      for (const [k, v] of Object.entries(lsMap)) {
        if (!v || typeof v !== 'object') continue;
        if (k.startsWith('listen:')) {
          if (isValidListenSeconds(v.seconds) && (v.ts || 0) > (progressEntries[k]?.ts || 0)) {
            progressEntries[k] = { seconds: v.seconds, ts: v.ts || 0 };
          }
        } else if (k.includes(':')) {
          const fullKey = `read:${k}`;
          if (isValidReadPercent(v.scrollPercent) && (v.ts || 0) > (progressEntries[fullKey]?.ts || 0)) {
            progressEntries[fullKey] = { scrollPercent: v.scrollPercent, ts: v.ts || 0 };
          }
        }
      }
    } catch {}
    return {
      updatedAt: settings.lastProgressAt || Date.now(),
      lastNovelId: settings.lastNovelId,
      lastChapterId: settings.lastChapterId,
      lastListenNovelId: settings.lastListenNovelId,
      lastListenChapterId: settings.lastListenChapterId,
      progressEntries,
      novels: state.novels.map((n) => ({
        id: n.id,
        lastChapterId: n.lastChapterId,
        category: n.category || 'reading',
        updatedAt: n.updatedAt || 0,
        glossary: (n.glossary || []).map((g) => g.deleted
          ? { src: g.src, dst: '', deleted: true, deletedAt: Number(g.deletedAt || g.updatedAt || 0), updatedAt: Number(g.updatedAt || 0) }
          : { src: g.src, dst: g.dst, updatedAt: Number(g.updatedAt || 0) }
        )
      }))
    };
  }

  function validateGistDocSchema(doc, fname) {
    if (!isPlainObject(doc)) {
      throw new Error(`Tệp Gist "${fname}" sai cấu trúc đối tượng — dừng ghi để tránh mất dữ liệu`);
    }
    if (doc.updatedAt !== undefined && (typeof doc.updatedAt !== 'number' || !Number.isFinite(doc.updatedAt))) {
      throw new Error(`Tệp Gist "${fname}" sai kiểu trường "updatedAt" — dừng ghi để tránh mất dữ liệu`);
    }
    if (doc.progressEntries !== undefined && !isPlainObject(doc.progressEntries)) {
      throw new Error(`Tệp Gist "${fname}" sai cấu trúc trường "progressEntries" — dừng ghi để tránh mất dữ liệu`);
    }
    if (doc.listenProgress !== undefined && !isPlainObject(doc.listenProgress)) {
      throw new Error(`Tệp Gist "${fname}" sai cấu trúc trường "listenProgress" — dừng ghi để tránh mất dữ liệu`);
    }
    if (doc.bookmarks !== undefined && !Array.isArray(doc.bookmarks)) {
      throw new Error(`Tệp Gist "${fname}" sai cấu trúc trường "bookmarks" — dừng ghi để tránh mất dữ liệu`);
    }
    if (doc.glossaryByNovel !== undefined && !isPlainObject(doc.glossaryByNovel)) {
      throw new Error(`Tệp Gist "${fname}" sai cấu trúc trường "glossaryByNovel" — dừng ghi để tránh mất dữ liệu`);
    }
    if (doc.charNotesByNovel !== undefined && !isPlainObject(doc.charNotesByNovel)) {
      throw new Error(`Tệp Gist "${fname}" sai cấu trúc trường "charNotesByNovel" — dừng ghi để tránh mất dữ liệu`);
    }
    if (doc.novels !== undefined) {
      if (!Array.isArray(doc.novels)) {
        throw new Error(`Tệp Gist "${fname}" sai cấu trúc trường "novels" — dừng ghi để tránh mất dữ liệu`);
      }
      for (const rn of doc.novels) {
        if (!isPlainObject(rn)) {
          throw new Error(`Tệp Gist "${fname}" có phần tử không hợp lệ trong "novels" — dừng ghi`);
        }
        if (rn.glossary !== undefined && !Array.isArray(rn.glossary)) {
          throw new Error(`Tệp Gist "${fname}" sai cấu trúc trường "novels[].glossary" — dừng ghi`);
        }
      }
    }
  }

  async function extractGistDocsStrict(gistPayload) {
    if (!isPlainObject(gistPayload) || !Object.prototype.hasOwnProperty.call(gistPayload, 'files') || !isPlainObject(gistPayload.files)) {
      throw new Error('Phản hồi Gist thiếu trường "files" hợp lệ — dừng ghi để tránh mất dữ liệu');
    }
    const docs = [];
    for (const [fname, fobj] of Object.entries(gistPayload.files)) {
      if (fname !== 'sync_data.json' && !fname.startsWith('sync_device_')) continue;
      if (!isPlainObject(fobj)) {
        throw new Error(`Tệp Gist "${fname}" không hợp lệ — dừng đồng bộ để tránh mất dữ liệu`);
      }
      let content = fobj.content;
      if (fobj.truncated === true) {
        if (fobj.raw_url) {
          const rawRes = await fetch(fobj.raw_url, { cache: 'no-store' });
          if (!rawRes.ok) throw new Error(`Tệp Gist "${fname}" bị cắt và không tải được bản đầy đủ (HTTP ${rawRes.status})`);
          content = await rawRes.text();
        } else {
          throw new Error(`Tệp Gist "${fname}" bị cắt (truncated) — dừng ghi để tránh mất dữ liệu`);
        }
      }
      if (typeof content !== 'string' || !content.trim()) {
        throw new Error(`Tệp Gist "${fname}" thiếu nội dung — dừng ghi để tránh mất dữ liệu`);
      }
      let parsed;
      try {
        parsed = JSON.parse(content);
      } catch {
        throw new Error(`Tệp Gist "${fname}" lỗi cú pháp JSON — dừng ghi để tránh mất dữ liệu`);
      }
      validateGistDocSchema(parsed, fname);
      docs.push(parsed);
    }
    return docs;
  }

  function mergeGistPayloads(docs) {
    const merged = {
      updatedAt: 0,
      lastNovelId: null,
      lastChapterId: null,
      lastListenNovelId: null,
      lastListenChapterId: null,
      progressEntries: {},
      novels: []
    };
    const novelMap = new Map();
    let bestReadAt = -1;
    let bestListenAt = -1;

    for (const doc of docs) {
      if (!doc || typeof doc !== 'object') continue;
      const docAt = Number(doc.updatedAt || 0);
      if (docAt > merged.updatedAt) merged.updatedAt = docAt;
      if (doc.lastNovelId && doc.lastChapterId && docAt >= bestReadAt) {
        bestReadAt = docAt;
        merged.lastNovelId = doc.lastNovelId;
        merged.lastChapterId = doc.lastChapterId;
      }
      if (doc.lastListenNovelId && doc.lastListenChapterId && docAt >= bestListenAt) {
        bestListenAt = docAt;
        merged.lastListenNovelId = doc.lastListenNovelId;
        merged.lastListenChapterId = doc.lastListenChapterId;
      }

      if (doc.progressEntries && typeof doc.progressEntries === 'object') {
        for (const [k, val] of Object.entries(doc.progressEntries)) {
          if (k.startsWith('read:')) {
            const pct = typeof val === 'number' ? val : val?.scrollPercent;
            const rTs = typeof val === 'object' && val !== null ? Number(val.ts || 0) : docAt;
            if (!isValidReadPercent(pct) || !Number.isFinite(rTs) || rTs <= 0) continue;
            if (!merged.progressEntries[k] || rTs > Number(merged.progressEntries[k].ts || 0)) {
              merged.progressEntries[k] = { scrollPercent: pct, ts: rTs };
            }
          } else if (k.startsWith('listen:') && val && typeof val === 'object') {
            const rTs = Number(val.ts || 0);
            if (!isValidListenSeconds(val.seconds) || !Number.isFinite(rTs) || rTs <= 0) continue;
            if (!merged.progressEntries[k] || rTs > Number(merged.progressEntries[k].ts || 0)) {
              merged.progressEntries[k] = { seconds: val.seconds, ts: rTs };
            }
          }
        }
      }

      for (const rn of doc.novels || []) {
        if (!rn || !rn.id) continue;
        const rnAt = Number(rn.updatedAt || docAt || 0);
        const cur = novelMap.get(rn.id);
        if (!cur) {
          const { merged: initGloss } = mergeGlossaryEntries([], rn.glossary || [], 0);
          novelMap.set(rn.id, {
            id: rn.id,
            lastChapterId: rn.lastChapterId || null,
            category: rn.category || 'reading',
            updatedAt: rnAt,
            glossary: initGloss
          });
        } else {
          if (rnAt >= cur.updatedAt) {
            if (rn.lastChapterId) cur.lastChapterId = rn.lastChapterId;
            if (rn.category) cur.category = rn.category;
            cur.updatedAt = rnAt;
          }
          if (Array.isArray(rn.glossary)) {
            cur.glossary = mergeGlossaryEntries(cur.glossary, rn.glossary, 0).merged;
          }
        }
      }
    }
    merged.novels = Array.from(novelMap.values());
    return merged;
  }

  // Unique per-document-load ID (never reused from sessionStorage) so reloads and duplicated tabs
  // NEVER collide on the same Gist shard filename even if a previous keepalive PATCH arrives late.
  const TAB_SESSION_ID = uid();

  async function runSerializedGistPush(gistId, token, silent) {
    const devPrefix = `sync_device_${getDeviceId()}_`;
    const sessionFile = `${devPrefix}${TAB_SESSION_ID}.json`;
    do {
      gistPushQueued = false;
      const genAtStart = gistPushGen;
      const lsProgAtStart = (() => { try { return localStorage.getItem(PROGRESS_KEY) || ''; } catch { return ''; } })();
      const localPayload = await buildLocalGistPayload();

      const getRes = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
        cache: 'no-store'
      });
      if (!getRes.ok) throw new Error(`HTTP ${getRes.status}`);
      const gist = await getRes.json();
      // Strict check: missing files, truncated, corrupt JSON or invalid field schema aborts BEFORE PATCH!
      const remoteDocs = await extractGistDocsStrict(gist);
      const mergedPayload = mergeGistPayloads([...remoteDocs, localPayload]);

      // Write exclusively to this tab's own session shard so a late-arriving keepalive PATCH
      // from a closing tab can NEVER overwrite another tab's newer shard or a shared file.
      const patchFiles = {
        [sessionFile]: { content: JSON.stringify(mergedPayload, null, 2) }
      };

      // Optional safe GC: prune stale session shards from this same device older than 10 min (> 6 shards)
      // (10 min >> browser keepalive max window, keeping Gist tidy across reloads without racing active tabs)
      const nowMs = Date.now();
      const staleCandidates = Object.entries(gist.files || {})
        .filter(([fname]) => fname.startsWith(devPrefix) && fname !== sessionFile)
        .map(([fname, fobj]) => {
          try {
            const parsed = JSON.parse(fobj?.content || '{}');
            return { fname, updatedAt: Number(parsed.updatedAt || 0) };
          } catch {
            return { fname, updatedAt: 0 };
          }
        })
        .filter((x) => x.updatedAt > 0 && (nowMs - x.updatedAt) > 600000)
        .sort((a, b) => a.updatedAt - b.updatedAt);
      if (staleCandidates.length > 6) {
        for (const old of staleCandidates.slice(0, staleCandidates.length - 6)) {
          patchFiles[old.fname] = null;
        }
      }

      const patchRes = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
        method: 'PATCH',
        keepalive: true,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ files: patchFiles })
      });
      if (!patchRes.ok) throw new Error(`HTTP ${patchRes.status}`);
      const lsProgNow = (() => { try { return localStorage.getItem(PROGRESS_KEY) || ''; } catch { return ''; } })();
      if (genAtStart === gistPushGen && !gistPushQueued && lsProgNow === lsProgAtStart) {
        try { localStorage.removeItem(GIST_PENDING_KEY); } catch {}
      }
    } while (gistPushQueued);
    if (!silent) showToast('⬆️ Đã hợp nhất & đẩy tiến độ lên Gist!');
  }

  const GIST_LOCK_KEY = 'truyen_ai_v2_gist_lock';
  async function withGistPushLock(fn) {
    if (navigator.locks?.request) {
      return await navigator.locks.request('truyen_ai_v2_gist_push', fn);
    }
    // Fallback cross-tab lease lock with heartbeat renewal & fail-safe (never runs fn without confirmed ownership)
    const owner = `${getDeviceId()}_${uid()}`;
    const leaseMs = 4000;
    const renewMs = 1200;
    const maxWaitMs = 45000;
    const waitDeadline = Date.now() + maxWaitMs;
    let acquired = false;

    while (Date.now() < waitDeadline) {
      const now = Date.now();
      let cur = null;
      try { cur = JSON.parse(localStorage.getItem(GIST_LOCK_KEY) || 'null'); } catch {}
      if (!cur || !cur.owner || Number(cur.expiresAt || 0) <= now) {
        const nextSeq = Number(cur?.seq || 0) + 1;
        try {
          localStorage.setItem(GIST_LOCK_KEY, JSON.stringify({ owner, expiresAt: now + leaseMs, seq: nextSeq }));
        } catch {}
        await new Promise((r) => setTimeout(r, 15));
        let check = null;
        try { check = JSON.parse(localStorage.getItem(GIST_LOCK_KEY) || 'null'); } catch {}
        if (check && check.owner === owner) {
          acquired = true;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 40));
    }

    if (!acquired) {
      const err = new Error('Tab khác đang đồng bộ Gist — giữ cờ chờ để thử lại an toàn');
      err.lockBusy = true;
      throw err;
    }

    let released = false;
    let renewTimer = null;
    const releaseLock = () => {
      if (released) return;
      released = true;
      if (renewTimer) { clearTimeout(renewTimer); renewTimer = null; }
      try {
        const cur = JSON.parse(localStorage.getItem(GIST_LOCK_KEY) || 'null');
        if (cur && cur.owner === owner) localStorage.removeItem(GIST_LOCK_KEY);
      } catch {}
    };

    const scheduleRenew = () => {
      if (released) return;
      renewTimer = setTimeout(() => {
        if (released) return;
        try {
          const cur = JSON.parse(localStorage.getItem(GIST_LOCK_KEY) || 'null');
          if (cur && cur.owner === owner) {
            cur.expiresAt = Date.now() + leaseMs;
            localStorage.setItem(GIST_LOCK_KEY, JSON.stringify(cur));
          }
        } catch {}
        scheduleRenew();
      }, renewMs);
    };
    scheduleRenew();

    const stopRenewOnly = () => {
      // Do NOT delete GIST_LOCK_KEY on beforeunload/pagehide while a keepalive PATCH may still be in flight.
      // Only stop renewing the heartbeat so the short 4s lease expires naturally if the tab dies,
      // preventing another tab from overtaking a late-arriving keepalive PATCH.
      if (renewTimer) { clearTimeout(renewTimer); renewTimer = null; }
    };

    const hasWinEvents = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    if (hasWinEvents) {
      window.addEventListener('pagehide', stopRenewOnly);
      window.addEventListener('beforeunload', stopRenewOnly);
    }

    try {
      return await fn();
    } finally {
      if (hasWinEvents && typeof window.removeEventListener === 'function') {
        window.removeEventListener('pagehide', stopRenewOnly);
        window.removeEventListener('beforeunload', stopRenewOnly);
      }
      releaseLock();
    }
  }

  async function syncGistPush(silent = true) {
    const gistId = (settings.gistId || '').trim();
    const token = (settings.gistToken || '').trim();
    if (!gistId || !token) {
      if (!silent) showToast('Nhập đủ Gist ID và Token');
      return;
    }
    clearTimeout(gistPushTimer);
    gistPushGen++;
    try { localStorage.setItem(GIST_PENDING_KEY, '1'); } catch {}

    if (gistPushInFlight) {
      gistPushQueued = true;
      return;
    }
    gistPushInFlight = true;
    try {
      await withGistPushLock(() => runSerializedGistPush(gistId, token, silent));
    } catch (err) {
      try { localStorage.setItem(GIST_PENDING_KEY, '1'); } catch {}
      if (err?.lockBusy) scheduleGistPush(2500);
      if (!silent) showToast(`Lỗi đẩy Gist: ${err.message}`, 4000);
    } finally {
      gistPushInFlight = false;
    }
  }

  async function syncGistPull(silent = true) {
    const gistId = (settings.gistId || '').trim();
    const token = (settings.gistToken || '').trim();
    if (!gistId || !token) {
      if (!silent) showToast('Nhập đủ Gist ID và Token');
      return;
    }
    try {
      const res = await fetch(`https://api.github.com/gists/${encodeURIComponent(gistId)}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
        cache: 'no-store'
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const gist = await res.json();
      const remoteDocs = await extractGistDocsStrict(gist);
      if (!remoteDocs.length) return;
      const remote = mergeGistPayloads(remoteDocs);
      const remoteUpdated = Number(remote.updatedAt || 0);
      const isRemoteNewer = !silent || remoteUpdated > (settings.lastProgressAt || 0);

      if (isRemoteNewer && remote.lastNovelId && remote.lastChapterId) {
        settings.lastNovelId = remote.lastNovelId;
        settings.lastChapterId = remote.lastChapterId;
        settings.lastProgressAt = Math.max(settings.lastProgressAt || 0, remoteUpdated);
        saveSettings();
      }
      if (isRemoteNewer && remote.lastListenNovelId && remote.lastListenChapterId) {
        settings.lastListenNovelId = remote.lastListenNovelId;
        settings.lastListenChapterId = remote.lastListenChapterId;
        saveSettings();
      }
      if (remote.progressEntries) {
        let lsMap = {};
        try { lsMap = JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}'); } catch {}
        for (const [k, val] of Object.entries(remote.progressEntries)) {
          if (k.startsWith('read:')) {
            const pct = typeof val === 'number' ? val : val?.scrollPercent;
            const rTs = typeof val === 'object' && val !== null ? Number(val.ts || 0) : remoteUpdated;
            if (!isValidReadPercent(pct) || !Number.isFinite(rTs) || rTs <= 0) continue;
            const cur = await dbGet('user_state', k);
            const lsTs = Number(lsMap[k.slice(5)]?.ts || 0);
            const maxLocalTs = Math.max(Number(cur?.ts || 0), lsTs);
            if (rTs > maxLocalTs) {
              const [, nid, cid] = k.split(':');
              if (nid && cid) saveReadProgress(nid, cid, pct, true, rTs);
            }
          } else if (k.startsWith('listen:') && val && typeof val === 'object') {
            const rTs = Number(val.ts || 0);
            if (!isValidListenSeconds(val.seconds) || !Number.isFinite(rTs) || rTs <= 0) continue;
            const cur = await dbGet('user_state', k);
            const lsTs = Number(lsMap[k]?.ts || 0);
            const maxLocalTs = Math.max(Number(cur?.ts || 0), lsTs);
            if (rTs > maxLocalTs) {
              const parts = k.split(':');
              if (parts.length >= 4) saveListenPosition(parts[1], parts[2], parts.slice(3).join(':'), val.seconds, true, rTs);
            }
          }
        }
      }
      for (const rn of remote.novels || []) {
        const ln = getNovel(rn.id);
        if (!ln) continue;
        if (isRemoteNewer && rn.lastChapterId) ln.lastChapterId = rn.lastChapterId;
        if (rn.category && (isRemoteNewer || (rn.updatedAt || 0) > (ln.updatedAt || 0))) ln.category = rn.category;
        if (Array.isArray(rn.glossary)) {
          ln.glossary = mergeGlossaryEntries(ln.glossary || [], rn.glossary, 0).merged;
        }
        await dbSaveNovel(ln);
      }
      state.novels = (await dbGetAll('novels')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      renderLibrary();
      if (!silent) showToast('⬇️ Đã kéo tiến độ từ Gist!');
      if (localStorage.getItem(GIST_PENDING_KEY) === '1') {
        syncGistPush(true);
      }
    } catch (err) {
      if (!silent) showToast(`Lỗi tải Gist: ${err.message}`, 4000);
    }
  }

  // =========================================================================
  // 4. EPUB PARSER (WITH COVER EXTRACTION + TABLE BOXES + IMAGES)
  // =========================================================================
  async function unzipEntries(arrayBuffer) {
    const view = new DataView(arrayBuffer);
    const bytes = new Uint8Array(arrayBuffer);
    let eocdPos = -1;
    const minPos = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= minPos; i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocdPos = i; break; }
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
      if (entry.method === 0) return slice;
      if (entry.method === 8) {
        const ds = new DecompressionStream('deflate-raw');
        const stream = new Blob([slice]).stream().pipeThrough(ds);
        return new Uint8Array(await new Response(stream).arrayBuffer());
      }
      throw new Error(`Không hỗ trợ nén (${entry.method})`);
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

  function blobToDataUrl(blob) {
    return new Promise((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.readAsDataURL(blob);
    });
  }

  async function parseEpubFile(file) {
    const buf = await file.arrayBuffer();
    const zip = await unzipEntries(buf);
    const parser = new DOMParser();

    let bookTitle = file.name.replace(/\.epub$/i, '');
    let spinePaths = [];
    let coverPath = '';

    const containerXml = await zip.readText('META-INF/container.xml');
    if (containerXml) {
      const cDoc = parser.parseFromString(containerXml, 'application/xml');
      const opfPath = cDoc.querySelector('rootfile')?.getAttribute('full-path');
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
            const props = item.getAttribute('properties') || '';
            if (id && href) {
              const norm = normalizeZipPath(opfDir, href);
              manifest.set(id, norm);
              if (!coverPath && (props.includes('cover-image') || /cover/i.test(id)) && /\.(jpg|jpeg|png|webp)$/i.test(norm)) {
                coverPath = norm;
              }
            }
          });
          opfDoc.querySelectorAll('spine > itemref').forEach((ref) => {
            const target = manifest.get(ref.getAttribute('idref'));
            if (target) spinePaths.push(target);
          });
        }
      }
    }

    if (!coverPath) {
      coverPath = zip.names.find((n) => /cover.*\.(jpg|jpeg|png|webp)$/i.test(n)) || '';
    }
    let coverDataUrl = '';
    if (coverPath) {
      const cBytes = await zip.readBytes(coverPath);
      if (cBytes?.length) {
        const ext = coverPath.split('.').pop().toLowerCase();
        const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
        const coverFile = new Blob([cBytes], {type:mime});
        try { coverDataUrl = await compressPhoto(coverFile,1080); }
        catch { coverDataUrl = await blobToDataUrl(coverFile); }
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
      for (const imgEl of Array.from(doc.querySelectorAll('img, image'))) {
        const src = imgEl.getAttribute('src') || imgEl.getAttribute('xlink:href') || imgEl.getAttribute('href');
        if (!src) continue;
        const zipImgPath = normalizeZipPath(baseDir, src);
        let mediaKey = imgCache.get(zipImgPath);
        if (!mediaKey) {
          const imgBytes = await zip.readBytes(zipImgPath);
          if (imgBytes?.length) {
            mediaKey = `${epubId}:${zipImgPath}`;
            const ext = zipImgPath.split('.').pop().toLowerCase();
            const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg';
            await dbPut('epub_images', { key: mediaKey, blob: new Blob([imgBytes], { type: mime }) });
            imgCache.set(zipImgPath, mediaKey);
          }
        }
        if (mediaKey) imgEl.replaceWith(doc.createTextNode(`\n[[IMG:${mediaKey}]]\n`));
      }

      const headingEl = doc.querySelector('h1, h2, h3');
      const heading = headingEl ? headingEl.textContent.trim() : '';
      const target = doc.body || doc.documentElement;
      target.querySelectorAll('table').forEach((tbl) => {
        const rows = Array.from(tbl.querySelectorAll('tr, p')).map((el) => el.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean);
        const uniq = [];
        for (const r of rows) if (!uniq.includes(r)) uniq.push(r);
        if (uniq.length) tbl.replaceWith(doc.createTextNode('\n\n' + uniq.map((l) => `> ${l}`).join('\n') + '\n\n'));
      });
      target.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
      target.querySelectorAll('p, div, h1, h2, h3, li').forEach((el) => el.append('\n'));

      let body = (target.textContent || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
      if (body.length < 250 && !body.includes('[[IMG:')) continue;
      const chapTitle = heading || `Chương ${idx}`;
      const lower = chapTitle.toLowerCase();
      if (['table of contents', 'contents', 'mục lục', 'cover', bookTitle.toLowerCase()].includes(lower)) continue;
      if (body.startsWith(chapTitle)) body = body.slice(chapTitle.length).trim();
      chapters.push({ title: chapTitle, raw: body });
      idx++;
    }

    return { title: bookTitle, cover: coverDataUrl, chapters };
  }

  function splitChapters(rawText, fallbackTitle) {
    const text = rawText.replace(/\r\n/g, '\n').trim();
    if (!text) return [];
    const regex = /^[ \t]*(?:(?:Quyển|Q\.?)\s*\d+\s*[-–—:.]?\s*)?(?:Chương|Hồi|Tiết|Chapter|Ch\.?)\s*\d+[^\n]*|^[ \t]*第\s*[0-9零一二三四五六七八九十百千]+\s*[章节回][^\n]*/gim;
    const matches = [];
    let m;
    while ((m = regex.exec(text)) !== null) {
      const h = m[0].trim();
      if ((m.index === 0 || text[m.index - 1] === '\n') && h.length <= 120) matches.push({ index: m.index, title: h });
    }
    if (matches.length === 0) return [{ title: fallbackTitle || '', raw: text }];
    const out = [];
    for (let i = 0; i < matches.length; i++) {
      const start = matches[i].index;
      const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
      const chunk = text.slice(start, end).trim();
      const nl = chunk.indexOf('\n');
      out.push({ title: matches[i].title, raw: nl !== -1 ? chunk.slice(nl + 1).trim() : chunk });
    }
    return out;
  }

  // =========================================================================
  // 5. GEMINI TEXT TRANSLATION (EXPLICIT USER ACTION + 401/403 PAUSE)
  // =========================================================================
  function buildSystemPrompt(novel) {
    const genreRule = GENRE_PROMPTS[novel.genre] || GENRE_PROMPTS['tien-hiep'];
    const dedupGloss = mergeGlossaryEntries(novel.glossary || [], [], 0).merged.filter((g) => !g.deleted && g.dst);
    const gBlock = dedupGloss.length
      ? `\n\nBẮT BUỘC tuân thủ từ điển tên riêng sau:\n${dedupGloss.map((g) => `- "${g.src}" => "${g.dst}"`).join('\n')}`
      : '';
    return `Bạn là biên tập viên tiểu thuyết mạng chuyên nghiệp.\nNhiệm vụ: Dịch / biên tập đoạn truyện dưới đây sang tiếng Việt mượt mà, tự nhiên, giữ nguyên tình tiết, không tóm tắt.\n1. ${genreRule}\n2. Chia đoạn rõ ràng.\n3. Chỉ trả về nội dung truyện.${gBlock}`;
  }

  async function callGeminiText(sysPrompt, userText) {
    if (!settings.apiKey) throw new Error('Chưa có Gemini API Key trong Cài đặt.');
    const model = settings.model || 'gemini-3.5-flash-lite';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(settings.apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: sysPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userText }] }],
        generationConfig: { temperature: 0.35 }
      })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data?.error?.message || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const cand = data?.candidates?.[0];
    const finishReason = cand?.finishReason;
    if (finishReason && finishReason !== 'STOP') {
      throw new Error(`Gemini dừng giữa chừng (${finishReason}) — đã hủy để bảo vệ bản dịch cũ.`);
    }
    const out = cand?.content?.parts?.[0]?.text;
    if (!out) throw new Error('Gemini không trả về văn bản.');
    return out.trim();
  }

  async function translateChapter(novel, chapter) {
    const sysPrompt = buildSystemPrompt(novel);
    const chapters = novel.chapters || [];
    const idx = chapters.findIndex((c) => c.id === chapter.id);
    let contextPrefix = '';
    if (idx > 0) {
      const prev = chapters[idx - 1];
      const tail = (prev?.translated || prev?.raw || '').trim().slice(-500).trim();
      if (tail) contextPrefix = `[Ngữ cảnh cuối chương trước — KHÔNG dịch lại]:\n${tail}\n\n[Nội dung cần dịch]:\n`;
    }

    const paras = chapter.raw.split(/\n+/);
    const chunks = [];
    let cur = '';
    for (const p of paras) {
      if (cur.length + p.length + 1 > 25000 && cur) { chunks.push(cur.trim()); cur = p; }
      else cur += (cur ? '\n' : '') + p;
    }
    if (cur.trim()) chunks.push(cur.trim());

    const parts = [];
    for (let i = 0; i < chunks.length; i++) {
      parts.push(await callGeminiText(sysPrompt, i === 0 && contextPrefix ? `${contextPrefix}${chunks[i]}` : chunks[i]));
    }
    let full = parts.join('\n\n').trim();
    const lines = full.split('\n');
    let nextTitle = chapter.title;
    let nextBody = full;
    if (lines.length) {
      const first = lines[0].replace(/^[#*\s]+|[*\s]+$/g, '').trim();
      if (/^(?:Chương|Hồi|Chapter)\s*\d+/i.test(first) && first.length <= 120) {
        nextTitle = first;
        nextBody = lines.slice(1).join('\n').trimStart();
      }
    }
    const rawLen = (chapter.raw || '').trim().length;
    if (!nextBody || (rawLen > 200 && nextBody.length < rawLen * 0.25)) {
      throw new Error('Bản dịch trả về rỗng hoặc bị cắt ngang — giữ nguyên bản dịch cũ.');
    }
    chapter.title = nextTitle;
    chapter.translated = nextBody;
    chapter.translatedAt = Date.now();
    chapter.localEdited = true;
    await dbSaveNovel(novel);
  }

  async function maybePreTranslateNextChapter() {
    if (!settings.preTranslateNext || !settings.apiKey || state.batchRunning || state.preTranslateBlocked) return;
    if (!$('view-reader').classList.contains('active')) return;
    const novel = getNovel(state.currentNovelId);
    if (!novel) return;
    const idx = novel.chapters.findIndex((c) => c.id === state.currentChapterId);
    if (idx < 0 || idx >= novel.chapters.length - 1) return;
    const nextChap = novel.chapters[idx + 1];
    if (!nextChap || nextChap.translated || state.preTranslatingId === nextChap.id) return;

    state.preTranslatingId = nextChap.id;
    try {
      await translateChapter(novel, nextChap);
      showToast(`⚡ Đã dịch sẵn chương sau: ${nextChap.title}`, 2200);
    } catch (err) {
      if (err?.status === 401 || err?.status === 403) {
        state.preTranslateBlocked = true;
        showToast('Dịch ngầm tạm dừng (lỗi khóa API 401/403)', 3500);
      }
    } finally {
      if (state.preTranslatingId === nextChap.id) state.preTranslatingId = null;
    }
  }

  // =========================================================================
  // 6. PERSISTENT MINI-PLAYER (ĐIỀM ĐẠM + OPTIONAL GEMINI WITH CAP)
  // =========================================================================
  function getTodayKey() {
    return new Date().toISOString().slice(0, 10);
  }

  function checkAndConsumeGeminiTTSQuota() {
    const today = getTodayKey();
    if (settings.geminiTtsDate !== today) {
      settings.geminiTtsDate = today;
      settings.geminiTtsCount = 0;
    }
    const limit = Number(settings.geminiTtsDailyLimit ?? 0);
    if (limit <= 0) {
      throw new Error('Giới hạn Gemini TTS đang đặt là 0 lượt/ngày (chỉ phát đoạn đã lưu).');
    }
    if (settings.geminiTtsCount >= limit) {
      throw new Error(`Đã đạt giới hạn ${limit} lượt Gemini TTS hôm nay.`);
    }
    settings.geminiTtsCount++;
    saveSettings();
  }

  function setPlayerStatus(text, isReady = false) {
    const el = $('mp-status-text');
    el.textContent = text;
    el.classList.toggle('is-ready', Boolean(isReady));
  }

  function updateMediaSession(isPlaying) {
    if (!('mediaSession' in navigator)) return;
    const novel = getNovel(state.player.novelId);
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: state.player.chapterTitle || 'Truyện AI',
        artist: novel ? novel.title : 'Điềm Đạm · Nam ấm'
      });
      navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
      navigator.mediaSession.setActionHandler('play', () => { stopLocalPreview(); state.player.track?.play(); });
      navigator.mediaSession.setActionHandler('pause', () => state.player.track?.pause());
      navigator.mediaSession.setActionHandler('seekbackward', () => state.player.track?.seek((state.player.audio.currentTime || 0) - 15));
      navigator.mediaSession.setActionHandler('seekforward', () => state.player.track?.seek((state.player.audio.currentTime || 0) + 15));
      navigator.mediaSession.setActionHandler('previoustrack', () => switchPlayerChapter(-1));
      navigator.mediaSession.setActionHandler('nexttrack', () => switchPlayerChapter(1));
    } catch {}
  }

  let preGenToken = 0;
  let preGenActive = false;
  let userManualScrollAt = 0;

  function cancelPreGenAudio() {
    preGenToken++;
    preGenActive = false;
  }

  const VOICE_CHUNK_CONFIG = {
    'diem-dam': { maxChars: 340, firstMaxChars: 140 },
    gemini: { maxChars: 2200, firstMaxChars: 2200 }
  };

  async function resolveChunksForVoice(nodes, voice) {
    if (voice === 'diem-dam') {
      const cfg = VOICE_CHUNK_CONFIG['diem-dam'];
      return Speech.group(nodes, cfg.maxChars, cfg.firstMaxChars);
    }
    // For Gemini voices: default to legacy (2200/2200) to preserve all existing cached audio,
    // and also recognize chapters cached with Round 15's (2200/140) split so zero paid calls are wasted.
    const legacyChunks = Speech.group(nodes, VOICE_CHUNK_CONFIG.gemini.maxChars, VOICE_CHUNK_CONFIG.gemini.firstMaxChars);
    if (!voice.startsWith('ai:') || !legacyChunks.length) return legacyChunks;
    const countUncached = async (list) => {
      let miss = 0;
      for (const seg of list) {
        const k = `${voice}:${Speech.fingerprint(seg.text)}`;
        if (!(await dbGet('tts_audio', k))) miss++;
      }
      return miss;
    };
    const legacyMiss = await countUncached(legacyChunks);
    if (legacyMiss === 0) return legacyChunks;
    const r15Chunks = Speech.group(nodes, 2200, 140);
    const r15Miss = await countUncached(r15Chunks);
    return r15Miss < legacyMiss ? r15Chunks : legacyChunks;
  }

  async function maybePreGenerateNextAudio(novelId, chapterId, voice) {
    if (!settings.preGenerateNext || voice !== 'diem-dam' || preGenActive || state.sleepTimer.mode === 'chapter') return;
    const novel = getNovel(novelId);
    if (!novel) return;
    const idx = novel.chapters.findIndex((c) => c.id === chapterId);
    if (idx < 0 || idx >= novel.chapters.length - 1) return;
    const nextChap = novel.chapters[idx + 1];
    const rawBody = nextChap?.translated || nextChap?.raw || '';
    if (!rawBody.trim()) return;
    const tempWrap = document.createElement('div');
    tempWrap.innerHTML = renderFormattedParagraphs(rawBody.split(/\n+/).map((p) => p.trim()).filter(Boolean));
    const chunks = await resolveChunksForVoice(Array.from(tempWrap.querySelectorAll('p, .quote-line')), voice);
    if (!chunks.length) return;
    const myToken = ++preGenToken;
    preGenActive = true;
    // Reuse the single warm LocalVoice worker (never spawns a 2nd ONNX worker!)
    const worker = Speech.acquireLocalVoice(() => {});
    try {
      for (const seg of chunks) {
        if (preGenToken !== myToken || !settings.preGenerateNext) break;
        const k = `${voice}:${Speech.fingerprint(seg.text)}`;
        if (await dbGet('tts_audio', k)) continue;
        if (preGenToken !== myToken || !settings.preGenerateNext) break;
        const data = await worker.read(seg.text, () => {});
        if (preGenToken !== myToken) break;
        await dbPut('tts_audio', { key: k, body: data.body, rate: data.rate, size: data.body?.size || 0, ts: Date.now() });
      }
      await pruneAudioCache(false);
    } catch {} finally {
      if (preGenToken === myToken) preGenActive = false;
    }
  }

  let localPreview = null;
  let previewGeneration = 0;
  let previewVoice = null;
  let previewUtterance = null;
  function stopLocalPreview() {
    ++previewGeneration;
    if (previewVoice) {
      previewVoice.cancel();
      previewVoice = null;
    }
    if (previewUtterance) {
      previewUtterance = null;
      window.speechSynthesis?.cancel();
    }
    const old = localPreview;
    localPreview = null;
    if (!old) return;
    old.audio.onended = old.audio.onerror = null;
    old.audio.pause();
    URL.revokeObjectURL(old.url);
  }

  function stopAndDisposePlayer(hideBar = true) {
    stopLocalPreview();
    cancelPreGenAudio();
    if (state.player.track) {
      if (state.player.novelId && state.player.chapterId && !state.player.track.isSystem && state.player.track.shown > 0 && !state.player.track.startOffsetActive) {
        saveListenPosition(state.player.novelId, state.player.chapterId, state.player.voice, state.player.audio?.currentTime || 0, true);
      }
      state.player.track.close();
      state.player.track = null;
    }
    clearTTSHighlight();
    $('mp-btn-stop-build').classList.add('hidden');
    $('mp-btn-playpause').textContent = '▶ Nghe';
    $('mp-metrics-text').textContent = '';
    if (!state.autoScroll.active) releaseWakeLock();
    if (hideBar) {
      $('mini-player').classList.add('hidden');
      Speech.disposeLocalVoice();
    } else if (state.player.voice === 'diem-dam' || settings.ttsVoice === 'diem-dam') {
      // Preempt any lingering sample or pre-gen job so new chapter playback always takes priority
      Speech.acquireLocalVoice().cancel();
    }
  }

  function createSystemVoiceTrack(nodes, startIdx, novelId, chapterId, isSameInReader, onDone) {
    let idx = Math.max(0, Math.min(startIdx, nodes.length - 1));
    let stopped = false;
    let paused = false;
    let token = 0;

    const pickViVoice = () => {
      const voices = window.speechSynthesis?.getVoices?.() || [];
      return voices.find((v) => /vi[-_]?vn/i.test(v.lang)) || voices.find((v) => /^vi/i.test(v.lang)) || null;
    };

    const speakCurrent = () => {
      if (stopped || paused) return;
      if (!('speechSynthesis' in window)) {
        setPlayerStatus('Trình duyệt không hỗ trợ giọng máy', false);
        return;
      }
      if (idx >= nodes.length) {
        onDone();
        return;
      }
      const node = nodes[idx];
      const text = Speech.clean(node?.textContent || '');
      if (!text) {
        idx++;
        speakCurrent();
        return;
      }
      if (isSameInReader && node) {
        clearTTSHighlight();
        node.classList.add('tts-active');
        if (Date.now() - userManualScrollAt > 4000) {
          node.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      }
      saveListenPosition(novelId, chapterId, 'system', idx);
      setPlayerStatus(`🔊 Giọng máy • đoạn ${idx + 1}/${nodes.length}`, true);
      $('mp-btn-playpause').textContent = '⏸ Dừng';

      const myToken = ++token;
      window.speechSynthesis.cancel();
      const utt = new SpeechSynthesisUtterance(text);
      const viVoice = pickViVoice();
      if (viVoice) utt.voice = viVoice;
      utt.lang = viVoice?.lang || 'vi-VN';
      utt.rate = settings.ttsRate || 1.0;
      utt.onend = () => {
        if (stopped || paused || myToken !== token) return;
        idx++;
        speakCurrent();
      };
      utt.onerror = () => {
        if (stopped || paused || myToken !== token) return;
        idx++;
        speakCurrent();
      };
      window.speechSynthesis.speak(utt);
    };

    return {
      isSystem: true,
      get paused() { return paused; },
      needsTap: false,
      play() {
        paused = false;
        requestWakeLock();
        speakCurrent();
      },
      pause() {
        paused = true;
        token++;
        window.speechSynthesis?.cancel();
        $('mp-btn-playpause').textContent = '▶ Nghe';
        setPlayerStatus('Đã tạm dừng giọng máy', false);
        if (!state.autoScroll.active) releaseWakeLock();
      },
      step(delta) {
        idx = Math.max(0, Math.min(nodes.length - 1, idx + delta));
        if (!paused) speakCurrent();
      },
      seek() {},
      close() {
        stopped = true;
        token++;
        window.speechSynthesis?.cancel();
      }
    };
  }

  async function startListening(novelId, chapterId, startParaIdx = null) {
    const novel = getNovel(novelId);
    const chap = getChapter(novel, chapterId);
    if (!novel || !chap) return;

    // Cancel any existing worker/track first so old audio never overlaps!
    stopAndDisposePlayer(false);

    const voice = settings.ttsVoice || 'system';
    const rawBody = chap.translated || chap.raw || '';
    const tempWrap = document.createElement('div');
    const paras = rawBody.split(/\n+/).map((p) => p.trim()).filter(Boolean);
    tempWrap.innerHTML = renderFormattedParagraphs(paras);

    // If we're currently viewing this exact chapter in Reader, use live DOM nodes for highlight/scroll
    const isSameInReader = $('view-reader').classList.contains('active') &&
      state.currentNovelId === novelId &&
      state.currentChapterId === chapterId;

    const nodes = isSameInReader
      ? Array.from(document.querySelectorAll('#reader-body p, #reader-body .quote-line'))
      : Array.from(tempWrap.querySelectorAll('p, .quote-line'));

    const chunks = await resolveChunksForVoice(nodes, voice);
    if (chunks.length === 0) {
      showToast('Chương không có nội dung chữ để đọc.');
      return;
    }

    // If Gemini secondary voice is selected, check daily cap & confirm before creating uncached chapter
    if (voice.startsWith('ai:')) {
      const limit = Number(settings.geminiTtsDailyLimit ?? 0);
      let uncachedCount = 0;
      for (const seg of chunks) {
        const k = `${voice}:${Speech.fingerprint(seg.text)}`;
        if (!(await dbGet('tts_audio', k))) uncachedCount++;
      }
      if (uncachedCount > 0) {
        if (limit <= 0) {
          showToast('Đang khóa tạo giọng Gemini (giới hạn = 0). Chỉ phát đoạn đã lưu hoặc dùng Điềm Đạm.', 4000);
          return;
        }
        const ok = confirm(`Giọng Gemini sẽ dùng tối đa ~${uncachedCount} lượt API cho phần chưa lưu của chương này (hạn mức ngày: ${limit}). Tiếp tục?`);
        if (!ok) return;
      }
    }

    settings.lastListenNovelId = novelId;
    settings.lastListenChapterId = chapterId;
    saveSettings();

    state.player.novelId = novelId;
    state.player.chapterId = chapterId;
    state.player.chapterTitle = chap.title;
    state.player.voice = voice;
    state.player.nodes = nodes;
    state.player.activeNode = -1;
    state.player.ready = false;

    $('mini-player').classList.remove('hidden');
    $('mp-chapter-title').textContent = `${chap.title}`;
    $('mp-voice-select').value = voice;
    $('mp-rate').value = settings.ttsRate;
    $('mp-rate-val').textContent = `${settings.ttsRate}×`;

    if (voice === 'system') {
      $('mp-btn-stop-build').classList.add('hidden');
      $('mp-metrics-text').textContent = 'Giọng máy miễn phí • Không tải model, mát máy';
      const savedIdx = startParaIdx !== null ? startParaIdx : await getListenPosition(novelId, chapterId, 'system');
      const sysTrack = createSystemVoiceTrack(nodes, Math.floor(savedIdx || 0), novelId, chapterId, isSameInReader, () => {
        if (state.sleepTimer.mode === 'chapter') {
          stopAndDisposePlayer(false);
          clearSleepTimer();
          showToast('⏰ Hết chương — đã tự dừng theo hẹn giờ');
          return;
        }
        const cIdx = novel.chapters.findIndex((c) => c.id === chapterId);
        if (settings.autoNext && cIdx >= 0 && cIdx < novel.chapters.length - 1) {
          switchPlayerChapter(1);
        } else {
          setPlayerStatus('Đã phát hết chương', true);
          $('mp-btn-playpause').textContent = '▶ Nghe lại';
        }
      });
      state.player.track = sysTrack;
      sysTrack.play();
      return;
    }

    $('mp-btn-stop-build').classList.remove('hidden');
    setPlayerStatus('Đang chuẩn bị âm thanh…', false);

    // Keep screen awake ONLY while synthesizing, release once ready!
    requestWakeLock();

    const savedSec = startParaIdx !== null ? 0 : await getListenPosition(novelId, chapterId, voice);
    const track = new Speech.Track(state.player.audio, chunks, {
      voice,
      seconds: savedSec,
      rate: () => settings.ttsRate || 1.0,
      get: (key) => dbGet('tts_audio', key),
      store: async (key, data) => {
        const size = data.body?.size || 0;
        await dbPut('tts_audio', { key, body: data.body, rate: data.rate, size, ts: Date.now() });
      },
      request: async (text, signal) => {
        checkAndConsumeGeminiTTSQuota();
        return Speech.geminiTTS(text, voice.replace(/^ai:/, ''), settings.apiKey, signal);
      },
      status: (msg) => setPlayerStatus(msg, false),
      playing: (isPlaying) => {
        $('mp-btn-playpause').textContent = isPlaying ? '⏸ Dừng' : (track.needsTap ? '▶ Tiếp tục' : '▶ Nghe');
        if (isPlaying && track.ready) setPlayerStatus('✅ Sẵn sàng • Có thể thử khóa màn hình', true);
        updateMediaSession(isPlaying);
        if (!isPlaying && track.shown > 0 && !track.startOffsetActive) {
          saveListenPosition(novelId, chapterId, voice, state.player.audio?.currentTime || 0, true);
        }
      },
      progress: (t) => {
        if (!t.ready) {
          setPlayerStatus(`Đang tạo ${t.next}/${t.group.length} đoạn…`, false);
        }
      },
      ready: (t) => {
        state.player.ready = true;
        $('mp-btn-stop-build').classList.add('hidden');
        if (!state.autoScroll.active) releaseWakeLock(); // Do not keep screen on once audio is ready!
        const sec = ((performance.now() - t.buildStartMs) / 1000).toFixed(1);
        const mb = ((t.file?.size || 0) / (1024 * 1024)).toFixed(2);
        const ramInfo = navigator.deviceMemory ? ` • RAM thiết bị ~${navigator.deviceMemory} GB` : '';
        $('mp-metrics-text').textContent = `Tạo xong trong ${sec}s • WAV ${mb} MB${ramInfo}`;
        setPlayerStatus('✅ Sẵn sàng • Có thể thử khóa màn hình', true);
        pruneAudioCache(false);
        maybePreGenerateNextAudio(novelId, chapterId, voice);
      },
      tick: (cur) => {
        if (!cur) return;
        if (track.shown > 0 && !track.startOffsetActive) {
          saveListenPosition(novelId, chapterId, voice, cur.clock);
        }
        if (isSameInReader && state.player.activeNode !== cur.node) {
          state.player.activeNode = cur.node;
          const node = state.player.nodes[cur.node];
          if (node) {
            clearTTSHighlight();
            node.classList.add('tts-active');
            if (Date.now() - userManualScrollAt > 4000) {
              node.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
          }
        }
      },
      done: () => {
        if (state.sleepTimer.mode === 'chapter') {
          stopAndDisposePlayer(false);
          clearSleepTimer();
          showToast('⏰ Hết chương — đã tự dừng theo hẹn giờ');
          return;
        }
        const idx = novel.chapters.findIndex((c) => c.id === chapterId);
        if (settings.autoNext && idx >= 0 && idx < novel.chapters.length - 1) {
          switchPlayerChapter(1);
        } else {
          setPlayerStatus('Đã phát hết chương', true);
          $('mp-btn-playpause').textContent = '▶ Nghe lại';
        }
      },
      error: (err) => {
        $('mp-btn-stop-build').classList.add('hidden');
        if (!state.autoScroll.active) releaseWakeLock();
        setPlayerStatus(`Lỗi: ${err.message}`, false);
        showToast(err.message, 4000);
      }
    });

    state.player.track = track;
    if (startParaIdx !== null) {
      const targetChunkIdx = chunks.findIndex((c) => c.offsets?.some((o) => o.node === startParaIdx));
      if (targetChunkIdx > 0) {
        track.next = targetChunkIdx;
        track.startOffsetActive = true;
      }
    }
    track.build();
  }

  function switchPlayerChapter(delta) {
    const novel = getNovel(state.player.novelId);
    if (!novel) return;
    const idx = novel.chapters.findIndex((c) => c.id === state.player.chapterId);
    const nextIdx = idx + delta;
    if (nextIdx >= 0 && nextIdx < novel.chapters.length) {
      const nextChap = novel.chapters[nextIdx];
      if ($('view-reader').classList.contains('active') && state.currentNovelId === novel.id) {
        openReader(novel.id, nextChap.id, { startFromTop: true });
      }
      startListening(novel.id, nextChap.id);
    }
  }

  // =========================================================================
  // 7. BOOKSHELF, DETAIL, BOOKMARKS, SEARCH, TRASH, READER RENDER
  // =========================================================================
  function renderLibrary() {
    $('api-warning').classList.toggle('hidden', Boolean(settings.apiKey) || Boolean(settings.dismissApiWarning));

    const lastNovel = getNovel(settings.lastNovelId);
    const lastChap = lastNovel ? getChapter(lastNovel, settings.lastChapterId) : null;
    if (lastNovel && lastChap) {
      $('resume-banner').classList.remove('hidden');
      $('resume-novel-title').textContent = lastNovel.title;
      $('resume-chapter-title').textContent = lastChap.title;
    } else {
      $('resume-banner').classList.add('hidden');
    }

    const filtered = state.novels.filter((n) => state.shelfFilter === 'all' || (n.category || 'reading') === state.shelfFilter);
    $('novel-count').textContent = filtered.length;
    const listEl = $('novel-list');
    listEl.innerHTML = '';

    if (filtered.length === 0) {
      $('empty-library').classList.remove('hidden');
      return;
    }
    $('empty-library').classList.add('hidden');

    for (const novel of filtered) {
      const chaps = novel.chapters || [];
      const total = chaps.length;
      const transCount = chaps.filter((c) => Boolean(c.translated)).length;
      const rIdx = novel.lastChapterId ? chaps.findIndex((c) => c.id === novel.lastChapterId) : -1;
      const rChap = rIdx >= 0 ? chaps[rIdx] : null;
      const pct = total > 0 && rIdx >= 0 ? Math.round(((rIdx + 1) / total) * 100) : 0;

      const card = document.createElement('div');
      card.className = 'novel-card';
      const coverHtml = photoSrc(novel.cover)
        ? `<img class="novel-cover" loading="lazy" referrerpolicy="no-referrer" src="${escapeHtml(novel.cover)}" alt="Bìa" />`
        : `<div class="novel-cover">${escapeHtml((novel.title || 'T')[0].toUpperCase())}</div>`;

      card.innerHTML = `
        ${coverHtml}
        <div style="min-width:0; flex:1;">
          <div class="novel-card-title truncate">${escapeHtml(novel.title)}</div>
          <div class="novel-card-meta">
            ${total} chương • Dịch ${transCount}/${total}
            ${rChap ? ` • <b>${escapeHtml(rChap.title)}</b> (${pct}%)` : ''}
          </div>
          ${pct > 0 ? `<div class="novel-progress-track"><div class="novel-progress-fill" style="width:${pct}%"></div></div>` : ''}
        </div>
        <span class="muted">›</span>
      `;
      card.addEventListener('click', () => openNovelDetail(novel.id));
      listEl.appendChild(card);
    }
  }

  function openNovelDetail(novelId) {
    state.currentNovelId = novelId;
    const novel = getNovel(novelId);
    if (!novel) return;
    $('novel-detail-title').textContent = novel.title;
    $('cast-search').value = '';
    drawCover(novel);
    drawCast(novel);
    renderChaptersTab(novel);
    renderBookmarksTab(novel);
    renderGlossaryTab(novel);
    switchView('view-novel');
  }

  async function renderChaptersTab(novel) {
    sortChaptersInPlace(novel.chapters);
    const chapters = novel.chapters || [];
    const query = ($('chapter-search')?.value || '').trim().toLowerCase();
    $('chapter-count').textContent = chapters.length;
    $('btn-sort-chapters').textContent = state.chapterSortDesc ? '↕️ Mới nhất' : '↕️ Tăng dần';
    $('btn-novel-continue').classList.toggle('hidden', !getChapter(novel, novel.lastChapterId));

    const listEl = $('chapter-list');
    listEl.innerHTML = '';
    if (chapters.length === 0) { $('empty-chapters').classList.remove('hidden'); return; }
    $('empty-chapters').classList.add('hidden');

    const indexed = chapters.map((chap, idx) => ({ chap, idx }));
    if (state.chapterSortDesc) indexed.reverse();

    for (const { chap, idx } of indexed) {
      if (query && !chap.title.toLowerCase().includes(query) && !String(idx + 1).includes(query)) continue;
      const isCur = novel.lastChapterId === chap.id;
      const pct = Math.round((await getReadProgress(novel.id, chap.id)) * 100);
      const item = document.createElement('div');
      item.className = `chapter-item ${isCur ? 'is-current' : ''}`;
      item.innerHTML = `
        <div class="chapter-title">${idx + 1}. ${escapeHtml(chap.title)}</div>
        <div class="chapter-meta-row">
          <div class="chapter-badges">
            ${isCur ? `<span class="badge badge-reading">Đang đọc ${pct}%</span>` : ''}
            ${chap.translated ? '<span class="badge badge-translated">Đã dịch</span>' : '<span class="badge badge-raw">Gốc</span>'}
          </div>
          <button class="icon-btn chapter-del-btn" title="Chuyển vào thùng rác">🗑️</button>
        </div>
      `;
      item.addEventListener('click', (e) => {
        if (e.target.closest('.chapter-del-btn')) return;
        openReader(novel.id, chap.id);
      });
      item.querySelector('.chapter-del-btn').addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm(`Chuyển "${chap.title}" vào thùng rác?`)) return;
        const removed = novel.chapters.splice(idx, 1)[0];
        await dbPut('trash', { id: uid(), type: 'chapter', novelId: novel.id, title: `${novel.title} — ${removed.title}`, payload: removed, deletedAt: Date.now() });
        state.trash = await dbGetAll('trash');
        await dbSaveNovel(novel);
        renderChaptersTab(novel);
        showToast('Đã chuyển vào Thùng rác');
      });
      listEl.appendChild(item);
    }
  }

  function renderBookmarksTab(novel) {
    const list = state.bookmarks.filter((b) => b.novelId === novel.id).sort((a, b) => b.createdAt - a.createdAt);
    $('bookmark-count').textContent = list.length;
    const el = $('bookmark-list');
    el.innerHTML = '';
    $('empty-bookmarks').classList.toggle('hidden', list.length > 0);

    for (const bm of list) {
      const item = document.createElement('div');
      item.className = 'chapter-item';
      item.innerHTML = `
        <div class="chapter-title">${escapeHtml(bm.chapterTitle)}</div>
        <div class="muted small">"${escapeHtml(bm.snippet)}"</div>
        ${bm.note ? `<div class="small" style="color:var(--accent);">📝 ${escapeHtml(bm.note)}</div>` : ''}
        <div class="chapter-meta-row">
          <span class="muted small">${new Date(bm.createdAt).toLocaleDateString('vi-VN')}</span>
          <button class="icon-btn" title="Xóa">🗑️</button>
        </div>
      `;
      item.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        openReader(novel.id, bm.chapterId, { jumpParaIdx: bm.paraIdx });
      });
      item.querySelector('button').addEventListener('click', async (e) => {
        e.stopPropagation();
        await dbDelete('bookmarks', bm.id);
        state.bookmarks = await dbGetAll('bookmarks');
        renderBookmarksTab(novel);
      });
      el.appendChild(item);
    }
  }

  function renderGlossaryTab(novel) {
    const glossary = (novel.glossary || []).filter((g) => !g.deleted && g.dst);
    $('glossary-count').textContent = glossary.length;
    const listEl = $('glossary-list');
    listEl.innerHTML = '';
    $('empty-glossary').classList.toggle('hidden', glossary.length > 0);
    glossary.forEach((g) => {
      const row = document.createElement('div');
      row.className = 'glossary-item';
      const conflictHtml = g.conflictDst
        ? `<div class="btn-row mt-1">
             <span class="badge badge-raw">Có cách dịch khác: ${escapeHtml(g.conflictDst)}</span>
             <button class="btn btn-sm btn-outline btn-gloss-keep">Giữ "${escapeHtml(g.dst)}"</button>
             <button class="btn btn-sm btn-primary btn-gloss-use">Dùng "${escapeHtml(g.conflictDst)}"</button>
           </div>`
        : '';
      row.innerHTML = `
        <div style="min-width:0; flex:1;">
          <div><b>${escapeHtml(g.src)}</b> → ${escapeHtml(g.dst)}</div>
          ${conflictHtml}
        </div>
        <button class="icon-btn btn-gloss-del">🗑️</button>
      `;
      row.querySelector('.btn-gloss-del').addEventListener('click', async () => {
        const now = Math.max(Date.now(), Number(g.updatedAt || 0) + 1);
        g.deleted = true;
        g.deletedAt = now;
        g.updatedAt = now;
        g.dst = '';
        delete g.conflictDst;
        await dbSaveNovel(novel);
        renderGlossaryTab(novel);
      });
      row.querySelector('.btn-gloss-keep')?.addEventListener('click', async () => {
        delete g.conflictDst;
        delete g.deleted;
        delete g.deletedAt;
        g.updatedAt = Math.max(Date.now(), Number(g.updatedAt || 0) + 1);
        await dbSaveNovel(novel);
        renderGlossaryTab(novel);
        showToast('Đã giữ cách dịch trên máy');
      });
      row.querySelector('.btn-gloss-use')?.addEventListener('click', async () => {
        g.dst = g.conflictDst;
        delete g.conflictDst;
        delete g.deleted;
        delete g.deletedAt;
        g.updatedAt = Math.max(Date.now(), Number(g.updatedAt || 0) + 1);
        await dbSaveNovel(novel);
        renderGlossaryTab(novel);
        showToast('Đã cập nhật cách dịch mới');
      });
      listEl.appendChild(row);
    });
  }

  // =========================================================================
  // 8. READER VIEW, FORMATTING, SCROLL & AUTO-SCROLL
  // =========================================================================
  function formatInlineMarkdown(safeStr) {
    return safeStr
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>');
  }

  function renderFormattedParagraphs(paragraphs) {
    const out = [];
    let quoteGroup = [];
    const flushQuotes = () => {
      if (!quoteGroup.length) return;
      const isShortBox = quoteGroup.length <= 4 && quoteGroup.every((l) => l.length <= 70);
      const cls = isShortBox ? 'reader-box' : 'reader-quote';
      const inner = quoteGroup.map((line) => `<div class="quote-line">${formatInlineMarkdown(escapeHtml(line))}</div>`).join('');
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
      const isMdQuote = raw.startsWith('>');
      const isBox = /^\[.+\]$/.test(raw) || /^【.+】$/.test(raw) || /^「.+」$/.test(raw);
      if (isMdQuote || isBox) {
        quoteGroup.push(isMdQuote ? raw.replace(/^>\s*/, '') : raw);
      } else {
        flushQuotes();
        out.push(`<p>${formatInlineMarkdown(escapeHtml(raw))}</p>`);
      }
    }
    flushQuotes();
    return out.join('');
  }

  async function openReader(novelId, chapterId, opts = {}) {
    const novel = getNovel(novelId);
    const chap = getChapter(novel, chapterId);
    if (!novel || !chap) return;

    state.currentNovelId = novelId;
    state.currentChapterId = chapterId;
    state.showRawInReader = !chap.translated;
    hideParaActions();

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

    const scroller = $('reader-scroll-area');
    state.restoringScroll = true;
    scroller.scrollTop = 0;
    state.autoScroll.exactTop = 0;

    const savedPct = await getReadProgress(novel.id, chap.id);
    requestAnimationFrame(() => {
      if (typeof opts.jumpParaIdx === 'number') {
        const nodes = document.querySelectorAll('#reader-body p, #reader-body .quote-line');
        const target = nodes[opts.jumpParaIdx];
        if (target) target.scrollIntoView({ block: 'center' });
      } else if (!opts.startFromTop && savedPct > 0 && savedPct < 0.98) {
        const maxScroll = scroller.scrollHeight - scroller.clientHeight;
        if (maxScroll > 0) {
          const t = Math.round(savedPct * maxScroll);
          scroller.scrollTop = t;
          state.autoScroll.exactTop = t;
        }
      }
      updateReaderProgressUI();
      setTimeout(() => { state.restoringScroll = false; }, 120);
    });
  }

  function renderReaderContent(novel, chap) {
    const idx = novel.chapters.findIndex((c) => c.id === chap.id);
    $('reader-novel-name').textContent = novel.title;
    $('reader-chapter-name').textContent = chap.title;
    $('reader-heading').textContent = chap.title;
    $('reader-chapter-index').textContent = `${idx + 1}/${novel.chapters.length}`;

    const hasTrans = Boolean(chap.translated);
    const showingTrans = hasTrans && !state.showRawInReader;
    const text = showingTrans ? chap.translated : chap.raw;

    $('reader-status-pill').classList.remove('hidden');
    $('reader-status-pill').textContent = showingTrans
      ? '✨ Bản dịch (chạm 🔄 để xem bản gốc)'
      : (hasTrans ? '📄 Bản gốc (chạm 🔄 để xem bản dịch)' : '📄 Bản gốc — Bấm "✨ Biên dịch" để dịch');

    $('reader-conflict-bar').classList.toggle('hidden', !chap.conflictTranslation);

    const bodyEl = $('reader-body');
    const paras = text.split(/\n+/).map((p) => p.trim()).filter(Boolean);
    bodyEl.innerHTML = renderFormattedParagraphs(paras);
    bodyEl.querySelectorAll('img[data-epub-img]').forEach(async (imgEl) => {
      const rec = await dbGet('epub_images', imgEl.dataset.epubImg);
      if (rec?.blob) imgEl.src = URL.createObjectURL(rec.blob);
    });

    $('btn-prev-chapter').disabled = idx <= 0;
    $('btn-end-prev').disabled = idx <= 0;
    $('btn-next-chapter').disabled = idx >= novel.chapters.length - 1;
    $('btn-end-next').disabled = idx >= novel.chapters.length - 1;
    $('btn-translate-current').textContent = hasTrans ? '✨ Dịch lại' : '✨ Biên dịch';

    const spd = Math.min(100, Math.max(1, Number(settings.autoScrollSpeed) || 25));
    $('autoscroll-speed').value = spd;
    $('autoscroll-speed-val').textContent = `${spd}%`;
  }

  function hideParaActions() {
    state.selectedParaIdx = -1;
    document.querySelectorAll('#reader-body .para-selected').forEach((el) => el.classList.remove('para-selected'));
    $('para-action-bar').classList.add('hidden');
  }

  function clearTTSHighlight() {
    document.querySelectorAll('#reader-body .tts-active').forEach((el) => el.classList.remove('tts-active'));
  }

  function setBarsVisible(visible) {
    state.barsVisible = visible;
    $('reader-top-bar').classList.toggle('bars-hidden', !visible);
    $('reader-bottom-bar').classList.toggle('bars-hidden', !visible);
    updateAutoScrollPill();
  }

  function updateReaderProgressUI() {
    const scroller = $('reader-scroll-area');
    const maxScroll = scroller.scrollHeight - scroller.clientHeight;
    const pct = maxScroll > 0 ? Math.round((scroller.scrollTop / maxScroll) * 100) : 0;
    $('reader-percent').textContent = `${pct}%`;
    $('reader-progress-slider').value = pct;
    $('reader-mini-progress-fill').style.width = `${pct}%`;
  }

  function saveCurrentScrollPosition(persistDB = true) {
    if (!$('view-reader').classList.contains('active')) return;
    if (!state.currentNovelId || !state.currentChapterId) return;
    const scroller = $('reader-scroll-area');
    const maxScroll = scroller.scrollHeight - scroller.clientHeight;
    const pct = maxScroll > 0 ? Math.min(1, Math.max(0, scroller.scrollTop / maxScroll)) : 0;
    settings.lastProgressAt = Date.now();
    saveReadProgress(state.currentNovelId, state.currentChapterId, pct, persistDB);
    if (persistDB) {
      saveSettings();
      scheduleGistPush(8000);
    }
  }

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

  function needsScreenAwake() {
    const sysPlaying = Boolean(state.player.track?.isSystem && !state.player.track.paused);
    const buildingAudio = Boolean(state.player.track && !state.player.track.isSystem && !state.player.ready);
    return state.autoScroll.active || sysPlaying || buildingAudio;
  }

  async function requestWakeLock() {
    let locked = false;
    if ('wakeLock' in navigator) {
      try {
        if (!state.autoScroll.wakeLock) {
          state.autoScroll.wakeLock = await navigator.wakeLock.request('screen');
          state.autoScroll.wakeLock.addEventListener('release', () => {
            state.autoScroll.wakeLock = null;
            if (needsScreenAwake() && document.visibilityState === 'visible') {
              setTimeout(() => requestWakeLock(), 300);
            }
          });
        }
        locked = Boolean(state.autoScroll.wakeLock);
      } catch {
        locked = false;
      }
    }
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

  function getAutoScrollPxPerSec(pct) {
    const t = Math.min(100, Math.max(1, Number(pct) || 25)) / 100;
    return 6 + 90 * t + 144 * t * t;
  }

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
    clearTimeout(state.autoScroll.hideBarsTimer);
    state.autoScroll.hideBarsTimer = setTimeout(() => {
      if (state.autoScroll.active && state.barsVisible) setBarsVisible(false);
    }, 1500);

    const step = (now) => {
      if (!state.autoScroll.active) return;
      const dt = Math.min(0.05, Math.max(0, (now - state.autoScroll.lastTime) / 1000));
      state.autoScroll.lastTime = now;
      if (!state.autoScroll.pausedByUser && !state.autoScroll.touching) {
        state.autoScroll.exactTop += getAutoScrollPxPerSec(settings.autoScrollSpeed) * dt;
        scroller.scrollTop = state.autoScroll.exactTop;
        if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) {
          if (state.sleepTimer.mode === 'chapter') {
            stopAutoScroll(); clearSleepTimer();
            showToast('⏰ Hết chương — đã tự dừng theo hẹn giờ');
            return;
          }
          const novel = getNovel(state.currentNovelId);
          const idx = novel ? novel.chapters.findIndex((c) => c.id === state.currentChapterId) : -1;
          if (settings.autoNext && novel && idx >= 0 && idx < novel.chapters.length - 1) {
            state.autoScroll.pausedByUser = true;
            showToast('Hết chương! Tự chuyển chương sau 3 giây…', 2800);
            state.autoScroll.autoNextTimer = setTimeout(() => {
              if (state.autoScroll.active) navigateChapter(1, { keepAutoScroll: true });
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
    if (!state.player.track || state.player.ready) releaseWakeLock();
    $('btn-toggle-autoscroll').textContent = '▶ Cuộn';
    updateAutoScrollPill();
  }

  function formatSleepRemaining() {
    if (state.sleepTimer.mode === 'chapter') return 'Hết chương';
    if (!state.sleepTimer.endAt) return '';
    const remSec = Math.max(0, Math.ceil((state.sleepTimer.endAt - Date.now()) / 1000));
    return `${Math.floor(remSec / 60)}:${String(remSec % 60).padStart(2, '0')}`;
  }

  function clearSleepTimer() {
    clearInterval(state.sleepTimer.intervalId);
    state.sleepTimer.intervalId = null;
    state.sleepTimer.mode = '0';
    state.sleepTimer.endAt = 0;
    if ($('sleep-timer-select')) $('sleep-timer-select').value = '0';
    if ($('mp-sleep-timer')) $('mp-sleep-timer').value = '0';
    $('sleep-timer-badge')?.classList.add('hidden');
    $('mp-sleep-badge')?.classList.add('hidden');
    updateAutoScrollPill();
  }

  function setSleepTimer(mode) {
    clearInterval(state.sleepTimer.intervalId);
    state.sleepTimer.intervalId = null;
    state.sleepTimer.mode = mode;
    if ($('sleep-timer-select')) $('sleep-timer-select').value = mode;
    if ($('mp-sleep-timer')) $('mp-sleep-timer').value = mode;
    const badge = $('sleep-timer-badge');
    const mpBadge = $('mp-sleep-badge');
    if (mode === '0') {
      badge?.classList.add('hidden');
      mpBadge?.classList.add('hidden');
      updateAutoScrollPill();
      return;
    }
    if (mode === 'chapter') {
      if (badge) { badge.textContent = '⏰ Hết chương'; badge.classList.remove('hidden'); }
      if (mpBadge) { mpBadge.textContent = '⏰ Hết chương'; mpBadge.classList.remove('hidden'); }
      updateAutoScrollPill();
      showToast('⏰ Sẽ tự dừng khi hết chương này');
      return;
    }
    const mins = Number(mode) || 15;
    state.sleepTimer.endAt = Date.now() + mins * 60 * 1000;
    const tick = () => {
      if (state.sleepTimer.endAt - Date.now() <= 0) {
        stopAutoScroll();
        state.player.track?.pause();
        if (state.player.systemActive) stopSystemSpeech();
        clearSleepTimer();
        saveCurrentScrollPosition(true);
        showToast('⏰ Đã hết giờ hẹn — tự động dừng!', 4000);
        return;
      }
      const txt = `⏰ ${formatSleepRemaining()}`;
      if (badge) { badge.textContent = txt; badge.classList.remove('hidden'); }
      if (mpBadge) { mpBadge.textContent = txt; mpBadge.classList.remove('hidden'); }
      updateAutoScrollPill();
    };
    tick();
    state.sleepTimer.intervalId = setInterval(tick, 1000);
    showToast(`⏰ Đã hẹn tắt sau ${mins} phút`);
  }

  function updateAutoScrollPill() {
    const pill = $('autoscroll-pill');
    const timerSuffix = state.sleepTimer.mode !== '0' ? ` • ⏰ ${formatSleepRemaining()}` : '';
    if (state.autoScroll.active && !state.barsVisible) {
      pill.classList.remove('hidden');
      $('autoscroll-pill-text').textContent = (state.autoScroll.pausedByUser ? '▶ Tiếp tục' : '⏸ Đang cuộn') + timerSuffix;
    } else {
      pill.classList.add('hidden');
    }
  }

  function navigateChapter(delta, opts = {}) {
    saveCurrentScrollPosition(true);
    const novel = getNovel(state.currentNovelId);
    if (!novel) return;
    const idx = novel.chapters.findIndex((c) => c.id === state.currentChapterId);
    const nextIdx = idx + delta;
    if (nextIdx >= 0 && nextIdx < novel.chapters.length) {
      if (!opts.keepAutoScroll) stopAutoScroll();
      openReader(novel.id, novel.chapters[nextIdx].id, { startFromTop: delta > 0 });
      if (opts.keepAutoScroll) setTimeout(() => startAutoScroll(), 60);
    }
  }

  function applyAppearance() {
    document.documentElement.setAttribute('data-theme', settings.theme);
    const themeColors = { light: '#ffffff', sepia: '#f4ecd8', dark: '#12151c', amoled: '#000000' };
    $('meta-theme-color')?.setAttribute('content', themeColors[settings.theme] || '#12151c');
    const root = document.documentElement.style;
    root.setProperty('--reader-size', `${settings.fontSize}px`);
    root.setProperty('--reader-lh', String(settings.lineHeight));
    root.setProperty('--reader-para-gap', `${settings.paraGap}em`);
    root.setProperty('--reader-brightness', String((settings.brightness || 95) / 100));
    const padMap = { narrow: '0.7rem', normal: '1.15rem', wide: '1.85rem' };
    root.setProperty('--reader-pad', padMap[settings.readerPadding] || '1.15rem');
    root.setProperty('--reader-indent', settings.textIndent ? '1.5em' : '0em');
    root.setProperty('--reader-font', settings.fontFamily === 'serif' ? 'Georgia, "Times New Roman", serif' : 'system-ui, -apple-system, "Segoe UI", sans-serif');

    document.querySelectorAll('.theme-chip').forEach((btn) => btn.classList.toggle('active', btn.dataset.themePick === settings.theme));
    $('range-font-size').value = settings.fontSize; $('val-font-size').textContent = settings.fontSize;
    $('range-line-height').value = settings.lineHeight; $('val-line-height').textContent = settings.lineHeight;
    $('range-para-gap').value = settings.paraGap; $('val-para-gap').textContent = settings.paraGap;
    $('range-brightness').value = settings.brightness; $('val-brightness').textContent = settings.brightness;
    $('select-font-family').value = settings.fontFamily;
    $('select-reader-padding').value = settings.readerPadding || 'normal';
    $('chk-text-indent').checked = Boolean(settings.textIndent);
  }

  function switchView(viewId) {
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    $(viewId).classList.add('active');
    if (viewId !== 'view-reader') {
      stopAutoScroll();
      $('reader-toc-drawer').classList.add('hidden');
      hideParaActions();
    }
  }

  function openModal(id) { $(id).classList.remove('hidden'); }
  function closeModal(id) { $(id).classList.add('hidden'); }

  // =========================================================================
  // 9. EVENT BINDINGS
  // =========================================================================
  // V2.1: profiles belong to the novel. Gist only carries reading state.
  const bioFields = {
    name: 'Tên nhân vật *', alias: 'Biệt danh', role: 'Vai trò', gender: 'Giới tính',
    appearance: 'Ngoại hình', identity: 'Thân phận', personality: 'Tính cách', relations: 'Mối quan hệ'
  };
  const castRoles = ['Chính','Phụ','Phản diện','Chưa phân loại'];
  const foldName = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/đ/g,'d').trim();
  const castKey = c => c?.id || foldName(c?.name);
  function photoSrc(value) {
    if (typeof value !== 'string') return '';
    if (/^data:image\/(png|webp|jpeg|jpg|gif|avif);base64,/i.test(value)) return value;
    if (/^(\.\/)?data\/portraits\/[a-z0-9_-]+\.webp$/i.test(value)) return value;
    return /^https:\/\//i.test(value) ? value : '';
  }
  function mergeProfiles(n, incoming, source) {
    if (!Array.isArray(incoming)) return false;
    const profiles = Array.isArray(n.characters) ? [...n.characters] : [];
    const hidden = new Set(Array.isArray(n.removedCast) ? n.removedCast : []);
    let changed = false;
    for (const c of incoming) {
      if (typeof c?.name !== 'string' || !c.name.trim() || hidden.has(castKey(c))) continue;
      const i = profiles.findIndex(x => castKey(x) === castKey(c));
      const old = profiles[i];
      if (old && (!old.fromCatalog || old.localEdited || (source === 'backup' && !c.localEdited))) continue;
      const entry = source === 'backup' ? {...c} : {...c,fromCatalog:true,localEdited:false};
      if (i < 0) profiles.push(entry);
      else profiles[i] = entry;
      changed = true;
    }
    if (changed) n.characters = profiles;
    return changed;
  }

  async function compressPhoto(file, maxSide) {
    if (!file || !['image/jpeg','image/png','image/webp'].includes(file.type) || file.size > 12*1024*1024)
      throw Error('Chọn ảnh JPG, PNG hoặc WebP tối đa 12 MB.');
    const url = URL.createObjectURL(file);
    const img = new Image();
    try {
      img.src = url;
      await img.decode();
      const w = img.naturalWidth, h = img.naturalHeight;
      if (!w || !h || w*h > 32000000) throw Error('Ảnh quá lớn hoặc không đọc được. Hãy chọn ảnh nhỏ hơn.');
      const scale = Math.min(1, maxSide / Math.max(w,h));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w*scale));
      canvas.height = Math.max(1, Math.round(h*scale));
      canvas.getContext('2d').drawImage(img,0,0,canvas.width,canvas.height);
      const result = canvas.toDataURL('image/webp',0.82);
      if (!result.startsWith('data:image/webp')) throw Error('Trình duyệt chưa hỗ trợ nén WebP.');
      return result;
    } finally { URL.revokeObjectURL(url); }
  }

  function drawCover(novel) {
    const b = $('book-art'), src = photoSrc(novel.cover);
    b.classList.toggle('hidden', !src);
    b.innerHTML = src ? `<img loading="lazy" referrerpolicy="no-referrer" alt="Bìa" src="${escapeHtml(src)}">
      <span><strong>${escapeHtml(novel.title)}</strong><small>${novel.chapters.length} chương · Sửa bìa</small></span>` : '';
  }
  function drawCast(n) {
    const list = $('cast-list'), q = foldName($('cast-search').value);
    list.replaceChildren();
    let count = 0;
    for (const c of Array.isArray(n.characters) ? n.characters : []) {
      if (typeof c?.name !== 'string' || !c.name.trim()) continue;
      count++;
      if (q && ![c.name,c.alias].some(v => foldName(v).includes(q))) continue;
      const card = document.createElement('details');
      card.className = 'cast-card';
      const src = photoSrc(c.avatar), safe = escapeHtml;
      const image = src ? `<img class="portrait" alt="" loading="lazy" referrerpolicy="no-referrer" src="${safe(src)}">`
        : `<span class="portrait">${safe(Array.from(String(c.name))[0].toUpperCase())}</span>`;
      const teaser = c.spoiler !== false ? 'Có thể tiết lộ cốt truyện · Nhấn để xem' : c.role || 'Xem hồ sơ';
      const rows = Object.entries(bioFields).slice(1).filter(([k])=>c[k])
        .map(([k,label])=>`<dt>${label}</dt><dd>${safe(c[k])}</dd>`).join('');
      card.innerHTML = `<summary>${image}<span><strong>${safe(c.name)}</strong><small>${safe(teaser)}</small></span></summary>
        <div class="cast-bio"><dl>${rows}</dl><button class="btn btn-outline btn-sm">Sửa hồ sơ</button></div>`;
      card.querySelector('button').onclick = () => editCast(n,c);
      list.append(card);
    }
    $('cast-count').textContent = count;
    if (!list.childElementCount) list.textContent = count ? 'Không tìm thấy nhân vật.' : 'Chưa có nhân vật. Bấm + Thêm để tạo hồ sơ đầu tiên.';
  }
  let castDraft, coverTicket = 0;
  function editCast(n,c) {
    castDraft = {novelId:n.id,key:castKey(c), avatar:photoSrc(c?.avatar)};
    $('cast-error').textContent = '';
    $('cast-heading').textContent = c ? 'Sửa nhân vật' : 'Thêm nhân vật';
    $('cast-delete').classList.toggle('hidden',!c);
    $('cast-secret').checked = c?.spoiler !== false;
    $('cast-fields').innerHTML = Object.entries(bioFields).map(([k,label])=>{
      const attrs = `id="bio-${k}"`;
      const field = k==='role' ? `<select ${attrs}>${castRoles.map(x=>`<option>${x}</option>`).join('')}</select>`
        : ['name','alias','gender'].includes(k) ? `<input type="text" ${attrs} maxlength="120" ${k==='name'?'required':''}>`
        : `<textarea ${attrs} rows="2" maxlength="2000"></textarea>`;
      return `<label class="form-group">${label}${field}</label>`;
    }).join('');
    for (const key in bioFields) $('bio-'+key).value = c?.[key] || (key==='role'?'Chưa phân loại':'');
    const img = $('cast-photo');
    img.classList.toggle('hidden',!castDraft.avatar);
    if (castDraft.avatar) img.src = castDraft.avatar;
    else img.removeAttribute('src');
    $('cast-editor').showModal();
    $('cast-editor').scrollTop=0;
  }
  async function commitCast(remove) {
    const d = castDraft, n = getNovel(d?.novelId);
    if (!n || d.saving || $('cast-save').disabled) return;
    const fields = Object.fromEntries(Object.keys(bioFields).map(k=>[k,$('bio-'+k).value.trim()]));
    if (!remove && !fields.name) { $('cast-error').textContent='Hãy nhập tên nhân vật.'; return; }
    const chars = Array.isArray(n.characters) ? [...n.characters] : [];
    const i = d.key ? chars.findIndex(x=>castKey(x)===d.key) : -1;
    if (d.key && i<0) { $('cast-error').textContent='Hồ sơ đã thay đổi. Hãy mở lại.'; return; }
    const removed = new Set(Array.isArray(n.removedCast) ? n.removedCast : []);
    if (remove) {
      if (i<0 || !confirm('Xóa hồ sơ '+chars[i].name+' trên máy này?')) return;
      removed.add(d.key); chars.splice(i,1);
    } else {
      const rec = {...chars[i],...fields,id:chars[i]?.id || d.key || uid(),avatar:d.avatar,
        spoiler:$('cast-secret').checked,localEdited:true,updatedAt:Date.now()};
      if (i<0) chars.push(rec); else chars[i]=rec;
    }
    d.saving=true;
    const copy={...n,characters:chars,removedCast:[...removed]};
    try {
      await dbSaveNovel(copy);
      Object.assign(n,copy);
      if (castDraft===d) { $('cast-editor').close(); $('cast-search').value=''; drawCast(n); }
    } catch { $('cast-error').textContent='Chưa lưu được. Kiểm tra dung lượng trống trên máy.'; }
    finally { d.saving=false; }
  }
  function bindCast() {
    $('book-art').onclick=()=>$('btn-novel-settings').click();
    $('cast-search').oninput=()=>drawCast(getNovel(state.currentNovelId));
    $('cast-add').onclick=()=>editCast(getNovel(state.currentNovelId));
    $('cast-close').onclick=()=>$('cast-editor').close();
    $('cast-editor').onclose=()=>{
      castDraft=null; $('cast-save').disabled=false;
      $('cast-photo').removeAttribute('src'); $('cast-fields').replaceChildren();
    };
    $('cast-form').onsubmit=e=>{e.preventDefault();commitCast(false);};
    $('cast-delete').onclick=()=>commitCast(true);
    $('cast-clear').onclick=()=>{
      castDraft.ticket=null; castDraft.avatar=''; $('cast-photo').removeAttribute('src');
      $('cast-photo').classList.add('hidden'); $('cast-save').disabled=false;
    };
    $('cast-file').onchange=async e=>{
      const file=e.target.files[0]; e.target.value='';
      if (!file) return;
      const d=castDraft, ticket=d.ticket=uid();
      $('cast-save').disabled=true; $('cast-error').textContent='';
      try {
        const avatar=await compressPhoto(file,480);
        if (d!==castDraft || ticket!==d.ticket) return;
        d.avatar=avatar; $('cast-photo').src=avatar; $('cast-photo').classList.remove('hidden');
      } catch(err) { if(d===castDraft && ticket===d.ticket) $('cast-error').textContent=err.message; }
      finally { if(d===castDraft && ticket===d.ticket) $('cast-save').disabled=false; }
    };
  }

  function bindEvents() {
    bindCast();
    $('btn-cloud-sync').addEventListener('click', () => syncFromCloud(false));
    $('btn-quick-theme').addEventListener('click', () => {
      settings.theme = settings.theme === 'dark' || settings.theme === 'amoled' ? 'light' : 'dark';
      saveSettings(); applyAppearance();
    });
    $('btn-dismiss-api-warn').addEventListener('click', () => {
      settings.dismissApiWarning = true; saveSettings(); $('api-warning').classList.add('hidden');
    });

    // Shelf filters
    $('shelf-filters').addEventListener('click', (e) => {
      const btn = e.target.closest('.pill');
      if (!btn) return;
      state.shelfFilter = btn.dataset.cat;
      document.querySelectorAll('#shelf-filters .pill').forEach((p) => p.classList.toggle('active', p === btn));
      renderLibrary();
    });

    // Resume Read / Listen
    $('btn-resume-now').addEventListener('click', () => {
      if (settings.lastNovelId && settings.lastChapterId) openReader(settings.lastNovelId, settings.lastChapterId);
    });
    $('btn-listen-resume').addEventListener('click', () => {
      const nid = settings.lastListenNovelId || settings.lastNovelId;
      const cid = settings.lastListenChapterId || settings.lastChapterId;
      if (nid && cid) startListening(nid, cid);
    });

    // Trash Modal
    const renderTrash = () => {
      const el = $('trash-list');
      el.innerHTML = '';
      $('empty-trash').classList.toggle('hidden', state.trash.length > 0);
      state.trash.slice().sort((a, b) => b.deletedAt - a.deletedAt).forEach((t) => {
        const row = document.createElement('div');
        row.className = 'chapter-item';
        row.innerHTML = `
          <div class="chapter-title">${escapeHtml(t.title)}</div>
          <div class="chapter-meta-row">
            <span class="muted small">${t.type === 'novel' ? 'Bộ truyện' : 'Chương'}</span>
            <div class="btn-row">
              <button class="btn btn-sm btn-primary btn-restore">Khôi phục</button>
              <button class="btn btn-sm btn-danger btn-purge">Xóa hẳn</button>
            </div>
          </div>
        `;
        row.querySelector('.btn-restore').addEventListener('click', async () => {
          if (t.type === 'novel') {
            await dbSaveNovel(t.payload);
          } else {
            const n = getNovel(t.novelId);
            if (n) { n.chapters.push(t.payload); sortChaptersInPlace(n.chapters); await dbSaveNovel(n); }
          }
          await dbDelete('trash', t.id);
          state.trash = await dbGetAll('trash');
          state.novels = (await dbGetAll('novels')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
          renderTrash(); renderLibrary();
          if (state.currentNovelId) {
            const cur = getNovel(state.currentNovelId);
            if (cur) renderChaptersTab(cur);
          }
          showToast('Đã khôi phục!');
        });
        row.querySelector('.btn-purge').addEventListener('click', async () => {
          await dbDelete('trash', t.id);
          state.trash = await dbGetAll('trash');
          renderTrash();
        });
        el.appendChild(row);
      });
    };
    $('btn-open-trash').addEventListener('click', () => { renderTrash(); openModal('modal-trash'); });

    // Settings modal
    const openSettingsModal = async () => {
      $('setting-api-key').value = settings.apiKey;
      const presets = ['gemini-3.5-flash-lite', 'gemini-3.5-flash'];
      if (presets.includes(settings.model)) {
        $('setting-model').value = settings.model;
        $('setting-custom-model').classList.add('hidden');
      } else {
        $('setting-model').value = 'custom';
        $('setting-custom-model').value = settings.model;
        $('setting-custom-model').classList.remove('hidden');
      }
      $('setting-gemini-tts-limit').value = settings.geminiTtsDailyLimit ?? 0;
      $('setting-pregen-audio').checked = Boolean(settings.preGenerateNext);
      $('setting-pretranslate').checked = Boolean(settings.preTranslateNext);
      $('setting-catalog-url').value = settings.catalogSyncUrl || './data/catalog.json';
      $('setting-gist-id').value = settings.gistId || '';
      $('setting-gist-token').value = settings.gistToken || '';
      const stats = await getAudioCacheStats();
      $('audio-cache-usage').textContent = `${(stats.totalBytes / (1024 * 1024)).toFixed(1)} MB / 240 MB (${stats.count} đoạn)`;
      openModal('modal-settings');
    };
    $('btn-open-settings').addEventListener('click', openSettingsModal);
    $('btn-goto-api').addEventListener('click', openSettingsModal);
    $('setting-model').addEventListener('change', (e) => $('setting-custom-model').classList.toggle('hidden', e.target.value !== 'custom'));

    $('btn-clear-audio-cache').addEventListener('click', async () => {
      const items = await dbGetAll('tts_audio');
      for (const it of items) await dbDelete('tts_audio', it.key);
      $('audio-cache-usage').textContent = '0.0 MB / 240 MB (0 đoạn)';
      showToast('Đã dọn sạch bộ nhớ âm thanh tạm');
    });

    $('btn-save-settings').addEventListener('click', () => {
      settings.apiKey = $('setting-api-key').value.trim();
      const selM = $('setting-model').value;
      settings.model = selM === 'custom' ? ($('setting-custom-model').value.trim() || 'gemini-3.5-flash-lite') : selM;
      settings.geminiTtsDailyLimit = Math.max(0, Number($('setting-gemini-tts-limit').value) || 0);
      settings.preGenerateNext = $('setting-pregen-audio').checked;
      settings.preTranslateNext = $('setting-pretranslate').checked;
      settings.catalogSyncUrl = $('setting-catalog-url').value.trim() || './data/catalog.json';
      settings.gistId = $('setting-gist-id').value.trim();
      settings.gistToken = $('setting-gist-token').value.trim();
      state.preTranslateBlocked = false;
      saveSettings();
      closeModal('modal-settings');
      renderLibrary();
      showToast('Đã lưu cài đặt');
    });

    $('btn-gist-pull').addEventListener('click', () => {
      settings.gistId = $('setting-gist-id').value.trim();
      settings.gistToken = $('setting-gist-token').value.trim();
      saveSettings(); syncGistPull(false);
    });
    $('btn-gist-push').addEventListener('click', () => {
      settings.gistId = $('setting-gist-id').value.trim();
      settings.gistToken = $('setting-gist-token').value.trim();
      saveSettings(); syncGistPush(false);
    });

    // Full backup export/import (WITHOUT API keys, tokens, or temp audio)
    $('btn-export-backup').addEventListener('click', async () => {
      const userState = await dbGetAll('user_state');
      const rawImgs = await dbGetAll('epub_images');
      const images = {};
      for (const rec of rawImgs) {
        if (rec.blob) images[rec.key] = await blobToDataUrl(rec.blob);
      }
      const payload = {
        version: 2,
        exportedAt: new Date().toISOString(),
        note: 'Không chứa API key, GitHub token hoặc âm thanh tạm.',
        novels: state.novels,
        bookmarks: state.bookmarks,
        userState,
        images
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `truyen-ai-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('Đã xuất sao lưu đầy đủ (kèm ảnh & ghi chú)');
    });

    $('input-import-backup').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        if (!parsed || typeof parsed !== 'object') throw new Error('File không phải đối tượng JSON hợp lệ');
        if (parsed.version !== undefined && ![1, 2].includes(Number(parsed.version))) {
          throw new Error(`Phiên bản sao lưu không hỗ trợ (${parsed.version})`);
        }
        if (!Array.isArray(parsed.novels)) {
          throw new Error('Thiếu danh sách truyện (novels)');
        }
        for (let i = 0; i < parsed.novels.length; i++) {
          const n = parsed.novels[i];
          if (!n || typeof n !== 'object' || !n.id || !n.title || !Array.isArray(n.chapters)) {
            throw new Error(`Truyện tại vị trí #${i + 1} bị hỏng cấu trúc`);
          }
          for (let j = 0; j < n.chapters.length; j++) {
            const c = n.chapters[j];
            if (!c || typeof c !== 'object' || !c.id || typeof c.title !== 'string') {
              throw new Error(`Chương #${j + 1} của truyện "${n.title}" không hợp lệ`);
            }
          }
        }
        if (parsed.bookmarks !== undefined) {
          if (!Array.isArray(parsed.bookmarks)) throw new Error('Danh sách đánh dấu (bookmarks) không hợp lệ');
          for (let i = 0; i < parsed.bookmarks.length; i++) {
            const bm = parsed.bookmarks[i];
            if (!bm || typeof bm !== 'object' || !bm.id || !bm.novelId || !bm.chapterId) {
              throw new Error(`Đánh dấu tại vị trí #${i + 1} bị hỏng hoặc null`);
            }
          }
        }
        if (parsed.userState !== undefined) {
          if (!Array.isArray(parsed.userState)) throw new Error('Dữ liệu tiến độ (userState) không hợp lệ');
          for (let i = 0; i < parsed.userState.length; i++) {
            const us = parsed.userState[i];
            if (!us || typeof us !== 'object' || typeof us.key !== 'string' || !us.key) {
              throw new Error(`Mục tiến độ tại vị trí #${i + 1} bị hỏng hoặc thiếu key`);
            }
          }
        }
        if (parsed.images !== undefined && (typeof parsed.images !== 'object' || parsed.images === null || Array.isArray(parsed.images))) {
          throw new Error('Dữ liệu ảnh (images) không hợp lệ');
        }

        const decodedImages = [];
        for (const [k, dataUrl] of Object.entries(parsed.images || {})) {
          if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) {
            throw new Error(`Ảnh "${k}" trong file sao lưu không hợp lệ`);
          }
          const res = await fetch(dataUrl);
          if (!res.ok) throw new Error(`Không giải mã được ảnh "${k}"`);
          decodedImages.push({ key: k, blob: await res.blob() });
        }

        // Merge with existing novels by default to protect device-only chapters & newer translations
        const workingMap = new Map(state.novels.map((n) => [n.id, n]));
        let addedChaps = 0, updatedChaps = 0, conflictChaps = 0, conflictGlossary = 0;

        for (const impNovel of parsed.novels) {
          const cur = workingMap.get(impNovel.id);
          const base = cur
            ? {
                ...cur,
                glossary: Array.isArray(cur.glossary) ? cur.glossary.map((g) => ({ ...g })) : [],
                characters: Array.isArray(cur.characters) ? cur.characters.map((x) => ({ ...x })) : [],
                illustrations: Array.isArray(cur.illustrations) ? cur.illustrations.map((x) => ({ ...x })) : [],
                chapters: (cur.chapters || []).map((c) => ({ ...c }))
              }
            : { ...impNovel, chapters: [] };

          if (cur) {
            if (!base.localCoverEdited && ((!base.cover && impNovel.cover) || (impNovel.localCoverEdited && typeof impNovel.cover === 'string'))) {
              base.cover = impNovel.cover;
              base.localCoverEdited = true;
            }
            const removals = new Set(Array.isArray(base.removedCast) ? base.removedCast : []);
            for (const key of Array.isArray(impNovel.removedCast) ? impNovel.removedCast : []) {
              if (!base.characters.some(c => castKey(c) === key && (c.localEdited || !c.fromCatalog))) removals.add(key);
            }
            base.removedCast = [...removals];
            base.characters = base.characters.filter(c => !removals.has(castKey(c)));
            mergeProfiles(base,impNovel.characters,'backup');
            if (Array.isArray(impNovel.glossary)) {
              const gRes = mergeGlossaryEntries(base.glossary, impNovel.glossary, 0);
              base.glossary = gRes.merged;
              conflictGlossary += gRes.conflicts;
            }
            for (const field of ['illustrations']) {
              if (Array.isArray(impNovel[field])) {
                const seen = new Set(base[field].map((x) => x.id || x.name || x.url).filter(Boolean));
                for (const item of impNovel[field]) {
                  const key = item?.id || item?.name || item?.url;
                  if (key && !seen.has(key)) {
                    base[field].push({ ...item });
                    seen.add(key);
                  }
                }
              }
            }
          }

          const chapMap = new Map(base.chapters.map((c, idx) => [c.id, idx]));

          for (const ic of impNovel.chapters) {
            const idx = chapMap.get(ic.id);
            const icHasTrans = Boolean((ic.translated || '').trim());
            if (idx === undefined) {
              chapMap.set(ic.id, base.chapters.length);
              base.chapters.push(ic);
              addedChaps++;
            } else {
              const lc = base.chapters[idx];
              const lcHasTrans = Boolean((lc.translated || '').trim());
              const lcTime = Number(lc.translatedAt || 0);
              const icTime = Number(ic.translatedAt || 0);

              if (!icHasTrans && lcHasTrans) {
                // Never overwrite existing translation with empty translation even if icTime > lcTime
                if (!lc.raw && ic.raw) lc.raw = ic.raw;
              } else if (lc.localEdited && lcHasTrans && icHasTrans && lc.translated !== ic.translated) {
                // Always keep manually edited local translation as primary and offer conflict choice regardless of icTime
                lc.conflictTranslation = ic.translated;
                lc.conflictTitle = ic.title;
                lc.conflictTranslatedAt = icTime;
                conflictChaps++;
              } else if (icHasTrans && (icTime > lcTime || !lcHasTrans)) {
                const keepRaw = (ic.raw || '').trim() ? ic.raw : (lc.raw || '');
                const keepTitle = (ic.title || '').trim() ? ic.title : lc.title;
                base.chapters[idx] = { ...lc, ...ic, raw: keepRaw, title: keepTitle };
                updatedChaps++;
              } else if (lcHasTrans && icHasTrans && lc.translated !== ic.translated && icTime === lcTime) {
                lc.conflictTranslation = ic.translated;
                lc.conflictTitle = ic.title;
                lc.conflictTranslatedAt = icTime;
                conflictChaps++;
              }
            }
          }
          sortChaptersInPlace(base.chapters);
          workingMap.set(impNovel.id, base);
        }

        const mergedNovels = parsed.novels
          .map((n) => n.id)
          .filter((id, i, arr) => arr.indexOf(id) === i)
          .map((id) => workingMap.get(id));

        // Filter userState progress entries so older timestamps NEVER overwrite newer local progress
        const lsProgress = (() => {
          try { return JSON.parse(localStorage.getItem(PROGRESS_KEY) || '{}'); } catch { return {}; }
        })();
        const existingUsAll = await dbGetAll('user_state');
        const existingUsMap = new Map(existingUsAll.map((u) => [u.key, u]));
        const safeUserMap = new Map();
        let skippedProgress = 0;

        for (const us of parsed.userState || []) {
          if (us.key.startsWith('read:') || us.key.startsWith('listen:')) {
            const impTs = Number(us.ts || 0);
            if (!Number.isFinite(impTs) || impTs <= 0) { skippedProgress++; continue; }
            if (us.key.startsWith('read:')) {
              if (!isValidReadPercent(us.scrollPercent)) { skippedProgress++; continue; }
            } else {
              if (!isValidListenSeconds(us.seconds)) { skippedProgress++; continue; }
            }
            const dbTs = Number(existingUsMap.get(us.key)?.ts || 0);
            const lsKey = us.key.startsWith('read:') ? us.key.slice(5) : us.key;
            const lsTs = Number(lsProgress[lsKey]?.ts || 0);
            const seenTs = Number(safeUserMap.get(us.key)?.ts || 0);
            const currentMaxTs = Math.max(dbTs, lsTs, seenTs);
            if (impTs > currentMaxTs) safeUserMap.set(us.key, us);
            else skippedProgress++;
          } else {
            safeUserMap.set(us.key, us);
          }
        }
        const safeUserState = Array.from(safeUserMap.values());

        const ok = confirm(`Xác nhận gộp bản sao lưu (${parsed.novels.length} truyện):\n• Thêm mới: ${addedChaps} chương\n• Cập nhật mới hơn: ${updatedChaps} chương\n• Giữ để đối chiếu: ${conflictChaps} chương\n• Từ điển cần đối chiếu: ${conflictGlossary} mục\n• Tiến độ bỏ qua (cũ/lỗi): ${skippedProgress} mục\n(Các chương chỉ có trên máy sẽ được giữ nguyên)`);
        if (!ok) { e.target.value = ''; return; }

        await new Promise((resolve, reject) => {
          const tx = db.transaction(['novels', 'bookmarks', 'user_state', 'epub_images'], 'readwrite');
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error || new Error('Lỗi ghi IndexedDB'));
          tx.onabort = () => reject(tx.error || new Error('Giao dịch khôi phục bị hủy'));
          try {
            const sNovels = tx.objectStore('novels');
            const sBm = tx.objectStore('bookmarks');
            const sUs = tx.objectStore('user_state');
            const sImg = tx.objectStore('epub_images');
            for (const n of mergedNovels) sNovels.put(n);
            for (const bm of parsed.bookmarks || []) sBm.put(bm);
            for (const us of safeUserState) sUs.put(us);
            for (const img of decodedImages) sImg.put(img);
          } catch (innerErr) {
            try { tx.abort(); } catch {}
            reject(innerErr);
          }
        });

        try {
          for (const us of safeUserState) {
            if (us.key.startsWith('read:')) {
              lsProgress[us.key.slice(5)] = { scrollPercent: us.scrollPercent || 0, ts: us.ts };
            } else if (us.key.startsWith('listen:')) {
              lsProgress[us.key] = { seconds: us.seconds || 0, ts: us.ts };
            }
          }
          localStorage.setItem(PROGRESS_KEY, JSON.stringify(lsProgress));
        } catch {}

        state.novels = (await dbGetAll('novels')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        state.bookmarks = await dbGetAll('bookmarks');
        renderLibrary();
        closeModal('modal-settings');
        showToast(`Đã gộp ${parsed.novels.length} truyện (+${addedChaps} mới, ${conflictChaps} đối chiếu)`);
      } catch (err) {
        showToast(`Lỗi nhập sao lưu (đã giữ nguyên dữ liệu cũ): ${err.message}`, 4000);
      }
      e.target.value = '';
    });

    // Novel Modal (Add / Edit + Cover)
    $('btn-new-novel').addEventListener('click', () => {
      coverTicket++; $('btn-save-novel').disabled=false;
      state.editingNovelId = null;
      state.pendingCoverUrl = '';
      $('modal-novel-heading').textContent = 'Thêm truyện mới';
      $('novel-title-input').value = '';
      $('novel-category-input').value = 'reading';
      $('novel-genre-input').value = 'tien-hiep';
      $('novel-cover-preview').classList.add('hidden');
      $('btn-delete-novel').classList.add('hidden');
      openModal('modal-novel');
    });
    $('btn-novel-settings').addEventListener('click', () => {
      const n = getNovel(state.currentNovelId);
      if (!n) return;
      coverTicket++; $('btn-save-novel').disabled=false;
      state.editingNovelId = n.id;
      state.pendingCoverUrl = n.cover || '';
      $('modal-novel-heading').textContent = 'Sửa thông tin & Bìa truyện';
      $('novel-title-input').value = n.title;
      $('novel-category-input').value = n.category || 'reading';
      $('novel-genre-input').value = n.genre || 'tien-hiep';
      if (photoSrc(n.cover)) {
        $('novel-cover-preview').src = n.cover;
        $('novel-cover-preview').classList.remove('hidden');
      } else {
        $('novel-cover-preview').classList.add('hidden');
      }
      $('btn-delete-novel').classList.remove('hidden');
      openModal('modal-novel');
    });
    $('novel-cover-input').addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      const ticket = ++coverTicket;
      e.target.value = '';
      $('btn-save-novel').disabled=true;
      try {
        const url = await compressPhoto(f,1080);
        if (coverTicket !== ticket) return;
        state.pendingCoverUrl = url;
        $('novel-cover-preview').src = url;
        $('novel-cover-preview').classList.remove('hidden');
      } catch(err) { if(coverTicket === ticket) showToast(err.message); }
      finally { if(coverTicket === ticket) $('btn-save-novel').disabled=false; }
    });
    $('btn-clear-cover').addEventListener('click', () => {
      coverTicket++; $('btn-save-novel').disabled=false;
      state.pendingCoverUrl = '';
      $('novel-cover-preview').classList.add('hidden');
    });
    $('btn-save-novel').addEventListener('click', async () => {
      const title = $('novel-title-input').value.trim();
      if (!title) { showToast('Nhập tên truyện'); return; }
      const genre = $('novel-genre-input').value;
      const category = $('novel-category-input').value;
      if (state.editingNovelId) {
        const n = getNovel(state.editingNovelId);
        if (n) {
          const copy = {...n,title,genre,category,cover:state.pendingCoverUrl};
          if ((n.cover || '') !== copy.cover) copy.localCoverEdited = true;
          try { await dbSaveNovel(copy); }
          catch { showToast('Chưa lưu được bìa. Kiểm tra dung lượng trống.'); return; }
          Object.assign(n,copy);
          drawCover(n);
          $('novel-detail-title').textContent = title;
        }
      } else {
        const n = { id: uid(), title, genre, category, cover: state.pendingCoverUrl, localCoverEdited:!!state.pendingCoverUrl, chapters: [], glossary: [], illustrations: [], characters: [], lastChapterId: null, updatedAt: Date.now() };
        try { await dbSaveNovel(n); }
        catch { showToast('Chưa lưu được truyện. Kiểm tra dung lượng trống.'); return; }
        state.novels = (await dbGetAll('novels')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        closeModal('modal-novel'); renderLibrary(); openNovelDetail(n.id);
        return;
      }
      state.novels = (await dbGetAll('novels')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      closeModal('modal-novel'); renderLibrary();
    });
    $('btn-delete-novel').addEventListener('click', async () => {
      const n = getNovel(state.editingNovelId);
      if (!n || !confirm(`Chuyển "${n.title}" vào thùng rác?`)) return;
      await dbPut('trash', { id: uid(), type: 'novel', novelId: n.id, title: n.title, payload: n, deletedAt: Date.now() });
      await dbDelete('novels', n.id);
      state.trash = await dbGetAll('trash');
      state.novels = (await dbGetAll('novels')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      closeModal('modal-novel'); renderLibrary(); switchView('view-library');
      showToast('Đã chuyển truyện vào Thùng rác');
    });

    // EPUB import from Library & Novel Detail
    $('input-library-epub').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      showToast('Đang đọc file truyện…', 3000);
      try {
        let title = file.name.replace(/\.(epub|txt)$/i, '');
        let cover = '';
        let parsed = [];
        if (/\.epub$/i.test(file.name)) {
          const r = await parseEpubFile(file);
          title = r.title; cover = r.cover; parsed = r.chapters;
        } else {
          parsed = splitChapters(await file.text(), 'Chương 1');
        }
        if (!parsed.length) throw new Error('Không tìm thấy chương nào');
        const n = {
          id: uid(), title, genre: 'sat-nghia', category: 'reading', cover,
          chapters: parsed.map((c, i) => ({ id: `ch-${String(i + 1).padStart(4, '0')}`, title: c.title || `Chương ${i + 1}`, raw: c.raw, translated: '' })),
          glossary: [], illustrations: [], characters: [], lastChapterId: null, updatedAt: Date.now()
        };
        await dbSaveNovel(n);
        state.novels = (await dbGetAll('novels')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        renderLibrary(); openNovelDetail(n.id);
        showToast(`📂 Đã nhập "${title}" (${parsed.length} chương)!`);
      } catch (err) {
        showToast(`Lỗi nhập file: ${err.message}`, 4000);
      }
      e.target.value = '';
    });

    $('input-novel-epub').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      const novel = getNovel(state.currentNovelId);
      if (!file || !novel) return;
      $('epub-import-status').textContent = 'Đang giải nén…';
      try {
        let parsed = [];
        if (/\.epub$/i.test(file.name)) {
          const r = await parseEpubFile(file);
          if (r.cover && !novel.cover && !novel.localCoverEdited) { novel.cover = r.cover; novel.localCoverEdited=true; drawCover(novel); }
          parsed = r.chapters;
        } else {
          parsed = splitChapters(await file.text(), `Chương ${novel.chapters.length + 1}`);
        }
        const base = novel.chapters.length;
        novel.chapters.push(...parsed.map((c, i) => ({ id: `ch-${String(base + i + 1).padStart(4, '0')}-${uid().slice(-3)}`, title: c.title || `Chương ${base + i + 1}`, raw: c.raw, translated: '' })));
        await dbSaveNovel(novel);
        renderChaptersTab(novel);
        document.querySelector('.tab[data-tab="chapters"]').click();
        $('epub-import-status').textContent = '';
        showToast(`📂 Đã thêm ${parsed.length} chương!`);
      } catch (err) {
        $('epub-import-status').textContent = `❌ ${err.message}`;
      }
      e.target.value = '';
    });

    // Novel detail tabs & search
    $('btn-back-library').addEventListener('click', () => { renderLibrary(); switchView('view-library'); });
    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        if (btn.dataset.tab === 'cast') drawCast(getNovel(state.currentNovelId));
        $(`tab-${btn.dataset.tab}`).classList.add('active');
      });
    });

    $('btn-novel-continue').addEventListener('click', () => {
      const n = getNovel(state.currentNovelId);
      if (n?.lastChapterId) openReader(n.id, n.lastChapterId);
    });
    $('btn-sort-chapters').addEventListener('click', async () => {
      const n = getNovel(state.currentNovelId);
      if (!n) return;
      state.chapterSortDesc = !state.chapterSortDesc;
      sortChaptersInPlace(n.chapters);
      await dbSaveNovel(n);
      renderChaptersTab(n);
    });
    $('chapter-search').addEventListener('input', () => {
      const n = getNovel(state.currentNovelId);
      if (n) renderChaptersTab(n);
    });

    $('btn-global-search').addEventListener('click', () => {
      const n = getNovel(state.currentNovelId);
      const q = $('global-search-input').value.trim().toLowerCase();
      const resEl = $('global-search-results');
      resEl.innerHTML = '';
      if (!n || !q) return;
      let hits = 0;
      for (const c of n.chapters || []) {
        const hay = (c.translated || c.raw || '');
        const pos = hay.toLowerCase().indexOf(q);
        if (pos !== -1) {
          hits++;
          const snippet = hay.slice(Math.max(0, pos - 40), pos + 80).replace(/\n+/g, ' ');
          const row = document.createElement('div');
          row.className = 'chapter-item';
          row.innerHTML = `<div class="chapter-title">${escapeHtml(c.title)}</div><div class="muted small">…${escapeHtml(snippet)}…</div>`;
          row.addEventListener('click', () => openReader(n.id, c.id));
          resEl.appendChild(row);
          if (hits >= 40) break;
        }
      }
      if (!hits) resEl.innerHTML = '<p class="muted small">Không tìm thấy kết quả.</p>';
    });

    // Import text & batch translate
    const addTextChapters = async (translateNow) => {
      const n = getNovel(state.currentNovelId);
      const raw = $('import-text').value.trim();
      if (!n || !raw) { showToast('Nhập nội dung truyện'); return; }
      const split = splitChapters(raw, $('import-title').value.trim() || `Chương ${n.chapters.length + 1}`);
      const added = split.map((s, i) => ({ id: uid(), title: s.title || `Chương ${n.chapters.length + i + 1}`, raw: s.raw, translated: '' }));
      n.chapters.push(...added);
      await dbSaveNovel(n);
      $('import-title').value = ''; $('import-text').value = '';
      renderChaptersTab(n);
      document.querySelector('.tab[data-tab="chapters"]').click();
      showToast(`Đã thêm ${added.length} chương`);
      if (translateNow) await runBatchTranslate(n, added);
    };
    $('btn-add-only').addEventListener('click', () => addTextChapters(false));
    $('btn-add-and-translate').addEventListener('click', () => addTextChapters(true));
    $('btn-batch-translate').addEventListener('click', async () => {
      const n = getNovel(state.currentNovelId);
      const pending = (n?.chapters || []).filter((c) => !c.translated);
      if (!pending.length) { showToast('Tất cả chương đã dịch!'); return; }
      await runBatchTranslate(n, pending);
    });
    $('btn-batch-cancel').addEventListener('click', () => { state.batchCancel = true; });

    // Glossary
    $('btn-add-glossary').addEventListener('click', async () => {
      const n = getNovel(state.currentNovelId);
      const src = $('glossary-src').value.trim();
      const dst = $('glossary-dst').value.trim();
      if (!n || !src || !dst) return;
      const prev = (n.glossary || []).find((g) => g.src === src);
      const now = Math.max(Date.now(), Number(prev?.updatedAt || 0) + 1);
      n.glossary = mergeGlossaryEntries(n.glossary || [], [{ src, dst, updatedAt: now }], 0).merged;
      await dbSaveNovel(n);
      $('glossary-src').value = ''; $('glossary-dst').value = '';
      renderGlossaryTab(n);
    });
    $('btn-add-glossary-bulk').addEventListener('click', async () => {
      const n = getNovel(state.currentNovelId);
      if (!n) return;
      const incoming = [];
      const maxExisting = (n.glossary || []).reduce((m, g) => Math.max(m, Number(g.updatedAt || 0)), 0);
      const now = Math.max(Date.now(), maxExisting + 1);
      for (const line of $('glossary-bulk').value.split(/\r?\n/)) {
        const sep = line.includes('=') ? line.indexOf('=') : line.indexOf(':');
        if (sep > 0) {
          const src = line.slice(0, sep).trim();
          const dst = line.slice(sep + 1).trim();
          if (src && dst) incoming.push({ src, dst, updatedAt: now });
        }
      }
      n.glossary = mergeGlossaryEntries(n.glossary || [], incoming, now).merged;
      await dbSaveNovel(n); $('glossary-bulk').value = ''; renderGlossaryTab(n);
      showToast(`Đã thêm ${incoming.length} từ`);
    });

    // Reader controls & Paragraph Context Actions
    $('btn-reader-back').addEventListener('click', () => { saveCurrentScrollPosition(true); openNovelDetail(state.currentNovelId); });
    $('btn-reader-tts').addEventListener('click', () => startListening(state.currentNovelId, state.currentChapterId));
    $('btn-reader-toggle-src').addEventListener('click', () => {
      const n = getNovel(state.currentNovelId);
      const c = getChapter(n, state.currentChapterId);
      if (!c?.translated) { showToast('Chương chưa có bản dịch'); return; }
      state.showRawInReader = !state.showRawInReader;
      renderReaderContent(n, c);
    });
    $('btn-reader-appearance').addEventListener('click', () => openModal('modal-appearance'));

    // Conflict buttons
    $('btn-keep-local-ver').addEventListener('click', async () => {
      const n = getNovel(state.currentNovelId);
      const c = getChapter(n, state.currentChapterId);
      if (!c) return;
      delete c.conflictTranslation; delete c.conflictTitle; delete c.conflictTranslatedAt;
      c.translatedAt = Date.now(); c.localEdited = true;
      await dbSaveNovel(n);
      renderReaderContent(n, c);
      showToast('Đã giữ bản dịch trên máy');
    });
    $('btn-use-cloud-ver').addEventListener('click', async () => {
      const n = getNovel(state.currentNovelId);
      const c = getChapter(n, state.currentChapterId);
      if (!c?.conflictTranslation) return;
      c.translated = c.conflictTranslation;
      if (c.conflictTitle) c.title = c.conflictTitle;
      c.translatedAt = c.conflictTranslatedAt || Date.now();
      c.localEdited = false;
      delete c.conflictTranslation; delete c.conflictTitle; delete c.conflictTranslatedAt;
      await dbSaveNovel(n);
      renderReaderContent(n, c);
      showToast('Đã cập nhật theo bản GitHub');
    });

    // Tap paragraph while bars visible -> show Bookmark / Note / Listen from here; else toggle bars
    $('reader-content-wrap').addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      const para = e.target.closest('#reader-body p, #reader-body .quote-line');
      if (para && state.barsVisible) {
        const nodes = Array.from(document.querySelectorAll('#reader-body p, #reader-body .quote-line'));
        const idx = nodes.indexOf(para);
        if (idx !== -1) {
          hideParaActions();
          state.selectedParaIdx = idx;
          para.classList.add('para-selected');
          $('para-action-bar').classList.remove('hidden');
          return;
        }
      }
      hideParaActions();
      setBarsVisible(!state.barsVisible);
    });
    $('btn-para-close').addEventListener('click', hideParaActions);
    $('btn-para-bookmark').addEventListener('click', async () => {
      if (state.selectedParaIdx < 0) return;
      const n = getNovel(state.currentNovelId);
      const c = getChapter(n, state.currentChapterId);
      const nodes = document.querySelectorAll('#reader-body p, #reader-body .quote-line');
      const snippet = (nodes[state.selectedParaIdx]?.textContent || '').trim().slice(0, 100);
      await dbPut('bookmarks', { id: uid(), novelId: n.id, chapterId: c.id, chapterTitle: c.title, paraIdx: state.selectedParaIdx, snippet, note: '', createdAt: Date.now() });
      state.bookmarks = await dbGetAll('bookmarks');
      hideParaActions();
      showToast('🔖 Đã đánh dấu đoạn văn');
    });
    $('btn-para-note').addEventListener('click', async () => {
      if (state.selectedParaIdx < 0) return;
      const note = prompt('Nhập ghi chú cho đoạn này:');
      if (note === null) return;
      const n = getNovel(state.currentNovelId);
      const c = getChapter(n, state.currentChapterId);
      const nodes = document.querySelectorAll('#reader-body p, #reader-body .quote-line');
      const snippet = (nodes[state.selectedParaIdx]?.textContent || '').trim().slice(0, 100);
      await dbPut('bookmarks', { id: uid(), novelId: n.id, chapterId: c.id, chapterTitle: c.title, paraIdx: state.selectedParaIdx, snippet, note: note.trim(), createdAt: Date.now() });
      state.bookmarks = await dbGetAll('bookmarks');
      hideParaActions();
      showToast('📝 Đã lưu ghi chú');
    });
    $('btn-para-listen').addEventListener('click', () => {
      const idx = state.selectedParaIdx;
      hideParaActions();
      if (idx >= 0) startListening(state.currentNovelId, state.currentChapterId, idx);
    });

    // Quick TOC Drawer
    const renderDrawer = () => {
      const n = getNovel(state.currentNovelId);
      if (!n) return;
      const q = ($('drawer-chapter-search').value || '').trim().toLowerCase();
      const el = $('drawer-chapter-list');
      el.innerHTML = '';
      (n.chapters || []).forEach((c, i) => {
        if (q && !c.title.toLowerCase().includes(q) && !String(i + 1).includes(q)) return;
        const isCur = c.id === state.currentChapterId;
        const item = document.createElement('div');
        item.className = `drawer-item ${isCur ? 'is-current' : ''}`;
        item.innerHTML = `<span class="drawer-item-text">${i + 1}. ${escapeHtml(c.title)}</span>`;
        item.addEventListener('click', () => {
          $('reader-toc-drawer').classList.add('hidden');
          if (!isCur) openReader(n.id, c.id);
        });
        el.appendChild(item);
      });
    };
    $('btn-reader-toc').addEventListener('click', () => {
      $('drawer-chapter-search').value = '';
      renderDrawer();
      $('reader-toc-drawer').classList.remove('hidden');
      requestAnimationFrame(() => $('drawer-chapter-list').querySelector('.is-current')?.scrollIntoView({ block: 'center' }));
    });
    $('btn-close-drawer').addEventListener('click', () => $('reader-toc-drawer').classList.add('hidden'));
    $('drawer-backdrop').addEventListener('click', () => $('reader-toc-drawer').classList.add('hidden'));
    $('drawer-chapter-search').addEventListener('input', renderDrawer);

    // Scroll & Auto-Scroll & Swipe
    const scroller = $('reader-scroll-area');
    let scrollSaveTimer = null;
    let lastUi = 0;
    let lastSync = 0;
    let swX = 0, swY = 0, swT = 0;

    scroller.addEventListener('touchstart', (e) => {
      userManualScrollAt = Date.now();
      if (e.touches.length === 1) { swX = e.touches[0].clientX; swY = e.touches[0].clientY; swT = Date.now(); }
      if (state.autoScroll.active) { clearTimeout(state.autoScroll.resumeTimer); state.autoScroll.touching = true; }
    }, { passive: true });
    scroller.addEventListener('wheel', () => { userManualScrollAt = Date.now(); }, { passive: true });
    scroller.addEventListener('touchend', (e) => {
      if (e.changedTouches.length === 1) {
        const dx = e.changedTouches[0].clientX - swX;
        const dy = e.changedTouches[0].clientY - swY;
        if (Date.now() - swT < 500 && Math.abs(dx) > 80 && Math.abs(dx) > Math.abs(dy) * 2.2) {
          navigateChapter(dx < 0 ? 1 : -1);
        }
      }
      if (state.autoScroll.active && state.autoScroll.touching) {
        state.autoScroll.resumeTimer = setTimeout(() => {
          state.autoScroll.exactTop = scroller.scrollTop;
          state.autoScroll.touching = false;
          state.autoScroll.lastTime = performance.now();
        }, 700);
      }
      saveCurrentScrollPosition(false);
    }, { passive: true });
    scroller.addEventListener('scroll', () => {
      if (state.restoringScroll) return;
      const now = performance.now();
      if (now - lastUi >= 200) {
        lastUi = now;
        updateReaderProgressUI();
        const max = scroller.scrollHeight - scroller.clientHeight;
        if (max > 0 && scroller.scrollTop / max >= 0.25) maybePreTranslateNextChapter();
      }
      if (now - lastSync >= 1200) { lastSync = now; saveCurrentScrollPosition(false); }
      clearTimeout(scrollSaveTimer);
      scrollSaveTimer = setTimeout(() => saveCurrentScrollPosition(true), 5000);
    }, { passive: true });

    $('autoscroll-pill').addEventListener('click', () => {
      if (!state.autoScroll.active) return;
      state.autoScroll.pausedByUser = !state.autoScroll.pausedByUser;
      state.autoScroll.exactTop = scroller.scrollTop;
      state.autoScroll.lastTime = performance.now();
      updateAutoScrollPill();
    });
    $('reader-progress-slider').addEventListener('input', (e) => {
      const max = scroller.scrollHeight - scroller.clientHeight;
      const t = Math.round((Number(e.target.value) / 100) * max);
      scroller.scrollTop = t; state.autoScroll.exactTop = t;
    });
    $('btn-toggle-autoscroll').addEventListener('click', () => state.autoScroll.active ? stopAutoScroll() : startAutoScroll());
    const applySpd = (v) => {
      const c = Math.min(100, Math.max(1, Number(v) || 25));
      settings.autoScrollSpeed = c; $('autoscroll-speed').value = c; $('autoscroll-speed-val').textContent = `${c}%`;
      saveSettings();
    };
    $('autoscroll-speed').addEventListener('input', (e) => applySpd(e.target.value));
    $('btn-speed-down').addEventListener('click', () => applySpd((Number(settings.autoScrollSpeed) || 25) - 1));
    $('btn-speed-up').addEventListener('click', () => applySpd((Number(settings.autoScrollSpeed) || 25) + 1));
    $('chk-auto-next').addEventListener('change', (e) => { settings.autoNext = e.target.checked; saveSettings(); });
    $('sleep-timer-select').addEventListener('change', (e) => setSleepTimer(e.target.value));
    $('mp-sleep-timer')?.addEventListener('change', (e) => setSleepTimer(e.target.value));

    $('btn-prev-chapter').addEventListener('click', () => navigateChapter(-1));
    $('btn-end-prev').addEventListener('click', () => navigateChapter(-1));
    $('btn-next-chapter').addEventListener('click', () => navigateChapter(1));
    $('btn-end-next').addEventListener('click', () => navigateChapter(1));
    $('btn-translate-current').addEventListener('click', async () => {
      const n = getNovel(state.currentNovelId);
      const c = getChapter(n, state.currentChapterId);
      if (!n || !c) return;
      $('btn-translate-current').disabled = true;
      $('btn-translate-current').textContent = '⏳ Đang dịch…';
      try {
        await translateChapter(n, c);
        state.showRawInReader = false;
        renderReaderContent(n, c);
        showToast('Biên dịch hoàn tất!');
      } catch (err) {
        showToast(`Lỗi dịch: ${err.message}`, 4000);
      } finally {
        $('btn-translate-current').disabled = false;
        $('btn-translate-current').textContent = c.translated ? '✨ Dịch lại' : '✨ Biên dịch';
      }
    });

    // Mini-player bindings
    $('mp-btn-expand').addEventListener('click', () => {
      const exp = $('mp-expanded');
      exp.classList.toggle('hidden');
      $('mp-btn-expand').textContent = exp.classList.contains('hidden') ? '⌃' : '⌄';
    });
    $('mp-btn-close').addEventListener('click', () => stopAndDisposePlayer(true));
    $('mp-btn-stop-build').addEventListener('click', () => {
      if (state.player.track) {
        state.player.track.close();
        $('mp-btn-stop-build').classList.add('hidden');
        if (!state.autoScroll.active) releaseWakeLock();
        setPlayerStatus('Đã dừng tạo và giải phóng RAM', false);
        showToast('Đã dừng tạo giọng & giải phóng bộ nhớ');
      }
    });
    $('mp-btn-playpause').addEventListener('click', () => {
      const t = state.player.track;
      if (!t) {
        if (state.player.novelId && state.player.chapterId) startListening(state.player.novelId, state.player.chapterId);
        return;
      }
      if (t.paused || t.needsTap) { stopLocalPreview(); t.play(); }
      else t.pause();
    });
    $('mp-btn-back15').addEventListener('click', () => {
      if (state.player.track?.isSystem) state.player.track.step(-1);
      else state.player.track?.seek((state.player.audio.currentTime || 0) - 15);
    });
    $('mp-btn-fwd15').addEventListener('click', () => {
      if (state.player.track?.isSystem) state.player.track.step(1);
      else state.player.track?.seek((state.player.audio.currentTime || 0) + 15);
    });
    $('mp-btn-prev').addEventListener('click', () => switchPlayerChapter(-1));
    $('mp-btn-next').addEventListener('click', () => switchPlayerChapter(1));
    $('mp-btn-download').addEventListener('click', () => {
      const f = state.player.track?.file;
      if (!f) { showToast('Chưa có âm thanh sẵn sàng để tải'); return; }
      const url = URL.createObjectURL(f);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(state.player.chapterTitle || 'chuong').replace(/[^\p{L}\p{N}_-]+/gu, '_')}.wav`;
      a.click();
      URL.revokeObjectURL(url);
    });
    $('mp-voice-select').addEventListener('change', (e) => {
      settings.ttsVoice = e.target.value;
      if (settings.ttsVoice !== 'diem-dam') Speech.disposeLocalVoice();
      saveSettings();
      if (state.player.novelId && state.player.chapterId) {
        startListening(state.player.novelId, state.player.chapterId);
      }
    });
    $('mp-rate').addEventListener('input', (e) => {
      settings.ttsRate = Number(e.target.value);
      $('mp-rate-val').textContent = `${settings.ttsRate.toFixed(1)}×`;
      saveSettings();
      if (state.player.audio) state.player.audio.playbackRate = settings.ttsRate;
    });
    $('mp-btn-sample').addEventListener('click', async () => {
      const voice = $('mp-voice-select').value;
      stopLocalPreview();
      const generation = previewGeneration;
      const current = state.player.track;
      if (current && (current.busy || !current.paused)) {
        showToast('Hãy đợi tạo xong và tạm dừng chương trước khi nghe thử.', 3500);
        return;
      }
      if (voice === 'system') {
        if (!('speechSynthesis' in window)) { showToast('Trình duyệt không hỗ trợ giọng máy'); return; }
        window.speechSynthesis.cancel();
        const utt = new SpeechSynthesisUtterance('Xin chào, đây là giọng đọc miễn phí của máy.');
        const voices = window.speechSynthesis.getVoices?.() || [];
        const vi = voices.find((v) => /vi/i.test(v.lang));
        if (vi) utt.voice = vi;
        utt.lang = vi?.lang || 'vi-VN';
        utt.rate = settings.ttsRate || 1.0;
        previewUtterance = utt;
        utt.onend = utt.onerror = () => {
          if (previewUtterance === utt) previewUtterance = null;
        };
        window.speechSynthesis.speak(utt);
        setPlayerStatus('Đang phát mẫu giọng máy', true);
        return;
      }
      if (voice.startsWith('ai:')) {
        try {
          checkAndConsumeGeminiTTSQuota();
          const data = await Speech.geminiTTS('Xin chào, đây là giọng đọc thử nghiệm.', voice.replace(/^ai:/, ''), settings.apiKey);
          if (generation !== previewGeneration) return;
          const url = URL.createObjectURL(Speech.wav([data.body], data.rate));
          const a = new Audio(url);
          localPreview = { audio: a, url };
          a.onended = a.onerror = () => { if (localPreview?.audio === a) stopLocalPreview(); };
          await a.play();
        } catch (err) {
          if (generation === previewGeneration) {
            stopLocalPreview();
            showToast(err.message, 3500);
          }
        }
        return;
      }
      setPlayerStatus('Đang tạo mẫu nghe thử Điềm Đạm…', false);
      const lv = Speech.acquireLocalVoice((s) => setPlayerStatus(s, false));
      try {
        if (!lv.pending) previewVoice = lv;
        const res = await lv.read('Xin chào, đây là giọng Điềm Đạm nam ấm.', (s) => setPlayerStatus(s, false));
        if (generation !== previewGeneration) return;
        previewVoice = null;
        const url = URL.createObjectURL(Speech.wav([res.body], res.rate));
        const a = new Audio(url);
        localPreview = { audio: a, url };
        a.onended = a.onerror = () => {
          if (localPreview?.audio === a) stopLocalPreview();
        };
        try { await a.play(); }
        catch (err) {
          if (localPreview?.audio === a) stopLocalPreview();
          throw err;
        }
        if (localPreview?.audio === a) setPlayerStatus('Đang phát mẫu nghe thử', true);
      } catch (err) {
        if (generation === previewGeneration && err.name !== 'AbortError') showToast(err.message, 3500);
      } finally {
        if (generation === previewGeneration) previewVoice = null;
      }
    });

    // Appearance modal
    const applyPreserving = () => {
      const oldMax = scroller.scrollHeight - scroller.clientHeight;
      const pct = oldMax > 0 ? scroller.scrollTop / oldMax : 0;
      saveSettings(); applyAppearance();
      requestAnimationFrame(() => {
        const newMax = scroller.scrollHeight - scroller.clientHeight;
        if (newMax > 0 && pct > 0) { scroller.scrollTop = Math.round(pct * newMax); state.autoScroll.exactTop = scroller.scrollTop; }
      });
    };
    document.querySelectorAll('.theme-chip').forEach((b) => b.addEventListener('click', () => { settings.theme = b.dataset.themePick; saveSettings(); applyAppearance(); }));
    $('range-font-size').addEventListener('input', (e) => { settings.fontSize = Number(e.target.value); applyPreserving(); });
    $('range-line-height').addEventListener('input', (e) => { settings.lineHeight = Number(e.target.value); applyPreserving(); });
    $('range-para-gap').addEventListener('input', (e) => { settings.paraGap = Number(e.target.value); applyPreserving(); });
    $('range-brightness').addEventListener('input', (e) => { settings.brightness = Number(e.target.value); saveSettings(); applyAppearance(); });
    $('select-font-family').addEventListener('change', (e) => { settings.fontFamily = e.target.value; applyPreserving(); });
    $('select-reader-padding').addEventListener('change', (e) => { settings.readerPadding = e.target.value; applyPreserving(); });
    $('chk-text-indent').addEventListener('change', (e) => { settings.textIndent = e.target.checked; applyPreserving(); });

    document.querySelectorAll('.modal-close').forEach((b) => b.addEventListener('click', () => closeModal(b.dataset.close)));
    document.querySelectorAll('.modal-backdrop').forEach((b) => b.addEventListener('click', () => b.closest('.modal').classList.add('hidden')));

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        saveCurrentScrollPosition(true);
        if ((settings.lastProgressAt || 0) > 0) syncGistPush(true);
        releaseWakeLock();
      } else {
        if (location.protocol.startsWith('http')) syncGistPull(true);
        if (needsScreenAwake()) requestWakeLock();
      }
    });
    window.addEventListener('online', () => {
      try {
        if (localStorage.getItem(GIST_PENDING_KEY) === '1') syncGistPush(true);
      } catch {}
    });
    window.addEventListener('pagehide', () => {
      saveCurrentScrollPosition(true);
      if ((settings.lastProgressAt || 0) > 0) syncGistPush(true);
    });
  }

  async function runBatchTranslate(novel, list) {
    if (state.batchRunning) return;
    if (!settings.apiKey) { showToast('Nhập Gemini API Key trước'); return; }
    state.batchRunning = true; state.batchCancel = false;
    $('btn-batch-translate').disabled = true;
    $('btn-batch-cancel').classList.remove('hidden');
    $('batch-progress').classList.remove('hidden');
    let done = 0;
    for (const c of list) {
      if (state.batchCancel) break;
      $('batch-progress').textContent = `Đang dịch ${done + 1}/${list.length}: ${c.title}…`;
      try {
        await translateChapter(novel, c);
        done++;
        renderChaptersTab(novel);
        if (!state.batchCancel && done < list.length) await new Promise((r) => setTimeout(r, 1200));
      } catch (err) {
        showToast(`Dừng dịch: ${err.message}`, 4000);
        break;
      }
    }
    state.batchRunning = false;
    $('btn-batch-translate').disabled = false;
    $('btn-batch-cancel').classList.add('hidden');
    $('batch-progress').classList.add('hidden');
    showToast(`Đã dịch ${done}/${list.length} chương`);
  }

  async function init() {
    applyAppearance();
    bindEvents();
    purgeDeprecatedVoiceCaches();
    if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
    if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
    try {
      db = await openDB();
      await migrateFromV1IfNeeded();
      await pruneAudioCache();
      // Purge legacy 16 kHz diem-dam audio chunks (from old 25hours_single model) so new 22050 Hz voice never mixes rates
      try {
        for (const rec of await dbGetAll('tts_audio')) {
          if (rec && String(rec.key || '').includes('diem-dam') && Number(rec.rate) === 16000) {
            await dbDelete('tts_audio', rec.key);
          }
        }
      } catch {}
      state.novels = (await dbGetAll('novels')).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      state.bookmarks = await dbGetAll('bookmarks');
      state.trash = await dbGetAll('trash');
      renderLibrary();
      if (location.protocol.startsWith('http')) {
        syncFromCloud(true).then(() => syncGistPull(true));
      }
    } catch (err) {
      showToast(`Lỗi bộ nhớ: ${err.message}`, 4000);
    }
  }

  init();
})();
