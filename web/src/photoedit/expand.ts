/**
 * Generative Expand — כמו בכלי החיתוך של פוטושופ: גוררים את מסגרת החיתוך אל מחוץ לתמונה, והשטח החדש מתמלא.
 *  - 'local': מילוי מקומי ב-LaMa בדפדפן (חינם, בלי שליחה החוצה). הכי טוב להרחבה של רקע — שמיים, קיר, דשא, ים.
 *    הרחבה ארוכה ממולאת בחלונות לאורך הקצה, כל אחד עם הקשר מהתמונה, כדי לא להקטין את כל התמונה ל-512.
 *  - 'ai': הקנבס גדל, השטח החדש נבחר, ונפתח חלון Generative Fill (OpenAI / היגספילד, עם העלות לפני שליחה).
 *  - 'none': הקנבס גדל והשטח החדש שקוף (ההתנהגות הקודמת).
 * התוצאה המקומית נכנסת כשכבה חדשה "הרחבה" מעל הכול — התמונה המקורית לא נוגעת.
 */
import type { Editor } from './editor';
import type { Rect } from './model';
import { makeRaster, newCanvas } from './model';
import { renderDoc } from './render';
import { inpaint, warm } from './ai-local';
import { ai } from './ai';

export type ExpandFill = 'none' | 'local' | 'ai';

/** האם המסגרת יוצאת מגבולות המסמך (= יש שטח חדש למלא) */
export function expandsCanvas(ed: Editor, r: Rect) {
  const d = ed.doc;
  return !!d && (r.x < 0 || r.y < 0 || r.x + r.w > d.width || r.y + r.h > d.height);
}

/** מסכת השטח החדש: 1 מחוץ לתמונה הישנה, בתוך המסגרת. old = מיקום התמונה הישנה בקנבס החדש */
function newAreaMask(w: number, h: number, old: Rect) {
  const m = new Uint8Array(w * h);
  const x0 = Math.max(0, old.x), y0 = Math.max(0, old.y), x1 = Math.min(w, old.x + old.w), y1 = Math.min(h, old.y + old.h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (x < x0 || x >= x1 || y < y0 || y >= y1) m[y * w + x] = 1;
  return m;
}

/** חיתוך עם הרחבה. מחזיר true אם טיפל (גם כשהמילוי נכשל — הקנבס כבר גדל) */
export async function cropExpand(ed: Editor, r: Rect, fill: ExpandFill): Promise<void> {
  const d = ed.doc;
  if (!d) return;
  if (fill === 'local' && ai.busy) { ed.toast('כלי AI אחר עובד עכשיו · רגע', 'error'); return; }
  // הקומפוזיציה לפני השינוי — ממנה ממלאים
  const comp = fill === 'local' ? renderDoc(d, { scale: 1 }) : null;
  const W0 = d.width, H0 = d.height;
  ed.crop(r);
  const st = ed.st!, doc = ed.doc!;
  const w = doc.width, h = doc.height;
  const old: Rect = { x: -r.x, y: -r.y, w: W0, h: H0 };
  const mask = newAreaMask(w, h, old);
  if (fill === 'none') return;
  if (fill === 'ai') {
    // בחירה של השטח החדש + 8px לתוך התמונה, כדי שהמילוי ייכנס בלי תפר
    const g = Math.max(4, Math.round(Math.min(W0, H0) * 0.01));
    const sel = newCanvas(w, h), sx = sel.getContext('2d')!;
    sx.fillStyle = '#fff';
    sx.fillRect(0, 0, w, h);
    sx.clearRect(old.x + g, old.y + g, old.w - 2 * g, old.h - 2 * g);
    ed.setSelection(sel, 'בחירת השטח החדש');
    ed.openDialog('genFill', {});
    return;
  }
  warm(ed, 'lama');
  try {
    const src = newCanvas(w, h), x = src.getContext('2d', { willReadFrequently: true })!;
    x.drawImage(comp!, old.x, old.y);
    const img = x.getImageData(0, 0, w, h);
    const out = await inpaint(ed, img.data, w, h, mask, 4, (i, n) => { ai.busy = { label: `Generative Expand · חלק ${i + 1} מתוך ${n}`, pct: n > 1 ? i / n : null }; ed.emit(); });
    if (!out) return;
    if (ed.st !== st || ed.doc !== doc || doc.width !== w || doc.height !== h) { ed.toast('המסמך השתנה לפני שההרחבה הסתיימה', 'error'); return; }
    // שכבה רק עם השטח החדש (ושוליים רכים לתוך התמונה)
    const lc = newCanvas(w, h), lx = lc.getContext('2d')!;
    const li = lx.createImageData(w, h);
    for (let i = 0; i < w * h; i++) {
      const t = out.weight[i];
      if (t <= 0) continue;
      const j = i * 4;
      li.data[j] = out.data[j]; li.data[j + 1] = out.data[j + 1]; li.data[j + 2] = out.data[j + 2];
      li.data[j + 3] = Math.round(255 * t);
    }
    lx.putImageData(li, 0, 0);
    const l = makeRaster('✨ הרחבה · Generative Expand', lc, w / 2, h / 2);
    doc.layers.push(l);
    st.selected = [l.id];
    st.active = l.id;
    ed.commit('Generative Expand');
    ed.toast('ההרחבה מוכנה · שכבה חדשה מעל התמונה', 'ok');
  } catch (e) {
    ed.toast(`ההרחבה נכשלה: ${e instanceof Error ? e.message : String(e)} · הקנבס כבר גדל, Ctrl+Z מחזיר`, 'error');
  } finally {
    ai.busy = null;
    ed.emit();
  }
}
