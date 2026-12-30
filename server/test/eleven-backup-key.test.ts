import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { Ctx } from '../src/context.js';
import { ElevenLabsClient, MAYBE_CHARGED } from '../src/providers/elevenlabs.js';
import * as secrets from '../src/services/secrets.js';

const A = 'first' + 'a'.repeat(30);
const B = 'second' + 'b'.repeat(30);
type Reply = (key: string, url: string) => Response | Promise<Response>;

function make(reply: Reply, keys = { apiKey: A, backup: { apiKey: B } }) {
  const used: string[] = [];
  const client = new ElevenLabsClient({ ...keys, baseUrl: 'https://example.invalid' }, (async (url: string, init: any) => {
    const key = init.headers['xi-api-key'];
    used.push(key === A ? '1' : '2');
    return reply(key, String(url));
  }) as unknown as typeof fetch);
  return { client, used };
}
const audio = () => new Response(new Uint8Array([1, 2, 3]), { status: 200 });
const err = (status: number, code: string) => new Response(JSON.stringify({ detail: { status: code, message: code } }), { status });
const json = (x: unknown) => new Response(JSON.stringify(x), { status: 200 });

describe('ElevenLabs second key', () => {
  it('uses the first key while it has quota, and moves to the second only when it runs out', async () => {
    const good = make(() => audio());
    await good.client.tts('x', 'v', 'm');
    expect(good.used).toEqual(['1']);
    const out = make((k) => (k === A ? err(401, 'quota_exceeded') : audio()));
    expect((await out.client.tts('x', 'v', 'm')).length).toBe(3);
    await out.client.music('x', 5000);
    expect(out.used).toEqual(['1', '2', '1', '2']);
  });

  it('never sends a possibly charged request to the second key', async () => {
    const drop = make(() => {
      throw new Error('socket hang up');
    });
    await expect(drop.client.tts('x', 'v', 'm')).rejects.toMatchObject({ code: MAYBE_CHARGED });
    const gate = make(() => err(502, ''));
    await expect(gate.client.tts('x', 'v', 'm')).rejects.toMatchObject({ code: MAYBE_CHARGED });
    const auth = make(() => err(401, 'invalid_api_key'));
    await expect(auth.client.tts('x', 'v', 'm')).rejects.toMatchObject({ code: 'auth' });
    expect([drop.used, gate.used, auth.used]).toEqual([['1'], ['1'], ['1']]);
  });

  it('explains when neither account can record', async () => {
    await expect(make(() => err(401, 'quota_exceeded')).client.tts('x', 'v', 'm')).rejects.toMatchObject({ code: 'quota', message: expect.stringContaining('בשני') });
    await expect(make((k) => (k === A ? err(401, 'quota_exceeded') : err(404, 'voice_not_found'))).client.tts('x', 'v', 'm')).rejects.toThrow('לא קיים בחשבון של המפתח השני');
  });

  it('a voice that exists only in the second account is recorded there', async () => {
    const t = make((k) => (k === A ? err(404, 'voice_not_found') : audio()));
    await t.client.tts('x', 'only-b', 'm');
    expect(t.used).toEqual(['1', '2']);
  });

  it('lists the voices of both accounts once, and only the second account when the first is too short', async () => {
    let limit = 1000;
    const { client } = make((k, url) =>
      url.includes('subscription')
        ? json({ character_limit: limit, character_count: 0 })
        : json({ voices: k === A ? [{ voice_id: 'both', name: 'A' }, { voice_id: 'a', name: 'a' }] : [{ voice_id: 'both', name: 'B' }, { voice_id: 'b', name: 'b' }] }),
    );
    const ids = async (n?: number) => (n ? await client.voicesFor(n) : await client.voices()).map((v) => v.id);
    expect(await ids()).toEqual(['both', 'a', 'b']);
    expect((await client.voices())[0]!.name).toBe('A');
    expect(await ids(400)).toEqual(['both', 'a', 'b']);
    limit = 13;
    expect(await ids(400)).toEqual(['both', 'b']);
  });

  it('is saved on the server only, survives a restart, and refuses the same key twice', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apos-el2-'));
    const config = loadConfig({ DATA_DIR: dataDir } as any);
    secrets.loadSecrets(config);
    const voice = new ElevenLabsClient(config.elevenlabs, (async () => json({ character_limit: 500, character_count: 100 })) as unknown as typeof fetch);
    const ctx = { config, providers: { text: {}, voice }, now: () => new Date() } as unknown as Ctx;
    expect((await secrets.saveKey(ctx, 'elevenlabs', { apiKey: A })).ok).toBe(true);
    expect((await secrets.saveKey(ctx, 'elevenlabs2', { apiKey: A })).ok).toBe(false);
    const saved = await secrets.saveKey(ctx, 'elevenlabs2', { apiKey: B });
    expect(saved.status).toMatchObject({ configured: true, verified: true, credits: 400, last4: 'bbbb' });
    expect(JSON.stringify(secrets.allKeyStatus(config))).not.toContain(B);
    const again = loadConfig({ DATA_DIR: dataDir } as any);
    secrets.loadSecrets(again);
    expect([again.elevenlabs.apiKey, again.elevenlabs.backup.apiKey]).toEqual([A, B]);
    secrets.clearKey(ctx, 'elevenlabs2');
    expect([config.elevenlabs.apiKey, config.elevenlabs.backup.apiKey]).toEqual([A, '']);
  });
});
