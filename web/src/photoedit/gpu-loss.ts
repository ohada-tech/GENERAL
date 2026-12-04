/**
 * כרטיס המסך נופל (איפוס דרייבר, עומס): כל קנבס שבזיכרון הגרפי מתרוקן — תמונות השכבות, המסכות וההיסטוריה.
 * כאן יודעים אילו קנבסים התרוקנו, ומציירים אותם מחדש במקום מהקידוד שלהם (PNG), כך ששכבות, היסטוריה ושמירה מקבלות
 * בחזרה אותו קנבס. מה שאין לו קידוד מסומן כאבוד: הוא לא נשמר ריק, והעורך חוזר למצב התקין האחרון.
 */

type Encoded = { url: Promise<string>; at: number; drop: () => void };
let encodedOf: (c: HTMLCanvasElement) => Encoded | undefined = () => undefined;
export const setEncoded = (f: typeof encodedOf) => { encodedOf = f; };

/** התרוקנו ועוד לא שוחזרו */
let lost = new WeakSet<HTMLCanvasElement>();
/** נוצרו בזמן השחזור: ייתכן שהועתקו מקנבס ריק */
let born = new WeakSet<HTMLCanvasElement>();
/** קידוד שהתחיל ממש לפני שהאירוע הגיע אלינו יכול להיות של קנבס שכבר התרוקן */
const SUSPECT = 1500, QUIET = 500, GIVE_UP = 6000, PARALLEL = 4;

export const isGone = (c: HTMLCanvasElement) => lost.has(c) || (born.has(c) && !encodedOf(c));
/** התרוקן בוודאות (לא רק נוצר בזמן השחזור) */
export const isLost = (c: HTMLCanvasElement) => lost.has(c);
/** קנבס ריק שנוצר בזמן השחזור ואין לו למה לחזור: נשאר כמו שהוא */
export const forgiveBorn = () => { born = new WeakSet(); };

let epoch = 0, since = 0, last = 0, jobs = 0, timer = 0;
let busy: Promise<void> | null = null, free: () => void = () => undefined;
const waiting = new Set<HTMLCanvasElement>(), queue: HTMLCanvasElement[] = [];
const resets: Array<() => void> = [];
let onBegin: () => void = () => undefined, onEnd: () => void = () => undefined;

/** מטמון שמחזיק קנבס או מידה שנקראה מקנבס: מתרוקן אחרי נפילה */
export const onPixelsReset = (f: () => void) => { resets.push(f); };
export const onPixelLoss = (begin: () => void, end: () => void) => { onBegin = begin; onEnd = end; };
/** שמירה וייצוא מחכים לסוף השחזור */
export async function healed() { while (busy) await busy; }
export const lossEpoch = () => epoch;

/** נקרא לכל קנבס חדש */
export function watchCanvas(c: HTMLCanvasElement) {
  c.addEventListener('contextlost', lostEv);
  c.addEventListener('contextrestored', backEv);
  if (busy) born.add(c);
}

function lostEv(e: Event) {
  const c = e.target as HTMLCanvasElement;
  epoch++;
  lost.add(c);
  // קנבס עבודה בלי קידוד לא חוזר לכלום, ולא מחכים לו
  if (encodedOf(c)) waiting.add(c);
  last = performance.now();
  if (!busy) {
    since = last;
    busy = new Promise((r) => { free = r; });
    onBegin();
  }
  arm();
}

function backEv(e: Event) {
  const c = e.target as HTMLCanvasElement;
  last = performance.now();
  waiting.delete(c);
  if (lost.has(c) && encodedOf(c)) { queue.push(c); pump(); }
  arm();
}

function pump() {
  while (jobs < PARALLEL && queue.length) {
    const c = queue.shift()!;
    jobs++;
    void redraw(c).catch(() => undefined).finally(() => { jobs--; last = performance.now(); pump(); arm(); });
  }
}

async function redraw(c: HTMLCanvasElement) {
  const enc = encodedOf(c);
  if (!enc) return;
  const img = new Image();
  img.src = await enc.url;
  // לא decode(): בלשונית מוסתרת הוא לא מסתיים
  await new Promise<void>((ok, no) => { img.onload = () => ok(); img.onerror = no; });
  const x = c.getContext('2d')!;
  if (x.isContextLost()) return;
  x.reset();
  x.drawImage(img, 0, 0);
  if (x.isContextLost()) return;
  if (since - enc.at < SUSPECT && blank(c)) { enc.drop(); return; }
  lost.delete(c);
}

function blank(c: HTMLCanvasElement) {
  const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
  for (let i = 3; i < d.length; i += 4) if (d[i]) return false;
  return true;
}

function arm() {
  window.clearTimeout(timer);
  timer = window.setTimeout(() => {
    if (!busy) return;
    if (jobs || queue.length || (waiting.size && performance.now() - last < GIVE_UP)) return arm();
    waiting.clear();
    resetPixelCaches();
    onEnd();
    born = new WeakSet();
    busy = null;
    free();
  }, QUIET);
}

export const resetPixelCaches = () => { for (const f of resets) f(); };
