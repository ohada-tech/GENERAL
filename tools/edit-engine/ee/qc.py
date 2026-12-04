# -*- coding: utf-8 -*-
"""
בדיקה טכנית של הסרט הגמור (ושל המקורות שבשימוש): משך, גודל, זרמים, שחור, קפיאה, הבהוב, שקט, קליפינג, עוצמה,
זנב המוזיקה, התאמת הקריינות למילים (faster-whisper), שוטים כפולים לפי גיבוב תפיסתי. כל ממצא עם זמן ושוט.
"""
import cv2
import numpy as np

from . import analysis, asr
from .audio import HOP, SR, frame_rms, load, lufs, rms_db, true_peak
from .common import log
from .encode import media_summary
from .plan import clip_span

# סף קפיאה במקור: הפרש ממוצע (0–255, ברוחב ~180) בין פריימים צמודים. 0 = אותו פריים בדיוק
FROZEN_THR = 0.15
STATIC_THR = 0.6
BLACK_LUMA = 0.035
TAIL_SEC = 0.3
TAIL_MAX_DB = -35.0
DUP_SCORE = 0.9


# ---------- מקורות (לפני הרינדור, בלי גרעין וטקסט) ----------

def source_checks(clips, ans, fps, issues):
    """שוט קפוא או כמעט סטטי, ושוטים כפולים (גם בזום, קרופ או מראה) ממקורות שונים"""
    samples = {}
    for c in clips:
        an = ans.get(c['i'])
        if an is None or c['still']:
            continue
        a, b = clip_span(c, an, fps)
        fr = an['frames'][a:b + 1]
        if not len(fr):
            continue
        sfps = c['video']['fps']
        gray = np.stack([cv2.GaussianBlur(cv2.cvtColor(x, cv2.COLOR_RGB2GRAY), (0, 0), 0.8) for x in fr]).astype(np.float32)
        soft = c['holdOk'] or c['kind'] == 'motion'
        froze = [(s, e, d) for s, e, d in analysis.dead_runs(gray, sfps, win=1.0 / sfps, thr=FROZEN_THR, min_sec=0.5)]
        at = lambda k: c['f0'] / fps + k / sfps
        if froze:
            sec = sum((e - s + 1) / sfps for s, e, _ in froze)
            s0 = froze[0][0]
            (issues.warn if soft else issues.fail)('frozen_clip', f'שוט {c["shotNumber"]}: התמונה קפואה {sec:.2f} שנ׳ (מ-{at(s0):.2f})', at=at(s0), shot=c['shotNumber'], level='shot')
            c['_frozen'] = sec
        else:
            still = analysis.dead_runs(gray, sfps, win=0.25, thr=STATIC_THR, min_sec=1.0)
            if still and not soft:
                sec = sum((e - s + 1) / sfps for s, e, _ in still)
                issues.warn('static_clip', f'שוט {c["shotNumber"]}: כמעט בלי תנועה {sec:.2f} שנ׳', at=at(still[0][0]), shot=c['shotNumber'], level='shot')
        idx = np.unique(np.linspace(0, len(fr) - 1, 3).round().astype(int))
        samples[c['i']] = [fr[i] for i in idx]
    keys = sorted(samples)
    for x in range(len(keys)):
        for y in range(x + 1, len(keys)):
            A, B = clips[keys[x]], clips[keys[y]]
            if A['src'] == B['src'] or A['sha'] == B['sha']:
                continue  # אותו מקור: הבדיקה בקוד (repeated_shot) כבר תופסת
            s = analysis.same_shot(samples[keys[x]][1:2], samples[keys[y]])
            if s < 0.6:
                continue
            s = max(s, analysis.same_shot(samples[keys[x]], samples[keys[y]]))
            if s >= DUP_SCORE:
                issues.fail('duplicate_shot', f'שוט {B["shotNumber"]} הוא אותו שוט כמו שוט {A["shotNumber"]} (גם בזום או בקרופ זה אותו שוט)', at=B['f0'] / fps, shot=B['shotNumber'], level='shot')


# ---------- הסרט הגמור ----------

def video_checks(small, plan, issues):
    """small: כל הפריימים בגודל קטן (uint8 RGB). מחזיר (blackSec, frozenSec)"""
    fps = plan['fps']
    card = plan['endcard']
    card0 = card['f0'] if card else len(small)
    wins = plan['windows']
    in_win = lambda f, kinds=None: any(w['w0'] - 1 <= f <= w['w1'] and (kinds is None or w['type'] in kinds) for w in wins)
    shot = lambda f: max([c['shotNumber'] for c in plan['clips'] if c['f0'] <= f] or [0])
    gray = np.stack([cv2.cvtColor(x, cv2.COLOR_RGB2GRAY) for x in small]).astype(np.float32)
    luma = gray.mean((1, 2)) / 255.0
    # שחור
    black = luma < BLACK_LUMA
    bsec = 0.0
    for s, e in _runs(black):
        n = e - s
        bsec += n / fps
        if n / fps >= 0.2 and not all(in_win(f, ('fadeblack',)) for f in range(s, e)):
            issues.fail('black', f'מסך שחור {n / fps:.2f} שנ׳ (מ-{s / fps:.2f})', at=s / fps, shot=shot(s))
    # קפיאה בסרט: חלון של רבע שנייה, כמו motion_scan (הגרעין לבד לא נחשב תנועה)
    fsec = 0.0
    for s, e, _ in analysis.dead_runs(gray[:card0], fps, win=0.25, thr=STATIC_THR, min_sec=0.5):
        fsec += (e - s + 1) / fps
        c = next((c for c in plan['clips'] if c['f0'] <= s < c['f1']), None)
        hold = c is not None and (c['holdOk'] or c['kind'] == 'motion' or c.get('_frozen'))
        if not hold:
            issues.warn('frozen_frames', f'קטע בלי תנועה בסרט: {(e - s + 1) / fps:.2f} שנ׳ (מ-{s / fps:.2f})', at=s / fps, shot=shot(s))
    # הבהוב: קפיצת בהירות חדה בין פריימים צמודים בתוך שוט
    cuts = {c['f0'] for c in plan['clips']}
    for f in range(1, min(len(luma), card0)):
        if f in cuts or f - 1 in cuts or in_win(f):
            continue
        d = abs(luma[f] - luma[f - 1]) * 255
        if d >= 12:
            issues.warn('flicker', f'קפיצת בהירות של {d:.0f} בתוך שוט {shot(f)}', at=f / fps, shot=shot(f), level='shot')
    return round(bsec, 3), round(fsec, 3)


def _runs(m):
    d = np.diff(np.concatenate([[0], np.asarray(m, np.int8), [0]]))
    return list(zip(np.where(d == 1)[0], np.where(d == -1)[0]))


def tail_db(x, sec=TAIL_SEC):
    """עוצמת ה-RMS (dBFS) של הזנב"""
    n = int(sec * SR)
    return rms_db(x[-n:]) if len(x) >= n else rms_db(x)


def audio_checks(x, plan, edl, mx, issues):
    """x: הסאונד המקודד (מפוענח). מחזיר (lufs, truePeak, musicTailDb)"""
    fps = plan['fps']
    loud = edl['loudness']
    L, tp = lufs(x), true_peak(x)
    film = plan['N'] / fps
    if not len(x) or L < -60:
        if edl['voice'] or edl['music']:
            issues.fail('silent', 'בסרט אין סאונד נשמע', level='music' if edl['music'] else 'voice')
        return (None if L < -60 else round(L, 2)), round(tp, 2), None
    if abs(L - loud['lufs']) > 1.0:
        issues.fail('loudness', f'עוצמה {L:.1f} LUFS (היעד {loud["lufs"]:.0f})')
    elif abs(L - loud['lufs']) > 0.5:
        issues.warn('loudness', f'עוצמה {L:.1f} LUFS (היעד {loud["lufs"]:.0f})')
    if tp > loud['peakDb'] + 0.05:
        issues.fail('true_peak', f'שיא אמת {tp:.2f} dBTP (מותר עד {loud["peakDb"]:.0f})')
    # קליפינג: 3 דגימות רצופות על התקרה
    hot = np.abs(x).max(1) >= 0.999
    if hot.any():
        k = np.convolve(hot.astype(np.int8), np.ones(3, np.int8), mode='valid')
        if (k >= 3).any():
            t = int(np.argmax(k >= 3)) / SR
            issues.fail('clipping', f'קליפינג בסאונד ב-{t:.2f} שנ׳', at=t)
    tail = tail_db(x)
    if tail > TAIL_MAX_DB:
        issues.fail('music_tail', f'הסאונד בסוף לא דועך: {tail:.0f} dB ב-{TAIL_SEC} השניות האחרונות (צריך מתחת ל-{TAIL_MAX_DB:.0f})', at=film - TAIL_SEC, level='music' if edl['music'] else 'edit')
    # הפייד: 2 שניות לפני הסוף רועש מהזנב
    if edl['music'] and len(x) > 3 * SR:
        before = rms_db(x[-int(2.4 * SR):-int(2.0 * SR)])
        if before > -60 and before - tail < 12:
            issues.warn('music_fade', f'הפייד בסוף חלש ({before:.0f} ל-{tail:.0f} dB)', at=film - 2, level='music')
    # שקט באמצע (נפילה של סאונד) לפני כרטיס הסיום
    card0 = plan['endcard']['f0'] / fps if plan['endcard'] else film
    r = 20 * np.log10(np.maximum(frame_rms(x), 1e-9))
    lim = int(min(card0, film - 2.2) * 100)
    for s, e in _runs(r[:max(0, lim)] < -55):
        if (e - s) / 100 >= (0.7 if edl['music'] else 1.5) and s > 30:
            issues.warn('silence', f'שקט של {(e - s) / 100:.2f} שנ׳ בסאונד (מ-{s / 100:.2f})', at=s / 100)
    return round(L, 2), round(tp, 2), round(tail, 1)


def expected_words(edl):
    if edl['voice'] and edl['voice']['words']:
        return [w['text'] for w in edl['voice']['words']]
    txt = ' '.join(c['narration'] for c in edl['clips'] if c['narration'].strip())
    return txt.split()


def voice_check(x, edl, issues):
    """הקריינות בסרט מול המילים שהיו אמורות להישמע. מחזיר ציון 0–1 או None כשאי אפשר לבדוק"""
    if not edl['voice']:
        return None
    want = expected_words(edl)
    if not want:
        issues.warn('voice_unchecked', 'אין טקסט לקריינות: ההתאמה לא נבדקה', level='voice')
        return None
    try:
        heard = asr.transcribe(x, edl['language'] or 'he')
    except Exception as e:  # תמלול שנכשל לא מפיל רינדור
        log('asr:', e)
        heard = None
    if heard is None:
        issues.warn('voice_unchecked', f'הקריינות לא נבדקה מול הטקסט ({asr.why() or "התמלול נכשל"})', level='voice')
        return None
    r = asr.align(want, [w['text'] for w in heard])
    score = r['score']
    miss = r['missing']
    runs_, cur = [], []
    for i in miss:
        if cur and i == cur[-1] + 1:
            cur.append(i)
        else:
            if cur:
                runs_.append(cur)
            cur = [i]
    if cur:
        runs_.append(cur)
    tail = len(want) >= 3 and miss and miss[-1] == len(want) - 1 and len(runs_[-1]) >= 2
    show = ' '.join(want[i] for i in miss[:6])
    if tail:
        issues.fail('voice_tail_missing', f'סוף הקריינות לא נשמע בסרט ("{" ".join(want[i] for i in runs_[-1][:5])}")', level='voice')
    if score < 0.8:
        issues.fail('voice_mismatch', f'הקריינות בסרט לא תואמת את הטקסט ({score * 100:.0f}%). חסר: "{show}"', level='voice')
    elif any(len(r_) >= 2 for r_ in runs_) and not tail:
        issues.fail('voice_words_missing', f'מילים רצופות חסרות בקריינות: "{" ".join(want[i] for i in max(runs_, key=len)[:5])}"', level='voice')
    elif score < 0.92 or miss:
        issues.warn('voice_match', f'התאמת הקריינות לטקסט {score * 100:.0f}%' + (f' (לא זוהו: "{show}")' if miss else ''), level='voice')
    return round(float(score), 3)


def stream_checks(path, plan, n_frames, issues):
    """זרמים, גודל, קצב ומשך. מחזיר (durationSec, width, height, fps)"""
    s = media_summary(path)
    v = s['video'][0] if s['video'] else {}
    W, H, fps = int(v.get('width') or 0), int(v.get('height') or 0), 0.0
    try:
        a, b = str(v.get('r_frame_rate') or '0/1').split('/')
        fps = float(a) / float(b) if float(b) else 0.0
    except ValueError:
        pass
    dur = float(s['format'].get('duration') or 0)
    if len(s['video']) != 1 or len(s['audio']) != 1 or s['other'] or s['chapters']:
        issues.fail('streams', f'בקובץ {len(s["video"])} וידאו, {len(s["audio"])} סאונד ו-{len(s["other"]) + len(s["chapters"])} זרמים אחרים (צריך 1 ו-1 בלבד)')
    if (W, H) != (plan['W'], plan['H']):
        issues.fail('size', f'גודל הסרט {W}x{H} במקום {plan["W"]}x{plan["H"]}')
    if abs(fps - plan['fps']) > 0.01:
        issues.fail('fps', f'קצב {fps:.2f} במקום {plan["fps"]}')
    if abs(n_frames - plan['N']) > 1:
        issues.fail('duration', f'בסרט {n_frames} פריימים במקום {plan["N"]} ({n_frames / max(1, plan["fps"]):.2f} מול {plan["N"] / plan["fps"]:.2f} שנ׳)')
    for a in s['audio'][:1]:
        ad = float(a.get('duration') or 0)
        if ad and abs(ad - plan['N'] / plan['fps']) > 0.08:
            issues.warn('audio_length', f'הסאונד באורך {ad:.2f} שנ׳ והתמונה {plan["N"] / plan["fps"]:.2f}')
    return round(dur, 3), W, H, round(fps, 3)


def run_qc(final, plan, edl, mx, small, issues):
    """כל הבדיקות על הקובץ הסופי. מחזיר measured לפי החוזה"""
    dur, W, H, fps = stream_checks(final, plan, len(small), issues)
    black, frozen = video_checks(small, plan, issues)
    x = load(final)
    L, tp, tail = audio_checks(x, plan, edl, mx, issues)
    vm = voice_check(x, edl, issues)
    return {'durationSec': dur, 'width': W, 'height': H, 'fps': fps, 'lufs': L, 'truePeak': tp, 'musicTailDb': tail, 'voiceMatch': vm,
            'blackSec': black, 'frozenSec': frozen}


def shot_lengths(plan):
    fps = plan['fps']
    return [{'shotNumber': c['shotNumber'], 'start': round(c['f0'] / fps, 3), 'end': round(c['f1'] / fps, 3), 'transition': c['transition']['type']} for c in plan['clips']]
