import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { uid, now } from '../src/db/db.js';
import { thumbFile, thumbWidth } from '../src/services/thumbs.js';
import { makeCtx, projectWithBrief } from './helpers.js';

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe('Small images for the screens', { timeout: 30_000 }, () => {
  it('resizes only big raster images, only to known widths', () => {
    expect(thumbWidth('640', 'image/png', 5_000_000)).toBe(640);
    expect(thumbWidth('641', 'image/png', 5_000_000)).toBeNull();
    expect(thumbWidth(undefined, 'image/png', 5_000_000)).toBeNull();
    expect(thumbWidth('640', 'image/svg+xml', 5_000_000)).toBeNull();
    expect(thumbWidth('640', 'video/mp4', 5_000_000)).toBeNull();
    expect(thumbWidth('640', 'image/png', 10_000)).toBeNull();
  });

  it('broken image: no thumbnail, and the original is served', async () => {
    const { app, id, data } = await setup(Buffer.alloc(200_000, 7));
    const r = await app.inject({ url: `/api/assets/${id}/file?w=640` });
    expect(r.statusCode).toBe(200);
    expect(r.rawPayload.length).toBe(data.length);
    expect(r.headers['cache-control']).toBe('private, no-cache');
    await app.close();
  });

  it.skipIf(!hasFfmpeg)('serves a small copy, keeps the original untouched, and answers 304', async () => {
    const { app, id, mid, data, ctx } = await setup(null);
    const small = await app.inject({ url: `/api/assets/${id}/file?w=640` });
    expect(small.headers['content-type']).toBe('image/webp');
    expect(small.rawPayload.length).toBeLessThan(data.length / 2);
    expect(small.headers['cache-control']).toContain('max-age');
    expect((await app.inject({ url: `/api/assets/${id}/file` })).rawPayload.equals(data)).toBe(true);

    const url = `/api/media/${mid}/file`;
    const m = await app.inject({ url: `${url}?w=640` });
    expect(m.headers['content-type']).toBe('image/webp');
    expect(m.headers['cache-control']).toBe('private, no-cache');
    const again = await app.inject({ url: `${url}?w=640`, headers: { 'if-none-match': String(m.headers.etag) } });
    expect(again.statusCode).toBe(304);
    expect(again.rawPayload.length).toBe(0);
    // המקור וההורדה: הקובץ המלא, גם אם ביקשו רוחב
    const full = await app.inject({ url });
    expect(full.rawPayload.equals(data)).toBe(true);
    expect(full.headers.etag).not.toBe(m.headers.etag);
    expect((await app.inject({ url: `${url}?download=1&w=640` })).rawPayload.equals(data)).toBe(true);
    // דילוג בנגן ממשיך לעבוד; If-Range של קובץ ישן מחזיר את כולו
    expect((await app.inject({ url, headers: { range: 'bytes=0-9' } })).rawPayload.length).toBe(10);
    expect((await app.inject({ url, headers: { range: 'bytes=0-9', 'if-range': '"old"' } })).statusCode).toBe(200);

    // בקשות במקביל לאותה תמונה — הקטנה אחת
    const file = path.join(ctx.config.dataDir, 'src.png');
    const [a, b] = await Promise.all([1, 2].map(() => thumbFile(file, path.join(ctx.config.dataDir, 't'), 'x', 1280)));
    expect(a).toBe(b);
    expect(fs.existsSync(a!)).toBe(true);
    await app.close();
  });
});

async function setup(raw: Buffer | null) {
  const ctx = makeCtx();
  const p = projectWithBrief(ctx);
  const file = path.join(ctx.config.dataDir, 'src.png');
  fs.mkdirSync(ctx.config.dataDir, { recursive: true });
  if (raw) fs.writeFileSync(file, raw);
  else execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'mandelbrot=s=1600x900', '-frames:v', '1', file]);
  const data = fs.readFileSync(file);
  const id = uid();
  const t = now();
  ctx.db
    .prepare('INSERT INTO assets (id, project_id, filename, stored_path, mime, size, kind, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, p.id, 'src.png', file, 'image/png', data.length, 'reference', t);
  const mid = uid();
  ctx.db
    .prepare("INSERT INTO media (id, project_id, kind, version, status, asset_id, created_at, updated_at) VALUES (?,?,'frame',1,'ready',?,?,?)")
    .run(mid, p.id, id, t, t);
  return { app: await buildApp(ctx), ctx, id, mid, data };
}
