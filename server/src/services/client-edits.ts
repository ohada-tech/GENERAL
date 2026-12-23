/**
 * עריכה ידנית של הלקוח בקישור התסריט (אוהד 13.12): הלקוח משנה את הנוסח בתוך המסמך ושולח.
 * שום דבר לא משתנה בתסריט עצמו: השינויים נכנסים ל"הערות לקוח" כהצעה שמחכה לאוהד,
 * והוא קולט אותם כמו שהם (גרסה חדשה, מילה במילה) או שולח ל-ChatGPT לתיקון.
 */
import { whyNotAdoptable } from '@apos/shared';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { json, tx, uid } from '../db/db.js';
import { getProject, getScript } from '../db/repo.js';
import { saveScriptVersion } from '../workflow/commands.js';
import { emit } from '../workflow/events.js';
import { cleanItems, editText, getFeedbackImport, scenesFor, withClientEdits, type FeedbackImport, type FeedbackItem } from './client-feedback.js';
import { notify } from './notifications.js';
import { findShare } from './share.js';
import { cachedTranslation } from './translate.js';

const FIELDS = ['narration', 'onScreenText', 'visualAction'] as const;
type Field = (typeof FIELDS)[number];

export interface ClientEditsBody {
  name?: unknown;
  note?: unknown;
  edits?: unknown;
}

const MAX = { name: 80, note: 4000, value: 3000, edits: 300 };
const tidy = (s: unknown, max: number) => String(s ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);
const same = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim();
const alertKey = (importId: string) => `attention:client-edit:${importId}`;

const closeAlerts = (ctx: Ctx, importId: string) =>
  ctx.db.prepare("UPDATE notifications SET read_at = ? WHERE read_at IS NULL AND dedupe_key LIKE ? || ':%'").run(ctx.now().toISOString(), alertKey(importId));

export function submitClientEdits(ctx: Ctx, token: string, body: ClientEditsBody) {
  const link = findShare(ctx, token);
  if (!link) throw new NotFoundError('קישור');
  const v = getScript(ctx.db, link.scriptVersionId);
  const p = v ? getProject(ctx.db, v.projectId) : null;
  if (!v || !p) throw new NotFoundError('תסריט');

  // קישור בשפה אחרת: הלקוח ערך תרגום, ולכן זו הצעה לשינוי ולא נוסח שנכנס לתסריט המקורי
  const translated = link.lang ? cachedTranslation(ctx, v.id, link.lang) : null;
  const shown = translated ?? v.content;
  const author = tidy(body.name, MAX.name).replace(/\s+/g, ' ');
  const who = author || 'הלקוח';
  const raw = Array.isArray(body.edits) ? body.edits.slice(0, MAX.edits) : [];

  const edits: Array<{ i: number; field: Field; value: string }> = [];
  for (const e of raw as Array<{ i?: unknown; id?: unknown; field?: unknown; value?: unknown } | null>) {
    const field = FIELDS.find((f) => f === e?.field);
    if (!e || !field) continue;
    // לפי מזהה הסצנה: אם התסריט עודכן בזמן שהלקוח ערך, השינוי עדיין מגיע לסצנה הנכונה
    let i = Number(e.i);
    if (shown.scenes[i]?.id !== e.id) i = shown.scenes.findIndex((s) => s.id === e.id);
    if (i < 0) throw new GateError('התסריט עודכן בינתיים. יש לרענן את הדף ולשלוח שוב.', 409);
    edits.push({ i, field, value: tidy(e.value, MAX.value) });
  }
  const note = tidy(body.note, MAX.note);

  return tx(ctx.db, () => {
    // שליחה נוספת לפני שאוהד טיפל מצטרפת לאותה הצעה. אם כבר רץ עליה תיקון, נפתחת חדשה כדי שכלום לא ייבלע
    const open = ctx.db
      .prepare(
        `SELECT id FROM client_feedback f WHERE f.project_id = ? AND f.about_version_id = ? AND f.source = 'link' AND f.status = 'draft'
           AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.project_id = f.project_id AND j.type = 'script.revise' AND j.status IN ('queued','running') AND instr(j.payload, f.id) > 0)
         ORDER BY f.created_at DESC LIMIT 1`,
      )
      .get(p.id, v.id) as { id: string } | undefined;
    const before = open ? getFeedbackImport(ctx, open.id)! : null;
    let items: FeedbackItem[] = before?.items ?? [];
    let changed = 0;

    for (const e of edits) {
      const was = shown.scenes[e.i][e.field];
      const mine = (it: FeedbackItem) => it.author === author && it.field === e.field && it.scenes.length === 1 && it.scenes[0] === e.i;
      const prev = items.find(mine);
      if (prev && prev.value === e.value) continue; // אותו נוסח שכבר נשלח: ההחלטות של אוהד עליו נשארות
      const reverted = same(e.value, was);
      if (!prev && reverted) continue;
      items = items.filter((it) => !mine(it));
      changed++;
      if (reverted) continue; // הלקוח החזיר לנוסח המקורי
      items.push({
        id: uid(),
        kind: translated ? 'suggestion' : 'edit',
        author,
        quote: was,
        text: `${editText(who, e.field, e.value)}${translated ? ' (בתרגום שנשלח אליו)' : ''}`,
        scenes: [e.i],
        include: true,
        field: e.field,
        value: e.value,
      });
    }
    if (note && !items.some((it) => it.kind === 'note' && it.author === author && it.text === note)) {
      items.push({ id: uid(), kind: 'note', author, quote: '', text: note, scenes: scenesFor(v.content, '', note), include: true });
      changed++;
    }
    if (!changed) {
      if (before) return { ok: true, count: 0 };
      throw new GateError('לא נמצאו שינויים לשליחה', 400);
    }

    const at = ctx.now().toISOString();
    const id = before?.id ?? uid();
    const names = [...new Set(items.map((it) => it.author).filter(Boolean))].join(', ');
    items.sort((a, b) => (a.scenes[0] ?? 999) - (b.scenes[0] ?? 999));
    if (before && !items.length) {
      ctx.db.prepare('DELETE FROM client_feedback WHERE id = ?').run(id);
      closeAlerts(ctx, id);
      return { ok: true, count: changed };
    }
    if (before) {
      ctx.db.prepare('UPDATE client_feedback SET items = ?, base_version_id = ?, source_name = ?, review = NULL, received_at = ? WHERE id = ?').run(json(items), v.id, names, at, id);
    } else {
      ctx.db
        .prepare(
          `INSERT INTO client_feedback (id, project_id, base_version_id, source, source_name, detected_label, items, status, created_at, received_at, about_version_id)
           VALUES (?, ?, ?, 'link', ?, ?, ?, 'draft', ?, ?, ?)`,
        )
        .run(id, p.id, v.id, names, v.label, json(items), at, at, v.id);
    }
    const what = items.length === 1 ? 'שינוי אחד' : `${items.length} שינויים`;
    emit(ctx, { projectId: p.id, type: 'script.client_words', actor: who, message: `הלקוח ערך את התסריט v${v.label} בקישור: ${what}`, payload: { scriptVersionId: v.id, feedbackId: id } });
    closeAlerts(ctx, id);
    notify(ctx, {
      projectId: p.id,
      kind: 'approval_needed',
      title: `✏️ הלקוח ערך את התסריט · ${p.name}`,
      body: `${who}: ${what} ב-v${v.label}. התסריט לא השתנה, השינויים מחכים לאישור שלך ב"הערות לקוח".`,
      link: `/projects/${p.id}/script`,
      dedupeKey: `${alertKey(id)}:${at}:${uid()}`,
    });
    return { ok: true, count: changed };
  });
}

/** "קלוט את הנוסח של הלקוח": גרסה חדשה עם המילים שלו בדיוק, בלי מודל */
export function adoptClientEdits(ctx: Ctx, importId: string, input: { items?: FeedbackItem[]; baseVersionId?: string }): FeedbackImport {
  const imp = getFeedbackImport(ctx, importId);
  if (!imp) throw new NotFoundError('ייבוא הערות');
  if (imp.status === 'applied') throw new GateError('ההערות כבר הוחלו על התסריט', 409);
  const base = getScript(ctx.db, input.baseVersionId || imp.baseVersionId);
  if (!base || base.projectId !== imp.projectId) throw new NotFoundError('גרסת תסריט');
  const items = cleanItems(input.items ?? imp.items, base.content.scenes.length);
  const why = whyNotAdoptable(items);
  if (why) throw new GateError(why, 400);
  // דוח ה-QA נכתב על הנוסח הקודם
  const { qa: _qa, ...content } = withClientEdits(base.content, items);
  return tx(ctx.db, () => {
    const v = saveScriptVersion(ctx, imp.projectId, { content, parentId: base.id, changeNote: `נוסח שהלקוח ערך (על בסיס v${base.label})` });
    ctx.db.prepare("UPDATE client_feedback SET items = ?, base_version_id = ?, result_version_id = ?, status = 'applied' WHERE id = ?").run(json(items), base.id, v.id, importId);
    closeAlerts(ctx, importId);
    return getFeedbackImport(ctx, importId)!;
  });
}

export { closeAlerts as closeClientEditAlerts };
