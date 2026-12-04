/**
 * עריכה שמישהו שינה (הבעלים בעורך, או Claude לפי ממצאי QA) היא הבסיס לסבב הבא:
 * מה השתנה מול מה שהמערכת הציעה, מה ננעל, ואיך זמנים עוברים לקריינות חדשה. טהור, בלי שרת.
 */
import { mapWordIndexes } from './edl-align.js';
import { anchorFor, compileAnchor, snapFrame, voiceTimeline, type TimelineWord } from './edl-time.js';
import type { Edl, EdlClip, EdlIssue } from './edl.js';

export interface EditBase {
  edl: Edl;
  /** השוטים שהיו בסטורי בורד כשהבסיס נשמר: שוט חדש נכנס לעריכה, שוט שהוצא ממנה נשאר בחוץ */
  known: string[];
  /** מה המערכת בחרה אז לכל שוט (shotId ← src), ובמפתחות voice / music. השתנה מאז = נכנס החדש */
  srcs: Record<string, string>;
  /** שדות ברמת הסרט שהשתנו ידנית */
  touched: string[];
  by: string;
}

/** שדות ברמת הסרט שאפשר לשנות ידנית */
export const EDL_FILM_FIELDS = ['voice', 'music', 'sfx', 'captionMode', 'captions', 'captionStyle', 'cards', 'overlays', 'endCard', 'grade', 'loudness', 'brandColor', 'variants', 'exports', 'fps', 'width', 'height'] as const;
export type EdlFilmField = (typeof EDL_FILM_FIELDS)[number];
type LockField = EdlClip['lock'][number];

const round = (v: unknown): unknown => {
  if (typeof v === 'number') return Math.round(v * 100) / 100;
  if (Array.isArray(v)) return v.map(round);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, round(x)]));
  return v ?? null;
};
const same = (a: unknown, b: unknown) => JSON.stringify(round(a)) === JSON.stringify(round(b));

/** אותו קליפ בעריכה אחרת: לפי השוט (והמופע שלו), ובלי שוט — לפי המקור */
export function twinClip(clip: EdlClip, index: number, list: EdlClip[], other: EdlClip[]): EdlClip | null {
  const key = (c: EdlClip) => c.shotId || `src:${c.src}`;
  const nth = list.slice(0, index).filter((c) => key(c) === key(clip)).length;
  return other.filter((c) => key(c) === key(clip))[nth] ?? null;
}

/** השדות של קליפ ששונים מכל אחת מהעריכות שהמערכת הציגה */
export function changedClipFields(clip: EdlClip, index: number, next: Edl, prevs: Edl[]): LockField[] {
  const fr = 1.5 / next.fps;
  const twins = prevs.map((p) => ({ p, c: twinClip(clip, index, next.clips, p.clips) })).filter((x): x is { p: Edl; c: EdlClip } => !!x.c);
  if (!twins.length) return ['src', 'start', 'end', 'inSec'];
  const all = (differs: (c: EdlClip, p: Edl) => boolean) => twins.every(({ c, p }) => differs(c, p));
  const out: LockField[] = [];
  const len = clip.end - clip.start;
  // בסרט בלי קריינות קיצור שוט אחד מזיז את כל מה שאחריו: זה לא שינוי של השוטים האלה
  const ripple = (c: EdlClip) => !next.voice && Math.abs(c.end - c.start - len) <= fr;
  if (all((c) => Math.abs(c.start - clip.start) > fr && !ripple(c))) out.push('start');
  if (all((c) => Math.abs(c.end - clip.end) > fr && !ripple(c))) out.push('end');
  if (all((c) => c.src === clip.src && Math.abs(c.inSec - clip.inSec) > fr)) out.push('inSec');
  if (all((c) => c.src !== clip.src)) out.push('src', 'inSec');
  if (all((c) => c.transition.type !== clip.transition.type || Math.abs(c.transition.sec - clip.transition.sec) > 0.05 || c.transition.sfx !== clip.transition.sfx)) out.push('transition');
  if (all((c) => !same(c.audio, clip.audio))) out.push('audio');
  if (all((c) => !same(c.zoom, clip.zoom))) out.push('zoom');
  return out;
}

/** מה שהבעלים שינה ננעל: המתכנן לא נוגע בזה בסבב הבא */
export function lockOwnerEdits(next: Edl, prevs: Edl[]): Edl {
  if (!prevs.length) return next;
  return {
    ...next,
    clips: next.clips.map((c, i) => {
      const add = changedClipFields(c, i, next, prevs);
      return add.length ? { ...c, lock: [...new Set([...c.lock, ...add])] } : c;
    }),
  };
}

/** שדות ברמת הסרט ששונים מכל אחת מהעריכות שהמערכת הציגה */
export function touchedFields(next: Edl, prevs: Edl[]): EdlFilmField[] {
  if (!prevs.length) return [...EDL_FILM_FIELDS];
  return EDL_FILM_FIELDS.filter((f) => prevs.every((p) => !same(p[f], next[f])));
}

/** מה שנעול ומישהו אחר (לא הבעלים) ניסה לשנות */
export function brokenLocks(next: Edl, plan: Edl): EdlIssue[] {
  const out: EdlIssue[] = [];
  const fr = 1.5 / plan.fps;
  const NAMES: Record<LockField, string> = { start: 'תחילת השוט', end: 'סוף השוט', inSec: 'הקטע מהקליפ', src: 'הקליפ', transition: 'המעבר', audio: 'הסאונד', zoom: 'הזום' };
  plan.clips.forEach((p, i) => {
    if (!p.lock.length) return;
    const c = twinClip(p, i, plan.clips, next.clips);
    const say = (f: string) => out.push({ code: 'locked', severity: 'fail', message: `שוט ${p.shotNumber || i + 1}: ${f} נערך ידנית ונעול`, ...(p.shotNumber ? { shotNumber: p.shotNumber } : {}), atSec: p.start });
    if (!c) {
      say('השוט');
      return;
    }
    const changed: Record<LockField, boolean> = {
      start: Math.abs(c.start - p.start) > fr,
      end: Math.abs(c.end - p.end) > fr,
      inSec: Math.abs(c.inSec - p.inSec) > fr,
      src: c.src !== p.src,
      transition: !same(c.transition, p.transition),
      audio: !same(c.audio, p.audio),
      zoom: !same(c.zoom, p.zoom),
    };
    for (const f of p.lock) if (changed[f]) say(NAMES[f]);
  });
  return out;
}

/**
 * EDL שנשלח מבחוץ ← עקבי: פריימים שלמים, עוגן וזמן שמסכימים זה עם זה, ואורך הסרט לפי התמונה.
 * מי ששינה רק את העוגן — הזמן מחושב ממנו; מי ששינה את הזמן — העוגן נכתב מחדש.
 */
export function normalizeEdl(input: Edl, prevs: Edl[]): Edl {
  const fps = input.fps;
  const fr = 1.05 / fps;
  const words = voiceTimeline(input.voice);
  const joined = input.clips.map((c, i) => i > 0 && Math.abs(c.start - input.clips[i - 1]!.end) <= fr);
  const endSec = input.endCard ? input.endCard.startSec + input.endCard.durationSec : input.clips.at(-1)!.end;
  const clock = () => ({ words, clips: input.clips, endSec });
  const clips = input.clips.map((c, i) => {
    const twins = prevs.map((p) => twinClip(c, i, input.clips, p.clips)).filter((x): x is EdlClip => !!x);
    const pick = (at: string, sec: number, prevAt: string[], prevSec: number[]) => {
      const v = at ? compileAnchor(at, clock()) : null;
      if (v === null || Math.abs(v - sec) <= fr) return sec;
      const movedSec = prevSec.length > 0 && prevSec.every((s) => Math.abs(s - sec) > fr);
      const movedAt = prevAt.length > 0 && prevAt.every((a) => a !== at);
      return movedAt && !movedSec ? v : sec;
    };
    return {
      ...c,
      start: snapFrame(Math.max(0, pick(c.startAt, c.start, twins.map((t) => t.startAt), twins.map((t) => t.start))), fps),
      end: snapFrame(Math.max(0, pick(c.endAt, c.end, twins.map((t) => t.endAt), twins.map((t) => t.end))), fps),
      inSec: Math.round(c.inSec * 1000) / 1000,
      lock: [...new Set(c.lock)],
    };
  });
  // חיתוך שזז מצד אחד (רק התחלה או רק סוף, דרך עוגן) זז משני הצדדים
  clips.forEach((c, i) => {
    if (!i || !joined[i]) return;
    const p = clips[i - 1]!;
    if (Math.abs(p.end - c.start) < 1e-6) return;
    const movedStart = Math.abs(c.start - input.clips[i]!.start) > fr;
    const movedEnd = Math.abs(p.end - input.clips[i - 1]!.end) > fr;
    if (movedEnd && !movedStart) c.start = p.end;
    else p.end = c.start;
  });
  clips.forEach((c, i) => {
    c.startAt = reanchor(c.startAt, c.start, words, input, fr);
    c.endAt = clips[i + 1] && Math.abs(clips[i + 1]!.start - c.end) < 1e-6 ? '' : reanchor(c.endAt, c.end, words, input, fr);
  });
  clips.forEach((c, i) => {
    if (!c.endAt && clips[i + 1]) c.endAt = clips[i + 1]!.startAt;
  });
  const sfx = input.sfx.map((s) => {
    const v = s.at ? compileAnchor(s.at, { words, clips, endSec }) : null;
    return v === null ? s : { ...s, atSec: Math.max(0, Math.round(v * 1000) / 1000) };
  });
  const durationSec = input.endCard ? snapFrame(input.endCard.startSec + input.endCard.durationSec, fps) : clips.at(-1)!.end;
  return { ...input, clips, sfx, durationSec: Math.max(durationSec, 1 / fps) };
}

function reanchor(at: string, sec: number, words: TimelineWord[], edl: Edl, tol: number): string {
  const v = at ? compileAnchor(at, { words, clips: edl.clips, endSec: edl.durationSec }) : null;
  return v !== null && Math.abs(v - sec) <= tol ? at : anchorFor(sec, words);
}

/* ---------- זמנים ישנים ← קריינות חדשה ---------- */

export interface TimeMap {
  /** זמן בטיימליין הישן ← בחדש */
  time(sec: number): number;
  /** עוגן ישן ← חדש (w12 ← w14); '' כשהמילה כבר לא קיימת */
  anchor(expr: string): string;
}

export function timeMap(before: Edl['voice'], after: Edl['voice']): TimeMap {
  const a = voiceTimeline(before);
  const b = voiceTimeline(after);
  const hit = mapWordIndexes(a, b);
  const pairs: Array<[number, number]> = [];
  hit.forEach((j, i) => {
    if (j < 0) return;
    pairs.push([a[i]!.start, b[j]!.start], [a[i]!.end, b[j]!.end]);
  });
  pairs.sort((x, y) => x[0] - y[0]);
  const time = (sec: number) => {
    if (!pairs.length) return sec;
    const first = pairs[0]!;
    const last = pairs.at(-1)!;
    if (sec <= first[0]) return Math.max(0, sec - first[0] + first[1]);
    if (sec >= last[0]) return sec - last[0] + last[1];
    for (let i = 1; i < pairs.length; i++) {
      const [x0, y0] = pairs[i - 1]!;
      const [x1, y1] = pairs[i]!;
      if (sec > x1) continue;
      return x1 - x0 < 1e-6 ? y1 : y0 + ((sec - x0) / (x1 - x0)) * (y1 - y0);
    }
    return sec;
  };
  const word = new Map<number, number>();
  hit.forEach((j, i) => {
    if (j >= 0) word.set(a[i]!.i, b[j]!.i);
  });
  return {
    time,
    anchor: (expr) => {
      const m = /^([we])(\d+)(.*)$/.exec(expr.trim());
      if (!m) return expr.trim();
      const to = word.get(Number(m[2]));
      return to === undefined ? '' : `${m[1]}${to}${m[3]}`;
    },
  };
}

/** אותה הקלטה ואותם זמנים — הזמנים של העריכה לא זזים בכלל */
export function sameVoice(a: Edl['voice'], b: Edl['voice']): boolean {
  if (!a || !b) return !a && !b;
  return a.src === b.src && a.words.length === b.words.length && a.words.every((w, i) => w.text === b.words[i]!.text && Math.abs(w.start - b.words[i]!.start) < 0.002 && Math.abs(w.end - b.words[i]!.end) < 0.002);
}
