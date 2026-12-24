/** עמוד הלקוח: ניהול (/api, דורש התחברות) והדף הציבורי (/c/<טוקן>). הציבורי מגיש רק מה שפורסם. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isEnglishScript } from '@apos/shared';
import { GateError, NotFoundError, type Ctx } from '../context.js';
import { getAssetRow, getProject, getScript } from '../db/repo.js';
import * as branding from '../services/branding.js';
import * as cp from '../services/client-page.js';
import { clientPageHtml } from '../services/client-page-html.js';
import { thumbFile, thumbWidth } from '../services/thumbs.js';

export function registerClientPageRoutes(app: FastifyInstance, ctx: Ctx) {
  const pid = (req: FastifyRequest) => (req.params as { id: string }).id;
  const tok = (req: FastifyRequest) => (req.params as { token: string }).token;
  const withUrl = (req: FastifyRequest, page: cp.ClientPage | null) => {
    if (!page) return null;
    const proto = String(req.headers['x-forwarded-proto'] ?? req.protocol).split(',')[0].trim();
    return { ...page, url: `${proto}://${req.headers['x-forwarded-host'] ?? req.headers.host}/c/${page.token}` };
  };
  app.get('/api/projects/:id/client-page', async (req) => {
    const a = cp.clientPageAdmin(ctx, pid(req));
    return { ...a, page: withUrl(req, a.page) };
  });
  app.post('/api/projects/:id/client-page', async (req) => withUrl(req, cp.publishClientPage(ctx, pid(req), (req.body ?? {}) as object)));
  app.post('/api/projects/:id/client-page/active', async (req) => withUrl(req, cp.setClientPageActive(ctx, pid(req), ((req.body ?? {}) as { active?: boolean }).active !== false)));

  const plain = (text: string) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><p dir="rtl" style="font-family:Arial;padding:40px;font-size:18px">${text}</p>`;
  const quiet = (reply: FastifyReply) => reply.header('x-robots-tag', 'noindex, nofollow').header('referrer-policy', 'no-referrer').header('x-content-type-options', 'nosniff');

  app.get('/c/:token', async (req, reply) => {
    quiet(reply).header('cache-control', 'no-store').type('text/html; charset=utf-8');
    let page: cp.ClientPage | null;
    try {
      page = cp.findClientPage(ctx, tok(req));
    } catch {
      return reply.code(410).send(plain('הקישור הזה כבר לא פעיל. · This link is no longer active.'));
    }
    const p = page ? getProject(ctx.db, page.projectId) : null;
    if (!page || !p) return reply.code(404).send(plain('לא נמצא · Not found'));
    cp.recordClientPageView(ctx, page);
    const script = page.content.script ? getScript(ctx.db, page.content.script.versionId) : null;
    const asset = page.content.video ? getAssetRow(ctx.db, page.content.video.assetId) : null;
    const nonce = crypto.randomBytes(16).toString('base64');
    reply.header('content-security-policy', `default-src 'none'; img-src 'self' data:; media-src 'self'; connect-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
    return reply.send(
      clientPageHtml({
        token: page.token,
        nonce,
        projectName: p.name,
        clientName: p.clientName,
        english: script ? isEnglishScript(script.content) : p.brief.language === 'en',
        genesis: p.settings.brand === 'genesis',
        genesisLogo: p.settings.brand === 'genesis' ? branding.genesisLogo(ctx) : null,
        updatedAt: page.updatedAt,
        videoAssetId: asset ? page.content.video!.assetId : null,
        shots: page.content.storyboard?.shots ?? null,
        aspectRatio: p.brief.aspectRatio || '16:9',
        script: script?.content ?? null,
        scriptToken: cp.scriptEditToken(ctx, page),
        approvals: page.approvals,
        notes: cp.clientNotes(ctx, page),
      }),
    );
  });

  app.get('/c/:token/file/:aid', async (req, reply) => {
    quiet(reply);
    const page = cp.findClientPage(ctx, tok(req));
    const aid = (req.params as { aid: string }).aid;
    const row = page && cp.pageAsset(page, aid) ? getAssetRow(ctx.db, aid) : null;
    // רק תמונה או וידאו; כל דבר אחר (SVG, מסמך) לא מוגש בקישור ציבורי
    if (!row || !/^(image\/(png|jpe?g|webp|gif|avif)|video\/)/i.test(row.mime) || !fs.existsSync(row.stored_path)) throw new NotFoundError('קובץ');
    const size = fs.statSync(row.stored_path).size;
    const width = thumbWidth((req.query as { w?: string }).w, row.mime, size);
    const thumb = width ? await thumbFile(row.stored_path, path.join(ctx.config.dataDir, 'cache', 'thumbs'), row.id, width) : null;
    reply.header('cache-control', 'private, max-age=3600');
    if (thumb) return reply.type('image/webp').send(fs.createReadStream(thumb));
    reply.type(row.mime).header('accept-ranges', 'bytes').header('content-disposition', 'inline');
    const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start >= size || start > end) return reply.code(416).header('content-range', `bytes */${size}`).send();
      reply.code(206).header('content-range', `bytes ${start}-${end}/${size}`).header('content-length', end - start + 1);
      return reply.send(fs.createReadStream(row.stored_path, { start, end }));
    }
    return reply.header('content-length', size).send(fs.createReadStream(row.stored_path));
  });

  // ציבורי בלי התחברות: טוקן פעיל בלבד, גוף קטן ומגבלת קצב לכל קישור
  const hits = new Map<string, number[]>();
  const guarded = (run: (token: string, body: object) => unknown) => async (req: FastifyRequest, reply: FastifyReply) => {
    quiet(reply).header('cache-control', 'no-store');
    try {
      const token = tok(req);
      if (!cp.findClientPage(ctx, token)) return reply.code(404).send({ message: 'לא נמצא · Not found' });
      const now = Date.now();
      const recent = (hits.get(token) ?? []).filter((t) => now - t < 3_600_000);
      if (recent.length >= 30) return reply.code(429).send({ message: 'יותר מדי שליחות בשעה האחרונה. אפשר לנסות שוב מאוחר יותר.' });
      hits.set(token, [...recent, now]);
      return run(token, (req.body ?? {}) as object);
    } catch (e) {
      if (e instanceof GateError || e instanceof NotFoundError) return reply.code(e instanceof GateError ? e.statusCode : 404).send({ message: e.message });
      throw e;
    }
  };
  app.post('/c/:token/notes', { bodyLimit: 128 * 1024 }, guarded((t, b) => cp.submitClientNotes(ctx, t, b)));
  app.post('/c/:token/approve', { bodyLimit: 8 * 1024 }, guarded((t, b) => cp.approveClientSection(ctx, t, b)));
}
