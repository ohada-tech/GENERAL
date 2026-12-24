/**
 * עמוד אחד לכל לקוח: קישור קבוע לפרויקט, ובו הסרטון, הסטורי בורד והתסריט, והערות של הלקוח לפי זמן בסרטון.
 * הלקוח רואה רק מה שאוהד פרסם בלחיצה, כצילום מצב: טייק או תסריט חדש לא מגיע אליו עד "עדכן ללקוח".
 * הערות על הסרטון נכנסות לסבב התיקונים (הפתוח, או חדש). המערכת לא שולחת ללקוח כלום.
 */
import crypto from 'node:crypto';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { json, parse, tx, uid } from '../db/db.js';
import { currentStoryboard, getAssetRow, getProject, getScript, listMedia, listScripts, listShots } from '../db/repo.js';
import { latestMedia } from '../workflow/production.js';
import { emit } from '../workflow/events.js';
import { notify } from './notifications.js';
import { addReviewNote, noteLine } from './review-room.js';
import { addRevisionItems, listRevisions, openRevision } from './revisions.js';
import { findShare, shareScript } from './share.js';

export interface PageShot {
  id: string;
  number: number;
  narration: string;
  action: string;
  durationSec: number;
  assetId: string | null;
}
export interface PageContent {
  script: { versionId: string; shareToken: string } | null;
  storyboard: { id: string; shots: PageShot[] } | null;
  video: { mediaId: string; assetId: string } | null;
}
export type PageSection = 'video' | 'storyboard' | 'script';
const SECTIONS: PageSection[] = ['video', 'storyboard', 'script'];
export const SECTION_HE: Record<PageSection, string> = { video: 'הסרטון', storyboard: 'הסטורי בורד', script: 'התסריט' };
export type PageApprovals = Partial<Record<PageSection, { at: string; name: string }>>;

export interface ClientPage {
  token: string;
  projectId: string;
  content: PageContent;
  approvals: PageApprovals;
  active: boolean;
  updatedAt: string;
  viewCount: number;
  lastViewedAt: string | null;
}

const EMPTY: PageContent = { script: null, storyboard: null, video: null };
const map = (r: any): ClientPage => ({
  token: r.token,
  projectId: r.project_id,
  content: parse<PageContent>(r.content, EMPTY),
  approvals: parse<PageApprovals>(r.approvals, {}),
  active: !!r.active,
  updatedAt: r.updated_at,
  viewCount: Number(r.view_count ?? 0),
  lastViewedAt: r.last_viewed_at ?? null,
});

export function getClientPage(ctx: Ctx, projectId: string): ClientPage | null {
  const r = ctx.db.prepare('SELECT * FROM client_pages WHERE project_id = ?').get(projectId);
  return r ? map(r) : null;
}

const cuts = (ctx: Ctx, projectId: string) =>
  listMedia(ctx.db, projectId, 'final').filter((m) => (m.status === 'ready' || m.status === 'approved') && m.assetId);

/** הסטורי בורד כפי שהוא עכשיו במערכת: אותה תמונה שאוהד רואה בכל שוט */
function snapshotStoryboard(ctx: Ctx, projectId: string): PageContent['storyboard'] {
  const sb = currentStoryboard(ctx.db, projectId);
  if (!sb) return null;
  const frames = new Map<string, string>();
  for (const m of latestMedia(ctx, projectId).latest.values()) if (m.kind === 'frame' && m.shotId && m.assetId) frames.set(m.shotId, m.assetId);
  const have = (id: string | null | undefined) => (id && getAssetRow(ctx.db, id) ? id : null);
  return {
    id: sb.id,
    shots: listShots(ctx.db, sb.id).map((s) => ({
      id: s.id,
      number: s.number,
      narration: s.narration,
      action: s.action,
      durationSec: s.durationSec,
      assetId: have(frames.get(s.id)) ?? have(s.previewAssetId),
    })),
  };
}

/** למסך של אוהד: מה אפשר לפרסם, ומה כבר מפורסם */
export function clientPageAdmin(ctx: Ctx, projectId: string) {
  if (!getProject(ctx.db, projectId)) throw new NotFoundError('פרויקט');
  const sb = snapshotStoryboard(ctx, projectId);
  const page = getClientPage(ctx, projectId);
  const videos = cuts(ctx, projectId);
  const sent = ctx.db
    .prepare('SELECT script_version_id AS id FROM share_links WHERE project_id = ? AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1')
    .get(projectId) as { id: string } | undefined;
  return {
    page,
    scripts: listScripts(ctx.db, projectId).map((v) => ({ id: v.id, label: v.label, createdAt: v.createdAt })),
    sentScriptId: sent?.id ?? null,
    storyboard: sb ? { shots: sb.shots.length, withImage: sb.shots.filter((s) => s.assetId).length, changed: !!page?.content.storyboard && json(page.content.storyboard) !== json(sb) } : null,
    videos: videos.map((m, i) => ({ id: m.id, number: videos.length - i, createdAt: m.createdAt })),
  };
}

export function publishClientPage(ctx: Ctx, projectId: string, input: { scriptVersionId?: unknown; storyboard?: unknown; videoMediaId?: unknown }) {
  const p = getProject(ctx.db, projectId);
  if (!p) throw new NotFoundError('פרויקט');
  const before = getClientPage(ctx, projectId);
  const content: PageContent = { ...EMPTY };
  if (input.videoMediaId) {
    const m = cuts(ctx, projectId).find((x) => x.id === String(input.videoMediaId));
    if (!m) throw new NotFoundError('גרסת סרטון');
    content.video = { mediaId: m.id, assetId: m.assetId! };
  }
  if (input.storyboard) {
    content.storyboard = snapshotStoryboard(ctx, projectId);
    if (!content.storyboard) throw new GateError('עוד אין סטורי בורד בפרויקט', 409);
  }
  const version = input.scriptVersionId ? getScript(ctx.db, String(input.scriptVersionId)) : null;
  if (input.scriptVersionId && version?.projectId !== projectId) throw new NotFoundError('גרסת תסריט');
  if (!version && !content.storyboard && !content.video) throw new GateError('בחר לפחות דבר אחד שהלקוח יראה', 400);
  return tx(ctx.db, () => {
    if (version) content.script = { versionId: version.id, shareToken: shareScript(ctx, version.id).token };
    // אישור של הלקוח נשאר רק כשהתוכן שהוא אישר לא השתנה
    const approvals: PageApprovals = {};
    for (const s of SECTIONS) if (before?.approvals[s] && json(before.content[s]) === json(content[s])) approvals[s] = before.approvals[s];
    const now = ctx.now().toISOString();
    ctx.db
      .prepare(
        `INSERT INTO client_pages (project_id, token, content, approvals, active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET content = excluded.content, approvals = excluded.approvals, active = 1, updated_at = excluded.updated_at`,
      )
      .run(projectId, crypto.randomBytes(24).toString('base64url'), json(content), json(approvals), now, now);
    emit(ctx, {
      projectId,
      type: 'client_page.published',
      actor: ctx.config.ownerName,
      message: `עמוד הלקוח ${before ? 'עודכן' : 'נוצר'}: ${SECTIONS.filter((s) => content[s]).map((s) => SECTION_HE[s]).join(', ')}`,
      payload: {},
    });
    return getClientPage(ctx, projectId)!;
  });
}

export function setClientPageActive(ctx: Ctx, projectId: string, active: boolean) {
  const r = ctx.db.prepare('UPDATE client_pages SET active = ? WHERE project_id = ?').run(active ? 1 : 0, projectId);
  if (!r.changes) throw new NotFoundError('עמוד לקוח');
  return getClientPage(ctx, projectId)!;
}

/* ---------- הצד של הלקוח ---------- */

export function findClientPage(ctx: Ctx, token: string): ClientPage | null {
  if (!/^[\w-]{20,64}$/.test(token)) return null;
  const r = ctx.db.prepare('SELECT * FROM client_pages WHERE token = ?').get(token);
  if (!r) return null;
  const page = map(r);
  if (!page.active) throw new GateError('הקישור כבר לא פעיל', 410);
  return page;
}

export function recordClientPageView(ctx: Ctx, page: ClientPage) {
  ctx.db.prepare('UPDATE client_pages SET view_count = view_count + 1, last_viewed_at = ? WHERE token = ?').run(ctx.now().toISOString(), page.token);
  if (page.viewCount === 0) emit(ctx, { projectId: page.projectId, type: 'client_page.viewed', actor: 'לקוח', message: 'הלקוח פתח את עמוד הלקוח', payload: {} });
}

/** רק קבצים שמופיעים בעמוד שפורסם */
export function pageAsset(page: ClientPage, assetId: string): boolean {
  return page.content.video?.assetId === assetId || !!page.content.storyboard?.shots.some((s) => s.assetId === assetId);
}

/** קישור העריכה של התסריט, אם אוהד לא ביטל אותו */
export function scriptEditToken(ctx: Ctx, page: ClientPage): string | null {
  const t = page.content.script?.shareToken;
  if (!t) return null;
  try {
    return findShare(ctx, t) ? t : null;
  } catch {
    return null;
  }
}

/** ההערות שהלקוח כבר שלח על התוכן שמפורסם עכשיו */
export function clientNotes(ctx: Ctx, page: ClientPage) {
  return ctx.db
    .prepare("SELECT media_id AS mediaId, shot_number AS shotNumber, at_sec AS atSec, text, author FROM review_notes WHERE project_id = ? AND author <> '' AND (media_id IS NULL OR media_id = ?) ORDER BY created_at, rowid")
    .all(page.projectId, page.content.video?.mediaId ?? '') as Array<{ mediaId: string | null; shotNumber: number | null; atSec: number | null; text: string; author: string }>;
}

const nameOf = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
const alertKey = (projectId: string) => `attention:client-page:${projectId}`;
const MAX_ITEMS = 40;
const MAX_TOTAL = 300;

export function submitClientNotes(ctx: Ctx, token: string, body: { name?: unknown; items?: unknown }) {
  const page = findClientPage(ctx, token);
  const p = page ? getProject(ctx.db, page.projectId) : null;
  if (!page || !p) throw new NotFoundError('קישור');
  const name = nameOf(body.name);
  const who = name || 'הלקוח';
  const raw = (Array.isArray(body.items) ? body.items.slice(0, MAX_ITEMS) : []) as Array<{ text?: unknown; atSec?: unknown; shotId?: unknown } | null>;
  const items: Array<{ text: string; atSec: number | null; shotId: string | null }> = [];
  for (const r of raw) {
    const text = String(r?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 450);
    if (!r || !text) continue;
    const shotId = r.shotId && page.content.storyboard?.shots.some((s) => s.id === r.shotId) ? String(r.shotId) : null;
    if (r.shotId && !shotId) throw new GateError('הסטורי בורד עודכן בינתיים. יש לרענן את הדף ולשלוח שוב.', 409);
    const at = typeof r.atSec === 'number' && Number.isFinite(r.atSec) && r.atSec >= 0 && r.atSec < 36_000 ? r.atSec : null;
    items.push({ text, atSec: shotId ? null : at, shotId });
  }
  if (!items.length) throw new GateError('כתבו הערה לפני השליחה', 400);
  const had = Number((ctx.db.prepare("SELECT COUNT(*) AS n FROM review_notes WHERE project_id = ? AND author <> ''").get(p.id) as { n: number }).n);
  if (had + items.length > MAX_TOTAL) throw new GateError('נשלחו כבר הרבה הערות בקישור הזה. כתבו לנו ישירות.', 429);

  return tx(ctx.db, () => {
    const video = page.content.video;
    const forVideo: Array<{ id: string; line: string }> = [];
    for (const it of items) {
      // שוט שנמחק מאז הפרסום: ההערה נשמרת בלי הקישור לשוט, עם המספר בטקסט
      const alive = it.shotId && ctx.db.prepare('SELECT 1 FROM shots WHERE id = ? AND project_id = ?').get(it.shotId, p.id);
      const num = page.content.storyboard?.shots.find((s) => s.id === it.shotId)?.number;
      const n = addReviewNote(ctx, p.id, {
        mediaId: it.shotId ? null : (video?.mediaId ?? null),
        shotId: alive ? it.shotId : null,
        kind: it.shotId ? 'shot' : it.atSec != null ? 'frame' : 'general',
        atSec: it.atSec,
        text: it.shotId && !alive ? `שוט ${num}: ${it.text}` : it.text,
      });
      ctx.db.prepare('UPDATE review_notes SET author = ? WHERE id = ?').run(who, n.id);
      if (video && !it.shotId) forVideo.push({ id: n.id, line: noteLine({ ...n, kind: n.kind === 'frame' ? 'general' : n.kind }) });
    }
    let round: number | null = null;
    if (forVideo.length) {
      const lines = forVideo.map((x) => x.line).join('\n');
      const open = listRevisions(ctx, p.id).find((r) => !r.closedAt);
      // סבב מכיל עד 100 שורות; מעבר לזה ההערות נשארות בחדר התיקונים ולא נבלעות
      if (!open || open.items.length + forVideo.length <= 100) {
        const r = open ? addRevisionItems(ctx, open.id, lines) : openRevision(ctx, p.id, { notes: lines, source: 'הלקוח' });
        round = r.number;
        for (const x of forVideo) ctx.db.prepare('UPDATE review_notes SET revision_id = ? WHERE id = ?').run(r.id, x.id);
      }
    }
    const what = items.length === 1 ? 'הערה אחת' : `${items.length} הערות`;
    emit(ctx, { projectId: p.id, type: 'client_page.notes', actor: who, message: `הלקוח שלח ${what} בעמוד הלקוח${round ? ` (סבב תיקונים ${round})` : ''}`, payload: { count: items.length } });
    alert(ctx, p.id, `💬 הלקוח שלח ${what} · ${p.name}`, `${who}: ${items[0].text}${items.length > 1 ? ` (ועוד ${items.length - 1})` : ''}`);
    return { ok: true, count: items.length };
  });
}

export function approveClientSection(ctx: Ctx, token: string, body: { section?: unknown; name?: unknown }) {
  const page = findClientPage(ctx, token);
  const p = page ? getProject(ctx.db, page.projectId) : null;
  if (!page || !p) throw new NotFoundError('קישור');
  const section = SECTIONS.find((s) => s === body.section);
  if (!section || !page.content[section]) throw new GateError('אין מה לאשר כאן', 400);
  if (page.approvals[section]) return { ok: true };
  return tx(ctx.db, () => {
    const name = nameOf(body.name);
    const at = ctx.now().toISOString();
    ctx.db.prepare('UPDATE client_pages SET approvals = ? WHERE token = ?').run(json({ ...page.approvals, [section]: { at, name } }), token);
    // נרשם כמילה של הלקוח. שום שלב לא מתקדם לבד: אוהד מחליט
    emit(ctx, { projectId: p.id, type: 'client_page.approved', actor: name || 'הלקוח', message: `הלקוח אישר את ${SECTION_HE[section]} בעמוד הלקוח`, payload: { section } });
    alert(ctx, p.id, `✅ הלקוח אישר את ${SECTION_HE[section]} · ${p.name}`, `${name || 'הלקוח'} אישר בעמוד הלקוח.`);
    return { ok: true };
  });
}

function alert(ctx: Ctx, projectId: string, title: string, body: string) {
  notify(ctx, { projectId, kind: 'approval_needed', title, body, link: `/projects/${projectId}/review`, dedupeKey: `${alertKey(projectId)}:${uid()}` });
}
