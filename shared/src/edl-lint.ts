/**
 * בדיקת EDL לפני שמרנדרים פיקסל: כל כלל כאן הוא טעות שכבר קרתה בעריכה אמיתית.
 * fail = לא מרנדרים (חור שחור, שוט קצר מ-2 שניות, קליפ שנגמר, חיתוך במילה, שוט שחוזר, קריינות קטועה, מוזיקה בלי פייד).
 * warn = נשמר ומוצג. שדה שהבעלים נעל לא מכשיל: הוא החליט.
 */
import { alignNarration, edlTokens } from './edl-align.js';
import { captionWord, voiceTimeline, type TimelineWord } from './edl-time.js';
import { MIN_SHOT_SEC, MUSIC_FADE_OUT_SEC, type Edl, type EdlClip, type EdlIssue } from './edl.js';

export interface EdlLintOpts {
  /** משך היעד מהאפיון (שניות) */
  targetSec?: number | null;
  needEndCard?: boolean;
  needVoice?: boolean;
  needMusic?: boolean;
  /** המדיניות מתירה זום בעריכה (false = אסור; לא ידוע = לא נבדק) */
  editZoom?: boolean;
  /** השוטים שחייבים להופיע (בלי מה שהבעלים הוציא) */
  shots?: Array<{ id: string; number: number; narration?: string }>;
  /** משך הקבצים לפי src, כשהוא לא רשום בקליפ */
  durations?: Record<string, number | null | undefined>;
  /** מותר src מקומי (רק במנוע) */
  allowFile?: boolean;
  [key: string]: unknown;
}

/** שוט ארוך מזה מסומן, חוץ מדיאלוג, מושן, שוט אחרון ומה שסומן holdOk */
export const LONG_SHOT_SEC = 3.9;
/** שוט ההוק */
export const HOOK_MAX_SEC = 3;

const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}.${Math.floor((sec % 1) * 10)}`;
const n1 = (x: number) => String(Math.round(x * 10) / 10);
const isLocked = (c: EdlClip | undefined, ...f: EdlClip['lock']) => !!c && f.some((x) => c.lock.includes(x));
const label = (c: EdlClip) => (c.shotNumber ? `שוט ${c.shotNumber}` : 'שוט בלי מספר');

/** שורה של קריינות שאפשר להשוות ('—' ודומיו = אין קריינות) */
export const spokenLine = (text: string) => (edlTokens(text).length ? text.trim() : '');

export function lintEdl(edl: Edl, opts: EdlLintOpts = {}): EdlIssue[] {
  const out: EdlIssue[] = [];
  const fr = 1 / edl.fps;
  const eps = fr * 0.75;
  const add = (severity: EdlIssue['severity'], code: string, message: string, at?: { clip?: EdlClip; sec?: number }) =>
    out.push({
      code,
      severity,
      message,
      ...(at?.clip?.shotNumber ? { shotNumber: at.clip.shotNumber } : {}),
      ...(at?.sec !== undefined ? { atSec: Math.round(at.sec * 100) / 100 } : at?.clip ? { atSec: Math.round(at.clip.start * 100) / 100 } : {}),
    });
  const { clips, voice, music, endCard } = edl;
  const last = clips.at(-1)!;
  const words = voiceTimeline(voice);
  const srcSec = (c: EdlClip) => c.sourceSec ?? opts.durations?.[c.src] ?? null;
  const len = (c: EdlClip) => c.end - c.start;

  /* ---------- מקורות ---------- */
  const badSrc = (src: string | undefined) => !!src && !(/^(media|asset):[\w-]+$/.test(src) || (opts.allowFile && src.startsWith('file:')));
  for (const [what, src] of [
    ...clips.map((c) => [label(c), c.src] as const),
    ['הקריינות', voice?.src] as const,
    ['המוזיקה', music?.src] as const,
    ['כרטיס הסיום', endCard?.src] as const,
    ['הלוגו', endCard?.logo] as const,
    ...edl.sfx.map((s) => ['האפקט', s.src] as const),
    ...edl.overlays.map((o) => ['השכבה', o.src] as const),
    ...(music?.candidates ?? []).map((c) => ['מוזיקה חלופית', c.src] as const),
  ])
    if (badSrc(src)) add('fail', 'bad_source', `${what}: מקור לא מוכר (${String(src).slice(0, 60)})`);

  /* ---------- התמונה ---------- */
  clips.forEach((c, i) => {
    const prev = clips[i - 1];
    const L = len(c);
    if (L <= eps) {
      add('fail', 'empty_clip', `${label(c)} בלי אורך`, { clip: c });
      return;
    }
    if (!prev && c.start > eps) add('fail', 'gap', `הסרט מתחיל ב-${n1(c.start)} שנ׳ של מסך שחור`, { sec: 0 });
    if (prev && c.start - prev.end > eps) add('fail', 'gap', `חור שחור של ${n1(c.start - prev.end)} שנ׳ לפני ${label(c)}`, { clip: c });
    if (prev && prev.end - c.start > eps) add('fail', 'overlap', `${label(c)} מתחיל לפני שהשוט הקודם נגמר (${n1(prev.end - c.start)} שנ׳)`, { clip: c });

    if (L < MIN_SHOT_SEC - eps && !isLocked(c, 'start', 'end')) add('fail', 'short_shot', `${label(c)} נמשך ${n1(L)} שנ׳. המינימום 2 שניות`, { clip: c });
    const free = c.holdOk || c.kind === 'motion' || c.audio.role === 'dialogue' || isLocked(c, 'start', 'end');
    if (i === 0 && clips.length > 1 && L > HOOK_MAX_SEC + eps && !free) add('warn', 'hook_long', `שוט הפתיחה נמשך ${n1(L)} שנ׳. ההוק צריך תמונה חדשה עד השנייה ה-3`, { clip: c });
    else if (L > LONG_SHOT_SEC + eps && !free && c !== last) add('warn', 'long_shot', `${label(c)} נשאר ${n1(L)} שנ׳ על המסך, ארוך מהרגיל`, { clip: c });

    if (c.kind === 'still') {
      if (!c.holdOk && !isLocked(c, 'src') && !(opts.editZoom && c.zoom)) add('fail', 'still_shot', `${label(c)} הוא תמונה בלי תנועה. צריך קליפ מונפש`, { clip: c });
    } else {
      const total = srcSec(c);
      if (total === null) add('warn', 'source_unknown', `${label(c)}: אורך הקליפ לא ידוע, אי אפשר לוודא שהוא מספיק`, { clip: c });
      else if (c.inSec + L > total + fr) add('fail', 'source_range', `${label(c)}: הקליפ נגמר ${n1(c.inSec + L - total)} שנ׳ לפני סוף השוט (התמונה תקפא)`, { clip: c });
    }
    if (c.zoom && c.kind !== 'still' && !isLocked(c, 'zoom')) {
      if (opts.editZoom === false) add('fail', 'zoom_off', `${label(c)}: יש זום בעריכה, וההגדרה היא תנועת מצלמה רק בתוך השוט`, { clip: c });
      else if (Math.max(c.zoom.from, c.zoom.to) > 1.25) add('warn', 'zoom_strong', `${label(c)}: זום חזק (${Math.max(c.zoom.from, c.zoom.to)}) מוריד חדות`, { clip: c });
    }

    const t = c.transition;
    if (!prev) {
      if (t.type !== 'cut') add('warn', 'first_transition', 'יש מעבר לפני השוט הראשון', { clip: c });
      return;
    }
    const border = c.kind === 'motion' || prev.kind === 'motion';
    if (t.type === 'cut') {
      if (t.sec > 0) add('warn', 'cut_with_sec', `${label(c)}: חיתוך עם משך מעבר`, { clip: c });
      if (border && !isLocked(c, 'transition')) add('warn', 'motion_hard_cut', `חיתוך קשה בגבול של מושן לפני ${label(c)}. עדיף מעבר חלק של 0.6 שנ׳`, { clip: c });
      return;
    }
    const sev = isLocked(c, 'transition') ? 'warn' : 'fail';
    if (t.sec < 0.39 || t.sec > 0.91) add('warn', 'transition_sec', `המעבר אל ${label(c)} נמשך ${n1(t.sec)} שנ׳ (רגיל: 0.4 עד 0.9)`, { clip: c });
    if (t.sec > Math.min(L, len(prev)) / 2 + eps) add(sev, 'transition_long', `המעבר אל ${label(c)} ארוך מחצי שוט`, { clip: c });
    const total = prev.kind === 'still' ? null : srcSec(prev);
    const spare = total === null ? Infinity : total - (prev.inSec + len(prev));
    if (spare < t.sec - fr * 1.5) add(sev, 'transition_handle', `אין מספיק חומר ב${label(prev)} למעבר אל ${label(c)} (חסרות ${n1(t.sec - spare)} שנ׳)`, { clip: c });
  });

  const cuts = clips.length - 1;
  const graphic = clips.slice(1).filter((c, i) => c.transition.type !== 'cut' && c.kind !== 'motion' && clips[i]!.kind !== 'motion' && !isLocked(c, 'transition'));
  if (cuts >= 4 && graphic.length / cuts > 0.5) add('warn', 'many_transitions', `${graphic.length} מעברים ב-${cuts} חיתוכים. רוב החיתוכים צריכים להיות נקיים`);
  if (graphic.filter((c) => c.transition.type === 'dissolve').length > 2) add('warn', 'many_dissolves', 'יותר מ-2 דיזולבים בסרט');

  /* ---------- אותו שוט פעמיים ---------- */
  clips.forEach((c, j) => {
    for (let i = 0; i < j; i++) {
      const p = clips[i]!;
      if (p.src === c.src) {
        // אותו קליפ שממשיך ברצף (פוצל לשניים) הוא לא חזרה
        if (i === j - 1 && Math.abs(c.inSec - (p.inSec + len(p))) < fr * 2) continue;
        add(isLocked(c, 'src') || isLocked(p, 'src') ? 'warn' : 'fail', 'repeat_source', `${label(c)} חוזר על אותו קליפ של ${label(p)}`, { clip: c });
        break;
      }
      if (c.shotId && p.shotId === c.shotId && i < j - 1) {
        add('warn', 'repeat_shot', `${label(c)} מופיע פעמיים בסרט`, { clip: c });
        break;
      }
    }
  });

  /* ---------- חיתוך בתוך מילה ---------- */
  const tol = Math.max(0.05, fr * 1.5);
  clips.slice(1).forEach((c, i) => {
    const w = words.find((x) => c.start > x.start + tol && c.start < x.end - tol);
    if (w) add(isLocked(c, 'start') || isLocked(clips[i], 'end') ? 'warn' : 'fail', 'cut_in_word', `החיתוך אל ${label(c)} נופל באמצע המילה "${captionWord(w.text)}" (${clock(c.start)})`, { clip: c });
  });

  /* ---------- הקריינות ---------- */
  if (opts.needVoice && !voice) add('fail', 'no_voice', 'אין קריינות בעריכה');
  if (voice) lintVoice(edl, words, add);
  if (voice && words.length) lintLines(edl, words, add);

  /* ---------- סוף הסרט וכרטיס הסיום ---------- */
  const expected = endCard ? endCard.startSec + endCard.durationSec : last.end;
  if (Math.abs(edl.durationSec - expected) > fr * 2) add('fail', 'duration_mismatch', `אורך הסרט (${n1(edl.durationSec)}) לא תואם לסוף התמונה (${n1(expected)})`);
  if (endCard) {
    if (last.end < endCard.startSec - eps) add('fail', 'gap', `חור שחור של ${n1(endCard.startSec - last.end)} שנ׳ לפני כרטיס הסיום`, { sec: last.end });
    else if (last.end < endCard.startSec + Math.min(endCard.overlapSec, endCard.fadeSec) - eps) add('warn', 'endcard_overlap', 'השוט האחרון נגמר לפני שכרטיס הסיום נכנס במלואו', { sec: endCard.startSec });
    if (last.end > endCard.startSec + endCard.durationSec + eps) add('fail', 'endcard_hidden', 'השוט האחרון נמשך אחרי כרטיס הסיום', { sec: endCard.startSec });
    if (!endCard.src && !endCard.logo && !endCard.lines.some((l) => l.trim())) add('fail', 'endcard_empty', 'כרטיס הסיום ריק: אין לוגו, טקסט או קובץ', { sec: endCard.startSec });
    else if (!endCard.src && !endCard.logo) add('warn', 'endcard_no_logo', 'אין לוגו בכרטיס הסיום', { sec: endCard.startSec });
    if (endCard.fadeSec < 0.3) add('warn', 'endcard_fade', 'כרטיס הסיום צריך להיכנס בפייד', { sec: endCard.startSec });
    if (endCard.durationSec < 2.5 || endCard.durationSec > 7.5) add('warn', 'endcard_length', `כרטיס הסיום נמשך ${n1(endCard.durationSec)} שנ׳ (רגיל: 3 עד 5)`, { sec: endCard.startSec });
    for (const l of endCard.lines) if (l.trim().length > 42) add('warn', 'endcard_text', `שורה ארוכה מדי בכרטיס הסיום: "${l.trim().slice(0, 30)}…"`, { sec: endCard.startSec });
    if (endCard.lines.some((l) => /[.,;](\s|$)/.test(l.trim()))) add('warn', 'endcard_text', 'בכרטיס הסיום אין נקודות ופסיקים', { sec: endCard.startSec });
    const spoken = words.filter((w) => w.start >= endCard.startSec - 0.1).length;
    const lastWord = words.at(-1);
    if (lastWord && !spoken) {
      const d = endCard.startSec - lastWord.end;
      if (d > 0.45 + eps) add('warn', 'endcard_late', `${n1(d)} שנ׳ של שקט לפני כרטיס הסיום`, { sec: endCard.startSec });
      else if (d < -0.1 - eps) add('warn', 'endcard_early', 'כרטיס הסיום נכנס לפני שהמשפט נגמר', { sec: endCard.startSec });
    }
  } else if (opts.needEndCard) add('fail', 'no_endcard', 'אין כרטיס סיום');
  if (opts.targetSec) {
    const off = (edl.durationSec - opts.targetSec) / opts.targetSec;
    if (Math.abs(off) > 0.1) add('warn', 'duration', `הסרט ${n1(edl.durationSec)} שנ׳ מול ${n1(opts.targetSec)} באפיון (${off > 0 ? 'ארוך' : 'קצר'} ב-${Math.round(Math.abs(off) * 100)}%)`);
  }

  /* ---------- שוטים שחסרים ---------- */
  for (const s of opts.shots ?? []) {
    if (clips.some((c) => c.shotId === s.id)) continue;
    const spoken = !!spokenLine(s.narration ?? '');
    add(spoken ? 'fail' : 'warn', 'missing_shot', `שוט ${s.number} לא נמצא בעריכה${spoken ? ' ויש לו שורת קריינות' : ''}`);
  }

  /* ---------- מוזיקה ואפקטים ---------- */
  if (!music && opts.needMusic) add('warn', 'no_music', 'אין מוזיקה בעריכה');
  if (music) {
    if (music.fadeOutSec < 1.5) add('fail', 'music_fade', `המוזיקה נגמרת בלי פייד אאוט (צריך ${MUSIC_FADE_OUT_SEC} שנ׳)`, { sec: edl.durationSec });
    if (voice && music.underVoiceDb < 12) add('fail', 'music_level', `המוזיקה רק ${n1(music.underVoiceDb)} דציבל מתחת לקול`);
    else if (voice && (music.underVoiceDb < 15 || music.underVoiceDb > 20)) add('warn', 'music_level', `המוזיקה ${n1(music.underVoiceDb)} דציבל מתחת לקול (רגיל: 15 עד 20)`);
    const m = opts.durations?.[music.src];
    if (m && m - music.startSec < edl.durationSec - 0.5) add('fail', 'music_short', `המוזיקה נגמרת ${n1(edl.durationSec - (m - music.startSec))} שנ׳ לפני סוף הסרט`, { sec: m - music.startSec });
  }
  for (const s of edl.sfx) {
    if (s.atSec > edl.durationSec - 0.05) add('fail', 'sfx_range', `אפקט "${s.label || s.src}" אחרי סוף הסרט`, { sec: s.atSec });
    if (/beep|chime|\bding\b|notification|צפצוף|התראה|פעמון/i.test(s.label)) add('warn', 'sfx_beep', `אפקט "${s.label}": בלי צפצופים והתראות`, { sec: s.atSec });
  }

  /* ---------- טקסט על המסך ---------- */
  lintText(edl, words, add);

  /* ---------- פורמט ---------- */
  if (edl.width % 2 || edl.height % 2) add('fail', 'size', `גודל הפריים ${edl.width}x${edl.height} לא זוגי`);
  if (edl.fps !== 30 && edl.fps !== 24) add('warn', 'fps', `קצב ${edl.fps} פריימים (רגיל: 30, או 24 כשכל הקליפים 24)`);
  if (Math.abs(edl.loudness.lufs + 14) > 0.5) add('warn', 'loudness', `עוצמת היעד ${edl.loudness.lufs} LUFS (רגיל: 14-)`);
  if (edl.loudness.peakDb > -1) add('warn', 'loudness', `תקרת הפיק ${edl.loudness.peakDb} גבוהה מ-1-`);
  return out.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'fail' ? -1 : 1));
}

type Add = (severity: EdlIssue['severity'], code: string, message: string, at?: { clip?: EdlClip; sec?: number }) => unknown;

function lintVoice(edl: Edl, words: TimelineWord[], add: Add) {
  const voice = edl.voice!;
  const end = words.length ? Math.max(...words.map((w) => w.end)) : voice.durationSec ? voice.startSec + voice.durationSec : null;
  if (!voice.words.length) add('warn', 'no_word_times', 'אין תזמון למילים של הקריינות, אי אפשר לבדוק את החיתוכים מולה');
  if (end !== null && end > edl.durationSec - 0.02 && words.length) add('fail', 'voice_cut', `הקריינות נקטעת: המילה האחרונה נגמרת ב-${clock(end)} והסרט ב-${clock(edl.durationSec)}`, { sec: edl.durationSec });
  else if (end !== null && !words.length && end > edl.durationSec + 0.3) add('fail', 'voice_cut', `הקריינות נקטעת ב-${n1(end - edl.durationSec)} שנ׳ לפני סופה`, { sec: edl.durationSec });

  const pieces = [...voice.pieces].sort((a, b) => a[2] - b[2]);
  pieces.forEach(([from, to, at], i) => {
    if (to - from <= 0.02) add('fail', 'voice_piece', 'קטע קריינות בלי אורך', { sec: at });
    if (voice.durationSec && to > voice.durationSec + 0.1) add('fail', 'voice_piece', `קטע קריינות חורג מהקובץ (${n1(to)} מתוך ${n1(voice.durationSec)})`, { sec: at });
    for (const x of [from, to]) {
      const w = voice.words.find((v) => x > v.start + 0.02 && x < v.end - 0.02);
      if (w) add('fail', 'voice_cut_in_word', `הקריינות נחתכת באמצע המילה "${captionWord(w.text)}"`, { sec: at + (x - from) });
    }
    const next = pieces[i + 1];
    if (next && at + to - from > next[2] + 0.01) add('fail', 'voice_overlap', 'שני קטעי קריינות נשמעים אחד על השני', { sec: next[2] });
  });

  if (voice.pieces.length) {
    const heard = new Set(words.map((w) => w.i));
    const cut = voice.words.filter((_, i) => !heard.has(i));
    // שורה שנאמרת בדיאלוג של השוט עצמו יורדת מהקריינות בכוונה
    const said = new Set(edl.clips.filter((c) => c.audio.role === 'dialogue').flatMap((c) => edlTokens(c.narration)));
    const lost = cut.filter((w) => edlTokens(w.text).some((t) => !said.has(t)));
    if (lost.length) add('fail', 'voice_words_missing', `${lost.length} מילים מהקריינות לא נכנסו לעריכה ("${lost.slice(0, 3).map((w) => captionWord(w.text)).join(' ')}")`);
  }
  if (words.length) {
    const talks = (a: number, b: number) => edl.clips.some((c) => c.audio.role === 'dialogue' && c.start < b && c.end > a);
    if (words[0]!.start > 0.6 && !talks(0, words[0]!.start)) add('warn', 'voice_late', `הקריינות מתחילה רק אחרי ${n1(words[0]!.start)} שנ׳`, { sec: 0 });
    let pauses = 0;
    for (let i = 1; i < words.length && pauses < 4; i++) {
      const gap = words[i]!.start - words[i - 1]!.end;
      if (gap > 0.7 && !talks(words[i - 1]!.end, words[i]!.start)) {
        pauses++;
        add('warn', 'voice_pause', `שקט של ${n1(gap)} שנ׳ בקריינות לפני "${captionWord(words[i]!.text)}" (${clock(words[i]!.start)})`, { sec: words[i - 1]!.end });
      }
    }
  }
}

/** כל שורה נאמרת על השוט שמראה אותה */
function lintLines(edl: Edl, words: TimelineWord[], add: Add) {
  const groups: Array<{ clips: EdlClip[]; line: string; key: string }> = [];
  for (const c of edl.clips) {
    const line = c.audio.role === 'dialogue' ? '' : spokenLine(c.narration);
    const key = edlTokens(line).join(' ');
    const prev = groups.at(-1);
    if (prev && key && (prev.key === key || prev.key.endsWith(` ${key}`))) prev.clips.push(c);
    else groups.push({ clips: [c], line, key });
  }
  const spoken = groups.filter((g) => g.key);
  if (!spoken.length) return;
  const spans = alignNarration(
    spoken.map((g) => g.line),
    words,
  );
  const lost = spoken.filter((_, i) => !spans[i]);
  if (spoken.length >= 3 && lost.length >= Math.max(2, spoken.length * 0.4)) {
    add('fail', 'voice_script_mismatch', `${lost.length} מתוך ${spoken.length} שורות לא נמצאו בקריינות. כנראה היא הוקלטה מתסריט אחר`);
    return;
  }
  spoken.forEach((g, i) => {
    const s = spans[i];
    const c = g.clips[0]!;
    if (!s) {
      add('warn', 'line_missing', `השורה של ${label(c)} לא נמצאה בקריינות`, { clip: c });
      return;
    }
    const a = words[s.first]!.start;
    const b = words[s.last]!.end;
    const from = c.start;
    const to = g.clips.at(-1)!.end;
    const share = Math.max(0, Math.min(b, to) - Math.max(a, from)) / Math.max(0.1, b - a);
    const locked = g.clips.some((x) => isLocked(x, 'start', 'end'));
    // השורה מתחילה לפני שהשוט הקודם הספיק 2 שניות (שורה קצרה מאוד לפניה): החיתוך המאוחר כפוי, לא טעות של התזמון
    const prev = edl.clips[edl.clips.indexOf(c) - 1];
    const forced = !!prev && a < from && a - prev.start < MIN_SHOT_SEC + 0.5;
    if (share < 0.35) add(locked || forced ? 'warn' : 'fail', 'line_off_shot', `השורה של ${label(c)} נשמעת על שוט אחר (${Math.round(share * 100)}% ממנה על השוט שלה)`, { clip: c });
    else if (share < 0.6) add('warn', 'line_off_shot', `רק ${Math.round(share * 100)}% מהשורה של ${label(c)} נשמעים על השוט שלה`, { clip: c });
  });
}

function lintText(edl: Edl, words: TimelineWord[], add: Add) {
  const burn = edl.captionMode === 'burn';
  const caps = edl.captions;
  const cardStart = edl.endCard?.startSec ?? Infinity;
  caps.forEach((c, i) => {
    const next = caps[i + 1];
    if (c.end <= c.start) add('fail', 'caption_time', `כתובית בלי משך: "${c.text}"`, { sec: c.start });
    if (next && c.end > next.start + 0.02) add('fail', 'caption_overlap', `שתי כתוביות יחד: "${c.text}" ו"${next.text}"`, { sec: next.start });
    if (next && next.start < c.start) add('fail', 'caption_order', `הכתוביות לא לפי הסדר ליד "${next.text}"`, { sec: next.start });
    if (c.end > edl.durationSec + 0.05) add('warn', 'caption_time', `כתובית אחרי סוף הסרט: "${c.text}"`, { sec: c.start });
    if (!burn) return;
    const count = c.text.trim().split(/\s+/).length;
    if (count > edl.captionStyle.maxWords + 1) add('fail', 'caption_long', `כתובית של ${count} מילים: "${c.text}" (עד ${edl.captionStyle.maxWords})`, { sec: c.start });
    if (c.text.length > 30) add('fail', 'caption_long', `כתובית ארוכה משורה אחת: "${c.text}"`, { sec: c.start });
    const cps = c.text.length / Math.max(0.05, c.end - c.start);
    if (c.end - c.start < 0.3 || cps > 32) add('warn', 'caption_fast', `הכתובית "${c.text}" רצה מהר מדי (${n1(c.end - c.start)} שנ׳)`, { sec: c.start });
    if (/[.,;:](\s|$)/.test(c.text)) add('warn', 'caption_punct', `בכתובית אין נקודות ופסיקים: "${c.text}"`, { sec: c.start });
    if (c.start > cardStart - 0.05 || c.end > cardStart + 0.25) add('fail', 'caption_on_endcard', `כתובית על כרטיס הסיום: "${c.text}"`, { sec: c.start });
    const mid = (c.start + c.end) / 2;
    if (edl.clips.some((x) => x.kind === 'motion' && mid > x.start + 0.1 && mid < x.end - 0.1)) add('warn', 'caption_on_motion', `כתובית על מקטע מושן: "${c.text}". שכבת טקסט אחת בכל רגע`, { sec: c.start });
    if ([...edl.cards, ...edl.overlays.filter((o) => o.kind === 'title')].some((x) => x.start < c.end - 0.05 && x.end > c.start + 0.05)) add('warn', 'two_texts', `כתובית יחד עם טקסט אחר על המסך: "${c.text}"`, { sec: c.start });
  });
  if (burn && words.length) {
    const spoken = words.flatMap((w) => edlTokens(w.text));
    let at = 0;
    for (const c of caps) {
      const bad = edlTokens(c.text).find((t) => {
        const hit = spoken.indexOf(t, at);
        if (hit < 0 || hit > at + 40) return true;
        at = hit + 1;
        return false;
      });
      if (bad) add('warn', 'caption_text', `המילה "${bad}" בכתובית "${c.text}" לא נאמרת בקריינות`, { sec: c.start });
    }
  }
  for (const c of edl.cards) {
    if (c.end <= c.start || c.end > edl.durationSec + 0.05) add('fail', 'card_time', `כרטיס טקסט עם זמנים לא תקינים: "${c.text.slice(0, 30)}"`, { sec: c.start });
    if (c.text.split('\n').filter((l) => l.trim()).length > 2) add('warn', 'card_lines', `יותר מ-2 שורות על המסך: "${c.text.slice(0, 30)}"`, { sec: c.start });
  }
  for (const o of edl.overlays) if (o.end <= o.start || o.start > edl.durationSec) add('fail', 'overlay_time', 'שכבה עם זמנים לא תקינים', { sec: o.start });
}
