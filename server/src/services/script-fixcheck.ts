/**
 * אחרי תיקון: האם כל הערה של הבעלים באמת בוצעה בטקסט החדש. המודל מציע, הקוד מאמת:
 * "בוצע" בלי ציטוט שנמצא בנוסח החדש (או מילים שבאמת ירדו) הוא "לא ברור", ולא ברור אינו בוצע.
 */
import { countWords, type ScriptContent } from '@apos/shared';
import type { Ctx } from '../context.js';
import { getProject } from '../db/repo.js';
import type { JsonCapableProvider } from '../providers/collab.js';
import { plainText, quotedIn } from './script-gate.js';

export type FixStatus = 'done' | 'not_done' | 'unclear';
export interface FixItem {
  note: string;
  status: FixStatus;
  why: string;
  by: 'code' | 'llm';
}
export interface FixCheck {
  items: FixItem[];
  /** כל ההערות בוצעו בוודאות */
  allDone: boolean;
  /** הערות שלא בוצעו או שלא ברור */
  open: string[];
  /** שינויים שאף הערה לא ביקשה (לידיעה) */
  outside: string[];
  by: string;
  summary: string;
}
export type FixText = Pick<ScriptContent, 'title' | 'logline' | 'scenes'> | string;

const scenesOf = (t: FixText): string[] => (typeof t === 'string' ? t.split(/\n{2,}/) : t.scenes.map((s) => [s.narration, s.onScreenText, s.visualAction, s.notes].filter(Boolean).join('\n')));
const linesOf = (t: FixText): string[] => (typeof t === 'string' ? t.split('\n').filter((x) => x.trim()) : [t.title, t.logline, ...t.scenes.flatMap((s) => [s.narration, s.onScreenText, s.visualAction, s.notes])].filter((x) => x.trim()));
const narration = (t: FixText) => (typeof t === 'string' ? t : t.scenes.map((s) => s.narration).join('\n'));
const has = (texts: string[], q: string) => ` ${texts.map(plainText).join(' ')} `.includes(` ${plainText(q)} `);

/** מה שהקוד יודע בוודאות על הערה אחת (null = אין לו דעה) */
function byCode(note: string, before: FixText, after: FixText): FixItem | null {
  const hit = (status: FixStatus, why: string): FixItem => ({ note, status, why, by: 'code' });
  const [a, b] = [linesOf(before), linesOf(after)];
  const same = a.map(plainText).join('\n') === b.map(plainText).join('\n') && a.join('\n') === b.join('\n');
  const keep = /(לא לשנות|לא לגעת|להשאיר כמו|נשאר כמו|don'?t change|keep as)/i.test(note);
  if (same && !keep) return hit('not_done', 'הטקסט לא השתנה');
  const scene = /סצנה\s*(\d{1,2})/.exec(note);
  if (scene && !/סצנה\s*\d{1,2}[\s\S]*סצנה\s*\d{1,2}/.test(note)) {
    const n = Number(scene[1]) - 1;
    const [x, y] = [scenesOf(before)[n], scenesOf(after)[n]];
    if (x !== undefined && y !== undefined && scenesOf(before).length === scenesOf(after).length) {
      if (x === y && !keep) return hit('not_done', `סצנה ${n + 1} לא השתנתה`);
      if (x !== y && keep) return hit('not_done', `סצנה ${n + 1} השתנתה, וההערה ביקשה להשאיר`);
    }
  }
  const quotes = [...note.matchAll(/(?<![א-ת\w])["״“”]([^"״“”]{2,160})["״“”](?![א-ת\w])/g)].map((m) => m[1]);
  // בציטוט יחיד ליד הוראת מחיקה, ובהחלפה "X" ב-"Y", התשובה נמדדת
  const swap = /["״“”]\s*(?:ל|ב|->|←|=>|במקום)-?\s*["״“”]/.exec(note);
  if (quotes.length === 2 && swap && /להחליף|לשנות|תחליף|replace|במקום/.test(note)) {
    const [from, to] = /["״“”]\s*במקום\s*["״“”]/.test(note) ? [quotes[1], quotes[0]] : quotes;
    if (!has(b, to)) return hit('not_done', `"${to}" לא מופיע בנוסח החדש`);
    if (has(b, from) && !plainText(to).includes(plainText(from))) return hit('not_done', `"${from}" עדיין מופיע`);
    return hit('done', `"${from}" הוחלף ב-"${to}"`);
  }
  if (quotes.length === 1) {
    const q = quotes[0];
    if (/להוריד|למחוק|תמחק|תוריד|להסיר|בלי\s+["״“”]|remove|delete/.test(note)) {
      if (has(b, q)) return hit('not_done', `"${q}" עדיין מופיע`);
      if (has(a, q) && !/ו(להוסיף|לשנות|להחליף)|להוסיף|לשנות|להחליף/.test(note)) return hit('done', `"${q}" ירד`);
    } else if (/להוסיף|תוסיף|להכניס|לכתוב|add\b/.test(note)) {
      if (!has(b, q)) return hit('not_done', `"${q}" לא מופיע בנוסח החדש`);
    }
  }
  if (/^(\s*)(לקצר|תקצר|קצר יותר|shorten)/.test(note) && !scene) {
    const [x, y] = [countWords(narration(before)), countWords(narration(after))];
    if (y >= x) return hit('not_done', `הקריינות לא קוצרה (${x} מילים ← ${y})`);
  }
  return null;
}

const s0 = { type: 'string' } as const;
const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['items', 'outside'],
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['index', 'status', 'newQuote', 'removedQuote', 'why'],
        properties: { index: { type: 'integer' }, status: { type: 'string', enum: ['done', 'not_done', 'unclear'] }, newQuote: s0, removedQuote: s0, why: s0 },
      },
    },
    outside: { type: 'array', items: s0 },
  },
} as const;
const SYSTEM = [
  'You verify that revision notes were really carried out in a Hebrew ad script. You did not write it. You compare BEFORE and AFTER for each note, and you are strict: a note that was answered only partly is not_done; a note whose result you cannot point at is unclear.',
  'done requires proof. newQuote = exact words from AFTER that carry out the note (copied verbatim, and not already in BEFORE). If the note was about deleting something, removedQuote = the exact words from BEFORE that no longer appear in AFTER. Leave unused quotes empty.',
  'A note that asks to keep something as is: done only if it is identical in AFTER; quote it in newQuote.',
  'index = the number of the note, every note once. why = one short Hebrew sentence. outside = meaningful changes that no note asked for (Hebrew, up to 5, empty if none).',
].join('\n');
const dump = (t: FixText) => (typeof t === 'string' ? t : JSON.stringify({ title: t.title, logline: t.logline, scenes: t.scenes.map((s, i) => ({ scene: i + 1, narration: s.narration, onScreenText: s.onScreenText, visualAction: s.visualAction })) }, null, 1));

type Answer = { items?: Array<{ index?: number; status?: string; newQuote?: string; removedQuote?: string; why?: string }>; outside?: unknown };

/** Claude בודק (ChatGPT כתב); אם הוא לא זמין, ChatGPT. אין אף אחד = הכול לא ברור */
export async function fixCheck(ctx: Ctx, projectId: string, notes: string | string[], before: FixText, after: FixText): Promise<FixCheck> {
  const list = (Array.isArray(notes) ? notes : notes.split('\n')).map((n) => n.replace(/^\s*(?:[-•*]|\d+[.)])\s*/, '').trim()).filter(Boolean);
  const items: Array<FixItem | null> = list.map((n) => byCode(n, before, after));
  const ask = list.map((note, i) => ({ note, i })).filter(({ i }) => !items[i]);
  let by = 'קוד';
  let outside: string[] = [];
  let failed = '';
  if (ask.length) {
    const user = [`PROJECT: ${getProject(ctx.db, projectId)?.name ?? ''}`, `NOTES:\n${ask.map(({ note }, k) => `${k + 1}. ${note}`).join('\n')}`, `BEFORE:\n${dump(before)}`, `AFTER:\n${dump(after)}`].join('\n\n');
    for (const key of ['claude', 'openai']) {
      const p = ctx.providers.text[key] as unknown as (JsonCapableProvider & { isDemo?: boolean }) | undefined;
      if (!p?.isConfigured?.() || !p.json || p.isDemo) continue;
      try {
        const r = await p.json<Answer>('script_fixcheck', SCHEMA, SYSTEM, user);
        const got = Array.isArray(r.data?.items) ? r.data.items : [];
        if (!got.length) throw new Error('תשובה לא תקינה');
        ask.forEach(({ note, i }, k) => {
          items[i] = verify(note, got.find((g) => Number(g?.index) === k + 1), before, after);
        });
        outside = (Array.isArray(r.data?.outside) ? r.data.outside : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 5);
        by = `${key === 'claude' ? 'Claude' : 'ChatGPT'} + קוד`;
        failed = '';
        break;
      } catch (e) {
        failed = (e as Error).message;
      }
    }
  }
  const done = list.map((note, i): FixItem => items[i] ?? { note, status: 'unclear', why: failed ? `הבדיקה לא הצליחה: ${failed.slice(0, 120)}` : 'אין מודל זמין לבדיקה', by: 'code' });
  const open = done.filter((i) => i.status !== 'done').map((i) => i.note);
  return { items: done, allDone: list.length > 0 && !open.length, open, outside, by, summary: list.length ? `${list.length - open.length} מתוך ${list.length} הערות בוצעו${open.length ? `, פתוחות: ${open.map((o) => o.slice(0, 60)).join(' · ')}` : ''}` : 'אין הערות לבדוק' };
}

function verify(note: string, a: NonNullable<Answer['items']>[number] | undefined, before: FixText, after: FixText): FixItem {
  const item = (status: FixStatus, why: string): FixItem => ({ note, status, why: why.slice(0, 300), by: 'llm' });
  if (!a || !['done', 'not_done', 'unclear'].includes(String(a.status))) return item('unclear', 'אין תשובה על ההערה הזאת');
  const why = String(a.why ?? '').trim();
  if (a.status === 'not_done') return item('not_done', why || 'ההערה לא בוצעה');
  if (a.status === 'unclear') return item('unclear', why || 'לא ברור אם בוצעה');
  const [x, y] = [linesOf(before), linesOf(after)];
  const removed = String(a.removedQuote ?? '').trim();
  const gone = plainText(removed).length >= 2 && has(x, removed) && !has(y, removed);
  const q = String(a.newQuote ?? '').trim();
  const shown = plainText(q).length >= 2 && (has(y, q) || quotedIn(y, q));
  const keep = /(לא לשנות|לא לגעת|להשאיר|נשאר|keep|don'?t change)/i.test(note);
  // ציטוט שהיה גם קודם לא מוכיח שינוי (אלא אם ביקשו להשאיר)
  if (gone || (shown && (keep || !has(x, q)))) return item('done', why);
  return item('unclear', 'הבודק אמר שבוצע, אבל הציטוט לא נמצא בנוסח החדש');
}
