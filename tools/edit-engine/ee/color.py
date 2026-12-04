# -*- coding: utf-8 -*-
"""צבע: התאמה לשוט ייחוס, גרייד עדין, וינייט, גרעין, והמרה מדויקת ל-yuv420p (פעם אחת, עם דית'ר) בלי פסי צבע."""
import cv2
import numpy as np

# BT.709
KR, KG, KB = 0.2126, 0.7152, 0.0722
LUMA = np.float32([KR, KG, KB])
RGB2YCC = np.float64([[KR, KG, KB],
                      [-KR / (2 * (1 - KB)), -KG / (2 * (1 - KB)), 0.5],
                      [0.5, -KG / (2 * (1 - KR)), -KB / (2 * (1 - KR))]])
YCC2RGB = np.linalg.inv(RGB2YCC)
# RGB 0–1 ← קודי 8 סיביות בטווח tv
TO_YUV = np.float32(np.hstack([RGB2YCC * np.float64([[219.0], [224.0], [224.0]]), np.float64([[16.0], [128.0], [128.0]])]))
# הגרעין בסרט שאושר היה σ=1.0 מתוך 255; ערך ברירת המחדל של ה-EDL (3) שווה לו
GRAIN_UNIT = 1.0 / 3.0


def ycc_stats(rgb):
    """(ממוצעים, סטיות) של Y,Cb,Cr לתמונות קטנות (float 0–1, כל צורה עם 3 ערוצים)"""
    x = np.asarray(rgb, np.float64).reshape(-1, 3) @ RGB2YCC.T
    return x.mean(0), x.std(0)


def match_matrix(src, ref, strength):
    """
    מטריצה 3x4 שמקרבת את הצבע של שוט לשוט הייחוס: בהירות וניגודיות ממוצעות + נקודת לבן (Cb/Cr).
    מוגבלת: התאמה עדינה, אף פעם לא צביעה מחדש של הסצנה.
    """
    (ms, ss), (mr, sr) = src, ref
    k = float(strength)
    gy = float(np.clip(sr[0] / max(ss[0], 1e-3), 0.85, 1.18)) ** k
    dy = float(np.clip(mr[0] - ms[0], -0.08, 0.08)) * k
    sc_s, sc_r = float(np.hypot(ss[1], ss[2])), float(np.hypot(sr[1], sr[2]))
    gc = float(np.clip(sc_r / max(sc_s, 1e-3), 0.85, 1.15)) ** k
    dc = np.clip(np.asarray(mr[1:]) - np.asarray(ms[1:]), -0.035, 0.035) * k
    scale = np.diag([gy, gc, gc])
    off = np.float64([ms[0] + dy - ms[0] * gy, ms[1] + dc[0] - ms[1] * gc, ms[2] + dc[1] - ms[2] * gc])
    A = YCC2RGB @ scale @ RGB2YCC
    b = YCC2RGB @ off
    return np.hstack([A, b[:, None]])


def saturation_matrix(s):
    L = np.outer(np.ones(3), [KR, KG, KB])
    return np.hstack([L + (np.eye(3) - L) * s, np.zeros((3, 1))])


def compose(second, first):
    """second(first(x)) למטריצות 3x4"""
    a = np.vstack([first, [0, 0, 0, 1]])
    b = np.vstack([second, [0, 0, 0, 1]])
    return (b @ a)[:3]


IDENTITY = np.hstack([np.eye(3), np.zeros((3, 1))])


def grade_params(grade):
    """גרייד גלובלי עדין: מטריצת רוויה + עקומת ניגודיות שלא חותכת קצוות + גמא"""
    if grade['preset'] == 'none':
        return {'sat': 1.0, 'curve': 0.0, 'gamma': 1.0}
    return {'sat': grade['saturation'], 'curve': 2.0 * (grade['contrast'] - 1.0), 'gamma': grade['gamma']}


def apply_grade(img, m, curve=0.0, gamma=1.0):
    """img float32 RGB 0–1 (חדש או באותו מערך)"""
    if m is not None:
        img = cv2.transform(img, np.float32(m))
    if abs(curve) > 1e-4 or abs(gamma - 1) > 1e-4:
        np.clip(img, 0.0, 1.0, out=img)
        if abs(gamma - 1) > 1e-4:
            img = cv2.pow(img, 1.0 / gamma)
        if abs(curve) > 1e-4:
            # x + a·x(1-x)(2x-1): שיפוע 1+a/2 באמצע, קצוות במקום
            img = img + curve * img * (1.0 - img) * (2.0 * img - 1.0)
    return img


def vignette_mask(w, h, amount):
    """הוינייט שנמדד על הסרט שאושר (שטוח עד 0.95 מהרדיוס, פינות ~0.4) בעוצמה 1; amount מקטין"""
    if amount <= 0:
        return None
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    r = np.sqrt(((xx - (w - 1) / 2) / (w / 2)) ** 2 + ((yy - (h - 1) / 2) / (h / 2)) ** 2)
    m = np.interp(r, [0, .95, 1.05, 1.15, 1.25, 1.35, 1.42], [1, 1, .95, .82, .645, .455, .37]).astype(np.float32)
    m = cv2.GaussianBlur(m, (0, 0), max(2.0, w / 60))
    return (1.0 - amount * (1.0 - m))[..., None]


class Noise:
    """שדות רעש מוכנים מראש: גרעין (σ לפי grain) ודית'ר משולש של ±1 קוד. דטרמיניסטי לפי מספר פריים"""

    def __init__(self, w, h, grain, seed=7):
        rng = np.random.default_rng(seed)
        self.w, self.h, self.sigma = w, h, float(grain) * GRAIN_UNIT
        self.pad = 64
        sh = (h + self.pad, w + self.pad)
        self.grain = []
        if self.sigma > 0:
            soft = max(0.35, 0.55 * w / 1080)
            for _ in range(5):
                g = rng.normal(0, 1, sh).astype(np.float32)
                if soft > 0.4:  # גרעין רך מעט, לא רעש פיקסלים
                    g = cv2.GaussianBlur(g, (0, 0), soft)
                    g /= g.std()
                self.grain.append(g)
        self.tpdf = [(rng.random(sh, dtype=np.float32) + rng.random(sh, dtype=np.float32) - 1.0) for _ in range(3)]

    def _pick(self, pool, f, salt):
        r = (f * 2654435761 + salt * 40503) & 0xFFFFFFFF
        g = pool[r % len(pool)]
        y, x = (r >> 8) % self.pad, (r >> 16) % self.pad
        g = g[y:y + self.h, x:x + self.w]
        return g[:, ::-1] if (r >> 5) & 1 else g

    def apply_luma(self, yuv_y, f, amount):
        """מוסיף גרעין ללומה בקודי 8 סיביות; חלש יותר בשחור ובלבן מלאים"""
        if self.sigma <= 0 or amount <= 0:
            return yuv_y
        n = self._pick(self.grain, f, 1)
        t = (yuv_y - 16.0) / 219.0
        weight = np.clip(4.0 * t * (1.0 - t), 0.0, 1.0)
        return yuv_y + n * (self.sigma * amount) * (0.35 + 0.65 * weight)

    def dither(self, plane, f, salt, amount=1.0):
        n = self._pick(self.tpdf, f, salt)
        h, w = plane.shape[:2]
        return plane + n[:h, :w] * amount


KX = np.float32([0.25, 0.5, 0.25])
ONE = np.float32([1.0])


def to_yuv420(img, noise=None, f=0, grain=0.0, dither=0.0):
    """
    RGB float 0–1 ← בתים של yuv420p (bt709, tv, כרומה left): המרה אחת בדיוק מלא, גרעין בלומה, דית'ר ועיגול פעם אחת.
    """
    yuv = cv2.transform(img, TO_YUV)
    y, u, v = cv2.split(yuv)
    if noise is not None and grain > 0:
        y = noise.apply_luma(y, f, grain)
    c = cv2.merge((u, v))
    c = cv2.sepFilter2D(c, -1, KX, ONE, borderType=cv2.BORDER_REPLICATE)[:, ::2]
    c = (c[0::2] + c[1::2]) * 0.5
    if noise is not None and dither > 0:
        if grain <= 0 or noise.sigma < 0.5:
            y = noise.dither(y, f, 11, dither)
        c = np.dstack((noise.dither(c[..., 0], f, 12, dither), noise.dither(c[..., 1], f, 13, dither)))
    h, w = y.shape
    out = np.empty(h * w * 3 // 2, np.uint8)
    out[:h * w] = np.clip(y + 0.5, 16, 235).astype(np.uint8).ravel()
    cc = np.clip(c + 0.5, 16, 240).astype(np.uint8)
    q = h * w // 4
    out[h * w:h * w + q] = cc[..., 0].ravel()
    out[h * w + q:] = cc[..., 1].ravel()
    return out


def dark_tone(rgb_small):
    """הגוון הכהה של הסרט (לצל ולסטרוק של כתוביות): חציון 8% הפיקסלים הכהים, מוגבל בבהירות וברוויה"""
    x = np.asarray(rgb_small, np.float64).reshape(-1, 3)
    if not len(x):
        return [0.06, 0.06, 0.07]
    y = x @ np.float64([KR, KG, KB])
    sel = x[y <= np.quantile(y, 0.08)]
    c = np.median(sel, 0) if len(sel) else np.float64([0.06, 0.06, 0.07])
    yv = float(c @ np.float64([KR, KG, KB]))
    c = yv + (c - yv) * 0.8
    top = 0.16
    if yv > top:
        c = c * (top / yv)
    return [round(float(v), 4) for v in np.clip(c, 0.015, 0.24)]


def to_rgb8(img):
    return np.clip(np.asarray(img) * 255.0 + 0.5, 0, 255).astype(np.uint8)
