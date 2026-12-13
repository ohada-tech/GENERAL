/**
 * באיזה מנוע/כלי נוצר טייק (תמונה או קליפ) — לתצוגה ליד כל גרסה של שוט.
 * המקור: שדה model שנשמר בהעלאה/ביצירה, ואם הוא לא חד-משמעי ("Nano Banana / ChatGPT") —
 * החתימה שנמצאה בקובץ עצמו (C2PA של OpenAI / Google) ואחריה ההערה של הטייק ("NB — ...").
 * כשאין שום ראיה — אומרים במפורש שלא נרשם, ולא מנחשים.
 */
export interface MediaEngine {
  /** תווית קצרה לתמונה הממוזערת: NB Pro / GPT / Seedream / ? */
  short: string;
  /** שם מלא: "Nano Banana Pro · Higgsfield Unlimited" */
  label: string;
  /** false = לא נרשם באיזה מנוע נוצר */
  known: boolean;
}

type EngineInput = {
  provider?: string | null;
  model?: string | null;
  params?: Record<string, unknown> | null;
  note?: string | null;
};

const NB_RE = /nano[\s_-]?banana|\bNB\b|ננו[\s-]?בננה/i;
const GPT_RE = /chat\s?gpt|\bgpt\b|gpt[-\s]?image|gpt-?4o|openai|dall-?e/i;

function nbName(text: string): { short: string; name: string } {
  if (/pro|פרו/i.test(text)) return { short: 'NB Pro', name: 'Nano Banana Pro' };
  if (/banana[\s_-]?2\b|בננה\s?2\b/i.test(text)) return { short: 'NB 2', name: 'Nano Banana 2' };
  return { short: 'NB', name: 'Nano Banana' };
}

/** מודלים מוכרים נוספים (תמונה ווידאו) — שם קצר לתמונה הממוזערת */
const OTHER: { re: RegExp; short: string; name: string }[] = [
  { re: /seedream/i, short: 'Seedream', name: 'Seedream' },
  { re: /seedance/i, short: 'Seedance', name: 'Seedance' },
  { re: /kling/i, short: 'Kling', name: 'Kling' },
  { re: /\bveo/i, short: 'Veo', name: 'Veo' },
  { re: /sora/i, short: 'Sora', name: 'Sora' },
  { re: /hailuo|minimax/i, short: 'Hailuo', name: 'Hailuo' },
  // Happy Wan ("Happy Wan Prime · 1080p", וב-CLI של Higgsfield: happy_wan / happy_wan_prime) הוא מנוע נפרד —
  // לפני Wan הכללי, כדי שלא ייספר כ-Wan
  { re: /happy[\s_-]*wan/i, short: 'Happy Wan', name: 'Happy Wan' },
  // Wan 2.2 / wan2_5 / wan3_0 (job_type של ה-CLI); \b לא עובד אחרי "_", ולכן גם wan שאחריו ספרה
  { re: /\bwan\b|(^|[^a-z])wan[\s_-]?\d/i, short: 'Wan', name: 'Wan' },
  { re: /runway/i, short: 'Runway', name: 'Runway' },
  { re: /midjourney|\bmj\b/i, short: 'MJ', name: 'Midjourney' },
  { re: /flux/i, short: 'Flux', name: 'Flux' },
  { re: /imagen/i, short: 'Imagen', name: 'Imagen' },
  { re: /soul/i, short: 'Soul', name: 'Higgsfield Soul' },
  { re: /photoedit/i, short: 'PE', name: 'PHOTOEDIT (עריכה ידנית)' },
  { re: /intone|lipsync|ליפסינק/i, short: 'Lipsync', name: 'ליפסינק' },
];

function channel(m: EngineInput, text: string): string {
  const source = String(m.params?.source ?? '');
  if (m.provider === 'higgsfield' || /higgsfield/i.test(text)) {
    const unlimited = source === 'higgsfield-unlimited' || /unlimited|אנלימיטד/i.test(text);
    return ` · Higgsfield${unlimited ? ' Unlimited' : ''}`;
  }
  if (m.provider === 'kie') return ' · KIE';
  return '';
}

/** פרטים נוספים שנרשמו עם המודל (2K, "עריכה מגרסה 6") — נשמרים בשם המלא */
function details(model: string): string {
  const inParens = model.match(/\(([^)]*)\)/)?.[1]?.trim();
  const res = model.match(/\b(1K|2K|4K|720p|1080p)\b/i)?.[1];
  const parts = (inParens ? inParens.split(/,\s*/) : []).filter((p) => !/higgsfield|unlimited/i.test(p));
  if (res && !parts.some((p) => p.toUpperCase() === res.toUpperCase())) parts.unshift(res);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

export function mediaEngine(m: EngineInput): MediaEngine {
  const model = String(m.model ?? '').trim();
  const note = String(m.note ?? '');
  const detected = String(m.params?.detectedEngine ?? '');
  const ch = channel(m, model);
  const nb = NB_RE.test(model);
  const gpt = GPT_RE.test(model);

  const asNb = (text: string, extra = '') => {
    const n = nbName(text);
    return { short: n.short, label: `${n.name}${details(model)}${ch}${extra}`, known: true };
  };
  const asGpt = (extra = '') => ({ short: 'GPT', label: `ChatGPT${details(model)}${extra}`, known: true });

  if (nb && !gpt) return asNb(model);
  if (gpt && !nb) return asGpt();

  // לא חד-משמעי ("Nano Banana / ChatGPT") או שלא נרשם מודל: חתימה בקובץ, ואחריה ההערה
  if (detected === 'gpt') return asGpt(' · לפי חתימת הקובץ');
  if (detected === 'google') return asNb(model, ' · לפי חתימת הקובץ');
  if (nb && gpt) {
    const noteNb = NB_RE.test(note);
    const noteGpt = GPT_RE.test(note);
    if (noteNb && !noteGpt) return asNb(note, ' · לפי ההערה');
    if (noteGpt && !noteNb) return asGpt(' · לפי ההערה');
    return { short: 'NB/GPT', label: 'Nano Banana או ChatGPT — לא נרשם איזה מהם', known: false };
  }

  for (const o of OTHER) if (o.re.test(model)) return { short: o.short, label: `${model.length > o.name.length + 2 ? model : o.name}${ch}`, known: true };

  if (m.provider === 'ffmpeg') return { short: 'ffmpeg', label: 'הרכבה במערכת (ffmpeg)', known: true };
  if (m.provider === 'system') return { short: 'מערכת', label: 'נחתך במערכת', known: true };
  if (!model && m.provider === 'kie') return { short: 'KIE', label: 'KIE — המודל עוד לא נרשם', known: false };
  if (!model || model === 'הועלה ידנית') {
    if (m.provider === 'higgsfield') return { short: 'HF', label: `Higgsfield${ch.includes('Unlimited') ? ' Unlimited' : ''} — לא נרשם מודל`, known: false };
    return { short: '?', label: 'הועלה ידנית — לא נרשם באיזה מנוע נוצר', known: false };
  }
  if (/^higgsfield/i.test(model)) return { short: 'HF', label: `${model} — לא נרשם מודל`, known: false };
  // מודל אחר שנרשם — מציגים כמו שהוא
  return { short: model.split(/[\s·(/]/)[0].slice(0, 9) || '?', label: `${model}${ch}`, known: true };
}

/**
 * חתימת המנוע מתוך הקובץ עצמו (מטא-דאטה C2PA): ChatGPT מטביע "OpenAI"/"gpt-image",
 * ו-Gemini/Nano Banana מטביע "Made with Google AI". קובץ שנשמר מחדש (JPEG מצילום מסך) — בלי חתימה.
 */
export function detectEngineFromBytes(buf: Uint8Array): 'gpt' | 'google' | null {
  // מחפשים כ-latin1 כדי לא לפספס מחרוזות ASCII בתוך בינארי
  let s = '';
  const n = buf.length;
  for (let i = 0; i < n; i += 8192) s += String.fromCharCode(...buf.subarray(i, Math.min(n, i + 8192)));
  if (/OpenAI|gpt-image|ChatGPT|GPT-4o/.test(s)) return 'gpt';
  if (/Made with Google AI|Google Gemini|Nano Banana|gemini-\d/i.test(s)) return 'google';
  return null;
}
