import type { Scene, ScriptContent } from './script.js';

/**
 * כמה הוקים לבחירה באותו תסריט: סצנות פתיחה רצופות שהקריינות שלהן מתחילה בשורת כותרת:
 * "הוק N לבחירה: שם" או "הוק N - שם".
 * הן חלופות זו לזו ולא רצף, ולכן מוצגות כאזור בחירה נפרד ולא כשורות קריינות.
 */
const HOOK_OPTION = /^\s*(?:הוק|Hook)\s+(\d+)\s*(?:לבחירה|option)?\s*[:\-–—][^\S\n]*([^\n]+)\n\s*([\s\S]*)$/i;

export interface HookOption {
  /** האינדקס של הסצנה בתסריט */
  index: number;
  n: number;
  name: string;
  /** הקריינות בלי הכותרת */
  narration: string;
  /** הכותרת כמו שהיא שמורה, כולל הרווח אחריה */
  prefix: string;
  scene: Scene;
}

/** ההוקים לבחירה, או [] כשיש פתיחה אחת רגילה */
export function hookOptions(content: Pick<ScriptContent, 'scenes'>): HookOption[] {
  const out: HookOption[] = [];
  for (const [index, scene] of content.scenes.entries()) {
    const m = scene.narration.match(HOOK_OPTION);
    if (!m) break;
    out.push({ index, n: Number(m[1]), name: m[2].trim(), narration: m[3].trim(), prefix: scene.narration.slice(0, scene.narration.length - m[3].length), scene });
  }
  return out.length >= 2 ? out : [];
}

/** המספר שהלקוח רואה: כל ההוקים הם קטע 1, וההמשך מתחיל ב-2 */
export function sectionNumber(options: HookOption[], index: number): number {
  return options.length ? Math.max(1, index - options.length + 2) : index + 1;
}

/** ההפך: מהמספר שבמסמך לאינדקס הסצנה (קטע 1 כשיש כמה הוקים = לא ידוע איזה מהם) */
export function sectionIndex(options: HookOption[], n: number): number | null {
  if (!options.length) return n - 1;
  return n >= 2 ? n + options.length - 2 : null;
}

/** הקריינות נטו להעתקה: רק המילים שנאמרות, שורה לכל סצנה. כמה הוקים לבחירה = כל חלופה בפסקה משלה, בלי הכותרת שלה */
export function narrationText(content: Pick<ScriptContent, 'scenes'>): string {
  const hooks = hookOptions(content);
  const clean = (list: string[]) => list.map((x) => x.trim()).filter((x) => x && !/^[-–—]$/.test(x));
  const body = clean(content.scenes.slice(hooks.length).map((s) => s.narration)).join('\n');
  return clean([...hooks.map((h) => h.narration), body]).join('\n\n');
}
