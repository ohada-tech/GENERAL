/**
 * פתיחת PSD/PSB כשכבות עריכה. כלל: המראה קודם. מה שאפשר לערוך אצלנו (טקסט, צורה, אפקט, התאמה, מסכה) נפתח כעריך,
 * ומה שלא — נפתח כפיקסלים כמו שפוטושופ שמר, עם אזהרה בסיכום.
 */
import { staleVersion } from '../lib/autoUpdate';
import type { Layer as PLayer, LayerMaskData, Psd } from 'ag-psd';
import { adjustDef } from './adjust';
import { makeArtboard } from './artboards';
import { FONTS, weightsOf } from './fonts';
import type { Doc, Layer, Mask, RasterLayer, Rect, TextLayer, TextRun, TextStyle, XfLayer } from './model';
import { aabb, clamp, cornersOf, ctx2d, defaultTextStyle, makeAdjust, makeGroup, makeRaster, makeShape, makeText, newCanvas, uid, xfMatrix } from './model';
import { boundsOf, type SubPath } from './paths';
import { fontKey, insetSubs, neutralizeEnum, parseFontName, psdAdjust, psdBlend, psdColor, psdEffects, psdFill, psdSubs, simplePaths, type Warn } from './psd-map';
import { effectiveMask, renderDoc } from './render';
import { sanitizeRuns } from './runs';
import { clearTextCache, drawText, isPsName, layoutText, localFace } from './text';

export interface PsdResult { doc: Doc; warnings: string[]; layers: number; texts: number; reference: boolean }

interface Cx { W: number; H: number; angle: number; warn: Warn; texts: number; layers: number; custom: string[]; huge: boolean; masks: number }

/** מסכה בעורך היא קנבס בגודל המסמך (4 בתים לפיקסל). ממסמך כזה ומעלה כל מסכה שוקלת 160MB ויותר, ולכן
 *  מסכה של תמונה מוטמעת בתמונה, ורק מעט מסכות של שכבות אחרות נשארות לעריכה */
const HUGE = 40e6, HUGE_MASKS = 3;
/** מעל זה הדפדפן לא מצליח להחזיק קנבס של המסמך */
const MAX_AREA = 150e6, MAX_SIDE = 32767;

const HEB = /[֐-׿]/;

export async function openPsd(buf: ArrayBuffer, name: string, custom: Iterable<string>): Promise<PsdResult> {
  const head = new DataView(buf);
  if (buf.byteLength < 26 || head.getUint32(0) !== 0x38425053) throw new Error(`${name} אינו קובץ PSD תקין`);
  const mode = head.getUint16(24);
  if (mode === 7 || mode === 8 || mode === 9) throw new Error('קובץ ה-PSD שמור ב-Lab, Duotone או Multichannel. בפוטושופ: Image > Mode > RGB, לשמור ולפתוח שוב');
  const H = head.getUint32(14), W = head.getUint32(18);
  if (W > MAX_SIDE || H > MAX_SIDE || W * H > MAX_AREA) throw new Error(`המסמך גדול מדי לדפדפן (${W}×${H}). בפוטושופ: Image > Image Size, להקטין ולשמור שוב`);
  const { readPsd, initializeCanvas } = await import('ag-psd').catch(staleVersion);
  // הקנבסים שהספרייה יוצרת נכנסים לשכבות: גם הם משוחזרים אחרי נפילת כרטיס מסך
  initializeCanvas(newCanvas);
  let psd: Psd | null = null, fxModes = false;
  for (let tries = 0; !psd; tries++) {
    try {
      psd = readPsd(buf, { skipThumbnail: true, skipLinkedFilesData: true });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // ערך שהספרייה לא מכירה בתוך אפקט (למשל BlnM.fdiv) לא מפיל את כל הקובץ: מוחלף ב-Normal ומנסים שוב
      const bad = /enum: '(\w{4})\.(.{4})'/.exec(msg);
      if (tries < 12 && bad?.[1] === 'BlnM' && neutralizeEnum(new Uint8Array(buf), bad[1], bad[2], bad[2] === 'lddg' ? 'Scrn' : 'Nrml')) { fxModes = true; continue; }
      throw new Error(`לא הצלחתי לקרוא את ${name}: ${msg}`);
    }
  }
  return buildDoc(psd, name, custom, [...(mode === 4 ? ['צבעי CMYK (הומרו ל-RGB)'] : []), ...(fxModes ? ['מצב מיזוג בתוך אפקט'] : [])]);
}

export async function buildDoc(psd: Psd, name: string, custom: Iterable<string>, pre: string[] = []): Promise<PsdResult> {
  const count = new Map<string, number>();
  const warn: Warn = (w) => count.set(w, (count.get(w) ?? 0) + 1);
  for (const w of pre) warn(w);
  const res = psd.imageResources;
  const cx: Cx = { W: psd.width, H: psd.height, angle: res?.globalAngle ?? 120, warn, texts: 0, layers: 0, custom: [...custom], huge: psd.width * psd.height > HUGE, masks: 0 };
  const doc: Doc = {
    id: uid(), name: name.replace(/\.[a-z0-9]+$/i, ''), width: psd.width, height: psd.height, dpi: dpiOf(psd),
    layers: [], guides: { v: [], h: [] }, selection: null, fonts: [], projectId: null, serverId: null,
  };
  for (const g of res?.gridAndGuidesInformation?.guides ?? []) (g.direction === 'vertical' ? doc.guides.v : doc.guides.h).push(g.location);
  doc.layers = await convertList(psd.children ?? [], cx, true);
  if (!doc.layers.length && psd.canvas) doc.layers = [makeRaster('רקע', psd.canvas, psd.width / 2, psd.height / 2)];
  if (!doc.layers.length) doc.layers = [makeRaster('שכבה 1', newCanvas(psd.width, psd.height), psd.width / 2, psd.height / 2)];
  clearTextCache();
  let reference = false;
  if (psd.canvas && psd.children?.length && res?.versionInfo?.hasRealMergedData !== false && differs(doc, psd.canvas)) {
    const ref = makeRaster('ייחוס מפוטושופ', psd.canvas, psd.width / 2, psd.height / 2);
    ref.visible = false;
    doc.layers.push(ref);
    reference = true;
  }
  return { doc, warnings: [...count].map(([w, n]) => (n > 1 ? `${w}, ${n} שכבות` : w)), layers: cx.layers, texts: cx.texts, reference };
}

function dpiOf(psd: Psd): number {
  const r = psd.imageResources?.resolutionInfo;
  if (!r?.horizontalResolution) return 72;
  return Math.round(r.horizontalResolution * (r.horizontalResolutionUnit === 'PPCM' ? 2.54 : 1));
}

/** האם הרינדור שלנו שונה בבירור מהתמונה שפוטושופ שמר בקובץ (על רקע לבן, בהקטנה) */
function differs(doc: Doc, comp: HTMLCanvasElement): boolean {
  const k = Math.min(1, 480 / Math.max(doc.width, doc.height));
  const flat = (c: HTMLCanvasElement) => {
    const o = newCanvas(doc.width * k, doc.height * k), x = ctx2d(o, true);
    x.fillStyle = '#fff';
    x.fillRect(0, 0, o.width, o.height);
    x.imageSmoothingQuality = 'high';
    x.drawImage(c, 0, 0, o.width, o.height);
    return x.getImageData(0, 0, o.width, o.height).data;
  };
  const a = flat(renderDoc(doc, { scale: doc.width * doc.height > 12e6 ? k : 1 })), b = flat(comp);
  // קובץ שנשמר בלי תמונה ממוזגת אמיתית (צבע אחיד): אין למה להשוות
  if (b.every((v, i) => v === b[i & 3])) return false;
  let bad = 0;
  for (let i = 0; i < a.length; i += 4) if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > 48) bad++;
  return bad / (a.length / 4) > 0.004;
}

/* ---------- שכבות ---------- */

async function convertList(list: PLayer[], cx: Cx, top: boolean): Promise<Layer[]> {
  const out: Layer[] = [];
  for (let i = 0; i < list.length; i++) {
    const made = await convert(list[i], list, i, cx, top);
    out.push(...made);
  }
  return out;
}

async function convert(p: PLayer, list: PLayer[], i: number, cx: Cx, top: boolean): Promise<Layer[]> {
  const isBase = !p.clipping && !!list[i + 1]?.clipping;
  let l: Layer | null = null;
  const extra: Layer[] = [];
  // מסכה שהיא רינדור של הנתיב הווקטורי נספרת רק כשהנתיב לא הופך אצלנו לנתיב עריך
  let vectorDone = false;

  if (p.children) {
    const kids = await convertList(p.children, cx, false);
    const r = p.artboard?.rect;
    if (r && top) {
      const t = p.artboard!.backgroundType ?? 1;
      const bg = t === 2 ? '#000000' : t === 3 ? 'transparent' : t === 4 ? psdColor(p.artboard!.color, '#ffffff') : '#ffffff';
      l = makeArtboard({ x: r.left, y: r.top, w: r.right - r.left, h: r.bottom - r.top }, p.name ?? 'Artboard', bg, kids);
    } else {
      const g = makeGroup(kids, p.name ?? 'קבוצה');
      g.open = p.opened ?? false;
      l = g;
      if ((p.blendMode ?? 'pass through') === 'pass through' && kids.some((k) => k.visible && (k.type === 'adjust' || k.blend !== 'normal') && !k.clip)) warnOnce(cx, 'מיזוג או התאמה בתוך קבוצה (אצלנו חלים רק בתוך הקבוצה)');
    }
  } else if (p.adjustment) {
    const a = psdAdjust(p.adjustment, cx.warn);
    if (!a) { cx.warn(`התאמת ${p.adjustment.type} (דולגה)`); return []; }
    l = makeAdjust(a.kind, { ...adjustDef(a.kind).defaults(), ...a.p }, p.name ?? adjustDef(a.kind).name);
  } else if (p.text) {
    const t = await convertText(p, cx);
    const heavy = cx.huge && !!p.mask && !p.mask.fromVectorData && (!!p.hidden || cx.masks >= HUGE_MASKS);
    if (t.text && t.exact && !heavy) l = t.text;
    else {
      l = rasterOf(p, cx);
      if (t.text) {
        t.text.visible = !l && !p.hidden;
        t.text.name = `${t.text.name} (טקסט לעריכה)`;
        if (l) { extra.push(t.text); if (t.reason) cx.warn(t.reason); } else { l = t.text; }
      }
    }
    if (l) cx.texts += l.type === 'text' ? 1 : 0;
  } else if (p.vectorFill) {
    const s = shapeOf(p, cx);
    l = s ?? rasterOf(p, cx);
    if (s) vectorDone = true;
    else if (l) cx.warn('צורה או מילוי מורכבים (נפתחו כתמונה)');
  } else {
    if (p.placedLayer) cx.warn('Smart Object (נפתח כתמונה)');
    l = rasterOf(p, cx);
  }
  if (!l) {
    if (!isBase) return [];
    l = makeRaster(p.name ?? 'שכבה', newCanvas(cx.W, cx.H), cx.W / 2, cx.H / 2);
  }

  for (const x of [l, ...extra]) {
    x.opacity = clamp(p.opacity ?? 1, 0, 1);
    x.blend = psdBlend(p.blendMode, x === l ? cx.warn : () => {});
    x.clip = !!p.clipping;
    x.fx = psdEffects(p.effects, cx.angle, x === l ? cx.warn : () => {});
    x.locked = !!p.protected?.all;
    if (p.fillOpacity != null && p.fillOpacity < 1) x.fillOpacity = p.fillOpacity;
    const vm = p.vectorMask;
    if (vm && !vectorDone && vm.paths.length) {
      if (simplePaths(vm)) x.vmask = { subs: psdSubs(vm.paths), enabled: !vm.disable };
      else if (p.mask?.fromVectorData && p.mask.canvas) x.mask = maskFrom(p.mask, cx);
      else cx.warn('Vector Mask עם חיתוכים מורכבים');
    }
    const um = p.mask && !p.mask.fromVectorData ? p.mask : p.realMask;
    if (um && (um.canvas || um.defaultColor === 0) && !um.fromVectorData) {
      const density = p.mask?.userMaskDensity ?? um.userMaskDensity, feather = p.mask?.userMaskFeather ?? um.userMaskFeather;
      if (cx.huge && x.type === 'raster') {
        if (!um.disabled) x.canvas = bakeMask(x.canvas, p.left ?? 0, p.top ?? 0, um, density, feather);
        warnOnce(cx, 'מסכות של תמונות (הוטמעו בתמונה, כי המסמך ענק)');
      } else if (!cx.huge || x === l) {
        const m = maskFrom(um, cx);
        m.density = density ?? m.density;
        m.feather = feather ?? m.feather;
        x.mask = m;
        cx.masks++;
      }
    }
  }
  if (p.name && (l.type === 'text' || l.type === 'shape')) l.name = p.name;
  if (!extra.length || l.type !== 'text') l.visible = !p.hidden;
  cx.layers++;
  // הטקסט העריך מעל התמונה שלו. אם התמונה היא בסיס לחיתוך הוא יורד מתחתיה, כדי לא לשבור את שרשרת החיתוך
  return isBase ? [...extra, l] : [l, ...extra];
}

const warnedOnce = new WeakMap<Cx, Set<string>>();
function warnOnce(cx: Cx, w: string) {
  const s = warnedOnce.get(cx) ?? new Set<string>();
  warnedOnce.set(cx, s);
  if (!s.has(w)) { s.add(w); cx.warn(w); }
}

function rasterOf(p: PLayer, cx: Cx): RasterLayer | null {
  const c = p.canvas;
  if (!c || !c.width || !c.height) return null;

  return makeRaster(p.name ?? 'שכבה', c, (p.left ?? 0) + c.width / 2, (p.top ?? 0) + c.height / 2);
}

function shapeOf(p: PLayer, cx: Cx): XfLayer | null {
  const fill = psdFill(p.vectorFill);
  if (!fill) return null;
  const vm = p.vectorMask;
  if (!vm?.paths.length) {
    const s = makeShape('rect', cx.W / 2, cx.H / 2, cx.W, cx.H, fill, { on: false, color: '#000000', width: 0 });
    return s;
  }
  if (!simplePaths(vm) || vm.disable) return null;
  let subs: SubPath[] = psdSubs(vm.paths);
  let b = boundsOf(subs);
  if (!b) return null;
  const vs = p.vectorStroke;
  const stroke = { on: false, color: '#000000', width: 0 };
  if (vs?.strokeEnabled) {
    if (vs.content && vs.content.type !== 'color') return null;
    if ((vs.lineDashSet?.length ?? 0) > 0 || (vs.opacity ?? 1) < 1) return null;
    stroke.on = true;
    stroke.color = vs.content?.type === 'color' ? psdColor(vs.content.color) : '#000000';
    const u = vs.lineWidth;
    stroke.width = (u?.value ?? 1) * (u?.units === 'Points' ? (vs.resolution ?? 72) / 72 : 1);
    const d = vs.lineAlignment === 'outside' ? -stroke.width / 2 : vs.lineAlignment === 'center' ? 0 : stroke.width / 2;
    if (d && subs.length > 1) return null;
    if (d) { subs = insetSubs(subs, b, d); b = boundsOf(subs)!; }
  }
  if (vs && vs.fillEnabled === false) fill.type = 'none';
  const w = Math.max(1, b.w), h = Math.max(1, b.h);
  const s = makeShape('path', b.x + b.w / 2, b.y + b.h / 2, w, h, fill, stroke);
  const ox = b.x - (w - b.w) / 2, oy = b.y - (h - b.h) / 2;
  s.subs = subs.map((q) => ({ ...q, pts: q.pts.map((a) => ({ ...a, x: a.x - ox, y: a.y - oy, ix: a.ix - ox, iy: a.iy - oy, ox: a.ox - ox, oy: a.oy - oy })) }));
  s.vw = w; s.vh = h;
  return s;
}

/** מסכת אפור של פוטושופ → אלפא בגודל המסמך; מחוץ לתיבה שלה חל צבע ברירת המחדל */
function maskFrom(m: LayerMaskData, cx: Cx): Mask {
  return { canvas: maskCanvas(m, 0, 0, cx.W, cx.H), enabled: !m.disabled, ...(m.userMaskDensity != null ? { density: m.userMaskDensity } : {}), ...(m.userMaskFeather ? { feather: m.userMaskFeather } : {}) };
}

/** המסכה מוכפלת בפיקסלים של השכבה */
function bakeMask(src: HTMLCanvasElement, left: number, top: number, m: LayerMaskData, density?: number, feather?: number): HTMLCanvasElement {
  const c = newCanvas(src.width, src.height), x = ctx2d(c);
  x.drawImage(src, 0, 0);
  x.globalCompositeOperation = 'destination-in';
  x.drawImage(effectiveMask({ canvas: maskCanvas(m, left, top, src.width, src.height), density, feather }), 0, 0);
  return c;
}

/** חלון של המסכה במרחב המסמך */
function maskCanvas(m: LayerMaskData, left: number, top: number, w: number, h: number): HTMLCanvasElement {
  const c = newCanvas(w, h), x = ctx2d(c);
  if ((m.defaultColor ?? 0) > 127) { x.fillStyle = '#fff'; x.fillRect(0, 0, w, h); }
  if (m.canvas && m.canvas.width && m.canvas.height) {
    const g = newCanvas(m.canvas.width, m.canvas.height), gx = ctx2d(g, true);
    gx.drawImage(m.canvas, 0, 0);
    const im = gx.getImageData(0, 0, g.width, g.height), d = im.data;
    for (let i = 0; i < d.length; i += 4) { d[i + 3] = d[i]; d[i] = d[i + 1] = d[i + 2] = 255; }
    gx.putImageData(im, 0, 0);
    x.clearRect((m.left ?? 0) - left, (m.top ?? 0) - top, g.width, g.height);
    x.drawImage(g, (m.left ?? 0) - left, (m.top ?? 0) - top);
  }
  return c;
}

/* ---------- טקסט ---------- */

const fontCache = new Map<string, Promise<boolean>>();

/** הפונט קיים במחשב (או נטען): מידות שונות מאלה של פונט חלופי */
function systemHas(family: string): boolean {
  const x = ctx2d(newCanvas(1, 1));
  return ['monospace', 'serif'].some((fb) => {
    x.font = `40px ${fb}`;
    const a = x.measureText('mmWiשאlg8').width;
    x.font = `40px "${family}", ${fb}`;
    return Math.abs(x.measureText('mmWiשאlg8').width - a) > 0.5;
  }) && !!family;
}

const SPECIAL = /cond|narrow|compress|extended|wide|expanded|caption|display|cn$/i;

async function resolveFont(ps: string, cx: Cx): Promise<{ family: string; weight: number; italic: boolean; found: boolean }> {
  const f = parseFontName(ps);
  const own = cx.custom.find((c) => fontKey(c) === fontKey(ps)) ?? cx.custom.find((c) => fontKey(c) === fontKey(f.family));
  if (own) return { ...f, family: own, weight: fontKey(own) === fontKey(ps) ? 400 : f.weight, found: true };
  // פונט משתנה נשמר בשם כמו AssistantRoman-Bold או HeeboVariable-Bold
  const plain = fontKey(f.family).replace(/(roman|variable|vf|italic)+$/, '');
  const g = FONTS.find((d) => [fontKey(f.family), fontKey(ps), plain].includes(fontKey(d.family)));
  if (g) {
    const ws = weightsOf(g.family);
    const weight = ws.reduce((a, b) => (Math.abs(b - f.weight) < Math.abs(a - f.weight) ? b : a));
    const spec = `${f.italic ? 'italic ' : ''}${weight} 40px "${g.family}"`;
    if (!fontCache.has(spec)) {
      const late = new Promise<boolean>((r) => setTimeout(() => r(false), 7000));
      fontCache.set(spec, Promise.race([document.fonts.load(spec, 'אשA1').then((x) => x.length > 0, () => false), late]));
    }
    const found = await fontCache.get(spec)!;
    if (!found) fontCache.delete(spec);
    return { family: g.family, weight, italic: f.italic, found };
  }
  // רוחב או גזרה מיוחדת (Condensed, Narrow…) לא ניתנים לבחירה לפי שם משפחה: לוקחים את הפונט המדויק לפי שם ה-PostScript
  if (isPsName(ps) && SPECIAL.test(ps.slice(ps.indexOf('-'))) && await localFace(ps)) return { family: ps, weight: 400, italic: false, found: true };
  const local = [f.family, f.family.replace(/ /g, '')].find(systemHas);
  if (local) return { ...f, family: local, found: true };
  if (isPsName(ps) && await localFace(ps)) return { family: ps, weight: 400, italic: false, found: true };
  return { ...f, found: false };
}

async function convertText(p: PLayer, cx: Cx): Promise<{ text: TextLayer | null; exact: boolean; reason?: string }> {
  const t = p.text!;
  const raw = t.text.replace(/\u0003/g, '\n').replace(/\r\n?/g, '\n');
  const text = raw.replace(/\n+$/, '');
  if (!text.trim()) return { text: null, exact: false };
  const tr = t.transform ?? [1, 0, 0, 1, 0, 0];
  const [a, b, c, d, tx, ty] = tr;
  const ky = Math.hypot(c, d) || 1, kx = Math.hypot(a, b) || 1;
  const rot = (Math.atan2(b, a) * 180) / Math.PI;

  let reason: string | undefined;
  const bad = (r: string) => { reason ??= r; };
  // ברירת המחדל של השכבה היא הסגנון של הקטע הארוך ביותר; השאר נשמרים כקטעים
  const def = t.style ?? {};
  const runs = (t.styleRuns ?? []).map((r) => ({ length: r.length, style: { ...def, ...r.style } }));
  const longest = runs.length ? runs.reduce((m, r) => (r.length > m.length ? r : m)) : { length: text.length, style: def };
  const main = longest.style;
  const psFont = main.font?.name ?? 'Arial';
  const font = await resolveFont(psFont, cx);
  if (!font.found) bad(`פונט חסר: ${psFont}`);
  const size = (main.fontSize ?? 12) * ky * (main.verticalScale ?? 1);
  const rtl = HEB.test(text);
  const just = t.paragraphStyleRuns?.[0]?.style.justification ?? t.paragraphStyle?.justification ?? 'left';
  const style: TextStyle = {
    ...defaultTextStyle(), family: font.family, weight: main.fauxBold ? Math.max(700, font.weight) : font.weight, italic: font.italic || !!main.fauxItalic,
    size: Math.round(size * 100) / 100, color: psdColor(main.fillColor), tracking: main.tracking ?? 0,
    leading: main.autoLeading === false && main.leading ? Math.round(main.leading * ky * 100) / 100 : 0,
    align: just === 'center' ? 'center' : just === 'right' ? 'right' : just === 'left' ? 'left' : 'justify',
    dir: rtl ? 'rtl' : 'ltr', kerning: true, underline: !!main.underline, caps: main.fontCaps === 2,
  };
  const auto = t.paragraphStyleRuns?.[0]?.style.autoLeading ?? t.paragraphStyle?.autoLeading ?? 1.2;
  if (!style.leading && Math.abs(auto - 1.2) > 0.01) style.leading = Math.round(size * auto * 100) / 100;

  const out: TextRun[] = [];
  let at = 0;
  for (const r of runs) {
    const s = at, e = Math.min(text.length, at + r.length);
    at += r.length;
    if (e <= s || !text.slice(s, e).trim()) continue;
    const f = await resolveFont(r.style.font?.name ?? psFont, cx);
    if (!f.found) bad(`פונט חסר: ${r.style.font?.name ?? psFont}`);
    if (Math.abs((r.style.fontSize ?? 12) - (main.fontSize ?? 12)) > 0.5) bad('טקסט בכמה גדלים באותה שכבה');
    if ((r.style.baselineShift ?? 0) !== 0) bad('טקסט עם Baseline Shift');
    out.push({ s, e, color: psdColor(r.style.fillColor), weight: r.style.fauxBold ? Math.max(700, f.weight) : f.weight, italic: f.italic || !!r.style.fauxItalic, underline: !!r.style.underline, family: f.family });
  }
  if (t.warp && t.warp.style && t.warp.style !== 'none') bad('טקסט מעוות (Warp Text)');
  if (t.orientation === 'vertical') bad('טקסט אנכי');
  if (t.textPath?.data?.type === 2 || (t.textPath?.bezierCurve?.controlPoints?.length && t.shapeType !== 'box' && t.textOnPath)) bad('טקסט על נתיב');
  if (Math.abs(a * c + b * d) > 0.02 * kx * ky) bad('טקסט מוטה (Skew)');

  const box = t.shapeType === 'box' && t.boxBounds?.length === 4 ? t.boxBounds : null;
  const sx = (kx / ky) * (main.horizontalScale ?? 1) / (main.verticalScale ?? 1);
  const l = makeText(text, style, tx, ty, box ? ((box[2] - box[0]) * kx) / sx : null);
  const base = { ...style };
  l.runs = sanitizeRuns(out, text.length).map((r) => {
    const o = { ...r } as unknown as Record<string, unknown>;
    for (const k of ['color', 'weight', 'italic', 'underline', 'family'] as const) if (o[k] === base[k]) delete o[k];
    return o as unknown as TextRun;
  }).filter((r) => Object.keys(r).length > 2);
  if (!l.runs.length) delete l.runs;
  l.t.rot = Math.round(rot * 1000) / 1000;
  l.t.sx = (a * d - b * c < 0 ? -1 : 1) * Math.round(sx * 1000) / 1000;
  clearTextCache();
  place(l, tr, box, kx, ky);

  // התיבה של פוטושופ היא האמת: בוחרים יישור (בעברית שמאל/ימין יכולים להתהפך) ומצמידים לדיו
  const target: Rect | null = p.canvas?.width ? { x: p.left ?? 0, y: p.top ?? 0, w: p.canvas.width, h: p.canvas.height } : null;
  const inside = target && target.x >= 1 && target.y >= 1 && target.x + target.w < cx.W && target.y + target.h < cx.H;
  if (inside && target && !reason) {
    const tries: TextStyle['align'][] = rtl && text.includes('\n') || (rtl && box) ? (style.align === 'left' ? ['left', 'right'] : style.align === 'right' ? ['right', 'left'] : [style.align]) : [style.align];
    let best: { align: TextStyle['align']; x: number; y: number; score: number; ink: Rect } | null = null;
    for (const al of tries) {
      l.style = { ...l.style, align: al };
      clearTextCache();
      place(l, tr, box, kx, ky);
      const ink = inkOf(l);
      if (!ink) continue;
      // טקסט שונה מעט ברוחב: מצמידים לצד של היישור
      const dx = al === 'right' ? target.x + target.w - (ink.x + ink.w) : al === 'center' ? target.x + target.w / 2 - (ink.x + ink.w / 2) : target.x - ink.x;
      const dy = target.y + target.h / 2 - (ink.y + ink.h / 2);
      const X = l.t.x + dx, Y = l.t.y + dy;
      l.t = { ...l.t, x: X, y: Y };
      const score = tries.length > 1 ? overlap(l, p.canvas!, target) : 1;
      if (!best || score > best.score + 0.01) best = { align: al, x: X, y: Y, score, ink };
    }
    if (best) {
      l.style = { ...l.style, align: best.align };
      l.t = { ...l.t, x: best.x, y: best.y };
      const rw = best.ink.w / target.w, rh = best.ink.h / target.h;
      if (rw < 0.85 || rw > 1.18 || rh < 0.8 || rh > 1.25) bad('טקסט שיוצא אצלנו במידות אחרות');
    }
  }
  return { text: l, exact: !reason, reason: reason ? `${reason} (נפתח כתמונה, עם שכבת טקסט מוסתרת לעריכה)` : undefined };
}

/** מרכז השכבה לפי עוגן פוטושופ: תחילת שורת הבסיס (Point) או פינת התיבה (Paragraph) */
function place(l: TextLayer, tr: number[], box: number[] | null, kx: number, ky: number) {
  const L = layoutText(l);
  const [a, b, c, d, tx, ty] = tr;
  let lx: number, ly: number; // מרכז השכבה ביחידות הטקסט
  if (box) { lx = (box[0] + box[2]) / 2; ly = box[1] + L.h / 2 / ky; }
  else {
    const w = (L.w * l.t.sx) / kx;
    lx = l.style.align === 'right' ? -w / 2 : l.style.align === 'center' ? 0 : w / 2;
    const baseline = (L.lineH - (L.ascent + L.descent)) / 2 + L.ascent;
    ly = (L.h / 2 - baseline) / ky;
  }
  l.t = { ...l.t, x: a * lx + c * ly + tx, y: b * lx + d * ly + ty };
}

function drawInk(l: TextLayer, w: number, h: number, ox: number, oy: number) {
  const c = newCanvas(w, h), x = ctx2d(c, true), L = layoutText(l);
  x.setTransform(new DOMMatrix().translateSelf(-ox, -oy).multiplySelf(xfMatrix(l.t, L.w, L.h)));
  drawText(x, l);
  return x.getImageData(0, 0, c.width, c.height);
}

/** תיבת הדיו בפועל, במרחב המסמך */
function inkOf(l: TextLayer): Rect | null {
  const L = layoutText(l), pad = Math.ceil(l.style.size * 0.6);
  const bb = aabb(cornersOf(xfMatrix(l.t, L.w, L.h), L.w, L.h));
  const X = Math.floor(bb.x) - pad, Y = Math.floor(bb.y) - pad;
  const im = drawInk(l, Math.ceil(bb.w) + pad * 2, Math.ceil(bb.h) + pad * 2, X, Y);
  let x0 = im.width, y0 = im.height, x1 = -1, y1 = -1;
  for (let y = 0; y < im.height; y++) for (let x = 0; x < im.width; x++) if (im.data[(y * im.width + x) * 4 + 3] > 8) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return x1 < 0 ? null : { x: X + x0, y: Y + y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

/** חפיפת הדיו שלנו עם הפיקסלים של פוטושופ (0..1) */
function overlap(l: TextLayer, src: HTMLCanvasElement, t: Rect): number {
  const a = drawInk(l, t.w, t.h, t.x, t.y).data;
  const c = newCanvas(t.w, t.h), x = ctx2d(c, true);
  x.drawImage(src, 0, 0);
  const b = x.getImageData(0, 0, c.width, c.height).data;
  let both = 0, any = 0;
  for (let i = 3; i < a.length; i += 4) { const p = a[i] > 100, q = b[i] > 100; if (p || q) any++; if (p && q) both++; }
  return any ? both / any : 0;
}
