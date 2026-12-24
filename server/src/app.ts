import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { ZodError } from 'zod';
import { registerRoutes } from './api/routes.js';
import { registerServerOnlyRoutes } from './api/server-routes.js';
import { registerClientPageRoutes } from './api/client-page-routes.js';
import { registerPhotoeditRoutes } from './api/photoedit-routes.js';
import { registerDnaRoutes } from './api/dna-routes.js';
import { registerAutopilotRoutes } from './api/autopilot-routes.js';
import { registerEditRoutes } from './api/edit-routes.js';
import { registerShotHistoryRoutes } from './api/shot-history-routes.js';
import { REPO_ROOT } from './config.js';
import { GateError, type Ctx } from './context.js';
import { registerAuth } from './auth.js';
import { tidyAttention } from './services/attention.js';
import { registerActionLog } from './services/action-log.js';

/** מה-boot-log שה-index כותב: כמה הפעלות ב-24 שעות, האחרונות, והקריסה האחרונה */
function bootInfo(dataDir: string) {
  try {
    const b = JSON.parse(readFileSync(join(dataDir, 'boot-log.json'), 'utf8')) as { boots: string[]; crashes: Array<{ at: string; error: string }>; mem?: unknown[] };
    const day = Date.now() - 86_400_000;
    return { boots24h: b.boots.filter((t) => Date.parse(t) > day).length, lastBoots: b.boots.slice(-5), lastCrash: b.crashes.at(-1) ?? null, mem: (b as { mem?: unknown[] }).mem ?? [] };
  } catch {
    return null;
  }
}

export async function buildApp(ctx: Ctx, opts: { logger?: boolean; serveWeb?: boolean } = {}) {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 5 * 1024 * 1024 });
  await app.register(multipart, { limits: { fileSize: 500 * 1024 * 1024, files: 10 } });
  // זיכרון: כשהשרת מתקרב לתקרה (512MB ב-Render) — נרשם מה רץ באותו רגע (בקשות פתוחות), כדי למצוא מה בולע זיכרון
  const inflight = new Map<string, { url: string; at: number }>();
  app.addHook('onRequest', async (req) => {
    inflight.set(req.id, { url: `${req.method} ${req.url.split('?')[0]}`, at: Date.now() });
  });
  // רענון ברקע בלי שינוי חוזר כ-304 ריק במקום כל הסטורי בורד מחדש
  app.addHook('onSend', async (req, res, payload) => {
    if (req.method !== 'GET' || res.statusCode !== 200 || typeof payload !== 'string' || !req.url.startsWith('/api/') || res.hasHeader('etag')) return payload;
    const tag = `W/"${createHash('sha1').update(payload).digest('base64url')}"`;
    res.header('ETag', tag);
    if (!res.hasHeader('cache-control')) res.header('Cache-Control', 'private, no-cache');
    if (req.headers['if-none-match'] !== tag) return payload;
    res.code(304);
    return null;
  });
  app.addHook('onResponse', async (req) => {
    inflight.delete(req.id);
  });
  if (opts.serveWeb) {
    let lastSnap = 0;
    const timer = setInterval(() => {
      const m = process.memoryUsage();
      if (m.rss < 280 * 1048576 || Date.now() - lastSnap < 5000) return;
      lastSnap = Date.now();
      try {
        const file = join(ctx.config.dataDir, 'boot-log.json');
        const b = JSON.parse(readFileSync(file, 'utf8'));
        const snap = { at: new Date().toISOString(), up: Math.round(process.uptime()), rssMb: Math.round(m.rss / 1048576), heapMb: Math.round(m.heapUsed / 1048576), extMb: Math.round(m.external / 1048576), bufMb: Math.round(m.arrayBuffers / 1048576), inflight: [...inflight.values()].map((r) => `${r.url} (${Math.round((Date.now() - r.at) / 1000)}s)`).slice(0, 15), jobs: (ctx.db.prepare("SELECT type FROM jobs WHERE status = 'running'").all() as Array<{ type: string }>).map((j) => j.type) };
        b.mem = [...(b.mem ?? []), snap].slice(-12);
        fs.writeFileSync(file, JSON.stringify(b));
      } catch {}
    }, 1000);
    timer.unref();
  }
  // גוף JSON ריק בפעולות POST (למשל "אשר") מתפרש כאובייקט ריק
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const text = String(body ?? '').trim();
    if (!text) return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      done(Object.assign(new Error('JSON לא תקין'), { statusCode: 400 }), undefined);
    }
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: 'נתונים לא תקינים',
        details: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
    }
    if (err instanceof GateError) return reply.code(err.statusCode).send({ ...err.data, error: err.message });
    const e = err as { statusCode?: number; message?: string };
    const status = e.statusCode ?? 500;
    if (status >= 500) app.log.error(err);
    return reply.code(status).send({ error: status >= 500 ? `שגיאת שרת: ${e.message}` : e.message });
  });

  // בדיקת חיים לשרת הענן (ללא נתונים, ללא התחברות)
  // uptime ו-rss: לזהות קריסות/הפעלות חוזרות וזיכרון שנגמר בלי גישה ללוגים
  app.get('/healthz', async () => ({ ok: true, up: Math.round(process.uptime()), rssMb: Math.round(process.memoryUsage().rss / 1048576), heapMb: Math.round(process.memoryUsage().heapUsed / 1048576), boots24h: bootInfo(ctx.config.dataDir)?.boots24h ?? null, lastCrashAt: bootInfo(ctx.config.dataDir)?.lastCrash?.at ?? null, extMb: Math.round(process.memoryUsage().external / 1048576) }));
  // הפירוט המלא (כולל טקסט השגיאה) רק אחרי התחברות
  app.get('/api/admin/boot', async () => bootInfo(ctx.config.dataDir));
  registerAuth(app, ctx.config);
  registerActionLog(app, ctx);
  await registerRoutes(app, ctx);
  registerServerOnlyRoutes(app, ctx);
  registerPhotoeditRoutes(app, ctx);
  registerClientPageRoutes(app, ctx);
  registerDnaRoutes(app, ctx);
  registerAutopilotRoutes(app, ctx);
  registerEditRoutes(app, ctx);
  registerShotHistoryRoutes(app, ctx);
  // "מחכה לך" נקי מכפולים ומפרויקטים שנמסרו כבר מהרגע שהשרת עולה
  try {
    tidyAttention(ctx);
  } catch (e) {
    console.warn('[attention]', (e as Error).message);
  }

  const webDist = path.join(REPO_ROOT, 'web', 'dist');
  if (opts.serveWeb && fs.existsSync(webDist)) {
    // wildcard (ברירת מחדל) — קבצים חדשים אחרי build מוגשים בלי להפעיל את השרת מחדש
    await app.register(fastifyStatic, {
      root: webDist,
      cacheControl: false,
      // קבצי הקוד נושאים טביעת אצבע בשם ולא משתנים לעולם; index.html ו-sw.js נבדקים בכל פתיחה, אחרת גרסה חדשה לא תגיע
      setHeaders: (res, file) => {
        res.header('Cache-Control', /[\\/]assets[\\/]/.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
    // SPA fallback: נתיבי אפליקציה מקבלים index.html; API וקבצים חסרים מקבלים 404 אמיתי
    app.setNotFoundHandler((req, reply) => {
      const pathname = req.url.split('?')[0];
      if (pathname.startsWith('/api/') || /\.[a-z0-9]+$/i.test(pathname)) {
        return reply.code(404).send({ error: 'לא נמצא' });
      }
      return reply.sendFile('index.html');
    });
  }
  return app;
}
