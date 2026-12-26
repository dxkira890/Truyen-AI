/* Truyện AI v2 • Local Speech Engine ("Điềm Đạm · Nam ấm") & Long Audio Track Builder */
(function (root) {
  'use strict';

  function clean(text) {
    return String(text || '')
      .normalize('NFC')
      .replace(/\[\[IMG:[^\]]+\]\]/g, '')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/[*_~`#>+=|✦•·]+/g, ' ')
      .replace(/[\[\]【】「」『』]/g, ' ')
      .replace(/[-–—]{3,}/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function group(nodes, maxChars = 420, firstMaxChars = maxChars) {
    const chunks = [];
    let chunk = null;
    const limitFor = () => (chunks.length === 0 || (chunks.length === 1 && chunk === chunks[0]) ? firstMaxChars : maxChars);
    nodes.forEach((node, i) => {
      let rest = clean(node.textContent);
      while (rest) {
        const curMax = chunks.length === 0 ? firstMaxChars : maxChars;
        let end = Math.min(rest.length, curMax);
        if (end < rest.length) {
          const prefix = rest.slice(0, end);
          const match = [...prefix.matchAll(/[.?!…,;:]\s/g)].pop();
          const cut = match && match.index > curMax * 0.45 ? match.index + 1 : prefix.lastIndexOf(' ');
          if (cut > curMax * 0.3) end = cut;
          if (/[\uD800-\uDBFF]/.test(rest[end - 1])) end--;
        }
        const part = rest.slice(0, end).trim();
        rest = rest.slice(end).trim();
        if (!part) continue;
        const activeMax = limitFor();
        if (!chunk || chunk.text.length + 1 + part.length > activeMax) {
          chunk = { start: i, end: i, text: '', offsets: [] };
          chunks.push(chunk);
        }
        if (chunk.text) chunk.text += '\n';
        const startChar = chunk.text.length;
        chunk.text += part;
        chunk.end = i;
        chunk.offsets.push({ node: i, startChar, endChar: chunk.text.length });
      }
    });
    return chunks;
  }

  function wav(parts, rate = 16000) {
    const size = parts.reduce((a, b) => a + b.size, 0);
    if (!size || size > 0xffffffff - 36 || size % 2) throw Error('Dữ liệu âm thanh không hợp lệ.');
    const head = new DataView(new ArrayBuffer(44));
    const tag = (pos, s) => { for (let i = 0; i < s.length; i++) head.setUint8(pos + i, s.charCodeAt(i)); };
    tag(0, 'RIFF'); head.setUint32(4, size + 36, true); tag(8, 'WAVE'); tag(12, 'fmt ');
    head.setUint32(16, 16, true); head.setUint16(20, 1, true); head.setUint16(22, 1, true);
    head.setUint32(24, rate, true); head.setUint32(28, rate * 2, true);
    head.setUint16(32, 2, true); head.setUint16(34, 16, true); tag(36, 'data'); head.setUint32(40, size, true);
    return new Blob([head, ...parts], { type: 'audio/wav' });
  }

  async function pcm(blob, rate = 24000) {
    const buf = await blob.arrayBuffer();
    const dv = new DataView(buf);
    const tag = (pos) => String.fromCharCode(...new Uint8Array(buf, pos, 4));
    if (buf.byteLength < 4) throw Error('Đoạn âm thanh trống.');
    if (tag(0) !== 'RIFF') {
      if (/wav|mpeg|mp3|ogg|webm/i.test(blob.type) || buf.byteLength % 2) throw Error('Cần âm thanh WAV hoặc PCM 16 bit.');
      return { body: blob, rate };
    }
    let fmt = false;
    for (let pos = 12; pos + 8 <= buf.byteLength;) {
      const size = dv.getUint32(pos + 4, true);
      const key = tag(pos);
      pos += 8;
      if (key === 'fmt ' && size >= 16 && pos + 16 <= buf.byteLength) {
        fmt = dv.getUint16(pos, true) === 1 && dv.getUint16(pos + 2, true) === 1 && dv.getUint16(pos + 14, true) === 16;
        rate = dv.getUint32(pos + 4, true);
      }
      if (key === 'data' && fmt && rate > 0 && size > 0 && pos + size <= buf.byteLength) {
        return { body: blob.slice(pos, pos + size), rate };
      }
      pos += size + (size % 2);
    }
    throw Error('Tệp WAV lỗi hoặc không phải âm thanh mono 16 bit.');
  }

  function fingerprint(s) {
    let a = 5381, b = 2166136261;
    for (let i = 0; i < s.length; i++) {
      a = ((a << 5) + a) ^ s.charCodeAt(i);
      b = Math.imul(b ^ s.charCodeAt(i), 16777619);
    }
    return (a >>> 0).toString(36) + '-' + (b >>> 0).toString(36) + '-' + s.length;
  }

  async function geminiTTS(text, voice, key, signal) {
    if (!key) throw Error('Cần Gemini API Key để tạo thêm giọng này.');
    const model = 'gemini-2.5-flash-preview-tts';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`;
    const res = await fetch(url, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: `Đọc diễn cảm bằng tiếng Việt đoạn truyện sau, giữ nguyên từng chữ:\n\n${text}` }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } }
        }
      })
    });
    if (!res.ok) {
      let msg = `Gemini chưa tạo được giọng (HTTP ${res.status}).`;
      if (res.status === 429) msg = 'Gemini đang giới hạn lượt (HTTP 429). Đã dừng tự gọi lại.';
      if ([400, 401, 403, 404].includes(res.status)) msg = `Kiểm tra khóa hoặc quyền dùng Gemini TTS (HTTP ${res.status}).`;
      const err = Error(msg);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    const part = data?.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
    if (!part) throw Error('Gemini không trả về dữ liệu âm thanh.');
    const bin = atob(part.inlineData.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const mime = part.inlineData.mimeType || 'audio/L16';
    const rate = Number(mime.match(/rate=(\d+)/i)?.[1]) || 24000;
    return pcm(new Blob([bytes], { type: mime }), rate);
  }

  let sharedVoice = null;

  class LocalVoice {
    constructor(status) {
      this.status = status || (() => {});
      this.id = 0;
      this.worker = null;
      this.pending = null;
      this.timer = null;
      this.idleTimer = null;
    }
    setStatus(fn) {
      this.status = fn || (() => {});
    }
    touchIdle() {
      clearTimeout(this.idleTimer);
      // Auto-release RAM after 5 minutes of complete inactivity
      this.idleTimer = setTimeout(() => {
        if (!this.pending) this.close();
      }, 300000);
    }
    cancel() {
      clearTimeout(this.timer);
      this.id++;
      if (this.pending) {
        const rej = this.pending.reject;
        this.pending = null;
        rej(new DOMException('Đã hủy tạo giọng.', 'AbortError'));
      }
      this.touchIdle();
    }
    read(text, statusFn) {
      if (this.pending) return Promise.reject(new DOMException('Đang tạo giọng, vui lòng thử lại sau.', 'InvalidStateError'));
      if (statusFn) this.status = statusFn;
      clearTimeout(this.idleTimer);
      if (!this.worker) {
        if (!root.Worker) return Promise.reject(Error('Trình duyệt cần hỗ trợ Web Worker.'));
        this.worker = new Worker('./voice-worker.js');
        this.worker.onmessage = ({ data }) => {
          if (data.status) { this.status(data.status); return; }
          if (data.id !== this.id || !this.pending) return;
          const { resolve, reject } = this.pending;
          this.pending = null;
          clearTimeout(this.timer);
          this.touchIdle();
          if (data.error) reject(Error(data.error));
          else resolve({ body: new Blob([data.pcm]), rate: Number(data.rate) || 22050 });
        };
        this.worker.onerror = () => this.close(Error('Không khởi chạy được bộ giọng Điềm Đạm.'));
      }
      const reqId = ++this.id;
      return new Promise((resolve, reject) => {
        this.pending = { resolve, reject };
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          if (this.pending) {
            const r = this.pending.reject;
            this.pending = null;
            this.close();
            r(Error('Tạo giọng quá thời gian. Vui lòng thử lại.'));
          }
        }, 180000);
        this.worker.postMessage({ id: reqId, text });
      });
    }
    close(err) {
      clearTimeout(this.timer);
      clearTimeout(this.idleTimer);
      this.id++;
      if (this.pending) {
        const rej = this.pending.reject;
        this.pending = null;
        rej(err || new DOMException('Đã đóng bộ giọng.', 'AbortError'));
      }
      if (this.worker) {
        try { this.worker.terminate(); } catch {}
        this.worker = null;
      }
    }
  }

  function acquireLocalVoice(status) {
    if (!sharedVoice) sharedVoice = new LocalVoice(status);
    else if (!sharedVoice.pending) sharedVoice.setStatus(status);
    return sharedVoice;
  }

  function disposeLocalVoice() {
    if (sharedVoice) {
      sharedVoice.close();
      sharedVoice = null;
    }
  }

  class Track {
    constructor(audio, groupChunks, opts) {
      this.a = audio;
      this.group = groupChunks;
      this.o = opts;
      this.local = opts.voice === 'diem-dam';
      this.worker = this.local ? acquireLocalVoice(opts.status) : null;
      this.ctrl = new AbortController();
      this.parts = [];
      this.next = 0;
      this.shown = 0;
      this.total = 0;
      this.shownEnd = 0;
      this.rate = 0;
      this.exact = 0;
      this.url = null;
      this.file = null;
      this.busy = false;
      this.stopped = false;
      this.paused = Boolean(opts.startPaused);
      this.waiting = false;
      this.ready = false;
      this.switching = false;
      this.needsTap = false;
      this.buildStartMs = performance.now();
      this.bindings = {
        timeupdate: () => this.tick(),
        ended: () => this.ended(),
        play: () => { if (!this.switching) { this.paused = false; this.o.playing(true); } },
        pause: () => { if (!this.switching && !this.a.ended) { this.paused = true; this.o.playing(false); } }
      };
      for (const [ev, fn] of Object.entries(this.bindings)) this.a.addEventListener(ev, fn);
    }

    async build() {
      if (this.busy || this.stopped || this.ready) return;
      this.busy = true;
      try {
        do {
          const ix = this.next;
          const seg = this.group[ix];
          const cacheKey = `${this.o.voice}:${fingerprint(seg.text)}`;
          let data = await this.o.get(cacheKey);
          if (this.stopped) return;
          if (!data?.body?.size || !data.rate) {
            if (this.local) {
              this.o.status(`Điềm Đạm đang tạo đoạn ${ix + 1}/${this.group.length}…`);
              data = await this.worker.read(seg.text, this.o.status);
            } else {
              if (this.shown && this.parts.length && !this.waiting) break;
              this.o.status(`Gemini đang tạo đoạn ${ix + 1}/${this.group.length}…`);
              data = await this.o.request(seg.text, this.ctrl.signal);
            }
            if (this.stopped) return;
            await this.o.store(cacheKey, data);
          }
          if (this.stopped) return;
          if (this.rate && this.rate !== data.rate) throw Error('Tần số âm thanh thay đổi giữa chương.');
          this.rate = data.rate;
          const duration = data.body.size / (2 * data.rate);
          this.parts.push({ seg, ix, blob: data.body, time: this.total, duration });
          this.total += duration;
          this.next++;
          this.ready = this.next >= this.group.length;
          if (this.ready && this.worker) this.worker.touchIdle();
          this.o.progress(this);
          const targetSec = Math.max(0, this.o.seconds || 0);
          if (!this.shown && (this.total > targetSec || this.ready)) {
            this.exact = Math.min(targetSec, Math.max(0, this.total - 0.1));
            this.mount();
          } else if (this.waiting || this.ready) {
            this.mount();
          }
        } while (!this.ready);
      } catch (err) {
        if (!this.stopped && err.name !== 'AbortError') this.fail(err);
      } finally {
        this.busy = false;
      }
    }

    mount() {
      if (this.stopped || this.shown === this.parts.length) return;
      const previous = this.url;
      const time = this.waiting ? this.shownEnd : (previous ? this.a.currentTime : this.exact);
      this.waiting = false;
      this.switching = true;
      this.shown = this.parts.length;
      this.shownEnd = this.total;
      this.file = wav(this.parts.map((p) => p.blob), this.rate);
      this.url = URL.createObjectURL(this.file);
      this.a.src = this.url;
      this.a.defaultPlaybackRate = this.o.rate();
      this.a.playbackRate = this.o.rate();
      this.a.currentTime = Math.max(0, time || 0);
      if (previous) URL.revokeObjectURL(previous);
      if (!this.paused) this.play();
      else this.switching = false;
      if (this.ready) this.o.ready(this);
    }

    play() {
      this.paused = false;
      this.needsTap = false;
      if (!this.url || this.waiting) { this.o.playing(true); return; }
      const url = this.url;
      this.a.play().then(() => {
        if (!this.stopped && this.url === url) {
          this.switching = false;
          this.paused = false;
          this.o.playing(true);
        }
      }).catch(() => {
        if (this.stopped || this.url !== url) return;
        this.switching = false;
        this.needsTap = true;
        this.paused = true;
        this.o.playing(false);
        this.o.status('Chạm Tiếp tục để cho phép phát âm thanh.');
      });
    }

    pause() {
      this.paused = true;
      this.a.pause();
      this.o.playing(false);
    }

    current() {
      const clock = this.a.currentTime || 0;
      const p = this.parts.find((part) => part.time + part.duration > clock) || this.parts[this.parts.length - 1];
      if (!p) return null;
      const seconds = Math.max(0, clock - p.time);
      const char = (seconds / p.duration) * p.seg.text.length;
      const node = (p.seg.offsets.find((z) => z.endChar > char) || p.seg.offsets[p.seg.offsets.length - 1]).node;
      return { seconds, clock, node, ix: p.ix };
    }

    tick() {
      if (this.stopped || !this.url) return;
      this.o.tick(this.current(), this);
    }

    seek(time) {
      if (!this.url || this.waiting || !Number.isFinite(time)) return;
      this.a.currentTime = Math.max(0, Math.min(time, this.shownEnd - 0.05));
      this.tick();
    }

    ended() {
      if (this.stopped || !this.a.ended) return;
      if (this.ready && this.shown === this.parts.length) {
        this.o.done();
        return;
      }
      this.waiting = true;
      if (this.shown < this.parts.length) this.mount();
      else {
        this.o.status('Đang chuẩn bị đoạn tiếp theo…');
        if (!this.busy) this.build();
      }
    }

    fail(error) {
      if (this.worker) this.worker.close();
      this.o.error(error, this.next);
    }

    close() {
      this.stopped = true;
      for (const [ev, fn] of Object.entries(this.bindings)) this.a.removeEventListener(ev, fn);
      this.ctrl.abort();
      if (this.worker) this.worker.cancel();
      this.a.pause();
      this.a.removeAttribute('src');
      this.a.load();
      if (this.url) URL.revokeObjectURL(this.url);
      this.url = null;
      this.file = null;
      this.parts = [];
    }
  }

  root.TruyenSpeech = { clean, group, pcm, wav, geminiTTS, fingerprint, LocalVoice, acquireLocalVoice, disposeLocalVoice, Track };
})(globalThis);
