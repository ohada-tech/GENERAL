/**
 * עריכות ידניות של הלקוח בתסריט (מהקישור או מ-Word) שאפשר לקלוט כמו שהן, מילה במילה, בלי שמודל ינסח מחדש.
 */
export interface EditLike {
  kind: string;
  text: string;
  scenes: number[];
  include: boolean;
  field?: string;
  value?: string;
  myNote?: string;
}

/** null = אפשר לקלוט כמו שזה; אחרת הסיבה (להצגה) */
export function whyNotAdoptable(items: EditLike[]): string | null {
  const chosen = items.filter((it) => it.include && it.text.trim());
  if (!chosen.length) return 'לא נבחרה אף עריכה';
  if (chosen.some((it) => it.kind !== 'edit' || !it.field || it.scenes.length !== 1)) return 'יש גם הערות חופשיות, והן דורשות תיקון של התסריט';
  if (chosen.some((it) => it.myNote?.trim())) return 'כתבת החלטה על אחת העריכות, והיא דורשת תיקון של התסריט';
  // אוהד שינה את הטקסט של העריכה — הנוסח כבר לא של הלקוח
  if (chosen.some((it) => it.value && !it.text.includes(`"${it.value}"`))) return 'שינית את הטקסט של אחת העריכות';
  const keys = chosen.map((it) => `${it.scenes[0]}|${it.field}`);
  if (new Set(keys).size !== keys.length) return 'יש שתי עריכות שונות לאותו משפט. השאר רק אחת מסומנת';
  return null;
}
