# -*- coding: utf-8 -*-
"""
זיהוי דיבור מקומי (faster-whisper) והשוואת מילים בעברית: נרמול (ניקוד, פיסוק, סופיות, מספרים במילים ובספרות, כתיב מלא/חסר)
ויישור ברמת המילה. אף פעם לא מוריד מודלים: רק מה שכבר במחשב.
"""
import os
import re
import sys

import numpy as np

from .common import log

MODELS = ('large-v3-turbo', 'mobiuslabsgmbh/faster-whisper-large-v3-turbo', 'large-v3', 'Systran/faster-whisper-large-v3', 'medium', 'small')
_model = None
_why = ''


def _cuda_dlls():
    """ספריות CUDA של torch, כדי ש-ctranslate2 ימצא אותן בווינדוס"""
    if os.name != 'nt':
        return
    for p in sys.path:
        d = os.path.join(p, 'torch', 'lib')
        if os.path.isdir(d):
            try:
                os.add_dll_directory(d)
                os.environ['PATH'] = d + os.pathsep + os.environ.get('PATH', '')
            except OSError:
                pass
            return


def get_model():
    """מודל טעון, או None (הסיבה ב-why)"""
    global _model, _why
    if _model is not None or _why:
        return _model
    os.environ.setdefault('HF_HUB_OFFLINE', '1')
    try:
        _cuda_dlls()
        from faster_whisper import WhisperModel
    except Exception as e:
        _why = f'faster_whisper לא זמין ({str(e)[:80]})'
        return None
    want = os.environ.get('EDIT_WHISPER', '')
    # תיקיית מודלים מקומית (במחשב הרינדור: C:\ap-edit\models) — עותק אמיתי, כי מטמון HF עם קישורים שבורים לא נטען
    mdir = os.environ.get('EDIT_MODELS') or os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), 'models')
    local = []
    if os.path.isdir(mdir):
        for d in sorted(os.listdir(mdir)):
            p = os.path.join(mdir, d)
            if d.startswith('whisper') and os.path.isfile(os.path.join(p, 'model.bin')):
                local.append(p)
        local.sort(key=lambda p: 'turbo' not in p)
    errs = []
    for dev, ct in (('cuda', 'float16'), ('cpu', 'int8')):
        for name in ([want] if want else []) + local + list(MODELS):
            try:
                _model = WhisperModel(name, device=dev, compute_type=ct, local_files_only=True)
                log(f'whisper: {name} ({dev})')
                return _model
            except Exception as e:
                errs.append(f'{name}/{dev}: {str(e)[:60]}')
    _why = 'אין מודל תמלול מקומי'
    log('whisper:', ' | '.join(errs[:4]))
    return None


def why():
    return _why


def transcribe(x48, language='he'):
    """(n,2) 48kHz ← [{'text','start','end','p'}] או None כשאין מודל"""
    m = get_model()
    if m is None:
        return None
    from scipy import signal
    mono = signal.resample_poly(x48.mean(1), 1, 3).astype(np.float32)
    pk = float(np.abs(mono).max()) if len(mono) else 0
    if pk < 1e-4:
        return []
    if pk < 0.25:
        mono = mono * (0.25 / pk)
    segs, _ = m.transcribe(mono, language=language or None, word_timestamps=True, beam_size=5, condition_on_previous_text=False, vad_filter=False, temperature=[0.0, 0.2, 0.4])
    out = []
    for s in segs:
        for w in s.words or []:
            t = w.word.strip()
            if t:
                out.append({'text': t, 'start': float(w.start), 'end': float(w.end), 'p': float(w.probability)})
    return out


# ---------- נרמול ----------

FINALS = str.maketrans('ךםןףץ', 'כמנפצ')
MARKS = re.compile('[֑-ׇ]')
UNITS = {'אפס': 0, 'אחת': 1, 'אחד': 1, 'שתיים': 2, 'שניים': 2, 'שתי': 2, 'שני': 2, 'שלוש': 3, 'שלושה': 3, 'שלושת': 3, 'ארבע': 4, 'ארבעה': 4, 'חמש': 5, 'חמישה': 5, 'שש': 6, 'שישה': 6, 'שבע': 7, 'שבעה': 7, 'שמונה': 8, 'תשע': 9, 'תשעה': 9, 'עשר': 10, 'עשרה': 10}
TENS = {'עשרים': 20, 'שלושים': 30, 'ארבעים': 40, 'חמישים': 50, 'שישים': 60, 'שבעים': 70, 'שמונים': 80, 'תשעים': 90}
BIG = {'מאה': 100, 'מאתיים': 200, 'מאות': 100, 'אלף': 1000, 'אלפיים': 2000, 'אלפים': 1000}
EN_UNITS = {w: i for i, w in enumerate('zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split())}
EN_TENS = {w: (i + 2) * 10 for i, w in enumerate('twenty thirty forty fifty sixty seventy eighty ninety'.split())}


def norm(w):
    """מילה ← צורת השוואה: בלי ניקוד ופיסוק, סופיות, אותיות קטנות"""
    w = MARKS.sub('', w or '').lower()
    w = re.sub(r'["\'׳״’‘“”`.,!?;:()\[\]{}…<>*‎‏⁦-⁩]', '', w)
    w = w.replace('₪', 'שקל').replace('%', 'אחוז').replace('&', 'and')
    return w.translate(FINALS).strip('-–—־ ')


N_UNITS, N_TENS, N_BIG = ({norm(k): v for k, v in d.items()} for d in (UNITS, TENS, BIG))


def skeleton(w):
    """כתיב מלא/חסר: בלי ו/י באמצע, ובלי א/ה/ע אילמות בסוף"""
    s = norm(w)
    if len(s) <= 2 or not re.search('[א-ת]', s):
        return s
    core = s[0] + re.sub('[ויא]', '', s[1:])
    return re.sub('[הא]$', '', core) or s


def _numbers(words):
    """רצף מילות מספר ← ספרה אחת: ['עשרים','וארבע'] ← ['24']. מחזיר [(טקסט מנורמל, אינדקס מקור)]"""
    out, i = [], 0
    while i < len(words):
        j, total, cur, hit = i, 0, 0, False
        while j < len(words):
            n = norm(words[j])
            base = n
            if base.startswith('ו') and len(base) > 2 and j > i:
                base = base[1:]
            if base in N_UNITS:
                cur += N_UNITS[base]
            elif base in N_TENS:
                cur += N_TENS[base]
            elif base in N_BIG:
                b = N_BIG[base]
                cur = (cur or 1) * b if base in (norm('מאות'), norm('אלפים')) else cur + b
                if b >= 1000:
                    total, cur = total + cur, 0
            elif base in EN_UNITS:
                cur += EN_UNITS[base]
            elif base in EN_TENS:
                cur += EN_TENS[base]
            elif base in ('hundred', 'thousand'):
                cur = (cur or 1) * (100 if base == 'hundred' else 1000)
            else:
                break
            hit = True
            j += 1
        if hit and (j - i > 1 or total + cur > 2):
            out.append((str(total + cur), i))
            i = j
            continue
        out.append((norm(words[i]), i))
        i += 1
    return out


def tokens(words):
    """רשימת מילים גולמיות ← [(מנורמל, אינדקס)] בלי ריקים; מקף מפצל, ספרות עם פסיק/נקודה מתאחדות"""
    raw, src = [], []
    for k, w in enumerate(words):
        for part in re.split(r'[\s\-–—־/]+', w):
            p = re.sub(r'(?<=\d)[,.](?=\d{3}\b)', '', part)
            if norm(p):
                raw.append(p)
                src.append(k)
    return [(t, src[i]) for t, i in _numbers(raw) if t]


def lev(a, b):
    if a == b:
        return 0
    if not a or not b:
        return len(a) + len(b)
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[-1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def similar(a, b):
    """0–1: דמיון בין שתי מילים מנורמלות, סלחני לכתיב"""
    if a == b:
        return 1.0
    if a.isdigit() != b.isdigit():
        return 0.0
    if a.isdigit():
        return 0.0
    sa, sb = skeleton(a), skeleton(b)
    if sa == sb and sa:
        return 0.97
    n = max(len(a), len(b))
    s = 1 - lev(a, b) / n
    s2 = 1 - lev(sa, sb) / max(1, len(sa), len(sb))
    return max(s, s2 * 0.95)


def align(expected, heard):
    """
    יישור ברמת המילה. expected/heard: רשימות מילים גולמיות.
    מחזיר {'score': 0–1, 'missing': [אינדקסים ב-expected], 'extra': [...], 'pairs': [(i,j,דמיון)]}
    """
    A, B = tokens(expected), tokens(heard)
    n, m = len(A), len(B)
    if n == 0:
        return {'score': 1.0 if m == 0 else 0.0, 'missing': [], 'extra': [b[1] for b in B], 'pairs': []}
    D = np.zeros((n + 1, m + 1))
    D[:, 0] = np.arange(n + 1)
    D[0, :] = np.arange(m + 1) * 0.8
    sim = np.zeros((n, m))
    for i in range(n):
        for j in range(m):
            sim[i, j] = similar(A[i][0], B[j][0])
    glue = {}
    for i in range(n):
        for j in range(m):
            # שתי מילים שנשמעו כאחת, או אחת שנשמעה כשתיים
            if j + 1 < m:
                s = similar(A[i][0], B[j][0] + B[j + 1][0])
                if s > 0.85:
                    glue[(i, j, 1, 2)] = s
            if i + 1 < n:
                s = similar(A[i][0] + A[i + 1][0], B[j][0])
                if s > 0.85:
                    glue[(i, j, 2, 1)] = s
    move = {}
    for i in range(n + 1):
        for j in range(m + 1):
            if i == 0 and j == 0:
                continue
            best = (1e9, None)
            if i:
                best = min(best, (D[i - 1, j] + 1, ('del', 1, 0)), key=lambda t: t[0])
            if j:
                best = min(best, (D[i, j - 1] + 0.8, ('ins', 0, 1)), key=lambda t: t[0])
            if i and j:
                s = sim[i - 1, j - 1]
                cost = 1 - s if s >= 0.5 else 1.35
                best = min(best, (D[i - 1, j - 1] + cost, ('sub', 1, 1)), key=lambda t: t[0])
            if i and j > 1 and (i - 1, j - 2, 1, 2) in glue:
                best = min(best, (D[i - 1, j - 2] + 1 - glue[(i - 1, j - 2, 1, 2)], ('glue', 1, 2)), key=lambda t: t[0])
            if i > 1 and j and (i - 2, j - 1, 2, 1) in glue:
                best = min(best, (D[i - 2, j - 1] + 1 - glue[(i - 2, j - 1, 2, 1)], ('glue', 2, 1)), key=lambda t: t[0])
            D[i, j] = best[0]
            move[(i, j)] = best[1]
    i, j = n, m
    missing, extra, pairs, got = [], [], [], 0.0
    while i or j:
        kind, di, dj = move[(i, j)]
        if kind == 'del':
            missing.append(A[i - 1][1])
        elif kind == 'ins':
            extra.append(B[j - 1][1])
        elif kind == 'sub':
            s = sim[i - 1, j - 1]
            if s >= 0.5:
                got += s if s < 0.8 else 1.0
                pairs.append((A[i - 1][1], B[j - 1][1], float(s)))
            else:
                missing.append(A[i - 1][1])
                extra.append(B[j - 1][1])
        else:
            got += di
            for a in range(di):
                pairs.append((A[i - di + a][1], B[j - dj][1], 0.95))
        i, j = i - di, j - dj
    pairs.reverse()
    pen = max(0, len(extra) - len(missing)) * 0.5
    return {'score': float(max(0.0, min(1.0, (got - pen) / n))), 'missing': sorted(set(missing)), 'extra': sorted(set(extra)), 'pairs': pairs}
