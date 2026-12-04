# -*- coding: utf-8 -*-
"""
המעברים של ה-EDL. A = השוט היוצא, B = הנכנס (float32 RGB 0–1), p = התקדמות 0–1 בחלון המעבר.
dissolve / smooth / slide: שני השוטים רצים באמת יחד (אף פעם לא פריים קפוא). השאר: בכל רגע שוט אחד, והחילוף באמצע מוסתר בתנועה, בצבע או באור.
"""
import math

import cv2
import numpy as np

from .common import ease_io, smoothstep

REFLECT = cv2.BORDER_REFLECT_101


def mix(a, b, t):
    if t <= 0:
        return a
    if t >= 1:
        return b
    return cv2.addWeighted(a, 1.0 - t, b, t, 0.0)


def box_blur(img, lx=0.0, ly=0.0):
    """טשטוש תנועה לינארי (צמצם פתוח חצי פריים): פעמיים בחצי אורך = נפילה רכה בלי שוליים של קופסה"""
    for length, axis in ((lx, 0), (ly, 1)):
        n = int(round(abs(length)))
        if n < 2:
            continue
        h = max(2, n // 2 + 1)
        k = (h, 1) if axis == 0 else (1, h)
        img = cv2.blur(cv2.blur(img, k, borderType=REFLECT), k, borderType=REFLECT)
    return img


def scale_about(img, s, cx=0.5, cy=0.5, interp=cv2.INTER_CUBIC):
    if abs(s - 1) < 1e-4:
        return img
    h, w = img.shape[:2]
    ox, oy = cx * (w - 1), cy * (h - 1)
    M = np.float32([[1 / s, 0, ox - ox / s], [0, 1 / s, oy - oy / s]])
    return cv2.warpAffine(img, M, (w, h), flags=interp | cv2.WARP_INVERSE_MAP, borderMode=REFLECT)


def radial_blur(img, amount, n=7):
    """טשטוש זום: ממוצע של כמה קני מידה; amount = ההפרש היחסי בין הקצוות"""
    if amount < 0.004:
        return img
    acc = np.zeros_like(img)
    for i in range(n):
        acc += scale_about(img, 1 + amount * (i / (n - 1) - 0.5), interp=cv2.INTER_LINEAR)
    return acc / n


def shift(img, dx=0.0, dy=0.0):
    """הזזה תת-פיקסלית עם שיקוף בקצוות (לשוט שזז הצידה בוויפ)"""
    h, w = img.shape[:2]
    # שיקוף חוזר עד כל מרחק: ממפים את הקואורדינטות בעצמנו
    xs = np.arange(w, dtype=np.float32) - dx
    ys = np.arange(h, dtype=np.float32) - dy

    def fold(c, n):
        period = 2.0 * (n - 1)
        c = np.mod(c, period)
        return np.where(c > n - 1, period - c, c).astype(np.float32)

    mx = np.repeat(fold(xs, w)[None, :], h, 0) if dx else np.repeat(np.arange(w, dtype=np.float32)[None, :], h, 0)
    my = np.repeat(fold(ys, h)[:, None], w, 1) if dy else np.repeat(np.arange(h, dtype=np.float32)[:, None], w, 1)
    return cv2.remap(img, mx, my, cv2.INTER_LINEAR, borderMode=REFLECT)


# ---------- שני השוטים יחד ----------

def t_dissolve(A, B, p, c):
    return mix(A, B, smoothstep(p))


def t_smooth(A, B, p, c):
    """דיזולב עם דחיפה קטנה: היוצא מתקרב ומתרכך, הנכנס מתייצב (הנוסחה מהסרט שאושר)"""
    e = smoothstep(p)
    k = c['w'] / 1080.0
    a = scale_about(A, 1 + 0.06 * e)
    b = scale_about(B, 1.06 - 0.06 * e)
    sa, sb = 3 * e * k, 3 * (1 - e) * k
    if sa >= 0.5:
        a = cv2.GaussianBlur(a, (0, 0), sa)
    if sb >= 0.5:
        b = cv2.GaussianBlur(b, (0, 0), sb)
    return mix(a, b, e)


def _push(A, B, p, c, axis):
    n = c['h'] if axis else c['w']
    e = ease_io(p, 3)
    dp = 1.0 / max(2, c['frames'])
    v = (ease_io(min(1, p + dp / 2), 3) - ease_io(max(0, p - dp / 2), 3)) * n
    off = e * n
    i = int(math.floor(off))
    fr = off - i
    cat = np.concatenate([A, B], axis=0 if axis else 1)
    if axis:
        win = cat[i:i + n + 1] if i + n + 1 <= 2 * n else np.concatenate([cat[i:], cat[-1:]], 0)
        out = win[:n] if fr < 1e-3 else cv2.addWeighted(win[:n], 1 - fr, win[1:n + 1], fr, 0)
        return box_blur(out, 0, v * 0.5)
    win = cat[:, i:i + n + 1] if i + n + 1 <= 2 * n else np.concatenate([cat[:, i:], cat[:, -1:]], 1)
    out = np.ascontiguousarray(win[:, :n]) if fr < 1e-3 else cv2.addWeighted(np.ascontiguousarray(win[:, :n]), 1 - fr, np.ascontiguousarray(win[:, 1:n + 1]), fr, 0)
    return box_blur(out, v * 0.5, 0)


def t_slideleft(A, B, p, c):
    return _push(A, B, p, c, 0)


def t_slideup(A, B, p, c):
    return _push(A, B, p, c, 1)


# ---------- שוט אחד בכל רגע ----------

def _half(p):
    """(יוצא?, התקדמות 0–1 בתוך החצי)"""
    return (True, min(1.0, p * 2)) if p < 0.5 else (False, min(1.0, p * 2 - 1))


def t_fade(A, B, p, c, color):
    out, q = _half(p)
    img = A if out else B
    k = smoothstep(1 - q) if out else smoothstep(q)
    return img * k + np.float32(color) * (1 - k)


def t_fadeblack(A, B, p, c):
    return t_fade(A, B, p, c, (0.0, 0.0, 0.0))


def t_fadewhite(A, B, p, c):
    return t_fade(A, B, p, c, (0.985, 0.98, 0.97))


def t_zoom(A, B, p, c):
    """זום דרך החיתוך: היוצא דוחף פנימה 12% בהאצה, הנכנס מתייצב מאותו זום; טשטוש זום סביב החיתוך"""
    out, q = _half(p)
    img = A if out else B
    e = q ** 2 if out else (1 - q) ** 2
    v = q if out else 1 - q
    s = 1 + 0.12 * e
    img = scale_about(img, s, interp=cv2.INTER_LANCZOS4)
    amt = 0.10 * max(0.0, v - 0.45) / 0.55
    return radial_blur(img, amt)


def t_whip(A, B, p, c):
    """וויפ: שני השוטים נעים לאותו כיוון (שמאלה) עם טשטוש תנועה חזק באמצע"""
    w = c['w']
    out, q = _half(p)
    img = A if out else B
    travel = 0.85 * w
    dq = 2.0 / max(2, c['frames'])
    if out:
        off, v = travel * q ** 4, travel * 4 * q ** 3 * dq
        img = shift(img, -off)
    else:
        off, v = travel * (1 - q) ** 4, travel * 4 * (1 - q) ** 3 * dq
        img = shift(img, off)
    return box_blur(img, min(v * 0.9, 0.42 * w), 0)


def t_split(A, B, p, c):
    """מסך מפוצל: שני חצאים נעים לכיוונים הפוכים ומביאים את השוט הבא (הנוסחה מהסרט שאושר)"""
    w, h = c['w'], c['h']
    half = h // 2
    n = max(2.0, c['frames'] / 2)
    out, q = _half(p)
    img = A if out else B
    if out:
        e, v = q ** 3, 3 * q * q * w / n
        s = int(round(e * w))
        top, bot = np.roll(img[:half], -s, 1), np.roll(img[half:], s, 1)
    else:
        e, v = 1 - (1 - q) ** 3, 3 * (1 - q) ** 2 * w / n
        s = int(round((1 - e) * w))
        top, bot = np.roll(img[:half], s, 1), np.roll(img[half:], -s, 1)
    return np.vstack([box_blur(np.ascontiguousarray(top), v * 0.6), box_blur(np.ascontiguousarray(bot), v * 0.6)])


def _bloom(img, gain, tint):
    """זוהר רך מהאזורים הבהירים (screen): לא מלבין פריים שלם"""
    h, w = img.shape[:2]
    k = max(1, int(round(min(h, w) / 270)))
    small = cv2.resize(img, (w // k, h // k), interpolation=cv2.INTER_AREA)
    lum = cv2.cvtColor(small, cv2.COLOR_RGB2GRAY)
    ref = float(np.quantile(lum, 0.75))
    weight = np.clip((lum - ref * 0.7) / max(0.08, 1.0 - ref * 0.7), 0, 1)[..., None]
    g = small * weight
    s = small.shape[1]
    glow = 0.55 * cv2.GaussianBlur(g, (0, 0), s * 0.035) + 0.75 * cv2.GaussianBlur(g, (0, 0), s * 0.11) + 0.5 * cv2.GaussianBlur(g, (0, 0), s * 0.24)
    glow = cv2.resize(glow, (w, h), interpolation=cv2.INTER_CUBIC) * np.float32(tint)
    return np.clip(glow * gain, 0, 0.96)


def t_flash(A, B, p, c):
    """הבזק רך: גלואו שעולה ויורד סביב החיתוך. אף פעם לא פריים לבן ולא קפיצת בהירות חדה"""
    out, q = _half(p)
    img = A if out else B
    x = q if out else 1 - q
    e = math.sin(math.pi / 2 * x) ** 2
    glow = _bloom(img, 1.5 * e, (1.0, 0.97, 0.92))
    lifted = 1 - (1 - np.clip(img, 0, 1)) * (1 - glow)
    veil = 0.16 * e
    out_img = lifted * (1 - veil) + veil
    # תקרה: ממוצע הפריים לא עולה על 0.8 ולא גדל ביותר מ-0.33 מהשוט עצמו
    m0, m1 = float(img.mean()), float(out_img.mean())
    cap = min(0.8, m0 + 0.33)
    if m1 > cap:
        out_img = img + (out_img - img) * max(0.0, (cap - m0) / max(1e-4, m1 - m0))
    return out_img


def _panel_alpha(w, h, xa, xb, soft_a, soft_b, skew):
    """כיסוי של פאנל אלכסוני בין xa ל-xb (בפיקסלים, לפני ההטיה), עם קצה רך לפי המהירות"""
    yy = (np.arange(h, dtype=np.float32) - h / 2)[:, None]
    x = np.arange(w, dtype=np.float32)[None, :] + skew * yy
    a = np.clip((x - xa) / max(1.5, soft_a) + 0.5, 0, 1)
    b = np.clip((xb - x) / max(1.5, soft_b) + 0.5, 0, 1)
    return (a * b)[..., None]


def t_wipe(A, B, p, c):
    """וייפ בצבע המותג: פאנל דק מוביל ופאנל מלא אחריו, בהטיה, מכסים את הפריים בדיוק בחיתוך"""
    w, h = c['w'], c['h']
    img = A if p < 0.5 else B
    skew = math.tan(math.radians(14))
    reach = skew * h / 2
    span = w + 2 * reach
    L, R = -reach - 4, w + reach + 4
    brand = np.float32(c['brand'])
    light = brand + (1 - brand) * 0.38
    dp = 1.0 / max(2, c['frames'])

    def edge(t0, t1):
        # קצה שנע מימין לשמאל בין t0 ל-t1
        e = ease_io((p - t0) / (t1 - t0), 2.6)
        v = (ease_io((p + dp / 2 - t0) / (t1 - t0), 2.6) - ease_io((p - dp / 2 - t0) / (t1 - t0), 2.6)) * (R - L)
        return R - (R - L) * e, abs(v) * 0.6

    def blend(dst, alpha, color):
        return dst * (1 - alpha) + color * alpha

    out = img
    # מוביל: פס דק בגוון בהיר, לפני הפאנל המלא ואחריו
    lead, vl = edge(0.0, 0.40)
    main_in, vm = edge(0.05, 0.45)
    main_out, vo = edge(0.55, 0.95)
    tail, vt = edge(0.60, 1.0)
    if p < 0.5:
        out = blend(out, _panel_alpha(w, h, lead, R + span, vl, 2, skew), light)
        out = blend(out, _panel_alpha(w, h, main_in, R + span, vm, 2, skew), brand)
    else:
        out = blend(out, _panel_alpha(w, h, L - span, tail, 2, vt, skew), light)
        out = blend(out, _panel_alpha(w, h, L - span, main_out, 2, vo, skew), brand)
    return out


TABLE = {
    'dissolve': t_dissolve, 'smooth': t_smooth, 'slideleft': t_slideleft, 'slideup': t_slideup, 'fadeblack': t_fadeblack, 'fadewhite': t_fadewhite,
    'zoom': t_zoom, 'whip': t_whip, 'wipe': t_wipe, 'flash': t_flash, 'split': t_split,
}


def render(kind, A, B, p, w, h, n_frames, brand):
    out = TABLE[kind](A, B, p, {'w': w, 'h': h, 'frames': n_frames, 'brand': brand})
    return np.ascontiguousarray(out, dtype=np.float32)
