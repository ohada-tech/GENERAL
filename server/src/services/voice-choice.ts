/**
 * בחירת קול לקריינות לפי האפיון, בלי AI ובלי עלות: שפה, מין, טון, ומה שכבר עבד אצל אותו לקוח.
 * קול משובט הוא של אדם אמיתי, וקול שעוצב ללקוח אחד שייך לו: הם לא נבחרים לבד לפרויקט אחר.
 */
import { isHebrew, type Project } from '@apos/shared';
import type { Ctx } from '../context.js';
import { parse } from '../db/db.js';
import type { ElevenVoice } from '../providers/elevenlabs.js';
import { bannedVoices, clientKey, studioDefaults } from './preflight-facts.js';

export interface VoiceChoice {
  id: string;
  name: string;
  /** למה דווקא הקול הזה, בעברית, לתצוגה */
  why: string;
}

type Gender = 'male' | 'female';

/** מילה עברית שלמה (גם עם אות שימוש): "נשי" לא נמצאת בתוך "אנשי" */
const he = (words: string) => new RegExp(`(?<![א-ת])[והבל]?(?:${words})(?![א-ת])`);
const WANT_FEMALE = [he('נשי|נשית|אישה|אשה|בחורה|קריינית'), /\b(female|woman)\b/i];
const WANT_MALE = [he('גברי|גברית|גבר|בחור|קריין'), /\b(male|man)\b/i];

const TRAITS: Array<{ label: string; want: RegExp[]; has: RegExp }> = [
  { label: 'חם', want: [he('חם|חמה|חמים|חמימה|חמות'), /\bwarm/i], has: /\bwarm|חם|חמים/i },
  { label: 'אנרגטי', want: [/אנרגט|נמרץ/, /energetic|upbeat/i], has: /energetic|high[- ]energy|lively|upbeat|enthusias|אנרגטי/i },
  { label: 'בטוח', want: [/בטוח|סמכות/, he('חד|חדה'), /confident|authorit/i], has: /confident|authorit|commanding|\bfirm\b|סמכותי/i },
  { label: 'רגוע', want: [/רגוע|נינוח/, /\bcalm|relaxed/i], has: /\bcalm|relaxed|sooth/i },
  { label: 'ברור', want: [/ברור/, /\bclear\b/i], has: /\bclear|crisp|articulate|precise/i },
  { label: 'עמוק', want: [/עמוק/, /\bdeep\b/i], has: /\bdeep|resonant|baritone/i },
  { label: 'מלוטש', want: [/יוקר|פרימיום|אינטיליגנט|אינטלגנט|אינטילגנט|אינטליגנט|מתוחכ/, /premium|luxury/i], has: /polished|luxury|sophisticat|smooth|professional tone/i },
  { label: 'חברי', want: [/חברי|קליל|אכפתי|קרוב/, /friendly|casual/i], has: /friendly|conversational|engaging/i },
  { label: 'מספר סיפור', want: [/סיפור/, /storytell/i], has: /storytell|narrat/i },
];

const textOf = (v: ElevenVoice) => `${v.name} ${v.description}`;
const speaksHebrew = (v: ElevenVoice) => /^(he|iw)\b|hebrew/i.test(v.labels?.language ?? '') || /israeli/i.test(v.labels?.accent ?? '') || /hebrew|israeli|[א-ת]{3}/i.test(textOf(v));

export function genderOf(v: ElevenVoice): Gender | null {
  const label = (v.labels?.gender ?? '').toLowerCase();
  if (label === 'male' || label === 'female') return label;
  if (/\b(female|woman|girl|actress)\b/i.test(textOf(v))) return 'female';
  return /\b(male|man|guy)\b/i.test(textOf(v)) ? 'male' : null;
}

/** הערות הקול קובעות; אם הן לא אומרות מין — הטון. שניהם יחד = לא נקבע */
export function wantedGender(brief: { voiceNotes?: string; tone?: string }): Gender | null {
  for (const text of [brief.voiceNotes ?? '', brief.tone ?? '']) {
    const f = WANT_FEMALE.some((r) => r.test(text));
    const m = WANT_MALE.some((r) => r.test(text));
    if (f !== m) return f ? 'female' : 'male';
  }
  return null;
}

export interface ChoiceInput {
  brief: Pick<Project['brief'], 'language' | 'tone' | 'voiceNotes' | 'videoType'>;
  clientName: string;
  voices: ElevenVoice[];
  /** הקול שכבר נבחר לפרויקט */
  current?: string;
  /** קולות שאושרו לאותו לקוח באותה שפה, מהאחרון */
  clientVoices?: string[];
  banned?: string[];
}

export function chooseVoice(input: ChoiceInput): VoiceChoice | null {
  const { brief } = input;
  const banned = new Set(input.banned ?? []);
  const voices = input.voices.filter((v) => v.id && !banned.has(v.id));
  const byId = new Map(voices.map((v) => [v.id, v]));
  const current = byId.get(input.current ?? '');
  if (current) return { id: current.id, name: current.name, why: 'הקול שכבר נבחר לפרויקט' };

  const gender = wantedGender(brief);
  for (const id of input.clientVoices ?? []) {
    const v = byId.get(id);
    if (v && !(gender && genderOf(v) && genderOf(v) !== gender)) return { id, name: v.name, why: 'הקול שאושר בסרטון קודם של הלקוח' };
  }

  const hebrew = isHebrew(brief.language);
  const wants = `${brief.voiceNotes ?? ''} ${brief.tone ?? ''} ${brief.videoType ?? ''}`;
  const traits = TRAITS.filter((t) => t.want.some((r) => r.test(wants)));
  const client = clientKey(input.clientName);
  const ranked = voices
    .filter((v) => v.category === 'premade' || v.category === 'professional' || (v.category === 'generated' && client.length > 2 && clientKey(textOf(v)).includes(client)))
    .map((v) => {
      const g = genderOf(v);
      const hits = traits.filter((t) => t.has.test(textOf(v)));
      const native = speaksHebrew(v);
      const score = (native === hebrew ? 100 : 0) + (gender ? (g === gender ? 40 : g ? -40 : 0) : 0) + hits.length * 5 + (/commercial|advert|\bads?\b|\bsale\b|brand/i.test(textOf(v)) ? 4 : 0);
      return { v, g, hits, native, score };
    })
    .sort((a, b) => b.score - a.score || a.v.name.localeCompare(b.v.name));
  const best = ranked[0];
  if (!best) return null;
  const why = [
    best.g ? (best.g === 'male' ? 'קול גברי' : 'קול נשי') : '',
    hebrew ? (best.native ? 'עברית שפת אם' : 'אין בחשבון קול ישראלי מתאים, ולכן ייתכן מבטא') : '',
    best.hits.length ? `מתאים לטון באפיון: ${best.hits.map((t) => t.label).join(', ')}` : '',
  ].filter(Boolean);
  return { id: best.v.id, name: best.v.name, why: why.join(' · ') };
}

/** הקולות שאושרו לאותו לקוח בסרטונים באותה שפה */
export function approvedForClient(ctx: Ctx, project: Project): string[] {
  const key = clientKey(project.clientName);
  if (!key) return [];
  const rows = ctx.db
    .prepare(
      `SELECT m.params AS params, p.client_name AS client, p.brief AS brief FROM media m JOIN projects p ON p.id = m.project_id
       WHERE m.kind = 'voiceover' AND m.status = 'approved' ORDER BY m.updated_at DESC`,
    )
    .all() as Array<{ params: string; client: string; brief: string }>;
  const out = rows
    .filter((r) => clientKey(r.client) === key && isHebrew(parse<{ language?: string }>(r.brief, {}).language ?? '') === isHebrew(project.brief.language))
    .map((r) => String(parse<{ voiceId?: unknown }>(r.params, {}).voiceId ?? ''))
    .filter(Boolean);
  return [...new Set(out)];
}

export const chooseForProject = (ctx: Ctx, project: Project, voices: ElevenVoice[]): VoiceChoice | null =>
  chooseVoice({
    brief: project.brief,
    clientName: project.clientName,
    voices,
    current: project.settings.elevenVoiceId,
    clientVoices: approvedForClient(ctx, project),
    banned: bannedVoices(studioDefaults(ctx)),
  });
