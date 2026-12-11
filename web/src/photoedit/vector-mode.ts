/**
 * מצב וקטור: מתג שהופך את PHOTOEDIT לעורך וקטורי לעיצוב לוגואים וספרי מותג (בסגנון Illustrator).
 * המתג מחליף רק את הממשק: סרגל הכלים, סידור הפאנלים וברירות המחדל. המסמך, השכבות וההיסטוריה לא משתנים.
 * כאן גם הפקודות הווקטוריות: Pathfinder, Create Outlines וצבעי מותג (נשמרים במסמך).
 */
import type { Editor } from './editor';
import type { Fill, GroupLayer, Layer, ShapeLayer, TextLayer } from './model';
import { makeGroup, makeShape, touch, walk } from './model';
import type { ToolId } from './tools';
import type { SubPath } from './paths';
import { boundsOf, mapSubs } from './paths';
import { layerMatrix } from './render';
import { liveShapeSubs, shapeMat } from './path-doc';
import { isDeformed } from './deform';
import { pathfinder, PF_OPS, type PfOp } from './pathfinder';
import { textOutlines } from './outlines';

export type EditorMode = 'photo' | 'vector';
const MODE_KEY = 'pe.mode.v1';
const wsKey = (m: EditorMode) => `pe.workspace.${m}.v1`;

export function initialMode(): EditorMode {
  try { return localStorage.getItem(MODE_KEY) === 'vector' ? 'vector' : 'photo'; } catch { return 'photo'; }
}

/** הכלים שגלויים במצב וקטור (כולל חברי הקבוצות שלהם). השאר — כלי פיקסלים — מוסתרים ולא נבחרים מקיצור */
export const VECTOR_TOOLS = new Set<ToolId>([
  'move', 'artboard', 'pathSel', 'directSel', 'pen', 'freePen', 'curvPen', 'addAnchor', 'delAnchor', 'convertPt',
  'shape', 'text', 'vtext', 'eyedropper', 'colorSampler', 'ruler', 'hand', 'rotateView', 'zoom', 'selxf', 'warp', 'puppet',
]);
/** הכפתורים בסרגל הכלים במצב וקטור (מפתחות של TOOL_BAR) */
export const VECTOR_BAR = new Set<string>(['move', 'pathSel', 'pen', 'shape', 'text', 'eyedropper', 'hand', 'zoom']);

const memo: { pen?: 'path' | 'shape' } = {};

/** מעבר בין המצבים: לכל מצב סידור פאנלים משלו (נשמר בדפדפן), והמסמך נשאר כמו שהוא */
export function setMode(ed: Editor, mode: EditorMode) {
  if (ed.mode === mode) return;
  ed.commitTextEdit();
  try { localStorage.setItem(wsKey(ed.mode), JSON.stringify(ed.ws)); } catch { /* מצב פרטי */ }
  let saved = null;
  try { saved = ed.parseWs(JSON.parse(localStorage.getItem(wsKey(mode)) || 'null')); } catch { /* קובץ פגום */ }
  ed.mode = mode;
  ed.ws = saved ?? ed.modeWorkspace();
  ed.view.panels = true;
  ed.saveWorkspace();
  try { localStorage.setItem(MODE_KEY, mode); } catch { /* מצב פרטי */ }
  if (mode === 'vector') {
    // כמו ב-Illustrator: העט מצייר צורה עם מילוי, לא נתיב עבודה
    memo.pen = ed.opts.pen.mode;
    ed.opts.pen.mode = 'shape';
    if (!VECTOR_TOOLS.has(ed.tool)) ed.setTool('move');
  } else {
    ed.opts.pen.mode = memo.pen ?? 'path';
  }
  ed.toast(mode === 'vector' ? 'מצב וקטור: כלי צורה, עט וטקסט, Pathfinder וצבעי מותג' : 'מצב פוטו', 'ok');
  ed.redraw(true);
  ed.emit();
}

/* ---------- שכבות → נתיבים במרחב המסמך ---------- */

/** עלי השכבות שנבחרו (קבוצות נפתחות), מהתחתון לעליון לפי סדר המסמך */
function selectedLeaves(ed: Editor): Layer[] {
  const ids = new Set<string>();
  const add = (l: Layer) => { if (l.type === 'group') l.children.forEach(add); else ids.add(l.id); };
  ed.topSelected().forEach(add);
  const out: Layer[] = [];
  walk(ed.doc!.layers, (l) => { if (ids.has(l.id)) out.push(l); });
  return out;
}

const why = (l: Layer): string | null => {
  if (l.locked) return `"${l.name}" נעולה`;
  if (isDeformed(l)) return `"${l.name}" מעוותת (Warp/Distort) — אין לה נתיב וקטורי`;
  if (l.type === 'shape' && l.shape === 'line') return `"${l.name}" היא קו בלי שטח`;
  if (l.type !== 'shape' && l.type !== 'text') return `"${l.name}" אינה צורה או טקסט`;
  return null;
};

/** הנתיב של שכבת צורה או טקסט במרחב המסמך (טקסט — דרך Create Outlines) */
export function layerDocSubs(l: Layer): SubPath[] | null {
  if (why(l)) return null;
  if (l.type === 'text') return textOutlines(l).flatMap((p) => p.subs);
  const s = l as ShapeLayer;
  if (s.shape === 'path') return mapSubs(s.subs ?? [], shapeMat(s));
  const live = liveShapeSubs(s);
  return live ? mapSubs(live, layerMatrix(s)) : null;
}

/** שכבת צורה וקטורית חדשה (לא מוכנסת למסמך) מנתיב במרחב המסמך */
function pathShape(subs: SubPath[], fill: Fill, stroke: ShapeLayer['stroke'], name: string): ShapeLayer {
  const b = boundsOf(subs) ?? { x: 0, y: 0, w: 1, h: 1 };
  const bw = Math.max(1, b.w), bh = Math.max(1, b.h);
  const bx = b.x - (bw - b.w) / 2, by = b.y - (bh - b.h) / 2;
  const l = makeShape('path', bx + bw / 2, by + bh / 2, bw, bh, fill, stroke, 0, 5);
  l.subs = mapSubs(subs, { a: 1, b: 0, c: 0, d: 1, e: -bx, f: -by });
  l.vw = bw; l.vh = bh;
  l.name = name;
  return l;
}

/** המראה של שכבת המקור עובר לתוצאה: מילוי, קו מתאר, אפקטים, אטימות ו-Blend */
function styleFrom(dst: ShapeLayer, src: Layer, color?: string) {
  if (src.type === 'shape') { dst.fill = { ...src.fill }; dst.stroke = { ...src.stroke }; }
  else if (src.type === 'text') { dst.fill = { type: 'solid', color: color ?? src.style.color, color2: '#ffffff', angle: 90 }; dst.stroke = { on: false, color: '#000000', width: 2 }; }
  dst.fx = JSON.parse(JSON.stringify(src.fx));
  dst.opacity = src.opacity;
  dst.blend = src.blend;
  if (src.fillOpacity != null) dst.fillOpacity = src.fillOpacity;
  touch(dst);
}

/** מחליף את השכבות ids בשכבה החדשה, במקום של ref (באותו הורה), ובוחר אותה */
function replaceWith(ed: Editor, add: Layer, ref: string, remove: string[]) {
  ed.st!.active = ref;
  ed.insert(add, ref);
  ed.removeLayers(remove);
  ed.st!.selected = [add.id];
  ed.st!.active = add.id;
}

/* ---------- Pathfinder ---------- */

export async function runPathfinder(ed: Editor, op: PfOp) {
  const d = ed.doc;
  if (!d) return;
  ed.commitTextEdit();
  const leaves = selectedLeaves(ed);
  if (leaves.length < 2) { ed.toast('Pathfinder: בחרו לפחות שתי צורות או טקסטים (Shift+קליק בשכבות)', 'error'); return; }
  const bad = leaves.map(why).find(Boolean);
  if (bad) { ed.toast(`Pathfinder: ${bad}`, 'error'); return; }
  const shapes = leaves.map((l) => layerDocSubs(l) ?? []);
  let subs: SubPath[];
  try { subs = await pathfinder(op, shapes); }
  catch (e) { ed.toast(`Pathfinder נכשל: ${e instanceof Error ? e.message : String(e)}`, 'error'); return; }
  if (ed.doc !== d) return;
  const name = PF_OPS.find((x) => x.id === op)!;
  if (!subs.length) { ed.toast(`${name.en}: אין שטח בתוצאה (הצורות לא חופפות)`, 'error'); return; }
  // כמו ב-Illustrator: Minus Front שומר את המראה של התחתונה, השאר — של העליונה
  const src = op === 'minus' ? leaves[0] : leaves[leaves.length - 1];
  const top = leaves[leaves.length - 1];
  const out = pathShape(subs, { type: 'solid', color: '#000000', color2: '#ffffff', angle: 90 }, { on: false, color: '#000000', width: 2 }, src.name);
  styleFrom(out, src);
  replaceWith(ed, out, top.id, leaves.map((l) => l.id));
  ed.commit(`Pathfinder: ${name.en}`);
}

/* ---------- Create Outlines ---------- */

export function createOutlines(ed: Editor) {
  const d = ed.doc;
  if (!d) return;
  ed.commitTextEdit();
  const texts = selectedLeaves(ed).filter((l): l is TextLayer => l.type === 'text');
  if (!texts.length) { ed.toast('Create Outlines: בחרו שכבת טקסט', 'error'); return; }
  const done: string[] = [];
  for (const t of texts) {
    const bad = why(t);
    if (bad) { ed.toast(bad, 'error'); continue; }
    const parts = textOutlines(t);
    if (!parts.length) continue;
    const shapes = parts.map((p, i) => {
      const s = pathShape(p.subs, { type: 'solid', color: p.color, color2: '#ffffff', angle: 90 }, { on: false, color: '#000000', width: 2 }, parts.length > 1 ? `${t.name} · ${i + 1}` : t.name);
      styleFrom(s, t, p.color);
      return s;
    });
    const add: Layer = shapes.length > 1 ? makeGroup(shapes, t.name) : shapes[0];
    if (add.type === 'group') (add as GroupLayer).open = false;
    replaceWith(ed, add, t.id, [t.id]);
    done.push(add.id);
  }
  if (!done.length) return;
  ed.st!.selected = done;
  ed.st!.active = done[done.length - 1];
  ed.commit('Create Outlines');
  ed.toast(`${done.length} טקסט${done.length > 1 ? 'ים הומרו' : ' הומר'} לקווי מתאר`, 'ok');
}

/* ---------- צבעי מותג ---------- */

export interface BrandSwatch { color: string; name?: string }
export const brandOf = (ed: Editor): BrandSwatch[] => ed.doc?.swatches ?? [];

export const normHex = (v: string): string | null => {
  const s = v.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(s)) return `#${s.split('').map((c) => c + c).join('')}`.toLowerCase();
  return /^[0-9a-f]{6}$/i.test(s) ? `#${s}`.toLowerCase() : null;
};

export function addBrand(ed: Editor, color: string, name?: string) {
  const d = ed.doc, c = normHex(color);
  if (!d || !c) return;
  if (brandOf(ed).some((s) => s.color === c)) { ed.toast('הצבע כבר בצבעי המותג'); return; }
  d.swatches = [...brandOf(ed), name ? { color: c, name } : { color: c }];
  ed.commit('צבע מותג חדש');
}

export function editBrand(ed: Editor, i: number, patch: Partial<BrandSwatch> | null) {
  const d = ed.doc;
  if (!d?.swatches?.[i]) return;
  const list = [...d.swatches];
  if (!patch) list.splice(i, 1);
  else list[i] = { ...list[i], ...patch, ...(patch.color ? { color: normHex(patch.color) ?? list[i].color } : {}) };
  d.swatches = list;
  ed.commit(patch ? 'עריכת צבע מותג' : 'מחיקת צבע מותג');
}

/** לחיצה על צבע מותג: צובע את הצורות והטקסטים שנבחרו (צורה בלי מילוי — את הקו), וקובע את הצבע לציור הבא */
export function applyBrand(ed: Editor, color: string) {
  ed.fg = color;
  ed.opts.shape.fill = { ...ed.opts.shape.fill, color };
  ed.opts.text = { ...ed.opts.text, color };
  if (!ed.doc || ed.live.textEdit) { ed.emit(); return; }
  let n = 0;
  for (const l of selectedLeaves(ed)) {
    if (l.locked) continue;
    if (l.type === 'shape') {
      if (l.fill.type === 'none' && l.stroke.on) l.stroke = { ...l.stroke, color };
      else l.fill = { ...l.fill, type: l.fill.type === 'none' ? 'solid' : l.fill.type, color };
    } else if (l.type === 'text') {
      l.style = { ...l.style, color };
      if (l.runs?.length) l.runs = l.runs.map(({ color: _c, ...r }) => r).filter((r) => Object.keys(r).length > 2);
    } else continue;
    touch(l);
    n++;
  }
  if (n) ed.commit('צבע מותג');
  else ed.emit();
}

/* ---------- ניתוב פקודות (Editor.run → tool-cmds) ---------- */

export function runVectorCmd(ed: Editor, id: string): boolean {
  if (id === 'mode.vector') { setMode(ed, 'vector'); return true; }
  if (id === 'mode.photo') { setMode(ed, 'photo'); return true; }
  if (id === 'mode.toggle') { setMode(ed, ed.mode === 'vector' ? 'photo' : 'vector'); return true; }
  if (id === 'type.createOutlines') { createOutlines(ed); return true; }
  if (id.startsWith('pathfinder.')) {
    const op = id.slice(11) as PfOp;
    if (PF_OPS.some((x) => x.id === op)) { void runPathfinder(ed, op); return true; }
  }
  return false;
}
