import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getProject, listMedia, listScripts } from '../src/db/repo.js';
import { buildApp } from '../src/app.js';
import { drain } from '../src/jobs/worker.js';
import { ProviderError } from '../src/providers/types.js';
import type { ElevenVoice } from '../src/providers/elevenlabs.js';
import type { AudioFacts } from '../src/services/voice-audio.js';
import { AUTO_TAKES, autoVoiceState, startAutoVoice } from '../src/services/voice-auto.js';
import { chooseVoice, wantedGender } from '../src/services/voice-choice.js';
import * as cmd from '../src/workflow/commands.js';
import * as vo from '../src/workflow/voiceover.js';
import { makeCtx, projectWithBrief } from './helpers.js';

const audio: { value: AudioFacts | null } = { value: null };
vi.mock('../src/services/voice-audio.js', async (orig) => ({ ...(await orig<typeof import('../src/services/voice-audio.js')>()), analyzeVoice: async () => audio.value }));
beforeEach(() => {
  audio.value = null;
});

const V = (id: string, name: string, category: string, description = '', labels?: ElevenVoice['labels']): ElevenVoice => ({ id, name, category, description, labels });
const VOICES = [
  V('en-m', 'Brian - Deep', 'premade', 'Middle-aged man, warm and energetic. Great for advertisements.'),
  V('il-f', 'Dalit', 'professional', 'A native Israeli female voice, warm and clear'),
  V('il-m', 'Roee', 'professional', 'A confident, warm Israeli male voice with crisp Hebrew, high-energy sale'),
  V('clone', 'ME', 'cloned', 'warm energetic confident Israeli male Hebrew voice'),
  V('other', 'HAMBARBER Narrator', 'generated', 'Hebrew deep warm confident male narrator'),
];
const brief = (x: Record<string, string>) => ({ language: 'עברית', tone: '', voiceNotes: '', videoType: '', ...x });

describe('chooseVoice', () => {
  it('Hebrew script: native voice, wanted gender and tone; never a clone or another client\'s voice', () => {
    const c = chooseVoice({ brief: brief({ tone: 'חם אנרגטי, חד וברור, גברי' }), clientName: 'לקוח', voices: VOICES })!;
    expect(c.id).toBe('il-m');
    expect(c.why).toContain('קול גברי');
    expect(chooseVoice({ brief: brief({ voiceNotes: 'קריינית' }), clientName: 'לקוח', voices: VOICES })!.id).toBe('il-f');
    expect(chooseVoice({ brief: brief({ language: 'English', tone: 'warm male' }), clientName: 'x', voices: VOICES })!.id).toBe('en-m');
    expect(chooseVoice({ brief: brief({}), clientName: 'לקוח', voices: VOICES.slice(3) })).toBeNull();
  });
  it('keeps the project voice, then the client\'s approved voice, and skips banned ones', () => {
    const base = { brief: brief({ tone: 'גברי' }), clientName: 'לקוח', voices: VOICES };
    expect(chooseVoice({ ...base, current: 'clone' })!.id).toBe('clone');
    expect(chooseVoice({ ...base, clientVoices: ['clone'] })!.id).toBe('clone');
    expect(chooseVoice({ ...base, clientVoices: ['il-f'] })!.id).toBe('il-m');
    expect(chooseVoice({ ...base, banned: ['il-m'] })!.id).not.toBe('il-m');
  });
  it('"אנשי" is not "נשי"', () => {
    expect(wantedGender({ tone: 'פונה אל אנשי עסקים' })).toBeNull();
    expect(wantedGender({ voiceNotes: 'נשי', tone: 'גברי' })).toBe('female');
  });
});

const bare = (s: string) => s.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}%]+$/gu, '');

/** good(n) = הטייק ה-n נקרא נכון; אחרת המילה הראשונה נבלעת */
async function setup(good: (take: number) => boolean, opts: { transcribe?: boolean } = {}) {
  const ctx = makeCtx();
  const f = { tts: 0, error: null as Error | null, voices: [] as string[] };
  const p = projectWithBrief(ctx);
  (ctx.providers as any).voice = {
    isConfigured: () => true,
    voices: async () => VOICES,
    voicesFor: async () => VOICES,
    tts: async (_t: string, voiceId: string) => {
      f.tts++;
      f.voices.push(voiceId);
      if (f.error) throw f.error;
      return Buffer.from(`ID3 ${f.tts}`);
    },
    transcribe: async () => {
      if (opts.transcribe === false) throw new ProviderError('bad', false, 'bad_request');
      const t = vo.voiceoverTakes(ctx, p.id)[0]!;
      let words = t.prompt.replace(/\[[^\]]*\]/g, ' ').split(/\s+/).map(bare).filter(Boolean);
      const total = words.length;
      if (!good(t.version)) words = words.slice(1);
      audio.value = { durationSec: 0.9 + total * 0.45, silences: [], tail: 'ok', tailMs: 400 };
      return { languageCode: 'he', text: words.join(' '), words: words.map((text, i) => ({ text, start: 0.3 + i * 0.45, end: 0.65 + i * 0.45, type: 'word', speaker: 's' })) };
    },
  };
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  cmd.approveScriptInternal(ctx, listScripts(ctx.db, p.id)[0]!.id);
  return { ctx, p, f };
}
const statuses = (ctx: any, id: string) => vo.voiceoverTakes(ctx, id).map((t) => t.status);

describe('"choose for me"', () => {
  it('one click: voice, take, check and approval', async () => {
    const { ctx, p, f } = await setup(() => true);
    const app = await buildApp(ctx);
    const res = await app.inject({ method: 'POST', url: `/api/projects/${p.id}/voiceover/auto` });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ phase: 'recording', active: true });
    await expect(startAutoVoice(ctx, p.id)).rejects.toThrow(/כבר רצה/);
    await drain(ctx);
    const view = (await app.inject({ url: `/api/projects/${p.id}/voiceover` })).json() as any;
    expect(view.auto.phase).toBe('done');
    expect(view.voiceId).toBe(f.voices[0]);
    expect(statuses(ctx, p.id)).toEqual(['approved']);
    expect(f.tts).toBe(1);
    await expect(startAutoVoice(ctx, p.id)).rejects.toThrow(/מאושרת/);
    await app.close();
  });

  it('a failed take is recorded again with the same voice, and the good one is approved', async () => {
    const { ctx, p, f } = await setup((n) => n === 2);
    await startAutoVoice(ctx, p.id);
    await drain(ctx);
    expect(statuses(ctx, p.id)).toEqual(['approved', 'rejected']);
    expect(new Set(f.voices).size).toBe(1);
  });

  it('stops at the cap and approves nothing when no take passes', async () => {
    const { ctx, p, f } = await setup(() => false);
    await startAutoVoice(ctx, p.id);
    await drain(ctx);
    expect(f.tts).toBe(AUTO_TAKES);
    expect(statuses(ctx, p.id)).not.toContain('approved');
    expect(autoVoiceState(ctx, p.id)).toMatchObject({ phase: 'owner', active: false });
    expect(autoVoiceState(ctx, p.id)!.message).toBeTruthy();
  });

  it('no evidence: one take, not approved, no further charge', async () => {
    const { ctx, p, f } = await setup(() => true, { transcribe: false });
    await startAutoVoice(ctx, p.id);
    await drain(ctx);
    expect(f.tts).toBe(1);
    expect(statuses(ctx, p.id)).toEqual(['ready']);
    expect(autoVoiceState(ctx, p.id)!.phase).toBe('owner');
  });

  it('a provider failure is shown and not paid again', async () => {
    const { ctx, p, f } = await setup(() => true);
    f.error = new ProviderError('נגמרה המכסה', false, 'quota');
    await startAutoVoice(ctx, p.id);
    await drain(ctx);
    expect(f.tts).toBe(1);
    expect(autoVoiceState(ctx, p.id)).toMatchObject({ phase: 'failed', message: expect.stringContaining('המכסה') });
  });

  it('an existing take is checked first, without a new recording; a manual take is never touched otherwise', async () => {
    const { ctx, p, f } = await setup(() => true);
    vo.generateVoiceover(ctx, p.id, { voiceId: 'il-f' });
    await drain(ctx);
    expect(statuses(ctx, p.id)).toEqual(['ready']);
    expect(autoVoiceState(ctx, p.id)).toBeNull();
    await startAutoVoice(ctx, p.id);
    await drain(ctx);
    expect(f.tts).toBe(1);
    expect(statuses(ctx, p.id)).toEqual(['approved']);
    expect(getProject(ctx.db, p.id)!.settings.elevenVoiceId).toBe('il-f');
    expect(listMedia(ctx.db, p.id, 'voiceover')).toHaveLength(1);
  });
});
