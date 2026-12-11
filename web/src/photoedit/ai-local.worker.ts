/**
 * Worker של כלי ה-AI המקומיים (Object Selection ו-Remove Tool). רץ מחוץ ל-thread הראשי, כי טעינת מודל
 * ב-WebGPU חוסמת עד ~17 שניות בפעם הראשונה, והעורך חייב להמשיך להגיב.
 *  - SAM 2.1 (hiera-small): מקודד את התמונה פעם אחת (~0.5s), ואז כל נקודה או מלבן = מסכה ב-~50ms.
 *  - LaMa (fp32): מילוי אזור שהוסר, 512×512 (~1.2s ב-WebGPU).
 * onnxruntime-web 1.31 (בכינוי ort-next): ב-1.21 LaMa נופל ב-WebGPU. הסרת הרקע (@imgly) נשארת על 1.21.
 * המודלים יורדים מ-HuggingFace בפעם הראשונה ונשמרים ב-Cache Storage של הדפדפן. התמונה לא יוצאת מהמחשב.
 */
/// <reference path="./ort-next.d.ts" />
import * as ort from 'ort-next/webgpu';
import wasmUrl from 'ort-next/ort-wasm-simd-threaded.asyncify.wasm?url';

ort.env.wasm.wasmPaths = { wasm: wasmUrl };
ort.env.logLevel = 'error';

const HF = 'https://huggingface.co/';
const SAM = HF + 'onnx-community/sam2.1-hiera-small-ONNX/resolve/main/onnx/';
const MODELS = {
  samEnc: { url: SAM + 'vision_encoder_fp16.onnx', data: SAM + 'vision_encoder_fp16.onnx_data', dataName: 'vision_encoder_fp16.onnx_data', mb: 81 },
  samDec: { url: SAM + 'prompt_encoder_mask_decoder.onnx', data: SAM + 'prompt_encoder_mask_decoder.onnx_data', dataName: 'prompt_encoder_mask_decoder.onnx_data', mb: 21 },
  // LaMa ב-fp32 (Carve). הגרסה המכווצת של opencv (משקלים ב-int8) מחזירה ב-WebGPU מילוי לבן: כבר שכבת ה-Conv
  // הראשונה יוצאת שונה מ-CPU (נבדק שכבה אחרי שכבה, 11.12). זו זהה ל-CPU עד הספרה.
  lama: { url: HF + 'Carve/LaMa-ONNX/resolve/main/lama_fp32.onnx', data: '', dataName: '', mb: 208 },
} as const;
type ModelId = keyof typeof MODELS;
const CACHE = 'pe-ai-models-v1';

export type Req =
  | { id: number; type: 'load'; what: 'sam' | 'lama' }
  | { id: number; type: 'samEncode'; key: string; rgba: Uint8ClampedArray }
  | { id: number; type: 'samDecode'; key: string; points: number[]; labels: number[]; box: number[] | null }
  | { id: number; type: 'samForget'; keep: string[] }
  | { id: number; type: 'inpaint'; rgba: Uint8ClampedArray; mask: Uint8Array };
export type Res =
  | { id: number; ok: true; result?: unknown }
  | { id: number; ok: false; error: string }
  | { id: -1; progress: { label: string; pct: number | null } | null };

const post = (m: Res, t: Transferable[] = []) => (self as unknown as Worker).postMessage(m, t);
const progress = (label: string, pct: number | null) => post({ id: -1, progress: { label, pct } });

/* ---------- הורדה עם מטמון ---------- */

async function fetchCached(url: string, label: string, done: { n: number }, total: number): Promise<Uint8Array> {
  const cache = await caches.open(CACHE).catch(() => null);
  const hit = cache ? await cache.match(url) : undefined;
  if (hit) return new Uint8Array(await hit.arrayBuffer());
  const r = await fetch(url);
  if (!r.ok || !r.body) throw new Error(`הורדת המודל נכשלה (HTTP ${r.status})`);
  const len = Number(r.headers.get('content-length')) || 0;
  const reader = r.body.getReader();
  const parts: Uint8Array[] = [];
  let got = 0, lastPct = -1;
  for (;;) {
    const { done: end, value } = await reader.read();
    if (end) break;
    parts.push(value);
    got += value.length;
    const pct = Math.round(((done.n + got) / total) * 100);
    if (pct !== lastPct) { lastPct = pct; progress(label, Math.min(99, pct)); }
  }
  if (len && got !== len) throw new Error('ההורדה נקטעה, לנסות שוב');
  done.n += got;
  const buf = new Uint8Array(got);
  let o = 0;
  for (const p of parts) { buf.set(p, o); o += p.length; }
  if (cache) await cache.put(url, new Response(buf, { headers: { 'content-type': 'application/octet-stream' } })).catch(() => {});
  return buf;
}

/* ---------- סשנים ---------- */

let gpuOk: boolean | null = null;
async function hasGpu() {
  if (gpuOk !== null) return gpuOk;
  try {
    const nav = navigator as Navigator & { gpu?: { requestAdapter(): Promise<unknown> } };
    gpuOk = !!(nav.gpu && (await nav.gpu.requestAdapter()));
  } catch { gpuOk = false; }
  return gpuOk;
}

const sessions: Partial<Record<ModelId, { s: ort.InferenceSession; ep: 'webgpu' | 'wasm' }>> = {};
const loading: Partial<Record<ModelId, Promise<void>>> = {};
const bytes: Partial<Record<ModelId, { model: Uint8Array; data: Uint8Array | null }>> = {};

async function create(id: ModelId, ep: 'webgpu' | 'wasm') {
  const b = bytes[id]!, m = MODELS[id];
  const s = await ort.InferenceSession.create(b.model, {
    executionProviders: ep === 'webgpu' ? ['webgpu', 'wasm'] : ['wasm'],
    graphOptimizationLevel: 'all',
    logSeverityLevel: 3,
    // batch קבוע = הצורות סטטיות, ORT מחשב מראש את כל מה שתלוי רק בהן (טעינת LaMa: 5s במקום 20s)
    ...(id === 'lama' ? { freeDimensionOverrides: { batch: 1 } } : {}),
    ...(b.data ? { externalData: [{ path: m.dataName, data: b.data }] } : {}),
  });
  sessions[id] = { s, ep };
}

async function ensure(ids: ModelId[], label: string) {
  const need = ids.filter((i) => !sessions[i]);
  if (!need.length) return;
  await Promise.all(need.map((i) => loading[i]).filter(Boolean));
  const still = ids.filter((i) => !sessions[i] && !loading[i]);
  if (!still.length) return;
  const p = (async () => {
    const total = still.reduce((a, i) => a + MODELS[i].mb * 1e6, 0);
    const done = { n: 0 };
    for (const i of still) {
      const m = MODELS[i];
      bytes[i] = { model: await fetchCached(m.url, label, done, total), data: m.data ? await fetchCached(m.data, label, done, total) : null };
    }
    progress(label.replace('מוריד', 'מכין'), null);
    const ep = (await hasGpu()) ? 'webgpu' : 'wasm';
    for (const i of still) {
      try { await create(i, ep); } catch (e) { if (ep === 'webgpu') await create(i, 'wasm'); else throw e; }
    }
  })();
  for (const i of still) loading[i] = p;
  try { await p; } finally { for (const i of still) delete loading[i]; }
}

/** הרצה; אם WebGPU נופל באמצע — סשן WASM ומנסים שוב פעם אחת */
async function run(id: ModelId, feeds: Record<string, ort.Tensor>) {
  const cur = sessions[id]!;
  try { return await cur.s.run(feeds); } catch (e) {
    if (cur.ep !== 'webgpu') throw e;
    await create(id, 'wasm');
    return sessions[id]!.s.run(feeds);
  }
}

/* ---------- SAM ---------- */

const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];
const embeds = new Map<string, Record<string, ort.Tensor>>();

async function samEncode(key: string, rgba: Uint8ClampedArray) {
  await ensure(['samEnc', 'samDec'], 'מוריד את מודל זיהוי האובייקטים (פעם ראשונה בלבד)…');
  if (embeds.has(key)) return;
  const N = 1024 * 1024, px = new Float32Array(3 * N);
  for (let i = 0; i < N; i++) for (let c = 0; c < 3; c++) px[c * N + i] = (rgba[i * 4 + c] / 255 - MEAN[c]) / STD[c];
  const out = await run('samEnc', { pixel_values: new ort.Tensor('float32', px, [1, 3, 1024, 1024]) });
  embeds.set(key, { 'image_embeddings.0': out['image_embeddings.0'], 'image_embeddings.1': out['image_embeddings.1'], 'image_embeddings.2': out['image_embeddings.2'] });
  // לא יותר משלושה קידודים בזיכרון (תמונה מלאה + חיתוך לשיפור + הקודם)
  while (embeds.size > 3) embeds.delete(embeds.keys().next().value!);
}

async function samDecode(key: string, points: number[], labels: number[], box: number[] | null) {
  const e = embeds.get(key);
  if (!e) throw new Error('stale');
  const n = labels.length;
  const out = await run('samDec', {
    input_points: new ort.Tensor('float32', new Float32Array(points), [1, 1, n, 2]),
    input_labels: new ort.Tensor('int64', BigInt64Array.from(labels.map((l) => BigInt(l))), [1, 1, n]),
    input_boxes: new ort.Tensor('float32', new Float32Array(box ?? []), [1, box ? 1 : 0, 4]),
    ...e,
  });
  const iou = Array.from((await out.iou_scores.getData()) as Float32Array);
  const masks = (await out.pred_masks.getData()) as Float32Array;
  const [, , , h, w] = out.pred_masks.dims as number[];
  return { masks: masks.slice(), w, h, iou };
}

/* ---------- LaMa ---------- */

function saturated(o: Float32Array, m: Float32Array) {
  const N = m.length;
  let mx = 0;
  for (let i = 0; i < o.length; i += 97) if (o[i] > mx) mx = o[i];
  const top = mx <= 1.5 ? 1 : 255;
  let n = 0, sat = 0;
  for (let i = 0; i < N; i += 7) {
    if (!m[i]) continue;
    n++;
    let all = true;
    for (let c = 0; c < 3 && all; c++) { const v = o[c * N + i] / top; if (!(v > 0.995 || v < 0.005)) all = false; }
    if (all) sat++;
  }
  return n > 50 && sat / n > 0.9;
}

async function inpaint(rgba: Uint8ClampedArray, mask: Uint8Array) {
  await ensure(['lama'], 'מוריד את מודל ההסרה (פעם ראשונה בלבד)…');
  const N = 512 * 512, img = new Float32Array(3 * N), m = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const hole = mask[i] > 127;
    m[i] = hole ? 1 : 0;
    for (let c = 0; c < 3; c++) img[c * N + i] = hole ? 0 : rgba[i * 4 + c] / 255;
  }
  const feeds = () => ({ image: new ort.Tensor('float32', img, [1, 3, 512, 512]), mask: new ort.Tensor('float32', m, [1, 1, 512, 512]) });
  let o = (await (await run('lama', feeds())).output.getData()) as Float32Array;
  // שמירה מפני כרטיס מסך שמחשב לא נכון (כך נראה הבאג של המודל המכווץ): החור כולו רווי, לבן או שחור.
  // אז עוברים ל-CPU — איטי, אבל נכון
  if (sessions.lama!.ep === 'webgpu' && saturated(o, m)) {
    await create('lama', 'wasm');
    o = (await sessions.lama!.s.run(feeds()).then((r) => r.output.getData())) as Float32Array;
  }
  // הפלט של הגרסה הזו ב-0..255 (בגרסאות אחרות 0..1)
  let mx = 0;
  for (let i = 0; i < o.length; i += 97) if (o[i] > mx) mx = o[i];
  const k = mx <= 1.5 ? 255 : 1;
  const res = new Uint8ClampedArray(4 * N);
  for (let i = 0; i < N; i++) { for (let c = 0; c < 3; c++) res[i * 4 + c] = o[c * N + i] * k; res[i * 4 + 3] = 255; }
  return res;
}

/* ---------- ניתוב הודעות (אחת בכל פעם, לפי הסדר) ---------- */

let chain: Promise<unknown> = Promise.resolve();
self.onmessage = (ev: MessageEvent<Req>) => {
  const q = ev.data;
  chain = chain.then(async () => {
    try {
      let result: unknown;
      const tr: Transferable[] = [];
      if (q.type === 'load') await ensure(q.what === 'sam' ? ['samEnc', 'samDec'] : ['lama'], q.what === 'sam' ? 'מוריד את מודל זיהוי האובייקטים (פעם ראשונה בלבד)…' : 'מוריד את מודל ההסרה (פעם ראשונה בלבד)…');
      else if (q.type === 'samEncode') await samEncode(q.key, q.rgba);
      else if (q.type === 'samDecode') { const r = await samDecode(q.key, q.points, q.labels, q.box); result = r; tr.push(r.masks.buffer); }
      else if (q.type === 'samForget') { for (const k of [...embeds.keys()]) if (!q.keep.includes(k)) embeds.delete(k); }
      else if (q.type === 'inpaint') { const r = await inpaint(q.rgba, q.mask); result = r; tr.push(r.buffer); }
      post({ id: -1, progress: null });
      post({ id: q.id, ok: true, result }, tr);
    } catch (e) {
      post({ id: -1, progress: null });
      post({ id: q.id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  });
};
