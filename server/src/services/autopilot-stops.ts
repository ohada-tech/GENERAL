/**
 * תחנות הסטודיו ומצב הצל שלהן. לכל תחנה: כמה מ-20 התשובות האחרונות של הבעלים (בכל הפרויקטים) הסכימו עם ההמלצה.
 * 18 מתוך 20 ומעלה = הצעה בלבד. התחנה יורדת מברירת המחדל של הסטודיו רק כשהבעלים לוחץ, ואף פעם לא לבד.
 * הסרטון הסופי לא יורד אף פעם.
 */
import { AUTOPILOT_STOPS, REMOVABLE_STOPS, SHADOW_AGREE, SHADOW_WINDOW, type AutopilotStop, type StopAgreement } from '@apos/shared';
import { GateError, type Ctx } from '../context.js';
import { json, parse } from '../db/db.js';

const KEY = 'autopilot_stops_off';

/** התחנות שהבעלים הוריד מברירת המחדל של הסטודיו (חלות על כל רמות האמון) */
export function stopsOff(ctx: Ctx): AutopilotStop[] {
  const raw = (ctx.db.prepare('SELECT value FROM meta WHERE key = ?').get(KEY) as { value: string } | undefined)?.value ?? '';
  const list = parse<unknown>(raw, []);
  return Array.isArray(list) ? REMOVABLE_STOPS.filter((s) => list.includes(s)) : [];
}

function saveOff(ctx: Ctx, list: AutopilotStop[]) {
  ctx.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(KEY, json(list));
}

interface Row {
  stop: string;
  agreed: number;
}

/**
 * מצב צל לכל תחנה שאפשר להוריד: 20 התשובות האחרונות של הבעלים עצמו לשאלות התחנה (type=gate עם התחנה שנרשמה).
 * לא נספרים: שאלות תקלה, תשלום, אישור לקוח ומידע באותו שלב, תשובות של סשן עם הטוקן, "עבר הזמן" ושאלות בלי המלצה.
 */
export function stopAgreement(ctx: Ctx): StopAgreement[] {
  const off = stopsOff(ctx);
  const rows = ctx.db
    .prepare(
      `SELECT stop, agreed FROM autopilot_decisions
       WHERE answered_at IS NOT NULL AND agreed IS NOT NULL AND by_whom = 'owner' AND type = 'gate' AND stop IS NOT NULL
       ORDER BY answered_at DESC, rowid DESC`,
    )
    .all() as unknown as Row[];
  return REMOVABLE_STOPS.map((stop) => {
    const tail = rows.filter((r) => r.stop === stop).slice(0, SHADOW_WINDOW);
    const agreed = tail.filter((r) => r.agreed === 1).length;
    return {
      stop,
      label: AUTOPILOT_STOPS[stop],
      total: tail.length,
      agreed,
      suggest: !off.includes(stop) && tail.length >= SHADOW_WINDOW && agreed >= SHADOW_AGREE,
      off: off.includes(stop),
    };
  });
}

/**
 * מוריד תחנה מברירת המחדל של הסטודיו (off=true) או מחזיר אותה. רק הבעלים מהממשק; להוריד — רק כשמצב הצל מציע את זה.
 * להחזיר תחנה מותר תמיד (זה רק מוסיף עצירה).
 */
export function setStopOff(ctx: Ctx, stop: string, off: boolean, by: 'owner' | 'operator'): StopAgreement[] {
  if (by !== 'owner') throw new GateError('את התחנות של הסטודיו משנה רק הבעלים, מהמסך של הטייס', 403, { code: 'owner_only' });
  const s = REMOVABLE_STOPS.find((x) => x === stop);
  if (!s) throw new GateError('אי אפשר להוריד את התחנה הזאת', 400, { code: 'stop' });
  const cur = stopsOff(ctx);
  if (off) {
    if (cur.includes(s)) return stopAgreement(ctx);
    const a = stopAgreement(ctx).find((x) => x.stop === s)!;
    if (!a.suggest) throw new GateError(`עוד אין מספיק הסכמה בתחנה הזאת (${a.agreed} מתוך ${SHADOW_WINDOW}, צריך ${SHADOW_AGREE})`, 409, { code: 'not_enough' });
    saveOff(ctx, [...cur, s]);
  } else saveOff(ctx, cur.filter((x) => x !== s));
  return stopAgreement(ctx);
}
