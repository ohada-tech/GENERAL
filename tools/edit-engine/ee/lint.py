# -*- coding: utf-8 -*-
"""בדיקות לפני הרינדור (בקוד, על ה-EDL והמקורות): כל כלל שעלה בעבר בסבב תיקונים. נכשל = לא עובר; אזהרה = מדווח."""
from .edl import MIN_SHOT_SEC, frames
from .text import clean, wording_issues

LONG_SHOT_SEC = 3.9


def lint(edl, clips, windows, N, media, issues):
    fps = edl['fps']
    sec = lambda f: f / fps

    def sev(c, *fields, other=None):
        """מה שהבעלים נעל בעצמו לא מכשיל: הוא החליט (כמו בבדיקת ה-EDL בשרת)"""
        locked = set(c['lock']) | set(other['lock'] if other else ())
        return issues.warn if locked & set(fields) else issues.fail

    # --- רשת הזמן ---
    if clips and clips[0]['f0'] > 0:
        issues.fail('gap', f'הסרט מתחיל בלי תמונה ({sec(clips[0]["f0"]):.2f} שנ׳)', at=0)
    for a, b in zip(clips, clips[1:]):
        if b['f0'] - a['f1'] > 1:
            issues.fail('gap', f'חור של {sec(b["f0"] - a["f1"]):.2f} שנ׳ בין שוט {a["shotNumber"]} לשוט {b["shotNumber"]}', at=sec(a['f1']), shot=b['shotNumber'])
    ec = edl['endCard']
    last = clips[-1]['f1'] if clips else 0
    cover = frames(ec['startSec'], fps) if ec else N
    if ec and frames(ec['startSec'] + ec['durationSec'], fps) < N - 1:
        issues.warn('endcard_short', f'כרטיס הסיום נגמר לפני סוף הסרט ({ec["startSec"] + ec["durationSec"]:.2f} מתוך {edl["durationSec"]:.2f}); מוצג עד הסוף', at=ec['startSec'] + ec['durationSec'])
    if ec and frames(ec['startSec'] + ec['durationSec'], fps) > N + 1:
        issues.warn('endcard_cut', f'כרטיס הסיום ארוך מהסרט ונחתך בסוף ({ec["startSec"] + ec["durationSec"]:.2f} מתוך {edl["durationSec"]:.2f})', at=ec['startSec'])
    if last < min(N, cover) - 1:
        issues.fail('gap_end', f'אין תמונה בין {sec(last):.2f} ל-{sec(min(N, cover)):.2f} שנ׳', at=sec(last))

    # --- שוטים ---
    seen = []
    for c in clips:
        n = c['f1'] - c['f0']
        shot, at = c['shotNumber'], sec(c['f0'])
        joined = next((s for s in clips if s['i'] == c['i'] - 1 and s['src'] == c['src'] and abs(s['inSec'] + sec(s['f1'] - s['f0']) - c['inSec']) < 1.5 / fps), None)
        dur = sec(n + (joined['f1'] - joined['f0'] if joined else 0))
        if dur < MIN_SHOT_SEC - 1.01 / fps and not any(s['i'] == c['i'] + 1 and s['src'] == c['src'] and abs(c['inSec'] + sec(n) - s['inSec']) < 1.5 / fps for s in clips):
            sev(c, 'start', 'end')('short_shot', f'שוט {shot} באורך {dur:.2f} שנ׳ (המינימום {MIN_SHOT_SEC:.0f})', at=at, shot=shot)
        elif dur > LONG_SHOT_SEC + 1.01 / fps and not c['holdOk'] and c['kind'] != 'motion' and c['audio']['role'] != 'dialogue' and c is not clips[-1] and not set(c['lock']) & {'start', 'end'}:
            issues.warn('long_shot', f'שוט {shot} באורך {dur:.2f} שנ׳', at=at, shot=shot)
        if c['still']:
            (issues.warn if c['holdOk'] or 'src' in c['lock'] or c['zoom'] else issues.fail)('still_shot', f'שוט {shot} הוא תמונה קפואה', at=at, shot=shot, level='shot')
        else:
            from .plan import handles
            tail = handles(c, fps)[1]
            if tail < 0:
                issues.fail('source_short', f'שוט {shot}: הקליפ קצר ב-{-tail / fps:.2f} שנ׳ ממה שהעריכה צריכה (היה קופא)', at=at, shot=shot)
        rng = (c['inSec'], c['inSec'] + sec(n))
        for s in seen:
            if s['src'] != c['src']:
                continue
            if joined is s:
                continue
            over = min(rng[1], s['rng'][1]) - max(rng[0], s['rng'][0])
            if over > 0.15:
                sev(c, 'src', other=s)('repeated_shot', f'שוט {shot} חוזר על אותו קטע של שוט {s["shotNumber"]} ({over:.2f} שנ׳)', at=at, shot=shot)
            elif c['audio']['role'] == 'dialogue' and s['audio']['role'] == 'dialogue':
                issues.warn('same_source', f'שוט {shot} מאותו קליפ של שוט {s["shotNumber"]} (קטע אחר)', at=at, shot=shot)
            else:
                sev(c, 'src', other=s)('repeated_shot', f'שוט {shot} מאותו קליפ של שוט {s["shotNumber"]} (גם קטע אחר של אותו קליפ הוא אותו שוט)', at=at, shot=shot)
        c['rng'] = rng
        seen.append(c)
        if c['zoom'] and abs(c['zoom']['to'] - c['zoom']['from']) > 0.26:
            issues.warn('strong_zoom', f'שוט {shot}: זום חזק ({c["zoom"]["from"]:.2f} ל-{c["zoom"]["to"]:.2f})', at=at, shot=shot)
    for c in clips:
        c.pop('rng', None)

    # --- מעברים ---
    fancy = [c for c in clips[1:] if c['transition']['type'] != 'cut']
    if len(clips) > 3 and len(fancy) > 0.5 * (len(clips) - 1) + 0.5:
        issues.warn('many_transitions', f'{len(fancy)} מעברים ב-{len(clips) - 1} חיתוכים; ההרגל שנמדד הוא רבע עד חצי')
    for c in clips[1:]:
        t, s = c['transition']['type'], c['transSec']
        shot, at = c['shotNumber'], sec(c['f0'])
        if t != 'cut' and not 0.38 <= s <= 0.92:
            issues.warn('transition_length', f'מעבר {t} אל שוט {shot} באורך {s:.2f} שנ׳ (0.4 עד 0.9)', at=at, shot=shot)
        if t == 'cut' and (c['kind'] == 'motion') != (clips[c['i'] - 1]['kind'] == 'motion'):
            issues.warn('motion_border_cut', f'חיתוך ישר בגבול מושן וצילום לפני שוט {shot} (הכלל: מעבר חלק)', at=at, shot=shot)
        if t == 'flash' and c['transition'].get('sfx') == 'whoosh':
            issues.warn('flash_whoosh', f'מעבר הבזק עם וויפ בשוט {shot} (הבזק בלי וויפ)', at=at, shot=shot)
        if c['transition'].get('sfx') and t != 'cut' and not any(abs(x['atSec'] - at) < 0.8 for x in edl['sfx']):
            issues.warn('transition_sfx_missing', f'למעבר אל שוט {shot} הוגדר סאונד ({c["transition"]["sfx"]}) אבל אין אפקט מתוזמן לידו', at=at, shot=shot)

    lint_text(edl, N, issues)
    lint_endcard(edl, clips, N, issues)


def lint_text(edl, N, issues):
    fps, film = edl['fps'], N / edl['fps']
    caps = edl['captions']
    card0 = edl['endCard']['startSec'] if edl['endCard'] else film
    burn = edl['captionMode'] == 'burn'
    for a, b in zip(caps, caps[1:]):
        if a['end'] > b['start'] + 1.0 / fps:
            issues.fail('caption_overlap', f'שתי כתוביות חופפות ({a["end"]:.2f} מול {b["start"]:.2f}): "{a["text"][:24]}" / "{b["text"][:24]}"', at=b['start'])
    for c in caps:
        d, t = c['end'] - c['start'], clean(c['text'])
        words, chars = len(t.split()), len(t.replace(' ', ''))
        if d <= 0:
            issues.fail('caption_time', f'כתובית בלי משך: "{t[:40]}"', at=c['start'])
            continue
        if not burn:
            continue
        if words > edl['captionStyle']['maxWords'] + 1:
            issues.fail('caption_words', f'כתובית עם {words} מילים (עד {edl["captionStyle"]["maxWords"]}): "{t[:40]}"', at=c['start'])
        elif words > edl['captionStyle']['maxWords']:
            issues.warn('caption_words', f'כתובית עם {words} מילים (עד {edl["captionStyle"]["maxWords"]}): "{t[:40]}"', at=c['start'])
        if chars / d > 24:
            issues.warn('caption_fast', f'כתובית מהירה מדי ({chars / d:.0f} תווים לשנייה): "{t[:40]}"', at=c['start'])
        if d < 0.3:
            issues.warn('caption_blink', f'כתובית של {d:.2f} שנ׳: "{t[:40]}"', at=c['start'])
        elif d > 3.2:
            issues.warn('caption_long', f'כתובית עומדת {d:.1f} שנ׳: "{t[:40]}"', at=c['start'])
        if c['end'] > film + 0.05:
            issues.warn('caption_past_end', f'כתובית אחרי סוף הסרט: "{t[:40]}"', at=c['start'])
        if c['end'] > card0 + 0.3:
            issues.warn('caption_over_endcard', f'כתובית מעל כרטיס הסיום: "{t[:40]}"', at=c['start'])
        for x in edl['cards']:
            if min(c['end'], x['end']) - max(c['start'], x['start']) > 0.1:
                issues.warn('caption_over_card', f'כתובית ביחד עם כרטיס טקסט: "{t[:40]}"', at=c['start'])
        for code, msg in wording_issues(c['text'], 'כתובית'):
            issues.warn(code, msg, at=c['start'])
    for c in edl['cards']:
        if c['end'] - c['start'] < 1.0:
            issues.warn('card_short', f'כרטיס טקסט של {c["end"] - c["start"]:.2f} שנ׳: "{clean(c["text"])[:40]}"', at=c['start'])
        for code, msg in wording_issues(c['text'], 'כרטיס טקסט'):
            issues.warn(code, msg, at=c['start'])
    for ln in (edl['endCard'] or {}).get('lines', []):
        for code, msg in wording_issues(ln, 'כרטיס הסיום'):
            if code != 'text_number_words':
                issues.warn(code, msg, at=card0)
    sizes = {round(edl['captionStyle']['sizePct'], 1)} if burn and caps else set()
    sizes |= {round(c['sizePct'], 1) for c in edl['cards']}
    if len(sizes) > 3:
        issues.warn('many_sizes', f'{len(sizes)} גדלי טקסט בסרט (עד 3)')


def lint_endcard(edl, clips, N, issues):
    ec = edl['endCard']
    fps, film = edl['fps'], N / edl['fps']
    if not ec:
        issues.warn('no_endcard', 'אין כרטיס סיום')
        return
    d = film - ec['startSec']
    if d < 2.4:
        issues.fail('endcard_time', f'כרטיס הסיום עומד רק {d:.2f} שנ׳', at=ec['startSec'])
    elif not 2.9 <= d <= 5.6:
        issues.warn('endcard_time', f'כרטיס הסיום באורך {d:.2f} שנ׳ (3 עד 5)', at=ec['startSec'])
    if ec['startSec'] >= film:
        issues.fail('endcard_time', 'כרטיס הסיום מתחיל אחרי סוף הסרט', at=ec['startSec'])
    if not 0.35 <= ec['fadeSec'] <= 1.45:
        issues.warn('endcard_fade', f'פייד כרטיס הסיום {ec["fadeSec"]:.2f} שנ׳ (0.5 עד 1.4)', at=ec['startSec'])


def lint_words(edl, words, clips, film, issues):
    """בדיקות מול המילים (אחרי שידוע איפה הן באמת יושבות)"""
    fps = edl['fps']
    ws = [w for w in words if w['start'] >= 0]
    if not ws:
        return
    end = max(w['end'] for w in ws)
    if end > film + 0.02:
        issues.fail('voice_past_end', f'המילה האחרונה נגמרת ב-{end:.2f} שנ׳, אחרי סוף הסרט ({film:.2f})', at=film)
    ec = edl['endCard']
    if ec and ec['startSec'] < end - 0.45:
        issues.warn('endcard_early', f'כרטיס הסיום מתחיל {end - ec["startSec"]:.2f} שנ׳ לפני סוף הקריינות', at=ec['startSec'])
    elif ec and ec['startSec'] > end + 1.6:
        issues.warn('endcard_late', f'כרטיס הסיום מתחיל {ec["startSec"] - end:.2f} שנ׳ אחרי המילה האחרונה', at=ec['startSec'])
    for c in clips[1:]:
        t = c['f0'] / fps
        w = next((w for w in ws if w['start'] + 0.07 < t < w['end'] - 0.07), None)
        if w:
            issues.warn('cut_inside_word', f'החיתוך לשוט {c["shotNumber"]} באמצע המילה "{w["text"]}"', at=t, shot=c['shotNumber'])
    if edl['captionMode'] == 'burn' and edl['captions']:
        film_end = ec['startSec'] if ec else film
        miss = [w for w in ws if w['start'] < film_end - 0.1 and not any(c['start'] - 0.15 <= (w['start'] + w['end']) / 2 <= c['end'] + 0.15 for c in edl['captions'])
                and not any(c['start'] <= (w['start'] + w['end']) / 2 <= c['end'] for c in edl['cards'])]
        if len(miss) > 0.02 * len(ws) + 0.5:
            issues.warn('caption_coverage', f'{len(miss)} מילים בקריינות בלי כתובית (הראשונה: "{miss[0]["text"]}")', at=miss[0]['start'])
        for a, b in zip(edl['captions'], edl['captions'][1:]):
            gap = b['start'] - a['end']
            if gap > 0.12 and any(w['start'] < b['start'] - 0.02 and w['end'] > a['end'] + 0.02 for w in ws):
                issues.warn('caption_gap', f'רווח של {gap:.2f} שנ׳ בין כתוביות בזמן דיבור', at=a['end'])
