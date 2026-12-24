/**
 * הפרויקט מתקדם בסשנים של Claude, והמערכת נשארת מאחור ("מחכה לאישור תסריט" כשהסרטון כבר נשלח ללקוח).
 * כאן קוראים את עדכוני ההתקדמות של הסשנים ומציעים את השלב האמיתי. שום דבר לא משתנה בלי לחיצה של אוהד.
 */
import { STAGE_KEYS, resumeStage, type Project, type ProjectState, type StageHint, type StageKey } from '@apos/shared';
import type { Ctx } from '../context.js';
import { parse } from '../db/db.js';

/** מהשלב המאוחר למוקדם: משפט אחד יכול להזכיר כמה שלבים, והמתקדם קובע */
const SIGNS: Array<[StageKey, RegExp]> = [
  ['delivery', /(סרטון|סרטונים|גרסה \d+)[^,.:]{0,40}נשלחו? (גם )?(ללקוח|לקבוצת)|(הסרטון|הגרסה|הקובץ).{0,60}(הוחלף|הועלה|עלה).{0,30}(בדרייב|לדרייב|ב-Drive|בתיקיית הלקוח|בתיקיית המסירה)/],
  ['editing', /גרסה \d+ (הסופית |המלאה |המתוקנת )?(מוכנה|בחדר התיקונים|רונדרה)|(סרטון|טיוטת|גרסת).{0,40}(רונדר|רונדרה)\b|הסרטון.{0,40}בחדר התיקונים|(עבר|עברו) (לעריכה|להנפשה ולעריכה)/],
  ['animation', /ההנפשה (התחילה|רצה)|(עבר|עברו) להנפשה|הנפשת .{0,30}(הסתיימה|מוכנה)|(הונפשו|הקליפים מוכנים)/],
  ['storyboard', /(סטורי ?בורד).{0,40}(עלה|עודכן|נבנה|נסגר|מוכן)|(עלה|נבנה|עודכן).{0,20}סטורי ?בורד|פריימים.{0,60}לסטורי ?בורד/],
];
const DAYS = 21;

export function stageOfUpdate(text: string): StageKey | null {
  // "מחכה לך" הוא בקשה, לא משהו שקרה
  if (/^\s*[⏳▶🔁]/u.test(text)) return null;
  return SIGNS.find(([, re]) => re.test(text))?.[0] ?? null;
}

const metaKey = (projectId: string) => `stage_hint_no:${projectId}`;
const at = (k: StageKey) => STAGE_KEYS.indexOf(k);

export function stageHint(ctx: Ctx, p: Project, state: ProjectState): StageHint | null {
  if (p.deliveredAt || p.pipelineState === 'stopped' || state.overallStatus === 'completed') return null;
  const now = resumeStage(state.stages);
  const since = new Date(ctx.now().getTime() - DAYS * 24 * 3600_000).toISOString();
  const rows = ctx.db
    .prepare("SELECT message, payload, created_at FROM events WHERE project_id = ? AND type = 'project.progress' AND created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT 60")
    .all(p.id, since) as Array<{ message: string; payload: string; created_at: string }>;
  for (const r of rows) {
    // רק עדכון שסשן או אוהד כתבו. שורות של המערכת עצמה (משימות, סבבים) לא נחשבות ראיה
    const pay = parse<Record<string, unknown>>(r.payload, {});
    if (!pay.by || Object.keys(pay).length > 1) continue;
    const stage = stageOfUpdate(r.message);
    if (!stage) continue;
    // העדכון האחרון שאומר משהו על השלב הוא הקובע
    if (at(stage) <= at(now)) return null;
    const no = ctx.db.prepare('SELECT value FROM meta WHERE key = ?').get(metaKey(p.id)) as { value: string } | undefined;
    if (no && no.value === stage) return null;
    return { stage, from: now, text: r.message.slice(0, 300), at: r.created_at };
  }
  return null;
}

/** "לא נכון": אותו שלב לא יוצע שוב בפרויקט הזה */
export function dismissStageHint(ctx: Ctx, projectId: string, stage: string) {
  ctx.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(metaKey(projectId), String(stage).slice(0, 40));
  return { ok: true };
}
