/** שעון העריכה: פריימים, מילים על הטיימליין, עוגנים, נקודות חיתוך וכתוביות. טהור, בלי שרת. */
import type { TimedWord } from './edl-align.js';
import type { Edl, EdlClip } from './edl.js';

/** זמן מעוגל לפריים (4 ספרות — סוף שוט ותחילת הבא הם אותו מספר בדיוק) */
export const frameSec = (frame: number, fps: number) => Math.round((frame / fps) * 1e4) / 1e4;
export const toFrame = (sec: number, fps: number) => Math.round(sec * fps);
export const snapFrame = (sec: number, fps: number) => frameSec(toFrame(sec, fps), fps);

export interface TimelineWord extends TimedWord {
  /** האינדקס ב-voice.words (w12 = 12) */
  i: number;
}

/** המילים בזמני הטיימליין (words שמורות בשעון של קובץ הקריינות). מילה שנחתכה החוצה ב-pieces לא מופיעה */
export function voiceTimeline(voice: Edl['voice']): TimelineWord[] {
  if (!voice) return [];
  const out: TimelineWord[] = [];
  voice.words.forEach((w, i) => {
    if (!voice.pieces.length) {
      out.push({ i, text: w.text, start: w.start + voice.startSec, end: w.end + voice.startSec });
      return;
    }
    const mid = (w.start + w.end) / 2;
    const p = voice.pieces.find(([from, to]) => mid >= from && mid <= to);
    if (p) out.push({ i, text: w.text, start: p[2] + w.start - p[0], end: p[2] + w.end - p[0] });
  });
  return out.sort((a, b) => a.start - b.start);
}

/** סוף הקריינות בטיימליין (סוף המילה האחרונה; בלי מילים — סוף הקובץ) */
export function voiceEnd(voice: Edl['voice']): number | null {
  if (!voice) return null;
  const words = voiceTimeline(voice);
  if (words.length) return Math.max(...words.map((w) => w.end));
  if (voice.pieces.length) return Math.max(...voice.pieces.map(([a, b, at]) => at + b - a));
  return voice.durationSec ? voice.startSec + voice.durationSec : null;
}

/* ---------- עוגנים ---------- */

const ANCHOR = /^([wec])(\d+)(\.start|\.end)?\s*(?:([+-])\s*(\d*\.?\d+))?$/;

export interface AnchorClock {
  words: TimelineWord[];
  clips: Array<Pick<EdlClip, 'shotNumber' | 'start' | 'end'>>;
  endSec: number;
}

/** עוגן ← שניות: w12-0.08 (תחילת מילה) · e19 (סוף מילה) · c3 / c3.end (שוט 3) · end · מספר. null = אי אפשר לפתור */
export function compileAnchor(expr: string, clock: AnchorClock): number | null {
  const s = expr.trim();
  if (!s) return null;
  if (/^-?\d*\.?\d+$/.test(s)) return Number(s);
  const end = /^end\s*(?:([+-])\s*(\d*\.?\d+))?$/.exec(s);
  if (end) return clock.endSec + (end[2] ? Number(end[2]) * (end[1] === '-' ? -1 : 1) : 0);
  const m = ANCHOR.exec(s);
  if (!m) return null;
  const n = Number(m[2]);
  let base: number | null = null;
  if (m[1] === 'c') {
    const c = clock.clips.find((x) => x.shotNumber === n);
    base = c ? (m[3] === '.end' ? c.end : c.start) : null;
  } else {
    const w = clock.words.find((x) => x.i === n);
    base = w ? (m[1] === 'w' ? w.start : w.end) : null;
  }
  if (base === null) return null;
  return base + (m[5] ? Number(m[5]) * (m[4] === '-' ? -1 : 1) : 0);
}

const offset = (d: number) => {
  const r = Math.round(d * 1000) / 1000;
  return r === 0 ? '' : r > 0 ? `+${r}` : `${r}`;
};

/** שניות ← עוגן: ליד המילה הבאה (w), ואם אין — אחרי המילה הקודמת (e). בלי מילים — מספר */
export function anchorFor(sec: number, words: TimelineWord[]): string {
  if (sec <= 0.0005) return '0';
  const next = words.find((w) => w.start >= sec - 0.02);
  const prev = [...words].reverse().find((w) => w.end <= sec + 0.02);
  if (next && (next.start - sec <= 1.2 || !prev || next.start - sec <= sec - prev.end)) return `w${next.i}${offset(sec - next.start)}`;
  if (prev) return `e${prev.i}${offset(sec - prev.end)}`;
  // באמצע מילה (רק כשמישהו חתך שם בכוונה)
  const inside = words.find((w) => w.start < sec && w.end > sec);
  return inside ? `w${inside.i}${offset(sec - inside.start)}` : String(Math.round(sec * 1000) / 1000);
}

/* ---------- נקודות חיתוך ---------- */

/** כמה לפני המילה חותכים (3 פריימים ב-30) */
export const CUT_LEAD_SEC = 0.1;

/** הפריים שבו חותכים לפני מילה: 2–4 פריימים לפניה ובתוך השקט; כשאין שקט — בין המילים */
export function cutFrameBefore(prevEnd: number, start: number, fps: number, lead = CUT_LEAD_SEC): number {
  const t = Math.max(start - lead, prevEnd + Math.max(0, start - prevEnd) / 2);
  return toFrame(Math.min(start, t), fps);
}

/** הזמן החוקי הקרוב ביותר לחיתוך: אף פעם לא בתוך מילה, ובשקט שלפני השורה */
export function snapToSilence(sec: number, words: TimedWord[], opts: { fps?: number; lead?: number } = {}): number {
  const fps = opts.fps ?? 30;
  const list = [...words].sort((a, b) => a.start - b.start);
  if (!list.length) return snapFrame(sec, fps);
  const inWord = list.some((w) => sec > w.start && sec < w.end);
  const before = list.findIndex((w) => w.start >= sec);
  const prevEnd = before > 0 ? list[before - 1]!.end : before === 0 ? -1 : list.at(-1)!.end;
  // כבר בשקט אמיתי (לא צמוד למילה) — נשארים, רק מעוגלים לפריים
  if (!inWord && sec - prevEnd > 0.03 && (before === -1 || list[before]!.start - sec > 0.03)) return snapFrame(sec, fps);
  let best = snapFrame(Math.max(0, list[0]!.start - (opts.lead ?? CUT_LEAD_SEC)), fps);
  const consider = (t: number) => {
    if (Math.abs(t - sec) < Math.abs(best - sec)) best = t;
  };
  list.forEach((w, k) => {
    if (k) consider(frameSec(cutFrameBefore(list[k - 1]!.end, w.start, fps, opts.lead), fps));
  });
  consider(snapFrame(list.at(-1)!.end + 1 / fps, fps));
  return best;
}

/* ---------- כתוביות ---------- */

export interface CaptionChunk {
  start: number;
  end: number;
  text: string;
}
export interface CaptionOpts {
  maxWords?: number;
  maxChars?: number;
  /** שקט שמעליו הכתובית יורדת (עד אז היא נשארת עד הבאה) */
  holdGapSec?: number;
  minSec?: number;
}

/** מילה כמו שהיא מופיעה בכתובית: בכתיב של התסריט, בלי נקודה, פסיק ומרכאות בקצוות (? ו-! נשארים) */
export function captionWord(text: string): string {
  let s = text.trim().replace(/^[\s"'״׳“”„‘’([{.,;:…\-‐-―]+/, '');
  const quoted = s !== text.trim();
  s = s.replace(quoted ? /["'״׳”’)\]}.,;:…\-‐-―\s]+$/ : /["”)\]}.,;:…\-‐-―\s]+$/, '');
  return s;
}

/** מילים שלא נגמרת בהן כתובית (שייכות למילה הבאה) */
const LEADS_ON = new Set('של את על עם אל לא כי גם או אם מה זה זו הוא היא כל רק עד בין כדי אבל יש אין אני אתה את בלי לפני אחרי יותר הכי'.split(' '));
const BREAK_AFTER = /[.,!?;:…]["'׳״”]?$|^[‐-―-]+$/;
const HARD_BREAK = /[.!?…]["'׳״”]?$/;

/**
 * כתוביות מהמילים המתוזמנות (בזמני הטיימליין): 2–3 מילים, נשברות בפיסוק ובשקט, רציפות בזמן דיבור,
 * בכתיב של התסריט. אף פעם לא חוצות סוף משפט.
 */
export function captionsFromWords(words: TimedWord[], opts: CaptionOpts = {}): CaptionChunk[] {
  const max = opts.maxWords ?? 3;
  const maxChars = opts.maxChars ?? 24;
  const hold = opts.holdGapSec ?? 0.6;
  const minSec = opts.minSec ?? 0.5;
  type W = TimedWord & { shown: string };
  const phrases: W[][] = [];
  let cur: W[] = [];
  words.forEach((w, i) => {
    const shown = captionWord(w.text);
    if (shown) cur.push({ ...w, shown });
    const next = words[i + 1];
    const gap = next ? next.start - w.end : Infinity;
    const raw = w.text.trim();
    const comma = BREAK_AFTER.test(raw) && (gap >= 0.12 || cur.length >= 2);
    if (cur.length && (HARD_BREAK.test(raw) || comma || gap >= 0.35)) {
      phrases.push(cur);
      cur = [];
    }
  });
  if (cur.length) phrases.push(cur);

  const chunks: W[][] = [];
  for (const ph of phrases) {
    const n = ph.length;
    const best: number[] = [0];
    const back: number[] = [0];
    for (let j = 1; j <= n; j++) {
      best[j] = Infinity;
      back[j] = j - 1;
      for (let i = Math.max(0, j - max - 1); i < j; i++) {
        const part = ph.slice(i, j);
        const len = part.length;
        const chars = part.reduce((t, w) => t + w.shown.length + 1, -1);
        let c = best[i]! + (len - 2.5) ** 2 * 0.4;
        if (len > max) c += 8;
        if (len === 1 && n > 1) c += 1.2;
        if (chars > maxChars && len > 1) c += 4 + (chars - maxChars) * 0.5;
        if (j < n && LEADS_ON.has(part.at(-1)!.shown)) c += 0.9;
        if (part.at(-1)!.end - part[0]!.start < minSec) c += 1;
        for (let k = 1; k < len; k++) if (part[k]!.start - part[k - 1]!.end > 0.3) c += 1.5;
        if (c < best[j]!) {
          best[j] = c;
          back[j] = i;
        }
      }
    }
    const parts: W[][] = [];
    for (let j = n; j > 0; j = back[j]!) parts.unshift(ph.slice(back[j]!, j));
    chunks.push(...parts);
  }

  const r = (x: number) => Math.round(x * 1000) / 1000;
  const out = chunks.map((c) => ({ start: r(Math.max(0, c[0]!.start - 0.03)), end: r(c.at(-1)!.end), text: c.map((w) => w.shown).join(' ') }));
  out.forEach((c, i) => {
    const next = out[i + 1];
    const last = chunks[i]!.at(-1)!.end;
    if (next) {
      c.end = next.start - last <= hold ? next.start : r(Math.min(next.start, last + 0.25));
      if (c.end - c.start < minSec) c.end = r(Math.min(next.start, c.start + minSec));
    } else c.end = r(Math.max(last + 0.25, c.start + minSec));
  });
  return out;
}

/* ---------- טביעת אצבע ומקורות ---------- */

function hash53(str: string, seed: number): string {
  let a = 0xdeadbeef ^ seed;
  let b = 0x41c6ce57 ^ seed;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    a = Math.imul(a ^ ch, 2654435761);
    b = Math.imul(b ^ ch, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(16).padStart(14, '0');
}

const stable = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
};

/** אותו EDL = אותו סרט: רק מה שמשפיע על התוצר. נעילות, עוגנים ושמות לא מרנדרים מחדש */
export function edlHash(edl: Edl): string {
  const { title: _t, projectId: _p, clips, voice, music, sfx, ...rest } = edl;
  const body = {
    ...rest,
    clips: clips.map(({ lock: _l, startAt: _a, endAt: _b, narration: _n, holdOk: _h, sourceSec: _s, ...c }) => c),
    voice: voice ? { src: voice.src, startSec: voice.startSec, gainDb: voice.gainDb, pieces: voice.pieces, words: voice.words.map((w) => [w.text, w.start, w.end]) } : null,
    music: music ? { ...music, licence: '', candidates: [] } : null,
    sfx: sfx.map(({ label: _x, at: _y, ...s }) => s),
  };
  const text = stable(body);
  return hash53(text, 1) + hash53(text, 7919);
}

export interface EdlSource {
  src: string;
  kind: 'video' | 'audio' | 'image';
  /** חובה לרינדור; מועמדי מוזיקה מושתקים הם לא */
  needed: boolean;
}

/** כל הקבצים שהעריכה משתמשת בהם, פעם אחת כל אחד */
export function edlSources(edl: Edl): EdlSource[] {
  const out = new Map<string, EdlSource>();
  const add = (src: string | undefined, kind: EdlSource['kind'], needed = true) => {
    if (!src) return;
    const cur = out.get(src);
    if (!cur) out.set(src, { src, kind, needed });
    else if (needed) cur.needed = true;
  };
  for (const c of edl.clips) add(c.src, c.kind === 'still' ? 'image' : 'video');
  add(edl.voice?.src, 'audio');
  add(edl.music?.src, 'audio');
  for (const c of edl.music?.candidates ?? []) add(c.src, 'audio', edl.exports.includes('capcut'));
  for (const s of edl.sfx) add(s.src, 'audio');
  for (const o of edl.overlays) add(o.src, o.kind === 'alpha' || o.kind === 'screen' ? 'video' : 'image');
  add(edl.endCard?.src, 'video');
  add(edl.endCard?.logo, 'image');
  return [...out.values()];
}
