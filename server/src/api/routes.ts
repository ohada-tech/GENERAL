import type { FastifyInstance } from 'fastify';
import type { MultipartFile } from '@fastify/multipart';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { now, tx, uid } from '../db/db.js';
import {
  currentStoryboard,
  getAssetRow,
  getProject,
  getScript,
  getShot,
  listApprovals,
  listAssets,
  listAttempts,
  listComments,
  listEvents,
  listJobs,
  listRefsForStoryboard,
  listDeletedScripts,
  listScriptNotes,
  listScripts,
  listAllShots,
  listShots,
  listMedia,
  listStoryboards,
  mapNotification,
} from '../db/repo.js';
import { describeProviders } from '../providers/registry.js';
import { dashboard, projectCover, projectState, siblingProjects } from '../services/views.js';
import { usageFor } from '../services/usage.js';
import { autoLogo, hideLogo } from '../services/logo.js';
import * as rev from '../services/revisions.js';
import * as trail from '../services/client-trail.js';
import * as review from '../services/review-room.js';
import * as hf from '../services/hf-runs.js';
import { reportHfItem, type HfItemReport } from '../services/hf-ledger.js';
import { qaRunning } from '../services/auto-qa.js';
import { dismissStageHint } from '../services/stage-hint.js';
import { approveRest, restToApprove } from '../services/approve-rest.js';
import * as agent from '../services/agent-tasks.js';
import * as act from '../services/actions.js';
import { runNextStep } from '../services/next-step.js';
import { runningNow } from '../services/running.js';
import * as secrets from '../services/secrets.js';
import * as learning from '../services/learning.js';
import * as knowledge from '../services/knowledge.js';
import { thumbFile, thumbWidth } from '../services/thumbs.js';
import * as time from '../services/time.js';
import * as cmd from '../workflow/commands.js';
import { emit } from '../workflow/events.js';
import * as prod from '../workflow/production.js';
import * as vo from '../workflow/voiceover.js';
import { AUTO_TAKES, autoVoiceState, startAutoVoice } from '../services/voice-auto.js';
import { importProjects, importStoryboard } from '../workflow/import.js';
import { restoreDeletedShot } from '../workflow/shot-restore.js';
import { takeToNewShot } from '../workflow/take-to-shot.js';
import { getMedia } from '../db/repo.js';
import { reuseSameFrame } from '../services/same-take.js';
import { mediaEngine, type MediaEngine } from '@apos/shared';
import { setShotImage } from '../services/shot-image.js';
import { qaFixNote } from '@apos/shared';

type Body = Record<string, any>;

export async function registerRoutes(app: FastifyInstance, ctx: Ctx) {
  /** תמונה מוקטנת לקובץ (?w=), או null כשצריך לשלוח את המקור */
  const thumbOf = async (row: Record<string, any>, w: unknown, size: number) => {
    const width = thumbWidth(w, row.mime, size);
    return width ? thumbFile(row.stored_path, path.join(ctx.config.dataDir, 'cache', 'thumbs'), row.id, width) : null;
  };
  const mustProject = (id: string) => {
    const p = getProject(ctx.db, id);
    if (!p) throw new NotFoundError('פרויקט');
    return p;
  };

  app.get('/api/health', async () => ({
    ok: true,
    owner: ctx.config.ownerName,
    openai: { ...secrets.openaiStatus(ctx.config), defaultModel: ctx.config.openai.model },
    keys: secrets.allKeyStatus(ctx.config),
    providers: describeProviders(ctx.providers),
  }));

  app.get('/api/dashboard', async () => dashboard(ctx));
  // "הבא" שמבצע את הצעד הבא בעצמו (או מחזיר לאן לעבור)
  app.get('/api/running', async () => runningNow(ctx));
  app.post('/api/projects/:id/next', async (req) => runNextStep(ctx, (req.params as any).id));

  /* ---------- projects ---------- */
  app.post('/api/projects', async (req, reply) => {
    const b = (req.body ?? {}) as Body;
    const p = cmd.createProject(ctx, { name: b.name, clientName: b.clientName ?? '', settings: b.settings });
    reply.code(201);
    return p;
  });

  app.get('/api/projects/:id', async (req) => {
    const { id } = req.params as { id: string };
    const project = mustProject(id);
    return {
      project,
      state: projectState(ctx, project),
      approvals: listApprovals(ctx.db, id),
      assets: listAssets(ctx.db, id),
      cover: projectCover(ctx, id, project.clientName),
      usage: usageFor(ctx, id),
      revisions: rev.listRevisions(ctx, id),
      reviewOffer: review.reviewOffer(ctx, id),
    };
  });

  // מעבר מהיר בין פרויקטים של אותו לקוח, בלי לחזור לדשבורד
  app.get('/api/projects/:id/siblings', async (req) => {
    const { id } = req.params as { id: string };
    return { projects: siblingProjects(ctx, mustProject(id)) };
  });

  app.patch('/api/projects/:id', async (req) => {
    const { id } = req.params as { id: string };
    return cmd.updateProject(ctx, id, (req.body ?? {}) as Body);
  });

  app.post('/api/projects/:id/pipeline', async (req) => {
    const { id } = req.params as { id: string };
    const { action } = (req.body ?? {}) as Body;
    if (!['pause', 'resume', 'stop'].includes(action)) throw new GateError('פעולה לא חוקית', 400);
    return cmd.setPipelineState(ctx, id, action);
  });

  app.post('/api/import', async (req) => importProjects(ctx, req.body ?? {}));

  /* ---------- brief ---------- */
  app.put('/api/projects/:id/brief', async (req) => {
    const { id } = req.params as { id: string };
    const { brief, base } = (req.body ?? {}) as Body;
    return cmd.updateBrief(ctx, id, brief ?? {}, { base });
  });
  app.post('/api/projects/:id/brief/complete', async (req) => cmd.completeBrief(ctx, (req.params as any).id));
  app.post('/api/projects/:id/brief/reopen', async (req) => cmd.reopenBrief(ctx, (req.params as any).id));

  /* ---------- script ---------- */
  app.get('/api/projects/:id/scripts', async (req) => {
    const { id } = req.params as { id: string };
    mustProject(id);
    const versions = listScripts(ctx.db, id);
    const approvals = listApprovals(ctx.db, id).filter((a) => a.subjectType === 'script_version');
    const comments = Object.fromEntries(versions.map((v) => [v.id, listComments(ctx.db, 'script_version', v.id)]));
    return {
      versions,
      approvals,
      comments,
      deleted: listDeletedScripts(ctx.db, id).map((v) => ({ id: v.id, label: v.label, createdAt: v.createdAt, changeNote: v.changeNote })),
      clientTrail: trail.clientTrail(ctx, id),
    };
  });
  // מעקב מול הלקוח: "סומן כנשלח" ידנית (וואטסאפ / Word / מייל) — וביטול סימון שנעשה בטעות
  app.post('/api/scripts/:vid/sent', async (req, reply) => {
    reply.code(201);
    return trail.markSent(ctx, (req.params as any).vid, (req.body ?? {}) as { via?: string; note?: string; at?: string });
  });
  app.post('/api/scripts/:vid/client-words', async (req, reply) => {
    reply.code(201);
    return trail.recordClientWords(ctx, (req.params as any).vid, (req.body ?? {}) as Parameters<typeof trail.recordClientWords>[2]);
  });
  // הקישור לתסריט ב-Google Docs ("שלח כ-Docs")
  app.get('/api/scripts/:vid/doc-link', async (req) => trail.getDocLink(ctx, (req.params as any).vid));
  app.post('/api/scripts/:vid/doc-link', async (req) => trail.setDocLink(ctx, (req.params as any).vid, String(((req.body ?? {}) as Body).url ?? '')));
  app.delete('/api/scripts/:vid/sent/:sid', async (req) => trail.unmarkSent(ctx, (req.params as any).vid, (req.params as any).sid));
  app.post('/api/projects/:id/scripts/generate', async (req) =>
    cmd.requestScriptGeneration(ctx, (req.params as any).id, { fast: ((req.body ?? {}) as { fast?: boolean }).fast === true }),
  );
  app.post('/api/projects/:id/scripts', async (req, reply) => {
    const b = (req.body ?? {}) as Body;
    reply.code(201);
    return cmd.saveScriptVersion(ctx, (req.params as any).id, b as any);
  });
  app.put('/api/scripts/:vid', async (req) => {
    const b = (req.body ?? {}) as { content?: unknown; changeNote?: string };
    return cmd.updateScriptVersion(ctx, (req.params as any).vid, { content: b.content, changeNote: b.changeNote });
  });
  app.post('/api/scripts/:vid/improve', async (req) => {
    const b = (req.body ?? {}) as { by?: string; note?: string; doc?: { name?: string; text?: string }; fromQa?: boolean };
    if (b.fromQa) {
      // "סבב תיקון לפי ה-QA": ההנחיה נבנית בשרת מהדוח של הגרסה, ורק ChatGPT כותב
      const v = getScript(ctx.db, (req.params as any).vid);
      if (!v) throw new NotFoundError('גרסת תסריט');
      const note = v.content.qa ? qaFixNote(v.content.qa) : '';
      if (!note) throw new GateError('אין בדוח ה-QA של הגרסה הזו מה לתקן', 409);
      return cmd.requestScriptImprove(ctx, v.id, 'openai', note, undefined, { fromQa: true });
    }
    return cmd.requestScriptImprove(ctx, (req.params as any).vid, b.by ?? 'openai', b.note ?? '', b.doc);
  });
  // "נמסר ללקוח" (גם כשההפקה נעשתה מחוץ למערכת) — וביטול
  app.post('/api/projects/:id/delivered', async (req) => {
    const b = (req.body ?? {}) as { note?: string; by?: string };
    return cmd.markDelivered(ctx, (req.params as any).id, b);
  });
  app.patch('/api/projects/:id/delivered', async (req) => cmd.setDeliveredDate(ctx, (req.params as any).id, (req.body ?? {}) as { day?: string; by?: string }));
  app.delete('/api/projects/:id/delivered', async (req) => cmd.unmarkDelivered(ctx, (req.params as any).id));
  // סבבי תיקונים אחרי מסירה
  app.get('/api/projects/:id/revisions', async (req) => rev.listRevisions(ctx, (req.params as any).id));
  app.post('/api/projects/:id/revisions', async (req, reply) => {
    const b = (req.body ?? {}) as { notes?: string; source?: string };
    reply.code(201);
    return rev.openRevision(ctx, (req.params as any).id, b);
  });
  app.post('/api/revisions/:rid/items', async (req) => rev.addRevisionItems(ctx, (req.params as any).rid, String(((req.body ?? {}) as { notes?: string }).notes ?? '')));
  app.put('/api/revisions/:rid/items', async (req) => rev.replaceRevisionItems(ctx, (req.params as any).rid, String(((req.body ?? {}) as { notes?: string }).notes ?? '')));
  app.post('/api/revisions/:rid/items/:i', async (req) =>
    rev.setRevisionItem(ctx, (req.params as any).rid, Number((req.params as any).i), Boolean(((req.body ?? {}) as { done?: boolean }).done)),
  );
  app.post('/api/revisions/:rid/close', async (req) => rev.closeRevision(ctx, (req.params as any).rid, String(((req.body ?? {}) as { note?: string }).note ?? '')));
  // חדר תיקונים: נגן הגרסה, השוטים והערות לפי שוט / פריים / קריינות / טקסט → סבב תיקונים
  app.get('/api/projects/:id/review', async (req) => review.reviewRoom(ctx, (req.params as any).id));
  app.post('/api/projects/:id/review/notes', async (req, reply) => {
    reply.code(201);
    return review.addReviewNote(ctx, (req.params as any).id, (req.body ?? {}) as Parameters<typeof review.addReviewNote>[2]);
  });
  app.post('/api/review-notes/:nid', async (req) => review.updateReviewNote(ctx, (req.params as any).nid, (req.body ?? {}) as { done?: boolean; text?: string }));
  app.delete('/api/review-notes/:nid', async (req) => review.deleteReviewNote(ctx, (req.params as any).nid));
  app.post('/api/projects/:id/review/send', async (req) => review.sendReviewToRevision(ctx, (req.params as any).id));
  app.post('/api/projects/:id/review/approve', async (req) =>
    review.setReviewApproval(ctx, (req.params as any).id, (req.body ?? {}) as Parameters<typeof review.setReviewApproval>[2]),
  );
  // מחיקת פרויקט ריק בלבד (נפתח בטעות)
  app.delete('/api/projects/:id', async (req) => cmd.deleteEmptyProject(ctx, (req.params as any).id));
  app.post('/api/scripts/:vid/rewrite', async (req) =>
    cmd.requestScriptRewrite(ctx, (req.params as any).vid, String(((req.body ?? {}) as { note?: string }).note ?? ''), {
      fast: ((req.body ?? {}) as { fast?: boolean }).fast === true,
    }),
  );
  app.post('/api/scripts/:vid/revise', async (req) =>
    cmd.requestScriptRevision(ctx, (req.params as any).vid, ((req.body ?? {}) as Body).feedback),
  );
  // לב אדום על תסריט: סימון אישי, לא נוגע בסטטוס
  app.post('/api/scripts/:vid/like', async (req) => {
    const v = getScript(ctx.db, (req.params as any).vid);
    if (!v) throw new NotFoundError('גרסת תסריט');
    ctx.db.prepare('UPDATE script_versions SET favorite = ? WHERE id = ?').run(((req.body ?? {}) as Body).liked !== false ? 1 : 0, v.id);
    return getScript(ctx.db, v.id);
  });
  // כל היסטוריית הנחיות התיקון לתסריט
  app.get('/api/projects/:id/script-notes', async (req) => {
    const { id } = req.params as { id: string };
    mustProject(id);
    return { notes: listScriptNotes(ctx.db, id) };
  });
  app.delete('/api/scripts/:vid', async (req) => cmd.deleteScriptVersion(ctx, (req.params as any).vid));
  app.post('/api/scripts/:vid/restore', async (req) => cmd.restoreScriptVersion(ctx, (req.params as any).vid));
  app.post('/api/scripts/:vid/choose-final', async (req) => cmd.chooseFinalScript(ctx, (req.params as any).vid));
  app.post('/api/scripts/:vid/approve-internal', async (req) =>
    cmd.approveScriptInternal(ctx, (req.params as any).vid, ((req.body ?? {}) as Body).note ?? ''),
  );
  app.post('/api/scripts/:vid/client-approval', async (req) =>
    cmd.recordClientApproval(ctx, (req.params as any).vid, (req.body ?? {}) as any),
  );
  // אישור מהיר: אישור פנימי + אישור לקוח + סטורי בורד, בלחיצה אחת
  app.post('/api/scripts/:vid/approve-to-storyboard', async (req) =>
    cmd.approveScriptToStoryboard(ctx, (req.params as any).vid, (req.body ?? {}) as { approvedBy?: string }),
  );
  app.post('/api/scripts/:vid/request-changes', async (req) =>
    cmd.requestScriptChanges(ctx, (req.params as any).vid, (req.body ?? {}) as any),
  );
  app.post('/api/projects/:id/comments', async (req, reply) => {
    const b = (req.body ?? {}) as Body;
    reply.code(201);
    return { id: cmd.addComment(ctx, (req.params as any).id, b.subjectType, b.subjectId, b.text) };
  });

  /* ---------- storyboard ---------- */
  app.get('/api/projects/:id/storyboard', async (req) => {
    const { id } = req.params as { id: string };
    mustProject(id);
    const q = req.query as { version?: string };
    const versions = listStoryboards(ctx.db, id);
    const storyboard = q.version ? (versions.find((v) => String(v.version) === q.version) ?? null) : currentStoryboard(ctx.db, id);
    const outdated = prod.outdatedFrameShots(ctx, id);
    const media = prod.latestMedia(ctx, id);
    // כל הטייקים של כל שוט (מהישן לחדש) — לפס התמונות הממוזערות בכרטיס השוט, להחלפה בלחיצה
    // engine: באיזה מנוע/כלי נוצר כל טייק (NB / GPT / ...) — מוצג על כל גרסה
    const frameTakes: Record<string, { id: string; version: number; status: string; note: string; createdAt: string; engine: MediaEngine; liked: boolean }[]> = {};
    for (const m of media.all) {
      if (m.kind !== 'frame' || !m.shotId || !m.assetId) continue;
      (frameTakes[m.shotId] ??= []).push({ id: m.id, version: m.version, status: m.status, note: m.note ?? '', createdAt: m.createdAt, engine: mediaEngine(m), liked: m.liked });
    }
    for (const list of Object.values(frameTakes)) list.sort((a, b) => a.version - b.version);
    // כל ההנפשות של כל שוט (קליפים וליפסינק, מהישן לחדש) — לקבוצות לפי מנוע בכרטיס השוט, לא רק האחרונה
    const clipTakes: Record<
      string,
      { id: string; kind: string; version: number; status: string; note: string; createdAt: string; engine: MediaEngine; mime: string | null; durationSec: number | null; liked: boolean }[]
    > = {};
    for (const m of media.all) {
      if ((m.kind !== 'clip' && m.kind !== 'lipsync') || !m.shotId || !m.assetId) continue;
      (clipTakes[m.shotId] ??= []).push({ id: m.id, kind: m.kind, version: m.version, status: m.status, note: m.note ?? '', createdAt: m.createdAt, engine: mediaEngine(m), mime: m.mime, durationSec: m.durationSec, liked: m.liked });
    }
    for (const list of Object.values(clipTakes)) list.sort((a, b) => a.version - b.version || a.createdAt.localeCompare(b.createdAt));
    return {
      versions,
      storyboard,
      shots: storyboard ? listShots(ctx.db, storyboard.id) : [],
      // שוטים שהוסתרו — רק למסך הסטורי בורד, כדי להחזיר אותם
      hiddenShots: storyboard ? listAllShots(ctx.db, storyboard.id).filter((s) => s.hidden) : [],
      references: storyboard ? listRefsForStoryboard(ctx.db, storyboard.id) : [],
      // התמונה של כל שוט (הטייק המוצג בהפקה) — כדי שהסטורי בורד יראה תמונות ולא רק טקסט
      frames: Object.fromEntries(
        [...media.latest.values()]
          .filter((m) => m.kind === 'frame' && m.shotId && m.assetId)
          // outdated: השוט שונה אחרי שהתמונה נוצרה — תמונה חדשה תיווצר ב"סגור עריכה"
          // assetId: הקובץ יכול להתחלף באותה גרסה (שמירה מ-PHOTOEDIT) — כדי שהתמונה תתרענן
          .map((m) => [m.shotId!, { mediaId: m.id, assetId: m.assetId, status: m.status, version: m.version, outdated: outdated.has(m.shotId!), engine: mediaEngine(m), qa: (m.params as { qa?: unknown }).qa ?? null }]),
      ),
      // טייקים שבדיקת האיכות שלהם רצה או מחכה בתור
      qaRunning: qaRunning(ctx, id),
      // שוטים שתוקנו אחרי שהועלתה להם תמונה — התמונה בסטורי בורד ישנה
      previewOutdated: [...prod.stalePreviewShots(ctx, id)],
      frameTakes,
      clipTakes,
      // שוטים ש-Claude מתקן עכשיו לפי ההערה
      fixing: [...cmd.activeShotFixes(ctx, id)],
      // שוטים עם הערה שכבר נוצרה להם תמונה חדשה אחריה — ההערה טופלה ולא חוסמת את "סגור עריכה"
      revisionHandled: [...prod.handledRevisionShots(ctx, id)],
      // שוטים שתמונה חדשה שלהם כבר בדרך (משימת Claude בהיגספילד בתור או רצה)
      imageQueued: Object.fromEntries(agent.pendingImageShots(ctx, id)),
      // תמונות שמחכות לאישור ואין עליהן הערה — "אשר את כל השאר"
      rest: restToApprove(ctx, id),
      // נפתח לעריכה אחרי אישור: "סגור עריכה" משאיר את התמונות של שוטים שלא השתנו
      editingAfterApproval: prod.storyboardEditingAfterApproval(ctx, id),
      // הסטורי בורד מבוסס על תסריט ישן — לכפתור "סטורי בורד מחדש לתסריט המעודכן"
      scriptRefresh: cmd.storyboardScriptRefresh(ctx, id),
    };
  });
  app.post('/api/projects/:id/storyboard/generate', async (req) =>
    cmd.requestStoryboardGeneration(ctx, (req.params as any).id, {
      fromLatestScript: !!((req.body ?? {}) as { fromLatestScript?: boolean }).fromLatestScript,
    }),
  );
  // סטורי בורד שנבנה מחוץ למערכת → גרסה חדשה בפרויקט קיים (בלי AI, בלי תסריט חדש). מחזיר את ה-id של כל שוט להעלאת טייקים
  app.post('/api/projects/:id/storyboard/import', async (req, reply) => {
    reply.code(201);
    return importStoryboard(ctx, (req.params as any).id, req.body ?? {});
  });
  app.post('/api/projects/:id/storyboard/approve', async (req) =>
    cmd.approveStoryboard(ctx, (req.params as any).id, ((req.body ?? {}) as Body).note ?? ''),
  );
  app.post('/api/projects/:id/storyboard/approve-rest', async (req) => approveRest(ctx, (req.params as any).id));
  app.post('/api/projects/:id/storyboard/reopen', async (req) => cmd.reopenStoryboard(ctx, (req.params as any).id));
  app.post('/api/projects/:id/shots', async (req, reply) => {
    reply.code(201);
    const { at, ...fields } = (req.body ?? {}) as { at?: number } & Record<string, unknown>;
    return cmd.addShot(ctx, (req.params as any).id, fields, typeof at === 'number' ? at : undefined);
  });
  app.patch('/api/shots/:sid', async (req) => cmd.updateShot(ctx, (req.params as any).sid, req.body ?? {}));
  app.delete('/api/shots/:sid', async (req) => cmd.deleteShot(ctx, (req.params as any).sid));
  // החזרת שוט שנמחק (עם הטייקים שלו). מחיקה ישנה בלי עותק: body.fields = שדות השוט, body.number = המיקום
  app.post('/api/projects/:id/shots/:sid/restore', async (req) => {
    const p = req.params as { id: string; sid: string };
    const b = (req.body ?? {}) as { fields?: unknown; number?: number };
    return restoreDeletedShot(ctx, p.id, p.sid, { fields: b.fields, number: b.number });
  });
  // החלפת התמונה של שוט בקובץ (ידנית): נכנסת לתמונה שהסטורי בורד מציג — גרסה חדשה בהפקה, או תמונת השוט בטיוטה
  app.post('/api/shots/:sid/image', async (req, reply) => {
    const file = await req.file();
    if (!file) throw new GateError('לא נשלח קובץ', 400);
    const data = await file.toBuffer();
    reply.code(201);
    return setShotImage(ctx, (req.params as any).sid, { data, mime: file.mimetype, filename: file.filename });
  });
  app.post('/api/shots/:sid/move', async (req) =>
    cmd.moveShot(ctx, (req.params as any).sid, ((req.body ?? {}) as Body).direction === 'up' ? 'up' : 'down'),
  );
  app.post('/api/projects/:id/shots/approve-all', async (req) => cmd.approveAllShots(ctx, (req.params as any).id));
  app.post('/api/shots/:sid/lipsync', async (req) => cmd.setShotLipsync(ctx, (req.params as any).sid, (req.body as any)?.on));
  app.post('/api/shots/:sid/narration', async (req) => cmd.setShotNarration(ctx, (req.params as any).sid, (req.body as any)?.narration));
  app.post('/api/shots/:sid/hidden', async (req) => cmd.setShotHidden(ctx, (req.params as any).sid, (req.body as any)?.hidden));
  app.post('/api/shots/:sid/approve', async (req) => cmd.setShotApproval(ctx, (req.params as any).sid, 'approved'));
  // הערת תיקון על שוט: נשמרת, ו-Claude מתקן את השוט מיד ברקע (apply: false = רק לשמור)
  app.post('/api/shots/:sid/request-revision', async (req) => {
    const b = (req.body ?? {}) as Body;
    const r = cmd.requestShotFix(ctx, (req.params as any).sid, b.note ?? '', { apply: b.apply !== false, autoImage: b.autoImage !== false });
    return { ...r.shot, fixJobId: r.jobId };
  });
  app.post('/api/projects/:id/shots/apply-fixes', async (req) => cmd.applyShotFixes(ctx, (req.params as any).id));
  // "✨ תקן וייצר מחדש": Claude מתקן את השוטים עם הערות, הם מאושרים ומקבלים תמונה חדשה — בלחיצה אחת
  app.post('/api/projects/:id/shots/fix-and-regenerate', async (req) => cmd.fixAndRegenerate(ctx, (req.params as any).id));

  /* ---------- references ---------- */
  app.post('/api/shots/:sid/references', async (req, reply) => {
    reply.code(201);
    return cmd.addReference(ctx, (req.params as any).sid, req.body ?? {});
  });
  app.patch('/api/references/:rid', async (req) => cmd.updateReference(ctx, (req.params as any).rid, req.body ?? {}));
  app.delete('/api/references/:rid', async (req, reply) => {
    cmd.deleteReference(ctx, (req.params as any).rid);
    reply.code(204);
  });

  /* ---------- jobs / events / blockers ---------- */
  app.get('/api/projects/:id/jobs', async (req) => {
    const { id } = req.params as { id: string };
    mustProject(id);
    return listJobs(ctx.db, id, 100).map((j) => ({ ...j, attemptLog: listAttempts(ctx.db, j.id) }));
  });
  app.post('/api/jobs/:jid/retry', async (req) => cmd.retryJob(ctx, (req.params as any).jid));
  app.post('/api/jobs/:jid/cancel', async (req) => cmd.cancelJob(ctx, (req.params as any).jid));

  app.get('/api/projects/:id/events', async (req) => {
    const { id } = req.params as { id: string };
    mustProject(id);
    return listEvents(ctx.db, id, 300);
  });

  app.post('/api/projects/:id/blockers', async (req, reply) => {
    reply.code(201);
    return { id: cmd.addBlocker(ctx, (req.params as any).id, (req.body ?? {}) as any) };
  });
  app.post('/api/blockers/:bid/resolve', async (req) => {
    cmd.resolveBlocker(ctx, (req.params as any).bid);
    return { ok: true };
  });

  /* ---------- notifications ---------- */
  const URGENT = "dedupe_key LIKE 'attention:%'";
  const NOT_URGENT = "(dedupe_key IS NULL OR dedupe_key NOT LIKE 'attention:%')";
  app.get('/api/notifications', async (req) => {
    const q = req.query as { unread?: string; limit?: string };
    const limit = Math.min(Number(q.limit) || 50, 200);
    const rows = ctx.db
      .prepare(
        // "מחכה לך" (סשן תקוע) מוצג בנפרד, לא בפעמון
        `SELECT * FROM notifications WHERE ${NOT_URGENT}${q.unread === '1' ? ' AND read_at IS NULL' : ''} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(limit);
    return rows.map((r) => mapNotification(r as any));
  });
  app.post('/api/notifications/:nid/read', async (req) => {
    ctx.db.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL').run(now(), (req.params as any).nid);
    return { ok: true };
  });
  app.post('/api/notifications/read-all', async () => {
    ctx.db.prepare(`UPDATE notifications SET read_at = ? WHERE read_at IS NULL AND ${NOT_URGENT}`).run(now());
    return { ok: true };
  });

  /* ---------- "מחכה לך": הודעות דחופות — סשן שנעצר ומחכה לאוהד (נפרד מהפעמון) ---------- */
  app.get('/api/attention', async () => {
    const rows = ctx.db
      // כל הפתוחות (בלי תקרה — המספר על האייקון חייב להיות נכון) + 5 האחרונות שטופלו
      .prepare(
        `SELECT * FROM (SELECT * FROM notifications WHERE ${URGENT} AND read_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 200)
         UNION ALL SELECT * FROM (SELECT * FROM notifications WHERE ${URGENT} AND read_at IS NOT NULL ORDER BY read_at DESC LIMIT 5)`,
      )
      .all();
    return rows.map((r) => mapNotification(r as any));
  });
  app.post('/api/attention/:nid/done', async (req) => {
    ctx.db.prepare(`UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL AND ${URGENT}`).run(now(), (req.params as any).nid);
    return { ok: true };
  });

  /* ---------- assets (קבצים) ---------- */
  app.post('/api/projects/:id/assets', async (req, reply) => {
    const { id } = req.params as { id: string };
    mustProject(id);
    const file = await req.file();
    if (!file) throw new GateError('לא נשלח קובץ', 400);
    const kind = String((req.query as any).kind ?? 'file');
    if (kind === 'logo' && !String(file.mimetype).startsWith('image/')) throw new GateError('הלוגו צריך להיות קובץ תמונה (PNG, SVG, JPG, WEBP)', 400);
    const a = await saveAsset(id, file, kind);
    reply.code(201);
    return a;
  });

  /** שומר קובץ שהועלה כ-asset של הפרויקט (נגיש ב-/api/assets/:id/file) */
  async function saveAsset(id: string, file: MultipartFile, kind: string) {
    const assetId = uid();
    const dir = path.join(ctx.config.dataDir, 'uploads', id);
    fs.mkdirSync(dir, { recursive: true });
    const safe = file.filename.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(-120);
    const stored = path.join(dir, `${assetId}-${safe}`);
    await pipeline(file.file, fs.createWriteStream(stored));
    if (file.file.truncated) {
      fs.rmSync(stored, { force: true });
      throw new GateError('הקובץ גדול מהמותר', 413);
    }
    const size = fs.statSync(stored).size;
    tx(ctx.db, () => {
      ctx.db
        .prepare(
          'INSERT INTO assets (id, project_id, filename, stored_path, mime, size, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(assetId, id, file.filename, stored, file.mimetype, size, kind, now());
      emit(ctx, {
        projectId: id,
        type: 'asset.uploaded',
        actor: ctx.config.ownerName,
        message: `הועלה קובץ: ${file.filename}`,
        payload: { assetId, kind },
      });
    });
    return { id: assetId, filename: file.filename, mime: file.mimetype, size, kind };
  }

  // תמונה שאוהד מצרף לתיקון שוט ("מה לתקן בשוט"): נשמרת כרפרנס מאושר של השוט, ולכן נשלחת למודל התמונה יחד עם התיקון
  app.post('/api/shots/:sid/fix-image', async (req, reply) => {
    const sid = (req.params as any).sid as string;
    const shot = getShot(ctx.db, sid);
    if (!shot) throw new NotFoundError('שוט');
    const file = await req.file();
    if (!file) throw new GateError('לא נשלח קובץ', 400);
    if (!/^image\/(png|jpe?g|webp)$/i.test(String(file.mimetype))) throw new GateError('אפשר לצרף רק תמונה (PNG, JPG, WEBP)', 400);
    const a = await saveAsset(shot.projectId, file, 'shot-fix');
    reply.code(201);
    return cmd.addFixReference(ctx, sid, `/api/assets/${a.id}/file`, String((req.query as any).note ?? ''));
  });

  /** ניסיון להביא את הלוגו של הלקוח מהאתר שלו (או מקישור ללוגו באפיון) — פעם אחת, בלי עלות */
  app.post('/api/projects/:id/logo/auto', async (req) => {
    const { id } = req.params as { id: string };
    mustProject(id);
    const assetId = await autoLogo(ctx, id, { force: !!((req.body ?? {}) as Body).force });
    return { assetId };
  });
  app.post('/api/projects/:id/logo/hide', async (req) => {
    const { id } = req.params as { id: string };
    mustProject(id);
    return { hidden: hideLogo(ctx, id) };
  });

  app.get('/api/assets/:aid/file', async (req, reply) => {
    const row = getAssetRow(ctx.db, (req.params as any).aid);
    if (!row || !fs.existsSync(row.stored_path)) throw new NotFoundError('קובץ');
    const w = (req.query as any).w;
    const thumb = await thumbOf(row, w, fs.statSync(row.stored_path).size);
    // התוכן של קובץ לא משתנה אף פעם (קובץ חדש = מזהה חדש) — הדפדפן שומר ולא מוריד שוב.
    const etag = `"${row.id}${thumb ? `-w${w}` : ''}"`;
    reply.header('ETag', etag).header('Cache-Control', w && !thumb ? 'private, no-cache' : 'private, max-age=2592000, immutable');
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    reply.header('Content-Type', thumb ? 'image/webp' : row.mime);
    if (thumb) return reply.send(fs.createReadStream(thumb));
    // SVG (למשל לוגו שהגיע מאתר) — בלי סקריפטים, גם אם פותחים אותו ישירות
    if (/svg/i.test(row.mime)) reply.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
    reply.header('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(row.filename)}`);
    return reply.send(fs.createReadStream(row.stored_path));
  });

  /* ---------- זמן עבודה ---------- */
  app.get('/api/time/running', async () => ({ running: time.runningTimer(ctx) }));
  app.post('/api/time/stop', async (req) => time.stopTimer(ctx, ((req.body ?? {}) as Body).note));
  app.get('/api/projects/:id/time', async (req) => {
    const { id } = req.params as { id: string };
    mustProject(id);
    return { summary: time.timeSummary(ctx, id), entries: time.listEntries(ctx, id) };
  });
  app.post('/api/projects/:id/time/start', async (req) => {
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as Body;
    // ברירת מחדל: השלב הנוכחי של הפרויקט
    const stage = b.stage || projectState(ctx, mustProject(id)).currentStage;
    return time.startTimer(ctx, id, { stage, note: b.note });
  });
  app.post('/api/projects/:id/time', async (req, reply) => {
    reply.code(201);
    return time.addManualEntry(ctx, (req.params as any).id, req.body ?? {});
  });
  app.patch('/api/time/:tid', async (req) => time.updateEntry(ctx, (req.params as any).tid, req.body ?? {}));
  app.delete('/api/time/:tid', async (req, reply) => {
    time.deleteEntry(ctx, (req.params as any).tid);
    reply.code(204);
  });

  /* ---------- הפקה אוטומטית 05–09 ---------- */
  const mustStage = (v: string) => {
    if (!(prod.PRODUCTION_STAGES as readonly string[]).includes(v)) throw new GateError('שלב לא מוכר', 400);
    return v as prod.ProductionStage;
  };
  app.get('/api/projects/:id/production', async (req) => prod.productionOverview(ctx, (req.params as any).id));
  app.post('/api/projects/:id/production/:stage/start', async (req) =>
    prod.startStage(ctx, (req.params as any).id, mustStage((req.params as any).stage)),
  );
  app.post('/api/projects/:id/production/:stage/approve-qa-passed', async (req) =>
    prod.approveQaPassed(ctx, (req.params as any).id, mustStage((req.params as any).stage)),
  );
  // התמונות שכבר בסטורי בורד מאושרות כמו שהן, והפרויקט עובר להנפשה
  app.post('/api/projects/:id/production/images/approve-existing', async (req) => cmd.approveExistingBoard(ctx, (req.params as any).id));
  app.post('/api/projects/:id/production/:stage/approve', async (req) =>
    cmd.approveProductionStage(ctx, (req.params as any).id, mustStage((req.params as any).stage), ((req.body ?? {}) as Body).note ?? ''),
  );
  app.post('/api/projects/:id/production/:stage/done-externally', async (req) =>
    prod.markStageDoneExternally(ctx, (req.params as any).id, mustStage((req.params as any).stage), ((req.body ?? {}) as Body).note ?? ''),
  );
  app.post('/api/projects/:id/production/:stage/reopen', async (req) =>
    prod.reopenStage(ctx, (req.params as any).id, mustStage((req.params as any).stage)),
  );
  // שלב הקריינות (ElevenLabs) — מיד אחרי התסריט, בלי לחכות להנפשה
  app.get('/api/projects/:id/voiceover', async (req) => ({
    ...vo.voiceoverOverview(ctx, (req.params as any).id),
    auto: autoVoiceState(ctx, (req.params as any).id),
    autoTakes: AUTO_TAKES,
  }));
  // "בחר במקומי": קול, הקלטה, בדיקה ואישור בלחיצה אחת
  app.post('/api/projects/:id/voiceover/auto', async (req, reply) => {
    reply.code(201);
    return startAutoVoice(ctx, (req.params as any).id);
  });
  app.post('/api/projects/:id/voiceover/generate', async (req, reply) => {
    const b = (req.body ?? {}) as { voiceId?: string; model?: string; note?: string; respell?: unknown };
    reply.code(201);
    return vo.generateVoiceover(ctx, (req.params as any).id, {
      voiceId: typeof b.voiceId === 'string' ? b.voiceId : undefined,
      model: typeof b.model === 'string' ? b.model : undefined,
      note: typeof b.note === 'string' ? b.note : undefined,
      // כתיב אחר לטייק הזה בלבד (cleanRespell מסנן קלט לא תקין)
      respell: Array.isArray(b.respell) ? (b.respell as vo.VoiceoverInput['respell']) : undefined,
    });
  });
  app.get('/api/projects/:id/production/requests', async (req) => {
    const ids = String((req.query as { shotIds?: string }).shotIds ?? '').split(',').filter(Boolean);
    return prod.externalRequests(ctx, (req.params as any).id, ids.length ? { shotIds: ids } : {});
  });
  // הרצה בהיגספילד בלחיצה (מסלול קרדיטים): pilot = שוט אחד, all = כל מה שמחכה
  app.post('/api/projects/:id/production/:stage/hf-run', async (req, reply) => {
    const stage = (req.params as any).stage;
    if (stage !== 'images' && stage !== 'animation') throw new GateError('אפשר להריץ בהיגספילד רק תמונות או הנפשה', 400);
    const b = (req.body ?? {}) as { scope?: string; faces?: boolean; model?: string; group?: string; faceModel?: string; otherModel?: string; custom?: boolean; resolution?: string; faceResolution?: string; otherResolution?: string };
    const scope = b.scope === 'pilot' ? 'pilot' : 'all';
    const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
    reply.code(201);
    // הנפשה מותאמת: group (הכל / פנים / שאר) ומודל לכל קבוצה, בקרדיטים גם כשהפרויקט על אנלימיטד
    return hf.requestHfRun(ctx, (req.params as any).id, stage, scope, {
      faces: !!b.faces,
      group: b.group === 'faces' || b.group === 'others' || b.group === 'all' ? b.group : undefined,
      model: str(b.model),
      faceModel: str(b.faceModel),
      otherModel: str(b.otherModel),
      custom: !!b.custom,
      resolution: str(b.resolution),
      faceResolution: str(b.faceResolution),
      otherResolution: str(b.otherResolution),
    });
  });
  // העובד המקומי (~/.apos/hf-worker.cjs). worker = שם העובד; בלי שם זו הגרסה הישנה, שלא מקבלת הרצות של הטייס
  app.get('/api/hf/next', async (req, reply) => {
    const q = req.query as { worker?: string; balance?: string };
    const worker = String(q.worker ?? '');
    hf.hfBeat(ctx, worker, q.balance);
    const r = hf.nextHfRun(ctx, worker);
    if (!r) return reply.code(204).send();
    return r;
  });
  app.get('/api/hf/runs/:rid', async (req) => hf.getHfRun(ctx, (req.params as any).rid));
  app.post('/api/hf/runs/:rid', async (req) => {
    const b = (req.body ?? {}) as { done?: number; status?: string; error?: string; claim?: number; items?: unknown; worker?: string; balance?: unknown };
    hf.hfBeat(ctx, String(b.worker ?? ''), b.balance, (req.params as any).rid);
    return hf.reportHfRun(ctx, (req.params as any).rid, b);
  });
  // פריט אחד: נשלח (עם מזהה הג'וב, לפני שעוקבים אחריו) / הועלה / נכשל / לא ידוע
  app.post('/api/hf/runs/:rid/items/:iid', async (req) => {
    const { rid, iid } = req.params as { rid: string; iid: string };
    const b = (req.body ?? {}) as HfItemReport & { worker?: string; balance?: unknown };
    hf.hfBeat(ctx, String(b.worker ?? ''), b.balance, rid);
    return reportHfItem(ctx, rid, iid, b);
  });
  app.post('/api/hf/runs/:rid/cancel', async (req) => hf.cancelHfRun(ctx, (req.params as any).rid));
  // העלאת תוצר שנוצר מחוץ למערכת (Higgsfield / ידני) — קובץ
  app.post('/api/projects/:id/media/upload', async (req, reply) => {
    const q = req.query as Record<string, string>;
    const file = await req.file();
    if (!file) throw new GateError('לא נשלח קובץ', 400);
    const data = await file.toBuffer();
    reply.code(201);
    const variant = q.variant === '1' || q.variant === 'true';
    const same = q.kind === 'frame' && q.shotId ? reuseSameFrame(ctx, (req.params as any).id, { shotId: q.shotId, data, variant, note: q.note, prompt: q.prompt }) : null;
    if (same) return { ...same, reused: true };
    return prod.addExternalMedia(ctx, (req.params as any).id, {
      kind: q.kind as any,
      shotId: q.shotId || null,
      data,
      mime: file.mimetype,
      filename: file.filename,
      model: q.model,
      prompt: q.prompt,
      source: q.source || 'manual',
      hfCredits: q.hfCredits ? Number(q.hfCredits) : null,
      note: q.note,
      // variant=1: טייק נוסף לצד הנוכחי — לא דוחה אותו. אם הנוכחי מאושר הוא נשאר הטייק של השוט ושער השלב לא נפתח מחדש,
      // כדי שהעלאת טייקים ישנים לפרויקט שאושר / נמסר לא תחליף קליפ מאושר ולא תחסום את העריכה
      variant,
      keepApproved: variant,
      sourceKey: q.sourceKey,
    });
  });
  // אותו דבר מקישור (למשל rawUrl מ-Higgsfield) — השרת מוריד בעצמו
  app.post('/api/projects/:id/media/from-url', async (req, reply) => {
    const b = (req.body ?? {}) as Body;
    const url = String(b.url ?? '');
    if (!/^https:\/\//.test(url)) throw new GateError('נדרש קישור https', 400);
    let res: Response;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(180_000) });
    } catch (e) {
      throw new GateError(`ההורדה נכשלה: ${e instanceof Error ? e.message : String(e)}`, 502);
    }
    if (!res.ok) throw new GateError(`ההורדה נכשלה (${res.status})`, 502);
    const size = Number(res.headers.get('content-length') ?? 0);
    if (size > 400 * 1024 * 1024) throw new GateError('הקובץ גדול מדי', 413);
    const data = Buffer.from(await res.arrayBuffer());
    const name = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'file');
    reply.code(201);
    const same = b.kind === 'frame' && b.shotId ? reuseSameFrame(ctx, (req.params as any).id, { shotId: String(b.shotId), data, variant: !!b.variant, note: b.note, prompt: b.prompt }) : null;
    if (same) return { ...same, reused: true };
    return prod.addExternalMedia(ctx, (req.params as any).id, {
      kind: b.kind,
      shotId: b.shotId ?? null,
      data,
      mime: res.headers.get('content-type')?.split(';')[0] || 'application/octet-stream',
      filename: name,
      model: b.model,
      prompt: b.prompt,
      source: b.source || 'higgsfield-unlimited',
      hfCredits: b.hfCredits ?? null,
      sourceUrl: url,
      note: b.note,
      variant: !!b.variant,
      sourceKey: typeof b.sourceKey === 'string' ? b.sourceKey : undefined,
    });
  });
  app.post('/api/media/:mid/approve', async (req) => prod.setItemApproval(ctx, (req.params as any).mid, true));
  // השוואת טייקים, תיקון נקודתי ווריאציות — בלחיצה
  app.get('/api/media/:mid/versions', async (req) => prod.mediaVersions(ctx, (req.params as any).mid));
  app.post('/api/media/:mid/pick', async (req) => prod.pickVersion(ctx, (req.params as any).mid));
  // כל הטייקים שסומנו בלייק בשלב (כל הגרסאות, לא רק המוצגת) — לסינון "רק לייקים" בעמוד ההנפשה/התמונות
  app.get('/api/projects/:id/media/liked', async (req) => {
    const stage = String((req.query as { stage?: string }).stage ?? 'animation');
    const kinds = stage === 'images' ? ['frame'] : ['clip', 'lipsync'];
    const shotNo = new Map<string, number>();
    const sb = currentStoryboard(ctx.db, (req.params as any).id);
    if (sb) for (const s of listShots(ctx.db, sb.id)) shotNo.set(s.id, s.number);
    return listMedia(ctx.db, (req.params as any).id)
      .filter((m) => m.liked && kinds.includes(m.kind) && !!m.assetId)
      .sort((a, b) => (shotNo.get(a.shotId ?? '') ?? 999) - (shotNo.get(b.shotId ?? '') ?? 999) || a.version - b.version);
  });
  // לייק על טייק: { liked: true|false }
  app.post('/api/media/:mid/like', async (req) => prod.setLiked(ctx, (req.params as any).mid, ((req.body ?? {}) as Body).liked !== false));
  // טייק ← שוט חדש: הטייק נכנס לשוט חדש מיד אחרי השוט שלו, באותה סצנה (בלי ג'נרציה)
  app.post('/api/media/:mid/new-shot', async (req, reply) => {
    reply.code(201);
    return takeToNewShot(ctx, (req.params as any).mid);
  });
  // מחיקת טייק (לא מאושר ולא בתהליך יצירה) — יוצא מהסטורי בורד ומההיסטוריה
  app.delete('/api/media/:mid', async (req) => prod.deleteMedia(ctx, (req.params as any).mid));
  app.post('/api/media/:mid/fix', async (req) => act.fixItem(ctx, (req.params as any).mid, String(((req.body ?? {}) as Body).feedback ?? '')));
  app.post('/api/media/:mid/variants', async (req) => act.variants(ctx, (req.params as any).mid, Number(((req.body ?? {}) as Body).count ?? 3)));
  app.post('/api/projects/:id/production/:stage/fix-qa', async (req) => act.fixQaFailures(ctx, (req.params as any).id, (req.params as any).stage === 'animation' ? 'animation' : 'images'));
  app.post('/api/media/:mid/qa', async (req) => prod.setMediaQa(ctx, (req.params as any).mid, (req.body ?? {}) as { verdict?: string; note?: string; rules?: unknown }));
  // בדיקת ריאליזם של סוכן (מעבר ריאליזם): keep/upgrade/redo + ליקויים והצעה. ההחלטה (decision) נכתבת רק מהתשובה של הבעלים בטייס
  app.post('/api/media/:mid/realism', async (req) => {
    const b = (req.body ?? {}) as Body;
    return prod.setMediaRealism(ctx, (req.params as any).mid, { verdict: b.verdict, severity: b.severity, issues: b.issues, proposal: b.proposal });
  });
  // משימות ל-Claude מכפתור: הרצה באנלימיטד, בדיקת איכות
  app.get('/api/projects/:id/agent', async (req) => agent.listTasks(ctx, (req.params as any).id));
  app.post('/api/projects/:id/agent', async (req, reply) => {
    reply.code(201);
    // by לא מגיע מבחוץ: לחיצה היא תמיד של אוהד
    const body = (req.body ?? {}) as Parameters<typeof agent.requestAgentTask>[2];
    return agent.requestAgentTask(ctx, (req.params as any).id, { ...body, by: undefined });
  });
  app.post('/api/agent/:tid/cancel', async (req) => agent.cancelTask(ctx, (req.params as any).tid));
  // "↻ הרץ שוב" על תיקון שוט שנעצר (למשל היגספילד לא היה מחובר)
  app.post('/api/agent/:tid/retry', async (req) => agent.retryTask(ctx, (req.params as any).tid));
  // העובד המקומי (~/.apos/agent-worker.cjs). worker = שם העובד; כל פנייה היא סימן חיים
  app.get('/api/agent/next', async (req, reply) => {
    const t = agent.nextTask(ctx, String((req.query as { worker?: string }).worker ?? ''));
    if (!t) return reply.code(204).send();
    return t;
  });
  // סימון מהמחשב: ההתחברות של Claude Code תקפה או שפגה
  app.post('/api/worker/claude-login', async (req) => secrets.setClaudeLogin(((req.body ?? {}) as Body).ok !== false));
  app.post('/api/projects/:id/stage-hint/dismiss', async (req) => dismissStageHint(ctx, (req.params as any).id, String(((req.body ?? {}) as Body).stage ?? '')));
  app.get('/api/agent/:tid', async (req) => agent.getTask(ctx, (req.params as any).tid));
  // דיווח: running = סימן חיים + יומן; done / failed = תוצאה (שורת RESULT_JSON בסוף נקראת לנתונים). התשובה כוללת status
  app.post('/api/agent/:tid', async (req) =>
    agent.reportTask(ctx, (req.params as any).tid, (req.body ?? {}) as { status?: string; log?: string; result?: string; worker?: string }),
  );
  app.post('/api/media/:mid/unapprove', async (req) => prod.setItemApproval(ctx, (req.params as any).mid, false));
  app.post('/api/media/:mid/regenerate', async (req) =>
    prod.regenerateItem(ctx, (req.params as any).mid, String(((req.body ?? {}) as Body).feedback ?? '')),
  );
  app.get('/api/media/:mid/file', async (req, reply) => {
    const m = getMedia(ctx.db, (req.params as any).mid);
    const row = m?.assetId ? getAssetRow(ctx.db, m.assetId) : null;
    if (!row || !fs.existsSync(row.stored_path)) throw new NotFoundError('קובץ');
    const size = fs.statSync(row.stored_path).size;
    const download = (req.query as any).download === '1';
    const w = (req.query as any).w;
    const thumb = download ? null : await thumbOf(row, w, size);
    // הקובץ של פריט יכול להתחלף — הדפדפן שואל בכל פעם, ואם לא השתנה מקבל 304 בלי להוריד שוב
    const etag = `"${row.id}${thumb ? `-w${w}` : ''}"`;
    reply.header('ETag', etag).header('Cache-Control', 'private, no-cache');
    if (!download && !req.headers.range && req.headers['if-none-match'] === etag) return reply.code(304).send();
    if (thumb) {
      reply.header('Content-Type', 'image/webp');
      return reply.send(fs.createReadStream(thumb));
    }
    const project = getProject(ctx.db, m!.projectId);
    const name = download ? `${project?.name ?? 'video'}-${m!.kind}-v${m!.version}${path.extname(row.stored_path)}` : row.filename;
    reply.header('Content-Type', row.mime);
    reply.header('Accept-Ranges', 'bytes');
    reply.header('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(name)}`);
    // Range — כדי שאפשר יהיה לדלג בנגן הווידאו
    // If-Range ישן = הקובץ התחלף, שולחים את כולו ולא חלק מהחדש
    const stale = req.headers['if-range'] && req.headers['if-range'] !== etag;
    const range = stale ? null : /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start >= size || start > end) {
        reply.code(416).header('Content-Range', `bytes */${size}`);
        return reply.send();
      }
      reply.code(206).header('Content-Range', `bytes ${start}-${end}/${size}`).header('Content-Length', end - start + 1);
      return reply.send(fs.createReadStream(row.stored_path, { start, end }));
    }
    reply.header('Content-Length', size);
    return reply.send(fs.createReadStream(row.stored_path));
  });

  /* ---------- מפתחות API (OpenAI / Anthropic / KIE) — נשמרים בשרת בלבד ---------- */
  const mustService = (v: string) => {
    if (!(secrets.KEY_SERVICES as string[]).includes(v)) throw new GateError('שירות לא מוכר', 400);
    return v as secrets.KeyService;
  };
  // למידה: מה המערכת למדה מההערות שלך ושל הלקוחות
  app.get('/api/lessons', async () => ({
    lessons: learning.listLessons(ctx),
    feedback: learning.recentFeedback(ctx, 60),
    pending: learning.pendingFeedbackCount(ctx),
    distillEvery: learning.DISTILL_EVERY,
    firstPass: learning.firstPassStats(ctx),
    clients: (ctx.db.prepare("SELECT DISTINCT client_name AS c FROM projects WHERE client_name != '' ORDER BY client_name").all() as Array<{ c: string }>).map((r) => r.c),
  }));
  app.post('/api/lessons', async (req) => {
    const b = (req.body ?? {}) as { scope?: string; area?: string; text?: string };
    if (!b.text?.trim()) throw new GateError('יש לכתוב את הכלל', 400);
    return learning.addLesson(ctx, { scope: b.scope, area: b.area, text: b.text });
  });
  app.patch('/api/lessons/:lid', async (req) => {
    const b = (req.body ?? {}) as { text?: string; active?: boolean };
    const l = learning.updateLesson(ctx, (req.params as any).lid, b);
    if (!l) throw new NotFoundError('כלל');
    return l;
  });
  app.delete('/api/lessons/:lid', async (req) => {
    learning.deleteLesson(ctx, (req.params as any).lid);
    return { ok: true };
  });
  app.post('/api/lessons/distill', async () => {
    const job = tx(ctx.db, () => learning.maybeDistill(ctx, null, true));
    if (!job) throw new GateError('אין הערות חדשות ללמוד מהן');
    return { jobId: job.id };
  });

  // ספר הידע: הסקילים שלימדת את Claude
  const skillSummary = ({ body, ...s }: knowledge.Skill) => ({ ...s, bodyChars: body.length });
  app.get('/api/skills', async () => ({ skills: knowledge.listSkills(ctx).map(skillSummary) }));
  app.get('/api/skills/:sid', async (req) => {
    const s = knowledge.getSkill(ctx, (req.params as any).sid);
    if (!s) throw new NotFoundError('סקיל');
    return s;
  });
  /** סקיל אחד: קובץ SKILL.md גולמי ({md}) או שדות מפורשים */
  app.post('/api/skills', async (req) => {
    const b = (req.body ?? {}) as Record<string, any>;
    const input = typeof b.md === 'string' ? { ...knowledge.parseSkillMd(b.md, b.name), ...(b.clients ? { clients: b.clients } : {}), source: 'manual' } : b;
    const s = knowledge.upsertSkill(ctx, input as knowledge.SkillInput);
    void knowledge.digestPending(ctx);
    return skillSummary(s);
  });
  app.post('/api/skills/import', async (req) => {
    const list = ((req.body ?? {}) as { skills?: unknown[] }).skills;
    if (!Array.isArray(list) || !list.length) throw new GateError('אין סקילים לייבוא', 400);
    const out = list.map((x) => skillSummary(knowledge.upsertSkill(ctx, x as knowledge.SkillInput)));
    void knowledge.digestPending(ctx);
    return { imported: out.length, skills: out };
  });
  app.patch('/api/skills/:sid', async (req) => {
    const s = knowledge.updateSkill(ctx, (req.params as any).sid, (req.body ?? {}) as any);
    if (!s) throw new NotFoundError('סקיל');
    return skillSummary(s);
  });
  app.post('/api/skills/:sid/redigest', async (req) => {
    knowledge.redigest(ctx, (req.params as any).sid);
    return { ok: true };
  });
  app.delete('/api/skills/:sid', async (req) => {
    knowledge.deleteSkill(ctx, (req.params as any).sid);
    return { ok: true };
  });

  app.get('/api/settings/keys', async () => secrets.allKeyStatus(ctx.config));
  app.get('/api/elevenlabs/voices', async () => {
    if (!ctx.providers.voice?.isConfigured()) return { connected: false, voices: [] };
    return { connected: true, voices: await ctx.providers.voice.voices() };
  });
  app.post('/api/settings/keys/:service', async (req, reply) => {
    const b = (req.body ?? {}) as Body;
    const r = await secrets.saveKey(ctx, mustService((req.params as any).service), { apiKey: b.apiKey, model: b.model });
    if (!r.ok) reply.code(422);
    return r.ok ? r.status : { error: r.error, status: r.status };
  });
  app.post('/api/settings/keys/:service/test', async (req) => secrets.testKey(ctx, mustService((req.params as any).service)));
  app.delete('/api/settings/keys/:service', async (req) => secrets.clearKey(ctx, mustService((req.params as any).service)));

  /* ---------- חיבור OpenAI מתוך הממשק (המפתח נשאר בשרת) ---------- */
  app.get('/api/settings/openai', async () => secrets.openaiStatus(ctx.config));
  app.post('/api/settings/openai', async (req, reply) => {
    const b = (req.body ?? {}) as Body;
    const r = await secrets.saveOpenAI(ctx, { apiKey: b.apiKey, model: b.model });
    if (!r.ok) reply.code(422);
    return r.ok ? r.status : { error: r.error, status: r.status };
  });
  app.post('/api/settings/openai/test', async () => secrets.testOpenAI(ctx));
  app.delete('/api/settings/openai', async () => secrets.clearOpenAI(ctx));
}
