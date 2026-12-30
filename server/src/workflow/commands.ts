import { resolveAttention } from '../services/attention.js';
import { closeOpenRevision } from '../services/revisions.js';
/**
 * פקודות (Commands): כל פעולה של המשתמש עוברת כאן.
 * כל פקודה בודקת את נקודות האישור (Gates) לפני שהיא משנה מצב, ורושמת Event.
 */
import {
  BRIEF_FIELD_LABELS,
  briefSchema,
  detectPlatform,
  isBlankShot,
  projectSettingsSchema,
  referenceInputSchema,
  referencePatchSchema,
  scriptContentSchema,
  shotFieldsSchema,
  shotPatchSchema,
  STAGE_KEYS,
  validateBrief,
  versionLabel,
  defaultDueDate,
  type Brief,
  type ProjectSettings,
  type StageKey,
} from '@apos/shared';
import { z } from 'zod';
import { clientScope, recordFeedback } from '../services/learning.js';
import { renameDnaClient } from '../services/dna-store.js';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { json, tx, uid } from '../db/db.js';
import {
  currentStoryboard,
  getJob,
  getProject,
  getRef,
  getScript,
  getShot,
  getStoryboard,
  listMedia,
  listScripts,
  nextScriptVersion,
  listAllShots,
  listGates,
  listShots,
  STORYBOARD_CONTAINER_SOURCE,
} from '../db/repo.js';
import { emit } from './events.js';
import { enqueueJob } from './queue.js';
import { adoptBoardImages, approveStage, boardCarriesNarration, frameSignature, handledRevisionShots, latestMedia, outdatedFrameShots, stalePreviewShots, type ProductionStage } from './production.js';
import { regenerateFixedShots } from '../services/actions.js';
import { pendingImageShots } from '../services/agent-tasks.js';

const ts = (ctx: Ctx) => ctx.now().toISOString();
const owner = (ctx: Ctx) => ctx.config.ownerName;

function mustProject(ctx: Ctx, id: string) {
  const p = getProject(ctx.db, id);
  if (!p) throw new NotFoundError('פרויקט');
  return p;
}

function recordApproval(
  ctx: Ctx,
  a: { projectId: string; subjectType: string; subjectId: string; kind: string; decision: string; by: string; note: string },
) {
  ctx.db
    .prepare(
      'INSERT INTO approvals (id, project_id, subject_type, subject_id, kind, decision, by, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(uid(), a.projectId, a.subjectType, a.subjectId, a.kind, a.decision, a.by, a.note, ts(ctx));
}

/* ---------------- Project ---------------- */

export function createProject(ctx: Ctx, input: { name: string; clientName: string; settings?: Partial<ProjectSettings> }) {
  const name = input.name?.trim();
  if (!name) throw new GateError('שם פרויקט הוא שדה חובה', 400);
  return tx(ctx.db, () => {
    const id = uid();
    const t = ts(ctx);
    // בלי KIE מחובר — פרויקט חדש מייצר בהיגספילד (Claude באנלימיטד / קרדיטים)
    const settings = projectSettingsSchema.parse({
      ...(ctx.providers.media?.isConfigured?.() ? {} : { generator: 'higgsfield' }),
      ...(input.settings ?? {}),
    });
    ctx.db
      .prepare(
        'INSERT INTO projects (id, name, client_name, brief, settings, pipeline_state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      // תאריך יעד ברירת מחדל: 7 ימי עסקים מכניסת הפרויקט (מסומן כמילוי אוטומטי, אפשר לשנות)
      .run(id, name, input.clientName?.trim() ?? '', json(briefSchema.parse({ dueDate: defaultDueDate(t), aiFilled: ['dueDate'] })), json(settings), 'active', t, t);
    emit(ctx, { projectId: id, type: 'project.created', actor: owner(ctx), message: `נפתח פרויקט "${name}"` });
    return getProject(ctx.db, id)!;
  });
}

export function updateProject(
  ctx: Ctx,
  id: string,
  input: { name?: string; clientName?: string; settings?: Partial<ProjectSettings> },
) {
  const p = mustProject(ctx, id);
  return tx(ctx.db, () => {
    const settings = projectSettingsSchema.parse({ ...p.settings, ...(input.settings ?? {}) });
    const name = input.name?.trim() || p.name;
    const clientName = input.clientName !== undefined ? input.clientName.trim() : p.clientName;
    ctx.db
      .prepare('UPDATE projects SET name = ?, client_name = ?, settings = ? WHERE id = ?')
      .run(name, clientName, json(settings), id);
    // שינוי שם לקוח: הכללים וההערות שנלמדו על הלקוח עוברים לשם החדש (כשאין עוד פרויקט עם השם הישן)
    if (p.clientName.trim() && clientName && clientName !== p.clientName.trim()) {
      const others = ctx.db.prepare('SELECT 1 FROM projects WHERE client_name = ? AND id != ? LIMIT 1').get(p.clientName, id);
      if (!others) {
        ctx.db.prepare('UPDATE lessons SET scope = ? WHERE scope = ?').run(clientScope(clientName), clientScope(p.clientName));
        ctx.db.prepare('UPDATE feedback SET client = ? WHERE client = ?').run(clientName, p.clientName);
        renameDnaClient(ctx, p.clientName, clientName);
      }
    }
    const changed = Object.keys(input.settings ?? {});
    emit(ctx, {
      projectId: id,
      type: 'project.updated',
      actor: owner(ctx),
      message: changed.length ? `עודכנו הגדרות הפרויקט (${changed.join(', ')})` : 'עודכנו פרטי הפרויקט',
      payload: { settings: input.settings ?? null },
    });
    return getProject(ctx.db, id)!;
  });
}

export function setPipelineState(ctx: Ctx, id: string, action: 'pause' | 'resume' | 'stop') {
  const p = mustProject(ctx, id);
  const next = action === 'pause' ? 'paused' : action === 'stop' ? 'stopped' : 'active';
  if (p.pipelineState === next) return p;
  return tx(ctx.db, () => {
    ctx.db.prepare('UPDATE projects SET pipeline_state = ? WHERE id = ?').run(next, id);
    let cancelled = 0;
    if (action === 'stop') {
      const res = ctx.db
        .prepare(
          "UPDATE jobs SET status = 'cancelled', finished_at = ?, last_error = 'Pipeline נעצר' WHERE project_id = ? AND status IN ('queued','running')",
        )
        .run(ts(ctx), id);
      cancelled = Number(res.changes);
      // גם מה שמחכה לעובדים במחשב או רץ בהם: בלי זה "עצור" לא היה עוצר הוצאת קרדיטים
      for (const t of ['hf_runs', 'agent_tasks', 'edit_runs'])
        cancelled += Number(ctx.db.prepare(`UPDATE ${t} SET status = 'cancelled', finished_at = ? WHERE project_id = ? AND status IN ('queued','running')`).run(ts(ctx), id).changes);
    }
    const label = { pause: 'הושהה', resume: 'הופעל מחדש', stop: 'נעצר' }[action];
    emit(ctx, {
      projectId: id,
      type: `pipeline.${action}`,
      actor: owner(ctx),
      message: `ה-Pipeline ${label}${cancelled ? ` (${cancelled} משימות בוטלו)` : ''}`,
    });
    return getProject(ctx.db, id)!;
  });
}

/* ---------------- Brief ---------------- */

/**
 * base = הערכים שהטופס ראה לפני העריכה. שדה שהשתנה בשרת מאז (למשל במילוי אוטומטי)
 * ושהשמירה הייתה דורסת בערך אחר — 409 עם האפיון העדכני, במקום למחוק בשקט.
 */
export function updateBrief(ctx: Ctx, id: string, patch: Partial<Brief>, opts: { by?: string; note?: string; base?: Partial<Brief> } = {}) {
  const p = mustProject(ctx, id);
  if (opts.base) {
    const cur = p.brief as Record<string, unknown>;
    const base = briefSchema.parse({ ...p.brief, ...opts.base }) as Record<string, unknown>;
    const next = briefSchema.parse({ ...p.brief, ...patch }) as Record<string, unknown>;
    const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const conflicts = Object.keys(patch).filter((k) => k in opts.base! && !same(cur[k], base[k]) && !same(cur[k], next[k]));
    if (conflicts.length) {
      const labels = conflicts.map((k) => BRIEF_FIELD_LABELS[k as keyof Brief] ?? k).join(', ');
      const many = conflicts.length > 1;
      const msg = `${many ? 'השדות' : 'השדה'} ${labels} ${many ? 'עודכנו' : 'עודכן'} בינתיים במערכת ולא ${many ? 'נשמרו' : 'נשמר'}. שאר הטופס רוענן; הערך שלך נשאר — שמור שוב כדי להחליף את הערך החדש.`;
      throw new GateError(msg, 409, {
        conflicts,
        brief: p.brief,
      });
    }
  }
  const brief = briefSchema.parse({ ...p.brief, ...patch });
  // שדה שאוהד שינה בעצמו כבר לא "מולא על ידי AI"
  if (!('aiFilled' in patch)) {
    const changed = Object.keys(patch).filter((k) => JSON.stringify((p.brief as Record<string, unknown>)[k]) !== JSON.stringify((brief as Record<string, unknown>)[k]));
    brief.aiFilled = brief.aiFilled.filter((k) => !changed.includes(k));
  }
  return tx(ctx.db, () => {
    ctx.db.prepare('UPDATE projects SET brief = ? WHERE id = ?').run(json(brief), id);
    emit(ctx, {
      projectId: id,
      type: 'brief.updated',
      actor: opts.by ?? owner(ctx),
      message: opts.note ?? (p.briefCompletedAt ? 'האפיון עודכן לאחר שסומן כמוכן' : 'האפיון עודכן'),
      payload: { fields: Object.keys(patch) },
    });
    return getProject(ctx.db, id)!;
  });
}

export function completeBrief(ctx: Ctx, id: string) {
  const p = mustProject(ctx, id);
  if (p.briefCompletedAt) throw new GateError('האפיון כבר סומן כמוכן');
  // תאריך יעד ריק לא תוקע: 7 ימי עסקים מכניסת הפרויקט
  if (!p.brief.dueDate.trim()) {
    updateBrief(ctx, id, { dueDate: defaultDueDate(p.createdAt), aiFilled: [...new Set([...p.brief.aiFilled, 'dueDate'])] }, { by: 'Claude', note: 'תאריך יעד אוטומטי: 7 ימי עסקים מכניסת הפרויקט' });
    return completeBrief(ctx, id);
  }
  const v = validateBrief(p.brief);
  if (!v.complete) {
    throw new GateError(`חסרים שדות חובה באפיון: ${v.missingRequired.map((m) => m.label).join(', ')}`, 422);
  }
  return tx(ctx.db, () => {
    ctx.db.prepare('UPDATE projects SET brief_completed_at = ? WHERE id = ?').run(ts(ctx), id);
    emit(ctx, { projectId: id, type: 'brief.completed', actor: owner(ctx), message: 'האפיון סומן כמוכן' });
    return getProject(ctx.db, id)!;
  });
}

export function reopenBrief(ctx: Ctx, id: string) {
  const p = mustProject(ctx, id);
  if (!p.briefCompletedAt) return p;
  return tx(ctx.db, () => {
    ctx.db.prepare('UPDATE projects SET brief_completed_at = NULL WHERE id = ?').run(id);
    emit(ctx, { projectId: id, type: 'brief.reopened', actor: owner(ctx), message: 'האפיון נפתח מחדש לעריכה' });
    return getProject(ctx.db, id)!;
  });
}

/* ---------------- Script ---------------- */

function requireBriefComplete(ctx: Ctx, projectId: string) {
  const p = mustProject(ctx, projectId);
  if (!p.briefCompletedAt) throw new GateError('יש להשלים ולסמן את האפיון כמוכן לפני עבודה על התסריט');
  if (p.pipelineState === 'stopped') throw new GateError('ה-Pipeline עצור. הפעל אותו מחדש כדי להריץ משימות.');
  return p;
}

/** הרצה (חוזרת) של יצירת תסריט — לא מוחקת גרסאות קודמות. fast = "⚡ מהיר": שתי הודעות ל-ChatGPT, בלי סבבי QA */
export function requestScriptGeneration(ctx: Ctx, projectId: string, opts: { fast?: boolean } = {}) {
  requireBriefComplete(ctx, projectId);
  return tx(ctx.db, () =>
    enqueueJob(ctx, {
      projectId,
      type: 'script.generate',
      ...(opts.fast ? { payload: { fast: true } } : {}),
      idempotencyKey: `script.generate:manual:${uid()}`,
      actor: owner(ctx),
    }),
  );
}

export function requestScriptRevision(ctx: Ctx, versionId: string, feedback: string) {
  const v = getScript(ctx.db, versionId);
  if (!v) throw new NotFoundError('גרסת תסריט');
  requireBriefComplete(ctx, v.projectId);
  if (!feedback?.trim()) throw new GateError('יש לכתוב משוב לתיקון', 400);
  return tx(ctx.db, () => {
    recordFeedback(ctx, v.projectId, 'script', feedback);
    return enqueueJob(ctx, {
      projectId: v.projectId,
      type: 'script.revise',
      payload: { baseVersionId: versionId, feedback: feedback.trim() },
      idempotencyKey: `script.revise:${versionId}:${uid()}`,
      actor: owner(ctx),
    });
  });
}

/**
 * "נמסר ללקוח": הסרטון נשלח והלקוח אישר — גם כשההפקה נעשתה מחוץ למערכת (סשן Claude, קאפקאט).
 * מסמן את כל השלבים כהושלמו בלי להפעיל אוטומציות (לא יוצר סטורי בורד, לא מריץ משימות). ניתן לביטול.
 */
export function markDelivered(ctx: Ctx, projectId: string, input: { note?: string; by?: string } = {}) {
  const p = mustProject(ctx, projectId);
  const note = String(input.note ?? '').trim().slice(0, 300);
  const by = String(input.by ?? '').trim().slice(0, 40) || owner(ctx);
  const at = ctx.now().toISOString();
  return tx(ctx.db, () => {
    ctx.db.prepare('UPDATE projects SET delivered_at = ?, delivered_note = ?, updated_at = ? WHERE id = ?').run(at, note, at, projectId);
    // מסירה בזמן סבב תיקונים פתוח = הסבב נמסר
    closeOpenRevision(ctx, projectId, note);
    // נמסר — אין יותר מה לחכות לו בפרויקט הזה
    resolveAttention(ctx, { projectId });
    emit(ctx, { projectId, type: 'project.progress', actor: by, message: `✅ נמסר ללקוח והסרטון אושר${note ? `: ${note}` : ''}`, payload: { by, delivered: true } });
    return { ...p, deliveredAt: at, deliveredNote: note };
  });
}

/**
 * תיקון תאריך המסירה (נמסר ביום אחר וסומן באיחור): משנה רק את התאריך, גם בסבב התיקונים שנסגר באותה מסירה.
 * day בפורמט YYYY-MM-DD; נשמר בצהריים UTC כדי שהיום יהיה נכון גם בשעון ישראל.
 */
export function setDeliveredDate(ctx: Ctx, projectId: string, input: { day?: string; by?: string }) {
  const p = mustProject(ctx, projectId);
  if (!p.deliveredAt) throw new GateError('הפרויקט לא מסומן כנמסר', 409);
  const day = String(input.day ?? '');
  const noon = new Date(`${day}T12:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(noon.getTime()) || noon.toISOString().slice(0, 10) !== day) throw new GateError('תאריך לא תקין', 400);
  const now = ctx.now().toISOString();
  if (day > now.slice(0, 10)) throw new GateError('תאריך המסירה לא יכול להיות בעתיד', 400);
  const at = noon.toISOString() < now ? noon.toISOString() : now;
  const by = String(input.by ?? '').trim().slice(0, 40) || owner(ctx);
  return tx(ctx.db, () => {
    // סבב לא יכול להיסגר לפני שנפתח
    ctx.db.prepare('UPDATE revision_rounds SET closed_at = MAX(?, opened_at) WHERE project_id = ? AND closed_at = ?').run(at, projectId, p.deliveredAt);
    ctx.db.prepare('UPDATE projects SET delivered_at = ?, updated_at = ? WHERE id = ?').run(at, now, projectId);
    const [y, m, d] = day.split('-').map(Number);
    emit(ctx, { projectId, type: 'project.progress', actor: by, message: `תאריך המסירה תוקן ל-${d}.${m}.${y}`, payload: { by, deliveredAt: at } });
    return { ...p, deliveredAt: at };
  });
}

/**
 * מחיקת פרויקט — רק כשהוא ריק (נפתח בטעות): בלי גרסאות תסריט (גם לא מחוקות), סטורי בורד, מדיה או קבצים.
 * פרויקט שיש בו עבודה לא נמחק אף פעם מכאן.
 */
export function deleteEmptyProject(ctx: Ctx, projectId: string) {
  const p = mustProject(ctx, projectId);
  const count = (table: string) => (ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`).get(projectId) as { n: number }).n;
  const busy = [
    ['script_versions', 'גרסאות תסריט'],
    ['storyboards', 'סטורי בורד'],
    ['media', 'מדיה'],
    ['assets', 'קבצים'],
  ].filter(([t]) => count(t) > 0);
  if (busy.length) throw new GateError(`אפשר למחוק רק פרויקט ריק — ב"${p.name}" יש ${busy.map(([, l]) => l).join(', ')}`, 409);
  ctx.db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
  return { ok: true, deleted: p.name };
}

export function unmarkDelivered(ctx: Ctx, projectId: string) {
  mustProject(ctx, projectId);
  const at = ctx.now().toISOString();
  ctx.db.prepare("UPDATE projects SET delivered_at = NULL, delivered_note = '', updated_at = ? WHERE id = ?").run(at, projectId);
  emit(ctx, { projectId, type: 'project.progress', actor: owner(ctx), message: 'בוטל הסימון "נמסר ללקוח"', payload: { delivered: false } });
  return { ok: true };
}

/** "כתוב מחדש": תסריט חדש מהעובדות ומהכיוון (עם QA), בלי לשמר את הנוסח והמבנה של הגרסה החלשה */
export function requestScriptRewrite(ctx: Ctx, versionId: string, note: string, opts: { fast?: boolean } = {}) {
  const v = getScript(ctx.db, versionId);
  if (!v) throw new NotFoundError('גרסת תסריט');
  requireBriefComplete(ctx, v.projectId);
  return tx(ctx.db, () => {
    if (note.trim()) recordFeedback(ctx, v.projectId, 'script', note);
    return enqueueJob(ctx, {
      projectId: v.projectId,
      type: 'script.revise',
      payload: { baseVersionId: versionId, feedback: note.trim(), mode: 'rewrite', ...(opts.fast ? { fast: true } : {}) },
      idempotencyKey: `script.rewrite:${versionId}:${uid()}`,
      actor: owner(ctx),
    });
  });
}

/** "שפר עם ChatGPT/Claude": מודל אחד עובר על הגרסה ומחזיר גרסה משופרת (הערה אופציונלית מכוונת אותו) */
export function requestScriptImprove(ctx: Ctx, versionId: string, by: string, note = '', doc?: { name?: string; text?: string }, opts: { fromQa?: boolean } = {}) {
  const v = getScript(ctx.db, versionId);
  if (!v) throw new NotFoundError('גרסת תסריט');
  requireBriefComplete(ctx, v.projectId);
  if (by !== 'openai' && by !== 'claude') throw new GateError('יש לבחור ChatGPT או Claude', 400);
  return tx(ctx.db, () => {
    // הנחיה שנבנתה מדוח ה-QA היא לא הערה של אוהד — לא נלמדת כהעדפה שלו
    if (note.trim() && !opts.fromQa) recordFeedback(ctx, v.projectId, 'script', note);
    return enqueueJob(ctx, {
      projectId: v.projectId,
      type: 'script.revise',
      payload: {
        baseVersionId: versionId,
        feedback: note.trim(),
        improveBy: by,
        ...(doc?.text?.trim() ? { docName: String(doc.name ?? 'מסמך').slice(0, 200), docText: doc.text.slice(0, 15_000) } : {}),
      },
      idempotencyKey: `script.improve:${versionId}:${uid()}`,
      actor: owner(ctx),
    });
  });
}

/** שמירת עריכה ידנית — תמיד כגרסה חדשה (היסטוריה נשמרת). */
export function saveScriptVersion(
  ctx: Ctx,
  projectId: string,
  input: { content: unknown; parentId?: string | null; changeNote?: string },
) {
  requireBriefComplete(ctx, projectId);
  const content = scriptContentSchema.parse(input.content);
  content.scenes = content.scenes.map((s) => ({ ...s, id: s.id || uid() }));
  if (input.parentId && !getScript(ctx.db, input.parentId)) throw new NotFoundError('גרסת בסיס');
  return tx(ctx.db, () => {
    const { version, major, minor } = nextScriptVersion(ctx.db, projectId, input.parentId ?? null, content);
    const label = versionLabel(major, minor);
    const id = uid();
    ctx.db
      .prepare(
        `INSERT INTO script_versions (id, project_id, version, major, minor, parent_id, source, provider, model, status, content, change_note, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'manual', NULL, NULL, 'draft', ?, ?, ?, ?)`,
      )
      .run(id, projectId, version, major, minor, input.parentId ?? null, json(content), input.changeNote?.trim() ?? '', owner(ctx), ts(ctx));
    emit(ctx, {
      projectId,
      type: 'script.version_saved',
      actor: owner(ctx),
      message: `נשמרה גרסת תסריט v${label} (עריכה ידנית)${input.changeNote ? `: ${input.changeNote}` : ''}`,
      payload: { scriptVersionId: id, version, label },
    });
    return getScript(ctx.db, id)!;
  });
}

/**
 * "שמור" (בלי גרסה חדשה): מעדכן את הגרסה עצמה. גרסה שהלקוח אישר נעולה — רק גרסה חדשה.
 * גרסה שאושרה פנימית חוזרת לטיוטה, כי התוכן שאושר השתנה.
 */
export function updateScriptVersion(ctx: Ctx, versionId: string, input: { content: unknown; changeNote?: string }) {
  const v = getScript(ctx.db, versionId);
  if (!v) throw new NotFoundError('גרסת תסריט');
  if (v.status === 'client_approved') throw new GateError('הלקוח אישר את הגרסה הזו — שמור את השינויים כגרסה חדשה');
  const content = scriptContentSchema.parse(input.content);
  content.scenes = content.scenes.map((s) => ({ ...s, id: s.id || uid() }));
  const reset = v.status === 'internal_approved';
  // גרסה שכבר נשלחה ללקוח ונערכת במקום: הנוסח שנשלח נשמר, כדי ש"מה השתנה מאז השליחה" יישאר נכון
  const wasSent = !!ctx.db
    .prepare('SELECT 1 FROM share_links WHERE script_version_id = ? AND (revoked_at IS NULL OR view_count > 0) UNION ALL SELECT 1 FROM script_sends WHERE script_version_id = ? LIMIT 1')
    .get(v.id, v.id);
  return tx(ctx.db, () => {
    ctx.db
      .prepare(`UPDATE script_versions SET content = ?, change_note = ?, status = ? WHERE id = ?`)
      .run(json(content), input.changeNote?.trim() || v.changeNote, reset ? 'draft' : v.status, v.id);
    emit(ctx, {
      projectId: v.projectId,
      type: 'script.version_updated',
      actor: owner(ctx),
      message: `תסריט v${v.label} עודכן (עריכה ידנית)${reset ? ' · חזר לטיוטה — צריך לאשר שוב' : ''}`,
      payload: { scriptVersionId: v.id, version: v.version, label: v.label, ...(wasSent ? { before: v.content } : {}) },
    });
    return getScript(ctx.db, v.id)!;
  });
}

function mustLatestScript(ctx: Ctx, versionId: string) {
  const v = getScript(ctx.db, versionId);
  if (!v) throw new NotFoundError('גרסת תסריט');
  const latest = listScripts(ctx.db, v.projectId)[0];
  if (latest?.id !== v.id) {
    throw new GateError(`ניתן לאשר רק את הגרסה האחרונה (v${latest?.label}). לשחזור גרסה ישנה שמור אותה כגרסה חדשה.`);
  }
  return v;
}

export function approveScriptInternal(ctx: Ctx, versionId: string, note = '') {
  const v = mustLatestScript(ctx, versionId);
  if (v.status !== 'draft' && v.status !== 'changes_requested') {
    throw new GateError('הגרסה כבר אושרה פנימית');
  }
  if (v.content.scenes.length === 0) throw new GateError('לא ניתן לאשר תסריט ללא סצנות');
  return tx(ctx.db, () => {
    ctx.db.prepare("UPDATE script_versions SET status = 'internal_approved' WHERE id = ?").run(v.id);
    recordApproval(ctx, {
      projectId: v.projectId,
      subjectType: 'script_version',
      subjectId: v.id,
      kind: 'internal',
      decision: 'approved',
      by: owner(ctx),
      note,
    });
    emit(ctx, {
      projectId: v.projectId,
      type: 'script.internal_approved',
      actor: owner(ctx),
      message: `תסריט v${v.label} אושר פנימית${note ? `: ${note}` : ''}`,
      payload: { scriptVersionId: v.id, version: v.version, label: v.label },
    });
    recordFeedback(ctx, v.projectId, 'script', note, 'approval');
    return getScript(ctx.db, v.id)!;
  });
}

/**
 * "בחר כסופי": כל גרסה יכולה להיבחר כגרסה הסופית. גרסה ישנה מועתקת לגרסה חדשה (ההיסטוריה נשמרת),
 * והגרסה הסופית מאושרת פנימית — משם ממשיכים כרגיל לאישור לקוח ולסטורי בורד.
 */
export function chooseFinalScript(ctx: Ctx, versionId: string) {
  const chosen = getScript(ctx.db, versionId);
  if (chosen) resolveAttention(ctx, { projectId: chosen.projectId, titlePrefix: '⏳ ChatGPT QA' });
  const v = getScript(ctx.db, versionId);
  if (!v) throw new NotFoundError('גרסת תסריט');
  const latest = listScripts(ctx.db, v.projectId)[0];
  if (latest.id === v.id && (v.status === 'internal_approved' || v.status === 'client_approved')) {
    throw new GateError('הגרסה הזו כבר הסופית');
  }
  return tx(ctx.db, () => {
    const target =
      latest.id === v.id
        ? v
        : saveScriptVersion(ctx, v.projectId, { content: v.content, parentId: v.id, changeNote: `נבחרה כסופית — זהה ל-v${v.label}` });
    return approveScriptInternal(ctx, target.id, `נבחרה כגרסה הסופית${target.id !== v.id ? ` (מ-v${v.label})` : ''}`);
  });
}

/** מחיקת גרסה = הסתרה מהרשימה (אפשר לשחזר). אסור: גרסה שהלקוח אישר, גרסה שיש עליה סטורי בורד, או הגרסה האחרונה שנשארה. */
export function deleteScriptVersion(ctx: Ctx, versionId: string) {
  const v = getScript(ctx.db, versionId);
  if (!v) throw new NotFoundError('גרסת תסריט');
  if (v.status === 'client_approved') throw new GateError('אי אפשר למחוק גרסה שהלקוח אישר');
  const sb = ctx.db.prepare('SELECT 1 FROM storyboards WHERE script_version_id = ? LIMIT 1').get(v.id);
  if (sb) throw new GateError('אי אפשר למחוק גרסה שנבנה עליה סטורי בורד');
  if (listScripts(ctx.db, v.projectId).length <= 1) throw new GateError('זו הגרסה היחידה — אי אפשר למחוק אותה');
  return tx(ctx.db, () => {
    ctx.db.prepare('UPDATE script_versions SET deleted_at = ? WHERE id = ?').run(ts(ctx), v.id);
    emit(ctx, { projectId: v.projectId, type: 'script.version_deleted', actor: owner(ctx), message: `נמחקה גרסת תסריט v${v.label}`, payload: { scriptVersionId: v.id, label: v.label } });
    return { deleted: v.id };
  });
}

export function restoreScriptVersion(ctx: Ctx, versionId: string) {
  const v = getScript(ctx.db, versionId);
  if (!v || (v.source as string) === STORYBOARD_CONTAINER_SOURCE) throw new NotFoundError('גרסת תסריט');
  return tx(ctx.db, () => {
    ctx.db.prepare('UPDATE script_versions SET deleted_at = NULL WHERE id = ?').run(v.id);
    emit(ctx, { projectId: v.projectId, type: 'script.version_restored', actor: owner(ctx), message: `שוחזרה גרסת תסריט v${v.label}`, payload: { scriptVersionId: v.id, label: v.label } });
    return getScript(ctx.db, v.id)!;
  });
}

export function recordClientApproval(ctx: Ctx, versionId: string, input: { approvedBy: string; note?: string }) {
  const v = mustLatestScript(ctx, versionId);
  if (v.status !== 'internal_approved') {
    throw new GateError(
      v.status === 'client_approved' ? 'הלקוח כבר אישר גרסה זו' : 'יש לאשר את התסריט פנימית לפני סימון אישור לקוח',
    );
  }
  const by = input.approvedBy?.trim();
  if (!by) throw new GateError('יש לציין מי אישר מטעם הלקוח', 400);
  return tx(ctx.db, () => {
    ctx.db.prepare("UPDATE script_versions SET status = 'client_approved' WHERE id = ?").run(v.id);
    recordApproval(ctx, {
      projectId: v.projectId,
      subjectType: 'script_version',
      subjectId: v.id,
      kind: 'client',
      decision: 'approved',
      by: `${by} (נרשם ע"י ${owner(ctx)})`,
      note: input.note ?? '',
    });
    emit(ctx, {
      projectId: v.projectId,
      type: 'script.client_approved',
      actor: owner(ctx),
      message: `הלקוח (${by}) אישר את תסריט v${v.label}`,
      payload: { scriptVersionId: v.id, version: v.version, label: v.label, approvedBy: by },
    });
    recordFeedback(ctx, v.projectId, 'script', input.note ?? '', 'approval');
    return getScript(ctx.db, v.id)!;
  });
}

/**
 * אישור מהיר (אוהד 15.12: "כפתור יותר מהיר לתסריט שאושר והתקדמות לשלב הסטוריבורד"):
 * לחיצה אחת עושה את כל מה שנשאר — אישור פנימי, סימון אישור לקוח, ויצירת סטורי בורד מהגרסה —
 * ומדלגת על מה שכבר נעשה. הסטורי בורד נוצר פעם אחת לכל גרסה: אם כבר יש אחד (או שהוא בתור), לא נוצר עוד.
 */
export function approveScriptToStoryboard(ctx: Ctx, versionId: string, input: { approvedBy?: string } = {}) {
  let v = mustLatestScript(ctx, versionId);
  const project = mustProject(ctx, v.projectId);
  const note = 'אישור מהיר: תסריט מאושר ← סטורי בורד';
  if (v.status === 'draft' || v.status === 'changes_requested') v = approveScriptInternal(ctx, v.id, note);
  if (v.status === 'internal_approved') {
    v = recordClientApproval(ctx, v.id, { approvedBy: input.approvedBy?.trim() || project.clientName?.trim() || 'הלקוח', note });
  }
  const hasStoryboard = !!ctx.db.prepare('SELECT 1 FROM storyboards WHERE script_version_id = ? LIMIT 1').get(v.id);
  const pending = !!ctx.db
    .prepare("SELECT 1 FROM jobs WHERE project_id = ? AND type = 'storyboard.generate' AND status IN ('queued', 'running') AND json_extract(payload, '$.scriptVersionId') = ? LIMIT 1")
    .get(v.projectId, v.id);
  const storyboard: 'exists' | 'queued' | 'started' = hasStoryboard ? 'exists' : pending ? 'queued' : 'started';
  if (storyboard === 'started') requestStoryboardGeneration(ctx, v.projectId);
  return { script: getScript(ctx.db, v.id)!, storyboard };
}

export function requestScriptChanges(ctx: Ctx, versionId: string, input: { from: 'internal' | 'client'; note: string; by?: string }) {
  const v = mustLatestScript(ctx, versionId);
  if (v.status === 'client_approved') throw new GateError('הגרסה אושרה ע"י הלקוח. לשינוי — שמור גרסה חדשה.');
  if (!input.note?.trim()) throw new GateError('יש לפרט אילו שינויים נדרשים', 400);
  return tx(ctx.db, () => {
    ctx.db.prepare("UPDATE script_versions SET status = 'changes_requested' WHERE id = ?").run(v.id);
    const by = input.from === 'client' ? `${input.by?.trim() || 'לקוח'} (נרשם ע"י ${owner(ctx)})` : owner(ctx);
    recordApproval(ctx, {
      projectId: v.projectId,
      subjectType: 'script_version',
      subjectId: v.id,
      kind: input.from,
      decision: 'changes_requested',
      by,
      note: input.note.trim(),
    });
    emit(ctx, {
      projectId: v.projectId,
      type: 'script.changes_requested',
      actor: owner(ctx),
      message: `נדרשים שינויים בתסריט v${v.label} (${input.from === 'client' ? 'לקוח' : 'פנימי'}): ${input.note.trim()}`,
      payload: { scriptVersionId: v.id, version: v.version, label: v.label, from: input.from },
    });
    recordFeedback(ctx, v.projectId, 'script', `${input.from === 'client' ? 'הלקוח: ' : ''}${input.note}`);
    return getScript(ctx.db, v.id)!;
  });
}

export function addComment(ctx: Ctx, projectId: string, subjectType: string, subjectId: string, text: string) {
  mustProject(ctx, projectId);
  if (!text?.trim()) throw new GateError('הערה ריקה', 400);
  return tx(ctx.db, () => {
    const id = uid();
    ctx.db
      .prepare(
        'INSERT INTO comments (id, project_id, subject_type, subject_id, author, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(id, projectId, subjectType, subjectId, owner(ctx), text.trim(), ts(ctx));
    emit(ctx, {
      projectId,
      type: 'comment.added',
      actor: owner(ctx),
      message: `הערה: ${text.trim().slice(0, 120)}`,
      payload: { subjectType, subjectId, commentId: id },
    });
    return id;
  });
}

/* ---------------- Storyboard ---------------- */

function latestClientApprovedScript(ctx: Ctx, projectId: string) {
  const latest = listScripts(ctx.db, projectId)[0];
  if (!latest || latest.status !== 'client_approved') return null;
  return latest;
}

/**
 * הסטורי בורד הנוכחי מבוסס על גרסת תסריט קודמת — מה הגרסה האחרונה ואפשר כבר לבנות ממנה סטורי בורד חדש.
 * "סופי" = הגרסה האחרונה אושרה (פנימית או ע"י הלקוח). null כשאין סטורי בורד או שהוא כבר על הגרסה האחרונה.
 */
export function storyboardScriptRefresh(ctx: Ctx, projectId: string) {
  const sb = currentStoryboard(ctx.db, projectId);
  const latest = listScripts(ctx.db, projectId)[0];
  if (!sb || !latest || sb.scriptVersionId === latest.id) return null;
  const ready = latest.status === 'internal_approved' || latest.status === 'client_approved';
  return { scriptVersionId: latest.id, label: latest.label, status: latest.status, ready };
}

/**
 * fromLatestScript: כפתור "סטורי בורד מחדש לתסריט המעודכן" — מספיק שהגרסה האחרונה אושרה פנימית
 * (אוהד מעדכן תסריט סופי אחרי שהסטורי בורד כבר נבנה, ולא תמיד מחכה לסימון אישור לקוח).
 */
export function requestStoryboardGeneration(ctx: Ctx, projectId: string, opts: { fromLatestScript?: boolean } = {}) {
  const p = mustProject(ctx, projectId);
  if (p.pipelineState === 'stopped') throw new GateError('ה-Pipeline עצור. הפעל אותו מחדש כדי להריץ משימות.');
  let script = latestClientApprovedScript(ctx, projectId);
  if (!script && opts.fromLatestScript) {
    const latest = listScripts(ctx.db, projectId)[0];
    if (latest?.status === 'internal_approved') script = latest;
    else if (latest) throw new GateError(`תסריט v${latest.label} עוד לא אושר. אשר אותו קודם, ואז צור ממנו סטורי בורד`);
  }
  if (!script) throw new GateError('יש לקבל אישור לקוח על הגרסה האחרונה של התסריט לפני יצירת סטורי בורד');
  const s = script;
  return tx(ctx.db, () =>
    enqueueJob(ctx, {
      projectId,
      type: 'storyboard.generate',
      payload: { scriptVersionId: s.id, ...(s.status !== 'client_approved' ? { allowInternalApproved: true } : {}) },
      idempotencyKey: `storyboard.generate:manual:${uid()}`,
      actor: owner(ctx),
    }),
  );
}

function mustDraftStoryboardOfShot(ctx: Ctx, shotId: string) {
  const shot = getShot(ctx.db, shotId);
  if (!shot) throw new NotFoundError('שוט');
  const sb = getStoryboard(ctx.db, shot.storyboardId)!;
  if (sb.status === 'superseded') throw new GateError('זו גרסת סטורי בורד ישנה — לקריאה בלבד');
  if (sb.status === 'approved') throw new GateError('הסטורי בורד אושר. פתח אותו מחדש לעריכה.');
  return { shot, sb };
}

/** גרסה קודמת של הסטורי בורד: הטקסטים שלה ניתנים לעריכה (אוהד 29.12), והגרסה הפעילה, התמונות וההקלטה לא מושפעות */
const isOldBoard = (ctx: Ctx, shotId: string) => {
  const shot = getShot(ctx.db, shotId);
  return !!shot && getStoryboard(ctx.db, shot.storyboardId)?.status === 'superseded';
};

export function updateShot(ctx: Ctx, shotId: string, patch: unknown) {
  const old = isOldBoard(ctx, shotId);
  const shot = old ? getShot(ctx.db, shotId)! : mustDraftStoryboardOfShot(ctx, shotId).shot;
  if (old && shot.hidden) throw new GateError('השוט מוסתר. אפשר לערוך רק שוט שמוצג');
  const parsed = shotPatchSchema.parse(patch);
  const { previewAssetId, ...fieldPatch } = parsed;
  if (old && previewAssetId !== undefined) throw new GateError('בגרסה קודמת של הסטורי בורד עורכים רק טקסטים. התמונות שלה נשארות');
  // ליפסינק הוא הוראת הפקה, לא תוכן השוט: לא מחזיר את השוט לבדיקה
  const contentChanged = Object.entries(fieldPatch).some(([k, val]) => k !== 'lipsync' && (shot as any)[k] !== val);
  const fields = shotFieldsSchema.parse({ ...shot, ...fieldPatch });
  const voiceBoard = !old && fields.narration !== shot.narration && boardCarriesNarration(ctx, shot.projectId) ? shot.storyboardId : undefined;
  return tx(ctx.db, () => {
    // שינוי תוכן שוט מאושר מחזיר אותו לבדיקה — האישור תמיד משקף את התוכן הנוכחי
    const approval = !old && contentChanged && shot.approval === 'approved' ? 'pending' : shot.approval;
    ctx.db
      .prepare('UPDATE shots SET fields = ?, approval = ?, preview_asset_id = ?, updated_at = ? WHERE id = ?')
      .run(
        json(fields),
        approval,
        previewAssetId !== undefined ? previewAssetId : shot.previewAssetId,
        ts(ctx),
        shotId,
      );
    emit(ctx, {
      projectId: shot.projectId,
      type: 'shot.updated',
      actor: owner(ctx),
      message: `שוט ${shot.number} עודכן${approval !== shot.approval ? ' (חזר לבדיקה)' : ''}`,
      // changed: רק השדות שהשתנו בפועל (הטופס שולח את כל השדות בכל שמירה)
      payload: {
        shotId,
        ...(voiceBoard ? { voiceBoard } : {}),
        fields: Object.keys(parsed),
        changed: [
          ...Object.entries(fieldPatch).filter(([k, val]) => (shot as any)[k] !== val).map(([k]) => k),
          ...(previewAssetId !== undefined && previewAssetId !== shot.previewAssetId ? ['previewAssetId'] : []),
        ],
      },
    });
    return getShot(ctx.db, shotId)!;
  });
}

/**
 * סימון שוט לליפסינק (Intone). מותר גם בסטורי בורד מאושר: זו הוראת הפקה שלא משנה את התמונה, הקריינות או האישור.
 * גרסה ישנה (superseded) — לקריאה בלבד.
 */
export function setShotLipsync(ctx: Ctx, shotId: string, on: unknown) {
  if (typeof on !== 'boolean') throw new GateError('on חייב להיות true או false');
  const shot = getShot(ctx.db, shotId);
  if (!shot) throw new NotFoundError('שוט');
  const sb = getStoryboard(ctx.db, shot.storyboardId)!;
  if (sb.status === 'superseded') throw new GateError('זו גרסת סטורי בורד ישנה — לקריאה בלבד');
  if (!!shot.lipsync === on) return shot;
  const fields = shotFieldsSchema.parse({ ...shot, lipsync: on });
  return tx(ctx.db, () => {
    ctx.db.prepare('UPDATE shots SET fields = ?, updated_at = ? WHERE id = ?').run(json(fields), ts(ctx), shotId);
    emit(ctx, {
      projectId: shot.projectId,
      type: 'shot.updated',
      actor: owner(ctx),
      message: `שוט ${shot.number}: ליפסינק ${on ? 'הופעל' : 'כובה'}`,
      payload: { shotId, fields: ['lipsync'], changed: ['lipsync'] },
    });
    return getShot(ctx.db, shotId)!;
  });
}

/**
 * עריכת הקריינות של שוט ישירות מהכרטיס (אוהד 29.12). מותר גם בסטורי בורד מאושר: הקריינות לא משנה את התמונה,
 * ולכן השוט נשאר מאושר והסטורי בורד לא נפתח. ההקלטה הבאה והייצוא ללקוח לוקחים את הנוסח הערוך.
 * voice: old = גרסה קודמת, ההקלטה לא מושפעת · board = ההקלטה תיקח את הנוסח הזה · script = הקריינות בשוטים לא תואמת לתסריט, וההקלטה נשארת לפי התסריט.
 * recorded = כבר יש הקלטה, והיא בנוסח הקודם.
 */
export function setShotNarration(ctx: Ctx, shotId: string, value: unknown) {
  if (typeof value !== 'string') throw new GateError('narration חייב להיות טקסט', 400);
  const narration = value.trim();
  if (narration.length > 2000) throw new GateError('הקריינות ארוכה מדי לשוט אחד', 400);
  const shot = getShot(ctx.db, shotId);
  if (!shot) throw new NotFoundError('שוט');
  const sb = getStoryboard(ctx.db, shot.storyboardId)!;
  if (shot.hidden) throw new GateError('השוט מוסתר. הצג אותו כדי לערוך את הקריינות');
  // גרסה קודמת: הנוסח נשמר בה בלבד, וההקלטה ממשיכה לפי הגרסה הפעילה
  const old = sb.status === 'superseded';
  const follows = !old && boardCarriesNarration(ctx, shot.projectId);
  const voice = old ? ('old' as const) : follows ? ('board' as const) : ('script' as const);
  const recorded = listMedia(ctx.db, shot.projectId).some((m) => m.kind === 'voiceover' && (m.status === 'ready' || m.status === 'approved' || m.status === 'generating'));
  if (shot.narration.trim() === narration) return { shot, voice, recorded };
  const fields = shotFieldsSchema.parse({ ...shot, narration });
  return tx(ctx.db, () => {
    ctx.db.prepare('UPDATE shots SET fields = ?, updated_at = ? WHERE id = ?').run(json(fields), ts(ctx), shotId);
    emit(ctx, {
      projectId: shot.projectId,
      type: 'shot.updated',
      actor: owner(ctx),
      message: `שוט ${shot.number}: הקריינות נערכה`,
      payload: { shotId, fields: ['narration'], changed: ['narration'], before: shot.narration, ...(follows ? { voiceBoard: sb.id } : {}) },
    });
    return { shot: getShot(ctx.db, shotId)!, voice, recorded };
  });
}

/** הוספת שוט. at = המיקום של השוט החדש (1 = ראשון); בלי at — בסוף. בסטורי בורד מאושר הוא נפתח קודם לעריכה, כמו במחיקה */
export function addShot(ctx: Ctx, projectId: string, fields: unknown = {}, at?: number) {
  let sb = currentStoryboard(ctx.db, projectId);
  if (!sb) throw new GateError('אין סטורי בורד פעיל');
  if (sb.status === 'approved' && at !== undefined) {
    reopenStoryboard(ctx, projectId);
    sb = currentStoryboard(ctx.db, projectId)!;
  }
  if (sb.status !== 'draft') throw new GateError('הסטורי בורד אושר. פתח אותו מחדש לעריכה.');
  const existing = listAllShots(ctx.db, sb.id);
  const pos = at === undefined || !Number.isFinite(at) ? existing.length + 1 : Math.min(Math.max(1, Math.round(at)), existing.length + 1);
  // שוט באמצע: אותה סצנה כמו השוט שלפניו (או שאחריו, כשהוא ראשון)
  const neighbour = existing[pos - 2] ?? existing[pos - 1];
  const raw = (fields && typeof fields === 'object' ? fields : {}) as Record<string, unknown>;
  const f = shotFieldsSchema.parse(raw.sceneIndex === undefined && neighbour && at !== undefined ? { ...raw, sceneIndex: neighbour.sceneIndex } : raw);
  return tx(ctx.db, () => {
    const id = uid();
    ctx.db
      .prepare(
        "INSERT INTO shots (id, storyboard_id, project_id, number, fields, approval, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
      )
      .run(id, sb!.id, projectId, existing.length + 1, json(f), ts(ctx));
    if (pos <= existing.length) {
      const ids = existing.map((s) => s.id);
      ids.splice(pos - 1, 0, id);
      renumber(ctx, sb!.id, ids);
    }
    const number = pos;
    emit(ctx, { projectId, type: 'shot.added', actor: owner(ctx), message: `נוסף שוט ${number}`, payload: { shotId: id } });
    return getShot(ctx.db, id)!;
  });
}

function renumber(ctx: Ctx, storyboardId: string, orderedIds: string[]) {
  // שני שלבים כדי לא להתנגש במספרים קיימים
  const up = ctx.db.prepare('UPDATE shots SET number = ? WHERE id = ?');
  orderedIds.forEach((id, i) => up.run(-(i + 1), id));
  orderedIds.forEach((id, i) => up.run(i + 1, id));
}

export function deleteShot(ctx: Ctx, shotId: string) {
  // מחיקת שוט זמינה תמיד: בסטורי בורד מאושר (הגרסה הנוכחית) הוא נפתח קודם לעריכה,
  // כך שבסגירת העריכה רק שוט שהשתנה (למשל זה שקיבל את הקריינות) יצטרך תמונה חדשה
  const pre = getShot(ctx.db, shotId);
  const preSb = pre ? getStoryboard(ctx.db, pre.storyboardId) : null;
  if (pre && preSb?.status === 'approved' && currentStoryboard(ctx.db, pre.projectId)?.id === preSb.id) reopenStoryboard(ctx, pre.projectId);
  const { shot, sb } = mustDraftStoryboardOfShot(ctx, shotId);
  return tx(ctx.db, () => {
    // עותק מלא לפני המחיקה (השוט, הטייקים והרפרנסים נמחקים ב-CASCADE) — כדי שאפשר יהיה להחזיר אותו
    const restore = {
      shot: ctx.db.prepare('SELECT * FROM shots WHERE id = ?').get(shotId),
      media: ctx.db.prepare('SELECT * FROM media WHERE shot_id = ?').all(shotId),
      refs: ctx.db.prepare('SELECT * FROM refs WHERE shot_id = ?').all(shotId),
    };
    // מוחקים את השוט, לא את הקריינות: הטקסט שלו עובר לשוט סמוך (קודם באותה סצנה, אחר כך הבא),
    // יחד עם הזמן שלו, כדי שהקריינות תישאר שלמה
    const narration = shot.narration?.trim() ?? '';
    let movedTo: number | null = null;
    if (narration) {
      // שוט מוסתר לא מקבל קריינות — היא הייתה נעלמת מהסרט
      const all = listAllShots(ctx.db, sb.id).filter((s) => !s.hidden || s.id === shotId);
      const i = all.findIndex((s) => s.id === shotId);
      const prev = all[i - 1];
      const next = all[i + 1];
      const same = (s?: (typeof all)[number]) => !!s && s.sceneIndex === shot.sceneIndex;
      const target = same(prev) ? prev : same(next) ? next : (prev ?? next);
      if (target) {
        const before = target === prev;
        const own = target.narration?.trim() ?? '';
        const merged = own ? (before ? `${own} ${narration}` : `${narration} ${own}`) : narration;
        const { id: _i, storyboardId: _s, projectId: _p, number: _n, approval: _a, revisionNote: _r, previewAssetId: _pa, updatedAt: _u, ...rest } = target;
        const fields = shotFieldsSchema.parse({ ...rest, narration: merged, durationSec: (target.durationSec || 0) + (shot.durationSec || 0) });
        // השוט שקיבל את הקריינות — לפני השינוי ואחריו, כדי שהחזרה תבטל את ההעברה רק אם לא נערך מאז
        Object.assign(restore, { neighbor: { id: target.id, before: (ctx.db.prepare('SELECT fields FROM shots WHERE id = ?').get(target.id) as { fields: string }).fields, after: json(fields) } });
        ctx.db.prepare('UPDATE shots SET fields = ?, updated_at = ? WHERE id = ?').run(json(fields), ts(ctx), target.id);
        movedTo = before ? target.number : target.number - 1; // המספר אחרי המחיקה
      }
    }
    ctx.db.prepare('DELETE FROM shots WHERE id = ?').run(shotId);
    renumber(
      ctx,
      sb.id,
      listAllShots(ctx.db, sb.id).map((s) => s.id),
    );
    emit(ctx, {
      projectId: shot.projectId,
      type: 'shot.deleted',
      actor: owner(ctx),
      message: `שוט ${shot.number} נמחק${movedTo != null ? ` (הקריינות עברה לשוט ${movedTo})` : ''}`,
      payload: { shotId, narrationMovedTo: movedTo, restore },
    });
    return { narrationMovedTo: movedTo };
  });
}

export function moveShot(ctx: Ctx, shotId: string, direction: 'up' | 'down') {
  const { shot, sb } = mustDraftStoryboardOfShot(ctx, shotId);
  const all = listAllShots(ctx.db, sb.id);
  const ids = all.map((s) => s.id);
  const i = ids.indexOf(shotId);
  const step = direction === 'up' ? -1 : 1;
  // מדלגים מעל שוטים מוסתרים: ההזזה היא ביחס לשוט שרואים
  let j = i + step;
  while (all[j]?.hidden) j += step;
  if (j < 0 || j >= ids.length) return getShot(ctx.db, shotId)!;
  ids.splice(i, 1);
  ids.splice(j, 0, shotId);
  return tx(ctx.db, () => {
    renumber(ctx, sb.id, ids);
    emit(ctx, {
      projectId: shot.projectId,
      type: 'shot.moved',
      actor: owner(ctx),
      message: `שוט ${shot.number} הועבר למיקום ${j + 1}`,
      payload: { shotId },
    });
    return getShot(ctx.db, shotId)!;
  });
}

/**
 * הסתרת שוט / החזרה שלו (אוהד 27.12). כמו שקף מוסתר במצגת: השוט לא נספר, לא נכנס להפקה ולא מוצג ללקוח,
 * והוא נשמר עם הטייקים, הקריינות והמספר שלו. מותר גם בסטורי בורד מאושר — התוכן של שאר השוטים לא משתנה.
 */
export function setShotHidden(ctx: Ctx, shotId: string, hidden: unknown) {
  if (typeof hidden !== 'boolean') throw new GateError('hidden חייב להיות true או false', 400);
  const shot = getShot(ctx.db, shotId);
  if (!shot) throw new NotFoundError('שוט');
  const sb = getStoryboard(ctx.db, shot.storyboardId)!;
  if (sb.status === 'superseded') throw new GateError('זו גרסת סטורי בורד ישנה — לקריאה בלבד');
  if (shot.hidden === hidden) return shot;
  if (hidden && listShots(ctx.db, sb.id).length === 1) throw new GateError('זה השוט האחרון שמוצג. חייב להישאר לפחות שוט אחד');
  // שוט שעוד לא אושר חוזר לסטורי בורד מאושר — הסטורי בורד נפתח לעריכה, כמו בהוספת שוט
  if (!hidden && sb.status === 'approved' && shot.approval !== 'approved') reopenStoryboard(ctx, shot.projectId);
  return tx(ctx.db, () => {
    // בלי updated_at: התוכן לא השתנה, והתמונה לא נחשבת ישנה
    ctx.db.prepare('UPDATE shots SET hidden = ? WHERE id = ?').run(hidden ? 1 : 0, shotId);
    emit(ctx, {
      projectId: shot.projectId,
      type: hidden ? 'shot.hidden' : 'shot.unhidden',
      actor: owner(ctx),
      message: hidden ? `שוט ${shot.number} הוסתר` : `שוט ${shot.number} חזר לסטורי בורד`,
      payload: { shotId },
    });
    return getShot(ctx.db, shotId)!;
  });
}

export function setShotApproval(ctx: Ctx, shotId: string, decision: 'approved' | 'needs_revision', note = '') {
  const { shot } = mustDraftStoryboardOfShot(ctx, shotId);
  if (decision === 'needs_revision' && !note.trim()) throw new GateError('יש לפרט מה צריך לתקן בשוט', 400);
  return tx(ctx.db, () => {
    ctx.db
      .prepare('UPDATE shots SET approval = ?, revision_note = ?, updated_at = ? WHERE id = ?')
      .run(decision, decision === 'needs_revision' ? note.trim() : '', ts(ctx), shotId);
    recordApproval(ctx, {
      projectId: shot.projectId,
      subjectType: 'shot',
      subjectId: shotId,
      kind: 'internal',
      decision: decision === 'approved' ? 'approved' : 'changes_requested',
      by: owner(ctx),
      note,
    });
    emit(ctx, {
      projectId: shot.projectId,
      type: decision === 'approved' ? 'shot.approved' : 'shot.revision_requested',
      actor: owner(ctx),
      message: decision === 'approved' ? `שוט ${shot.number} אושר` : `שוט ${shot.number} — נדרש תיקון: ${note.trim()}`,
      payload: { shotId },
    });
    recordFeedback(ctx, shot.projectId, 'storyboard', note, decision === 'approved' ? 'approval' : 'revision');
    return getShot(ctx.db, shotId)!;
  });
}

/** אישור כל השוטים שעוד לא אושרו בסטורי בורד הנוכחי בלחיצה אחת */
export function approveAllShots(ctx: Ctx, projectId: string) {
  const sb = currentStoryboard(ctx.db, projectId);
  if (!sb) throw new GateError('אין סטורי בורד');
  if (sb.status !== 'draft') throw new GateError('הסטורי בורד כבר אושר — פתח אותו מחדש לעריכה', 409);
  const pending = listShots(ctx.db, sb.id).filter((s) => s.approval !== 'approved');
  for (const s of pending) setShotApproval(ctx, s.id, 'approved');
  return { approved: pending.length };
}

/**
 * אוהד כותב תיקון על שוט: ההערה נשמרת (השוט "דורש תיקון") ו-Claude מתקן אותו מיד ברקע —
 * תיאור, פרומפט תמונה, פרומפט הנפשה ושאר השדות הוויזואליים. הקריינות לא משתנה (היא של התסריט / ChatGPT).
 */
export function requestShotFix(ctx: Ctx, shotId: string, note: string, opts: { apply?: boolean; batch?: string; autoImage?: boolean } = {}) {
  const before = getShot(ctx.db, shotId);
  if (before && isBlankShot(before, latestMedia(ctx, before.projectId).latest.has(`frame:${shotId}`))) return requestNewShot(ctx, shotId, note, opts);
  // הערה שנייה לאותו שוט בזמן ש-Claude עוד מתקן את הקודמת — שתיהן נכנסות לתיקון (הקודמת לא נדרסת ונעלמת)
  if (
    before &&
    opts.apply !== false &&
    before.approval === 'needs_revision' &&
    before.revisionNote.trim() &&
    before.revisionNote.trim() !== note.trim() &&
    activeShotFixes(ctx, before.projectId).has(shotId)
  )
    note = `${before.revisionNote.trim()}\n${note.trim()}`;
  const shot = setShotApproval(ctx, shotId, 'needs_revision', note);
  const p = mustProject(ctx, shot.projectId);
  const apply = opts.apply !== false && p.pipelineState !== 'stopped';
  // תיקון מהכרטיס: אוהד כותב ושולח — וזהו. אחרי ש-Claude מתקן, השוט מאושר והתמונה החדשה נשלחת לבד
  // (היגספילד, לפי המסלול שנבחר לפרויקט). בלי לחיצה נוספת על "✨ תקן וייצר מחדש"
  if (apply && !opts.batch && opts.autoImage && p.settings.generator === 'higgsfield') opts = { ...opts, batch: uid() };
  const job = apply
    ? tx(ctx.db, () =>
        enqueueJob(ctx, {
          projectId: shot.projectId,
          type: 'shot.revise',
          // batch: חלק מ"תקן וייצר מחדש" — אחרי התיקון השוט מאושר ונוצרת לו תמונה חדשה
          payload: { shotId, note: shot.revisionNote, ...(opts.batch ? { batch: opts.batch } : {}) },
          idempotencyKey: `shot.revise:${shotId}:${uid()}`,
          actor: owner(ctx),
        }),
      ).job
    : null;
  return { shot, jobId: job?.id ?? null };
}

/**
 * בקשה על שוט ריק (נוסף ב-"+"): Claude כותב שוט חדש לפי הבקשה, ואז נוצרת לו תמונה בהיגספילד — תמיד באנלימיטד.
 * זה לא תיקון: השוט נשאר "ממתין לבדיקה", והבקשה לא נרשמת כהערת תיקון שלומדים ממנה.
 */
function requestNewShot(ctx: Ctx, shotId: string, text: string, opts: { apply?: boolean; autoImage?: boolean }) {
  const { shot } = mustDraftStoryboardOfShot(ctx, shotId);
  let note = text.trim();
  if (!note) throw new GateError('כתוב איזה שוט ליצור', 400);
  const p = mustProject(ctx, shot.projectId);
  // תוספת לבקשה בזמן שהשוט עוד נכתב — שתיהן נכנסות
  const prev = shot.revisionNote.trim();
  if (prev && prev !== note && activeShotFixes(ctx, shot.projectId).has(shotId)) note = `${prev}\n${note}`;
  return tx(ctx.db, () => {
    ctx.db.prepare("UPDATE shots SET approval = 'pending', revision_note = ?, updated_at = ? WHERE id = ?").run(note, ts(ctx), shotId);
    emit(ctx, { projectId: shot.projectId, type: 'shot.create_requested', actor: owner(ctx), message: `שוט ${shot.number} — בקשה לשוט חדש: ${note}`, payload: { shotId, note } });
    const job =
      opts.apply !== false && p.pipelineState !== 'stopped'
        ? enqueueJob(ctx, {
            projectId: shot.projectId,
            type: 'shot.revise',
            payload: { shotId, note, create: true, image: !!opts.autoImage && p.settings.generator === 'higgsfield' },
            idempotencyKey: `shot.revise:${shotId}:${uid()}`,
            actor: owner(ctx),
          }).job
        : null;
    return { shot: getShot(ctx.db, shotId)!, jobId: job?.id ?? null };
  });
}

/** "Claude יתקן את כל השוטים עם הערות" — לשוטים שההערה שלהם עדיין לא טופלה */
export function applyShotFixes(ctx: Ctx, projectId: string) {
  const sb = currentStoryboard(ctx.db, projectId);
  if (!sb || sb.status !== 'draft') throw new GateError('אין סטורי בורד פתוח לעריכה');
  const p = mustProject(ctx, projectId);
  if (p.pipelineState === 'stopped') throw new GateError('ה-Pipeline עצור. הפעל אותו מחדש כדי להריץ משימות.');
  const pending = listShots(ctx.db, sb.id).filter((s) => s.approval === 'needs_revision' && s.revisionNote.trim());
  const busy = activeShotFixes(ctx, projectId);
  let queued = 0;
  for (const s of pending) {
    if (busy.has(s.id)) continue;
    requestShotFix(ctx, s.id, s.revisionNote);
    queued++;
  }
  return { queued };
}

/**
 * "✨ תקן וייצר מחדש" — פעולה אחת לכל ההערות על השוטים:
 * שוט עם הערה שלא טופלה → Claude מתקן אותו, השוט מאושר ונוצרת לו תמונה חדשה מהפרומפט המתוקן (כשכל התיקונים בסבב נגמרים).
 * שוט שכבר תוקן ומחכה לתמונה חדשה → מאושר ונשלח לתמונה חדשה מיד.
 */
export function fixAndRegenerate(ctx: Ctx, projectId: string) {
  const sb = currentStoryboard(ctx.db, projectId);
  if (!sb || sb.status !== 'draft') throw new GateError('אין סטורי בורד פתוח לעריכה');
  const p = mustProject(ctx, projectId);
  if (p.pipelineState === 'stopped') throw new GateError('ה-Pipeline עצור. הפעל אותו מחדש כדי להריץ משימות.');
  const shots = listShots(ctx.db, sb.id);
  const busy = activeShotFixes(ctx, projectId);
  const toFix = shots.filter((s) => s.approval === 'needs_revision' && s.revisionNote.trim() && !busy.has(s.id));
  const outdated = new Set([...outdatedFrameShots(ctx, projectId), ...stalePreviewShots(ctx, projectId)]);
  // שוט שהתמונה החדשה שלו כבר בתור / נוצרת עכשיו — לא שולחים שוב (לחיצה חוזרת לא עשתה כלום ונראתה כמו "לא מתייחס")
  const pendingImg = pendingImageShots(ctx, projectId);
  const ready = shots.filter((s) => outdated.has(s.id) && !busy.has(s.id) && !pendingImg.has(s.id) && s.approval !== 'needs_revision');
  if (!toFix.length && !ready.length) {
    const waiting = shots.filter((s) => pendingImg.has(s.id));
    if (waiting.length) {
      const running = waiting.some((s) => pendingImg.get(s.id) === 'running');
      throw new GateError(
        `התיקון כבר בעבודה: תמונה חדשה לשוטים ${waiting.map((s) => s.number).join(', ')} ${running ? 'נוצרת עכשיו בהיגספילד' : 'ממתינה בתור להיגספילד'}. היא תחליף את הישנה כאן ברגע שתעלה — אין צורך ללחוץ שוב.`,
        409,
      );
    }
    throw new GateError('אין שוטים עם הערה שמחכים לתיקון או לתמונה חדשה', 409);
  }
  const batch = uid();
  for (const s of toFix) requestShotFix(ctx, s.id, s.revisionNote, { batch });
  for (const s of ready) if (s.approval !== 'approved') setShotApproval(ctx, s.id, 'approved');
  const regen = ready.length ? regenerateFixedShots(ctx, projectId, ready.map((s) => s.id)) : { count: 0, dispatched: false, error: '' };
  emit(ctx, {
    projectId,
    type: 'project.progress',
    actor: owner(ctx),
    message: `✨ תקן וייצר מחדש: ${toFix.length ? `Claude מתקן שוטים ${toFix.map((s) => s.number).join(', ')}` : ''}${toFix.length && ready.length ? ' · ' : ''}${ready.length ? `תמונה חדשה לשוטים ${ready.map((s) => s.number).join(', ')}` : ''}`,
    payload: { batch, fixing: toFix.map((s) => s.id), regenerating: ready.map((s) => s.id) },
  });
  return { fixing: toFix.length, regenerating: regen.count, dispatched: regen.dispatched, error: regen.error };
}

/** סוף תיקון של שוט בסבב "תקן וייצר מחדש": כשאין עוד תיקונים פתוחים בסבב — תמונה חדשה לכל השוטים שתוקנו בו */
export function finishFixBatch(ctx: Ctx, projectId: string, batch: string, exceptJobId: string) {
  const rows = ctx.db
    .prepare("SELECT id, status, payload FROM jobs WHERE project_id = ? AND type = 'shot.revise' AND json_extract(payload, '$.batch') = ?")
    .all(projectId, batch) as Array<{ id: string; status: string; payload: string }>;
  if (rows.some((r) => r.id !== exceptJobId && (r.status === 'queued' || r.status === 'running'))) return null;
  const outdated = new Set([...outdatedFrameShots(ctx, projectId), ...stalePreviewShots(ctx, projectId)]);
  const ids = [...new Set(rows.map((r) => String(JSON.parse(r.payload)?.shotId ?? '')))].filter((id) => {
    const s = getShot(ctx.db, id);
    return !!s && s.approval === 'approved' && outdated.has(id);
  });
  if (!ids.length) return null;
  const r = regenerateFixedShots(ctx, projectId, ids, 'Claude');
  const nums = ids.map((id) => getShot(ctx.db, id)?.number).filter(Boolean).join(', ');
  emit(ctx, {
    projectId,
    type: 'project.progress',
    actor: 'Claude',
    message: r.count
      ? r.deferred
        ? `השוטים ${nums} תוקנו — התמונה החדשה תישלח לבד ברגע שההרצה הנוכחית בהיגספילד תסתיים`
        : `השוטים ${nums} תוקנו ונשלחו לתמונה חדשה${r.error ? ` (${r.error})` : ''}`
      : `השוטים ${nums} תוקנו, אבל התמונה החדשה לא נשלחה: ${r.error || 'אין תמונה קודמת'}`,
    payload: { batch, shots: ids },
  });
  return r;
}

/** שוטים ש-Claude מתקן עכשיו (משימת shot.revise בתור או רצה) */
export function activeShotFixes(ctx: Ctx, projectId: string): Set<string> {
  const rows = ctx.db
    .prepare("SELECT payload FROM jobs WHERE project_id = ? AND type = 'shot.revise' AND status IN ('queued','running')")
    .all(projectId) as Array<{ payload: string }>;
  return new Set(rows.map((r) => String(JSON.parse(r.payload)?.shotId ?? '')).filter(Boolean));
}

export function approveStoryboard(ctx: Ctx, projectId: string, note = '') {
  const sb = currentStoryboard(ctx.db, projectId);
  if (!sb) throw new GateError('אין סטורי בורד לאישור');
  if (sb.status === 'approved') throw new GateError('הסטורי בורד כבר אושר');
  const shots = listShots(ctx.db, sb.id);
  if (shots.length === 0) throw new GateError('אין שוטים בסטורי בורד');
  // אין צורך לאשר כל שוט לחוד: אישור הסטורי בורד מאשר את כל השוטים. חוסם רק שוט עם הערת תיקון שעוד לא טופלה
  // שוט שכבר נוצרה לו תמונה חדשה אחרי ההערה — ההערה טופלה ולא חוסמת
  const handled = handledRevisionShots(ctx, projectId);
  const unfixed = shots.filter((s) => s.approval === 'needs_revision' && !handled.has(s.id));
  if (unfixed.length) {
    throw new GateError(
      `יש שוטים עם הערת תיקון שעוד לא טופלה (${unfixed.map((s) => s.number).join(', ')}). לחץ "תקן וייצר מחדש" או אשר אותם כמו שהם`,
    );
  }
  const pendingShots = shots.filter((s) => s.approval !== 'approved');
  // נסגר אחרי עריכה: רק לשוטים שהתוכן הוויזואלי שלהם השתנה צריך תמונה (וקליפ) חדשים
  const reopened = ctx.db
    .prepare(
      "SELECT payload FROM events WHERE project_id = ? AND type = 'storyboard.reopened' AND json_extract(payload, '$.storyboardId') = ? ORDER BY created_at DESC LIMIT 1",
    )
    .get(projectId, sb.id) as { payload: string } | undefined;
  const snapshot = reopened ? ((JSON.parse(reopened.payload).snapshot ?? null) as Record<string, string> | null) : null;
  const changed = snapshot ? shots.filter((s) => snapshot[s.id] !== undefined && snapshot[s.id] !== frameSignature(s)) : [];
  return tx(ctx.db, () => {
    if (pendingShots.length) {
      const ok = ctx.db.prepare("UPDATE shots SET approval = 'approved', updated_at = ? WHERE id = ?");
      for (const s of pendingShots) ok.run(ts(ctx), s.id);
    }
    if (changed.length) {
      const { latest } = latestMedia(ctx, projectId);
      const redo = ctx.db.prepare("UPDATE media SET status = 'rejected', note = ?, updated_at = ? WHERE id = ? AND status IN ('ready','approved')");
      for (const s of changed) {
        for (const kind of ['frame', 'clip']) {
          const m = latest.get(`${kind}:${s.id}`);
          // תמונה/קליפ שהועלו אחרי שהשוט שונה כבר מתאימים לתוכן החדש — נשארים
          if (m && m.params?.shotSignature === frameSignature(s)) continue;
          if (m) redo.run('השוט שונה בעריכת הסטורי בורד — צריך גרסה חדשה', ts(ctx), m.id);
        }
      }
      ctx.db.prepare("UPDATE stage_gates SET approved_at = NULL, approved_by = NULL WHERE project_id = ?").run(projectId);
    }
    ctx.db
      .prepare("UPDATE storyboards SET status = 'approved', approved_at = ?, approved_by = ? WHERE id = ?")
      .run(ts(ctx), owner(ctx), sb.id);
    recordApproval(ctx, {
      projectId,
      subjectType: 'storyboard',
      subjectId: sb.id,
      kind: 'internal',
      decision: 'approved',
      by: owner(ctx),
      note,
    });
    emit(ctx, {
      projectId,
      type: 'storyboard.approved',
      actor: owner(ctx),
      message: snapshot
        ? `סטורי בורד v${sb.version} נסגר אחרי עריכה${changed.length ? ` · שוטים ${changed.map((s) => s.number).join(', ')} השתנו וצריכים תמונה חדשה` : ' · בלי שינוי בשוטים, התמונות נשארות'}`
        : `סטורי בורד v${sb.version} אושר (${shots.length} שוטים)`,
      payload: { storyboardId: sb.id, version: sb.version, changedShots: changed.map((s) => s.id) },
    });
    recordFeedback(ctx, projectId, 'storyboard', note, 'approval');
    return getStoryboard(ctx.db, sb.id)!;
  });
}

/**
 * "✓ אשר יצירת תמונות" כשהסטורי בורד פתוח לעריכה: האישור סוגר קודם את העריכה (כמו "🔒 סגור עריכה")
 * ואז מאשר את התמונות — לחיצה אחת, בלי שגיאה "יש לאשר את הסטורי בורד".
 */
export function approveProductionStage(ctx: Ctx, projectId: string, stage: ProductionStage, note = '') {
  if (stage === 'images' && currentStoryboard(ctx.db, projectId)?.status === 'draft') {
    try {
      approveStoryboard(ctx, projectId);
    } catch (e) {
      if (e instanceof GateError) throw new GateError(`אי אפשר לאשר את התמונות עדיין: ${e.message}`);
      throw e;
    }
  }
  return approveStage(ctx, projectId, stage, note);
}

/**
 * "אשר סטורי בורד קיים": לחיצה אחת שמאשרת את הסטורי בורד (אם הוא עוד פתוח), לוקחת את התמונות שכבר בו
 * כתמונות המאושרות, ומאשרת את שלב התמונות — כדי שאפשר יהיה להנפיש. הכל או כלום. לחיצה חוזרת לא עושה כלום.
 */
export function approveExistingBoard(ctx: Ctx, projectId: string) {
  const project = getProject(ctx.db, projectId);
  if (!project) throw new NotFoundError('פרויקט');
  const sb = currentStoryboard(ctx.db, projectId);
  if (!sb) throw new GateError('אין סטורי בורד לאישור');
  if (sb.status === 'approved' && listGates(ctx.db, projectId).images?.approvedAt) return { approved: true, adopted: 0 };
  // תיקון או הרצת תמונות שעוד בדרך היו מחליפים תמונה מאושרת אחרי שההנפשה כבר התחילה
  const busy = ctx.db
    .prepare(
      `SELECT 1 FROM agent_tasks WHERE project_id = ? AND kind = 'hf_unlimited' AND stage = 'images' AND status IN ('queued','running')
       UNION ALL SELECT 1 FROM hf_runs WHERE project_id = ? AND stage = 'images' AND status IN ('queued','running')
       UNION ALL SELECT 1 FROM shot_image_retry WHERE project_id = ? LIMIT 1`,
    )
    .get(projectId, projectId, projectId);
  if (busy || activeShotFixes(ctx, projectId).size) throw new GateError('יש תמונות שעוד נוצרות או מתוקנות — חכה שיסתיימו, או עצור את ההרצה');
  const handled = handledRevisionShots(ctx, projectId);
  const unfixed = listShots(ctx.db, sb.id).filter((s) => s.approval === 'needs_revision' && !handled.has(s.id));
  if (unfixed.length) throw new GateError(`יש שוטים עם הערת תיקון שעוד לא טופלה (${unfixed.map((s) => s.number).join(', ')})`);
  return tx(ctx.db, () => {
    // קודם התמונות ואז האישור: כך אישור הסטורי בורד לא פותח הרצת תמונות לשוטים שכבר יש להם תמונה
    const adopted = adoptBoardImages(ctx, projectId);
    approveProductionStage(ctx, projectId, 'images');
    return { approved: true, adopted };
  });
}

export function reopenStoryboard(ctx: Ctx, projectId: string) {
  const sb = currentStoryboard(ctx.db, projectId);
  if (!sb || sb.status !== 'approved') throw new GateError('אין סטורי בורד מאושר לפתיחה מחדש');
  return tx(ctx.db, () => {
    ctx.db.prepare("UPDATE storyboards SET status = 'draft', approved_at = NULL, approved_by = NULL WHERE id = ?").run(sb.id);
    emit(ctx, {
      projectId,
      type: 'storyboard.reopened',
      actor: owner(ctx),
      message: `סטורי בורד v${sb.version} נפתח מחדש לעריכה (התמונות שנוצרו נשארות)`,
      // חתימה של כל שוט ברגע הפתיחה — בסגירה רק שוט שהשתנה יצטרך תמונה חדשה
      payload: { storyboardId: sb.id, snapshot: Object.fromEntries(listAllShots(ctx.db, sb.id).map((s) => [s.id, frameSignature(s)])) },
    });
    return getStoryboard(ctx.db, sb.id)!;
  });
}

/* ---------------- References ---------------- */

/** רפרנסים ניתנים לניהול גם אחרי אישור הסטורי בורד (שלב 04), אך לא בגרסה שהוחלפה. */
function assertRefsEditable(ctx: Ctx, shotId: string) {
  const shot = getShot(ctx.db, shotId);
  if (!shot) throw new NotFoundError('שוט');
  if (getStoryboard(ctx.db, shot.storyboardId)?.status === 'superseded') {
    throw new GateError('זו גרסת סטורי בורד ישנה — לקריאה בלבד');
  }
  return shot;
}

export function addReference(ctx: Ctx, shotId: string, input: unknown) {
  const shot = assertRefsEditable(ctx, shotId);
  const r = referenceInputSchema.parse(input);
  return tx(ctx.db, () => {
    const id = uid();
    ctx.db
      .prepare(
        `INSERT INTO refs (id, project_id, shot_id, url, image_url, platform, category, description, status, verification, match_score, quality_score, rights_note, origin, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'candidate', ?, ?, ?, ?, 'manual', ?)`,
      )
      .run(
        id,
        shot.projectId,
        shotId,
        r.url,
        r.imageUrl,
        detectPlatform(r.url),
        r.category,
        r.description,
        r.verification,
        r.matchScore,
        r.qualityScore,
        r.rightsNote,
        ts(ctx),
      );
    emit(ctx, {
      projectId: shot.projectId,
      type: 'reference.added',
      actor: owner(ctx),
      message: `נוסף רפרנס לשוט ${shot.number} (${detectPlatform(r.url)})`,
      payload: { referenceId: id, shotId },
    });
    return getRef(ctx.db, id)!;
  });
}

/**
 * תמונה שאוהד צירף לתיקון שוט: רפרנס מאושר של השוט (קטגוריה fix), כדי שתישלח למודל התמונה
 * יחד עם התיקון, ו-Claude יידע עליה כשהוא מתקן את הפרומפט
 */
export function addFixReference(ctx: Ctx, shotId: string, imageUrl: string, note: string) {
  const shot = assertRefsEditable(ctx, shotId);
  return tx(ctx.db, () => {
    const id = uid();
    ctx.db
      .prepare(
        `INSERT INTO refs (id, project_id, shot_id, url, image_url, platform, category, description, status, verification, match_score, quality_score, rights_note, origin, created_at)
         VALUES (?, ?, ?, ?, ?, 'upload', 'fix', ?, 'approved', 'unverified', NULL, NULL, '', 'manual', ?)`,
      )
      .run(id, shot.projectId, shotId, imageUrl, imageUrl, note.trim().slice(0, 500), ts(ctx));
    emit(ctx, {
      projectId: shot.projectId,
      type: 'reference.added',
      actor: owner(ctx),
      message: `צורפה תמונה לתיקון שוט ${shot.number}`,
      payload: { referenceId: id, shotId },
    });
    return getRef(ctx.db, id)!;
  });
}

export function updateReference(ctx: Ctx, refId: string, patch: unknown) {
  const ref = getRef(ctx.db, refId);
  if (!ref) throw new NotFoundError('רפרנס');
  assertRefsEditable(ctx, ref.shotId);
  const p = referencePatchSchema.parse(patch);
  const next = { ...ref, ...p };
  if (p.url) next.platform = detectPlatform(p.url);
  return tx(ctx.db, () => {
    ctx.db
      .prepare(
        `UPDATE refs SET url = ?, image_url = ?, platform = ?, category = ?, description = ?, status = ?, verification = ?,
         match_score = ?, quality_score = ?, rights_note = ? WHERE id = ?`,
      )
      .run(
        next.url,
        next.imageUrl,
        next.platform,
        next.category,
        next.description,
        next.status,
        next.verification,
        next.matchScore,
        next.qualityScore,
        next.rightsNote,
        refId,
      );
    const shot = getShot(ctx.db, ref.shotId);
    const statusMsg = p.status && p.status !== ref.status ? { approved: 'אושר', rejected: 'נפסל', candidate: 'הוחזר למועמד' }[p.status] : null;
    emit(ctx, {
      projectId: ref.projectId,
      type: statusMsg ? `reference.${p.status}` : 'reference.updated',
      actor: owner(ctx),
      message: `רפרנס לשוט ${shot?.number ?? '?'} ${statusMsg ?? 'עודכן'}`,
      payload: { referenceId: refId, shotId: ref.shotId },
    });
    return getRef(ctx.db, refId)!;
  });
}

export function deleteReference(ctx: Ctx, refId: string) {
  const ref = getRef(ctx.db, refId);
  if (!ref) throw new NotFoundError('רפרנס');
  assertRefsEditable(ctx, ref.shotId);
  tx(ctx.db, () => {
    ctx.db.prepare('DELETE FROM refs WHERE id = ?').run(refId);
    emit(ctx, {
      projectId: ref.projectId,
      type: 'reference.deleted',
      actor: owner(ctx),
      message: 'רפרנס נמחק',
      payload: { referenceId: refId },
    });
  });
}

/* ---------------- Jobs & blockers ---------------- */

/** ניסיון חוזר ידני: יוצר משימה חדשה עם אותו payload — הלוג של הקודמת נשמר. */
export function retryJob(ctx: Ctx, jobId: string) {
  const job = getJob(ctx.db, jobId);
  if (!job) throw new NotFoundError('משימה');
  if (job.status !== 'failed' && job.status !== 'cancelled') throw new GateError('ניתן לנסות שוב רק משימה שנכשלה או בוטלה');
  const p = mustProject(ctx, job.projectId);
  if (p.pipelineState === 'stopped') throw new GateError('ה-Pipeline עצור. הפעל אותו מחדש קודם.');
  return tx(ctx.db, () =>
    enqueueJob(ctx, {
      projectId: job.projectId,
      type: job.type,
      payload: job.payload,
      idempotencyKey: `${job.idempotencyKey}:retry:${uid()}`,
      triggeredBy: job.id,
      actor: owner(ctx),
    }),
  );
}

export function cancelJob(ctx: Ctx, jobId: string) {
  const job = getJob(ctx.db, jobId);
  if (!job) throw new NotFoundError('משימה');
  if (job.status !== 'queued' && job.status !== 'running') throw new GateError('המשימה אינה פעילה');
  return tx(ctx.db, () => {
    ctx.db
      .prepare("UPDATE jobs SET status = 'cancelled', finished_at = ?, last_error = 'בוטלה ידנית' WHERE id = ?")
      .run(ts(ctx), jobId);
    emit(ctx, {
      projectId: job.projectId,
      type: 'job.cancelled',
      actor: owner(ctx),
      message: 'משימה בוטלה ידנית',
      payload: { jobId, jobType: job.type },
    });
    return getJob(ctx.db, jobId)!;
  });
}

const stageSchema = z.enum(STAGE_KEYS);

export function addBlocker(ctx: Ctx, projectId: string, input: { stage: StageKey; reason: string }) {
  mustProject(ctx, projectId);
  const stage = stageSchema.parse(input.stage);
  if (!input.reason?.trim()) throw new GateError('יש לפרט את סיבת החסימה', 400);
  return tx(ctx.db, () => {
    const id = uid();
    ctx.db
      .prepare(
        "INSERT INTO blockers (id, project_id, stage, reason, source, created_at) VALUES (?, ?, ?, ?, 'manual', ?)",
      )
      .run(id, projectId, stage, input.reason.trim(), ts(ctx));
    emit(ctx, {
      projectId,
      type: 'blocker.added',
      actor: owner(ctx),
      message: `נוסף חסם: ${input.reason.trim()}`,
      payload: { blockerId: id, stage },
    });
    return id;
  });
}

export function resolveBlocker(ctx: Ctx, blockerId: string) {
  const b = ctx.db.prepare('SELECT * FROM blockers WHERE id = ?').get(blockerId) as any;
  if (!b) throw new NotFoundError('חסם');
  if (b.resolved_at) return;
  tx(ctx.db, () => {
    ctx.db.prepare('UPDATE blockers SET resolved_at = ? WHERE id = ?').run(ts(ctx), blockerId);
    emit(ctx, {
      projectId: b.project_id,
      type: 'blocker.resolved',
      actor: owner(ctx),
      message: `חסם הוסר: ${b.reason}`,
      payload: { blockerId },
    });
  });
}
