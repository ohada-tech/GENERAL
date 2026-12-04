/** שעות שקט (00:00–08:00 בישראל) וחישוב מועדים שמדלגים עליהן. */

const QUIET_END_HOUR = 8;
const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

/** שניות מאז חצות בישראל */
function secondsOfDay(t: number): number {
  const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return Number(p.hour) * 3600 + Number(p.minute) * 60 + Number(p.second);
}

export const isQuiet = (t: number): boolean => secondsOfDay(t) < QUIET_END_HOUR * 3600;

/** אם עכשיו שעות שקט — 08:00; אחרת עכשיו */
export function wakeTime(t: number): number {
  const s = secondsOfDay(t);
  return s < QUIET_END_HOUR * 3600 ? t + (QUIET_END_HOUR * 3600 - s) * 1000 : t;
}

/** מועד אחרי X דקות; בשעות שקט הזמן לא רץ (שאלה של הלילה מחכה לבוקר) */
export function deadlineAfter(now: number, minutes: number, quiet: boolean): number {
  if (!quiet) return now + minutes * 60_000;
  let t = wakeTime(now);
  let left = minutes * 60_000;
  for (let i = 0; i < 10; i++) {
    const untilMidnight = (86_400 - secondsOfDay(t)) * 1000;
    if (left <= untilMidnight) return t + left;
    left -= untilMidnight;
    t = wakeTime(t + untilMidnight);
  }
  return t + left;
}
