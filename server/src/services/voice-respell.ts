/** הצעות כתיב לטייק הבא, למילה שנאמרה לא נכון. אף פעם לא כתיב שכבר נוסה ונכשל. */
import type { Ctx } from '../context.js';
import { wordParts, soundSimilarity } from './voice-align.js';
import { cleanRespell, dictionary, respellKey, type Respell } from './speech-text.js';

const PER_WORD = 2;
const MAX_WORDS = 6;
const LLM_WAIT_MS = 120_000;

export interface BadWord {
  /** המילה כמו בתסריט, בלי פיסוק */
  word: string;
  heard: string;
}

/** סימני ניקוד ל-TTS: דגש ושורוק (אותו תו), חולם, נקודת שין */
const DOT = String.fromCharCode(0x05bc);
const HOLAM = String.fromCharCode(0x05b9);
const SHIN = String.fromCharCode(0x05c1);
const LATIN: Record<string, string> = { a: 'א', b: 'ב', c: 'ק', d: 'ד', e: 'א', f: 'פ', g: 'ג', h: 'ה', i: 'י', j: "ג'", k: 'ק', l: 'ל', m: 'מ', n: 'נ', o: 'ו', p: 'פ', q: 'ק', r: 'ר', s: 'ס', t: 'ט', u: 'ו', v: 'ו', w: 'וו', x: 'קס', y: 'י', z: 'ז' };
const FINAL: Record<string, string> = { כ: 'ך', מ: 'ם', נ: 'ן', פ: 'ף', צ: 'ץ' };

/** כתיב אחר לאותו צליל, לפי כללים (בלי מודל) */
export function ruleVariants(word: string): string[] {
  const out: string[] = [];
  if (/^[a-z]+$/i.test(word)) {
    const he = word.toLowerCase().replace(/sh/g, 'ש').replace(/ch/g, "צ'").replace(/th/g, 'ת').replace(/ph/g, 'פ').replace(/oo|ou/g, 'ו').replace(/ee/g, 'י').replace(/[a-z]/g, (c) => LATIN[c] ?? '');
    if (he.length > 1) out.push(he.replace(/[כמנפצ]$/, (c) => (c === 'פ' ? 'פ' : FINAL[c]!)));
  }
  if (/[א-ת]/.test(word)) {
    if (/[־-]/.test(word)) out.push(word.replace(/[־-]+/g, ' '));
    if (/^[בכפ]/.test(word)) out.push(word[0] + DOT + word.slice(1));
    const vav = word.slice(1, -1).indexOf('ו') + 1;
    if (vav > 0 && word[vav + 1] !== 'ו' && word[vav - 1] !== 'ו') out.push(word.slice(0, vav + 1) + HOLAM + word.slice(vav + 1), word.slice(0, vav + 1) + DOT + word.slice(vav + 1));
    const yod = word.slice(1, -1).indexOf('י') + 1;
    if (yod > 0 && word[yod + 1] !== 'י' && word[yod - 1] !== 'י') out.push(word.slice(0, yod) + 'יי' + word.slice(yod + 1));
    if (word.includes('ש')) out.push(word.replace('ש', 'ש' + SHIN));
  }
  return out;
}

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['words'],
  properties: {
    words: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['word', 'say'], properties: { word: { type: 'string' }, say: { type: 'array', items: { type: 'string' } } } },
    },
  },
} as const;

type Jsonish = { isConfigured(): boolean; json?: <T>(name: string, schema: object, system: string, user: string) => Promise<{ data: T }> };

async function askModel(ctx: Ctx, bad: BadWord[], tried: (w: string) => string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const p = [ctx.providers.text.claude, ctx.providers.text.openai].find((x) => x?.isConfigured() && (x as unknown as Jsonish).json) as unknown as Jsonish | undefined;
  if (!p?.json) return out;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const r = await Promise.race([
      p.json<{ words?: Array<{ word?: unknown; say?: unknown }> }>(
        'respell',
        SCHEMA,
        'You respell words for a text-to-speech engine that reads Hebrew advertising copy. For each word give up to 2 different spellings that make the engine say exactly the original word: partial nikud, geresh, ktiv male, or phonetic Hebrew for a foreign name. The word must stay the same word with the same sound. Never repeat a spelling that was already tried. Never add stage directions, tags or extra words.',
        bad.map((b) => `- word: ${b.word} | the engine said: ${b.heard || '(swallowed)'} | already tried: ${tried(b.word).join(', ') || 'none'}`).join('\n'),
      ),
      new Promise<never>((_, no) => {
        timer = setTimeout(() => no(new Error('timeout')), LLM_WAIT_MS);
      }),
    ]);
    for (const w of Array.isArray(r?.data?.words) ? r.data.words : []) {
      const key = respellKey(String(w?.word ?? ''));
      if (key) out.set(key, (Array.isArray(w?.say) ? w.say : []).map(String));
    }
  } catch {
    /* בלי מודל נשארים עם הכללים */
  } finally {
    clearTimeout(timer);
  }
  return out;
}

const code = (s: string) => s.split(/\s+/).flatMap((x) => wordParts(x)).map((p) => p.n).join('');
/** הצעה של מודל חייבת להישמע כמו המילה */
const soundsLike = (word: string, say: string) => say.length <= word.length * 3 + 6 && soundSimilarity(code(word), code(say)) >= 0.5;

/**
 * עד 2 הצעות לכל מילה, מסודרות כך שההצעה הראשונה של כל מילה באה קודם.
 * earlier = הכתיב שנוסה בטייקים קודמים. stuck = מילים ש-2 כתיבים שונים כבר לא פתרו.
 */
export async function proposeRespell(ctx: Ctx, bad: BadWord[], earlier: Respell[][]): Promise<{ respell: Respell[]; stuck: string[] }> {
  const words: BadWord[] = [];
  for (const b of bad) if (b.word && !words.some((w) => respellKey(w.word) === respellKey(b.word))) words.push(b);
  words.splice(MAX_WORDS);
  if (!words.length) return { respell: [], stuck: [] };
  const used = earlier.flat();
  const tried = (w: string) => [...new Set(used.filter((r) => respellKey(r.word) === respellKey(w)).map((r) => r.say))];
  const model = await askModel(ctx, words, tried);
  const dict = dictionary(ctx);
  const lists = words.map((b) => {
    const key = respellKey(b.word);
    const no = new Set([...tried(b.word), b.word]);
    const llm = (model.get(key) ?? []).filter((s) => soundsLike(b.word, s));
    const rules = ruleVariants(b.word);
    const all = [...dict.filter((d) => respellKey(d.word) === key).map((d) => d.say), ...(llm.length ? [...llm, ...rules] : rules)];
    const picked: string[] = [];
    for (const s of all) {
      const say = cleanRespell([{ word: b.word, say: s }])[0]?.say;
      if (say && !no.has(say)) {
        no.add(say);
        picked.push(say);
      }
    }
    return picked.slice(0, PER_WORD);
  });
  const respell: Respell[] = [];
  for (let k = 0; k < PER_WORD; k++) words.forEach((b, i) => lists[i]![k] && respell.push({ word: b.word, say: lists[i]![k]! }));
  return { respell, stuck: words.filter((b) => tried(b.word).length >= 2).map((b) => b.word) };
}
