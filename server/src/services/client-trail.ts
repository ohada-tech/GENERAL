/**
 * מעקב מול הלקוח (אוהד 14.12: "איזה גרסה נשלחה ללקוח ואיזה גרסה מתוקנת לאחר הערות לקוח — שהכל יהיה כתוב").
 * הכול נגזר ממה שכבר נשמר במערכת — קישורי "שלח ללקוח" (share_links), הערות לקוח (client_feedback),
 * אישורי לקוח (approvals) ו"נוסח שהלקוח ערך" — ובנוסף "סומן כנשלח" ידנית (script_sends) לשליחה מחוץ למערכת.
 */
import type { ScriptContent } from '@apos/shared';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { uid } from '../db/db.js';
import { getScript, listApprovals, listScripts } from '../db/repo.js';
import { emit } from '../workflow/events.js';
import { clientVersionNo } from './share.js';

export interface TrailSend {
  id: string;
  /** 'link' = קישור "שלח ללקוח"; אחרת איך נשלח (וואטסאפ / Word / מייל / אחר) */
  via: string;
  note: string;
  at: string;
  /** המסמך שנשלח (Google Docs) */
  url?: string;
  /** רק בקישור */
  lang?: string | null;
  views?: number;
  lastViewedAt?: string | null;
  revoked?: boolean;
}

export interface TrailFeedback {
  id: string;
  source: string;
  sourceName: string;
  count: number;
  at: string;
  status: string;
  resultVersionId: string | null;
  resultLabel: string | null;
  /** גרסה שנשלחה ללקוח אחרי ההערות (כשהתיקון נעשה בלי "החל הערות") */
  laterSent: string | null;
}

/** מה שהלקוח אמר או כתב על הגרסה, במילים שלו */
export interface ClientWords {
  id: string;
  at: string;
  source: string;
  sourceName: string;
  /** ההודעה המלאה (הודעה כתובה או הקלטה קצרה של הלקוח לבד); אחרת null ומוצגים הקטעים */
  text: string | null;
  notes: Array<{ words: string; scenes: number[] }>;
}

export interface VersionTrail {
  /** מספר הגרסה אצל הלקוח (1, 2…) — לפי סדר השליחה */
  clientNo: number | null;
  sends: TrailSend[];
  /** הנוסח כפי שנשלח, אם הגרסה נערכה במקום אחרי השליחה (אחרת null — התוכן של הגרסה הוא מה שנשלח) */
  asSent: ScriptContent | null;
  /** הערות לקוח שהתקבלו על הגרסה הזו */
  feedback: TrailFeedback[];
  words: ClientWords[];
  /** הגרסה הזו היא תיקון לפי הערות לקוח / נוסח שהלקוח ערך */
  fixOf: { versionId: string; label: string; kind: 'feedback' | 'client_edit' } | null;
  /** הגרסה הקודמת שנשלחה ללקוח בשושלת של הגרסה הזו, והאם בדרך יש תיקון לפי הערות לקוח */
  after: { versionId: string; label: string; clientNo: number | null; viaFeedback: boolean } | null;
  clientDecision: { decision: 'approved' | 'changes_requested'; at: string; note: string } | null;
}

export interface TrailEvent {
  at: string;
  kind: 'sent' | 'viewed' | 'feedback' | 'fixed' | 'client_edit' | 'client_approved' | 'client_changes';
  versionId: string;
  label: string;
  text: string;
}

const VIA_LABEL: Record<string, string> = { link: 'קישור', whatsapp: 'וואטסאפ', word: 'Word', email: 'מייל', gdoc: 'Google Docs', other: '' };
const SOURCE_LABEL: Record<string, string> = { gdoc: 'Google Doc', docx: 'Word', text: 'טקסט', call: 'שיחה', link: 'עריכה בקישור' };

const ISRAEL = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'medium' });

/** שעת ההקלטה מתוך שם קובץ של וואטסאפ: "WhatsApp Ptt 2026-12-13 at 14.45.02.ogg" (שעון ישראל) */
export function recordedAt(name: string): string | null {
  const m = name.match(/(\d{4})-(\d{2})-(\d{2}) at (\d{1,2})\.(\d{2})(?:\.(\d{2}))?/);
  if (!m) return null;
  const utc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
  if (Number.isNaN(utc)) return null;
  const offset = Date.parse(`${ISRAEL.format(new Date(utc)).replace(' ', 'T')}Z`) - utc;
  return new Date(utc - offset).toISOString();
}

/** הקלטה קצרה של דובר אחד = הודעה קולית של הלקוח: מציגים את כולה, בלי שעות ותוויות דובר */
function voiceNote(transcript: string): string | null {
  if (transcript.length > 1500 || /דובר 2:/.test(transcript)) return null;
  return transcript.replace(/^\[[\d:]+\] דובר \d+: /gm, '').trim() || null;
}

export function viaLabel(via: string) {
  return VIA_LABEL[via] ?? via;
}

export function clientTrail(ctx: Ctx, projectId: string) {
  const versions = listScripts(ctx.db, projectId);
  const byId = new Map(versions.map((v) => [v.id, v]));
  const trail: Record<string, VersionTrail> = {};
  const get = (id: string) =>
    (trail[id] ??= { clientNo: null, sends: [], asSent: null, feedback: [], words: [], fixOf: null, after: null, clientDecision: null });

  const links = ctx.db.prepare('SELECT * FROM share_links WHERE project_id = ? ORDER BY created_at').all(projectId) as any[];
  for (const l of links) {
    if (!byId.has(l.script_version_id)) continue;
    // קישור שבוטל בלי שנפתח — לא נחשב כשליחה (כמו המספור בדף של הלקוח)
    if (l.revoked_at && !Number(l.view_count)) continue;
    get(l.script_version_id).sends.push({
      id: l.token.slice(0, 8),
      via: 'link',
      note: '',
      at: l.created_at,
      lang: l.lang ?? null,
      views: Number(l.view_count ?? 0),
      lastViewedAt: l.last_viewed_at ?? null,
      revoked: !!l.revoked_at,
    });
  }
  const manual = ctx.db.prepare('SELECT s.*, v.doc_url FROM script_sends s LEFT JOIN script_versions v ON v.id = s.script_version_id WHERE s.project_id = ? ORDER BY s.sent_at').all(projectId) as any[];
  for (const m of manual) {
    if (!byId.has(m.script_version_id)) continue;
    get(m.script_version_id).sends.push({ id: m.id, via: m.via || 'other', note: m.note ?? '', at: m.sent_at, ...(m.via === 'gdoc' && m.doc_url ? { url: m.doc_url } : {}) });
  }

  // מספר אצל הלקוח: לפי השליחה הראשונה של כל גרסה
  const firstSent = Object.entries(trail)
    .filter(([, t]) => t.sends.length)
    .map(([id, t]) => ({ id, first: t.sends.reduce((a, s) => (s.at < a ? s.at : a), t.sends[0].at) }))
    .sort((a, b) => a.first.localeCompare(b.first) || a.id.localeCompare(b.id));
  firstSent.forEach((r, i) => {
    trail[r.id].clientNo = i + 1;
    trail[r.id].sends.sort((a, b) => a.at.localeCompare(b.at));
  });

  // העריכה הראשונה אחרי השליחה שומרת את הנוסח שיצא ללקוח
  const edits = ctx.db.prepare("SELECT payload, created_at FROM events WHERE project_id = ? AND type = 'script.version_updated' ORDER BY created_at, rowid").all(projectId) as any[];
  for (const e of edits) {
    try {
      const p = JSON.parse(e.payload) as { scriptVersionId?: string; before?: ScriptContent };
      const s = p.scriptVersionId ? trail[p.scriptVersionId] : undefined;
      if (s?.sends.length && p.before && !s.asSent && e.created_at >= s.sends[0].at) s.asSent = p.before;
    } catch {
      /* אירוע פגום — מתעלמים */
    }
  }

  const fb = ctx.db.prepare('SELECT * FROM client_feedback WHERE project_id = ? ORDER BY created_at').all(projectId) as any[];
  const sentOrder = Object.entries(trail).flatMap(([id, t]) => t.sends.map((s) => ({ id, at: s.at }))).sort((a, b) => a.at.localeCompare(b.at));
  const transcripts = new Map((ctx.db.prepare('SELECT id, transcript FROM client_calls WHERE project_id = ?').all(projectId) as any[]).map((c) => [c.id, String(c.transcript)]));
  const seenWords = new Set<string>();
  for (const f of fb) {
    const at: string = f.received_at || (f.source === 'call' ? recordedAt(f.source_name ?? '') : null) || f.created_at;
    // הודעה או הקלטה מדברת על מה שהיה אצל הלקוח באותו רגע, לא על הגרסה האחרונה במערכת. במסמך הגרסה כתובה בקובץ
    const atClient = f.source === 'call' || f.source === 'text' ? sentOrder.filter((s) => s.at <= at).pop()?.id : undefined;
    const about = [f.about_version_id, atClient, f.base_version_id].find((id) => id && byId.has(id)) as string | undefined;
    if (!about) continue;
    let count = 0;
    try {
      const items = JSON.parse(f.items || '[]') as Array<{ include?: boolean; text?: string; quote?: string; scenes?: number[] }>;
      count = items.filter((i) => i.include !== false).length;
      const scenes = byId.get(about)!.content.scenes.length;
      const notes = items
        .map((i) => ({ words: String((f.source === 'call' && i.quote) || i.text || '').trim(), scenes: (i.scenes ?? []).filter((n) => n < scenes) }))
        .filter((n) => n.words);
      const text = f.call_id ? voiceNote(transcripts.get(f.call_id) ?? '') : f.source === 'text' || f.source === 'call' ? notes.map((n) => n.words).join('\n') : null;
      // אותו קובץ שיובא פעמיים מוצג פעם אחת
      const key = `${about}|${text ?? notes.map((n) => n.words).join('|')}`;
      if (notes.length && !seenWords.has(key)) {
        seenWords.add(key);
        get(about).words.push({ id: f.id, at, source: f.source, sourceName: f.source_name ?? '', text, notes });
      }
    } catch {
      /* פריטים פגומים — בלי מספר */
    }
    const result = f.result_version_id ? byId.get(f.result_version_id) : undefined;
    const later = sentOrder.find((s) => s.at > at && s.id !== about);
    get(about).feedback.push({
      id: f.id,
      source: f.source,
      sourceName: f.source_name ?? '',
      count,
      at,
      status: f.status,
      resultVersionId: result?.id ?? null,
      resultLabel: result?.label ?? null,
      laterSent: later ? byId.get(later.id)!.label : null,
    });
    if (result) get(result.id).fixOf = { versionId: about, label: byId.get(about)!.label, kind: 'feedback' };
  }
  for (const v of versions) {
    if (v.changeNote.startsWith('נוסח שהלקוח ערך') && v.parentId && byId.has(v.parentId) && !trail[v.id]?.fixOf) {
      get(v.id).fixOf = { versionId: v.parentId, label: byId.get(v.parentId)!.label, kind: 'client_edit' };
    }
  }

  const approvals = listApprovals(ctx.db, projectId).filter((a) => a.subjectType === 'script_version' && a.kind === 'client');
  for (const a of approvals) {
    if (!byId.has(a.subjectId)) continue;
    const t = get(a.subjectId);
    if (!t.clientDecision || t.clientDecision.at < a.createdAt) t.clientDecision = { decision: a.decision, at: a.createdAt, note: a.note };
  }

  // שושלת: הגרסה הקודמת שנשלחה ללקוח (לפני הגרסה הזו), והאם בדרך היה תיקון לפי הערות לקוח
  for (const v of versions) {
    let viaFeedback = !!trail[v.id]?.fixOf;
    let cur = v.parentId ? byId.get(v.parentId) : undefined;
    const seen = new Set([v.id]);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      const t = trail[cur.id];
      if (t?.sends.length) {
        get(v.id).after = { versionId: cur.id, label: cur.label, clientNo: t.clientNo, viaFeedback };
        break;
      }
      if (t?.fixOf) viaFeedback = true;
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
  }

  // יומן כרונולוגי לפרויקט
  const events: TrailEvent[] = [];
  for (const [id, t] of Object.entries(trail)) {
    const label = byId.get(id)!.label;
    for (const s of t.sends) {
      const how = viaLabel(s.via);
      events.push({
        at: s.at,
        kind: 'sent',
        versionId: id,
        label,
        text: `נשלחה ללקוח v${label}${t.clientNo ? ` (גרסה ${t.clientNo} אצל הלקוח)` : ''}${how ? ` · ${how}` : ''}${s.lang ? ` · ${s.lang === 'en' ? 'אנגלית' : 'עברית'}` : ''}${s.note ? ` · ${s.note}` : ''}${s.revoked ? ' · הקישור בוטל' : ''}`,
      });
      if (s.via === 'link' && s.lastViewedAt) {
        events.push({ at: s.lastViewedAt, kind: 'viewed', versionId: id, label, text: `הלקוח פתח את v${label}${s.views && s.views > 1 ? ` (${s.views} פעמים)` : ''}` });
      }
    }
    for (const f of t.feedback) {
      events.push({
        at: f.at,
        kind: 'feedback',
        versionId: id,
        label,
        text: `התקבלו הערות לקוח על v${label}${f.count ? ` · ${f.count} הערות` : ''}${SOURCE_LABEL[f.source] ? ` · ${SOURCE_LABEL[f.source]}` : ''}${f.resultLabel ? ` ← תוקן ב-v${f.resultLabel}` : f.laterSent ? ` · אחריהן נשלחה v${f.laterSent}` : f.status === 'draft' ? ' · ממתין לתיקון' : ''}`,
      });
    }
    if (t.fixOf) {
      const v = byId.get(id)!;
      events.push({
        at: v.createdAt,
        kind: t.fixOf.kind === 'feedback' ? 'fixed' : 'client_edit',
        versionId: id,
        label,
        text: t.fixOf.kind === 'feedback' ? `v${label} — תיקון לפי הערות הלקוח על v${t.fixOf.label}` : `v${label} — הנוסח שהלקוח ערך (על בסיס v${t.fixOf.label})`,
      });
    }
  }
  for (const a of approvals) {
    const v = byId.get(a.subjectId);
    if (!v) continue;
    events.push({
      at: a.createdAt,
      kind: a.decision === 'approved' ? 'client_approved' : 'client_changes',
      versionId: v.id,
      label: v.label,
      text: a.decision === 'approved' ? `הלקוח אישר את v${v.label}` : `הלקוח ביקש שינויים ב-v${v.label}${a.note ? `: ${a.note}` : ''}`,
    });
  }
  events.sort((a, b) => b.at.localeCompare(a.at));
  return { versions: trail, events };
}

/** רישום מה שהלקוח כתב או הקליט (וואטסאפ, שיחה) על גרסה מסוימת — לרקורד בלבד, לא מפעיל תיקון */
export function recordClientWords(ctx: Ctx, versionId: string, input: { text?: string; at?: string; name?: string; source?: string; scenes?: number[]; resultVersionId?: string }) {
  const v = getScript(ctx.db, versionId);
  if (!v) throw new NotFoundError('גרסת תסריט');
  const text = String(input.text ?? '').trim().slice(0, 8000);
  if (!text) throw new GateError('חסר מה שהלקוח כתב', 400);
  const at = input.at ? new Date(input.at) : ctx.now();
  if (Number.isNaN(at.getTime())) throw new GateError('תאריך לא תקין', 400);
  const result = input.resultVersionId ? getScript(ctx.db, input.resultVersionId) : null;
  if (input.resultVersionId && result?.projectId !== v.projectId) throw new NotFoundError('גרסת התיקון');
  const source = input.source === 'call' ? 'call' : 'text';
  const scenes = (Array.isArray(input.scenes) ? input.scenes : []).filter((n) => Number.isInteger(n) && n >= 0 && n < v.content.scenes.length);
  const id = uid();
  ctx.db
    .prepare(
      `INSERT INTO client_feedback (id, project_id, base_version_id, result_version_id, source, source_name, items, status, created_at, received_at, about_version_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'applied', ?, ?, ?)`,
    )
    .run(id, v.projectId, v.id, result?.id ?? null, source, String(input.name ?? '').slice(0, 300), JSON.stringify([{ id: uid(), kind: 'note', author: '', quote: '', text, scenes, include: true }]), ctx.now().toISOString(), at.toISOString(), v.id);
  emit(ctx, { projectId: v.projectId, type: 'script.client_words', actor: ctx.config.ownerName, message: `נרשם מה שהלקוח כתב על v${v.label}`, payload: { scriptVersionId: v.id, feedbackId: id } });
  return { id };
}

const VIAS = new Set(['whatsapp', 'word', 'email', 'gdoc', 'other']);

/** הקישור לתסריט ב-Google Docs, ומספר הגרסה שהלקוח יראה בהודעה */
export function getDocLink(ctx: Ctx, versionId: string) {
  const v = getScript(ctx.db, versionId);
  if (!v) throw new NotFoundError('גרסת תסריט');
  const r = ctx.db.prepare('SELECT doc_url FROM script_versions WHERE id = ?').get(v.id) as { doc_url: string };
  return { url: r.doc_url, clientNo: clientVersionNo(ctx, v.projectId, v.id) };
}

export function setDocLink(ctx: Ctx, versionId: string, input: string) {
  const url = input.trim();
  if (url && !/^https:\/\/(docs\.google\.com\/document\/|drive\.google\.com\/)[^\s<>"']{5,500}$/.test(url)) throw new GateError('זה לא קישור למסמך ב-Google Docs', 400);
  const r = ctx.db.prepare('UPDATE script_versions SET doc_url = ? WHERE id = ?').run(url, versionId);
  if (!r.changes) throw new NotFoundError('גרסת תסריט');
  return getDocLink(ctx, versionId);
}

/** "סמן כנשלח ללקוח" — לשליחה מחוץ למערכת (וואטסאפ, Word, מייל). נרשם גם בהיסטוריה של הפרויקט. */
export function markSent(ctx: Ctx, versionId: string, input: { via?: string; note?: string; at?: string }) {
  const v = getScript(ctx.db, versionId);
  if (!v) throw new NotFoundError('גרסת תסריט');
  const via = VIAS.has(String(input.via)) ? String(input.via) : 'other';
  const note = String(input.note ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  let at = ctx.now().toISOString();
  if (input.at) {
    const d = new Date(input.at);
    if (Number.isNaN(d.getTime())) throw new GateError('תאריך לא תקין', 400);
    if (d.getTime() > ctx.now().getTime() + 60_000) throw new GateError('תאריך השליחה בעתיד', 400);
    at = d.toISOString();
  }
  const id = uid();
  ctx.db
    .prepare('INSERT INTO script_sends (id, project_id, script_version_id, via, note, sent_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, v.projectId, v.id, via, note, at);
  const how = viaLabel(via);
  emit(ctx, {
    projectId: v.projectId,
    type: 'script.sent_marked',
    actor: ctx.config.ownerName,
    message: `סומן: התסריט v${v.label} נשלח ללקוח${how ? ` (${how})` : ''}${note ? ` · ${note}` : ''}`,
    payload: { scriptVersionId: v.id, sendId: id, via },
  });
  return { id };
}

/** ביטול סימון ידני (סומן בטעות). קישורי "שלח ללקוח" מבוטלים בחלון השליחה, לא כאן. */
export function unmarkSent(ctx: Ctx, versionId: string, sendId: string) {
  const r = ctx.db.prepare('SELECT * FROM script_sends WHERE id = ? AND script_version_id = ?').get(sendId, versionId) as any;
  if (!r) throw new NotFoundError('סימון שליחה');
  ctx.db.prepare('DELETE FROM script_sends WHERE id = ?').run(sendId);
  const v = getScript(ctx.db, versionId);
  emit(ctx, {
    projectId: r.project_id,
    type: 'script.sent_unmarked',
    actor: ctx.config.ownerName,
    message: `בוטל הסימון "נשלח ללקוח" של v${v?.label ?? '?'}`,
    payload: { scriptVersionId: versionId },
  });
  return { removed: true };
}
