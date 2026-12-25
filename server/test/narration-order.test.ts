import { describe, expect, it } from 'vitest';
import { denseScenes, moveNarration, narrationUnits, splitDenseScenes, MAX_SCENE_WORDS, countWords, type ScriptContent } from '@apos/shared';

const sc = (id: string, narration: string, estDurationSec = 5) => ({ id, storyRole: 'other', narration, onScreenText: `טקסט ${id}`, visualAction: `ויזואל ${id}`, estDurationSec, notes: `הערה ${id}` });
const make = (...n: string[]): ScriptContent => ({ title: '', logline: '', scenes: n.map((t, i) => sc('abcdefg'[i], t)) });
const bag = (c: ScriptContent) => c.scenes.flatMap((s) => s.narration.split(/\s+/)).filter(Boolean).sort();
const texts = (c: ScriptContent) => narrationUnits(c).map((u) => u.text);
const ids = (c: ScriptContent) => c.scenes.map((s) => s.id).join('');

describe('סידור הקריינות במשפטים', () => {
  it('מחלק לפי סוף משפט ושורות, ולא שובר מספרים', () => {
    expect(texts(make('ממהרים? "אנחנו כאן." בואו!\nשורה בלי נקודה', 'רק 3.5 אחוז.'))).toEqual(['ממהרים?', '"אנחנו כאן."', 'בואו!', 'שורה בלי נקודה', 'רק 3.5 אחוז.']);
  });

  it('משפט יחיד לוקח איתו את הסצנה כולה', () => {
    const c = make('אחת.', 'שתיים.', 'שלוש.');
    const up = moveNarration(c, '2.0', 0, 2.2);
    expect(ids(up)).toBe('cab');
    expect(up.scenes[0]).toEqual(c.scenes[2]);
    expect(ids(moveNarration(c, '0.0', 2, 2.2))).toBe('bca');
  });

  it('משפט מסצנה עם כמה משפטים עובר לסצנה שלפניו, והזמן איתו', () => {
    const c = make('אחת.', 'שתיים. ועוד ארבע מילים פה.', 'שלוש.');
    const r = moveNarration(c, '1.1', 3, 2);
    expect(r.scenes.map((s) => s.narration)).toEqual(['אחת.', 'שתיים.', 'שלוש. ועוד ארבע מילים פה.']);
    expect(r.scenes.map((s) => s.estDurationSec)).toEqual([5, 3, 7]);
    expect(moveNarration(c, '1.1', 0, 2).scenes[0].narration).toBe('ועוד ארבע מילים פה. אחת.');
  });

  it('כל גרירה אפשרית: הסדר הוא בדיוק מה שנגרר, בלי לאבד מילה או סצנה', () => {
    const c = make('א. ב.', '', 'ג.', 'ד. ה. ו.', 'ז.');
    const n = texts(c).length;
    for (let from = 0; from < n; from++)
      for (let to = 0; to < n; to++) {
        const want = texts(c);
        want.splice(to, 0, ...want.splice(from, 1));
        const r = moveNarration(c, narrationUnits(c)[from].key, to, 2.2);
        expect(texts(r), `${from}→${to}`).toEqual(want);
        expect(r.scenes.map((s) => s.id).sort().join('')).toBe('abcde');
        expect(r.scenes.map((s) => s.visualAction).sort()).toEqual(c.scenes.map((s) => s.visualAction).sort());
      }
  });

  it('הוקים לבחירה נשארים בראש ולא זזים', () => {
    const c = make('הוק 1 לבחירה: בוקר\n\nקמים. הולכים.', 'הוק 2 לבחירה: ערב\n\nחוזרים.', 'פתרון.', 'סיום.');
    expect(moveNarration(c, '0.0', 3, 2.2)).toBe(c);
    expect(ids(moveNarration(c, '3.0', 0, 2.2))).toBe('abdc');
    expect(ids(moveNarration(make(c.scenes[0].narration, c.scenes[1].narration, 'א. ב.', 'ג.'), '2.1', 0, 2.2))).toBe('abcd');
  });
});

describe('פיצול סצנות עמוסות', () => {
  const s = (n: number) => `${Array(n).fill('מילה').join(' ')}.`;
  const split = (c: ScriptContent) => {
    let k = 0;
    return splitDenseScenes(c, () => `new${k++}`, (v) => `המשך: ${v}`);
  };

  it('מפצל רק סצנה עמוסה, באותן מילים ובאותו זמן כולל', () => {
    const c = make(s(8), `${s(9)} ${s(9)} ${s(9)}`, s(10));
    c.scenes[1].estDurationSec = 12;
    expect(denseScenes(c)).toEqual([1]);
    const r = split(c);
    expect(r.scenes.length).toBe(4);
    expect(bag(r)).toEqual(bag(c));
    expect(r.scenes.reduce((a, x) => a + x.estDurationSec, 0)).toBe(22);
    expect(Math.max(...r.scenes.map((x) => countWords(x.narration)))).toBeLessThanOrEqual(MAX_SCENE_WORDS);
    expect(r.scenes[1]).toMatchObject({ id: 'b', visualAction: 'ויזואל b', onScreenText: 'טקסט b' });
    expect(r.scenes[2]).toMatchObject({ id: 'new0', visualAction: 'המשך: ויזואל b', onScreenText: '' });
    expect(denseScenes(r)).toEqual([]);
  });

  it('משפט אחד ארוך לא נחתך באמצע, ותסריט תקין לא משתנה', () => {
    const c = make(s(30), s(12));
    expect(denseScenes(c)).toEqual([]);
    expect(split(c)).toBe(c);
  });
});
