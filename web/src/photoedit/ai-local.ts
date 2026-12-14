/**
 * צד ה-thread הראשי של כלי ה-AI המקומיים: Object Selection (SAM 2.1) ו-Remove / Delete and Fill (LaMa).
 * כל ההרצה ב-ai-local.worker; כאן מכינים את הפיקסלים, ממירים בין מרחבים ומרכיבים את התוצאה.
 */
import type { Editor } from './editor';
import type { Rect } from './model';
import { newCanvas } from './model';
import { ai } from './ai';
import type { Req, Res } from './ai-local.worker';

/* ---------- worker ---------- */

let worker: Worker | null = null;
let seq = 0;
const waiting = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
let busyOwner: Editor | null = null;

function w(ed: Editor) {
  busyOwner = ed;
  if (worker) return worker;
  worker = new Worker(new URL('./ai-local.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (ev: MessageEvent<Res>) => {
    const m = ev.data;
    if ('progress' in m) {
      ai.busy = m.progress;
      busyOwner?.emit();
      return;
    }
    const p = waiting.get(m.id);
    if (!p) return;
    waiting.delete(m.id);
    if (m.ok) p.ok(m.result);
    else p.fail(new Error((m as { error: string }).error));
  };
  worker.onerror = (e) => {
    const err = new Error(e.message || 'כלי ה-AI נפל');
    for (const p of waiting.values()) p.fail(err);
    waiting.clear();
    worker?.terminate();
    worker = null;
    ai.busy = null;
    busyOwner?.emit();
  };
  return worker;
}

type Body<T> = T extends unknown ? Omit<T, 'id'> : never;
function call<T>(ed: Editor, msg: Body<Req>, transfer: Transferable[] = []): Promise<T> {
  const id = ++seq;
  return new Promise<T>((ok, fail) => {
    waiting.set(id, { ok: ok as (v: unknown) => void, fail });
    w(ed).postMessage({ ...msg, id }, transfer);
  });
}

/** טעינה מוקדמת ברקע כשבוחרים כלי (בלי להציף בשגיאות) */
export function warm(ed: Editor, what: 'sam' | 'lama') { call(ed, { type: 'load', what }).catch(() => {}); }

/* ---------- עזר פיקסלים ---------- */

/** ציור מקור לקנבס בגודל נתון (החלקה איכותית) ו-RGBA */
function sampleTo(src: CanvasImageSource, sx: number, sy: number, sw: number, sh: number, W: number, H: number, bg = '#ffffff') {
  const c = newCanvas(W, H), x = c.getContext('2d', { willReadFrequently: true })!;
  x.fillStyle = bg;
  x.fillRect(0, 0, W, H);
  x.imageSmoothingQuality = 'high';
  x.drawImage(src, sx, sy, sw, sh, 0, 0, W, H);
  return x.getImageData(0, 0, W, H).data;
}

export function imgToCanvas(data: Uint8ClampedArray, w: number, h: number) {
  const c = newCanvas(w, h);
  c.getContext('2d')!.putImageData(new ImageData(new Uint8ClampedArray(data), w, h), 0, 0);
  return c;
}

/* ======================= SAM ======================= */

export interface SamView {
  key: string;
  /** אזור במרחב המקור שהקידוד מכסה (התמונה כולה או חיתוך לשיפור) */
  rect: Rect;
}

export interface SamMask { mask: Float32Array; w: number; h: number; iou: number; view: SamView }

/** מקודד את המקור (או חיתוך שלו) — מחזיר מיד אם כבר מקודד */
export async function samEncode(ed: Editor, key: string, src: CanvasImageSource, rect: Rect): Promise<SamView> {
  const rgba = sampleTo(src, rect.x, rect.y, rect.w, rect.h, 1024, 1024);
  await call(ed, { type: 'samEncode', key, rgba }, [rgba.buffer]);
  return { key, rect };
}

/** נקודות במרחב המקור ([x,y] + תווית 1/0), מלבן במרחב המקור */
export async function samDecode(ed: Editor, v: SamView, pts: Array<{ x: number; y: number; on: boolean }>, box: Rect | null): Promise<SamMask> {
  const to = (x: number, y: number) => [((x - v.rect.x) * 1024) / v.rect.w, ((y - v.rect.y) * 1024) / v.rect.h];
  const points: number[] = [], labels: number[] = [];
  for (const p of pts) { points.push(...to(p.x, p.y)); labels.push(p.on ? 1 : 0); }
  // בלי נקודות (מלבן בלבד) SAM עדיין צריך tensor — נקודת ריפוד עם תווית -10 (נבדק: כמו בלי נקודות בכלל)
  if (!pts.length) { points.push(0, 0); labels.push(-10); }
  const b = box ? [...to(box.x, box.y), ...to(box.x + box.w, box.y + box.h)] : null;
  const r = await call<{ masks: Float32Array; w: number; h: number; iou: number[] }>(ed, { type: 'samDecode', key: v.key, points, labels, box: b });
  const n = r.w * r.h, k = r.iou.length;
  const area = (i: number) => { let c = 0; for (let j = i * n; j < (i + 1) * n; j++) if (r.masks[j] > 0) c++; return c / n; };
  // SAM מחזיר 3 מועמדים מהקטן לגדול: חלק / אובייקט / אובייקט שלם או קבוצה. ציון ההתאמה הגבוה נוטה לחלק
  // (ראש, שיער). כמו ב-Object Selection של פוטושופ — האובייקט השלם: המועמד הגדול, אלא אם הציון שלו
  // נמוך מדי (ניחוש) או שהוא בולע חצי תמונה (רקע).
  let best = 0;
  for (let i = 1; i < k; i++) if (r.iou[i] > r.iou[best]) best = i;
  let pick = best;
  if (pts.length === 1 && !box) {
    for (let i = k - 1; i > 0; i--) { if (r.iou[i] >= 0.15 && area(i) < 0.5) { pick = i; break; } }
    if (pick !== best && area(pick) >= 0.5) pick = best;
  }
  return { mask: r.masks.slice(pick * n, (pick + 1) * n), w: r.w, h: r.h, iou: r.iou[pick], view: v };
}

export function samForget(ed: Editor, keep: string[]) { if (worker) call(ed, { type: 'samForget', keep }).catch(() => {}); }

/** ערך המסכה (logit) בנקודה במרחב המקור, באינטרפולציה */
function sampleLogit(m: SamMask, x: number, y: number) {
  const r = m.view.rect;
  const u = ((x - r.x) / r.w) * m.w - 0.5, v = ((y - r.y) / r.h) * m.h - 0.5;
  const x0 = Math.max(0, Math.min(m.w - 1, Math.floor(u))), y0 = Math.max(0, Math.min(m.h - 1, Math.floor(v)));
  const x1 = Math.min(m.w - 1, x0 + 1), y1 = Math.min(m.h - 1, y0 + 1);
  const fx = Math.max(0, Math.min(1, u - x0)), fy = Math.max(0, Math.min(1, v - y0));
  const a = m.mask[y0 * m.w + x0], b = m.mask[y0 * m.w + x1], c = m.mask[y1 * m.w + x0], d = m.mask[y1 * m.w + x1];
  return a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy;
}

/**
 * מסכה → אלפא בגודל המסמך (W×H). ה-logits מוגדלים בינארית, והקצה נחתך ב-0 עם החלקה של פיקסל אחד במסמך
 * (לפי השיפוע המקומי) — קצה חד ונקי כמו ב-Object Selection של פוטושופ, בלי "הילה" רחבה במקומות שהמודל
 * פחות בטוח בהם. hard = בלי החלקה בכלל. מחוץ ל-rect של המסכה = 0.
 */
export function maskToAlpha(m: SamMask, W: number, H: number, hard: boolean): Uint8ClampedArray {
  const out = new Uint8ClampedArray(W * H);
  const r = m.view.rect;
  const x0 = Math.max(0, Math.floor(r.x)), y0 = Math.max(0, Math.floor(r.y));
  const x1 = Math.min(W, Math.ceil(r.x + r.w)), y1 = Math.min(H, Math.ceil(r.y + r.h));
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const l = sampleLogit(m, x + 0.5, y + 0.5);
    if (hard) { out[y * W + x] = l > 0 ? 255 : 0; continue; }
    // רחוק מהקצה — בלי חישוב שיפוע
    if (l > 6) { out[y * W + x] = 255; continue; }
    if (l < -6) continue;
    const gx = sampleLogit(m, x + 1.5, y + 0.5) - sampleLogit(m, x - 0.5, y + 0.5);
    const gy = sampleLogit(m, x + 0.5, y + 1.5) - sampleLogit(m, x + 0.5, y - 0.5);
    const g = Math.max(1e-3, Math.hypot(gx, gy) / 2);
    out[y * W + x] = Math.round(255 * Math.min(1, Math.max(0, 0.5 + l / g)));
  }
  return out;
}

/** תיבה חוסמת של המסכה (logit > 0) במרחב המקור */
export function maskBox(m: SamMask): Rect | null {
  let x0 = m.w, y0 = m.h, x1 = -1, y1 = -1;
  for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) if (m.mask[y * m.w + x] > 0) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (x1 < 0) return null;
  const r = m.view.rect, sx = r.w / m.w, sy = r.h / m.h;
  return { x: r.x + x0 * sx, y: r.y + y0 * sy, w: (x1 - x0 + 1) * sx, h: (y1 - y0 + 1) * sy };
}

/** קנבס תצוגה של המסכה (בגודל המסכה) — צבע חצי-שקוף איפה שיש אובייקט */
export function maskOverlay(m: SamMask, rgb: [number, number, number], alpha = 0.5): HTMLCanvasElement {
  const c = newCanvas(m.w, m.h), x = c.getContext('2d')!;
  const id = x.createImageData(m.w, m.h);
  for (let i = 0; i < m.w * m.h; i++) {
    const v = m.mask[i];
    if (v <= 0) continue;
    // קצה דק יותר כהה — נראה כמו קו מתאר
    const edge = v < 2.5;
    id.data[i * 4] = rgb[0]; id.data[i * 4 + 1] = rgb[1]; id.data[i * 4 + 2] = rgb[2];
    id.data[i * 4 + 3] = Math.round(255 * (edge ? Math.min(1, alpha + 0.35) : alpha));
  }
  x.putImageData(id, 0, 0);
  return c;
}

/* ======================= LaMa: הסרה ומילוי ======================= */

/** הרחבה (dilate) של מסכה בינארית ברדיוס r — שני מעברים ספרביליים */
export function dilate(m: Uint8Array, w: number, h: number, r: number): Uint8Array {
  if (r < 1) return m;
  const R = Math.round(r);
  const t = new Uint8Array(w * h), o = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let last = -1e9;
    for (let x = 0; x < w; x++) { if (m[y * w + x]) last = x; if (x - last <= R) t[y * w + x] = 1; }
    last = 1e9;
    for (let x = w - 1; x >= 0; x--) { if (m[y * w + x]) last = x; if (last - x <= R) t[y * w + x] = 1; }
  }
  for (let x = 0; x < w; x++) {
    let last = -1e9;
    for (let y = 0; y < h; y++) { if (t[y * w + x]) last = y; if (y - last <= R) o[y * w + x] = 1; }
    last = 1e9;
    for (let y = h - 1; y >= 0; y--) { if (t[y * w + x]) last = y; if (last - y <= R) o[y * w + x] = 1; }
  }
  return o;
}

function bounds(m: Uint8Array, w: number, h: number): { x0: number; y0: number; x1: number; y1: number } | null {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) { const row = y * w; for (let x = 0; x < w; x++) if (m[row + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } }
  return x1 < 0 ? null : { x0, y0, x1: x1 + 1, y1: y1 + 1 };
}

/** טשטוש קופסה מהיר של מסכה (0..1) לקצה רך במעבר בין המקור למילוי */
function soften(m: Uint8Array, w: number, h: number, r: number, R: { x0: number; y0: number; x1: number; y1: number }): Float32Array {
  const f = new Float32Array(w * h);
  for (let i = 0; i < f.length; i++) f[i] = m[i];
  if (r < 1) return f;
  const t = new Float32Array(w * h);
  const X0 = Math.max(0, R.x0 - r), X1 = Math.min(w, R.x1 + r), Y0 = Math.max(0, R.y0 - r), Y1 = Math.min(h, R.y1 + r);
  for (let y = Y0; y < Y1; y++) {
    let s = 0, n = 0;
    for (let x = X0 - r; x < X1; x++) {
      const a = x + r; if (a < w && a >= 0) { s += f[y * w + a]; n++; }
      const b = x - r - 1; if (b >= 0 && b < w) { s -= f[y * w + b]; n--; }
      if (x >= X0) t[y * w + x] = n ? s / n : 0;
    }
  }
  const o = new Float32Array(w * h);
  for (let x = X0; x < X1; x++) {
    let s = 0, n = 0;
    for (let y = Y0 - r; y < Y1; y++) {
      const a = y + r; if (a < h && a >= 0) { s += t[a * w + x]; n++; }
      const b = y - r - 1; if (b >= 0 && b < h) { s -= t[b * w + x]; n--; }
      if (y >= Y0) o[y * w + x] = n ? s / n : 0;
    }
  }
  // החור עצמו תמיד מלא — הריכוך רק כלפי חוץ
  for (let i = 0; i < o.length; i++) if (m[i]) o[i] = 1;
  return o;
}

/** data = התמונה אחרי המילוי; weight = כמה מהמילוי נכנס לכל פיקסל (0 מחוץ לחור, 1 בתוכו, רך בשוליים) */
export interface InpaintOut { data: Uint8ClampedArray; weight: Float32Array; R: { x0: number; y0: number; x1: number; y1: number } }

/**
 * חלון אחד: ממלא את mask בתוך החיתוך (ox,oy,sw,sh) ישירות לתוך res; weight = המקסימום של הריכוך.
 * unknown = כל מה שעוד לא מולא (כולל mask). המודל רואה את כולו כחור — אחרת הוא "מציץ" בפיקסלים שאמורים
 * להיעלם (האובייקט שמוסר) או בשקוף של ההרחבה, ומשלים מהם. נכתב רק mask.
 */
async function fillWindow(ed: Editor, res: Uint8ClampedArray, w: number, h: number, mask: Uint8Array, ox: number, oy: number, sw: number, sh: number, featherPx: number, weight: Float32Array, unknown: Uint8Array = mask) {
  const R = bounds(mask, w, h);
  if (!R) return null;
  const full = imgToCanvas(res, w, h);
  const rgba = sampleTo(full, ox, oy, sw, sh, 512, 512, '#808080');
  // מסכה בחיתוך (כל פיקסל של 512 שנוגע בחור = חור)
  const mc = newCanvas(sw, sh), mx = mc.getContext('2d', { willReadFrequently: true })!;
  const mid = mx.createImageData(sw, sh);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) if (unknown[(y + oy) * w + x + ox]) mid.data[(y * sw + x) * 4 + 3] = 255;
  mx.putImageData(mid, 0, 0);
  const m512c = newCanvas(512, 512), m5x = m512c.getContext('2d', { willReadFrequently: true })!;
  m5x.imageSmoothingEnabled = true;
  m5x.drawImage(mc, 0, 0, sw, sh, 0, 0, 512, 512);
  const ma = m5x.getImageData(0, 0, 512, 512).data;
  const m512 = new Uint8Array(512 * 512);
  for (let i = 0; i < m512.length; i++) m512[i] = ma[i * 4 + 3] > 8 ? 255 : 0;
  const out = await call<Uint8ClampedArray>(ed, { type: 'inpaint', rgba, mask: m512 }, [rgba.buffer, m512.buffer]);
  // בחזרה לגודל החיתוך
  const back = sampleTo(imgToCanvas(out, 512, 512), 0, 0, 512, 512, sw, sh);
  const soft = soften(mask, w, h, Math.max(0, Math.round(featherPx)), R);
  const X0 = Math.max(ox, R.x0 - featherPx - 1), X1 = Math.min(ox + sw, R.x1 + featherPx + 1);
  const Y0 = Math.max(oy, R.y0 - featherPx - 1), Y1 = Math.min(oy + sh, R.y1 + featherPx + 1);
  for (let y = Y0; y < Y1; y++) for (let x = X0; x < X1; x++) {
    const i = y * w + x, t = soft[i];
    if (t <= 0) continue;
    const j = i * 4, k = ((y - oy) * sw + (x - ox)) * 4;
    for (let c = 0; c < 3; c++) res[j + c] = res[j + c] * (1 - t) + back[k + c] * t;
    res[j + 3] = Math.max(res[j + 3], 255 * t);
    if (t > weight[i]) weight[i] = t;
  }
  return { x0: X0, y0: Y0, x1: X1, y1: Y1 };
}

/**
 * ממלא את החור (mask, 1 = להסיר) בתמונה src (RGBA, w×h). מחזיר תמונה מלאה חדשה: מחוץ לחור (ולשוליים
 * הרכים שלו) — הפיקסלים המקוריים בדיוק.
 * חור קטן: חלון אחד עם הקשר, צלע = פי ~2.4 מהחור ולפחות 512 (בלי הקטנה = בלי טשטוש).
 * חור ארוך ודק (הרחבת תמונה, פס לאורך קצה): במקום להקטין את כל התמונה ל-512 — חלונות לאורך החור,
 * כל אחד בגודל ~פי 3 מעובי החור, ברצף; כל חלון רואה את מה שהקודמים כבר מילאו, והתפרים מתמזגים ברכות.
 */
export async function inpaint(ed: Editor, src: Uint8ClampedArray, w: number, h: number, mask: Uint8Array, featherPx = 2, onStep?: (i: number, n: number) => void): Promise<InpaintOut | null> {
  const R = bounds(mask, w, h);
  if (!R) return null;
  const bw = R.x1 - R.x0, bh = R.y1 - R.y0;
  const res = new Uint8ClampedArray(src);
  const weight = new Float32Array(w * h);
  const win = (side: number, cx: number, cy: number) => {
    const sw = Math.min(w, side), sh = Math.min(h, side);
    return { ox: Math.round(Math.min(Math.max(0, cx - sw / 2), w - sw)), oy: Math.round(Math.min(Math.max(0, cy - sh / 2), h - sh)), sw, sh };
  };
  let area = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i]) area++;
  const thick = area / Math.max(1, Math.max(bw, bh));
  const one = Math.max(512, Math.round(Math.max(bw, bh) * 2.4));
  const T = Math.round(Math.min(Math.max(w, h), Math.max(512, thick * 3)));
  if (one <= T * 1.25) {
    const v = win(one, (R.x0 + R.x1) / 2, (R.y0 + R.y1) / 2);
    const r = await fillWindow(ed, res, w, h, mask, v.ox, v.oy, v.sw, v.sh, featherPx, weight);
    return r ? { data: res, weight, R: r } : null;
  }
  // חלונות: צעד = חצי חלון; כל חלון מטפל רק בחלק המרכזי שלו (חוץ מקצוות התמונה)
  const step = Math.max(64, Math.round(T / 2));
  const left = new Uint8Array(mask);
  const jobs: Array<{ ox: number; oy: number; sw: number; sh: number; ix0: number; iy0: number; ix1: number; iy1: number }> = [];
  for (let cy = R.y0 + step / 2; cy < R.y1 + step / 2; cy += step) for (let cx = R.x0 + step / 2; cx < R.x1 + step / 2; cx += step) {
    const v = win(T, cx, cy);
    jobs.push({ ...v, ix0: Math.round(cx - step / 2), iy0: Math.round(cy - step / 2), ix1: Math.round(cx + step / 2), iy1: Math.round(cy + step / 2) });
  }
  let U: { x0: number; y0: number; x1: number; y1: number } | null = null;
  for (let n = 0; n < jobs.length; n++) {
    const j = jobs[n];
    const sub = new Uint8Array(w * h);
    let any = false;
    for (let y = Math.max(0, j.iy0); y < Math.min(h, j.iy1); y++) for (let x = Math.max(0, j.ix0); x < Math.min(w, j.ix1); x++) {
      const i = y * w + x;
      if (left[i]) { sub[i] = 1; any = true; }
    }
    if (!any) continue;
    onStep?.(n, jobs.length);
    // המודל רואה את כל מה שעוד לא מולא כחור (left כולל את sub); אחרי המילוי sub כבר ידוע
    const r = await fillWindow(ed, res, w, h, sub, j.ox, j.oy, j.sw, j.sh, Math.max(featherPx, 6), weight, left);
    for (let i = 0; i < sub.length; i++) if (sub[i]) left[i] = 0;
    if (r) U = U ? { x0: Math.min(U.x0, r.x0), y0: Math.min(U.y0, r.y0), x1: Math.max(U.x1, r.x1), y1: Math.max(U.y1, r.y1) } : r;
  }
  return U ? { data: res, weight, R: U } : null;
}
