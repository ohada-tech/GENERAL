import { describe, expect, it } from 'vitest';
import { hookOptions, mergeEditedScenes, narrationText, scenesFromDocTable, sectionIndex, sectionNumber, type ScriptContent } from '@apos/shared';
import JSZip from 'jszip';
import { itemsFromDocx, parseDocx, scenesFor } from '../src/services/client-feedback.js';
import { scriptDocx } from '../src/services/script-docx.js';
import { scriptHtml } from '../src/services/script-html.js';

const sc = (id: string, storyRole: string, narration: string, estDurationSec: number) => ({ id, storyRole, narration, onScreenText: '', visualAction: `ויזואל ${id}`, estDurationSec, notes: 'פנימי' });
const base: ScriptContent = {
  title: 'כותרת',
  logline: '',
  scenes: [
    sc('a', 'hook', 'הוק 1 לבחירה: בוקר\n\nקמים מוקדם.', 5),
    sc('b', 'hook', 'הוק 2 לבחירה: ערב\n\nחוזרים מאוחר.', 0),
    sc('c', 'solution', 'הנה הפתרון.', 6),
    sc('d', 'cta', 'מתקשרים היום.', 4),
  ],
};
const plain: ScriptContent = { ...base, scenes: base.scenes.slice(2) };
const input = (content: ScriptContent) => ({
  version: { id: 'v', projectId: 'p', version: 1, major: 1, minor: 0, label: '1', parentId: null, source: 'ai', provider: null, model: null, status: 'draft', content, changeNote: '', createdBy: 'x', createdAt: new Date().toISOString() } as any,
  projectName: 'פרויקט',
  clientName: 'לקוח',
  language: 'he',
  targetSec: 15,
});
/** ממלא טקסט במסמך כמו שהלקוח היה עושה */
async function fill(buf: Buffer, edits: Array<[string, string]>) {
  const z = await JSZip.loadAsync(buf);
  let xml = await z.file('word/document.xml')!.async('string');
  for (const [a, b] of edits) {
    expect(xml).toContain(a);
    xml = xml.replace(a, b);
  }
  z.file('word/document.xml', xml);
  return z.generateAsync({ type: 'nodebuffer' });
}

describe('כמה הוקים לבחירה באותו תסריט', () => {
  it('מזהה חלופות רק בפתיחה, והמספור ממשיך מ-2', () => {
    const o = hookOptions(base);
    expect(o.map((x) => [x.n, x.name, x.narration])).toEqual([[1, 'בוקר', 'קמים מוקדם.'], [2, 'ערב', 'חוזרים מאוחר.']]);
    expect(hookOptions(plain)).toEqual([]);
    expect(hookOptions({ scenes: [base.scenes[0], base.scenes[2]] })).toEqual([]);
    expect([2, 3].map((i) => sectionNumber(o, i))).toEqual([2, 3]);
    expect([1, 2, 3].map((n) => sectionIndex(o, n))).toEqual([null, 2, 3]);
    expect(sectionIndex([], 1)).toBe(0);
    expect(scenesFor(base, '', '3 לקצר')).toEqual([3]);
    // גם כותרת בנוסח "הוק N - שם", עם שורה אחת או שורה ריקה אחריה
    const dash = hookOptions({ scenes: [sc('a', 'hook', 'הוק 1 - בוקר\nקמים מוקדם.', 5), sc('b', 'hook', 'הוק 2 - ערב\n \nחוזרים מאוחר.', 0)] as any });
    expect(dash.map((x) => [x.n, x.name, x.narration, x.prefix])).toEqual([[1, 'בוקר', 'קמים מוקדם.', 'הוק 1 - בוקר\n'], [2, 'ערב', 'חוזרים מאוחר.', 'הוק 2 - ערב\n \n']]);
  });

  it('בדף: ההוקים בכרטיסים ולא בטבלת הקריינות', () => {
    const html = scriptHtml(input(base));
    expect(html.match(/<article>/g)).toHaveLength(2);
    const table = html.slice(html.indexOf('<table>'));
    expect(table).not.toContain('קמים מוקדם');
    expect(table).toContain('<b>2</b>');
    expect(html).not.toContain('לבחירה:');
    expect(scriptHtml(input(plain))).not.toContain('<article>');
    // בקישור הלקוח גם ההוקים נפתחים לעריכה, והכותרת הפנימית נשמרת בצד
    const live = scriptHtml({ ...input(base), editable: true });
    expect(live).toContain('data-i="1" data-id="b" data-f="narration" data-label="קריינות" data-o="חוזרים מאוחר." data-p="הוק 2 לבחירה: ערב\n\n"');
    expect(live).toContain('data-i="2" data-id="c" data-f="narration"');
  });

  it('ב-Word: ההערות, הבחירה והעריכות של הלקוח חוזרות לסצנה הנכונה', async () => {
    const buf = await scriptDocx(input(base));
    expect(itemsFromDocx(parseDocx(buf), base)).toEqual([]);
    const back = await fill(buf, [
      ['הערות לקטע 2:', 'הערות לקטע 2: לדבר לאט'],
      ['הערות לקטע 3:', 'הערות לקטע 3: להוסיף טלפון'],
      ['☐ בוחרים', '☒ בוחרים'],
      ['חוזרים מאוחר.', 'חוזרים הביתה מאוחר.'],
    ]);
    expect(itemsFromDocx(parseDocx(back), base).map((x) => [x.kind, x.scenes[0], x.value ?? x.text])).toEqual([
      ['comment', 0, 'הלקוח בחר בהוק 1: בוקר'],
      ['edit', 1, 'הוק 2 לבחירה: ערב\n\nחוזרים הביתה מאוחר.'],
      ['comment', 2, 'לדבר לאט'],
      ['comment', 3, 'להוסיף טלפון'],
    ]);
  });

  it('מסמך בפורמט הקודם (בלי כרטיסים): המספור רציף, גם בהערות צד', () => {
    const doc = { paragraphs: [], suggestions: [], comments: [{ author: 'דנה', quote: '', text: 'קטע 3: לקצר' }], tables: [[['#', 'קריינות', 'טקסט על המסך', 'מה רואים', 'שניות'], ...base.scenes.map((s, i) => [String(i + 1), i === 3 ? 'מתקשרים עכשיו.' : s.narration, '—', s.visualAction, ''])]] };
    expect(itemsFromDocx(doc as any, base).map((x) => [x.kind, x.scenes])).toEqual([['comment', [2]], ['edit', [3]]]);
  });

  it('ב-Word בלי חלופות: תיבת הערות לכל קטע, והקובץ חוזר לאותן סצנות', async () => {
    for (const c of [plain, base]) {
      const parsed = parseDocx(await scriptDocx(input(c)));
      expect(mergeEditedScenes(c, scenesFromDocTable(parsed.tables)!).scenes).toEqual(c.scenes);
    }
    const back = await fill(await scriptDocx(input(plain)), [['הערות לקטע 1:', 'הערות לקטע 1: מצוין']]);
    expect(itemsFromDocx(parseDocx(back), plain).map((x) => [x.text, x.scenes])).toEqual([['מצוין', [0]]]);
  });
});

describe('הקריינות נטו להעתקה', () => {
  it('שורה לכל סצנה, בלי סצנות ריקות', () => {
    const c = { scenes: [plain.scenes[0], sc('x', 'other', ' — ', 2), sc('y', 'other', '', 2), plain.scenes[1]] } as ScriptContent;
    expect(narrationText(c)).toBe('הנה הפתרון.\nמתקשרים היום.');
    expect(narrationText({ scenes: [] })).toBe('');
  });
  it('הוקים לבחירה: כל חלופה בפסקה משלה, בלי "הוק N לבחירה"', () => {
    expect(narrationText(base)).toBe('קמים מוקדם.\n\nחוזרים מאוחר.\n\nהנה הפתרון.\nמתקשרים היום.');
  });
});
