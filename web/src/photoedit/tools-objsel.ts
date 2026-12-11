/**
 * Object Selection Tool (W, באותה קבוצה עם Quick Selection ו-Magic Wand) — כמו בפוטושופ:
 *  - Object Finder: מעבר עם העכבר מעל אובייקט צובע אותו; לחיצה בוחרת אותו.
 *  - גרירה של מלבן או לאסו סביב אובייקט = בחירה של האובייקט שבתוכו.
 *  - Shift = הוספה, Alt = חיסור (גם לאובייקט שלם בלחיצה אחת).
 * המנוע: SAM 2.1 בדפדפן (ai-local). הקידוד של התמונה רץ פעם אחת (~0.5s ב-WebGPU), כל מסכה ~50ms.
 * בלחיצה: מעבר שני על חיתוך סביב האובייקט ברזולוציה גבוהה — קצוות חדים גם במסמך גדול.
 */
import type { Editor } from './editor';
import type { Pt, Rect } from './model';
import { newCanvas } from './model';
import { abRect, artboardAt } from './artboards';
import { renderDoc, renderSingle } from './render';
import { canvasFromAlpha, docKey } from './select-ops';
import { combine, type SelMode } from './selection';
import type { PtrEvt, Tool } from './tools';
import { maskBox, maskOverlay, maskToAlpha, samDecode, samEncode, samForget, warm, type SamMask, type SamView } from './ai-local';

const HOVER_RGB: [number, number, number] = [40, 130, 255];

interface DragState { start: Pt; cur: Pt; pts: Pt[]; mode: SelMode; screen0: Pt }

const S = {
  key: '',
  src: null as HTMLCanvasElement | null,
  views: new Map<string, Promise<SamView>>(),
  hover: null as { m: SamMask; canvas: HTMLCanvasElement; at: Pt } | null,
  inflight: false,
  pending: null as Pt | null,
  lastAsk: null as Pt | null,
  drag: null as DragState | null,
  cursor: null as { p: Pt; alt: boolean; shift: boolean } | null,
  working: false,
  failed: '',
};

const opts = (ed: Editor) => ed.opts.objsel;

/** המקור (קומפוזיציה או השכבה הפעילה) — נבנה מחדש רק כשהמסמך השתנה */
function source(ed: Editor) {
  const d = ed.doc!, a = ed.active;
  const all = opts(ed).allLayers || !a || a.type === 'adjust';
  const key = docKey(d, all, a);
  if (key !== S.key || !S.src) {
    S.key = key;
    S.src = all ? renderDoc(d, { scale: 1 }) : renderSingle(a!, d);
    S.views.clear();
    S.hover = null;
  }
  return { key: S.key, src: S.src };
}

/** האזור שמקודדים: משטח העבודה שמתחת לנקודה, או המסמך כולו */
function regionAt(ed: Editor, p: Pt): Rect {
  const d = ed.doc!;
  const ab = artboardAt(d, p);
  const r = ab ? abRect(ab) : { x: 0, y: 0, w: d.width, h: d.height };
  const x0 = Math.max(0, r.x), y0 = Math.max(0, r.y), x1 = Math.min(d.width, r.x + r.w), y1 = Math.min(d.height, r.y + r.h);
  return { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
}

function viewFor(ed: Editor, rect: Rect): Promise<SamView> {
  const { key, src } = source(ed);
  const vk = `${key}|${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.w)},${Math.round(rect.h)}`;
  let v = S.views.get(vk);
  if (!v) {
    v = samEncode(ed, vk, src, rect);
    v.catch(() => S.views.delete(vk));
    S.views.set(vk, v);
    // לא יותר משלושה קידודים חיים
    if (S.views.size > 3) S.views.delete(S.views.keys().next().value!);
    samForget(ed, [...S.views.keys()]);
  }
  return v;
}

const inDoc = (ed: Editor, p: Pt) => { const d = ed.doc!; return p.x >= 0 && p.y >= 0 && p.x < d.width && p.y < d.height; };

/* ---------- Object Finder (מעבר עכבר) ---------- */

async function askHover(ed: Editor, p: Pt) {
  if (S.inflight) { S.pending = p; return; }
  S.inflight = true;
  try {
    if (!inDoc(ed, p)) { S.hover = null; return; }
    const v = await viewFor(ed, regionAt(ed, p));
    if (S.drag || !opts(ed).finder || ed.tool !== 'wand' || ed.opts.wand.mode !== 'object') return;
    const m = await samDecode(ed, v, [{ x: p.x, y: p.y, on: true }], null);
    // האזור המודגש צריך להכיל את הנקודה (אחרת SAM ניחש משהו אחר — לא מציגים)
    S.hover = maskBox(m) ? { m, canvas: maskOverlay(m, HOVER_RGB, 0.42), at: p } : null;
    S.failed = '';
  } catch (e) {
    S.hover = null;
    const msg = e instanceof Error ? e.message : String(e);
    if (msg !== 'stale' && msg !== S.failed) { S.failed = msg; ed.toast(`זיהוי האובייקטים לא נטען: ${msg}`, 'error'); }
  } finally {
    S.inflight = false;
    ed.redraw(false);
    if (S.pending) { const q = S.pending; S.pending = null; void askHover(ed, q); }
  }
}

/* ---------- בחירה ---------- */

function padRect(r: Rect, k: number, min: number, bound: Rect): Rect {
  // מרובע בערך (SAM מעוות יחס גובה-רוחב), עם שוליים
  const side = Math.max(r.w, r.h) * (1 + 2 * k);
  const w = Math.max(min, side), h = Math.max(min, side);
  const x = Math.min(Math.max(bound.x, r.x + r.w / 2 - w / 2), bound.x + bound.w - Math.min(w, bound.w));
  const y = Math.min(Math.max(bound.y, r.y + r.h / 2 - h / 2), bound.y + bound.h - Math.min(h, bound.h));
  return { x, y, w: Math.min(w, bound.w), h: Math.min(h, bound.h) };
}

async function select(ed: Editor, mode: SelMode, click: Pt | null, box: Rect | null, lasso: Pt[] | null) {
  const d = ed.doc!;
  const center = click ?? { x: box!.x + box!.w / 2, y: box!.y + box!.h / 2 };
  const region = regionAt(ed, center);
  S.working = true;
  ed.status = 'Object Selection · מזהה את האובייקט…';
  ed.emit();
  try {
    const pts = click ? [{ x: click.x, y: click.y, on: true }] : [];
    let m = await samDecode(ed, await viewFor(ed, region), pts, box);
    // מעבר שני ברזולוציה גבוהה סביב האובייקט — כשהוא קטן מספיק ביחס לאזור
    const b = box ?? maskBox(m);
    if (b && b.w * b.h < 0.45 * region.w * region.h) {
      const crop = padRect(b, 0.2, 96, region);
      if (crop.w * crop.h < 0.8 * region.w * region.h) {
        const v2 = await viewFor(ed, crop);
        const m2 = await samDecode(ed, v2, pts, b);
        // החיתוך לא תמיד טוב יותר: לפעמים SAM מאבד בו חלק מהאובייקט (נבדק על שקית מוצר — 0.75 מול 0.85).
        // שומרים אותו רק כשהציון שלו לא נמוך מהמעבר הראשון
        if (m2.iou >= m.iou - 0.02) m = m2;
      }
    }
    if (ed.doc !== d) return;
    const a = maskToAlpha(m, d.width, d.height, opts(ed).hardEdge);
    let shape = canvasFromAlpha(a, d.width, d.height);
    if (lasso && lasso.length > 2) {
      // לאסו: רק מה שבתוך הקו (עם מרווח קטן — הקו לא חייב להיות מדויק)
      const c = newCanvas(d.width, d.height), x = c.getContext('2d')!;
      x.beginPath();
      lasso.forEach((p, i) => (i ? x.lineTo(p.x, p.y) : x.moveTo(p.x, p.y)));
      x.closePath();
      x.fill();
      x.lineWidth = Math.max(8, Math.min(d.width, d.height) * 0.01);
      x.lineJoin = 'round';
      x.stroke();
      x.globalCompositeOperation = 'source-in';
      x.drawImage(shape, 0, 0);
      shape = c;
    }
    const next = combine(d, shape, mode);
    ed.setSelection(next, mode === 'sub' ? 'בחירת אובייקט · חיסור' : 'בחירת אובייקט');
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg !== 'stale') ed.toast(`בחירת האובייקט נכשלה: ${msg}`, 'error');
  } finally {
    S.working = false;
    ed.status = '';
    ed.emit();
    ed.redraw(false);
  }
}

const modeOf = (ed: Editor, e: PtrEvt): SelMode => (e.shift && e.alt ? 'int' : e.shift ? 'add' : e.alt ? 'sub' : opts(ed).mode);

export const ObjectSelectTool: Tool = {
  id: 'wand',
  cursor: () => 'crosshair',
  activate(ed) {
    if (!ed.doc) return;
    warm(ed, 'sam');
    // קידוד מוקדם של המסמך (או המשטח שבמרכז) — כשהעכבר יגיע לתמונה, Object Finder כבר מוכן
    const d = ed.doc;
    void viewFor(ed, regionAt(ed, { x: d.width / 2, y: d.height / 2 })).catch(() => {});
  },
  down(ed, e) {
    if (S.working) return;
    const mode = modeOf(ed, e);
    if ((mode === 'sub' || mode === 'int') && !ed.doc!.selection) { ed.toast('אין בחירה להחסיר ממנה', 'error'); return; }
    S.drag = { start: e.doc, cur: e.doc, pts: [e.doc], mode, screen0: e.screen };
    S.hover = null;
    ed.beginInteract();
  },
  move(ed, e) {
    S.cursor = { p: e.screen, alt: e.alt, shift: e.shift };
    if (!S.drag) return;
    S.drag.cur = e.doc;
    if (opts(ed).shape === 'lasso') S.drag.pts.push(e.doc);
    ed.redraw(false);
  },
  hover(ed, e) {
    S.cursor = { p: e.screen, alt: e.alt, shift: e.shift };
    ed.redraw(false);
    if (!opts(ed).finder || S.working) return;
    const l = S.lastAsk;
    if (l && Math.hypot(l.x - e.doc.x, l.y - e.doc.y) * (ed.st?.zoom ?? 1) < 3) return;
    S.lastAsk = e.doc;
    void askHover(ed, e.doc);
  },
  up(ed, e) {
    const g = S.drag;
    S.drag = null;
    ed.endInteract();
    if (!g) return;
    const moved = Math.hypot(e.screen.x - g.screen0.x, e.screen.y - g.screen0.y) > 4;
    if (!moved) {
      if (!inDoc(ed, g.start)) return;
      void select(ed, g.mode, g.start, null, null);
      return;
    }
    const pts = opts(ed).shape === 'lasso' ? g.pts : [g.start, g.cur];
    const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
    const d = ed.doc!;
    const x0 = Math.max(0, Math.min(...xs)), y0 = Math.max(0, Math.min(...ys));
    const x1 = Math.min(d.width, Math.max(...xs)), y1 = Math.min(d.height, Math.max(...ys));
    if (x1 - x0 < 2 || y1 - y0 < 2) return;
    void select(ed, g.mode, null, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, opts(ed).shape === 'lasso' ? g.pts : null);
  },
  key(ed, combo) {
    if (combo === 'Escape' && S.drag) { S.drag = null; ed.endInteract(); ed.redraw(false); return true; }
    return false;
  },
  cancel(ed) { if (S.drag) { S.drag = null; ed.endInteract(); } },
  deactivate() { S.drag = null; S.hover = null; S.cursor = null; S.lastAsk = null; },
  overlay(ed, x) {
    const st = ed.st;
    if (!st) return;
    // האובייקט שמתחת לעכבר
    if (S.hover && !S.drag && opts(ed).finder && !S.working) {
      const r = S.hover.m.view.rect;
      const o = ed.toScreen({ x: 0, y: 0 }), ux = ed.toScreen({ x: 1, y: 0 }), uy = ed.toScreen({ x: 0, y: 1 });
      x.save();
      x.transform(ux.x - o.x, ux.y - o.y, uy.x - o.x, uy.y - o.y, o.x, o.y);
      x.imageSmoothingEnabled = true;
      x.drawImage(S.hover.canvas, r.x, r.y, r.w, r.h);
      x.restore();
    }
    // מלבן / לאסו בזמן גרירה
    const g = S.drag;
    if (g) {
      const pts = opts(ed).shape === 'lasso' ? g.pts : [g.start, { x: g.cur.x, y: g.start.y }, g.cur, { x: g.start.x, y: g.cur.y }];
      const s = pts.map((p) => ed.toScreen(p));
      x.beginPath();
      s.forEach((p, i) => (i ? x.lineTo(p.x, p.y) : x.moveTo(p.x, p.y)));
      x.closePath();
      x.lineWidth = 1;
      x.strokeStyle = '#fff';
      x.stroke();
      x.setLineDash([4, 4]);
      x.strokeStyle = '#000';
      x.stroke();
      x.setLineDash([]);
    }
    // סימן +/− ליד הסמן
    const c = S.cursor;
    if (c && !g) {
      const sub = c.alt, add = c.shift || opts(ed).mode === 'add';
      if (sub || add) {
        const p = { x: c.p.x + 10, y: c.p.y + 10 };
        x.beginPath();
        x.moveTo(p.x - 3, p.y); x.lineTo(p.x + 3, p.y);
        if (!sub) { x.moveTo(p.x, p.y - 3); x.lineTo(p.x, p.y + 3); }
        x.strokeStyle = '#000'; x.lineWidth = 3; x.stroke();
        x.strokeStyle = '#fff'; x.lineWidth = 1; x.stroke();
      }
    }
  },
};
