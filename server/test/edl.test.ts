import {
  alignNarration,
  anchorFor,
  brokenLocks,
  buildEdl,
  captionsFromWords,
  compileAnchor,
  editPriors,
  edlHash,
  edlSchema,
  edlSources,
  lintEdl,
  lockOwnerEdits,
  normalizeEdl,
  snapToSilence,
  touchedFields,
  voiceTimeline,
  type EditBase,
  type Edl,
  type EdlBuildInput,
  type EdlShotInput,
  type EdlWord,
} from '@apos/shared';
import { describe, expect, it } from 'vitest';

const r = (x: number) => Math.round(x * 1000) / 1000;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

/** קריינות מדומה עם תזמון לכל מילה */
function say(lines: string[], o: { gap?: number; head?: number; rate?: number } = {}) {
  const words: EdlWord[] = [];
  let t = o.head ?? 0.1;
  for (const line of lines) {
    for (const w of line.split(/\s+/).filter((x) => /[\p{L}\p{N}]/u.test(x))) {
      const len = (0.12 + w.length * 0.055) / (o.rate ?? 1);
      words.push({ text: w, start: r(t), end: r(t + len) });
      t += len + 0.06;
    }
    t += (o.gap ?? 0.35) - 0.06;
  }
  return { words, durationSec: r(t + 0.2) };
}
const shot = (n: number, narration: string, x: Partial<EdlShotInput> = {}): EdlShotInput => ({ id: `s${n}`, number: n, narration, durationSec: 3, sceneIndex: n - 1, kind: 'clip', src: `media:c${n}`, sourceSec: 5.04, fps: 30, ...x });

const LINES = ['פעם היית מחכה שעות על הקו.', 'היום הכול קורה בלחיצה אחת.', 'בוחרים שעה, מאשרים, וזהו.', 'התזכורת מגיעה לבד ללקוח.', 'פחות ביטולים, יותר תורים מלאים.', 'והיומן שלך תמיד מסודר.', 'אלפי עסקים כבר עברו אלינו השנה.', 'הצטרפו עוד היום ותראו את ההבדל.'];
const ROLES = ['hook', 'problem', 'solution', 'benefit', 'benefit', 'benefit', 'proof', 'cta'];

function film(x: Partial<EdlBuildInput> = {}): EdlBuildInput {
  return {
    width: 1080,
    height: 1920,
    shots: LINES.map((l, i) => shot(i + 1, l, { role: ROLES[i] })),
    voice: { src: 'media:vo', ...say(LINES) },
    music: { src: 'media:mu', durationSec: 60 },
    endCard: { lines: ['הצטרפו עוד היום', 'example.co.il'], logo: 'asset:logo' },
    editZoom: false,
    needEndCard: true,
    needMusic: true,
    ...x,
  };
}
const ok = (input: EdlBuildInput): Edl => {
  const { edl, issues } = buildEdl(input);
  expect(issues.filter((i) => i.severity === 'fail')).toEqual([]);
  return edl!;
};
const codes = (xs: Array<{ code: string }>) => xs.map((i) => i.code);
const fails = (xs: Array<{ code: string; severity: string }>) => codes(xs.filter((i) => i.severity === 'fail'));
const lenOf = (c: { start: number; end: number }) => c.end - c.start;
const baseOf = (edl: Edl, input: EdlBuildInput, touched: string[] = []): EditBase => ({
  edl,
  known: input.shots.map((s) => s.id),
  srcs: { ...Object.fromEntries(input.shots.map((s) => [s.id, s.src])), voice: input.voice?.src ?? '', music: input.music?.src ?? '' },
  touched,
  by: 'owner',
});

describe('EDL — כתוביות, עוגנים וחיתוך בשקט', () => {
  it('כתוביות: עד 3 מילים, בלי נקודות ופסיקים, לא חופפות ולא לפני המילה', () => {
    const { words } = say(LINES);
    const cs = captionsFromWords(words, { maxWords: 3, untilSec: 40 } as never);
    cs.forEach((c, i) => {
      expect(c.text.split(' ').length).toBeLessThanOrEqual(3);
      expect(c.text).not.toMatch(/[.,]/);
      expect(c.end).toBeGreaterThan(c.start);
      if (i) expect(c.start).toBeGreaterThanOrEqual(cs[i - 1]!.end - 1e-6);
    });
    expect(cs.map((c) => c.text).join(' ').split(' ')).toHaveLength(words.length);
  });

  it('snapToSilence מזיז נקודה באמצע מילה אל השקט הקרוב, ולא נוגע בנקודה שכבר בשקט', () => {
    const words = [{ text: 'א', start: 0, end: 1 }, { text: 'ב', start: 1.4, end: 2 }];
    const at = snapToSilence(0.9, words, { fps: 30 });
    expect(at).toBeGreaterThanOrEqual(1 - 1e-6);
    expect(at).toBeLessThanOrEqual(1.4);
  });

  it('עוגן ← זמן ← עוגן, ומה שלא קיים מחזיר null', () => {
    const { words } = say(LINES);
    const tl = voiceTimeline({ src: 'media:v', startSec: 0.5, durationSec: null, gainDb: 0, words, pieces: [] });
    const clock = { words: tl, clips: [{ shotNumber: 3, start: 4, end: 6 }], endSec: 20 };
    for (const t of [0.6, 3.21, 7.7, 11]) expect(compileAnchor(anchorFor(t, tl), clock)!).toBeCloseTo(t, 2);
    expect(compileAnchor('c3.end+0.5', clock)).toBeCloseTo(6.5);
    expect(compileAnchor('end-2', clock)).toBeCloseTo(18);
    expect(compileAnchor('w999', clock)).toBeNull();
    expect(compileAnchor('שטויות', clock)).toBeNull();
  });

  it('שורות הסטורי בורד מוצאות את המילים גם כשהקריין השמיט מילה ושינה כתיב', () => {
    const { words } = say(LINES);
    const said = words.filter((_, i) => i !== 3).map((w, i) => (i === 9 ? { ...w, text: 'הכל' } : w));
    const spans = alignNarration(LINES, said);
    expect(spans.filter(Boolean)).toHaveLength(LINES.length);
    for (let i = 1; i < spans.length; i++) expect(spans[i]!.first).toBeGreaterThan(spans[i - 1]!.last);
  });
});

describe('EDL — סרט עם קריינות', () => {
  it('סרט רגיל: רציף, מתחיל ב-0, כל שוט על השורה שלו, ההוק קצר, מוזיקה עם פייד, כרטיס סיום אחרי המילה האחרונה', () => {
    const edl = ok(film());
    expect(edl.clips).toHaveLength(8);
    expect(edl.clips[0]!.start).toBe(0);
    for (let i = 1; i < 8; i++) expect(edl.clips[i]!.start).toBe(edl.clips[i - 1]!.end);
    for (const c of edl.clips) expect(lenOf(c)).toBeGreaterThanOrEqual(2 - 1e-3);
    expect(lenOf(edl.clips[0]!)).toBeLessThanOrEqual(3);
    const tl = voiceTimeline(edl.voice);
    const at = (k: number) => tl[LINES.slice(0, k).join(' ').split(' ').filter(Boolean).length]!;
    for (let k = 1; k < 8; k++) expect(edl.clips[k]!.start).toBeLessThanOrEqual(at(k).start + 1e-6);
    // אף חיתוך לא באמצע מילה
    for (const c of edl.clips.slice(1)) expect(tl.some((w) => c.start > w.start + 0.01 && c.start < w.end - 0.01)).toBe(false);
    expect(tl[0]!.start).toBeLessThan(0.4);
    expect(edl.endCard!.startSec).toBeGreaterThanOrEqual(tl.at(-1)!.end);
    expect(edl.durationSec).toBeCloseTo(edl.endCard!.startSec + edl.endCard!.durationSec, 3);
    expect(edl.music!.fadeOutSec).toBeGreaterThanOrEqual(2);
    expect(edl.captionMode).toBe('off');
    expect(edl.captions.length).toBeGreaterThan(8); // SRT תמיד
    // בלי החלקה של אותו קטע ובלי הקפאה
    for (const c of edl.clips) expect(c.inSec + lenOf(c)).toBeLessThanOrEqual(c.sourceSec! + 1e-3);
    expect(edl.clips.every((c) => c.zoom === null)).toBe(true);
    expect(edlSchema.safeParse(edl).success).toBe(true);
  });

  it('שורה קצרה משתי שניות: לא מקצרים את השוט מתחת ל-2, הקול עובר על פני החיתוך (L-cut) וכל שוט עדיין רואה את השורה שלו', () => {
    const lines = ['פעם היית מחכה שעות על הקו.', 'די.', 'היום הכול קורה בלחיצה אחת פשוטה.', 'הצטרפו עוד היום ותראו את ההבדל.'];
    const edl = ok(film({ shots: lines.map((l, i) => shot(i + 1, l)), voice: { src: 'media:vo', ...say(lines) } }));
    for (const c of edl.clips) expect(lenOf(c)).toBeGreaterThanOrEqual(2 - 1e-3);
    const w = voiceTimeline(edl.voice)[6]!; // "די"
    const c2 = edl.clips[1]!;
    expect(c2.start < w.end && c2.end > w.start).toBe(true);
  });

  it('שורה ארוכה מול קליפ קצר: לא מקפיאים ולא מאיטים; מה שלא ניתן לכסות מסומן', () => {
    const long = 'זו שורה ארוכה מאוד שמדברת בלי סוף על כל מה שהמערכת יודעת לעשות בשביל העסק שלך בכל יום מחדש';
    const { edl, issues } = buildEdl(film({ shots: [shot(1, LINES[0]!), shot(2, long, { sourceSec: 3 }), shot(3, LINES[7]!)], voice: { src: 'media:vo', ...say([LINES[0]!, long, LINES[7]!]) } }));
    // אין חומר לכסות את השורה: לא מרנדרים בשקט עם פריים קפוא — נכשל ואומר מה חסר
    const over = (edl?.clips ?? []).some((c) => c.inSec + lenOf(c) > c.sourceSec! + 0.05);
    if (over) expect(fails(issues).some((c) => ['not_enough_footage', 'source_range'].includes(c))).toBe(true);
    expect(issues.some((i) => ['not_enough_footage', 'line_off_shot', 'source_range'].includes(i.code))).toBe(true);
  });

  it('שוטים שקטים בהתחלה, באמצע ובסוף מקבלים זמן ולא מזיזים את הקול אל תוך שוט אחר', () => {
    const shots = [shot(1, '—'), shot(2, LINES[0]!), shot(3, LINES[1]!), shot(4, ''), shot(5, LINES[2]!), shot(6, LINES[7]!), shot(7, '')];
    const edl = ok(film({ shots, voice: { src: 'media:vo', ...say([LINES[0]!, LINES[1]!, LINES[2]!, LINES[7]!]) } }));
    expect(edl.clips.map((c) => c.shotNumber)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('שקט ארוך בתחילת הקובץ לא נשמע: ההוק מדבר מיד', () => {
    const edl = ok(film({ voice: { src: 'media:vo', ...say(LINES, { head: 2.4 }) } }));
    expect(voiceTimeline(edl.voice)[0]!.start).toBeLessThan(0.6);
  });

  it('קריינות בלי תזמון למילים: נפרס בהערכה, והחוסר מסומן', () => {
    const { edl, issues } = buildEdl(film({ voice: { src: 'media:vo', words: [], durationSec: 20 } }));
    expect(edl).toBeTruthy();
    expect(codes(issues)).toContain('no_word_times');
  });

  it('יותר שוטים ממה שנכנס ב-2 שניות לכל אחד: נכשל או מסומן, לא שוטים קצרים', () => {
    const shots = Array.from({ length: 14 }, (_, i) => shot(i + 1, i < 4 ? LINES[i]! : ''));
    const { edl, issues } = buildEdl(film({ shots, voice: { src: 'media:vo', ...say(LINES.slice(0, 4)) } }));
    if (edl) expect(edl.clips.every((c) => lenOf(c) >= 2 - 1e-3) || fails(issues).length > 0).toBe(true);
    else expect(fails(issues).length).toBeGreaterThan(0);
  });

  it('שוט גיבור מקבל אוויר', () => {
    const shots = film().shots.map((s, i) => (i === 4 ? { ...s, hero: true, narration: LINES[4]! } : s));
    expect(lenOf(ok(film({ shots })).clips[4]!)).toBeGreaterThanOrEqual(2.4 - 1e-2);
  });

  it('בלי מוזיקה כשצריך מוזיקה = נכשל או אזהרה; music none עובר', () => {
    expect(codes(buildEdl(film({ music: null })).issues)).toContain('no_music');
    expect(codes(buildEdl(film({ music: null, needMusic: false })).issues)).not.toContain('no_music');
  });

  it('אפקטים נצמדים לשוט שלהם', () => {
    const edl = ok(film({ sfx: [{ src: 'asset:x1', label: 'click', shotId: 's3', offsetSec: 0.5 }] }));
    expect(edl.sfx).toHaveLength(1);
    expect(edl.sfx[0]!.atSec).toBeCloseTo(edl.clips[2]!.start + 0.5, 1);
    expect(edl.sfx[0]!.role).toBe('ui');
  });

  it('גרסאות יחס ונקודת עניין עוברות', () => {
    const shots = film().shots.map((s, i) => (i === 1 ? { ...s, focus: [0.3, 0.4] as [number, number] } : s));
    const edl = ok(film({ shots, variants: [{ id: '16x9', width: 1920, height: 1080 }] }));
    expect(edl.clips[1]!.focus).toEqual([0.3, 0.4]);
    expect(edl.variants).toHaveLength(1);
  });
});

describe('EDL — סוגי שוטים', () => {
  it('מושן לא נחתך בקאט קשה ומתחיל מפריים 0', () => {
    const shots = film().shots.map((s, i) => (i === 3 ? { ...s, kind: 'motion' as const, sourceSec: 3.5 } : s));
    const edl = ok(film({ shots }));
    expect(edl.clips[3]!.kind).toBe('motion');
    expect(edl.clips[3]!.inSec).toBe(0);
    expect(edl.clips[3]!.transition.type).not.toBe('cut');
    expect(edl.clips[4]!.transition.type).not.toBe('cut');
  });

  it('דיאלוג: הקריינות שותקת בזמנו, והסאונד של הקליפ נשמע', () => {
    const shots = [shot(1, LINES[0]!), shot(2, 'זה פשוט עובד', { dialogue: true, sourceSec: 4 }), shot(3, LINES[1]!), shot(4, LINES[7]!)];
    const edl = ok(film({ shots, voice: { src: 'media:vo', ...say([LINES[0]!, LINES[1]!, LINES[7]!]) } }));
    const d = edl.clips[1]!;
    expect(d.audio.role).toBe('dialogue');
    for (const w of voiceTimeline(edl.voice)) expect(w.end <= d.start + 0.05 || w.start >= d.end - 0.05).toBe(true);
  });

  it('סטיל מותר רק כשהסטורי בורד ביקש תנועה בעריכה', () => {
    const still = (x: Partial<EdlShotInput>) => film({ shots: film().shots.map((s, i) => (i === 2 ? { ...s, kind: 'still' as const, sourceSec: null, ...x } : s)) });
    expect(codes(buildEdl(still({})).issues)).toContain('still_shot');
    expect(fails(buildEdl(still({ editMove: true })).issues)).toEqual([]);
  });

  it('בלי קריינות: השוטים לפי הסטורי בורד, והכרטיסים נושאים את הטקסט', () => {
    const shots = LINES.slice(0, 5).map((_, i) => shot(i + 1, '', { onScreenText: i === 1 ? 'פחות ביטולים' : '' }));
    const edl = ok(film({ voice: null, shots, captions: 'burn' }));
    expect(edl.voice).toBeNull();
    expect(edl.clips).toHaveLength(5);
  });

  it('שוט סגיר בלי קובץ הופך לכרטיס של המנוע', () => {
    const shots = [...film().shots, shot(9, '', { endCard: true, kind: 'motion', src: '' })];
    const edl = ok(film({ shots }));
    expect(edl.clips).toHaveLength(8);
    expect(edl.endCard).toBeTruthy();
  });

  it('בלי שוטים אין EDL ויש סיבה', () => {
    expect(buildEdl(film({ shots: [] }))).toMatchObject({ edl: null, issues: [{ code: 'no_shots' }] });
  });
});

describe('EDL — בדיקות', () => {
  const broken = (f: (e: Edl) => void) => {
    const e = clone(ok(film()));
    f(e);
    return fails(lintEdl(e, { needMusic: true, needVoice: true, needEndCard: true, shots: film().shots }));
  };
  it.each<[string, (e: Edl) => void]>([
    ['gap', (e) => (e.clips[1]!.end -= 0.3)],
    ['short_shot', (e) => ((e.clips[2]!.end = e.clips[2]!.start + 1.2), (e.clips[3]!.start = e.clips[2]!.end))],
    ['source_range', (e) => (e.clips[4]!.inSec = 4.5)],
    ['cut_in_word', (e) => { const w = voiceTimeline(e.voice)[8]!; const t = r((w.start + w.end) / 2); e.clips[1]!.end = t; e.clips[2]!.start = t; }],
    ['music_fade', (e) => (e.music!.fadeOutSec = 0.5)],
    ['repeat_source', (e) => ((e.clips[5]!.src = e.clips[2]!.src), (e.clips[5]!.inSec = e.clips[2]!.inSec))],
    ['bad_source', (e) => (e.clips[0]!.src = 'file:C:/x.mp4')],
    ['missing_shot', (e) => { const x = e.clips.splice(4, 1)[0]!; e.clips[3]!.end = x.end; }],
    ['no_voice', (e) => (e.voice = null)],
    ['zoom_off', (e) => (e.clips[1]!.zoom = { from: 1, to: 1.1 })],
    ['first_transition', (e) => (e.clips[0]!.transition = { type: 'dissolve', sec: 0.6, sfx: '' })],
  ])('%s נתפס', (code, f) => {
    const all = (() => {
      const e = clone(ok(film()));
      f(e);
      return codes(lintEdl(e, { needMusic: true, needVoice: true, needEndCard: true, editZoom: false, shots: film().shots }));
    })();
    expect(all).toContain(code);
  });

  it('קריינות שנחתכת לפני המילה האחרונה נכשלת', () => {
    expect(broken((e) => (e.durationSec = 10)).length).toBeGreaterThan(0);
  });

  it('מה שהבעלים נעל לא מכשיל', () => {
    const e = clone(ok(film()));
    e.clips[2]!.end = e.clips[2]!.start + 1.2;
    e.clips[3]!.start = e.clips[2]!.end;
    e.clips[2]!.lock = ['start', 'end'];
    expect(fails(lintEdl(e))).not.toContain('short_shot');
  });

  it('hash: יציב לסדר שדות ולנעילות, משתנה כשהתוצר משתנה', () => {
    const e = ok(film());
    const b = clone(e);
    b.clips[0]!.lock = ['end'];
    b.title = 'אחר';
    expect(edlHash(b)).toBe(edlHash(e));
    b.clips[0]!.inSec += 0.2;
    expect(edlHash(b)).not.toBe(edlHash(e));
    expect(edlHash(ok(film()))).toBe(edlHash(e));
  });

  it('כל המקורות נרשמים פעם אחת', () => {
    const list = edlSources(ok(film())).map((s) => s.src);
    expect(new Set(list).size).toBe(list.length);
    expect(list).toEqual(expect.arrayContaining(['media:c1', 'media:vo', 'media:mu', 'asset:logo']));
  });

  it('מסמך מדידות שבור לא מפיל ולא שובר כללי ברזל', () => {
    for (const doc of [null, 'x', [], { musicFadeOutSec: 0, hookMaxSec: 'abc', captionMaxWords: 99, exports: 'nope' }]) {
      const p = editPriors(doc);
      expect(p.musicFadeOutSec).toBeGreaterThanOrEqual(2);
      expect(p.captionMaxWords).toBeLessThanOrEqual(8);
      expect(fails(buildEdl(film({ priors: p })).issues)).toEqual([]);
    }
  });
});

describe('EDL — עריכה של הבעלים היא הבסיס', () => {
  const edited = () => {
    const input = film();
    const plan = ok(input);
    const next = clone(plan);
    next.clips[2]!.inSec = 0.1; // תחילת קליפ אחרת
    next.clips[3]!.start = next.clips[2]!.end = r(next.clips[2]!.end - 2 / 30);
    const norm = normalizeEdl(next, [plan]);
    const locked = lockOwnerEdits(norm, [plan]);
    return { input, plan, locked, base: baseOf(locked, input, touchedFields(locked, [plan])) };
  };

  it('רק מה ששונה ננעל', () => {
    const { locked } = edited();
    expect(locked.clips[2]!.lock).toEqual(expect.arrayContaining(['inSec', 'end']));
    expect(locked.clips[0]!.lock).toEqual([]);
    expect(locked.clips[6]!.lock).toEqual([]);
  });

  it('בנייה חוזרת בלי שינוי בפרויקט מחזירה בדיוק אותו סרט', () => {
    const { input, base } = edited();
    const a = buildEdl({ ...input, base }).edl!;
    expect(a.clips[2]!.inSec).toBeCloseTo(0.1);
    const b = buildEdl({ ...input, base: baseOf(a, input, base.touched) }).edl!;
    expect(edlHash(b)).toBe(edlHash(a));
  });

  it('קריינות חדשה: העריכה מתוזמנת מחדש, לא נבנית; הנעול נשאר והחיתוכים לא באמצע מילה', () => {
    const { input, base } = edited();
    const { edl, issues } = buildEdl({ ...input, base, voice: { src: 'media:vo2', ...say(LINES, { rate: 0.93, gap: 0.4 }) } });
    expect(edl!.voice!.src).toBe('media:vo2');
    expect(edl!.clips[2]!.inSec).toBeCloseTo(0.1);
    expect(codes(issues)).not.toContain('cut_in_word');
    expect(codes(issues)).not.toContain('line_off_shot');
    for (let i = 1; i < edl!.clips.length; i++) expect(edl!.clips[i]!.start).toBe(edl!.clips[i - 1]!.end);
    expect(edl!.clips.at(-1)!.end).toBeGreaterThan(base.edl.clips.at(-1)!.end);
  });

  it('קליפ שהוחלף אחרי העריכה נכנס; שוט שהוצא ידנית נשאר בחוץ', () => {
    const { input, base } = edited();
    const shots = input.shots.map((s, i) => (i === 5 ? { ...s, src: 'media:new' } : s));
    expect(buildEdl({ ...input, shots, base }).edl!.clips.find((c) => c.shotId === 's6')!.src).toBe('media:new');
    const cut = clone(base.edl);
    const gone = cut.clips.splice(5, 1)[0]!;
    cut.clips[4]!.end = gone.end;
    const { edl, issues } = buildEdl({ ...input, base: { ...base, edl: cut } });
    expect(edl!.clips.some((c) => c.shotId === 's6')).toBe(false);
    expect(codes(issues)).not.toContain('missing_shot');
  });

  it('שדה של הסרט שהבעלים שינה (מוזיקה) נשמר בסבב הבא', () => {
    const input = film();
    const plan = ok(input);
    const next = { ...clone(plan), music: { ...plan.music!, underVoiceDb: 20 } };
    const touched = touchedFields(next, [plan]);
    expect(touched).toEqual(['music']);
    expect(buildEdl({ ...input, base: baseOf(next, input, touched) }).edl!.music!.underVoiceDb).toBe(20);
  });

  it('מישהו אחר לא יכול לשנות מה שנעול', () => {
    const { locked } = edited();
    const other = clone(locked);
    other.clips[2]!.inSec = 1.5;
    expect(codes(brokenLocks(other, locked))).toEqual(['locked']);
    expect(brokenLocks(clone(locked), locked)).toEqual([]);
  });

  it('סטורי בורד אחר לגמרי: הבסיס נזנח ומסומן', () => {
    const { input, base } = edited();
    const shots = input.shots.map((s) => ({ ...s, id: `n${s.number}` }));
    expect(codes(buildEdl({ ...input, shots, base }).issues)).toContain('base_outdated');
  });

  it('שינוי עוגן בלבד מזיז את הזמן', () => {
    const plan = ok(film());
    const next = clone(plan);
    next.clips[3]!.startAt = `${plan.clips[3]!.startAt.split(/[-+]/)[0]}-0.05`;
    const n = normalizeEdl(next, [plan]);
    expect(n.clips[2]!.end).toBe(n.clips[3]!.start);
  });
});

describe('EDL — סרטים אקראיים', () => {
  const rng = (seed: number) => () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const VOC = 'היום מחר העסק שלך פשוט עובד טוב יותר עם מערכת אחת חכמה ששומרת על כל לקוח בזמן אמת ובלי מאמץ מיותר אפילו פעם אחת'.split(' ');
  it('400 סרטים: רציף, לא קפוא, אף שוט קצר מ-2 ואף חיתוך במילה בלי שזה מסומן', () => {
    let clean = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const rand = rng(seed);
      const n = 2 + Math.floor(rand() * 11);
      const lines = Array.from({ length: n }, () => (rand() < 0.12 ? '' : Array.from({ length: 1 + Math.floor(rand() * 9) }, () => VOC[Math.floor(rand() * VOC.length)]).join(' ')));
      const shots = lines.map((l, i) =>
        shot(i + 1, l, {
          sourceSec: rand() < 0.1 ? 3.04 : 5.04,
          kind: rand() < 0.1 ? 'motion' : 'clip',
          hero: rand() < 0.1,
          ...(rand() < 0.05 && l ? { dialogue: true, narration: l } : {}),
          role: ROLES[i % 8],
        }),
      );
      const spoken = shots.filter((s) => !s.dialogue).map((s) => s.narration).filter(Boolean);
      const voice = spoken.length ? { src: 'media:vo', ...say(spoken, { gap: 0.15 + rand() * 0.5, head: rand() * 0.6, rate: 0.8 + rand() * 0.5 }) } : null;
      const input = film({ shots, voice, calm: rand() < 0.3, brandColor: rand() < 0.5 ? '#123456' : '' });
      const { edl, issues } = buildEdl(input);
      const bad = fails(issues);
      expect(bad, `seed ${seed}`).not.toContain('build_error');
      if (!bad.length) clean++;
      if (!edl) continue;
      expect(edlSchema.safeParse(edl).success, `schema ${seed}`).toBe(true);
      expect(edl.clips[0]!.start).toBe(0);
      const tl = voiceTimeline(edl.voice);
      edl.clips.forEach((c, i) => {
        const say_ = `seed ${seed} clip ${i}`;
        if (i) expect(c.start, say_).toBe(edl.clips[i - 1]!.end);
        if (lenOf(c) < 2 - 1.1 / edl.fps) expect(codes(issues), say_).toContain('short_shot');
        if (c.sourceSec && c.inSec + lenOf(c) > c.sourceSec + 1.1 / edl.fps) expect(bad, say_).toContain('source_range');
        if (i && tl.some((w) => c.start > w.start + 0.06 && c.start < w.end - 0.06)) expect(codes(issues), say_).toContain('cut_in_word');
      });
      // אותו קלט = אותו סרט, ובסיס שלא שונה מחזיר אותו סרט
      expect(edlHash(buildEdl(input).edl!)).toBe(edlHash(edl));
      if (!bad.length) expect(edlHash(buildEdl({ ...input, base: baseOf(edl, input) }).edl!), `base ${seed}`).toBe(edlHash(edl));
    }
    console.log('clean films', clean, 'of 400');
    expect(clean).toBeGreaterThan(200);
  });
});
