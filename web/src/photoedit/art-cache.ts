/**
 * מטמון משטחי העבודה של התצוגה החיה. במסמך עם הרבה משטחים כמעט כל פריים משנה משטח אחד: כל השאר מצוירים מתמונה
 * שמורה במקום להירכב מחדש (כל משטח הוא עשרות שכבות, צללים וקבוצות).
 * תמונה תקפה רק כשעץ השכבות של המשטח זהה לזה שצולם (same-tree.ts), באותם פונטים ובאותה סקאלה.
 * ייצוא, שמירה ותמונות ממוזערות לא עוברים כאן: הם תמיד מורכבים מהשכבות.
 */
import type { Doc, GroupLayer, Layer } from './model';
import { cloneLayer } from './model';
import { inWindow, renderOwned, type RenderOpts, type Surf } from './render';
import { sameTree } from './same-tree';
import { textEpoch } from './text';

interface Entry { snap: Layer; hide: string; epoch: number; dw: number; dh: number; scale: number; surf: Surf | null; pass: number }

/** משטח גדול מזה (בפיקסלי התצוגה) מצויר ישר, רק החלק שנראה ממנו */
const MAX_PX = 8e6;
const BUDGET = 160 * 1024 * 1024;

const holds = (l: Layer, id: string): boolean => l.id === id || (l.type === 'group' && l.children.some((c) => holds(c, id)));
const sizeOf = (s: Surf | null) => (s ? s.c.width * s.c.height * 4 : 0);
const pxOf = (l: GroupLayer, o: RenderOpts) => l.artboard!.w * l.artboard!.h * o.scale * o.scale;
/** כמה מהמשטח נמצא בחלון שמצויר עכשיו, בפיקסלי התצוגה */
function seenOf(l: GroupLayer, o: RenderOpts) {
  const a = l.artboard!, r = o.region, s = o.scale;
  if (!r) return Infinity;
  const w = Math.min((a.x + a.w) * s, r.x + r.w) - Math.max(a.x * s, r.x), h = Math.min((a.y + a.h) * s, r.y + r.h) - Math.max(a.y * s, r.y);
  return Math.max(0, w) * Math.max(0, h);
}

export class ArtCache {
  private map = new Map<string, Entry>();
  /** משטחים שנערכו ועוד לא צולמו מאז */
  private edited = new Set<string>();
  private pass = 0;
  private bytes = 0;
  private left = 0;
  private more = false;

  /** לפני הרכבה. refresh = כמה משטחים מותר לחדד עכשיו אחרי שינוי זום; השאר מצוירים מתוחים מהתמונה הקודמת */
  begin(refresh: number) { this.pass++; this.left = refresh; this.more = false; }
  /** אחרי הרכבה: true = נשארו משטחים מתוחים, צריך עוד פריים כדי לחדד אותם */
  end() { return this.more; }

  get(l: Layer, doc: Doc, o: RenderOpts): Surf | null {
    if (l.type !== 'group' || !l.artboard || o.draft) return null;
    const key = `${doc.id}:${l.id}`;
    const e = this.map.get(key);
    // ציור חי ופיקסלים צפים משתנים בלי שעץ השכבות משתנה
    if ((o.live && holds(l, o.live.layerId)) || (o.floating && holds(l, o.floating.layerId))) { this.edited.add(key); if (e) this.remove(key, e); return null; }
    if (!inWindow(l, doc, o)) return null;
    const hide = o.hide ? [...o.hide].filter((id) => holds(l, id)).join() : '', epoch = textEpoch();
    if (e && !(e.hide === hide && e.epoch === epoch && e.dw === doc.width && e.dh === doc.height && sameTree(e.snap, l))) {
      // השתנה מאז ההרכבה הקודמת, כלומר עורכים אותו עכשיו: מצויר ישר, ויצולם כשיפסיק להשתנות
      this.release(e);
      this.edited.add(key);
      Object.assign(e, { snap: cloneLayer(l), hide, epoch, dw: doc.width, dh: doc.height, pass: this.pass });
      return null;
    }
    if (e?.surf) {
      e.pass = this.pass;
      if (e.scale === o.scale) return e.surf;
      if (this.left <= 0) { this.more = true; return { ...e.surf, k: o.scale / e.scale }; }
    }
    // עריכה בזום קרוב: אחרי כל פעולה זול יותר לצייר את החלק הקטן שנראה מאשר לצלם את כל המשטח
    if (!e?.surf && this.edited.has(key) && pxOf(l, o) > 3 * seenOf(l, o)) return null;
    return this.shoot(key, l, doc, o, e ?? { snap: cloneLayer(l), hide, epoch, dw: doc.width, dh: doc.height, scale: 0, surf: null, pass: this.pass });
  }

  /** מצלם את המשטח בשלמותו ושומר. אין מקום = null, והמשטח מצויר ישר */
  private shoot(key: string, l: GroupLayer, doc: Doc, o: RenderOpts, e: Entry): Surf | null {
    const px = pxOf(l, o);
    if (e.surf) this.left--;
    this.release(e);
    e.pass = this.pass;
    if (px > MAX_PX || !this.room(px * 4.8)) return null;
    e.surf = renderOwned(l, doc, o);
    if (!e.surf) return null;
    e.scale = o.scale;
    this.bytes += sizeOf(e.surf);
    this.map.set(key, e);
    this.edited.delete(key);
    return e.surf;
  }

  private room(need: number) {
    while (this.bytes + need > BUDGET) {
      let old: [string, Entry] | null = null;
      for (const it of this.map) if (it[1].surf && it[1].pass < this.pass && (!old || it[1].pass < old[1].pass)) old = it;
      if (!old) return false;
      this.remove(...old);
    }
    return true;
  }
  private release(e: Entry) {
    if (!e.surf) return;
    this.bytes -= sizeOf(e.surf);
    e.surf.c.width = e.surf.c.height = 0;
    e.surf = null;
  }
  private remove(key: string, e: Entry) { this.release(e); this.map.delete(key); }

  /** מסמך נסגר */
  drop(docId: string) {
    for (const [k, e] of [...this.map]) if (k.startsWith(`${docId}:`)) this.remove(k, e);
    for (const k of [...this.edited]) if (k.startsWith(`${docId}:`)) this.edited.delete(k);
  }
  /** יציאה מהעורך: הזיכרון הגרפי מתפנה */
  clear() { for (const [k, e] of [...this.map]) this.remove(k, e); }
}
