import type { Config } from './config.js';
import type { DB } from './db/db.js';
import type { Providers } from './providers/registry.js';

/** הקשר משותף שעובר לכל שכבות השרת — מאפשר הזרקת תלויות בבדיקות. */
export interface Ctx {
  db: DB;
  config: Config;
  providers: Providers;
  /** ניתן לדרוס בבדיקות */
  now: () => Date;
  /** הפעולה נעשית ע"י הטייס האוטומטי (לא ע"י אוהד) — הערות שלו לא נרשמות כטעם של הבעלים */
  auto?: boolean;
  /** מזהה הרצת הטייס שבשמה נעשית הפעולה (לייחוס הוצאות ומשימות) */
  autoRun?: string;
}

/** השם שמופיע ביומן ובאישורים כשהטייס האוטומטי פועל */
export const AUTOPILOT_ACTOR = 'טייס אוטומטי';

/** אותו הקשר, אבל הפעולות נרשמות על שם הטייס ולא על שם הבעלים */
export const autoCtx = (ctx: Ctx, runId?: string): Ctx => ({ ...ctx, auto: true, autoRun: runId, config: { ...ctx.config, ownerName: AUTOPILOT_ACTOR } });

/** שגיאה עסקית: פעולה לא מותרת במצב הנוכחי (נקודת אישור, סטטוס וכד'). */
export class GateError extends Error {
  constructor(
    message: string,
    readonly statusCode = 409,
    /** שדות נוספים שנשלחים ללקוח יחד עם השגיאה */
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'GateError';
  }
}

export class NotFoundError extends GateError {
  constructor(what: string) {
    super(`${what} לא נמצא`, 404);
    this.name = 'NotFoundError';
  }
}
