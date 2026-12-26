/* Dedicated Web Worker for "Điềm Đạm · Nam ấm" (single local Vietnamese Piper model).
   Only static public assets are fetched. Story text and user credentials are never sent to external TTS APIs. */
'use strict';

const MODEL_SHA = '821096ee1f6d424fd9d1a0ff83fd851637e5ff880e8aaf3c5b53be87269a6e26';
const MODEL = 'https://huggingface.co/vnhellboy/vietnamese-piper-voices/resolve/main/vits-piper-vi_VN-diemdam-medium/vi_VN-diemdam-medium.onnx';
const MODEL_CFG = MODEL + '.json';
const PH = ['https://cdn.jsdelivr.net/npm/', 'https://unpkg.com/'].map(
  (base) => base + '@diffusionstudio/piper-wasm@1.0.0/build/piper_phonemize.'
);
const ORT = [
  'https://cdnjs.cloudflare.com/ajax/libs/onnxruntime-web/1.18.0/',
  'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.18.0/dist/'
];
const ASSETS_STORE = 'truyen-diem-dam-v2';

let session = null;
let phData = null;
let phWasm = null;
let phFiles = null;
let factory = null;
let phonemeMap = null;
let sampleRate = 22050;
let stage = '';
let cacheWarning = false;

const say = (status) => postMessage({ status, cacheWarning });

function fileDigest(buf) {
  const k = Uint32Array.of(
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  );
  const h = Uint32Array.of(
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
  );
  const r = (x, n) => (x >>> n) | (x << (32 - n));
  const w = new Uint32Array(64);
  const n = buf.byteLength;
  const end = n - (n % 64);
  const bytes = new DataView(buf);
  const tail = new Uint8Array(n - end < 56 ? 64 : 128);
  tail.set(new Uint8Array(buf, end));
  tail[n - end] = 128;
  const last = new DataView(tail.buffer);
  last.setUint32(tail.length - 4, n * 8);
  for (let start = 0; start < end + tail.length; start += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = start < end ? bytes.getUint32(start + i * 4) : last.getUint32(start - end + i * 4);
    }
    for (let i = 16; i < 64; i++) {
      const u = w[i - 15];
      const v = w[i - 2];
      w[i] = w[i - 16] + (r(u, 7) ^ r(u, 18) ^ (u >>> 3)) + w[i - 7] + (r(v, 17) ^ r(v, 19) ^ (v >>> 10));
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], z = h[7];
    for (let i = 0; i < 64; i++) {
      const x = z + (r(e, 6) ^ r(e, 11) ^ r(e, 25)) + ((e & f) ^ (~e & g)) + k[i] + w[i];
      const y = (r(a, 2) ^ r(a, 13) ^ r(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      z = g; g = f; f = e; e = (d + x) | 0; d = c; c = b; b = a; a = (x + y) | 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d;
    h[4] += e; h[5] += f; h[6] += g; h[7] += z;
  }
  return Array.from(h, (x) => x.toString(16).padStart(8, '0')).join('');
}

async function verified(buf, hash) {
  if (!hash) return true;
  if (!self.crypto?.subtle) return fileDigest(buf) === hash;
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('') === hash;
}

let assetStore = null;
async function openAssetStore() {
  try { return await caches.open(ASSETS_STORE); } catch {}
  try {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(ASSETS_STORE, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('files');
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('blocked'));
      req.onsuccess = () => resolve(req.result);
    });
    const run = (method, key, data) => new Promise((resolve, reject) => {
      const tx = db.transaction('files', method === 'get' ? 'readonly' : 'readwrite');
      const store = tx.objectStore('files');
      const req = method === 'put' ? store.put(data, key) : store[method](key);
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
    return {
      match: async (k) => { const b = await run('get', k); return b ? new Response(b) : null; },
      put: async (k, res) => run('put', k, await res.blob()),
      delete: (k) => run('delete', k)
    };
  } catch {
    cacheWarning = true;
    return null;
  }
}

async function load(urls, label, hash) {
  stage = label;
  const key = urls[0];
  let cache;
  try {
    cache = await (assetStore ||= openAssetStore());
    const hit = await cache?.match(key);
    if (hit) {
      const data = await hit.arrayBuffer();
      if (data.byteLength && await verified(data, hash)) return data;
      await cache.delete(key);
    }
  } catch { cacheWarning = true; }

  say(`Đang tải ${label} (nên dùng Wi-Fi)…`);
  for (const url of urls) {
    const ctrl = new AbortController();
    let timer;
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(() => ctrl.abort(), 45000);
    };
    try {
      reset();
      const res = await fetch(url, { signal: ctrl.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!res.ok || /text\/html/.test(res.headers.get('content-type') || '')) continue;
      const parts = [];
      let data;
      if (res.body) {
        const stream = res.body.getReader();
        let bytes = 0;
        let lastMB = 0;
        for (;;) {
          const { value, done } = await stream.read();
          if (done) break;
          reset();
          bytes += value.byteLength;
          if (bytes > 85000000) { await stream.cancel(); throw Error('Tệp quá lớn'); }
          parts.push(value);
          if (bytes >= (lastMB + 1) * 1e6) {
            lastMB = Math.floor(bytes / 1e6);
            say(`Đang tải ${label} · ${lastMB}${hash ? '/63' : ''} MB`);
          }
        }
        data = await new Blob(parts).arrayBuffer();
        parts.length = 0;
      } else {
        data = await res.arrayBuffer();
      }
      if (!data.byteLength || data.byteLength > 85000000 || !(await verified(data, hash))) continue;
      if (cache) {
        try { await cache.put(key, new Response(new Blob([data]))); } catch { cacheWarning = true; }
      }
      return data;
    } catch {} finally { clearTimeout(timer); }
  }
  throw Error(`Không tải được ${label}. Kiểm tra Wi-Fi và dung lượng máy rồi thử lại.`);
}

async function script(urls, label) {
  const data = await load(urls, label);
  const url = URL.createObjectURL(new Blob([data], { type: 'application/javascript' }));
  try { importScripts(url); } finally { URL.revokeObjectURL(url); }
}

async function start() {
  if (session) return;
  say('Đang khởi động giọng Điềm Đạm…');
  await script(ORT.map((b) => b + 'ort.wasm.min.js'), 'bộ chạy giọng');
  if (!self.ort) throw Error('Không mở được bộ chạy giọng. Hãy thử Chrome.');
  await script(PH.map((b) => b + 'js'), 'bộ phát âm');
  factory = self.createPiperPhonemize;
  if (typeof factory !== 'function') throw Error('Không mở được bộ phát âm.');
  phData = await load(PH.map((b) => b + 'data'), 'từ điển phát âm');
  phWasm = await load(PH.map((b) => b + 'wasm'), 'bộ tách âm');
  phFiles = {
    data: URL.createObjectURL(new Blob([phData])),
    wasm: URL.createObjectURL(new Blob([phWasm], { type: 'application/wasm' }))
  };
  const simd = WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]));
  const binary = simd ? 'ort-wasm-simd.wasm' : 'ort-wasm.wasm';
  const wasm = await load(ORT.map((b) => b + binary), 'bộ tổng hợp');
  const path = URL.createObjectURL(new Blob([wasm], { type: 'application/wasm' }));
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.simd = simd;
  ort.env.wasm.wasmPaths = { [binary]: path };
  const cfgBuf = await load([MODEL_CFG], 'bảng âm Điềm Đạm');
  const cfgJson = JSON.parse(new TextDecoder().decode(cfgBuf));
  phonemeMap = cfgJson.phoneme_id_map || null;
  sampleRate = Number(cfgJson?.audio?.sample_rate) || 22050;
  const model = await load([MODEL], 'giọng Điềm Đạm', MODEL_SHA);
  stage = 'khởi động mô hình';
  say('Đang nạp mô hình Điềm Đạm…');
  try {
    session = await ort.InferenceSession.create(new Uint8Array(model), {
      executionProviders: ['wasm'],
      enableCpuMemArena: false,
      enableMemPattern: false
    });
  } finally {
    URL.revokeObjectURL(path);
  }
}

async function pronounce(text) {
  const groups = [];
  const ph = await factory({
    noInitialRun: true,
    locateFile: (file) => phFiles[file.split('.').pop()] || file,
    wasmBinary: new Uint8Array(phWasm),
    getPreloadedPackage: () => phData.slice(0),
    print(line) {
      try {
        const parsed = JSON.parse(line);
        if (phonemeMap && Array.isArray(parsed.phonemes) && parsed.phonemes.length) {
          const bos = phonemeMap['^'] || [1];
          const eos = phonemeMap['$'] || [2];
          const pad = phonemeMap['_'] || [0];
          const ids = [...bos, ...pad];
          for (const sym of parsed.phonemes) {
            const mapped = phonemeMap[sym];
            if (!mapped) continue;
            for (const id of mapped) ids.push(id, ...pad);
          }
          ids.push(...eos);
          if (ids.length > 2) groups.push(ids);
        } else if (parsed.phoneme_ids?.length) {
          const safe = parsed.phoneme_ids.filter((id) => id >= 0 && id < 130);
          if (safe.length) groups.push(safe);
        }
      } catch {}
    },
    printErr() {}
  });
  ph.callMain(['-l', 'vi', '--input', JSON.stringify([{ text: text.trim() }]), '--espeak_data', '/espeak-ng-data']);
  if (!groups.length) throw Error('Bộ phát âm không đọc được đoạn này.');
  return groups;
}

async function synth(text) {
  const arrays = [];
  for (const ids of await pronounce(text)) {
    const feeds = {
      input: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]),
      input_lengths: new ort.Tensor('int64', BigInt64Array.of(BigInt(ids.length)), [1]),
      scales: new ort.Tensor('float32', Float32Array.of(0.667, 1.0, 0.8), [3])
    };
    if (session.inputNames.includes('sid')) {
      feeds.sid = new ort.Tensor('int64', BigInt64Array.of(0n), [1]);
    }
    const result = await session.run(feeds);
    const samples = (result.output || result[session.outputNames[0]]).data;
    if (!samples.length) throw Error('Mô hình trả về đoạn trống.');
    let peak = 0.01;
    for (let i = 0; i < samples.length; i++) peak = Math.max(peak, Math.abs(samples[i]));
    if (!Number.isFinite(peak)) throw Error('Không tạo được âm thanh.');
    const padSamples = Math.round(sampleRate * 0.12);
    const pcm = new Int16Array(samples.length + padSamples);
    const amp = 29200 / peak;
    for (let i = 0; i < samples.length; i++) pcm[i] = Math.round(samples[i] * amp);
    arrays.push(pcm);
    for (const tensor of Object.values(result)) tensor.dispose?.();
    // Brief CPU yield between sentences to keep phone cooler
    await new Promise((r) => setTimeout(r, 8));
  }
  const pcm = new Int16Array(arrays.reduce((s, a) => s + a.length, 0));
  let pos = 0;
  for (const part of arrays) { pcm.set(part, pos); pos += part.length; }
  return pcm.buffer;
}

self.onmessage = async ({ data }) => {
  try {
    await start();
    stage = 'tổng hợp Điềm Đạm';
    const pcm = await synth(data.text);
    postMessage({ id: data.id, pcm, rate: sampleRate, cacheWarning }, [pcm]);
  } catch (e) {
    const message = /^[A-ZÀ-Ỹ][^\n]*[à-ỹ]/.test(e?.message || '')
      ? e.message.slice(0, 175)
      : `Lỗi khi ${stage}. Thử lại trên Chrome hoặc Cốc Cốc, hoặc đóng bớt ứng dụng.`;
    postMessage({ id: data.id, error: message });
  }
};
