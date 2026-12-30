/**
 * ElevenLabs ישירות (מפתח של המשתמש): קריינות מכל קול בחשבון — כולל קולות משובטים ומעוצבים —
 * ומוזיקה (Eleven Music). התשובה היא קובץ האודיו עצמו (סינכרוני), אין משימה לחכות לה.
 */
import { ProviderError } from './types.js';

export interface ElevenConfig {
  apiKey: string;
  baseUrl: string;
  /** מפתח שני: נכנס לפעולה לבד כשהמכסה בראשון נגמרת, או כשהקול קיים רק בחשבון שלו */
  backup?: { apiKey: string };
}

export interface ElevenVoice {
  id: string;
  name: string;
  category: string;
  description: string;
  /** מין, מבטא, גיל ושפה, כשהקול מתויג */
  labels?: { gender?: string; accent?: string; age?: string; language?: string };
}

export interface ScribeWord {
  text: string;
  start: number;
  /** סוף המילה. מגיע תמיד מהתמלול (רשות בטיפוס רק בשביל מי שבונה מילים ביד) */
  end?: number;
  type: string;
  speaker: string;
  /** כמה התמלול בטוח במילה (0–1), כשהוא אומר */
  p?: number;
}

export interface ScribeResult {
  languageCode: string;
  text: string;
  words: ScribeWord[];
  /** כמה התמלול בטוח בשפה (0–1), כשהוא אומר */
  languageProbability?: number;
}

/** הבקשה יצאה והתשובה לא הגיעה עד הסוף: אולי כבר חויב, ולכן אין ניסיון חוזר אוטומטי */
export const MAYBE_CHARGED = 'maybe_charged';

/** תקלות שקורות לפני שהבקשה יצאה מהשרת — בוודאות לא חויב */
const NOT_SENT = new Set(['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'EAI_FAIL', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'UND_ERR_CONNECT_TIMEOUT']);
function neverSent(e: unknown, depth = 0): boolean {
  if (!e || typeof e !== 'object' || depth > 3) return false;
  const x = e as { code?: unknown; syscall?: unknown; cause?: unknown; errors?: unknown[] };
  if (NOT_SENT.has(String(x.code ?? '')) || x.syscall === 'connect' || x.syscall === 'getaddrinfo') return true;
  if (Array.isArray(x.errors) && x.errors.length && x.errors.every((y) => neverSent(y, depth + 1))) return true;
  return neverSent(x.cause, depth + 1);
}
/** שער ביניים ענה במקום ElevenLabs: הבקשה אולי הושלמה מאחוריו */
const GATEWAY = new Set([408, 499, 502, 504, 520, 521, 522, 523, 524, 525, 526, 527]);

type FetchFn = typeof fetch;
type CallInit = RequestInit & { apiKey?: string; timeoutMs?: number; paid?: boolean };

export class ElevenLabsClient {
  constructor(
    private readonly cfg: ElevenConfig,
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  isConfigured() {
    return Boolean(this.cfg.apiKey || this.cfg.backup?.apiKey);
  }

  /** המפתחות לפי הסדר: הראשון ואז הגיבוי */
  private keys(): string[] {
    return [...new Set([this.cfg.apiKey, this.cfg.backup?.apiKey ?? ''].filter(Boolean))];
  }

  /**
   * הראשון קודם, תמיד: כשהמכסה שלו מתחדשת חוזרים אליו לבד. עוברים לשני רק על סירוב שבוודאות לא חויב
   * (נגמרה המכסה, או שהקול לא קיים בחשבון). תקלת רשת או ספק לא מעבירה, כדי לא לשלם פעמיים.
   */
  private async call(path: string, init: CallInit = {}): Promise<Response> {
    const [first, second] = this.keys();
    if (init.apiKey || !second) return this.send(path, { ...init, apiKey: init.apiKey ?? first });
    try {
      return await this.send(path, { ...init, apiKey: first });
    } catch (e) {
      const code = e instanceof ProviderError ? e.code : '';
      if (code !== 'quota' && code !== 'no_voice') throw e;
      try {
        return await this.send(path, { ...init, apiKey: second });
      } catch (e2) {
        const code2 = e2 instanceof ProviderError ? e2.code : '';
        if (code === 'quota' && code2 === 'quota') throw new ProviderError('נגמרה המכסה בשני מפתחות ElevenLabs.', false, 'quota');
        if (code === 'quota' && code2 === 'no_voice') throw new ProviderError('נגמרה המכסה במפתח ElevenLabs הראשון, והקול הזה לא קיים בחשבון של המפתח השני. בחר קול אחר או הוסף את הקול לחשבון השני.', false, 'quota');
        if (code === 'no_voice' && code2 === 'quota') throw new ProviderError('הקול הזה קיים רק בחשבון של מפתח ElevenLabs השני, ושם נגמרה המכסה.', false, 'quota');
        throw e2;
      }
    }
  }

  /** paid = קריאה שעולה כסף: ניסיון חוזר רק כשבטוח שלא חויב */
  private async send(path: string, init: CallInit): Promise<Response> {
    const { apiKey: key, timeoutMs, paid, ...req } = init;
    if (!key) throw new ProviderError('ElevenLabs לא מחובר — הדבק מפתח ב"מפתחות" בסרגל העליון.', false, 'missing_api_key');
    let res: Response;
    try {
      res = await this.fetchFn(`${this.cfg.baseUrl}${path}`, {
        ...req,
        // FormData קובע לבד את ה-Content-Type (עם boundary)
        headers: { 'xi-api-key': key, ...(typeof req.body === 'string' ? { 'Content-Type': 'application/json' } : {}), ...(req.headers ?? {}) },
        signal: AbortSignal.timeout(timeoutMs ?? 60_000),
      });
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (paid && !neverSent(e)) throw new ProviderError(`הקשר עם ElevenLabs נותק באמצע (${why}). אולי כבר חויב, לכן לא מנסים שוב לבד.`, false, MAYBE_CHARGED);
      throw new ProviderError(`שגיאת רשת מול ElevenLabs: ${why}`, true, 'network');
    }
    if (res.ok) return res;
    let msg = '';
    let status = '';
    try {
      const j: any = await res.json();
      status = String(j?.detail?.status ?? '');
      msg = j?.detail?.message ?? j?.detail?.status ?? (typeof j?.detail === 'string' ? j.detail : JSON.stringify(j?.detail ?? j));
    } catch {
      /* ignore */
    }
    if (status === 'quota_exceeded') throw new ProviderError(`נגמרה המכסה ב-ElevenLabs: ${msg}`, false, 'quota');
    if (status === 'voice_not_found') throw new ProviderError(`הקול לא נמצא בחשבון ElevenLabs: ${msg}`, false, 'no_voice');
    if (res.status === 401) throw new ProviderError(`ElevenLabs דחה את המפתח: ${msg}`, false, 'auth');
    // יותר מדי בקשות במקביל: זמני. ההודעה כוללת "limit" אבל המכסה לא נגמרה
    if (res.status === 429) throw new ProviderError(`ElevenLabs הגביל בקשות: ${msg}`, true, 'rate_limit');
    if (res.status === 402 || /quota|credits|limit/i.test(msg)) throw new ProviderError(`נגמרה המכסה ב-ElevenLabs: ${msg}`, false, 'quota');
    if (paid && GATEWAY.has(res.status)) throw new ProviderError(`ElevenLabs לא ענה עד הסוף (${res.status}). אולי כבר חויב, לכן לא מנסים שוב לבד.`, false, MAYBE_CHARGED);
    if (res.status >= 500) throw new ProviderError(`שגיאת שרת ElevenLabs (${res.status}): ${msg}`, true, 'server');
    throw new ProviderError(`ElevenLabs החזיר ${res.status}: ${msg}`, false, 'bad_request');
  }

  /** קריאה בתשלום שמחזירה קובץ אודיו. אחרי תשובה תקינה אין ניסיון חוזר — גם אם הקובץ נקטע בדרך */
  private async paidAudio(path: string, body: Record<string, unknown>, timeoutMs: number): Promise<Buffer> {
    const res = await this.call(path, { method: 'POST', body: JSON.stringify(body), timeoutMs, paid: true });
    let data: Buffer;
    try {
      data = Buffer.from(await res.arrayBuffer());
    } catch (e) {
      throw new ProviderError(`הקובץ מ-ElevenLabs נקטע בדרך (${e instanceof Error ? e.message : String(e)}). אולי כבר חויב, לכן לא מנסים שוב לבד.`, false, MAYBE_CHARGED);
    }
    if (!data.length) throw new ProviderError('ElevenLabs החזיר קובץ ריק. אולי כבר חויב, לכן לא מנסים שוב לבד.', false, MAYBE_CHARGED);
    return data;
  }

  /** בדיקת חיבור — לא עולה כסף. מחזירה כמה תווים נשארו במכסה. */
  async verify(apiKey = this.cfg.apiKey): Promise<{ ok: true; credits?: number } | { ok: false; code: string; message: string }> {
    try {
      const res = await this.call('/v1/user/subscription', { apiKey });
      const j: any = await res.json();
      const left = Number(j?.character_limit ?? 0) - Number(j?.character_count ?? 0);
      return { ok: true, credits: Number.isFinite(left) ? left : undefined };
    } catch (e) {
      const err = e as ProviderError;
      return { ok: false, code: err.code ?? 'error', message: err.message };
    }
  }

  /** הקולות מכל החשבונות המחוברים, בלי כפילויות. חשבון אחד שלא עונה לא מסתיר את הקולות של השני */
  async voices(): Promise<ElevenVoice[]> {
    const keys = this.keys();
    if (keys.length < 2) return this.voicesOf(keys[0]);
    const got = await Promise.allSettled(keys.map((k) => this.voicesOf(k)));
    const ok = got.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    if (!ok.length) throw (got[0] as PromiseRejectedResult).reason;
    const seen = new Set<string>();
    return ok.flat().filter((v) => !seen.has(v.id) && seen.add(v.id));
  }

  /** הקולות שאפשר להקליט בהם עכשיו טקסט באורך הזה: כשבראשון לא נשארה מספיק מכסה, רק אלה של החשבון השני */
  async voicesFor(chars: number): Promise<ElevenVoice[]> {
    const [first, second] = this.keys();
    if (!second) return this.voices();
    const left = await this.verify(first);
    return left.ok && left.credits !== undefined && left.credits < chars ? this.voicesOf(second) : this.voices();
  }

  private async voicesOf(apiKey: string | undefined): Promise<ElevenVoice[]> {
    const res = await this.send('/v1/voices', { apiKey });
    const j: any = await res.json();
    return ((j?.voices ?? []) as any[]).map((v) => ({
      id: String(v.voice_id),
      name: String(v.name ?? ''),
      category: String(v.category ?? ''),
      description: String(v.description ?? v.labels?.description ?? ''),
      labels: Object.fromEntries(['gender', 'accent', 'age', 'language'].filter((k) => v.labels?.[k]).map((k) => [k, String(v.labels[k])])),
    }));
  }

  async tts(text: string, voiceId: string, modelId: string) {
    return this.paidAudio(`/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`, { text, model_id: modelId }, 300_000);
  }

  /** אפקט קולי לפי תיאור באנגלית (0.5–22 שניות). promptInfluence: 0 = חופשי, 1 = צמוד לתיאור */
  async soundEffect(prompt: string, seconds: number, opts: { promptInfluence?: number } = {}) {
    const duration = Math.max(0.5, Math.min(22, Math.round((Number(seconds) || 2) * 10) / 10));
    const influence = opts.promptInfluence === undefined ? null : Math.max(0, Math.min(1, opts.promptInfluence));
    return this.paidAudio('/v1/sound-generation', { text: prompt, duration_seconds: duration, ...(influence === null ? {} : { prompt_influence: influence }) }, 180_000);
  }

  /** תמלול (Scribe) עם הפרדת דוברים. מחזיר את המילים עם תחילה, סוף, דובר ורמת ביטחון */
  async transcribe(audio: Buffer, filename: string, languageCode?: string): Promise<ScribeResult> {
    const fd = new FormData();
    fd.append('model_id', 'scribe_v1');
    fd.append('diarize', 'true');
    fd.append('tag_audio_events', 'false');
    if (languageCode) fd.append('language_code', languageCode);
    fd.append('file', new Blob([new Uint8Array(audio)]), filename);
    const res = await this.call('/v1/speech-to-text', { method: 'POST', body: fd, timeoutMs: 900_000 });
    const j: any = await res.json();
    const langP = Number(j?.language_probability);
    return {
      languageCode: String(j?.language_code ?? ''),
      text: String(j?.text ?? ''),
      ...(j?.language_probability != null && Number.isFinite(langP) ? { languageProbability: langP } : {}),
      words: ((Array.isArray(j?.words) ? j.words : []) as any[]).map((w) => {
        const start = Number(w?.start) || 0;
        const end = Number(w?.end);
        const p = w?.logprob == null ? NaN : Math.exp(Number(w.logprob));
        return {
          text: String(w?.text ?? ''),
          start,
          end: Number.isFinite(end) && end >= start ? end : start,
          type: String(w?.type ?? 'word'),
          speaker: String(w?.speaker_id ?? ''),
          ...(Number.isFinite(p) ? { p: Math.max(0, Math.min(1, p)) } : {}),
        };
      }),
    };
  }

  async music(prompt: string, lengthMs: number) {
    return this.paidAudio('/v1/music', { prompt, music_length_ms: Math.max(3000, Math.min(600_000, Math.round(lengthMs))) }, 600_000);
  }
}
