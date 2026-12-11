/**
 * "מחכה לך": סשן של Claude (או כל כלי אחר) נעצר ומחכה לתשובה / פעולה של אוהד.
 * נרשם בפעמון ובהיסטוריה של הפרויקט, וקופץ מיד כהתראת Push — כדי שפרויקט לא ייתקע שעה בלי שאוהד יודע.
 */
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { getProject, listProjects } from '../db/repo.js';
import { emit } from '../workflow/events.js';
import { notify } from './notifications.js';
import { assertReadableText } from './text-guard.js';

/**
 * נושא של הודעה: מה שלפני הנקודתיים בפתיחה ("כונן C: …", "Fireberry: …").
 * הודעה חדשה על אותו נושא מאותו שולח מחליפה את הקודמת — גם בלי פרויקט — כדי ש"מחכה לך" לא יתמלא בכפולים.
 */
export function attentionTopic(text: string): string | null {
  // נושאים שחוזרים בניסוחים שונים ("תפנה מקום בכונן C", "כונן C כמעט מלא…") — אותו מצב, ההודעה האחרונה מעודכנת
  const disk = /כונן\s*([a-z])(?![a-z])/i.exec(text);
  if (disk && /מקום|מלא|פנוי|\d\s*(gb|mb)\b/i.test(text)) return `כונן ${disk[1].toLowerCase()}`;
  const m = /^\s*([^:：\n]{2,30})[:：]/.exec(text);
  return m ? m[1].trim().toLowerCase() : null;
}

/**
 * הודעה שהגיעה בלי פרויקט: אם שם הלקוח או הפרויקט מופיע בטקסט ומתאים לפרויקט פעיל אחד בלבד — היא משויכת אליו.
 * כמה התאמות (למשל לקוח עם שני סרטונים) = לא מנחשים.
 */
export function guessProject(ctx: Ctx, text: string): string | null {
  const norm = (s: string) => s.toLowerCase().replace(/["'׳״]/g, '').replace(/\s+/g, ' ').trim();
  const body = ` ${norm(text).replace(/[^\p{L}\p{N}+]+/gu, ' ')} `;
  const hits = listProjects(ctx.db).filter((p) => {
    if (p.deliveredAt) return false;
    const keys = [p.clientName, p.name.split(/ [—–·-] /)[0]].map((k) => norm(k ?? '').replace(/[^\p{L}\p{N}+]+/gu, ' ').trim());
    // גם עם אות יחס צמודה בעברית: "ל-KAMI", "בסופיה"
    return keys.some((k) => k.length >= 4 && (body.includes(` ${k} `) || ['ב', 'ל', 'של', 'מ', 'ה'].some((x) => body.includes(` ${x}${k} `))));
  });
  return hits.length === 1 ? hits[0].id : null;
}

export function needsOwner(ctx: Ctx, input: { projectId?: string; text?: string; by?: string; link?: string }) {
  const text = String(input.text ?? '').trim().slice(0, 500);
  if (!text) throw new GateError('יש לכתוב מה צריך מאוהד', 400);
  assertReadableText(text);
  const by = String(input.by ?? '').trim().slice(0, 40) || 'Claude';
  const guessed = input.projectId ? null : guessProject(ctx, text);
  const p = input.projectId || guessed ? getProject(ctx.db, (input.projectId || guessed)!) : null;
  if (input.projectId && !p) throw new NotFoundError('פרויקט');
  const link = String(input.link ?? '').trim();
  // הודעה חדשה מאותו מקור על אותו פרויקט מחליפה את הקודמת — העבודה התקדמה לשלב הבא
  // (שיוך משוער לא סוגר כלום: כמה סשנים יכולים לחכות על אותו לקוח במקביל)
  if (p && !guessed) resolveAttention(ctx, { projectId: p.id, titlePrefix: `⏳ ${by} מחכה לך` });
  // בלי פרויקט: הודעה על אותו נושא ("כונן C: …") מחליפה את הקודמת
  const topic = attentionTopic(text);
  if (!p && topic) supersedeTopic(ctx, by, topic);
  const e = p ? emit(ctx, { projectId: p.id, type: 'project.progress', actor: by, message: `⏳ מחכה לך: ${text}`, payload: { by, attention: true } }) : null;
  notify(ctx, {
    projectId: p?.id ?? null,
    kind: 'approval_needed',
    title: `⏳ ${by} מחכה לך${p ? ` · ${p.name}` : ''}`,
    body: text,
    // קישור חיצוני (למשל לסשן) רק ב-https; אחרת — הפרויקט
    link: /^https:\/\//.test(link) || link.startsWith('/') ? link : p ? `/projects/${p.id}` : '/',
    dedupeKey: `attention:${e?.id ?? ctx.now().toISOString()}:${text.slice(0, 40)}`,
  });
  return { ok: true, project: p?.name ?? null };
}

/**
 * סוגר הודעות "מחכה לך" שכבר טופלו — כדי שהאזור הדחוף יישאר מסונכרן עם העבודה בפועל.
 * projectId: רק של הפרויקט הזה · match: מילים מתוך ההודעה · titlePrefix: לפי מי ששלח (למשל "⏳ ChatGPT QA") · before: רק ישנות מזה.
 */
export function resolveAttention(ctx: Ctx, f: { projectId?: string | null; match?: string; titlePrefix?: string; before?: string; all?: boolean }) {
  if (!f.all && !f.projectId && !f.match?.trim()) throw new GateError('יש לציין פרויקט או מילים מתוך ההודעה', 400);
  const where = ["dedupe_key LIKE 'attention:%'", 'read_at IS NULL'];
  const args: string[] = [];
  if (f.projectId) {
    where.push('project_id = ?');
    args.push(f.projectId);
  }
  if (f.match?.trim()) {
    where.push('body LIKE ?');
    args.push(`%${f.match.trim()}%`);
  }
  if (f.titlePrefix) {
    where.push('title LIKE ?');
    args.push(`${f.titlePrefix}%`);
  }
  if (f.before) {
    where.push('created_at < ?');
    args.push(f.before);
  }
  const r = ctx.db.prepare(`UPDATE notifications SET read_at = ? WHERE ${where.join(' AND ')}`).run(ctx.now().toISOString(), ...args);
  return { resolved: Number(r.changes) };
}

/** כמה ימים הודעה פתוחה נחשבת רלוונטית: בלי פרויקט — הסשן ששלח אותה כמעט תמיד נגמר */
const OLD_DAYS = { general: 4, project: 10 };

/** סוגר לבד הודעות ישנות, ומודיע בפעמון מה נסגר — שום דבר לא נעלם בשקט */
export function closeOldAttention(ctx: Ctx) {
  const now = ctx.now();
  const before = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();
  const rows = ctx.db
    .prepare(
      `SELECT id, body FROM notifications WHERE dedupe_key LIKE 'attention:%' AND read_at IS NULL
         AND created_at < CASE WHEN project_id IS NULL THEN ? ELSE ? END ORDER BY created_at`,
    )
    .all(before(OLD_DAYS.general), before(OLD_DAYS.project)) as Array<{ id: string; body: string }>;
  if (!rows.length) return 0;
  const upd = ctx.db.prepare('UPDATE notifications SET read_at = ? WHERE id = ?');
  for (const r of rows) upd.run(now.toISOString(), r.id);
  notify(ctx, {
    projectId: null,
    kind: 'info',
    title: `🧹 נסגרו ${rows.length} הודעות "מחכה לך" ישנות`,
    body: rows.map((r) => `• ${r.body.slice(0, 120)}`).join('\n').slice(0, 4000),
    link: '/',
    dedupeKey: `attention-closed:${rows[0].id}`,
  });
  return rows.length;
}

/**
 * "תסריט לא עבר QA — צריך החלטה שלך" נשאר פתוח ימים גם אחרי שאוהד כבר החליט (ספוט קאש: v5 נשלח ללקוח ב-10.12,
 * וההתראה עליו עוד חיכתה). החלטה = אחרי ההתראה, באותו פרויקט: קישור ללקוח לתסריט, אישור או בקשת שינויים על גרסה,
 * או גרסת תסריט חדשה. רק מסמן כטופל, ומודיע בפעמון מה נסגר.
 */
export function closeDecidedQaAlerts(ctx: Ctx) {
  const rows = ctx.db
    .prepare(
      `SELECT n.id, n.body FROM notifications n
        WHERE n.dedupe_key LIKE 'attention:%' AND n.read_at IS NULL AND n.project_id IS NOT NULL AND n.title LIKE '⏳ ChatGPT QA%'
          AND (EXISTS (SELECT 1 FROM share_links s WHERE s.project_id = n.project_id AND s.created_at > n.created_at AND s.revoked_at IS NULL)
            OR EXISTS (SELECT 1 FROM approvals a WHERE a.project_id = n.project_id AND a.subject_type = 'script_version' AND a.created_at > n.created_at)
            OR EXISTS (SELECT 1 FROM script_versions v WHERE v.project_id = n.project_id AND v.created_at > n.created_at AND v.deleted_at IS NULL))
        ORDER BY n.created_at`,
    )
    .all() as Array<{ id: string; body: string }>;
  if (!rows.length) return 0;
  const at = ctx.now().toISOString();
  const upd = ctx.db.prepare('UPDATE notifications SET read_at = ? WHERE id = ?');
  for (const r of rows) upd.run(at, r.id);
  notify(ctx, {
    projectId: null,
    kind: 'info',
    title: `🧹 נסגרו ${rows.length} התראות QA שכבר הוחלט עליהן (נשלח ללקוח, אושר או נכתבה גרסה חדשה)`,
    body: rows.map((r) => `• ${r.body.slice(0, 120)}`).join('\n').slice(0, 4000),
    link: '/',
    dedupeKey: `attention-qa-decided:${rows[0].id}`,
  });
  return rows.length;
}

/** סוגר הודעות פתוחות בלי פרויקט מאותו שולח ועל אותו נושא — נשארת רק החדשה שתיכנס עכשיו */
function supersedeTopic(ctx: Ctx, by: string, topic: string) {
  const rows = ctx.db
    .prepare(`SELECT id, body FROM notifications WHERE dedupe_key LIKE 'attention:%' AND read_at IS NULL AND project_id IS NULL AND title = ?`)
    .all(`⏳ ${by} מחכה לך`) as Array<{ id: string; body: string }>;
  const ids = rows.filter((r) => attentionTopic(r.body) === topic).map((r) => r.id);
  const at = ctx.now().toISOString();
  const upd = ctx.db.prepare('UPDATE notifications SET read_at = ? WHERE id = ?');
  for (const id of ids) upd.run(at, id);
  return ids.length;
}

/**
 * ניקוי "מחכה לך" (בהפעלת השרת): מכפולים על אותו נושא נשארת רק האחרונה,
 * ופרויקט שכבר נמסר לא מחזיק שום הודעה פתוחה. רק מסמן כטופל — לא מוחק.
 */
export function tidyAttention(ctx: Ctx) {
  const at = ctx.now().toISOString();
  const delivered = ctx.db
    .prepare(
      `UPDATE notifications SET read_at = ? WHERE dedupe_key LIKE 'attention:%' AND read_at IS NULL
         AND project_id IN (SELECT id FROM projects WHERE delivered_at IS NOT NULL AND delivered_at > '' AND delivered_at >= notifications.created_at)`,
    )
    .run(at);
  const rows = ctx.db
    .prepare(`SELECT id, title, body FROM notifications WHERE dedupe_key LIKE 'attention:%' AND read_at IS NULL AND project_id IS NULL ORDER BY created_at DESC, rowid DESC`)
    .all() as Array<{ id: string; title: string; body: string }>;
  const seen = new Set<string>();
  const upd = ctx.db.prepare('UPDATE notifications SET read_at = ? WHERE id = ?');
  let dup = 0;
  for (const r of rows) {
    const topic = attentionTopic(r.body);
    if (!topic) continue;
    const key = `${r.title}|${topic}`;
    if (seen.has(key)) {
      upd.run(at, r.id);
      dup++;
    } else seen.add(key);
  }
  return { delivered: Number(delivered.changes), duplicates: dup, qaDecided: closeDecidedQaAlerts(ctx) };
}
