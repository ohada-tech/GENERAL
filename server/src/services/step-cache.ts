/**
 * המשך מאותה נקודה בניסיון חוזר (אוהד 13.12: "לייצב את הגשר").
 * משימה ארוכה (כתיבת תסריט = 6–14 שיחות רצופות עם ChatGPT) שנפלה באמצע — הניסיון הבא שלה לא מתחיל מאפס:
 * כל תשובה שכבר התקבלה במשימה הזו נשמרת, ובניסיון החוזר אותה בקשה בדיוק מקבלת אותה תשובה מיד.
 * המטמון שייך למשימה אחת בלבד (job_id): "כתוב שוב" יוצר משימה חדשה, ולכן תמיד מקבל תשובה חדשה.
 * נמחק כשהמשימה מצליחה; ומשימה שנמחקה מוחקת אותו (ON DELETE CASCADE).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { DB } from '../db/db.js';

interface JobScope {
  jobId: string;
  db: DB;
}

const scope = new AsyncLocalStorage<JobScope>();

/** מריץ את המטפל של משימה בתוך הקשר שבו שלבים שהסתיימו נשמרים */
export function runInJob<T>(db: DB, jobId: string, fn: () => Promise<T>): Promise<T> {
  return scope.run({ jobId, db }, fn);
}

export function stepKey(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** תשובה שכבר התקבלה בניסיון קודם של אותה משימה — או חישוב ושמירה. מחוץ למשימה: חישוב רגיל */
export async function cachedStep<T>(parts: unknown[], compute: () => Promise<T>): Promise<T> {
  const s = scope.getStore();
  if (!s) return compute();
  const key = stepKey(parts);
  try {
    const row = s.db.prepare('SELECT value FROM job_step_cache WHERE job_id = ? AND key = ?').get(s.jobId, key) as { value: string } | undefined;
    if (row) return JSON.parse(row.value) as T;
  } catch {
    /* מטמון לא זמין — ממשיכים לחשב */
  }
  const value = await compute();
  try {
    s.db
      .prepare('INSERT INTO job_step_cache (job_id, key, value, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(job_id, key) DO UPDATE SET value = excluded.value')
      .run(s.jobId, key, JSON.stringify(value), new Date().toISOString());
  } catch {
    /* המשימה נמחקה בינתיים / אין טבלה — לא מפילים את הריצה */
  }
  return value;
}

/** כמה שלבים שמורים יש למשימה (לבדיקות ולתצוגה) */
export function cachedSteps(db: DB, jobId: string): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM job_step_cache WHERE job_id = ?').get(jobId) as { n: number }).n;
}

export function clearJobSteps(db: DB, jobId: string) {
  db.prepare('DELETE FROM job_step_cache WHERE job_id = ?').run(jobId);
}
