/**
 * Remove Tool (J, בקבוצת הריפוי) ו-Edit > Delete and Fill Selection (Shift+Delete) — כמו בפוטושופ.
 *  - מורחים על מה שרוצים להעלים (סימון ורוד-שקוף); בשחרור הוא נמחק והרקע משוחזר במודל LaMa בדפדפן.
 *  - קו שנסגר על עצמו (מקיפים אובייקט) = כל מה שבפנים נמחק, בלי למרוח על כולו.
 *  - "Remove after each stroke" כבוי: אוספים כמה משיכות ומפעילים ב-Enter / בכפתור.
 * כותב לשכבה הפעילה (copy-on-write, פעולה אחת בהיסטוריה). Sample All Layers — או שכבה ריקה באזור —
 * דוגם מהקומפוזיציה, כך שאפשר להסיר לתוך שכבה ריקה מעל התמונה (לא הרסני).
 */
import type { Editor } from './editor';
import type { Pt, RasterLayer } from './model';
import { newCanvas } from './model';
import type { Img } from './pixel-algo';
import { beginPx, cancelPx, drawBrushCursor, endPx, flushPx, localAlpha, markDirty, type PxStroke } from './paint-engine';
import type { Tool } from './tools';
import { dilate, inpaint, warm } from './ai-local';

const TINT = 'rgb(255,40,150)';

const S = {
  /** המשיכות שמחכות להסרה, במרחב המסמך (קנבס בגודל המסמך) */
  pending: null as HTMLCanvasElement | null,
  stroke: null as Pt[] | null,
  cursor: null as Pt | null,
  running: false,
};

const opts = (ed: Editor) => ed.opts.remove;

function pendingCanvas(ed: Editor) {
  const d = ed.doc!;
  if (!S.pending || S.pending.width !== d.width || S.pending.height !== d.height) S.pending = newCanvas(d.width, d.height);
  return S.pending;
}

function strokeTo(ed: Editor, a: Pt, b: Pt) {
  const x = pendingCanvas(ed).getContext('2d')!;
  x.strokeStyle = TINT;
  x.fillStyle = TINT;
  x.lineCap = 'round';
  x.lineJoin = 'round';
  x.lineWidth = Math.max(1, opts(ed).size);
  x.beginPath();
  x.moveTo(a.x, a.y);
  x.lineTo(b.x + (a.x === b.x && a.y === b.y ? 0.01 : 0), b.y);
  x.stroke();
}

const pathLen = (p: Pt[]) => p.reduce((s, q, i) => (i ? s + Math.hypot(q.x - p[i - 1].x, q.y - p[i - 1].y) : 0), 0);

/** קו שחוזר לנקודת ההתחלה = לולאה — ממלאים את הפנים */
function closeLoop(ed: Editor, pts: Pt[]) {
  const size = opts(ed).size;
  if (pts.length < 8) return;
  const L = pathLen(pts);
  const a = pts[0], b = pts[pts.length - 1];
  if (L < size * 4 || Math.hypot(a.x - b.x, a.y - b.y) > Math.max(size * 1.2, L * 0.08)) return;
  const x = pendingCanvas(ed).getContext('2d')!;
  x.fillStyle = TINT;
  x.beginPath();
  pts.forEach((p, i) => (i ? x.lineTo(p.x, p.y) : x.moveTo(p.x, p.y)));
  x.closePath();
  x.fill();
}

function clearPending(ed: Editor) {
  S.pending = null;
  S.stroke = null;
  ed.redraw(false);
  ed.emit();
}

export const hasPendingRemove = () => !!S.pending;

/**
 * הסרה לפי מסכה במרחב המסמך (קנבס שהאלפא שלו = מה להסיר) על השכבה הפעילה.
 * מחזיר true כשהפעולה נכנסה להיסטוריה.
 */
export async function removeByMask(ed: Editor, maskDoc: HTMLCanvasElement, o: { allLayers: boolean; grow: number; label: string; what: string }): Promise<boolean> {
  const d = ed.doc!;
  let ps: PxStroke | null = beginPx(ed, { doc: { x: 0, y: 0 } }, { sampleAll: true, what: o.what });
  if (!ps) return false;
  const layer = ed.layer(ps.layerId) as RasterLayer | null;
  const base = layer?.canvas ?? null;
  const W = ps.img.w, H = ps.img.h;
  try {
    const a = localAlpha(maskDoc, ps.inv, W, H);
    let m: Uint8Array = new Uint8Array(W * H);
    let any = false;
    for (let i = 0; i < m.length; i++) {
      // רק בתוך הבחירה, אם יש
      const inSel = !ps.sel || ps.sel[i] > 127;
      if (a[i] > 40 && inSel) { m[i] = 1; any = true; }
    }
    if (!any) { cancelPx(ed); ps = null; return false; }
    m = dilate(m, W, H, Math.max(1, o.grow * ps.scale));
    // שכבה ריקה באזור (או Sample All Layers) → דוגמים מהקומפוזיציה; אחרת מהשכבה עצמה
    let empty = true;
    for (let i = 0; i < m.length && empty; i += 7) if (m[i] && ps.orig[i * 4 + 3] > 8) empty = false;
    const src: Img = (o.allLayers || empty) && ps.sample ? ps.sample : { data: ps.orig, w: W, h: H };
    ed.status = 'Remove · מסיר…';
    ed.emit();
    const out = await inpaint(ed, src.data, W, H, m, 2);
    if (!out) { cancelPx(ed); ps = null; return false; }
    // בזמן ההמתנה המסמך או השכבה השתנו (ביטול, מעבר מסמך) — לא דורסים
    const now = ed.layer(ps.layerId) as RasterLayer | null;
    if (ed.doc !== d || !now || now.canvas !== base) { cancelPx(ed); ps = null; ed.toast('השכבה השתנתה בזמן ההסרה — לא הוחל', 'error'); return false; }
    const { data, weight, R } = out;
    const px = ps.img.data, org = ps.orig;
    for (let y = R.y0; y < R.y1; y++) for (let x = R.x0; x < R.x1; x++) {
      const i = y * W + x, t = weight[i];
      if (t <= 0) continue;
      const j = i * 4;
      for (let c = 0; c < 3; c++) px[j + c] = org[j + c] * (1 - t) + data[j + c] * t;
      px[j + 3] = Math.max(org[j + 3], 255 * t);
    }
    markDirty(ps, R);
    flushPx(ed, ps);
    endPx(ed, ps, o.label);
    ps = null;
    return true;
  } catch (e) {
    if (ps) cancelPx(ed);
    ed.toast(`ההסרה נכשלה: ${e instanceof Error ? e.message : String(e)}`, 'error');
    return false;
  } finally {
    ed.status = '';
    ed.emit();
  }
}

async function applyPending(ed: Editor) {
  if (!S.pending || S.running) return;
  const o = opts(ed);
  S.running = true;
  ed.redraw(false);
  try {
    // הסימון כבר כולל את רוחב המברשת; הרחבה קטנה לכיסוי שוליים רכים של האובייקט
    await removeByMask(ed, S.pending, { allLayers: o.allLayers, grow: Math.max(2, o.size * 0.06), label: 'הסרה · Remove', what: 'Remove Tool' });
  } finally {
    S.running = false;
    clearPending(ed);
  }
}

export const RemoveTool: Tool = {
  id: 'remove',
  cursor: () => 'none',
  activate(ed) { warm(ed, 'lama'); },
  down(ed, e) {
    if (S.running) { ed.toast('רגע — עוד מסיר את הקודם', 'error'); return; }
    S.stroke = [e.doc];
    strokeTo(ed, e.doc, e.doc);
    ed.beginInteract();
    ed.redraw(false);
  },
  move(ed, e) {
    S.cursor = e.screen;
    const s = S.stroke;
    if (!s) { ed.redraw(false); return; }
    strokeTo(ed, s[s.length - 1], e.doc);
    s.push(e.doc);
    ed.redraw(false);
  },
  hover(ed, e) { S.cursor = e.screen; ed.redraw(false); },
  up(ed) {
    const s = S.stroke;
    S.stroke = null;
    ed.endInteract();
    if (!s) return;
    closeLoop(ed, s);
    ed.emit();
    if (opts(ed).auto) void applyPending(ed);
    else ed.redraw(false);
  },
  key(ed, combo) {
    if (combo === 'Enter' && S.pending && !S.running) { void applyPending(ed); return true; }
    if (combo === 'Escape' && S.pending && !S.running) { clearPending(ed); return true; }
    return false;
  },
  cancel(ed) { if (S.stroke) { S.stroke = null; ed.endInteract(); } if (!S.running) clearPending(ed); },
  deactivate() { S.cursor = null; if (!S.running) { S.pending = null; S.stroke = null; } },
  overlay(ed, x) {
    if (S.pending) {
      const o = ed.toScreen({ x: 0, y: 0 }), ux = ed.toScreen({ x: 1, y: 0 }), uy = ed.toScreen({ x: 0, y: 1 });
      x.save();
      x.transform(ux.x - o.x, ux.y - o.y, uy.x - o.x, uy.y - o.y, o.x, o.y);
      // בזמן ההסרה הסימון מהבהב קלות — רואים שמשהו קורה
      x.globalAlpha = S.running ? 0.3 + 0.2 * Math.sin(performance.now() / 180) : 0.5;
      x.drawImage(S.pending, 0, 0);
      x.restore();
      if (S.running) requestAnimationFrame(() => ed.redraw(false));
    }
    drawBrushCursor(ed, x, S.cursor, opts(ed).size);
  },
};

/** Edit > Delete and Fill Selection (Shift+Delete): הבחירה נמחקת ומתמלאת ברקע מתאים, ואז הבחירה מתבטלת */
export async function deleteAndFill(ed: Editor) {
  const d = ed.doc;
  if (!d) return;
  if (!d.selection) { ed.toast('קודם לבחור את מה שרוצים להעלים (למשל בכלי Object Selection · W)', 'error'); return; }
  const sel = d.selection;
  // הבחירה מגבילה את beginPx — כאן היא עצמה המסכה, אז מסירים אותה זמנית מהחישוב
  d.selection = null;
  let ok = false;
  try {
    ok = await removeByMask(ed, sel, { allLayers: ed.opts.remove.allLayers, grow: Math.max(3, Math.min(d.width, d.height) * 0.004), label: 'מחיקה ומילוי · Delete and Fill', what: 'Delete and Fill' });
  } finally {
    if (ed.doc === d && !d.selection) d.selection = ok ? null : sel;
    if (ok) ed.st!.lastSelection = sel;
    ed.redraw(false);
    ed.emit();
  }
}
