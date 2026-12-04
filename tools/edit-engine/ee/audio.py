# -*- coding: utf-8 -*-
"""
סאונד: קריינות בקטעים, מוזיקה מתחת לקריינות עם דאקינג שמקדים את הדיבור, אפקטים לפי תפקיד, סאונד של קליפים,
עוצמה -14 LUFS / שיא אמת, ופייד-אאוט של 2 שניות על המיקס הסופי (אחרי הליטוש, בלי loudnorm שמנפח אותו חזרה).
מספרים: float64 סטריאו ב-48kHz. הסטמים מקבלים את אותה עקומת ליטוש, כך שסכומם הוא המיקס.
"""
import math
import os

import numpy as np
from scipy import signal
from scipy.ndimage import minimum_filter1d, uniform_filter1d

from .common import EngineError, clamp, ffmpeg, run, tool
from .edl import MUSIC_FADE_OUT_SEC, SFX_ROLES, VO_CUT_FLOOR_DB, voice_map, words_to_timeline

SR = 48000
HOP = 480  # 10ms


# ---------- קריאה וכתיבה ----------

def load(path, start=0.0, sec=None, channels=2):
    """קובץ ← (n,2) float64. מונו משוכפל לשני ערוצים בלי הנחתה"""
    ch = 1 if channels == 1 else 2
    args = [tool('ffmpeg'), '-hide_banner', '-nostdin', '-v', 'error']
    if start > 0:
        args += ['-ss', f'{start:.6f}']
    args += ['-i', path]
    if sec is not None:
        args += ['-t', f'{max(0.001, sec):.6f}']
    args += ['-map', '0:a:0', '-vn', '-ac', str(ch), '-af', 'aresample=48000:filter_size=64:cutoff=0.97', '-f', 'f32le', '-']
    r = run(args, 'קריאת סאונד ' + os.path.basename(path), timeout=600)
    a = np.frombuffer(r.stdout, '<f4').astype(np.float64).reshape(-1, ch)
    a = np.nan_to_num(a, nan=0.0, posinf=0.0, neginf=0.0)
    return np.repeat(a, 2, axis=1) if ch == 1 else a.copy()


def write_wav(path, a, bits=24):
    ffmpeg(['-f', 'f32le', '-ar', str(SR), '-ac', '2', '-i', '-', '-c:a', f'pcm_s{bits}le', path], 'כתיבת ' + os.path.basename(path), input=np.clip(a, -1, 1).astype('<f4').tobytes())


# ---------- מדידות ----------

KB1, KA1 = [1.53512485958697, -2.69169618940638, 1.19839281085285], [1.0, -1.69065929318241, 0.73248077421585]
KB2, KA2 = [1.0, -2.0, 1.0], [1.0, -1.99004745483398, 0.99007225036621]


def kweight(x):
    return signal.lfilter(KB2, KA2, signal.lfilter(KB1, KA1, x, axis=0), axis=0)


def db(p, floor=-120.0):
    return np.maximum(floor, 10 * np.log10(np.maximum(p, 1e-30)))


def block_power(x, win=0.4, hop=0.1, weighted=False):
    """עוצמה (K-weighted) בחלונות: סכום הערוצים"""
    k = x if weighted else kweight(x)
    e = (k ** 2).sum(1)
    n, h = int(win * SR), int(hop * SR)
    if len(e) < n:
        return np.array([e.mean()]) if len(e) else np.array([0.0])
    c = np.concatenate([[0.0], np.cumsum(e)])
    i = np.arange(0, len(e) - n + 1, h)
    return (c[i + n] - c[i]) / n


def lufs(x):
    """עוצמה משולבת לפי BS.1770-4 (שערי -70 ו--10)"""
    if not len(x):
        return -120.0
    p = block_power(x)
    L = -0.691 + db(p)
    p = p[L > -70]
    if not len(p):
        return -120.0
    thr = -0.691 + db(p.mean()) - 10
    p2 = p[-0.691 + db(p) > thr]
    return float(-0.691 + db((p2 if len(p2) else p).mean()))


def short_term(x, win=3.0, hop=0.5):
    return -0.691 + db(block_power(x, win, hop))


def true_peak(x):
    """שיא אמת ב-dBTP (דגימת יתר פי 4)"""
    if not len(x):
        return -120.0
    m = 1e-9
    step = SR * 20
    for i in range(0, len(x), step):
        seg = x[max(0, i - 200):i + step + 200]
        m = max(m, float(np.abs(signal.resample_poly(seg, 4, 1, axis=0)).max()))
    return 20 * math.log10(m)


def frame_rms(x, hop=HOP):
    """RMS לכל 10ms (ממוצע הערוצים)"""
    n = len(x) // hop
    if n == 0:
        return np.zeros(0)
    return np.sqrt((x[:n * hop] ** 2).mean(1).reshape(n, hop).mean(1))


def rms_db(x):
    return float(db((x ** 2).mean())) if len(x) else -120.0


# ---------- דיבור ----------

def speech_mask(x, total_frames, merge=0.30, min_len=0.06):
    """מסכת דיבור ב-10ms לפי אנרגיה ביחס לעוצמת הדיבור עצמה"""
    r = 20 * np.log10(np.maximum(frame_rms(x), 1e-9))
    m = np.zeros(total_frames, bool)
    if not len(r) or r.max() < -60:
        return m
    top = np.quantile(r[r > -60], 0.9) if (r > -60).any() else r.max()
    v = r > max(-52.0, top - 26)
    v = v[:total_frames]
    m[:len(v)] = v
    return clean_mask(m, merge, min_len)


def clean_mask(m, merge, min_len):
    m = m.copy()
    d = np.diff(np.concatenate([[0], m.astype(np.int8), [0]]))
    on, off = np.where(d == 1)[0], np.where(d == -1)[0]
    for a, b in zip(on, off):
        if (b - a) * 0.01 < min_len:
            m[a:b] = False
    d = np.diff(np.concatenate([[0], m.astype(np.int8), [0]]))
    on, off = np.where(d == 1)[0], np.where(d == -1)[0]
    for b, a2 in zip(off[:-1], on[1:]):
        if (a2 - b) * 0.01 < merge:
            m[b:a2] = True
    return m


def runs(m):
    d = np.diff(np.concatenate([[0], m.astype(np.int8), [0]]))
    return list(zip(np.where(d == 1)[0], np.where(d == -1)[0]))


def dilate(m, before, after):
    out = m.copy()
    b, a = int(round(before * 100)), int(round(after * 100))
    for s, e in runs(m):
        out[max(0, s - b):e + a] = True
    return out


def up(env, n):
    """עקומה ב-10ms ← לכל דגימה (אינטרפולציה לינארית)"""
    x = np.arange(len(env)) * HOP + HOP / 2
    return np.interp(np.arange(n), x, env)


# ---------- הרכבת סטמים ----------

def fade(x, fin, fout):
    a, b = min(len(x), int(fin * SR)), min(len(x), int(fout * SR))
    x = x.copy()
    if a > 1:
        x[:a] *= (0.5 - 0.5 * np.cos(np.pi * (np.arange(a) + 0.5) / a))[:, None]
    if b > 1:
        x[-b:] *= (0.5 + 0.5 * np.cos(np.pi * (np.arange(b) + 0.5) / b))[:, None]
    return x


def place(buf, x, at):
    i = int(round(at * SR))
    s = max(0, -i)
    i = max(0, i)
    n = min(len(x) - s, len(buf) - i)
    if n > 0:
        buf[i:i + n] += x[s:s + n]


def build_voice(edl, media, n, issues):
    """סטם הקריינות + בדיקות חיתוך: כל קצה פנימי חייב לשבת בשקט, ושום מילה לא נחתכת"""
    v = edl['voice']
    buf = np.zeros((n, 2))
    info = {'words': [], 'source': None, 'end': 0.0}
    if not v:
        return buf, info
    m = media[v['src']]
    au = m['probe']['audio']
    if not au:
        raise EngineError('בקובץ הקריינות אין סאונד')
    src = load(m['path'], channels=au['channels'])
    L = len(src) / SR
    pieces = []
    for a, b, at in voice_map(v):
        b = L if b is None else b
        if b > L + 0.08:
            issues.warn('voice_piece_past_source', f'קטע קריינות מבקש עד {b:.2f} שנ׳ אבל הקובץ באורך {L:.2f}', at=at, level='voice')
        b = min(b, L)
        if b > a:
            pieces.append((a, b, at))
    g = 10 ** (v['gainDb'] / 20)
    for a, b, at in pieces:
        x = src[int(round(a * SR)):int(round(b * SR))] * g
        place(buf, fade(x, 0.012 if a > 0.02 else 0.004, 0.012 if b < L - 0.02 else 0.004), at)
        info['end'] = max(info['end'], at + (b - a))
    # קצוות: 20ms לכל צד
    for a, b, at in pieces:
        for edge, when, side in ((a, at, 'תחילת'), (b, at + b - a, 'סוף')):
            if 0.03 < edge < L - 0.03:
                i = int(round(edge * SR))
                lv = rms_db(src[max(0, i - int(0.02 * SR)):i + int(0.02 * SR)] * g)
                if lv > -50:
                    issues.fail('voice_cut_not_silent', f'הקריינות נחתכה באמצע צליל ({side} קטע, {lv:.0f} dB; מותר רק מתחת ל-{VO_CUT_FLOOR_DB:.0f})', at=when, level='voice')
                elif lv > VO_CUT_FLOOR_DB + 5:
                    issues.warn('voice_cut_level', f'חיתוך הקריינות לא בשקט מלא ({side} קטע, {lv:.0f} dB)', at=when, level='voice')
    order = sorted(pieces, key=lambda p: p[2])
    for (a, b, at), (_, _, at2) in zip(order, order[1:]):
        if at + (b - a) > at2 + 0.02:
            issues.fail('voice_overlap', f'שני קטעי קריינות חופפים ({at + b - a:.2f} מול {at2:.2f} שנ׳)', at=at2, level='voice')
    if pieces and info['end'] > n / SR + 0.02:
        issues.fail('voice_past_end', f'הקריינות נגמרת ב-{info["end"]:.2f} שנ׳ אחרי סוף הסרט ({n / SR:.2f})', at=n / SR)
    # קובץ שמתחיל או נגמר באמצע צליל
    head, tail = rms_db(src[:int(0.012 * SR)]), rms_db(src[-int(0.012 * SR):])
    body = rms_db(src)
    if pieces and min(p[0] for p in pieces) <= 0.03 and head > body - 6 and head > -40:
        issues.warn('voice_abrupt_start', 'הקריינות מתחילה בבת אחת (ייתכן שהתחלת המילה הראשונה חסרה)', at=min(p[2] for p in pieces), level='voice')
    if pieces and max(p[1] for p in pieces) >= L - 0.03 and tail > body - 6 and tail > -40:
        issues.warn('voice_abrupt_end', 'הקריינות נגמרת בבת אחת (ייתכן שסוף המילה האחרונה חסר)', at=info['end'], level='voice')
    info['words'] = resolve_words(v, buf)
    for w in info['words']:
        if w['cut']:
            issues.fail('word_cut', f'המילה "{w["text"]}" נחתכת או חסרה בקטעי הקריינות', at=max(0.0, w['start']), level='voice')
    return buf, info


def resolve_words(v, buf):
    """
    זמני המילים על הטיימליין. החוזה לא קובע אם הם לפי המקור או לפי הטיימליין, אז בוחרים לפי הסאונד עצמו:
    הפירוש שבו המילים יושבות על אנרגיה.
    """
    src = words_to_timeline(v)
    if not src:
        return []
    tl = [{'text': w['text'], 'start': w['start'], 'end': w['end'], 'cut': False} for w in v['words']]
    if all(abs(a['start'] - b['start']) < 0.02 and not a['cut'] for a, b in zip(src, tl)):
        return tl
    r = frame_rms(buf) ** 2
    if not len(r) or r.max() <= 0:
        return src

    def score(ws):
        m = np.zeros(len(r), bool)
        for w in ws:
            if w['start'] >= 0:
                m[int(w['start'] * 100):int(w['end'] * 100) + 1] = True
        if not m.any() or m.all():
            return -1e9
        return float(db(r[m].mean()) - db(r[~m].mean() + 1e-12)) + 10.0 * m.sum() / max(1, sum((w['end'] - w['start']) * 100 for w in ws))

    return tl if score(tl) > score(src) + 0.5 else src


def build_clip_audio(edl, clips, windows, media, n, fps, voice_lufs, issues):
    """סאונד של קליפים: אווירה (עוצמה מוחלטת או עקומה) ודיאלוג (מיושר לעוצמת הקריינות)"""
    amb, dia = np.zeros((n, 2)), np.zeros((n, 2))
    used = {'ambience': False, 'dialogue': False}
    by = {w['i']: w for w in windows}
    target = voice_lufs if voice_lufs > -60 else -18.0
    for c in clips:
        role = c['audio']['role']
        if role == 'mute':
            continue
        au = media[c['src']]['probe'].get('audio')
        if not au:
            if role == 'dialogue':
                issues.fail('dialogue_silent', f'שוט {c["shotNumber"]} אמור להכיל דיאלוג אבל אין בו סאונד', at=c['f0'] / fps, shot=c['shotNumber'], level='shot')
            continue
        win_in, win_out = by.get(c['i']), by.get(c['i'] + 1)
        f0 = min(c['f0'], win_in['w0']) if win_in else c['f0']
        f1 = max(c['f1'], win_out['w1']) if win_out else c['f1']
        off = 0.0 if c['avSync'] else max(0.0, c['video']['pts'][0] - c['video']['start'])
        t0 = c['inSec'] + off + (f0 - c['f0']) / fps
        lead = max(0.0, -t0)
        x = load(media[c['src']]['path'], max(0.0, t0), (f1 - f0) / fps - lead + 0.02, au['channels'])
        want = int(round(((f1 - f0) / fps - lead) * SR))
        x = x[:want]
        if not len(x):
            continue
        if role == 'dialogue':
            L = lufs(x)
            if L < -55:
                issues.fail('dialogue_silent', f'שוט {c["shotNumber"]} אמור להכיל דיאלוג אבל הסאונד שלו שקט', at=c['f0'] / fps, shot=c['shotNumber'], level='shot')
                continue
            gain = target - L + (0.0 if abs(c['audio']['gainDb'] + 16) < 1e-6 else c['audio']['gainDb'])
            x = x * 10 ** (clamp(gain, -30, 24) / 20)
            fi = fo = 0.015
        else:
            env = c['audio']['env']
            if env:
                t = (np.arange(len(x)) / SR) + (f0 - c['f0']) / fps + lead
                curve = np.interp(t, [p[0] for p in env], [p[1] for p in env])
                x = x * (10 ** (curve / 20))[:, None]
            else:
                x = x * 10 ** (c['audio']['gainDb'] / 20)
            fi = fo = 0.06
        if win_in:
            fi = max(fi, (win_in['w1'] - win_in['w0']) / fps)
        if win_out:
            fo = max(fo, (win_out['w1'] - win_out['w0']) / fps)
        place(dia if role == 'dialogue' else amb, fade(x, min(fi, len(x) / SR / 2), min(fo, len(x) / SR / 2)), f0 / fps + lead)
        used[role] = True
    return amb, dia, used


def loop_to(x, n, issues, what):
    """מאריך מוזיקה קצרה בלולאה עם קרוספייד (ומדווח)"""
    if len(x) >= n:
        return x[:n]
    xf = min(int(1.5 * SR), len(x) // 3)
    if xf < 100:
        raise EngineError('קובץ המוזיקה קצר מדי')
    issues.warn('music_loop', f'{what} קצרה מהסרט ({len(x) / SR:.1f} מתוך {n / SR:.1f} שנ׳) ומנוגנת בלולאה', level='music')
    t = np.linspace(0, np.pi / 2, xf)[:, None]
    out = x.copy()
    while len(out) < n:
        out = np.concatenate([out[:-xf], out[-xf:] * np.cos(t) + x[:xf] * np.sin(t), x[xf:]])
    return out[:n]


def music_segment(path, channels, start, n, issues, what='המוזיקה'):
    x = load(path, channels=channels)
    need = n + SR // 10
    s = int(round(start * SR))
    if s + need > len(x):
        if len(x) >= need:
            ns = max(0, len(x) - need)
            if s - ns > SR // 2:
                issues.warn('music_start_moved', f'{what}: נקודת ההתחלה הוזזה מ-{start:.1f} ל-{ns / SR:.1f} שנ׳ כדי להגיע עד סוף הסרט', level='music')
            s = ns
        else:
            s = min(s, max(0, len(x) - SR * 8)) if len(x) > SR * 8 else 0
            s = 0 if len(x) - s < len(x) * 0.6 else s
    return loop_to(x[s:], n, issues, what)


def duck_curve(mask, duck, frames_n):
    """עקומת עוצמה ב-dB לכל 10ms: 0 בזמן דיבור, +duck כשאין; יורדת לפני המילה הראשונה ועולה לאט אחרי האחרונה"""
    m = dilate(clean_mask(mask, 0.60, 0.05), 0.20, 0.30)
    g = np.where(m, 0.0, float(duck))
    if len(g) < 3:
        return g
    fast, slow = uniform_filter1d(g, 13, mode='nearest'), uniform_filter1d(g, 61, mode='nearest')
    # ירידה מהירה (130ms) לקראת דיבור, עלייה איטית (600ms) אחריו: תמיד הנמוך מהשניים
    out = np.minimum(fast, slow)
    return uniform_filter1d(out, 9, mode='nearest')


def seg_power(kx, mask):
    """עוצמה ממוצעת (K-weighted) על פריימים של 10ms במסכה"""
    n = min(len(kx) // HOP, len(mask))
    if n == 0 or not mask[:n].any():
        return 0.0
    e = (kx[:n * HOP] ** 2).sum(1).reshape(n, HOP).mean(1)
    return float(e[mask[:n]].mean())


def speech_level(x, mask):
    p = seg_power(kweight(x), mask)
    return -0.691 + float(db(p)) if p > 0 else -120.0


def voice_peak(x, mask):
    """שיא טיפוסי של הקול: אחוזון 95 של שיאי 20ms בזמן דיבור"""
    hop = HOP * 2
    n = min(len(x) // hop, len(mask) // 2)
    if n == 0:
        return -3.0
    pk = np.abs(x[:n * hop]).max(1).reshape(n, hop).max(1)
    m = mask[:n * 2].reshape(n, 2).any(1)
    pk = pk[m] if m.any() else pk
    return 20 * math.log10(max(1e-5, float(np.quantile(pk, 0.95))))


def trim_silence(x, floor=-60.0):
    """(בלי שקט בקצוות, כמה דגימות נחתכו מההתחלה)"""
    r = 20 * np.log10(np.maximum(frame_rms(x), 1e-9))
    idx = np.where(r > max(floor, r.max() - 50))[0] if len(r) else []
    if not len(idx):
        return x, 0
    return x[idx[0] * HOP:(idx[-1] + 1) * HOP], idx[0] * HOP


def build_sfx(edl, media, n, peak_ref, lufs_ref, issues):
    buf = np.zeros((n, 2))
    placed = []
    for s in edl['sfx']:
        m = media.get(s['src'])
        if not m or not m['probe'].get('audio'):
            issues.warn('sfx_missing', f'אפקט "{s["label"] or s["role"]}" חסר או בלי סאונד', at=s['atSec'])
            continue
        x = load(m['path'], channels=m['probe']['audio']['channels'])
        body, _ = trim_silence(x)
        pk = float(np.abs(body).max()) if len(body) else 0.0
        if pk < 1e-4:
            issues.warn('sfx_silent', f'אפקט "{s["label"] or s["role"]}" שקט', at=s['atSec'])
            continue
        rel = s['gainDb'] if s['gainDb'] is not None else SFX_ROLES[s['role']]
        if s['role'] == 'bed':
            gain = lufs_ref + rel - lufs(x)
        else:
            gain = peak_ref + rel - 20 * math.log10(pk)
        x = x * 10 ** (clamp(gain, -70, 40) / 20)
        room = n / SR - s['atSec']
        if room <= 0.02:
            issues.warn('sfx_past_end', f'אפקט "{s["label"] or s["role"]}" מתוזמן אחרי סוף הסרט', at=s['atSec'])
            continue
        cut = len(x) / SR > room
        x = x[:int(room * SR)]
        place(buf, fade(x, 0.003, 0.25 if cut or s['role'] == 'bed' else 0.01), s['atSec'])
        placed.append({'role': s['role'], 'at': s['atSec'], 'peakDb': round(peak_ref + rel, 1) if s['role'] != 'bed' else None, 'label': s['label']})
    return buf, placed


# ---------- ליטוש ----------

def limiter_gain(x, ceil_db, look=0.005, release=0.090):
    """
    עקומת הנחתה (לכל דגימה) שמחזיקה את שיא האמת מתחת לתקרה: הצצה קדימה, שחרור איטי, בלי עיוות של גל בודד.
    """
    c = 10 ** (ceil_db / 20)
    B = 32
    n = len(x)
    nb = n // B + 1
    pad = np.zeros((nb * B, 2))
    pad[:n] = x
    os4 = np.zeros((nb * B, ))
    step = SR * 20
    for i in range(0, nb * B, step):
        a = max(0, i - 256)
        seg = signal.resample_poly(pad[a:i + step + 256], 4, 1, axis=0)
        m = np.abs(seg).max(1)
        m = m[:len(m) // 4 * 4].reshape(-1, 4).max(1)
        k = min(step, nb * B - i)
        os4[i:i + k] = np.maximum(m[i - a:i - a + k], np.abs(pad[i:i + k]).max(1))
    pk = os4.reshape(nb, B).max(1)
    need = np.minimum(1.0, c / np.maximum(pk, 1e-9))
    if need.min() >= 1.0:
        return np.ones(n)
    L = max(1, int(look * SR / B))
    att = minimum_filter1d(need, 2 * L + 1, mode='nearest')
    coef = 1 - math.exp(-B / (release * SR))
    env = np.empty(nb)
    g = 1.0
    for i in range(nb):  # שחרור: עולה לאט, יורד מיד
        t = att[i]
        g = t if t < g else g + (t - g) * coef
        env[i] = g
    ker = np.hanning(L + 2)[1:-1]
    sm = np.convolve(np.pad(env, (L // 2, L - 1 - L // 2), mode='edge'), ker / ker.sum(), mode='valid') if L > 1 else env
    sm = np.minimum(sm, minimum_filter1d(need, 3, mode='nearest'))
    return np.interp(np.arange(n), np.arange(nb) * B + B / 2, sm)


def fade_curve(n, sec):
    """פייד-אאוט חלק עד אפס בדגימה האחרונה (cos²), מונוטוני"""
    g = np.ones(n)
    k = min(n, int(round(sec * SR)))
    if k > 1:
        g[-k:] = np.cos(np.pi / 2 * (np.arange(1, k + 1) / k)) ** 2
    return g


def master(stems, fades, target, ceil_db):
    """
    stems: שם ← (n,2). fades: שם ← עקומה. מחזיר (סטמים מלוטשים, מיקס, מידע). הגבר קבוע + לימיטר, ואחריהם הפייד.
    """
    total = sum(stems.values())
    mixed = sum(s * fades[k][:, None] for k, s in stems.items())
    L0 = lufs(mixed)
    if L0 < -65:
        return {k: s * fades[k][:, None] for k, s in stems.items()}, mixed, {'lufs': L0, 'truePeak': true_peak(mixed), 'gainDb': 0.0, 'reductionDb': 0.0, 'silent': True}
    g = 10 ** (clamp(target - L0, -30, 40) / 20)
    best = None
    for _ in range(9):
        gr = limiter_gain(total * g, ceil_db)
        curve = gr * g
        out = mixed * curve[:, None]
        L = lufs(out)
        tp = true_peak(out)
        if tp > ceil_db + 0.02:  # שארית קטנה של האינטרפולציה
            k = 10 ** ((ceil_db - tp) / 20)
            curve, out = curve * k, out * k
            L, tp = L + 20 * math.log10(k), ceil_db
        best = (curve, out, L, tp, gr)
        if abs(L - target) < 0.04:
            break
        red = -20 * math.log10(max(1e-6, float(np.quantile(gr, 0.01))))
        if L < target and red > 9:
            break  # לא דוחסים עוד: העוצמה תדווח כחריגה במקום לנפח
        g *= 10 ** ((target - L) / 20)
    curve, out, L, tp, gr = best
    active = gr[gr < 0.999]
    return ({k: s * (fades[k] * curve)[:, None] for k, s in stems.items()}, out,
            {'lufs': L, 'truePeak': tp, 'gainDb': round(20 * math.log10(max(1e-9, g)), 2), 'reductionDb': round(-20 * math.log10(float(gr.min())), 2), 'limitedPct': round(100.0 * len(active) / max(1, len(gr)), 2), 'silent': False})


def mix(edl, clips, windows, media, N, fps, issues, want_candidates=False):
    """
    כל הסאונד של הסרט. מחזיר dict: stems (לפני ליטוש), fades, info; הליטוש עצמו ב-finish() כדי לכוון את התקרה לפי הקידוד.
    """
    n = int(round(N / fps * SR))
    tf = n // HOP + 1
    voice, vinfo = build_voice(edl, media, n, issues)
    vmask = speech_mask(voice, tf) if edl['voice'] else np.zeros(tf, bool)
    vl = speech_level(voice, vmask) if vmask.any() else -120.0
    if edl['voice'] and vl < -60:
        issues.fail('voice_silent', 'בקובץ הקריינות אין דיבור נשמע', level='voice')
    amb, dia, used = build_clip_audio(edl, clips, windows, media, n, fps, vl, issues)
    talk = voice + dia
    tmask = speech_mask(talk, tf) if (edl['voice'] or used['dialogue']) else np.zeros(tf, bool)
    tl = speech_level(talk, tmask) if tmask.any() else -120.0
    stems = {}
    if edl['voice']:
        stems['voice'] = voice
    if used['dialogue']:
        stems['dialogue'] = dia
    if used['ambience']:
        stems['ambience'] = amb
    cands = []
    ref_l = tl if tl > -60 else -16.0
    if edl['music']:
        m = edl['music']

        def bed(path, channels, start, what):
            x = music_segment(path, channels, start, n, issues, what)
            x = fade(x, m['fadeInSec'], 0.0)
            if tl > -60:
                kx = kweight(x)
                p = seg_power(kx, tmask)
                lm = -0.691 + float(db(p)) if p > 0 else lufs(x)
                g = tl - m['underVoiceDb'] - lm
                curve = duck_curve(tmask, m['duckDb'], tf)
            else:
                # בלי דיבור: המוזיקה היא הסרט
                g, curve = -18.0 - lufs(x), np.zeros(tf)
            return x * (10 ** ((clamp(g, -60, 40) + up(curve, n)) / 20))[:, None]

        mm = media[m['src']]
        if not mm['probe'].get('audio'):
            raise EngineError('בקובץ המוזיקה אין סאונד')
        stems['music'] = bed(mm['path'], mm['probe']['audio']['channels'], m['startSec'], 'המוזיקה')
        if want_candidates:
            for k, c in enumerate(m['candidates']):
                cm = media.get(c['src'])
                if cm and cm['probe'].get('audio'):
                    cands.append((c['label'] or f'{k + 1}', bed(cm['path'], cm['probe']['audio']['channels'], 0.0, f'מועמדת {c["label"] or k + 1}')))
    if edl['sfx']:
        pr = voice_peak(talk, tmask) if tl > -60 else (voice_peak(stems['music'], np.ones(tf, bool)) if 'music' in stems else -4.0)
        sfx, placed = build_sfx(edl, media, n, pr, ref_l, issues)
        if placed:
            stems['sfx'] = sfx
        vinfo['sfx'] = placed
    for k in list(stems):
        if len(stems[k]) != n:
            z = np.zeros((n, 2))
            z[:min(n, len(stems[k]))] = stems[k][:n]
            stems[k] = z
    # פייד סופי על המיקס; דיבור שנמשך לתוך הפייד לא נבלע
    sec = max(MUSIC_FADE_OUT_SEC, edl['music']['fadeOutSec']) if edl['music'] else MUSIC_FADE_OUT_SEC
    sec = min(sec, n / SR * 0.5)
    fades = {k: fade_curve(n, sec) for k in stems}
    talk_end = max([b * 0.01 for _, b in runs(tmask)] or [0.0])
    if talk_end > n / SR - sec + 0.05:
        short = clamp(n / SR - talk_end - 0.02, 0.12, sec)
        for k in ('voice', 'dialogue'):
            if k in fades:
                fades[k] = fade_curve(n, short)
        issues.warn('voice_in_fade', f'הדיבור נמשך לתוך הפייד הסופי (עד {talk_end:.2f} מתוך {n / SR:.2f} שנ׳); הפייד חל רק על המוזיקה והאפקטים', at=talk_end)
    if not stems:
        stems['silence'] = np.zeros((n, 2))
        fades['silence'] = np.ones(n)
    return {'n': n, 'stems': stems, 'fades': fades, 'cands': cands, 'mask': tmask, 'talkLufs': tl, 'words': vinfo.get('words', []), 'sfx': vinfo.get('sfx', []), 'fadeSec': sec, 'talkEnd': talk_end}


def finish(mx, loud, aac_path, bitrate='320k', tries=4):
    """ליטוש + קידוד AAC, ומדידה של הקובץ המקודד: אם שיא האמת שלו חורג, מורידים את התקרה ומקודדים שוב"""
    want = loud['peakDb']
    ceil = want - 0.5
    for _ in range(tries):
        stems, out, info = master(mx['stems'], mx['fades'], loud['lufs'], ceil)
        ffmpeg(['-f', 'f32le', '-ar', str(SR), '-ac', '2', '-i', '-', '-c:a', 'aac', '-b:a', bitrate, '-movflags', '+faststart', aac_path], 'קידוד AAC', input=out.astype('<f4').tobytes())
        dec = load(aac_path)
        tp = true_peak(dec)
        info['aacTruePeak'] = round(tp, 2)
        info['aacLufs'] = round(lufs(dec), 2)
        info['ceilDb'] = round(ceil, 2)
        if tp <= want - 0.02 or info.get('silent'):
            break
        ceil -= (tp - want) + 0.12
    return stems, out, info
