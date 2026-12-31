/**
 * שלבי ההפקה 05–09: תוצרי מדיה (פריים, קליפ, קריינות, מוזיקה, סרטון סופי),
 * קטלוג המודלים שמופעלים דרך KIE ומחירון לחישוב עלות לפני כל אישור.
 * המחירים בקרדיטים של KIE (קרדיט = $0.005). העלות בפועל נקראת מתשובת KIE ונשמרת.
 */
export const KIE_USD_PER_CREDIT = 0.005;

/** vo_segment = קטע הקריינות של שוט ליפסינק (נחתך בשקט); lipsync = הקליפ אחרי ליפסינק (Intone) */
export type MediaKind = 'frame' | 'clip' | 'voiceover' | 'music' | 'final' | 'vo_segment' | 'lipsync';
export type MediaStatus = 'generating' | 'ready' | 'approved' | 'rejected' | 'failed';

export interface Media {
  id: string;
  projectId: string;
  shotId: string | null;
  kind: MediaKind;
  version: number;
  status: MediaStatus;
  provider: string;
  model: string;
  prompt: string;
  params: Record<string, unknown>;
  assetId: string | null;
  mime: string | null;
  durationSec: number | null;
  costCredits: number | null;
  error: string | null;
  note: string;
  /** אוהד סימן לייק על הטייק (סימון אישי בלבד) */
  liked: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ImageModelDef {
  id: string;
  apiModel: string;
  label: string;
  credits: number;
  /** שם שדה יחס התמונה ושדה תמונות הייחוס ב-API */
  aspectField: 'aspect_ratio' | 'image_size';
  refsField: 'image_input' | 'image_urls' | null;
  extra?: Record<string, unknown>;
  aspects: string[];
}

export const IMAGE_MODELS: ImageModelDef[] = [
  {
    id: 'nano-banana-2',
    apiModel: 'nano-banana-2',
    label: 'Nano Banana 2 · איכות טובה, זול',
    credits: 4,
    aspectField: 'aspect_ratio',
    refsField: 'image_input',
    extra: { resolution: '2K', output_format: 'png' },
    aspects: ['1:1', '9:16', '16:9', '4:5', '3:4', '4:3', '21:9'],
  },
  {
    id: 'nano-banana-pro',
    apiModel: 'nano-banana-pro',
    label: 'Nano Banana Pro · האיכות הגבוהה ביותר',
    credits: 24,
    aspectField: 'aspect_ratio',
    refsField: 'image_input',
    extra: { resolution: '2K', output_format: 'png' },
    aspects: ['1:1', '9:16', '16:9', '4:5', '3:4', '4:3', '21:9'],
  },
  {
    id: 'seedream-5-lite',
    apiModel: 'seedream/5-lite-text-to-image',
    label: 'Seedream 5 Lite · ריאליסטי, זול',
    credits: 5,
    aspectField: 'aspect_ratio',
    refsField: null,
    extra: { quality: 'basic' },
    aspects: ['1:1', '9:16', '16:9', '4:3', '3:4', '21:9'],
  },
];

export interface VideoModelDef {
  id: string;
  apiModel: string;
  label: string;
  /** קרדיטים לשנייה */
  creditsPerSec: number;
  /** משכי וידאו נתמכים (שניות) */
  durations: number[];
  /** שדה התמונה הראשונה בבקשה: מערך (image_urls / input_urls) או כתובת בודדת (image_url / first_frame_url) */
  imageField: 'image_urls' | 'input_urls' | 'image_url' | 'first_frame_url';
  durationAsString: boolean;
  hasAspect: boolean;
  extra?: Record<string, unknown>;
  /** מילות מפתח בשדה animationModel של השוט שמפנות למודל הזה (המפתח הארוך ביותר שנמצא מנצח) */
  match: string[];
  /** קיים רק בהיגספילד — הפקה דרך KIE רצה במודל ברירת המחדל (kieVideoModel) */
  hfOnly?: boolean;
  /** רץ רק באנלימיטד בדפדפן — אין לו מזהה ב-CLI, ולכן לא זמין בקרדיטים */
  unlimitedOnly?: boolean;
}

/**
 * מודלי ההנפשה (KIE, docs.kie.ai, נבדק 23.10.2026). שלושתם גם ב-Higgsfield Unlimited, כך שאותה המלצה
 * בסטורי בורד מתאימה גם לייצור ידני בלי קרדיטים. הסדר קובע: הראשון הוא ברירת המחדל, ו-Mini לפני Seedance 2.0
 * כדי ש"Seedance 2.0 Mini" לא ייתפס כ-Seedance 2.0. מזהים ישנים (kling-2.6, seedance-1.5-pro, hailuo-2.3)
 * נופלים לברירת המחדל, ו"Kling 2.6" / "Seedance 1.5 Pro" בשוטים ישנים מנותבים למודל החדש לפי מילת המפתח.
 */
export const VIDEO_MODELS: VideoModelDef[] = [
  {
    id: 'kling-3.0',
    apiModel: 'kling-3.0/video',
    label: 'Kling 3.0 · ברירת מחדל, תנועה ומצלמה קולנועיות',
    creditsPerSec: 18, // pro בלי סאונד, 1080p
    durations: [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    imageField: 'image_urls',
    durationAsString: true,
    // עם תמונה ראשונה הקליפ מקבל את יחס התמונה, ו-KIE מתעלם מ-aspect_ratio
    hasAspect: false,
    extra: { sound: false, mode: 'pro', multi_shots: false },
    match: ['kling'],
  },
  {
    // Higgsfield בלבד (CLI: kling4_0, נבדק 2.12.2026); ב-KIE המזהה לא אומת
    id: 'kling-4.0',
    apiModel: '',
    label: 'Kling 4 · הדור החדש, היגספילד',
    creditsPerSec: 0,
    durations: [4, 5, 6, 7, 8, 9, 10],
    imageField: 'image_urls',
    durationAsString: true,
    hasAspect: false,
    match: ['kling 4', 'kling-4', 'kling4'],
    hfOnly: true,
  },
  // הדגם שרץ באנלימיטד בדפדפן בלבד (720p, 5 שניות); אין לו מזהה ב-CLI. match ריק: שוט ישן עם "Kling 2.5" ממשיך ל-Kling 3.0
  {
    id: 'kling-2.5-turbo',
    apiModel: '',
    label: 'Kling 2.5 Turbo · אנלימיטד בלבד, 720p ו-5 שניות, לשוטים בלי פנים',
    creditsPerSec: 0,
    durations: [5],
    imageField: 'image_urls',
    durationAsString: true,
    hasAspect: false,
    match: [],
    hfOnly: true,
    unlimitedOnly: true,
  },
  {
    id: 'seedance-2-mini',
    apiModel: 'bytedance/seedance-2-mini',
    label: 'Seedance 2.0 Mini · שוטים פשוטים, חסכוני',
    creditsPerSec: 8.2, // 720p
    durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    imageField: 'first_frame_url',
    durationAsString: false,
    hasAspect: true,
    extra: { resolution: '720p', generate_audio: false },
    match: ['seedance 2.0 mini', 'seedance mini', 'seedance-2-mini'],
  },
  {
    id: 'seedance-2',
    apiModel: 'bytedance/seedance-2',
    label: 'Seedance 2.0 · ריאליזם גבוה, תנועה אנושית ומוצר',
    creditsPerSec: 24.8, // 720p, בלי וידאו רפרנס
    durations: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    imageField: 'first_frame_url',
    durationAsString: false,
    hasAspect: true,
    extra: { resolution: '720p', generate_audio: false },
    match: ['seedance'],
  },
  // Higgsfield בלבד, נבדקו ב-CLI (model get + generate cost) ב-31.12.2026
  {
    id: 'seedance-2.5',
    apiModel: '',
    label: 'Seedance 2.5 · הדור החדש, הריאליזם הגבוה ביותר, יקר',
    creditsPerSec: 0,
    durations: [4, 5, 6, 7, 8, 9, 10],
    imageField: 'image_urls',
    durationAsString: true,
    hasAspect: false,
    match: ['seedance 2.5', 'seedance-2.5', 'seedance_2_5'],
    hfOnly: true,
  },
  {
    id: 'seedance-2.5-draft',
    apiModel: '',
    label: 'Seedance 2.5 Draft · טיוטה ב-480p, לבדוק תנועה לפני הגרסה המלאה',
    creditsPerSec: 0,
    durations: [4, 5, 6, 7, 8, 9, 10],
    imageField: 'image_urls',
    durationAsString: true,
    hasAspect: false,
    match: ['seedance 2.5 draft', 'seedance-2.5-draft'],
    hfOnly: true,
  },
  {
    id: 'happy-wan',
    apiModel: '',
    label: 'Happy Wan · שוטים מורכבים, ידיים ופנים, 2 קרדיטים לשנייה ב-720p',
    creditsPerSec: 0,
    durations: [4, 5, 6, 7, 8, 9, 10],
    imageField: 'image_urls',
    durationAsString: true,
    hasAspect: false,
    match: ['happy wan', 'happy-wan', 'happy_wan'],
    hfOnly: true,
  },
  {
    id: 'happy-wan-prime',
    apiModel: '',
    label: 'Happy Wan Prime · הגרסה החזקה של Happy Wan, עד 4K',
    creditsPerSec: 0,
    durations: [4, 5, 6, 7, 8, 9, 10],
    imageField: 'image_urls',
    durationAsString: true,
    hasAspect: false,
    match: ['happy wan prime', 'happy-wan-prime', 'happy_wan_prime'],
    hfOnly: true,
  },
];

export interface VoiceDef {
  id: string;
  name: string;
  vibe: string;
}

/** קולות ש-KIE מאפשר (רשימה סגורה — מזהה ElevenLabs אחר נדחה) */
export const VOICES: VoiceDef[] = [
  { id: 'EkK5I93UQWFDigLMpZcX', name: 'James', vibe: 'גברי, נמרץ ונועז' },
  { id: 'nPczCjzI2devNBz1zQrb', name: 'Brian', vibe: 'גברי, עמוק ומרגיע' },
  { id: '6F5Zhi321D3Oq7v1oNT4', name: 'Hank', vibe: 'גברי, קריין עמוק' },
  { id: 'TX3LPaxmHKxFdv7VOQHJ', name: 'Liam', vibe: 'גברי, אנרגטי — סושיאל' },
  { id: 'x70vRnQBMBu4FAYhjJbO', name: 'Nathan', vibe: 'גברי, שדרן רדיו' },
  { id: 'hpp4J3VqNfWAUOO0d1Us', name: 'Bella', vibe: 'נשי, מקצועי וחם' },
  { id: 'BZgkqPqms7Kj9ulSkVzn', name: 'Eve', vibe: 'נשי, אותנטי ושמח' },
  { id: '1wGbFxmAM3Fgw63G1zZJ', name: 'Allison', vibe: 'נשי, רגוע ומרגיע' },
];

/** עברית נתמכת רק ב-ElevenLabs v3; שאר השפות — Multilingual v2 */
export const TTS_V3 = { apiModel: 'elevenlabs/text-to-dialogue-v3', creditsPer1000: 14 };
export const TTS_V2 = { apiModel: 'elevenlabs/text-to-speech-multilingual-v2', creditsPer1000: 12 };
export const MUSIC = { model: 'V5', credits: 10 };

export const imageModel = (id: string) => IMAGE_MODELS.find((m) => m.id === id) ?? IMAGE_MODELS[0];

/**
 * עלות בהיגספילד (קרדיטים; קרדיט = $0.04) — נמדד ב-`higgsfield generate cost` ב-19.11.2026.
 * תמונה ב-2K; קליפ לפי 5 שניות ב-720p (Seedance 2.0 ב-1080p: 60).
 */
export const HF_USD_PER_CREDIT = 0.04;
export const HF_IMAGE_CREDITS: Record<string, number> = { 'nano-banana-2': 2, 'nano-banana-pro': 2, 'seedream-5-lite': 1 };
export const HF_VIDEO_CREDITS_PER_5S: Record<string, number> = { 'kling-3.0': 8.75, 'kling-4.0': 12.5, 'seedance-2': 22.5, 'seedance-2-mini': 5 };
export const hfImageCredits = (modelId: string) => HF_IMAGE_CREDITS[modelId] ?? 2;
/** איכות ההנפשה שאוהד בוחר בפאנל ההנפשה */
export type VideoRes = '480p' | '720p' | '1080p' | '2k' | '4k';
export const VIDEO_RESOLUTIONS: Array<{ id: VideoRes; label: string }> = [
  { id: '480p', label: '480p' },
  { id: '720p', label: '720p' },
  { id: '1080p', label: '1080p' },
  { id: '2k', label: '2K' },
  { id: '4k', label: '4K' },
];
export const DEFAULT_VIDEO_RES: VideoRes = '720p';
export const isVideoRes = (v: unknown): v is VideoRes => VIDEO_RESOLUTIONS.some((r) => r.id === v);
/**
 * רזולוציות שכל מודל תומך בהן ב-CLI של היגספילד, העלות ל-5 שניות והפרמטר שנשלח
 * (`higgsfield model get` + `generate cost`, 29.11.2026). Kling 3.0 — לפי mode (std=720p, pro=1080p, 4k);
 * Kling 4 — 720p/1080p/4k, תמיד mode=image-to-video (נמדד 2.12.2026); Seedance 2.0 — 720p/1080p/4k; Mini — 720p בלבד. 2K לא קיים באף אחד מהם.
 */
export const HF_VIDEO_RES: Record<string, Partial<Record<VideoRes, { credits5s: number; params: Record<string, string> }>>> = {
  'kling-3.0': { '720p': { credits5s: 8.75, params: { mode: 'std' } }, '1080p': { credits5s: 10, params: { mode: 'pro' } }, '4k': { credits5s: 30, params: { mode: '4k' } } },
  'kling-4.0': {
    '720p': { credits5s: 12.5, params: { mode: 'image-to-video', resolution: '720p' } },
    '1080p': { credits5s: 18.75, params: { mode: 'image-to-video', resolution: '1080p' } },
    '4k': { credits5s: 45, params: { mode: 'image-to-video', resolution: '4k' } },
  },
  'seedance-2': {
    '720p': { credits5s: 22.5, params: { resolution: '720p' } },
    '1080p': { credits5s: 60, params: { resolution: '1080p' } },
    '4k': { credits5s: 110, params: { resolution: '4k' } },
  },
  'seedance-2-mini': { '720p': { credits5s: 5, params: { resolution: '720p' } } },
  // אנלימיטד בלבד; המחיר הוא של Kling 3.0, שמחליף אותו אם הוא מגיע למסלול קרדיטים
  'kling-2.5-turbo': { '720p': { credits5s: 8.75, params: {} } },
  // נמדד 31.12.2026 (5 ו-10 שניות, המחיר לינארי). Seedance 2.5 מקבל תמונה ראשונה רק ב-omni_reference
  'seedance-2.5': {
    '480p': { credits5s: 15, params: { mode: 'omni_reference', resolution: '480p' } },
    '720p': { credits5s: 35, params: { mode: 'omni_reference', resolution: '720p' } },
    '1080p': { credits5s: 80, params: { mode: 'omni_reference', resolution: '1080p' } },
    '4k': { credits5s: 140, params: { mode: 'omni_reference', resolution: '4k' } },
  },
  'seedance-2.5-draft': { '480p': { credits5s: 15, params: { mode: 'omni_reference', resolution: '480p', draft: 'true' } } },
  'happy-wan': {
    '480p': { credits5s: 5, params: { resolution: '480p' } },
    '720p': { credits5s: 10, params: { resolution: '720p' } },
    '1080p': { credits5s: 20, params: { resolution: '1080p' } },
  },
  'happy-wan-prime': {
    '480p': { credits5s: 7.5, params: { resolution: '480p' } },
    '720p': { credits5s: 15, params: { resolution: '720p' } },
    '1080p': { credits5s: 32.5, params: { resolution: '1080p' } },
    '4k': { credits5s: 56.25, params: { resolution: '4k' } },
  },
};
/** הרזולוציה שבאמת תרוץ במודל: הנבחרת אם נתמכת, אחרת הגבוהה ביותר שמתחתיה, אחרת הנמוכה שנתמכת */
export function hfVideoRes(modelId: string, wanted?: string | null): VideoRes {
  const table = HF_VIDEO_RES[modelId] ?? HF_VIDEO_RES['kling-3.0'];
  const order = VIDEO_RESOLUTIONS.map((r) => r.id);
  const want = isVideoRes(wanted) ? wanted : DEFAULT_VIDEO_RES;
  if (table[want]) return want;
  const below = order.slice(0, order.indexOf(want)).reverse().find((r) => table[r]);
  return below ?? order.find((r) => table[r]) ?? DEFAULT_VIDEO_RES;
}
export const hfVideoParams = (modelId: string, res?: string | null) => ({ ...(HF_VIDEO_RES[modelId] ?? HF_VIDEO_RES['kling-3.0'])[hfVideoRes(modelId, res)]?.params });
export const videoResLabel = (res: string) => VIDEO_RESOLUTIONS.find((r) => r.id === res)?.label ?? res;
export const hfVideoCredits = (modelId: string, seconds: number, res?: string | null) => {
  const per5 = (HF_VIDEO_RES[modelId] ?? HF_VIDEO_RES['kling-3.0'])[hfVideoRes(modelId, res)]?.credits5s ?? HF_VIDEO_CREDITS_PER_5S[modelId] ?? 8.75;
  return Math.round(per5 * Math.max(1, seconds / 5) * 100) / 100;
};
/** "54 קרדיטים ($2.16)" */
export const hfCostLabel = (credits: number) => `${Math.round(credits * 10) / 10} קרדיטים ($${(credits * HF_USD_PER_CREDIT).toFixed(2)})`;
export const videoModel = (id: string) => VIDEO_MODELS.find((m) => m.id === id) ?? VIDEO_MODELS[0];

/** מודל וידאו לשוט: לפי ההמלצה שבסטורי בורד, אחרת ברירת המחדל של הפרויקט. */
export function videoModelForShot(animationModelText: string, projectDefault: string): VideoModelDef {
  const t = animationModelText.toLowerCase();
  let best: VideoModelDef | null = null;
  let len = 0;
  for (const m of VIDEO_MODELS)
    for (const k of m.match)
      if (k.length > len && t.includes(k)) {
        best = m;
        len = k.length;
      }
  return best ?? videoModel(projectDefault);
}

/** המודל שרץ בפועל דרך KIE: מודל שקיים רק בהיגספילד מוחלף בברירת המחדל (Seedance 2.5 — ב-Seedance 2.0) */
export const kieVideoModel = (m: VideoModelDef): VideoModelDef => (!m.hfOnly ? m : m.id.startsWith('seedance') ? videoModel('seedance-2') : VIDEO_MODELS[0]);

const NO_CHARACTER = /^\s*(|-|—|none|n\/a|no one|nobody|no character|no people|ללא|אין|אין דמות|בלי דמות|מוצר בלבד|product only)\s*\.?\s*$/i;
const FACE_WORDS =
  /\b(face|faces|facial|portrait|selfie|headshot|close-?up of (a|the|his|her)|woman|women|man|men|girl|boy|person|people|guy|lady|kid|child|customer|actor|actress|presenter|eyes|smil(e|es|ing)|talking to (the )?camera|looks? (in|at|into) (the )?camera)\b|פניו|פניה|פנים של|הבעת פנים|פרצוף|דיוקן|אישה|גבר|ילד|ילדה|נער|נערה|בחור|בחורה|לקוח|לקוחה|מחייך|מחייכת|מסתכל|מסתכלת|מדבר למצלמה|מדברת למצלמה/i;

/** שוט עם פנים של אדם: יש בו דמות, או שהפרומפט מתאר אדם / פנים. שוטים כאלה מונפשים לחוד בקרדיטים (איכות פנים). */
export function isFaceShot(s: { character?: string; imagePrompt?: string; animationPrompt?: string; action?: string; shotType?: string }): boolean {
  if (!NO_CHARACTER.test(s.character ?? '')) return true;
  return FACE_WORDS.test([s.imagePrompt, s.animationPrompt, s.action, s.shotType].filter(Boolean).join(' \n '));
}

/** יש בשוט דמות שצריך לשמור על הזהות שלה (פנים, גוף או בוק) */
export const hasCharacter = (s: { character?: string }) => !NO_CHARACTER.test(s.character ?? '');

/**
 * מודל ההנפשה כשהוא ודאי, או null. videoModelForShot נופל בשקט למודל אחר (מודל לא מוכר רץ כברירת המחדל) — מותר כשאוהד רואה את המודל ולוחץ, אסור כשהטייס מוציא קרדיטים לבד.
 * Seedance 2.5 ו-Happy Wan רצים רק בלחיצה של אוהד בפאנל ההנפשה, ולכן כאן הם null.
 * Kling 2.6 ו-Seedance 1.5 הם שמות ישנים שמנותבים לדור החדש (ראו VIDEO_MODELS); שני מודלים באותו שדה = לא ודאי.
 */
export function knownVideoModel(text: string): VideoModelDef | null {
  const t = (text ?? '').trim().toLowerCase().replace(/[_-]+/g, ' ');
  const kling = /\bkling(?:\s*ai)?\s*v?\s*(\d+(?:\.\d+)?)?/.exec(t);
  const seedance = /\bseedance\s*v?\s*(\d+(?:\.\d+)?)?/.exec(t);
  if (!!kling === !!seedance || OTHER_VARIANT.test(t)) return null;
  const id = (kling ? KLING_VERSIONS : SEEDANCE_VERSIONS)[(kling ?? seedance)![1] ?? ''];
  const found = id === 'seedance-2' && /\bmini\b/.test(t) ? 'seedance-2-mini' : id;
  return VIDEO_MODELS.find((m) => m.id === found) ?? null;
}
const KLING_VERSIONS: Record<string, string> = { '': 'kling-3.0', '3': 'kling-3.0', '3.0': 'kling-3.0', '2.6': 'kling-3.0', '4': 'kling-4.0', '4.0': 'kling-4.0' };
const SEEDANCE_VERSIONS: Record<string, string> = { '': 'seedance-2', '2': 'seedance-2', '2.0': 'seedance-2', '1.5': 'seedance-2' };
/** וריאנטים שהם מודל אחר לגמרי באותה משפחה */
const OTHER_VARIANT = /\b(omni|o\d|turbo|master|motion control|lip ?sync|avatar|fast|lite|draft)\b/;

/** מודלים שרק אוהד מריץ (Seedance): הטייס לא מוציא עליהם קרדיטים בלי אישור מפורש להפקה */
export const isOwnerOnlyModel = (idOrText: string) => /seedance/i.test(idOrText ?? '');

/** משך הקליפ שיוזמן: המשך הנתמך הקצר ביותר שמכסה את השוט (העודף נחתך בעריכה). */
export function clipDuration(model: VideoModelDef, shotSec: number): number {
  return model.durations.find((d) => d >= shotSec) ?? model.durations[model.durations.length - 1];
}

export const isHebrew = (language: string) => /עברית|hebrew|^he\b|^iw\b/i.test(language.trim());

export function ttsModelFor(language: string) {
  return isHebrew(language) ? TTS_V3 : TTS_V2;
}

/** יחס תמונה לתמונה / לווידאו / למסגרת הסופית */
export function aspectFor(briefAspect: string) {
  const a = briefAspect || '9:16';
  const [w, h] = a.split(':').map(Number);
  const portrait = h > w;
  const square = w === h;
  const video = square ? '1:1' : portrait ? '9:16' : '16:9';
  const long = 1920;
  const out = square ? { w: 1080, h: 1080 } : portrait ? { w: Math.round((1080 * 1) / 2) * 2, h: Math.round((1080 * h) / w / 2) * 2 } : { w: long, h: Math.round((long * h) / w / 2) * 2 };
  return { image: a, video, out };
}

export const creditsToUsd = (credits: number) => Math.round(credits * KIE_USD_PER_CREDIT * 100) / 100;

export interface CostLine {
  label: string;
  count: number;
  credits: number;
}

export interface CostEstimate {
  lines: CostLine[];
  credits: number;
  usd: number;
}

export const STAGE_ACTION_LABELS: Record<'images' | 'animation' | 'audio' | 'editing', string> = {
  images: 'יצירת תמונות לכל השוטים',
  animation: 'הנפשת כל השוטים',
  audio: 'קריינות ומוזיקה',
  editing: 'עריכת הסרטון',
};
