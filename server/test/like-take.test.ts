import { describe, expect, it } from 'vitest';
import { getMedia } from '../src/db/repo.js';
import { setLiked } from '../src/workflow/production.js';
import { makeCtx, projectWithBrief } from './helpers.js';

describe('לייק על טייק', () => {
  it('מסמן ומבטל לייק בלי לגעת בסטטוס', () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    const at = new Date().toISOString();
    ctx.db
      .prepare("INSERT INTO media (id, project_id, kind, status, created_at, updated_at) VALUES ('m1', ?, 'frame', 'ready', ?, ?)")
      .run(p.id, at, at);
    expect(getMedia(ctx.db, 'm1')!.liked).toBe(false);
    expect(setLiked(ctx, 'm1', true).liked).toBe(true);
    expect(getMedia(ctx.db, 'm1')!.status).toBe('ready');
    expect(setLiked(ctx, 'm1', false).liked).toBe(false);
  });
});
