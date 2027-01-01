/**
 * נתיבי העריכה (רק בשרת): תוכנית העריכה (EDL) של פרויקט, תור הרינדור של מנוע העריכה המקומי, דיווחים והעלאת התוצרים.
 * קבצים נכתבים לדיסק בזרימה (שרת של 512MB: אף פעם לא כל הקובץ בזיכרון).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { uid } from '../db/db.js';
import { getAssetRow, getMedia } from '../db/repo.js';
import { actorOf } from '../services/action-log.js';
import { clipPreview } from '../services/clip-preview.js';
import { cutRoom, saveCutDraft, sendCut } from '../services/cut-room.js';
import { cancelEdit, editRunFor, editView, getEdit, lintSubmitted, linkEditMedia, nextEdit, reportEdit, requestEdit, type EditReport } from '../services/edit-plan.js';
import { chooseFirst, confirmImage, fixMotion, motionPlans, setMotion, syncFilm } from '../services/motion-plans.js';
import { probeEditSources, probeMedia } from '../services/edit-probe.js';
import { addExternalMedia } from '../workflow/production.js';

/** מה העובד מעלה בסוף רינדור. master = הסרטון הסופי (תוצר של הפרויקט); השאר נשמרים כקבצים */
/** variant = יחס נוסף (final_1x1.mp4 …), 4k = final_4k.mp4 — כמו שמנוע העריכה מוציא */
export const EDIT_FILE_KINDS = ['master', '4k', 'variant', 'phone', 'nomusic', 'stems', 'srt', 'sheet', 'sheets', 'report', 'capcut'] as const;
type FileKind = (typeof EDIT_FILE_KINDS)[number];
const MIME: Record<string, string> = { mp4: 'video/mp4', mov: 'video/quicktime', wav: 'audio/wav', mp3: 'audio/mpeg', srt: 'application/x-subrip', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', json: 'application/json', zip: 'application/zip' };
const ENGINE = 'מנוע העריכה';

export function registerEditRoutes(app: FastifyInstance, ctx: Ctx) {
  const pid = (req: FastifyRequest) => (req.params as { id: string }).id;
  const rid = (req: FastifyRequest) => (req.params as { rid: string }).rid;
  const body = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {});
  /** אוהד בדפדפן — או סשן שמבצע במפורש הוראה שלו; כל השאר (Claude לפי ממצאים) לא נוגע במה שנעול */
  const who = (req: FastifyRequest) => (actorOf(ctx, req) === 'owner' || body(req).asOwner === true ? 'owner' : 'agent');

  /* ---------- הפרויקט ---------- */
  app.get('/api/projects/:id/edit', async (req) => {
    await probeEditSources(ctx, pid(req));
    return editView(ctx, pid(req));
  });
  app.post('/api/projects/:id/edit', async (req) => {
    const b = body(req);
    await probeEditSources(ctx, pid(req));
    const run = requestEdit(ctx, pid(req), { edl: b.edl, note: typeof b.note === 'string' ? b.note : '', by: who(req), force: b.force === true, fresh: b.fresh === true });
    return { run };
  });
  app.post('/api/projects/:id/edit/lint', async (req) => {
    await probeEditSources(ctx, pid(req));
    return lintSubmitted(ctx, pid(req), body(req).edl, who(req));
  });

  /* ---------- פרומפטי הנפשה: תקציר בעברית ופרומפט, לסרט המלא ('film') ולכל שוט ---------- */
  const key = (req: FastifyRequest) => (req.params as { key: string }).key;
  app.get('/api/projects/:id/motion', async (req) => motionPlans(ctx, pid(req)));
  app.put('/api/projects/:id/motion/:key', async (req) => setMotion(ctx, pid(req), key(req), body(req)));
  app.post('/api/projects/:id/motion/:key/fix', async (req) => fixMotion(ctx, pid(req), key(req), body(req).summary));
  app.post('/api/projects/:id/motion/:key/image-ok', async (req) => confirmImage(ctx, pid(req), key(req)));
  app.post('/api/projects/:id/motion-film/sync', async (req) => syncFilm(ctx, pid(req)));
  app.post('/api/projects/:id/motion-first', async (req) => chooseFirst(ctx, pid(req), body(req).first));

  /* ---------- חדר עריכה: כמה זמן כל שוט מופיע ---------- */
  app.get('/api/projects/:id/cut', async (req) => {
    await probeEditSources(ctx, pid(req));
    return cutRoom(ctx, pid(req));
  });
  app.put('/api/projects/:id/cut', async (req) => saveCutDraft(ctx, pid(req), body(req).lengths));
  app.post('/api/projects/:id/cut/send', async (req) => sendCut(ctx, pid(req), body(req).lengths));
  /** עותק קל של הקליפ לנגן של חדר העריכה */
  app.get('/api/media/:mid/preview', async (req, reply) => {
    const m = getMedia(ctx.db, (req.params as { mid: string }).mid);
    const row = m?.kind === 'clip' && m.assetId ? getAssetRow(ctx.db, m.assetId) : null;
    if (!row || !fs.existsSync(row.stored_path)) throw new NotFoundError('קובץ');
    const etag = `"${row.id}-cut"`;
    reply.header('ETag', etag).header('Cache-Control', 'private, no-cache');
    if (req.headers['if-none-match'] === etag) return reply.code(304).send();
    const file = (await clipPreview(row.stored_path, path.join(ctx.config.dataDir, 'cache', 'cut'), row.id)) ?? row.stored_path;
    reply.header('Content-Type', 'video/mp4').header('Content-Length', fs.statSync(file).size);
    return reply.send(fs.createReadStream(file));
  });

  /* ---------- העובד ---------- */
  app.get('/api/edit/next', async (req, reply) => {
    const job = nextEdit(ctx, String((req.query as { worker?: string }).worker ?? ''));
    if (!job) return reply.code(204).send();
    return job;
  });
  app.get('/api/edit/:rid', async (req) => {
    const r = getEdit(ctx, rid(req));
    if (!r) throw new GateError('הרינדור לא נמצא', 404);
    return r;
  });
  app.post('/api/edit/:rid', async (req) => reportEdit(ctx, rid(req), body(req) as EditReport));
  app.post('/api/edit/:rid/cancel', async (req) => cancelEdit(ctx, rid(req)));
  app.post('/api/edit/:rid/file', async (req) => {
    const q = req.query as { kind?: string; name?: string };
    const kind = String(q.kind ?? 'master') as FileKind;
    if (!(EDIT_FILE_KINDS as readonly string[]).includes(kind)) throw new GateError('סוג קובץ לא מוכר', 400);
    return upload(ctx, req, rid(req), kind, String(q.name ?? ''));
  });
  app.post('/api/edit/:rid/final', async (req) => upload(ctx, req, rid(req), 'master', String((req.query as { name?: string }).name ?? '')));
}

/** הקובץ נכתב לדיסק בזרימה, עם sha256 בדרך; העלאה חוזרת של אותו קובץ לא יוצרת כפילות */
async function upload(ctx: Ctx, req: FastifyRequest, rid: string, kind: FileKind, name: string) {
  const run = editRunFor(ctx, rid);
  if (run.status === 'cancelled') throw new GateError('הרינדור בוטל', 409, { status: 'cancelled' });
  const file = await req.file();
  if (!file) throw new GateError('לא נשלח קובץ', 400);
  const dir = path.join(ctx.config.dataDir, 'uploads', run.projectId, 'edit');
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `${rid}-${kind}-${uid()}.part`);
  const hash = createHash('sha256');
  let bytes = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _enc, done) {
      hash.update(chunk);
      bytes += chunk.length;
      done(null, chunk);
    },
  });
  try {
    await pipeline(file.file, tap, fs.createWriteStream(tmp));
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  if (file.file.truncated) {
    fs.rmSync(tmp, { force: true });
    throw new GateError('הקובץ גדול מהמותר', 413);
  }
  if (!bytes) {
    fs.rmSync(tmp, { force: true });
    throw new GateError('הקובץ ריק', 400);
  }
  const sha = hash.digest('hex');
  const given = (name || file.filename || '').replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(-80);
  const ext = (path.extname(given).slice(1) || (kind === 'srt' ? 'srt' : kind === 'report' ? 'json' : kind === 'sheet' ? 'jpg' : kind === 'stems' || kind === 'capcut' || kind === 'sheets' ? 'zip' : 'mp4')).toLowerCase();
  if (kind === 'master') {
    const latest = getEdit(ctx, rid)!;
    const m = addExternalMedia(
      ctx,
      run.projectId,
      {
        kind: 'final',
        filePath: tmp,
        mime: MIME[ext] ?? 'video/mp4',
        filename: `final-r${run.round}.${ext}`,
        model: ENGINE,
        source: 'edit-engine',
        sourceKey: `edit:${rid}:${sha}`,
        note: run.note,
        extra: { editRun: rid, edlHash: run.edlHash, round: run.round, report: latest.report, sha256: sha, bytes },
      },
      ENGINE,
    );
    linkEditMedia(ctx, rid, m.id);
    await probeMedia(ctx, m.id);
    return { mediaId: m.id };
  }
  const filename = `${rid}-${kind}-${sha.slice(0, 12)}.${ext}`;
  const dup = ctx.db.prepare('SELECT id FROM assets WHERE project_id = ? AND kind = ? AND filename = ?').get(run.projectId, `edit:${kind}`, filename) as { id: string } | undefined;
  if (dup) {
    fs.rmSync(tmp, { force: true });
    return { assetId: dup.id };
  }
  const assetId = uid();
  const stored = path.join(dir, filename);
  fs.renameSync(tmp, stored);
  ctx.db
    .prepare('INSERT INTO assets (id, project_id, filename, stored_path, mime, size, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(assetId, run.projectId, filename, stored, MIME[ext] ?? 'application/octet-stream', bytes, `edit:${kind}`, ctx.now().toISOString());
  return { assetId };
}
