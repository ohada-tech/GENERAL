import fs from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { autoCtx } from '../src/context.js';
import { getJob, getMedia, getProject, listMedia, listScripts } from '../src/db/repo.js';
import { MEDIA_HANDLERS } from '../src/jobs/media.js';
import { drain } from '../src/jobs/worker.js';
import { ElevenLabsClient, MAYBE_CHARGED } from '../src/providers/elevenlabs.js';
import { ProviderError } from '../src/providers/types.js';
import { putDoc } from '../src/services/dna.js';
import { requestMusic } from '../src/services/music.js';
import { latestQuality } from '../src/services/quality.js';
import type { AudioFacts } from '../src/services/voice-audio.js';
import { measurePcm } from '../src/services/voice-audio.js';
import { scriptWords, type HeardWord, type ScriptLine } from '../src/services/voice-align.js';
import { judgeVoice, pickVoiceTake, requestVoiceQa, voiceQaOf, type JudgeInput } from '../src/services/voice-qa.js';
import * as cmd from '../src/workflow/commands.js';
import * as vo from '../src/workflow/voiceover.js';
import { makeCtx, projectWithBrief } from './helpers.js';

/** מדידת הקובץ: בבדיקות נקבעת ביד (בשרת זה ffmpeg) */
const audio: { value: AudioFacts | null } = { value: null };
vi.mock('../src/services/voice-audio.js', async (orig) => ({ ...(await orig<typeof import('../src/services/voice-audio.js')>()), analyzeVoice: async () => audio.value }));

beforeEach(() => {
  audio.value = null;
});

/* ---------- השיפוט עצמו ---------- */

const SCRIPT: ScriptLine[] = [
  { text: 'כל בוקר מתחיל באותו מרוץ מול השעון.' },
  { text: 'עם Zentrix התור שלכם נקבע בשתי דקות, בלי טלפונים ובלי המתנה.' },
  { text: 'הורידו עכשיו את האפליקציה.', cta: true },
];

const bare = (s: string) => s.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}%]+$/gu, '');
/** כמו התמלול: מילה אחרי מילה בקצב טבעי (כ-2.2 מילים בשנייה) */
function speak(words: string[], step = 0.45, from = 0.3): HeardWord[] {
  return words.map((text, i) => ({ text, start: from + i * step, end: from + i * step + 0.35 }));
}
const scriptHeard = () => scriptWords(SCRIPT).map((w) => bare(w.text));

function judge(heard: HeardWord[], facts: Partial<AudioFacts> | null = {}, extra: Partial<JudgeInput> = {}, loose: Array<string> = ['Zentrix']) {
  const words = scriptWords(SCRIPT);
  const end = heard.at(-1)?.end ?? 0;
  return judgeVoice({
    expected: { lines: SCRIPT, words, loose: words.map((w) => loose.some((l) => w.text.includes(l))), alts: [], hebrew: true },
    heard,
    audio: facts === null ? null : { durationSec: end + 0.6, silences: [], tail: 'ok', tailMs: 400, ...facts },
    // בלי מדידה: האורך = סוף המילה האחרונה + השוליים שנבדקים
    durationSec: end + (facts === null ? (extra.durationSec ?? 0) : 0.6),
    plannedSec: extra.plannedSec ?? 30,
  });
}

describe('judgeVoice', () => {
  it('a clean take passes, and its timings are the script words', () => {
    const j = judge(speak(scriptHeard()));
    expect(j.verdict).toBe('pass');
    expect(j.score).toBeGreaterThanOrEqual(90);
    expect(j.words.map((w) => w.text)).toEqual(scriptWords(SCRIPT).map((w) => w.text));
  });

  it('missing evidence is never a pass: no file measurement and no silence after the last word', () => {
    const heard = speak(scriptHeard());
    const noTail = judge(heard, null, { durationSec: 0.02 });
    expect(noTail.verdict).toBe('unsure');
    expect(noTail.score).toBeLessThanOrEqual(70);
    const margin = judge(heard, null, { durationSec: 0.5 });
    expect(margin.verdict).toBe('pass');
  });

  it('a file that ends inside a sound fails even when every word was transcribed', () => {
    const j = judge(speak(scriptHeard()), { tail: 'cut', tailMs: 0 });
    expect(j.verdict).toBe('fail');
    expect(j.issues.some((x) => x.ruleId === 'voice.end' && x.severity === 'fail')).toBe(true);
  });

  it('a cut ending in the transcript (last CTA word not heard) fails', () => {
    const j = judge(speak(scriptHeard().slice(0, -1)));
    expect(j.verdict).toBe('fail');
    expect(j.problems.some((p) => p.kind === 'missing' && p.word === 'האפליקציה')).toBe(true);
    expect(j.issues.some((x) => x.ruleId === 'voice.end')).toBe(true);
  });

  it('a swallowed content word fails, a swallowed light word is only a note', () => {
    const words = scriptHeard();
    const content = judge(speak(words.filter((w) => w !== 'מרוץ')));
    expect(content.verdict).toBe('fail');
    expect(content.bad.map((b) => b.word)).toContain('מרוץ');
    // "מול" הוא תוכן; "שלכם" מילת קישור
    expect(judge(speak(words.filter((w) => w !== 'מול'))).verdict).toBe('fail');
    const light = judge(speak(words.filter((w) => w !== 'שלכם')));
    expect(light.issues.filter((x) => x.severity === 'fail')).toEqual([]);
    expect(light.verdict).toBe('pass');
  });

  it('a wrong word inside the call to action fails as a CTA problem', () => {
    const j = judge(speak(scriptHeard().map((w) => (w === 'הורידו' ? 'הורדנו' : w))));
    expect(j.verdict).toBe('fail');
    expect(j.issues.some((x) => x.ruleId === 'voice.cta' || x.ruleId === 'voice.wrong')).toBe(true);
  });

  it('a brand word the ASR spells differently passes; a different word in its place fails', () => {
    const near = judge(speak(scriptHeard().map((w) => (w === 'Zentrix' ? 'זנטריקס' : w))));
    expect(near.verdict).toBe('pass');
    const wrong = judge(speak(scriptHeard().map((w) => (w === 'Zentrix' ? 'מלפפון' : w))));
    expect(wrong.verdict).toBe('fail');
    expect(wrong.issues.some((x) => x.ruleId === 'voice.name' && x.severity === 'fail')).toBe(true);
    expect(wrong.bad.map((b) => b.word)).toContain('Zentrix');
  });

  it('an unnatural silence inside a sentence fails, a pause at a full stop is only a note', () => {
    /** הקריין עוצר אחרי מילה k: כל מה שאחריה זז, והקובץ מראה שקט באותו מקום */
    const pause = (k: number, sec: number) => {
      const heard = speak(scriptHeard()).map((w, i) => (i > k ? { ...w, start: w.start + sec, end: w.end + sec } : w));
      return judge(heard, { silences: [{ start: heard[k]!.end, end: heard[k + 1]!.start }] });
    };
    // "באותו ... מרוץ": שקט של 1.5 שניות באמצע משפט
    const mid = pause(3, 1.4);
    expect(mid.verdict).toBe('fail');
    expect(mid.issues.find((x) => x.ruleId === 'voice.gap')?.severity).toBe('fail');
    // אחרי "השעון." נשימה של שנייה: להאזין, לא לפסול
    const stop = pause(6, 1.0);
    expect(stop.issues.filter((x) => x.severity === 'fail')).toEqual([]);
    expect(stop.issues.some((x) => x.ruleId === 'voice.gap' && x.severity === 'warn')).toBe(true);
    expect(pause(6, 0.2).issues.some((x) => x.ruleId === 'voice.gap')).toBe(false);
  });

  it('a stutter (repeated words) fails', () => {
    const words = scriptHeard();
    const k = words.indexOf('נקבע');
    const j = judge(speak([...words.slice(0, k + 1), 'נקבע', ...words.slice(k + 1)]));
    expect(j.verdict).toBe('fail');
    expect(j.issues.some((x) => x.ruleId === 'voice.repeat' || x.ruleId === 'voice.extra')).toBe(true);
  });

  it('pace far outside the natural range fails', () => {
    const fast = judge(speak(scriptHeard(), 0.18));
    expect(fast.issues.some((x) => x.ruleId === 'voice.pace' && x.severity === 'fail')).toBe(true);
  });

  it('the file measurement tells a cut tail from a natural decay', () => {
    const RATE = 16_000;
    const make = (decay: boolean) => {
      const n = RATE * 2;
      const pcm = new Int16Array(n + (decay ? RATE / 2 : 0));
      for (let i = 0; i < pcm.length; i++) {
        // דיבור: צליל שעולה ויורד, עם הפסקות קצרות
        const t = i / RATE;
        const env = i < n ? (Math.floor(t * 4) % 3 === 2 ? 0.02 : 0.8) : Math.max(0, 1 - (i - n) / (RATE * 0.08)) * 0.8;
        pcm[i] = Math.round(Math.sin(2 * Math.PI * 180 * t) * 20000 * (decay && i >= n ? env : i < n ? env : 0));
      }
      return pcm;
    };
    // הקובץ נגמר באמצע הברה
    const cutPcm = make(false);
    for (let i = cutPcm.length - 1600; i < cutPcm.length; i++) cutPcm[i] = Math.round(Math.sin(2 * Math.PI * 180 * (i / RATE)) * 20000 * 0.8);
    expect(measurePcm(cutPcm)?.tail).toBe('cut');
    expect(measurePcm(make(true))?.tail).toBe('ok');
    expect(measurePcm(new Int16Array(RATE))).toBeNull();
  });
});

/* ---------- מקצה לקצה: טייק, בדיקה, בחירה ---------- */

interface FakeVoice {
  tts: number;
  music: number;
  transcribe: number;
  heard: ((text: string) => HeardWord[]) | null;
  ttsError: Error | null;
}

function withVoice(ctx: ReturnType<typeof makeCtx>, opts: { transcribe?: boolean } = {}) {
  const f: FakeVoice = { tts: 0, music: 0, transcribe: 0, heard: null, ttsError: null };
  (ctx.providers as any).voice = {
    isConfigured: () => true,
    tts: async (text: string) => {
      f.tts++;
      if (f.ttsError) throw f.ttsError;
      return Buffer.from(`ID3 fake audio for ${text.length}`);
    },
    music: async () => {
      f.music++;
      return Buffer.from('ID3 fake music');
    },
    ...(opts.transcribe === false
      ? {}
      : {
          transcribe: async (_audio: Buffer, _name: string, lang?: string) => {
            f.transcribe++;
            const take = listMedia(ctx.db, (ctx as any).pid, 'voiceover').sort((a, b) => b.version - a.version)[0]!;
            const words = f.heard ? f.heard(take.prompt) : speak(take.prompt.replace(/\[[^\]]*\]/g, ' ').split(/\s+/).map(bare).filter(Boolean));
            return { languageCode: lang ?? '', text: words.map((w) => w.text).join(' '), words: words.map((w) => ({ ...w, type: 'word', speaker: 's0' })) };
          },
        }),
  };
  return f;
}

/** תסריט מאושר ע"י הלקוח: מקור הקריינות של ההפקה */
async function approvedScript(ctx: ReturnType<typeof makeCtx>) {
  const p = projectWithBrief(ctx);
  (ctx as any).pid = p.id;
  cmd.completeBrief(ctx, p.id);
  await drain(ctx);
  const v = listScripts(ctx.db, p.id)[0]!;
  cmd.approveScriptInternal(ctx, v.id);
  cmd.recordClientApproval(ctx, v.id, { approvedBy: 'לקוח' });
  return p;
}

const facts = (ctx: ReturnType<typeof makeCtx>, take: string) => {
  const t = getMedia(ctx.db, take)!.prompt.replace(/\[[^\]]*\]/g, ' ').split(/\s+/).map(bare).filter(Boolean);
  return { durationSec: 0.3 + t.length * 0.45 + 0.6, silences: [], tail: 'ok' as const, tailMs: 400 };
};

describe('voice.qa job', () => {
  it('no transcription available → unsure, never pass, and nothing is picked', async () => {
    const ctx = makeCtx();
    withVoice(ctx, { transcribe: false });
    const p = await approvedScript(ctx);
    const m = vo.generateVoiceover(ctx, p.id, { voiceId: 'v1' });
    await drain(ctx);
    expect(requestVoiceQa(ctx, m.id).jobId).toBeTruthy();
    await drain(ctx);
    const q = voiceQaOf(ctx, m.id)!;
    expect(q.verdict).toBe('unsure');
    expect(q.passed).toBe(false);
    expect((getMedia(ctx.db, m.id)!.params as any).qa.verdict).toBe('unsure');
    const report = latestQuality(ctx, p.id, 'voice', m.id);
    expect(report?.verdict).toBe('unsure');
    expect(report?.passed).toBe(false);
    expect(pickVoiceTake(ctx, p.id)).toBeNull();
  });

  it('an empty transcript or a refused transcription is unsure', async () => {
    const ctx = makeCtx();
    const f = withVoice(ctx);
    const p = await approvedScript(ctx);
    const m = vo.generateVoiceover(ctx, p.id, { voiceId: 'v1' });
    await drain(ctx);
    f.heard = () => [];
    requestVoiceQa(ctx, m.id);
    await drain(ctx);
    expect(voiceQaOf(ctx, m.id)!.verdict).toBe('unsure');
    (ctx.providers as any).voice.transcribe = async () => {
      throw new ProviderError('bad file', false, 'bad_request');
    };
    // בדיקה שלא הצליחה מותר לבקש שוב (לא בטייס: מיד)
    expect(requestVoiceQa(ctx, m.id).jobId).toBeTruthy();
    await drain(ctx);
    expect(voiceQaOf(ctx, m.id)!.verdict).toBe('unsure');
  });

  it('a clean take passes, saves script-spelled word timings, a quality report, and is not checked or transcribed twice', async () => {
    const ctx = makeCtx();
    const f = withVoice(ctx);
    const p = await approvedScript(ctx);
    const m = vo.generateVoiceover(ctx, p.id, { voiceId: 'v1' });
    await drain(ctx);
    audio.value = facts(ctx, m.id);
    requestVoiceQa(ctx, m.id);
    await drain(ctx);
    const q = voiceQaOf(ctx, m.id)!;
    expect(q.summary).toBeTruthy();
    expect(q.verdict).toBe('pass');
    expect(q.passed).toBe(true);
    const words = (getMedia(ctx.db, m.id)!.params as any).words as Array<{ text: string; start: number; end: number }>;
    const script = getMedia(ctx.db, m.id)!.prompt;
    expect(words.length).toBeGreaterThan(3);
    // הטקסט מהתסריט (כולל הפיסוק), לא מהתמלול; בלי תגית הבימוי
    expect(words.map((w) => w.text).join(' ').replace(/\s+/g, '')).toBe(script.replace(/\[[^\]]*\]/g, '').replace(/\s+/g, '').replace(/—/g, '').trim());
    for (let i = 1; i < words.length; i++) expect(words[i]!.start).toBeGreaterThanOrEqual(words[i - 1]!.end - 1e-9);
    const report = latestQuality(ctx, p.id, 'voice', m.id)!;
    expect(report.verdict).toBe('pass');
    expect(report.artifact).toBe(q.artifact);
    expect(requestVoiceQa(ctx, m.id).jobId).toBeNull();
    await drain(ctx);
    expect(f.transcribe).toBe(1);
    expect(pickVoiceTake(ctx, p.id)?.mediaId).toBe(m.id);
  });

  it('a cut take fails with the reason, and the next take is the one picked', async () => {
    const ctx = makeCtx();
    withVoice(ctx);
    const p = await approvedScript(ctx);
    const a = autoCtx(ctx, 'run-1');
    const t1 = vo.generateVoiceover(a, p.id, { voiceId: 'v1' });
    const t2 = vo.generateVoiceover(a, p.id, { voiceId: 'v1' });
    await drain(ctx);
    audio.value = { ...facts(ctx, t1.id), tail: 'cut', tailMs: 0 };
    requestVoiceQa(a, t1.id);
    await drain(ctx);
    audio.value = facts(ctx, t2.id);
    requestVoiceQa(a, t2.id);
    await drain(ctx);
    expect(voiceQaOf(ctx, t1.id)!.verdict).toBe('fail');
    expect(voiceQaOf(ctx, t1.id)!.summary).toMatch(/נחתך|הסוף/);
    expect(voiceQaOf(ctx, t2.id)!.verdict).toBe('pass');
    expect(pickVoiceTake(ctx, p.id)?.mediaId).toBe(t2.id);
  });
});

describe('generateVoiceover in autopilot mode', () => {
  it('never rejects the approved take or earlier takes and never changes the project voice', async () => {
    const ctx = makeCtx();
    const f = withVoice(ctx);
    const p = await approvedScript(ctx);
    const first = vo.generateVoiceover(ctx, p.id, { voiceId: 'owner-voice' });
    await drain(ctx);
    ctx.db.prepare("UPDATE media SET status = 'approved' WHERE id = ?").run(first.id);
    const a = autoCtx(ctx, 'run-1');
    const t2 = vo.generateVoiceover(a, p.id, { voiceId: 'other-voice' });
    const t3 = vo.generateVoiceover(a, p.id, {});
    await drain(ctx);
    expect(getMedia(ctx.db, first.id)!.status).toBe('approved');
    expect(getMedia(ctx.db, t2.id)!.status).toBe('ready');
    expect(getMedia(ctx.db, t3.id)!.status).toBe('ready');
    expect(getMedia(ctx.db, t2.id)!.params.auto).toBe(true);
    expect(getMedia(ctx.db, t2.id)!.params.besideApproved).toBe(first.id);
    expect(getProject(ctx.db, p.id)!.settings.elevenVoiceId).toBe('owner-voice');
    expect(f.tts).toBe(3);
  });

  it('reads only the production script: a draft is never voiced by the autopilot', async () => {
    const ctx = makeCtx();
    withVoice(ctx);
    const p = projectWithBrief(ctx);
    cmd.completeBrief(ctx, p.id);
    await drain(ctx);
    expect(() => vo.generateVoiceover(autoCtx(ctx, 'run-1'), p.id, { voiceId: 'v1' })).toThrow(/תסריט מאושר/);
    // בלחיצה של הבעלים הטיוטה עדיין נקראת כמו קודם
    expect(vo.generateVoiceover(ctx, p.id, { voiceId: 'v1' }).status).toBe('generating');
  });

  it('sends the dictionary spelling to the TTS but keeps the script text on the take', async () => {
    const ctx = makeCtx();
    const sent: string[] = [];
    withVoice(ctx);
    (ctx.providers as any).voice.tts = async (text: string) => {
      sent.push(text);
      return Buffer.from('ID3 x');
    };
    const p = await approvedScript(ctx);
    putDoc(ctx, 'pronunciation', [{ word: 'אימון', say: 'אִימּוּן' }]);
    const m = vo.generateVoiceover(ctx, p.id, { voiceId: 'v1' });
    await drain(ctx);
    expect(sent[0]).toContain('אִימּוּן');
    expect(getMedia(ctx.db, m.id)!.prompt).not.toContain('אִימּוּן');
    expect(getMedia(ctx.db, m.id)!.params.spokenText).toBe(sent[0]);
  });
});

describe('paid audio is paid once', () => {
  it('a restart after the provider answered reuses the saved file (no second TTS charge)', async () => {
    const ctx = makeCtx();
    const f = withVoice(ctx);
    const p = await approvedScript(ctx);
    const m = vo.generateVoiceover(ctx, p.id, { voiceId: 'v1' });
    const row = ctx.db.prepare("SELECT id FROM jobs WHERE type = 'voiceover.generate' AND json_extract(payload, '$.mediaId') = ?").get(m.id) as { id: string };
    const job = getJob(ctx.db, row.id)!;
    // ריצה שנקטעה לפני השמירה במסד (קריסה / פריסה), ואז ריצה חוזרת
    await MEDIA_HANDLERS['voiceover.generate'].run(ctx, job);
    expect(getMedia(ctx.db, m.id)!.params.providerSavedAt).toBeTruthy();
    await MEDIA_HANDLERS['voiceover.generate'].run(ctx, job);
    await drain(ctx);
    expect(f.tts).toBe(1);
    expect(getMedia(ctx.db, m.id)!.status).toBe('ready');
  });

  it('a call that may have been charged is not retried by itself', async () => {
    const ctx = makeCtx();
    const f = withVoice(ctx);
    const p = await approvedScript(ctx);
    f.ttsError = new ProviderError('connection dropped', false, MAYBE_CHARGED);
    const m = vo.generateVoiceover(ctx, p.id, { voiceId: 'v1' });
    await drain(ctx);
    expect(getMedia(ctx.db, m.id)!.status).toBe('failed');
    const row = ctx.db.prepare("SELECT id FROM jobs WHERE type = 'voiceover.generate' AND json_extract(payload, '$.mediaId') = ?").get(m.id) as { id: string };
    ctx.db.prepare("UPDATE media SET status = 'generating' WHERE id = ?").run(m.id);
    f.ttsError = null;
    await expect(MEDIA_HANDLERS['voiceover.generate'].run(ctx, getJob(ctx.db, row.id)!)).rejects.toThrow(/כבר נשלחה/);
    expect(f.tts).toBe(1);
  });

  it('a clear refusal (rate limit) is retried and paid once', async () => {
    const ctx = makeCtx();
    const f = withVoice(ctx);
    const p = await approvedScript(ctx);
    f.ttsError = new ProviderError('busy', true, 'rate_limit');
    const m = vo.generateVoiceover(ctx, p.id, { voiceId: 'v1' });
    await drain(ctx);
    f.ttsError = null;
    ctx.advance(600);
    await drain(ctx);
    expect(getMedia(ctx.db, m.id)!.status).toBe('ready');
    expect(f.tts).toBe(2);
  });

  it('music: one take per direction, ElevenLabs only, an approved track is kept in autopilot mode', async () => {
    const ctx = makeCtx();
    const f = withVoice(ctx);
    const p = await approvedScript(ctx);
    const a = autoCtx(ctx, 'run-1');
    const m1 = requestMusic(a, p.id)!;
    const again = requestMusic(a, p.id)!;
    expect(again.id).toBe(m1.id);
    await drain(ctx);
    expect(f.music).toBe(1);
    expect(ctx.kie.music).toBe(0);
    expect(requestMusic(a, p.id)!.id).toBe(m1.id);
    ctx.db.prepare("UPDATE media SET status = 'approved' WHERE id = ?").run(m1.id);
    expect(requestMusic(a, p.id)!.id).toBe(m1.id);
    await drain(ctx);
    expect(f.music).toBe(1);
  });
});

describe('ElevenLabs client: what may be retried', () => {
  const client = (fetchFn: any) => new ElevenLabsClient({ apiKey: 'test-key', baseUrl: 'https://example.invalid' }, fetchFn);
  it('a dropped connection on a paid call is maybe-charged; a refused connection is safe to retry', async () => {
    const dropped = client(async () => {
      throw new Error('socket hang up');
    });
    await expect(dropped.tts('שלום', 'v', 'm')).rejects.toMatchObject({ code: MAYBE_CHARGED, retryable: false });
    const refused = client(async () => {
      throw Object.assign(new Error('connect ECONNREFUSED'), { cause: { code: 'ECONNREFUSED' } });
    });
    await expect(refused.tts('שלום', 'v', 'm')).rejects.toMatchObject({ code: 'network', retryable: true });
  });

  it('gateway errors on paid calls are maybe-charged, rate limit is retryable, quota is not', async () => {
    const res = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
    await expect(client(res(502, {})).music('x', 1000)).rejects.toMatchObject({ code: MAYBE_CHARGED, retryable: false });
    await expect(client(res(429, { detail: { message: 'too many concurrent requests limit' } })).tts('x', 'v', 'm')).rejects.toMatchObject({ code: 'rate_limit', retryable: true });
    await expect(client(res(401, { detail: { status: 'quota_exceeded', message: 'quota' } })).tts('x', 'v', 'm')).rejects.toMatchObject({ code: 'quota', retryable: false });
    await expect(client(async () => new Response(new Uint8Array(0), { status: 200 })).soundEffect('door', 2)).rejects.toMatchObject({ code: MAYBE_CHARGED });
  });

  it('sound effects clamp the duration; transcription keeps word ends and confidence', async () => {
    const bodies: any[] = [];
    const c = client(async (url: string, init: any) => {
      if (String(url).includes('speech-to-text')) {
        return new Response(JSON.stringify({ language_code: 'heb', language_probability: 0.98, text: 'שלום', words: [{ text: 'שלום', start: 0.1, end: 0.5, type: 'word', speaker_id: 's0', logprob: -0.1 }, { text: 'x', start: 0.9, end: 0.2 }] }), { status: 200 });
      }
      bodies.push(JSON.parse(init.body));
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    });
    await c.soundEffect('door closing', 40);
    await c.soundEffect('tap', 0.1, { promptInfluence: 3 });
    expect(bodies[0]).toMatchObject({ text: 'door closing', duration_seconds: 22 });
    expect(bodies[1]).toMatchObject({ duration_seconds: 0.5, prompt_influence: 1 });
    const t = await c.transcribe(Buffer.from('x'), 'a.mp3', 'he');
    expect(t.words[0]).toMatchObject({ text: 'שלום', start: 0.1, end: 0.5 });
    expect(t.words[0]!.p).toBeCloseTo(Math.exp(-0.1));
    expect(t.words[1]!.end).toBe(0.9);
  });
});

it('keeps a file reference check: the take file exists on disk', async () => {
  const ctx = makeCtx();
  withVoice(ctx);
  const p = await approvedScript(ctx);
  const m = vo.generateVoiceover(ctx, p.id, { voiceId: 'v1' });
  await drain(ctx);
  const row = ctx.db.prepare('SELECT stored_path FROM assets WHERE id = ?').get(getMedia(ctx.db, m.id)!.assetId) as { stored_path: string };
  expect(fs.existsSync(row.stored_path)).toBe(true);
  expect(row.stored_path.endsWith(`${m.id}.provider.mp3`)).toBe(true);
});
