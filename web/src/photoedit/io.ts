/**
 * File Manager + Export Engine + Project Persistence.
 * פורמט הפרויקט (.photoedit, JSON): כל השכבות במבנה מלא — טקסט נשאר טקסט, צורות נשארות צורות, פיקסלים ומסכות כ-PNG.
 * שמירה בענן = השרת של AI Production AP (דיסק קבוע). שחזור אחרי קריסה = IndexedDB בדפדפן.
 */
import { healed, isGone, lossEpoch, setEncoded, watchCanvas } from './gpu-loss';
import type { Doc, Layer, XfLayer } from './model';
import { ctx2d, isXf, newCanvas, rgba, uid, walk } from './model';
import { layerMatrix, localSize, renderDoc, renderSingle, shapePath } from './render';
import { clearTextCache, layoutText, verticalChars } from './text';
import { isStyled, sanitizeFx } from './model';
import { sanitizeRuns, splitRuns, styleAt } from './runs';
import { thumbSource } from './artboards';
import { sanitizeSubs, toSvgD } from './paths';
import { textOutlines } from './outlines';

export const FORMAT = 'photoedit';
export const VERSION = 1;

/* ---------- קנבס <-> PNG ---------- */

const encCache = new WeakMap<HTMLCanvasElement, Promise<string>>();
/** מתי קודד מהקנבס עצמו. תמונה שנטענה מקובץ היא המקור, ותמיד תקינה */
const encAt = new WeakMap<HTMLCanvasElement, number>();
setEncoded((c) => { const url = encCache.get(c); return url && { url, at: encAt.get(c) ?? -Infinity, drop: () => { encCache.delete(c); encAt.delete(c); textCache.delete(c); } }; });
const GONE = 'תמונה אבדה בנפילת כרטיס המסך, ולכן לא נשמרה';
export function encodeCanvas(c: HTMLCanvasElement): Promise<string> {
  const hit = encCache.get(c);
  if (hit) return hit;
  // תמונה שהתרוקנה בנפילת כרטיס מסך לא נשמרת ריקה על העותק הטוב
  if (isGone(c)) return Promise.reject(new Error(GONE));
  watchCanvas(c);
  const p = new Promise<string>((resolve, reject) => {
    c.toBlob((b) => {
      if (isGone(c)) return reject(new Error(GONE));
      if (!b) return reject(new Error('קידוד תמונה נכשל'));
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.onerror = () => reject(r.error);
      r.readAsDataURL(b);
    }, 'image/png');
  });
  encCache.set(c, p);
  encAt.set(c, performance.now());
  // כישלון חד-פעמי לא נשמר: הניסיון הבא מקודד מחדש
  p.catch(() => encCache.delete(c));
  return p;
}

/** מקודד ברקע, אחת אחרי השנייה, תמונות שעוד לא נשמרו (PSD, תמונה שנפתחה): בלי קידוד אין ממה לשחזר אותן */
export async function protect(doc: Doc, open: () => boolean) {
  const all = new Set<HTMLCanvasElement>();
  walk(doc.layers, (l) => { if (l.type === 'raster') all.add(l.canvas); if (l.mask) all.add(l.mask.canvas); });
  for (const c of doc.channels ?? []) all.add(c.canvas);
  for (const c of all) {
    if (encCache.has(c)) continue;
    await new Promise((r) => setTimeout(r, 200));
    await healed();
    if (!open()) return;
    await encodeCanvas(c).catch(() => undefined);
  }
}

/** הטקסט של אותה תמונה כ-Blob. נבנה פעם אחת לכל קנבס, כך ששמירה לא מעתיקה שוב את כל התמונות במסמך */
const textCache = new WeakMap<HTMLCanvasElement, Promise<Blob>>();
/** התמונות שבשמירה האחרונה של כל מסמך. רק הן מחזיקות טקסט מוכן: תמונה שהוחלפה (ציור) משתחררת, אחרת סשן ציור ארוך צובר עותק של כל מצב */
const inSave = new WeakMap<Doc, Set<HTMLCanvasElement>>();
/** שמירה נכשלה: ייתכן שטקסט מוכן כבר לא קריא (כונן מלא). הניסיון הבא בונה הכול מחדש */
const dropTexts = (doc: Doc) => { for (const c of inSave.get(doc) ?? []) textCache.delete(c); };
function encodeText(c: HTMLCanvasElement): Promise<Blob> {
  let p = textCache.get(c);
  if (!p) {
    // כל תמונה במשימה משלה: השמירה הראשונה של מסמך גדול לא חוסמת את העורך
    // בתוך מירכאות של JSON: data URL שהגיע מקובץ חיצוני יכול להכיל ירידות שורה או מירכאות
    p = encodeCanvas(c).then((url) => new Promise<Blob>((done) => setTimeout(() => done(new Blob([JSON.stringify(url).slice(1, -1)])))));
    textCache.set(c, p);
    p.catch(() => textCache.delete(c));
  }
  return p;
}

export function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('לא הצלחתי לטעון את התמונה'));
    img.src = src;
  });
}

export async function decodeCanvas(dataUrl: string): Promise<HTMLCanvasElement> {
  const img = await loadImage(dataUrl);
  // פענוח מראש, ברקע. בלעדיו כל התמונות מתפענחות יחד בציור הראשון ותוקעות אותו. בלשונית מוסתרת הדפדפן לא מפענח, ולכן לא מחכים לו
  if (!document.hidden) await Promise.race([img.decode(), new Promise((r) => setTimeout(r, 8000))]).catch(() => undefined);
  const c = newCanvas(img.naturalWidth, img.naturalHeight);
  c.getContext('2d')!.drawImage(img, 0, 0);
  encCache.set(c, Promise.resolve(dataUrl));
  return c;
}

/** קובץ תמונה (כולל SVG) לקנבס בגודל המקורי. SVG בלי מידות מקבל רוחב ברירת מחדל */
export async function fileToCanvas(file: Blob, svgMin = 0): Promise<HTMLCanvasElement> {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    let w = img.naturalWidth || 1000, h = img.naturalHeight || 1000;
    if (file.type === 'image/svg+xml' && svgMin && Math.max(w, h) < svgMin) { const k = svgMin / Math.max(w, h); w *= k; h *= k; }
    const c = newCanvas(w, h);
    c.getContext('2d')!.drawImage(img, 0, 0, w, h);
    return c;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function urlToCanvas(url: string): Promise<HTMLCanvasElement> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`טעינת התמונה נכשלה (${res.status})`);
  return fileToCanvas(await res.blob(), 2000);
}

/* ---------- סריאליזציה ---------- */

type SLayer = Record<string, any>;
type Enc = (c: HTMLCanvasElement) => Promise<string>;
type Dec = (dataUrl: string) => Promise<HTMLCanvasElement>;

async function serLayer(l: Layer, enc: Enc): Promise<SLayer> {
  const out: SLayer = { ...l };
  // Puppet Warp הוא מצב עריכה זמני — לא נשמר
  delete out.mesh;
  if (!out.quad) delete out.quad;
  if (!out.warp) delete out.warp;
  if (l.mask) out.mask = { enabled: l.mask.enabled, density: l.mask.density ?? 1, feather: l.mask.feather ?? 0, png: await enc(l.mask.canvas) };
  if (l.type === 'raster') { delete out.canvas; out.png = await enc(l.canvas); }
  if (l.type === 'group') out.children = await Promise.all(l.children.map((c) => serLayer(c, enc)));
  return out;
}

async function deLayer(s: SLayer, dec: Dec): Promise<Layer> {
  const l = { ...s } as any;
  if (s.mask) {
    // מסכה לא נחלקת בין שכבות: המטמון של Feather/Density מחזיק ערך אחד לכל קנבס
    l.mask = { enabled: s.mask.enabled !== false, canvas: await decodeCanvas(s.mask.png) };
    // שדות חדשים (Density/Feather) — קבצים ישנים בלעדיהם נטענים כרגיל
    if (typeof s.mask.density === 'number' && s.mask.density < 1) l.mask.density = Math.max(0, s.mask.density);
    if (typeof s.mask.feather === 'number' && s.mask.feather > 0) l.mask.feather = s.mask.feather;
  }
  else l.mask = null;
  l.fx = sanitizeFx(s.fx);
  if (s.type === 'text') { const r = sanitizeRuns(s.runs, String(s.text ?? '').length); if (r.length) l.runs = r; else delete l.runs; }
  if (!(typeof s.fillOpacity === 'number' && s.fillOpacity >= 0 && s.fillOpacity < 1)) delete l.fillOpacity;
  if (s.type === 'raster') { l.canvas = await dec(s.png); delete l.png; }
  if (s.type === 'group') l.children = await Promise.all((s.children ?? []).map((c: SLayer) => deLayer(c, dec)));
  // משטח עבודה (נוסף אחרי הגרסה הראשונה): קבצים ישנים בלי השדה נטענים כקבוצה רגילה
  if (s.type === 'group') {
    const a = s.artboard;
    if (a && [a.x, a.y, a.w, a.h].every((v: unknown) => typeof v === 'number' && Number.isFinite(v)) && a.w > 0 && a.h > 0) {
      l.artboard = { x: Math.round(a.x), y: Math.round(a.y), w: Math.round(a.w), h: Math.round(a.h), bg: typeof a.bg === 'string' ? a.bg : '#ffffff' };
    } else delete l.artboard;
  }
  // Distort/Warp (נוספו אחרי הגרסה הראשונה): קבצים ישנים בלי השדות נטענים כרגיל; ערך פגום נזרק
  const okPts = (a: unknown, n: number) => Array.isArray(a) && a.length === n && a.every((p) => p && Number.isFinite(p.x) && Number.isFinite(p.y));
  if (!okPts(s.quad, 4)) delete l.quad; else l.quad = s.quad.map((p: { x: number; y: number }) => ({ x: p.x, y: p.y }));
  if (!s.warp || !okPts(s.warp.pts, 16)) delete l.warp;
  else l.warp = { pts: s.warp.pts.map((p: { x: number; y: number }) => ({ x: p.x, y: p.y })), preset: String(s.warp.preset ?? 'custom'), bend: Number(s.warp.bend) || 0, h: Number(s.warp.h) || 0, v: Number(s.warp.v) || 0, vertical: !!s.warp.vertical };
  delete l.mesh;
  // נתיבים וקטוריים (נוספו אחרי הגרסה הראשונה): Vector Mask וצורת path — ולידציה, ערך פגום נזרק
  if (s.vmask && typeof s.vmask === 'object') l.vmask = { enabled: s.vmask.enabled !== false, subs: sanitizeSubs(s.vmask.subs) };
  else delete l.vmask;
  if (s.type === 'shape') {
    if (s.shape === 'path') {
      l.subs = sanitizeSubs(s.subs);
      l.vw = Number.isFinite(s.vw) && s.vw > 0 ? s.vw : s.w;
      l.vh = Number.isFinite(s.vh) && s.vh > 0 ? s.vh : s.h;
    } else { delete l.subs; delete l.vw; delete l.vh; }
  }
  l.rev = Date.now() + Math.random();
  return l as Layer;
}

export async function serialize(doc: Doc, enc: Enc = encodeCanvas) {
  return {
    format: FORMAT,
    version: VERSION,
    id: doc.id,
    name: doc.name,
    width: doc.width,
    height: doc.height,
    dpi: doc.dpi,
    guides: doc.guides,
    fonts: doc.fonts,
    projectId: doc.projectId,
    serverId: doc.serverId,
    ...(doc.shotId ? { shotId: doc.shotId } : {}),
    layers: await Promise.all(doc.layers.map((l) => serLayer(l, enc))),
    channels: await Promise.all((doc.channels ?? []).map(async (c) => ({ id: c.id, name: c.name, png: await enc(c.canvas) }))),
    paths: (doc.paths ?? []).map((p) => ({ id: p.id, name: p.name, subs: p.subs, ...(p.work ? { work: true } : {}) })),
    ...(doc.swatches?.length ? { swatches: doc.swatches } : {}),
  };
}

/**
 * אותו JSON בדיוק כמו serialize, כ-Blob: התמונות נכנסות כקטעים מוכנים ורק השלד נבנה מחדש.
 * מחרוזת אחת של כל המסמך (עשרות מגה) תקעה את העורך אחרי כל פעולה.
 */
export async function serializeBlob(doc: Doc): Promise<Blob> {
  const mark = `@@${uid()}:`, blobs: Blob[] = [], used = new Set<HTMLCanvasElement>();
  const text = JSON.stringify(await serialize(doc, async (c) => {
    used.add(c);
    const b = await encodeText(c);
    return `${mark}${blobs.push(b) - 1}@@`;
  }));
  for (const c of inSave.get(doc) ?? []) if (!used.has(c)) textCache.delete(c);
  inSave.set(doc, used);
  return new Blob(text.split(new RegExp(`${mark}([0-9]+)@@`)).map((s, i) => (i % 2 ? blobs[Number(s)] : s)), { type: 'application/json' });
}

export async function deserialize(j: any): Promise<Doc> {
  if (!j || j.format !== FORMAT) throw new Error('זה לא קובץ PHOTOEDIT');
  // אותה תמונה בכמה שכבות (לוגו, מוצר) = קנבס אחד: פענוח אחד ופעם אחת בזיכרון
  const seen = new Map<string, Promise<HTMLCanvasElement>>();
  const dec: Dec = (u) => {
    let p = seen.get(u);
    if (!p) { p = decodeCanvas(u); seen.set(u, p); }
    return p;
  };
  for (const f of j.fonts ?? []) await registerFont(f.family, f.data).catch(() => undefined);
  return {
    id: j.id || uid(),
    name: j.name || 'ללא שם',
    width: j.width,
    height: j.height,
    dpi: j.dpi || 72,
    guides: j.guides ?? { v: [], h: [] },
    fonts: j.fonts ?? [],
    projectId: j.projectId ?? null,
    serverId: j.serverId ?? null,
    shotId: typeof j.shotId === 'string' ? j.shotId : null,
    selection: null,
    layers: await Promise.all((j.layers ?? []).map((l: SLayer) => deLayer(l, dec))),
    // ערוצי אלפא נוספו אחרי הגרסה הראשונה — קובץ בלי השדה נפתח עם רשימה ריקה
    channels: await Promise.all((Array.isArray(j.channels) ? j.channels : []).filter((c: any) => c && typeof c.png === 'string').map(async (c: any) => ({ id: c.id || uid(), name: c.name || 'Alpha', canvas: await decodeCanvas(c.png) }))),
    // פאנל Paths (נוסף אחר כך) — קובץ בלי השדה נפתח בלי נתיבים
    paths: (Array.isArray(j.paths) ? j.paths : []).filter((p: any) => p && typeof p === 'object').map((p: any) => ({ id: typeof p.id === 'string' ? p.id : uid(), name: typeof p.name === 'string' ? p.name : 'Path', subs: sanitizeSubs(p.subs), ...(p.work ? { work: true } : {}) })),
    // צבעי מותג (מצב וקטור) — רק hex תקין
    swatches: (Array.isArray(j.swatches) ? j.swatches : []).filter((s: any) => s && typeof s.color === 'string' && /^#[0-9a-f]{6}$/i.test(s.color)).map((s: any) => (typeof s.name === 'string' && s.name ? { color: s.color, name: s.name.slice(0, 60) } : { color: s.color })),
  };
}

/* ---------- פונטים שהועלו ---------- */

export async function registerFont(family: string, dataUrl: string) {
  const buf = await (await fetch(dataUrl)).arrayBuffer();
  const face = new FontFace(family, buf);
  await face.load();
  document.fonts.add(face);
  clearTextCache();
}

/* ---------- ייצוא ---------- */

export interface ExportOpts { format: 'png' | 'jpg' | 'webp' | 'svg'; quality: number; scale: number; transparent: boolean; bg: string; /** SVG: טקסט נכתב כקווי מתאר (נראה זהה בכל מחשב, גם בלי הפונט) */ outlineText?: boolean }

export function exportCanvas(doc: Doc, o: Pick<ExportOpts, 'scale' | 'transparent' | 'bg' | 'format'>): HTMLCanvasElement {
  const comp = renderDoc(doc, { scale: o.scale });
  if (o.transparent && o.format !== 'jpg') return comp;
  const out = newCanvas(comp.width, comp.height), x = out.getContext('2d')!;
  x.fillStyle = o.bg || '#ffffff';
  x.fillRect(0, 0, out.width, out.height);
  x.drawImage(comp, 0, 0);
  return out;
}

export async function exportBlob(doc: Doc, o: ExportOpts): Promise<Blob> {
  // כרטיס המסך נפל באמצע: מה שיצא עלול להיות ריק, ומייצאים שוב אחרי השחזור
  for (;;) {
    await healed();
    const at = lossEpoch(), b = await exportOnce(doc, o);
    if (lossEpoch() === at) return b;
  }
}

async function exportOnce(doc: Doc, o: ExportOpts): Promise<Blob> {
  if (o.format === 'svg') return new Blob([await exportSvg(doc, o)], { type: 'image/svg+xml' });
  const c = exportCanvas(doc, o);
  const type = o.format === 'jpg' ? 'image/jpeg' : o.format === 'webp' ? 'image/webp' : 'image/png';
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error('הייצוא נכשל'))), type, o.quality));
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** SVG: טקסט וצורות נשארים וקטוריים; פיקסלים, אפקטים, מסכות ושכבות התאמה נכנסים כתמונה */
export async function exportSvg(doc: Doc, o: Pick<ExportOpts, 'transparent' | 'bg' | 'outlineText'>): Promise<string> {
  const parts: string[] = [];
  if (!o.transparent) parts.push(`<rect width="${doc.width}" height="${doc.height}" fill="${o.bg || '#fff'}"/>`);
  // שכבה מעוותת (Distort/Warp) אין לה מקבילה וקטורית ב-SVG — היא מרונדרת לתמונה
  const simple = (l: Layer) => isXf(l) && !l.mask && !isStyled(l) && !l.clip && !l.quad && !l.warp && !l.mesh;
  const hasAdjust = (ls: Layer[]): boolean => ls.some((l) => l.type === 'adjust' || (l.type === 'group' && hasAdjust(l.children)));
  if (hasAdjust(doc.layers)) {
    const png = await encodeCanvas(renderDoc(doc, { scale: 1 }));
    parts.push(`<image width="${doc.width}" height="${doc.height}" href="${png}"/>`);
  } else {
    const emit = async (ls: Layer[]) => {
      for (const l of ls) {
        if (!l.visible) continue;
        const op = l.opacity < 1 ? ` opacity="${l.opacity}"` : '';
        const blend = l.blend !== 'normal' ? ` style="mix-blend-mode:${l.blend}"` : '';
        if (l.type === 'group' && !l.mask && !isStyled(l)) {
          parts.push(`${vclipDefs(l)}<g${op}${blend}${vclipAttr(l)}>`);
          await emit(l.children);
          parts.push('</g>');
        } else if (simple(l)) parts.push(l.vmask?.enabled ? `${vclipDefs(l)}<g${vclipAttr(l)}>${await svgLayer(l as XfLayer, op + blend, o.outlineText)}</g>` : await svgLayer(l as XfLayer, op + blend, o.outlineText));
        else parts.push(`<image width="${doc.width}" height="${doc.height}"${op}${blend} href="${await encodeCanvas(renderSingle(l, doc))}"/>`);
      }
    };
    await emit(doc.layers);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${doc.width}" height="${doc.height}" viewBox="0 0 ${doc.width} ${doc.height}">\n${parts.join('\n')}\n</svg>\n`;
}

async function svgLayer(l: XfLayer, attrs: string, outlineText = false): Promise<string> {
  if (l.type === 'text' && outlineText) {
    // קווי מתאר במרחב המסמך — בלי transform; צבע לכל חלק (עיצוב חלקי)
    const parts = textOutlines(l);
    return `<g${attrs}>${parts.map((p) => `<path d="${toSvgD(p.subs)}" fill="${p.color}"/>`).join('')}</g>`;
  }
  const m = layerMatrix(l);
  const tf = `transform="matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.e} ${m.f})"`;
  if (l.type === 'raster') return `<image ${tf}${attrs} width="${l.canvas.width}" height="${l.canvas.height}" href="${await encodeCanvas(l.canvas)}"/>`;
  if (l.type === 'shape') {
    // הנתיב נבנה דרך Path2D-לוגיקה זהה לרינדור, ונכתב כ-SVG פשוט לפי סוג הצורה
    const { w, h } = localSize(l);
    const fill = l.fill.type === 'none' ? 'none' : l.fill.color;
    const stroke = l.stroke.on ? ` stroke="${l.stroke.color}" stroke-width="${l.stroke.width}"` : '';
    let grad = '';
    let fillRef = fill;
    if (l.fill.type === 'linear' || l.fill.type === 'radial') {
      const gid = `g${l.id.slice(0, 8)}`;
      const a = (l.fill.angle * Math.PI) / 180;
      grad = l.fill.type === 'linear'
        ? `<defs><linearGradient id="${gid}" x1="${0.5 - Math.cos(a) / 2}" y1="${0.5 + Math.sin(a) / 2}" x2="${0.5 + Math.cos(a) / 2}" y2="${0.5 - Math.sin(a) / 2}"><stop offset="0" stop-color="${l.fill.color}"/><stop offset="1" stop-color="${l.fill.color2}"/></linearGradient></defs>`
        : `<defs><radialGradient id="${gid}"><stop offset="0" stop-color="${l.fill.color}"/><stop offset="1" stop-color="${l.fill.color2}"/></radialGradient></defs>`;
      fillRef = `url(#${gid})`;
    }
    let el: string;
    if (l.shape === 'path') el = `<path d="${toSvgD(l.subs ?? [], { a: w / (l.vw || w), b: 0, c: 0, d: h / (l.vh || h), e: 0, f: 0 })}" fill="${fillRef}" fill-rule="nonzero"${stroke} stroke-linejoin="round"/>`;
    else if (l.shape === 'rect') el = `<rect width="${w}" height="${h}" rx="${Math.min(l.radius, w / 2, h / 2)}" fill="${fillRef}"${stroke}/>`;
    else if (l.shape === 'ellipse') el = `<ellipse cx="${w / 2}" cy="${h / 2}" rx="${w / 2}" ry="${h / 2}" fill="${fillRef}"${stroke}/>`;
    else if (l.shape === 'line') el = `<line x1="0" y1="${h / 2}" x2="${w}" y2="${h / 2}" stroke="${l.fill.type === 'none' ? l.stroke.color : l.fill.color}" stroke-width="${Math.max(1, h)}" stroke-linecap="round"/>`;
    else {
      const pts: string[] = [];
      const rec = { moveTo: (x: number, y: number) => pts.push(`${x},${y}`), lineTo: (x: number, y: number) => pts.push(`${x},${y}`), beginPath() {}, closePath() {}, rect() {}, roundRect() {}, ellipse() {} };
      shapePath(rec as unknown as CanvasRenderingContext2D, l);
      el = `<polygon points="${pts.join(' ')}" fill="${fillRef}"${stroke}/>`;
    }
    return `${grad}<g ${tf}${attrs}>${el}</g>`;
  }
  const L = layoutText(l), s = l.style;
  if (L.vertical) {
    // טקסט אנכי: תו לכל tspan, ממורכז בעמודה — כמו ברינדור על הקנבס
    const adv = L.adv ?? s.size;
    const spans = L.lines.flatMap((col, i) => verticalChars(col).map((ch, k) => `<tspan x="${L.w - (i + 0.5) * L.lineH}" y="${(k + 0.5) * adv}">${esc(ch)}</tspan>`));
    return `<text ${tf}${attrs} text-anchor="middle" dominant-baseline="central" font-family="${esc(s.family)}" font-size="${s.size}" font-weight="${s.weight}"${s.italic ? ' font-style="italic"' : ''} fill="${s.color}">${spans.join('')}</text>`;
  }
  const anchor = s.align === 'center' ? 'middle' : (s.align === 'right') === (s.dir === 'rtl') ? 'start' : 'end';
  const x = s.align === 'center' ? L.w / 2 : s.align === 'left' ? 0 : s.align === 'right' ? L.w : s.dir === 'rtl' ? L.w : 0;
  const spans = L.lines.map((line, i) => {
    const base = i * L.lineH + (L.lineH - (L.ascent + L.descent)) / 2 + L.ascent;
    const st0 = L.starts?.[i] ?? 0;
    const inner = !l.runs?.length ? esc(line) : splitRuns(l, st0, st0 + line.length).map(([a, b]) => {
      const r = styleAt(l, a);
      return `<tspan fill="${r.color}" font-weight="${r.weight}" font-style="${r.italic ? 'italic' : 'normal'}" font-family="${esc(r.family)}"${r.underline ? ' text-decoration="underline"' : ''}>${esc(line.slice(a - st0, b - st0))}</tspan>`;
    }).join('');
    return `<tspan x="${x}" y="${base}">${inner}</tspan>`;
  });
  const deco = s.underline ? ' text-decoration="underline"' : '';
  return `<text ${tf}${attrs} direction="${s.dir}" text-anchor="${anchor}" font-family="${esc(s.family)}" font-size="${s.size}" font-weight="${s.weight}"${s.italic ? ' font-style="italic"' : ''} letter-spacing="${L.spacing}" fill="${s.color}"${deco}>${spans.join('')}</text>`;
}

/** תמונה ממוזערת לרשימת המסמכים */
export function thumbBlob(doc: Doc, max = 360): Promise<Blob> {
  // מסמך עם משטחי עבודה: כל המשטחים (בלי ה-Pasteboard), על רקע אפור כמו בסביבת העבודה
  const ab = thumbSource(doc);
  if (ab) {
    const { crop } = ab;
    const k = Math.min(1, max / Math.max(crop.w, crop.h));
    const c = renderDoc(ab.doc, { scale: k });
    const out = newCanvas(crop.w * k, crop.h * k), x = out.getContext('2d')!;
    x.fillStyle = '#2b2c31';
    x.fillRect(0, 0, out.width, out.height);
    x.drawImage(c, -crop.x * k, -crop.y * k);
    return new Promise((resolve) => out.toBlob((b) => resolve(b ?? new Blob()), 'image/png'));
  }
  const k = Math.min(1, max / Math.max(doc.width, doc.height));
  const c = renderDoc(doc, { scale: k });
  const out = newCanvas(c.width, c.height), x = out.getContext('2d')!;
  const s = 8;
  for (let yy = 0; yy < out.height; yy += s) for (let xx = 0; xx < out.width; xx += s) { x.fillStyle = (xx / s + yy / s) % 2 ? '#d9d9d9' : '#f4f4f4'; x.fillRect(xx, yy, s, s); }
  x.drawImage(c, 0, 0);
  return new Promise((resolve) => out.toBlob((b) => resolve(b ?? new Blob()), 'image/png'));
}

/* ---------- ענן (שרת המערכת) ---------- */

export interface CloudDoc {
  id: string; projectId: string | null; shotId?: string | null; name: string; width: number; height: number; size: number; updatedAt: string; thumbUrl: string;
  /** מסמך שמקושר לשוט: האם התמונה של השוט הוחלפה בשמירה הזו */
  shotImage?: { ok: boolean; error?: string };
}

async function json<T>(res: Response): Promise<T> {
  const t = await res.text();
  const d = t ? JSON.parse(t) : undefined;
  if (!res.ok) throw new Error(d?.error ?? `שגיאה ${res.status}`);
  return d as T;
}

export const cloud = {
  async list(projectId?: string | null, shotId?: string): Promise<CloudDoc[]> {
    const q = shotId ? `?shotId=${encodeURIComponent(shotId)}` : projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
    const r = await fetch(`/api/photoedit/docs${q}`);
    return (await json<{ docs: CloudDoc[] }>(r)).docs;
  },
  async load(id: string): Promise<Doc> {
    const r = await fetch(`/api/photoedit/docs/${id}`);
    const doc = await deserialize(await json(r));
    doc.serverId = id;
    return doc;
  },
  /** render=false: שמירה בלי להחליף את התמונה של השוט (השמירה הראשונה, מיד אחרי הפתיחה) */
  async save(doc: Doc, o: { render?: boolean } = {}): Promise<CloudDoc> {
    await healed();
    const at = lossEpoch();
    const body = await serializeBlob(doc);
    const fd = new FormData();
    if (doc.serverId) fd.append('id', doc.serverId);
    fd.append('name', doc.name);
    if (doc.projectId) fd.append('projectId', doc.projectId);
    if (doc.shotId) fd.append('shotId', doc.shotId);
    fd.append('width', String(doc.width));
    fd.append('height', String(doc.height));
    fd.append('doc', body, 'doc.photoedit');
    fd.append('thumb', await thumbBlob(doc), 'thumb.png');
    // מסמך של שוט: התמונה המלאה, שמחליפה את התמונה של השוט במערכת
    if (doc.shotId && o.render !== false) fd.append('render', await exportBlob(doc, { format: 'png', quality: 1, scale: 1, transparent: false, bg: '#ffffff' }), 'shot.png');
    if (lossEpoch() !== at) { dropTexts(doc); throw new Error('כרטיס המסך נפל באמצע השמירה. לשמור שוב'); }
    try { return await json<CloudDoc>(await fetch('/api/photoedit/docs', { method: 'POST', body: fd })); }
    catch (e) { dropTexts(doc); throw e; }
  },
  async remove(id: string) {
    await json(await fetch(`/api/photoedit/docs/${id}`, { method: 'DELETE' }));
  },
  async sources(projectId: string): Promise<{ project: { id: string; name: string }; images: Array<{ id: string; label: string; group: string; url: string }> }> {
    return json(await fetch(`/api/photoedit/sources/${projectId}`));
  },
  async projects(): Promise<Array<{ id: string; name: string; clientName?: string }>> {
    const d = await json<{ projects: Array<{ id: string; name: string; clientName?: string }> }>(await fetch('/api/dashboard'));
    return d.projects;
  },
  /** התוצאה חוזרת לפרויקט כקובץ (kind=photoedit) דרך נתיב הנכסים הקיים */
  async sendToProject(projectId: string, blob: Blob, filename: string) {
    const fd = new FormData();
    fd.append('file', new File([blob], filename, { type: blob.type }));
    return json<{ id: string }>(await fetch(`/api/projects/${projectId}/assets?kind=photoedit`, { method: 'POST', body: fd }));
  },
};

/* ---------- שחזור מקומי (IndexedDB) ---------- */

const DB = 'photoedit';
function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('recovery', { keyPath: 'id' });
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** data: מחרוזת ברשומות מגרסה קודמת, Blob בחדשות */
export interface RecoveryEntry { id: string; name: string; time: number; data: string | Blob }

export const recovery = {
  /** true = נשמר */
  async put(doc: Doc): Promise<boolean> {
    try {
      await healed();
      const at = lossEpoch();
      const data = await serializeBlob(doc);
      if (lossEpoch() !== at) return false;
      const db = await idb();
      await new Promise<void>((res, rej) => {
        const tx = db.transaction('recovery', 'readwrite');
        tx.objectStore('recovery').put({ id: doc.id, name: doc.name, time: Date.now(), data } satisfies RecoveryEntry);
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
        tx.onabort = () => dropTexts(doc);
      });
      return true;
    } catch { dropTexts(doc); return false; /* אחסון חסום — ממשיכים בלי שחזור מקומי */ }
  },
  async list(): Promise<RecoveryEntry[]> {
    try {
      const db = await idb();
      return await new Promise((res) => {
        const r = db.transaction('recovery').objectStore('recovery').getAll();
        r.onsuccess = () => res((r.result as RecoveryEntry[]).sort((a, b) => b.time - a.time));
        r.onerror = () => res([]);
      });
    } catch { return []; }
  },
  async open(e: RecoveryEntry): Promise<Doc> {
    return deserialize(JSON.parse(typeof e.data === 'string' ? e.data : await e.data.text()));
  },
  async remove(id: string) {
    try {
      const db = await idb();
      db.transaction('recovery', 'readwrite').objectStore('recovery').delete(id);
    } catch { /* */ }
  },
};

export function downloadBlob(blob: Blob, filename: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

export const safeName = (s: string) => (s || 'photoedit').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'photoedit';

export { rgba, ctx2d };

/* ---------- Vector Mask ב-SVG: clipPath במרחב המסמך ---------- */

function vclipDefs(l: Layer): string {
  if (!l.vmask?.enabled) return '';
  return `<defs><clipPath id="vm${l.id.replace(/[^a-z0-9]/gi, '').slice(0, 12)}" clipPathUnits="userSpaceOnUse"><path d="${toSvgD(l.vmask.subs)}" clip-rule="nonzero"/></clipPath></defs>`;
}
const vclipAttr = (l: Layer) => (l.vmask?.enabled ? ` clip-path="url(#vm${l.id.replace(/[^a-z0-9]/gi, '').slice(0, 12)})"` : '');
