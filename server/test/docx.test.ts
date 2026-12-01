import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { currentStoryboard, listScripts, listShots } from '../src/db/repo.js';
import { drain } from '../src/jobs/worker.js';
import * as cmd from '../src/workflow/commands.js';
import { makeCtx, projectWithBrief } from './helpers.js';

describe('Script as a Word file for the client', { timeout: 30_000 }, () => {
  it('downloads a .docx with the scenes and no internal notes', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const v = listScripts(ctx.db, p.id)[0];
    ctx.db.prepare('UPDATE script_versions SET change_note = ? WHERE id = ?').run('הערה פנימית סודית', v.id);
    const app = await buildApp(ctx);
    const r = await app.inject({ url: `/api/scripts/${v.id}/docx` });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('wordprocessingml');
    expect(String(r.headers['content-disposition'])).toContain("filename*=UTF-8''");
    expect(r.rawPayload.subarray(0, 2).toString()).toBe('PK');
    const { default: JSZip } = await import('jszip');
    const xml = await (await JSZip.loadAsync(r.rawPayload)).file('word/document.xml')!.async('string');
    expect(xml).toContain(v.content.scenes[0].narration.split(' ')[0]);
    expect(xml).toContain('הערות ואישור הלקוח');
    expect(xml).not.toContain('הערה פנימית סודית');
    expect(xml).not.toContain('fake-model');
    await app.close();
  });
});

describe('Storyboard as a Word file for the client', { timeout: 30_000 }, () => {
  it('downloads a .docx with every shot, what happens in it and a notes column — no prompts', async () => {
    const ctx = makeCtx();
    const p = projectWithBrief(ctx);
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    const v = listScripts(ctx.db, p.id)[0];
    cmd.approveScriptInternal(ctx, v.id);
    cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
    await drain(ctx);
    const sb = currentStoryboard(ctx.db, p.id)!;
    const shots = listShots(ctx.db, sb.id);
    expect(shots.length).toBeGreaterThan(0);
    cmd.updateShot(ctx, shots[0].id, { action: 'הדמות נכנסת לחנות', imagePrompt: 'SECRET-PROMPT' });
    const app = await buildApp(ctx);
    const r = await app.inject({ url: `/api/projects/${p.id}/storyboard/docx` });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('wordprocessingml');
    const { default: JSZip } = await import('jszip');
    const xml = await (await JSZip.loadAsync(r.rawPayload)).file('word/document.xml')!.async('string');
    expect(xml).toContain('הדמות נכנסת לחנות');
    expect(xml).toContain('הערות הלקוח');
    // הקריינות בעמודה משלה, בצד, והעמוד לרוחב
    expect(xml).toContain('קריינות');
    expect(xml).toContain('w:orient="landscape"');
    expect(xml).not.toContain('SECRET-PROMPT');
    await app.close();
  });

  it('never embeds a full-size original: big frames are shrunk or left out, small ones go in', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { docImage } = await import('../src/services/doc-images.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docimg-'));
    // כותרת PNG תקינה (מידות 1080×1920) בלי תמונה אמיתית — ffmpeg ייכשל, וייבחן מסלול הגיבוי
    const png = (extra: number) => {
      const b = Buffer.alloc(24 + extra);
      b.writeUInt32BE(0x89504e47, 0);
      b.writeUInt32BE(1080, 16);
      b.writeUInt32BE(1920, 20);
      return b;
    };
    fs.writeFileSync(path.join(dir, 'small.png'), png(100));
    fs.writeFileSync(path.join(dir, 'big.png'), png(1_600_000));
    const cache = path.join(dir, 'cache');
    const small = await docImage(path.join(dir, 'small.png'), cache, 'a1');
    expect(small?.width).toBe(1080);
    expect(await docImage(path.join(dir, 'big.png'), cache, 'a2')).toBeNull();
    expect(await docImage(path.join(dir, 'missing.png'), cache, 'a3')).toBeNull();
    expect(await docImage(null, cache, '')).toBeNull();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
