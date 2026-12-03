/**
 * סיכום בוקר: פעם ביום (לא בשבת) המערכת עוברת על כל הפרויקטים הפעילים ושולחת התראה אחת לפי סדר עדיפות —
 * מועדים קרובים, אישורים שמחכים לאוהד, לקוחות שלא ענו ומועדים שעברו. חישוב בלבד: בלי AI ובלי עלות.
 */
import type { ProjectSummary } from '@apos/shared';
import type { Ctx } from '../context.js';
import { notify } from './notifications.js';
import { dashboard } from './views.js';

const DAY = 86_400_000;
/** שליחה בין 08:30 ל-12:00 שעון ישראל (אם השרת היה למטה ב-08:30 — נשלח כשיחזור) */
const FROM_MIN = 8 * 60 + 30;
const TO_MIN = 12 * 60;

function israel(now: Date) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute), saturday: p.weekday === 'Sat' };
}

const names = (list: ProjectSummary[], max = 3) => list.slice(0, max).map((p) => p.name).join(', ') + (list.length > max ? ` ועוד ${list.length - max}` : '');
const inDays = (n: number) => (n === 0 ? 'היום' : n === 1 ? 'מחר' : `בעוד ${n} ימים`);

/** שורות הסיכום לפי סדר עדיפות. ריק = אין מה לשלוח */
export function morningLines(ctx: Ctx, date = israel(ctx.now()).date): string[] {
  const now = ctx.now().getTime();
  const active = dashboard(ctx).projects.filter((p) => !p.state.deliveredAt && p.state.pipelineState === 'active' && p.state.overallStatus !== 'completed');
  const due = active
    .filter((p) => /^\d{4}-\d{2}-\d{2}/.test(p.dueDate))
    .map((p) => ({ p, left: Math.round((Date.parse(p.dueDate.slice(0, 10)) - Date.parse(date)) / DAY) }))
    .sort((a, b) => a.left - b.left);
  const lines = due.filter((x) => x.left >= 0 && x.left <= 3).map((x) => `🗓️ ${x.p.name}: המועד ${inDays(x.left)}`);

  const approvals = active.filter((p) => p.state.nextAction?.kind === 'approval');
  if (approvals.length) lines.push(`✅ מחכים לאישור שלך (${approvals.length}): ${names(approvals)}`);

  const silent = active.filter((p) => {
    const s = p.lastShare;
    if (!s) return false;
    const script = p.state.stages.find((x) => x.key === 'script');
    if (!script?.milestones?.some((m) => m.label === 'אישור לקוח' && !m.done)) return false;
    const since = Math.max(Date.parse(s.viewedAt ?? s.sentAt), Date.parse(p.contact?.nudgedAt ?? '') || 0);
    return now - since >= 2 * DAY;
  });
  if (silent.length) lines.push(`💬 לקוח קיבל תסריט ולא ענה: ${names(silent)}`);

  const late = due.filter((x) => x.left < 0).map((x) => x.p);
  if (late.length) lines.push(`⏰ עבר המועד (${late.length}): ${names(late)}`);
  return lines;
}

export function sendMorningBrief(ctx: Ctx): boolean {
  const t = israel(ctx.now());
  if (t.saturday || t.minutes < FROM_MIN || t.minutes >= TO_MIN) return false;
  const dedupeKey = `morning:${t.date}`;
  if (ctx.db.prepare('SELECT 1 FROM notifications WHERE dedupe_key = ?').get(dedupeKey)) return false;
  const lines = morningLines(ctx, t.date);
  if (!lines.length) return false;
  return notify(ctx, { projectId: null, kind: 'approval_needed', title: '☀️ סיכום הבוקר', body: lines.join('\n'), link: '/', dedupeKey });
}
