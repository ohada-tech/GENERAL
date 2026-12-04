/**
 * הטקסט שנשלח ל-TTS: התסריט + מילון ההגייה של הסטודיו + כתיב לטייק הזה.
 * התסריט השמור והכתוביות לא משתנים — רק מה שהקריין מקבל. לא נוספות תגיות או הוראות בימוי.
 */
import type { Ctx } from '../context.js';
import { pronunciations } from './dna.js';

/** מילה בתסריט ← איך לכתוב אותה ל-TTS */
export interface Respell {
  word: string;
  say: string;
}

/** סימן ניקוד או טעם אחד (בלי מקף עברי, שהוא פיסוק) */
const ONE_MARK = '[\\u0591-\\u05BD\\u05BF\\u05C1\\u05C2\\u05C4\\u05C5\\u05C7]';
const MARKS = `${ONE_MARK}*`;
export const NIKUD = new RegExp(ONE_MARK, 'g');
const HEB = /[א-ת]/;

/** מפתח השוואה למילה במילון: בלי ניקוד, אותיות קטנות, רווח אחד */
export const respellKey = (word: string) =>
  word
    .normalize('NFC')
    .replace(NIKUD, '')
    .toLowerCase()
    .replace(/[׳’‘`´]/g, "'")
    .replace(/[״”“]/g, '"')
    .replace(/[\s־-]+/g, ' ')
    .trim();

/** הצעות כתיב שמגיעות מבחוץ (מודל, טייק קודם, ממשק): בלי תגיות, בלי שורות חדשות, אחת לכל מילה — הראשונה קובעת */
export function cleanRespell(list: unknown, max = 40): Respell[] {
  if (!Array.isArray(list)) return [];
  const out: Respell[] = [];
  const seen = new Set<string>();
  for (const r of list) {
    const word = String((r as Respell | null)?.word ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const say = String((r as Respell | null)?.say ?? '')
      .replace(/\[[^\]]*\]|<[^>]*>/g, ' ')
      .replace(/[[\]<>{}|]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
    const key = respellKey(word);
    if (!key || !say || !/[\p{L}\p{N}]/u.test(say) || seen.has(key)) continue;
    seen.add(key);
    out.push({ word, say });
    if (out.length >= max) break;
  }
  return out;
}

/** תו אחד של המילה במילון ← ביטוי שתופס אותו בטקסט (עם ניקוד, וכל צורות הגרש והגרשיים) */
function charPattern(c: string): string {
  if (c === "'") return "['׳’‘`´]";
  if (c === '"') return "(?:[\"״”“]|''|׳׳)";
  const esc = c.replace(/[.*+?^${}()|[\]\\/]/g, (x) => `\\${x}`);
  return HEB.test(c) ? `${esc}${MARKS}` : esc;
}

const heb = (letters: string) => [...letters].map((c) => `${c}${MARKS}`).join('');
/** אותיות השימוש שיכולות להיצמד למילה, בסדר שבו הן מצטברות (ו, ואז ש/כש/לכש/מש, ואז ה/ב/ל/מ/כ) */
const PREFIX_FULL = `(?:${heb('ו')})?(?:${heb('לכש')}|${heb('כש')}|${heb('מש')}|${heb('ש')})?(?:${heb('מה')}|[הבלמכ]${MARKS})?`;
/** מילה קצרה: רק צירופים שלא יוצרים מילה אחרת (לא מ+ים, לא ב+רכה) */
const PREFIX_SHORT = `(?:${heb('ו')})?(?:${heb('כשה')}|${heb('שה')}|${heb('ה')})?`;
const PREFIX_TINY = `(?:${heb('וה')}|${heb('ו')}|${heb('ה')})?`;

const patterns = new Map<string, RegExp>();
function wordPattern(key: string): RegExp {
  const hit = patterns.get(key);
  if (hit) return hit;
  const body = key
    .split(' ')
    .map((p) => [...p].map(charPattern).join(''))
    .join('[\\s\\u05BE-]+');
  const letters = (key.match(/[\p{L}\p{N}]/gu) ?? []).length;
  let prefix = letters >= 4 ? PREFIX_FULL : letters === 3 ? PREFIX_SHORT : PREFIX_TINY;
  // מילה לועזית או מספר בתוך עברית: "ב-Brand", "לBrand"
  if (!HEB.test(key[0] ?? '')) prefix = `${PREFIX_FULL}[\\u05BE-]?`;
  // ראשי תיבות (צה"ל, רב"ט): מילה קצרה לא נתפסת בתוכם. למילה ארוכה מותר ב"שם המותג"
  const left = letters <= 2 ? `|\\p{L}["'׳״’”]` : '';
  const right = letters <= 3 ? `|["'׳״’”]\\p{L}` : '';
  const re = new RegExp(`(?<![\\p{L}\\p{N}]|${ONE_MARK}${left})(${prefix})(${body})(?![\\p{L}\\p{N}]|${ONE_MARK}${right})`, 'giu');
  if (patterns.size > 500) patterns.clear();
  patterns.set(key, re);
  return re;
}

export interface RespellSpan {
  /** מיקום המילה עצמה בטקסט המקורי (בלי אותיות השימוש שלפניה) */
  start: number;
  end: number;
  word: string;
  say: string;
}

/**
 * איפה בטקסט כל רשומה תופסת. groups לפי קדימות (כתיב לטייק לפני המילון); בתוך קבוצה הארוכה קודם.
 * קטע שנתפס לא נתפס שוב, וטקסט שהוחלף לא מוחלף פעם נוספת.
 */
export function respellSpans(text: string, groups: Respell[][]): RespellSpan[] {
  const taken: RespellSpan[] = [];
  const free = (a: number, b: number) => taken.every((t) => b <= t.start || a >= t.end);
  const done = new Set<string>();
  for (const group of groups) {
    const list = cleanRespell(group, 400)
      .map((r) => ({ ...r, key: respellKey(r.word) }))
      .sort((a, b) => b.key.length - a.key.length);
    for (const r of list) {
      // אותה מילה כבר טופלה בקבוצה קודמת — הכתיב לטייק גובר על המילון
      if (done.has(r.key)) continue;
      done.add(r.key);
      for (const m of text.matchAll(wordPattern(r.key))) {
        const start = m.index! + m[1]!.length;
        const end = start + m[2]!.length;
        if (end > start && free(start, end)) taken.push({ start, end, word: r.word, say: r.say });
      }
    }
  }
  return taken.sort((a, b) => a.start - b.start);
}

export function applyRespell(text: string, groups: Respell[][]): string {
  let out = '';
  let at = 0;
  for (const s of respellSpans(text, groups)) {
    out += text.slice(at, s.start) + s.say;
    at = s.end;
  }
  return out + text.slice(at);
}

/** מילון ההגייה של הסטודיו. מסמך פגום = מילון ריק, לא קריינות שנופלת */
export function dictionary(ctx: Ctx): Respell[] {
  try {
    return cleanRespell(pronunciations(ctx), 400);
  } catch {
    return [];
  }
}

export function speechText(ctx: Ctx, _projectId: string, text: string, extra: Respell[] = []): string {
  return applyRespell(text, [cleanRespell(extra), dictionary(ctx)]);
}
