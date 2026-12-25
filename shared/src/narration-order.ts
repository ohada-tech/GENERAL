import { hookOptions } from './script-hooks.js';
import { countWords, type Scene, type ScriptContent } from './script.js';

/**
 * סידור הקריינות במשפטים (אוהד 24.12: "תחלק לי את הקריינות למשפטים ושאני אוכל לשנות סדר בגרירה")
 * ופיצול סצנות עמוסות (23.12: "שלא יהיה עומס בקטע אחד"). המילים עצמן לא משתנות אף פעם — רק הסדר והחלוקה.
 */
export interface NarrationUnit {
  /** יציב בתוך אותו תוכן: "<אינדקס סצנה>.<מספר משפט>" */
  key: string;
  scene: number;
  text: string;
  /** מה שהפריד מהמשפט הבא באותה סצנה (רווח / ירידת שורה) */
  sep: string;
  /** הוקים לבחירה הם חלופות ולא רצף — לא זזים ולא מתפצלים */
  locked: boolean;
}

/** סוף משפט: סימן סיום (ואחריו אולי מירכאות) לפני רווח, או ירידת שורה */
const BREAK = /(?<=[.!?…]["'״׳”’)]*)\s+|\s*\n\s*/g;

function sentences(text: string): Array<{ text: string; sep: string }> {
  const t = text.trim();
  if (!t) return [];
  const out: Array<{ text: string; sep: string }> = [];
  let from = 0;
  for (const m of t.matchAll(BREAK)) {
    out.push({ text: t.slice(from, m.index), sep: m[0] });
    from = m.index + m[0].length;
  }
  out.push({ text: t.slice(from), sep: '' });
  return out;
}

export function narrationUnits(content: Pick<ScriptContent, 'scenes'>): NarrationUnit[] {
  const hooks = hookOptions(content).length;
  return content.scenes.flatMap((s, scene): NarrationUnit[] => {
    if (scene < hooks) return [{ key: `${scene}.0`, scene, text: s.narration, sep: '', locked: true }];
    return sentences(s.narration).map((u, k) => ({ key: `${scene}.${k}`, scene, ...u, locked: false }));
  });
}

const joinUnits = (list: NarrationUnit[]) =>
  list.map((u, i) => (i === list.length - 1 ? u.text : u.text + (u.sep || (list.some((x) => x.sep.includes('\n')) ? '\n' : ' ')))).join('');

const roundHalf = (n: number) => Math.round(n * 2) / 2;

/**
 * מעביר משפט אחד למקום `to` ברשימת המשפטים (האינדקס אחרי ההוצאה שלו).
 * משפט שהוא כל הקריינות של הסצנה לוקח איתו את הסצנה כולה (ויזואל, טקסט, הערות).
 * משפט מתוך סצנה עם כמה משפטים נכנס לסצנה של המשפט שלפניו (בתוך הסצנה שלו הוא רק מחליף מקום). שום סצנה ושום מילה לא נעלמות.
 */
export function moveNarration(content: ScriptContent, key: string, to: number, wps: number): ScriptContent {
  const units = narrationUnits(content);
  const from = units.findIndex((u) => u.key === key);
  if (from < 0 || units[from].locked) return content;
  const unit = units[from];
  const rest = units.filter((_, i) => i !== from);
  const at = Math.max(rest.filter((u) => u.locked).length, Math.min(rest.length, to));
  if (at === from) return content;
  const prev = rest[at - 1];
  const next = rest[at];
  const scenes = content.scenes;
  const alone = !rest.some((u) => u.scene === unit.scene);
  // בתוך סצנה אחרת (שני הצדדים שלה) — המשפט מצטרף אליה, גם אם היה לבד בסצנה שלו
  const inside = !!prev && !!next && prev.scene === next.scene && prev.scene !== unit.scene;

  if (alone && !inside) {
    const order = scenes.map((_, i) => i).filter((i) => i !== unit.scene);
    const pos = next ? order.indexOf(next.scene) : order.indexOf(prev.scene) + 1;
    order.splice(pos, 0, unit.scene);
    return { ...content, scenes: order.map((i) => scenes[i]) };
  }
  // החלפת סדר בתוך אותה סצנה נשארת בה. אין לפניו משפט רגיל (ראש הקריינות או אחרי ההוקים) — מצטרף למשפט שאחריו
  const target = next?.scene === unit.scene || !prev || prev.locked ? next.scene : prev.scene;
  const moved = [...rest.slice(0, at), { ...unit, scene: target, sep: '' }, ...rest.slice(at)];
  const sec = countWords(unit.text) / wps;
  return {
    ...content,
    scenes: scenes.map((s, i): Scene => {
      if (i !== target && i !== unit.scene) return s;
      const narration = joinUnits(moved.filter((u) => u.scene === i));
      if (target === unit.scene) return { ...s, narration };
      // הזמן של המשפט עובר איתו
      const est = s.estDurationSec ? Math.max(1, roundHalf(s.estDurationSec + (i === target ? sec : -sec))) : s.estDurationSec;
      return { ...s, narration, estDurationSec: est };
    }),
  };
}

/** מעל זה הסצנה עמוסה ללקוח: בגרסה שאוהד החזיר היו 27–31 מילים בסצנה, ובתסריטים שאישר כמעט תמיד עד 20 */
export const MAX_SCENE_WORDS = 20;

/** אינדקסים של סצנות עמוסות שאפשר לפצל בלי לגעת במילים (יותר ממשפט אחד) */
export function denseScenes(content: Pick<ScriptContent, 'scenes'>): number[] {
  const units = narrationUnits(content);
  return content.scenes.flatMap((s, i) => {
    const mine = units.filter((u) => u.scene === i && !u.locked);
    return mine.length > 1 && countWords(s.narration) > MAX_SCENE_WORDS ? [i] : [];
  });
}

/** מחלק משפטים רצופים ל-parts קבוצות כמה שיותר שוות (לפי הקבוצה הכבדה ביותר) */
function balance(words: number[], parts: number): number[][] {
  let best: { max: number; cut: number[][] } | null = null;
  const go = (from: number, left: number, acc: number[][]) => {
    if (left === 1) {
      const cut = [...acc, words.slice(from).map((_, k) => from + k)];
      const max = Math.max(...cut.map((g) => g.reduce((a, i) => a + words[i], 0)));
      if (!best || max < best.max) best = { max, cut };
      return;
    }
    for (let end = from + 1; end <= words.length - left + 1; end++) go(end, left - 1, [...acc, words.slice(from, end).map((_, k) => from + k)]);
  };
  go(0, parts, []);
  return best!.cut;
}

/**
 * מפצל כל סצנה עמוסה לסצנות קצרות בגבולות של משפטים. הזמן מתחלק לפי המילים.
 * הוויזואל והטקסט על המסך נשארים בחלק הראשון; בחלקים הבאים כתוב "המשך" ומה המשך, כדי שלא ייווצר אותו שוט פעמיים.
 */
export function splitDenseScenes(content: ScriptContent, newId: () => string, continued: (visual: string) => string): ScriptContent {
  const dense = new Set(denseScenes(content));
  if (!dense.size) return content;
  const units = narrationUnits(content);
  const scenes: Scene[] = [];
  content.scenes.forEach((s, i) => {
    if (!dense.has(i)) return void scenes.push(s);
    const mine = units.filter((u) => u.scene === i);
    const words = mine.map((u) => countWords(u.text));
    const total = words.reduce((a, b) => a + b, 0);
    const parts = Math.min(4, mine.length, Math.ceil(total / MAX_SCENE_WORDS));
    let left = s.estDurationSec;
    balance(words, parts).forEach((group, k) => {
      const share = k === parts - 1 ? left : Math.min(left, roundHalf((s.estDurationSec * group.reduce((a, j) => a + words[j], 0)) / total));
      left = Math.round((left - share) * 10) / 10;
      const narration = joinUnits(group.map((j) => mine[j]));
      scenes.push(
        k === 0
          ? { ...s, narration, estDurationSec: share }
          : { ...s, id: newId(), narration, estDurationSec: share, onScreenText: '', visualAction: s.visualAction && continued(s.visualAction), notes: '' },
      );
    });
  });
  return { ...content, scenes };
}
