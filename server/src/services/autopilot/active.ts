/** הרצת טייס פעילה — קובץ קטן ונפרד בלי תלויות, כדי שכל שכבה (גם הכללים) תוכל לשאול בלי מעגל ייבוא */
import { autopilotPolicySchema, type AutopilotPolicy } from '@apos/shared';
import type { Ctx } from '../../context.js';
import { parse } from '../../db/db.js';

/** פרויקט שהטייס אחראי עליו עכשיו (גם כשהוא מחכה או מושהה): אוטומציות אחרות לא מתקדמות במקביל */
export function autopilotActive(ctx: Ctx, projectId: string): boolean {
  return !!ctx.db.prepare("SELECT 1 FROM autopilot_runs WHERE project_id = ? AND status IN ('running','waiting','paused') LIMIT 1").get(projectId);
}

/** המדיניות של ההרצה הפעילה (null = אין הרצה) */
export function activeRunPolicy(ctx: Ctx, projectId: string): AutopilotPolicy | null {
  const r = ctx.db.prepare("SELECT policy FROM autopilot_runs WHERE project_id = ? AND status IN ('running','waiting','paused') LIMIT 1").get(projectId) as { policy: string } | undefined;
  if (!r) return null;
  const p = autopilotPolicySchema.safeParse(parse<unknown>(r.policy, {}));
  return p.success ? p.data : null;
}
