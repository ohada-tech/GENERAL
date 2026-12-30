import { resumeStage, STAGE_KEYS, stageHome, type ActionItem, type DashboardData, type ProjectState, type ProjectSummary } from '@apos/shared';

/** מה באמת מחכה לאוהד: נגזר ממצב הפרויקטים, במקום אחד לדשבורד, לתור ההחלטות ולמונה בסרגל */
export type Decision = ActionItem & { project: ProjectSummary };

export const isDone = (p: ProjectSummary) =>
  p.state.overallStatus === 'completed' || p.state.stages.find((s) => s.key === 'delivery')?.status === 'completed';

/** פעולה משלב שהפרויקט כבר עבר (למשל אישור תסריט ישן כשההנפשה כבר רצה): לא דחופה, מוצגת בנפרד */
const passed = (st: ProjectState, a: ActionItem) => STAGE_KEYS.indexOf(stageHome(a.stage)) < STAGE_KEYS.indexOf(resumeStage(st.stages));
export const isStale = (p: ProjectSummary, a: ActionItem) => passed(p.state, a);

/** הפעולה הבאה: קודם מה שפתוח בשלב שהפרויקט באמת נמצא בו */
export const nextOf = (st: ProjectState): ActionItem | null => st.myActions.find((a) => !passed(st, a)) ?? st.nextAction;

export function decisionsOf(projects: ProjectSummary[]): { now: Decision[]; old: Decision[] } {
  const now: Decision[] = [];
  const old: Decision[] = [];
  for (const p of projects) {
    if (isDone(p)) continue;
    for (const a of p.state.myActions) {
      if (a.kind === 'task' && stageHome(a.stage) !== p.state.currentStage) continue;
      (isStale(p, a) ? old : now).push({ ...a, project: p });
    }
  }
  return { now, old };
}

/** תור ההחלטות: פרויקט אחד לכל שורה, עם כל מה שמחכה בו */
export function decisionGroups(data: DashboardData | null | undefined) {
  const map = new Map<string, { project: ProjectSummary; actions: Decision[] }>();
  for (const d of decisionsOf(data?.projects ?? []).now) {
    if (d.kind === 'task') continue;
    const g = map.get(d.project.id) ?? { project: d.project, actions: [] };
    g.actions.push(d);
    map.set(d.project.id, g);
  }
  return [...map.values()];
}
