import { describe, expect, it } from 'vitest';
import { putDoc } from '../src/services/dna.js';
import { applyRespell, cleanRespell, speechText } from '../src/services/speech-text.js';
import { alignScript, cleanHeard, parseNumber, scriptWords, similarity, timeWords, wordParts, type HeardWord } from '../src/services/voice-align.js';
import { proposeRespell, ruleVariants } from '../src/services/voice-respell.js';
import { makeCtx, projectWithBrief } from './helpers.js';

/** מילים שנשמעו, בקצב קבוע (0.4 שנייה למילה ורווח 0.1) */
const heardOf = (words: string[], from = 0.2, step = 0.5): HeardWord[] => words.map((text, i) => ({ text, start: from + i * step, end: from + i * step + 0.4 }));
const align = (script: string, heard: string[], opts: Parameters<typeof alignScript>[2] = {}) => {
  const words = scriptWords(script.split('\n').map((text) => ({ text })));
  return { words, al: alignScript(words, heardOf(heard), opts) };
};

describe('speechText — מה שהקריין מקבל', () => {
  it('applies the studio dictionary whole-word, with Hebrew prefixes and without nikud sensitivity', () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    putDoc(ctx, 'pronunciation', [
      { word: 'פרטים', say: 'פְּרָטִים' },
      { word: 'ברנדו', say: 'בְּרַנְדוֹ' },
    ]);
    const text = 'לפרטים נוספים, והפרטים שלנו. פרטימים ופרטיםX לא משתנים. בְּרַנְדּו מצוין';
    const out = speechText(ctx, p.id, text);
    expect(out).toContain('לפְּרָטִים נוספים');
    expect(out).toContain('והפְּרָטִים שלנו');
    // לא באמצע מילה אחרת
    expect(out).toContain('פרטימים');
    expect(out).toContain('ופרטיםX');
    // מילה מנוקדת אחרת בתסריט עדיין נתפסת
    expect(out).toContain('בְּרַנְדוֹ מצוין');
  });

  it('per-take respelling wins over the dictionary, longest phrase first, and never re-replaces its own output', () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    putDoc(ctx, 'pronunciation', [{ word: 'שמור', say: 'שְׁמוֹר' }]);
    const out = speechText(ctx, p.id, 'שמור לי מקום עכשיו. שמור!', [
      { word: 'שמור לי מקום', say: 'שְׁמוֹר לִי מָקוֹם' },
      { word: 'מקום', say: 'מקוווום' },
    ]);
    expect(out).toBe('שְׁמוֹר לִי מָקוֹם עכשיו. שְׁמוֹר!');
  });

  it('cleans outside proposals: no audio tags, one entry per word, empty ones dropped', () => {
    expect(cleanRespell([{ word: 'שלום', say: '[excited] שָׁלוֹם' }, { word: 'שָׁלוֹם', say: 'שלוום' }, { word: '', say: 'x' }, { word: 'א', say: '<b></b>' }])).toEqual([{ word: 'שלום', say: 'שָׁלוֹם' }]);
    expect(applyRespell('ב-Brand ובBrand', [[{ word: 'Brand', say: 'בְּרֶנְד' }]])).toBe('ב-בְּרֶנְד ובבְּרֶנְד');
  });
});

describe('voice alignment — התסריט מול מה שנשמע', () => {
  it('normalizes the way Scribe spells: final letters, ktiv male, punctuation, numbers as words', () => {
    expect(wordParts('"שלום,"').map((x) => x.n)).toEqual(['שלומ']);
    expect(similarity('תוכנית', 'תכנית')).toBeGreaterThanOrEqual(0.9);
    // המספרים מנותחים אחרי הנרמול (אותיות סופיות מקופלות), כמו בתוך ההתאמה
    const n = (s: string) => parseNumber(s.split(' ').flatMap((w) => wordParts(w).map((x) => x.n)));
    expect(n('עשרים וחמש')).toBe(25);
    expect(n('אלפיים עשרים ושש')).toBe(2026);
    expect(n('שלוש נקודה חמש')).toBe(3.5);
    expect(n('עשרים עשרים')).toBeNull();
    const { al } = align('אימון של 10 דקות ביום מספיק.', ['אימון', 'של', 'עשר', 'דקות', 'ביום', 'מספיק']);
    expect(al.words.map((w) => w.status)).toEqual(['ok', 'ok', 'ok', 'ok', 'ok', 'ok']);
    expect(al.matched).toBe(1);
  });

  it('tolerates a word the ASR split or joined, and a percent said in words', () => {
    const { al } = align('הנחה של 20% על הכל', ['הנחה', 'של', 'עשרים', 'אחוז', 'על', 'הכל']);
    expect(al.words.every((w) => w.status === 'ok' || w.status === 'near')).toBe(true);
    const { al: b } = align('בבית הספר', ['בביתהספר']);
    expect(b.words.every((w) => w.status !== 'missing')).toBe(true);
  });

  it('finds a swallowed content word and a wrong word, in place', () => {
    const { al } = align('הזמינו עכשיו את הכרטיס החדש', ['הזמינו', 'את', 'הכרטיס', 'הישן']);
    expect(al.words[1]!.status).toBe('missing');
    expect(al.words[4]!.status).toBe('wrong');
    expect(al.matched).toBeLessThan(0.95);
  });

  it('a brand name may be misspelled by the ASR when it is marked loose', () => {
    const script = 'נסו את Zentrix היום';
    const strict = align(script, ['נסו', 'את', 'זנטריקס', 'היום']);
    expect(strict.al.words[2]!.status === 'ok' || strict.al.words[2]!.sim > 0.4).toBe(true);
    const loose = align(script, ['נסו', 'את', 'זנטריקס', 'היום'], { loose: [false, false, true, false] });
    expect(loose.al.words[2]!.loose).toBe(true);
    expect(loose.al.words[2]!.sim).toBeGreaterThanOrEqual(0.62);
  });

  it('timings: one per script word, text from the script, monotonic, inside the file, missing words estimated between neighbours', () => {
    const script = 'שלום לכולם, היום נדבר על משהו חדש. בואו נתחיל!';
    const words = scriptWords([{ text: script }]);
    // "על" נבלע, והתמלול מחזיר זמן שחוזר אחורה ומילה חופפת
    const heard = cleanHeard([
      { text: 'שלום', start: 0.1, end: 0.5 },
      { text: 'לכולם', start: 0.55, end: 1.0 },
      { text: 'היום', start: 1.4, end: 1.8 },
      { text: 'נדבר', start: 1.7, end: 2.2 },
      { text: 'משהו', start: 2.6, end: 3.0 },
      { text: 'חדש', start: 3.0, end: 3.4 },
      { text: 'בואו', start: 2.9, end: 4.3 },
      { text: 'נתחיל', start: 4.35, end: 4.9 },
    ]);
    const al = alignScript(words, heard);
    const t = timeWords(words, al.words, 5.0);
    expect(t.map((x) => x.text)).toEqual(words.map((w) => w.text));
    expect(t[0]!.text).toBe('שלום');
    expect(t.at(-1)!.text).toBe('נתחיל!');
    for (let i = 0; i < t.length; i++) {
      expect(t[i]!.end).toBeGreaterThanOrEqual(t[i]!.start + 0.039);
      expect(t[i]!.end).toBeLessThanOrEqual(5);
      if (i) expect(t[i]!.start).toBeGreaterThanOrEqual(t[i - 1]!.end - 1e-9);
    }
    const missing = t[words.findIndex((w) => w.text === 'על')]!;
    expect(missing.p).toBe(0);
    expect(missing.start).toBeGreaterThanOrEqual(t[3]!.end);
  });

  it('empty transcript: every word missing, timings still complete and ordered', () => {
    const words = scriptWords([{ text: 'אחת שתיים שלוש' }]);
    const al = alignScript(words, []);
    expect(al.matched).toBe(0);
    const t = timeWords(words, al.words, null);
    expect(t).toHaveLength(3);
    expect(t.every((x, i) => x.p === 0 && (i === 0 || x.start >= t[i - 1]!.end))).toBe(true);
  });
});

describe('respell proposals', () => {
  it('rule variants keep the word and never repeat a spelling that already failed', async () => {
    const ctx = makeCtx();
    expect(ruleVariants('פרטים')[0]).toMatch(/^פּ/);
    const first = await proposeRespell(ctx, [{ word: 'פרטים', heard: 'ברטים' }], []);
    expect(first.respell.length).toBeGreaterThan(0);
    expect(first.respell.length).toBeLessThanOrEqual(2);
    const tried = first.respell.map((r) => ({ word: r.word, say: r.say }));
    const second = await proposeRespell(ctx, [{ word: 'פרטים', heard: 'ברטים' }], [tried]);
    for (const r of second.respell) expect(tried.map((x) => x.say)).not.toContain(r.say);
    expect(second.stuck).toEqual(tried.length >= 2 ? ['פרטים'] : []);
  });

  it('a model proposal that does not sound like the word is ignored, a malformed answer falls back to rules', async () => {
    const ctx = makeCtx();
    (ctx.fake as any).json = async () => ({ data: { words: [{ word: 'Zentrix', say: ['בננה', 'זֶנְטְרִיקְס'] }] } });
    const r = await proposeRespell(ctx, [{ word: 'Zentrix', heard: 'סנטריקס' }], []);
    expect(r.respell.map((x) => x.say)).toContain('זֶנְטְרִיקְס');
    expect(r.respell.map((x) => x.say)).not.toContain('בננה');
    (ctx.fake as any).json = async () => ({ data: 'not json' });
    const r2 = await proposeRespell(ctx, [{ word: 'Zentrix', heard: 'סנטריקס' }], []);
    expect(r2.respell.length).toBeGreaterThan(0);
  });
});
