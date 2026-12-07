import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { siblingProjects } from '../src/services/views.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx } from './helpers.js';

describe('Quick switch between projects of the same client', () => {
  it('lists the other projects of the same client, open ones first', () => {
    const ctx = makeCtx();
    const a = cmd.createProject(ctx, { name: 'Roll Taxi — נהגים', clientName: 'Roll Taxi' });
    const b = cmd.createProject(ctx, { name: 'Roll Taxi — נוסעים', clientName: ' roll  taxi ' });
    const c = cmd.createProject(ctx, { name: 'Roll Taxi — ישן', clientName: 'Roll Taxi' });
    cmd.createProject(ctx, { name: 'KAMI — תדמית', clientName: 'KAMI' });
    cmd.markDelivered(ctx, c.id, { note: 'אושר' });

    const s = siblingProjects(ctx, a);
    expect(s.map((x) => x.id)).toEqual([b.id, c.id]);
    expect(s.map((x) => x.done)).toEqual([false, true]);
  });

  it('a project without a client has no siblings', () => {
    const ctx = makeCtx();
    const a = cmd.createProject(ctx, { name: 'A', clientName: '' });
    cmd.createProject(ctx, { name: 'B', clientName: '' });
    expect(siblingProjects(ctx, a)).toEqual([]);
  });

  it('is served by the API', async () => {
    const ctx = makeCtx();
    const a = cmd.createProject(ctx, { name: 'X — 1', clientName: 'X' });
    const b = cmd.createProject(ctx, { name: 'X — 2', clientName: 'X' });
    const app = await buildApp(ctx);
    const r = await app.inject({ method: 'GET', url: `/api/projects/${a.id}/siblings` });
    expect(r.statusCode).toBe(200);
    expect(r.json().projects.map((p: { id: string }) => p.id)).toEqual([b.id]);
    await app.close();
  });
});
