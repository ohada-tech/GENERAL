# -*- coding: utf-8 -*-
"""
שלב proxy: לכל שוט קוראים גרסה קטנה של הקטע שבשימוש (לפני גרעין וגרייד) ומודדים: צבע, תנועה, קפיאה, רעידה, קפיצות, ובטיחות לאינטרפולציה.
התוצאה נשמרת לפי תוכן הקובץ והקטע, והבדיקות והתאמת הצבע נשענות עליה.
"""
import os

import cv2
import numpy as np

from .color import ycc_stats
from .common import digest
from .frames import Reader, choose_fps_mode

SHORT = 180          # הצלע הקצרה של התמונה הקטנה
VERSION = 4


def small_size(w, h):
    k = SHORT / min(w, h)
    return max(2, int(round(w * k / 2)) * 2), max(2, int(round(h * k / 2)) * 2)


def analyze_range(path, sha, video, n0, n1, cache, want_flow):
    """
    n0..n1 (כולל): פריימי המקור. מחזיר dict: frames uint8 [n,h,w,3], n0, mad (הפרש ממוצע בין פריימים), luma, flow [(p95, שבר לא עקבי)].
    """
    key = digest({'v': VERSION, 'sha': sha, 'n0': n0, 'n1': n1, 'flow': bool(want_flow)})
    f = os.path.join(cache, 'proxy', key + '.npz')
    if os.path.isfile(f):
        try:
            with np.load(f) as z:
                return {k: z[k] for k in z.files}
        except (OSError, ValueError, EOFError):
            pass
    size = small_size(int(round(video['w'] * video.get('sar', 1.0))), video['h'])
    rd = Reader(path, video, n0, size=size, threads=2)
    frames = []
    try:
        for _ in range(n1 - n0 + 1):
            fr = rd.read()
            if fr is None:
                break
            frames.append(np.clip(fr * 255 + 0.5, 0, 255).astype(np.uint8))
    finally:
        rd.close()
    if not frames:
        frames = [np.zeros((size[1], size[0], 3), np.uint8)]
    arr = np.stack(frames)
    gray = np.stack([cv2.GaussianBlur(cv2.cvtColor(x, cv2.COLOR_RGB2GRAY), (0, 0), 0.8) for x in arr]).astype(np.float32)
    mad = np.concatenate([[0.0], np.abs(gray[1:] - gray[:-1]).mean((1, 2))]) if len(gray) > 1 else np.zeros(1)
    flow = []
    if want_flow and len(arr) > 2:
        dis = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_FAST)
        h, w = gray.shape[1:]
        grid = np.dstack(np.meshgrid(np.arange(w, dtype=np.float32), np.arange(h, dtype=np.float32)))
        idx = np.unique(np.linspace(0, len(arr) - 2, min(24, len(arr) - 1)).round().astype(int))
        for i in idx:
            a, b = gray[i].astype(np.uint8), gray[i + 1].astype(np.uint8)
            ab, ba = dis.calc(a, b, None), dis.calc(b, a, None)
            p = grid + ab
            back = cv2.remap(ba, p[..., 0], p[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
            e = np.linalg.norm(ab + back, axis=2)
            mag = np.linalg.norm(ab, axis=2)
            flow.append((float(np.quantile(mag, 0.95)), float((e > 0.6 + 0.15 * mag).mean())))
    out = {'frames': arr, 'n0': np.int64(n0), 'mad': np.asarray(mad, np.float32), 'luma': gray.mean((1, 2)).astype(np.float32),
           'flow': np.asarray(flow, np.float32).reshape(-1, 2)}
    os.makedirs(os.path.dirname(f), exist_ok=True)
    tmp = f'{f}.{os.getpid()}.tmp.npz'
    np.savez_compressed(tmp, **out)
    try:
        os.replace(tmp, f)
    except OSError:
        pass
    return out


def color_stats(an, i0, i1, step=None):
    """סטטיסטיקת YCbCr של הקטע (אינדקסים בתוך frames)"""
    fr = an['frames'][max(0, i0):max(i0 + 1, i1 + 1)]
    if step is None:
        step = max(1, len(fr) // 24)
    return ycc_stats(fr[::step].astype(np.float32) / 255.0)


def fps_mode(an):
    w = an['frames'].shape[2]
    return choose_fps_mode([(float(a), float(b)) for a, b in an['flow']], w)


def dead_runs(gray, fps, win=0.25, thr=0.6, min_sec=0.5):
    """
    קטעים מתים: ההפרש מול הפריים שלפני רבע שנייה קטן מהסף לאורך min_sec. gray: [n,h,w] float32 ברוחב ~320.
    מחזיר [(פריים התחלה, פריים סוף, הפרש ממוצע)].
    """
    n = len(gray)
    d = max(1, int(round(win * fps)))
    if n <= d:
        return []
    diff = np.abs(gray[d:] - gray[:-d]).mean((1, 2))
    runs, i = [], 0
    while i < len(diff):
        if diff[i] < thr:
            j = i
            while j < len(diff) and diff[j] < thr:
                j += 1
            length = (j - i) + d  # מהפריים הראשון שהושווה ועד האחרון
            if length / fps >= min_sec:
                runs.append((i, i + length - 1, float(diff[i:j].mean())))
            i = j
        else:
            i += 1
    return runs


def global_shift(gray_a, gray_b, win=None):
    (dx, dy), resp = cv2.phaseCorrelate(gray_a, gray_b, win)
    return dx, dy, resp


def shake(gray, fps, width):
    """
    רעידה: הרכיב המהיר (מעל 3Hz) של ההזזה הגלובלית, RMS בפיקסלים לרוחב 1080. None כשאין מספיק פריימים או אין מרקם לעקוב אחריו.
    """
    n = len(gray)
    if n < int(0.8 * fps):
        return None
    h, w = gray.shape[1:]
    win = cv2.createHanningWindow((w, h), cv2.CV_32F)
    d, q = [], []
    for i in range(n - 1):
        dx, dy, r = global_shift(gray[i], gray[i + 1], win)
        d.append((dx, dy))
        q.append(r)
    if np.median(q) < 0.15:
        return None
    path = np.cumsum(np.asarray(d, np.float64), axis=0)
    m = max(3, int(round(fps / 3.0)) | 1)
    pad = np.pad(path, ((m // 2, m // 2), (0, 0)), mode='edge')
    ker = np.hanning(m + 2)[1:-1]
    ker /= ker.sum()
    smooth = np.stack([np.convolve(pad[:, k], ker, mode='valid') for k in range(2)], 1)
    hi = (path - smooth)[m // 2: -(m // 2) or None]
    if len(hi) < 5:
        return None
    return float(np.sqrt((hi ** 2).sum(1).mean()) * 1080.0 / w)


# ---------- דמיון בין שוטים ----------

def phash(gray):
    g = cv2.resize(gray, (32, 32), interpolation=cv2.INTER_AREA).astype(np.float32)
    d = cv2.dct(g)[:9, :9].ravel()[1:65]
    return d > np.median(d)


def crops(g):
    h, w = g.shape[:2]
    out = [g]
    for k in (0.8, 0.64):
        ch, cw = int(h * k), int(w * k)
        out.append(g[(h - ch) // 2:(h - ch) // 2 + ch, (w - cw) // 2:(w - cw) // 2 + cw])
    return out


def shot_hashes(frames, idx):
    """לכל פריים לדוגמה: גיבוב מלא + קרופים, וגם מראה"""
    out = []
    for i in idx:
        g = cv2.cvtColor(frames[i], cv2.COLOR_RGB2GRAY)
        out.append([phash(c) for c in crops(g)] + [phash(g[:, ::-1])])
    return out


def hamming(a, b):
    return int(np.count_nonzero(a != b))


# בתמונה חלקה גם שני שוטים שונים מתואמים מאוד (0.97–0.99 נמדד בין גרדיאנטים שונים), ולכן רק כמעט-זהות נחשבת
SMOOTH_SAME = 0.995


def smooth_same(fa, fb, w=128):
    """0–1 לתמונות בלי פינות: מתאם אחרי טשטוש, ישיר ובזום 1.1–2 לשני הכיוונים (גם במראה). מתחת לסף = 0"""
    def prep(f):
        g = cv2.cvtColor(f, cv2.COLOR_RGB2GRAY)
        h = max(8, int(g.shape[0] * w / g.shape[1]))
        return cv2.GaussianBlur(cv2.resize(g, (w, h), interpolation=cv2.INTER_AREA), (0, 0), 1.0).astype(np.float32)
    a, b = prep(fa), prep(fb)
    if a.std() < 6 or b.std() < 6 or a.shape != b.shape:
        return 0.0
    best = 0.0
    for mirror in (False, True):
        bb = np.ascontiguousarray(b[:, ::-1]) if mirror else b
        best = max(best, float(np.corrcoef(a.ravel(), bb.ravel())[0, 1]))
        for big, small in ((a, bb), (bb, a)):
            for k in (1.1, 1.2, 1.25, 1.33, 1.5, 1.75, 2.0):
                t = cv2.resize(small, (int(round(small.shape[1] / k)), int(round(small.shape[0] / k))), interpolation=cv2.INTER_AREA)
                best = max(best, float(cv2.matchTemplate(big, t, cv2.TM_CCOEFF_NORMED).max()))
    return best if best >= SMOOTH_SAME else 0.0


def same_shot(frames_a, frames_b):
    """
    0–1: כמה שני שוטים הם אותו שוט (גם בזום/קרופ/מראה). התאמת ORB עם הומוגרפיה ואז מתאם פיקסלים אחרי יישור.
    """
    orb = cv2.ORB_create(900)
    bf = cv2.BFMatcher(cv2.NORM_HAMMING, crossCheck=True)
    best = 0.0
    for fa in frames_a:
        ga = cv2.cvtColor(fa, cv2.COLOR_RGB2GRAY)
        for fb in frames_b:
            for mirror in (False, True):
                gb = cv2.cvtColor(fb, cv2.COLOR_RGB2GRAY)
                if mirror:
                    gb = np.ascontiguousarray(gb[:, ::-1])
                ka, da = orb.detectAndCompute(ga, None)
                kb, db = orb.detectAndCompute(gb, None)
                if da is None or db is None or len(ka) < 20 or len(kb) < 20:
                    if not mirror:  # תמונה חלקה בלי פינות (שמיים, גרדיאנט): התאמת תבנית בכמה קני מידה
                        best = max(best, smooth_same(fa, fb))
                        if best > 0.97:
                            return best
                    continue
                m = bf.match(da, db)
                if len(m) < 20:
                    continue
                pa = np.float32([ka[x.queryIdx].pt for x in m])
                pb = np.float32([kb[x.trainIdx].pt for x in m])
                Hm, inl = cv2.estimateAffinePartial2D(pa, pb, method=cv2.RANSAC, ransacReprojThreshold=3.0)
                if Hm is None or inl is None or int(inl.sum()) < 18:
                    continue
                sc = float(np.hypot(Hm[0, 0], Hm[1, 0]))
                if not 0.4 < sc < 2.5:
                    continue
                h, w = gb.shape
                wa = cv2.warpAffine(ga, Hm, (w, h), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)
                mk = cv2.warpAffine(np.full(ga.shape, 255, np.uint8), Hm, (w, h), flags=cv2.INTER_NEAREST) > 0
                if mk.mean() < 0.25:
                    continue
                x, y = wa[mk].astype(np.float64), gb[mk].astype(np.float64)
                if x.std() < 4 or y.std() < 4:
                    continue
                best = max(best, float(np.corrcoef(x, y)[0, 1]))
                if best > 0.97:
                    return best
    return best
