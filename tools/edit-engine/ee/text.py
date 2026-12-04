# -*- coding: utf-8 -*-
"""
טקסט על המסך: כתוביות צרובות, כרטיסי טקסט ושורות כרטיס הסיום. סידור עברית דרך bidi.py, ציור אות-אות ברזולוציה פי 4
(כולל קרנינג מהפונט), יישור לפי הדיו, עד שתי שורות. המנוע לא משנה מילים: מה שלא נכנס מדווח ולא נחתך.
"""
import functools
import glob
import os
import re

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

from . import bidi
from .common import WIN, clamp

SS = 4
WEIGHTS = {'regular': 'Regular', 'semibold': 'SemiBold', 'bold': 'Bold', 'extrabold': 'ExtraBold'}
WEIGHT_FALLBACK = {'ExtraBold': ['ExtraBold', 'Black', 'Bold'], 'Bold': ['Bold', 'ExtraBold', 'SemiBold'], 'SemiBold': ['SemiBold', 'Bold', 'Medium'], 'Regular': ['Regular', 'Medium', 'Light']}
FAMILY_FALLBACK = ['Assistant', 'Heebo', 'Rubik', 'Noto Sans Hebrew', 'Open Sans']
SAFE_SIDE = 0.07     # שוליים לכל צד: כתובית לא חורגת מ-86% מהרוחב
LINE_STEP = 0.88     # צעד שורה ביחס לגודל (צמוד, בלי מגע)
MAX_LINES = 2
MIN_SHRINK = 0.8
NIKUD = re.compile('[\u0591-\u05bd\u05bf\u05c1\u05c2\u05c4\u05c5\u05c7]')


# ---------- פונטים ----------

def font_dirs():
    here = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'fonts')
    d = [os.environ.get('EDIT_FONTS', ''), here]
    if WIN:
        d += [os.path.join(os.environ.get('LOCALAPPDATA', ''), 'Microsoft', 'Windows', 'Fonts'), os.path.join(os.environ.get('WINDIR', r'C:\Windows'), 'Fonts')]
    else:
        d += ['/usr/share/fonts', os.path.expanduser('~/.fonts'), '/Library/Fonts', os.path.expanduser('~/Library/Fonts')]
    return [x for x in d if x and os.path.isdir(x)]


@functools.lru_cache(maxsize=64)
def find_font(family, weight='bold'):
    """(נתיב, האם זה הפונט שהתבקש). מחפש משפחה-משקל.ttf ואז את משפחות הגיבוי"""
    want = WEIGHTS.get(weight, 'Bold')
    fam = re.sub(r'[\s_-]+', '', family or '').lower()
    fams = [fam] + [re.sub(r'[\s_-]+', '', f).lower() for f in FAMILY_FALLBACK]
    files = {}
    for d in font_dirs():
        for f in glob.glob(os.path.join(d, '**', '*.[to]tf'), recursive=True):
            files.setdefault(re.sub(r'[\s_]+', '', os.path.basename(f)).lower(), f)
    for k, fm in enumerate(fams):
        if not fm:
            continue
        for w in WEIGHT_FALLBACK[want]:
            for ext in ('.ttf', '.otf'):
                p = files.get(f'{fm}-{w.lower()}{ext}')
                if p:
                    return p, k == 0 and w == want
    for nm in ('arialbd.ttf', 'arial.ttf', 'dejavusans-bold.ttf'):
        if nm in files:
            return files[nm], False
    return None, False


@functools.lru_cache(maxsize=16)
def _kern_table(path):
    """זוגות קרנינג מ-GPOS (Pillow בלי raqm לא קורא אותם): {(glyph,glyph): יחידות}, cmap, upem"""
    try:
        from fontTools.ttLib import TTFont
        f = TTFont(path, lazy=True)
        cmap, upem = f.getBestCmap(), f['head'].unitsPerEm
        pairs, classes = {}, []
        if 'GPOS' in f:
            gpos = f['GPOS'].table
            want = set()
            for fr in gpos.FeatureList.FeatureRecord:
                if fr.FeatureTag == 'kern':
                    want.update(fr.Feature.LookupListIndex)
            for li in sorted(want):
                lk = gpos.LookupList.Lookup[li]
                for st in lk.SubTable:
                    if st.LookupType == 9:
                        st = st.ExtSubTable
                    if st.LookupType != 2:
                        continue
                    cov = list(st.Coverage.glyphs)
                    if st.Format == 1:
                        for g1, ps in zip(cov, st.PairSet):
                            for r in ps.PairValueRecord:
                                v = getattr(r.Value1, 'XAdvance', 0) if r.Value1 else 0
                                if v:
                                    pairs.setdefault((g1, r.SecondGlyph), v)
                    elif st.Format == 2:
                        c1, c2 = dict(st.ClassDef1.classDefs), dict(st.ClassDef2.classDefs)
                        mat = {}
                        for i, r1 in enumerate(st.Class1Record):
                            for j, r2 in enumerate(r1.Class2Record):
                                v = getattr(r2.Value1, 'XAdvance', 0) if r2.Value1 else 0
                                if v:
                                    mat[(i, j)] = v
                        if mat:
                            classes.append((set(cov), c1, c2, mat))
        f.close()
        return cmap, upem, pairs, classes
    except Exception:  # פונט בלי טבלאות או fontTools חסר: בלי קרנינג
        return {}, 1000, {}, []


class Face:
    """פונט בגודל px (בפיקסלים של הפריים), עם מדידות ברזולוציה פי SS"""

    def __init__(self, path, px):
        self.path, self.px = path, float(px)
        self.size = max(4, int(round(px * SS)))
        self.font = ImageFont.truetype(path, self.size, layout_engine=ImageFont.Layout.BASIC)
        self.cmap, self.upem, self.pairs, self.classes = _kern_table(path)
        self._adv = {}

    def adv(self, ch):
        if ch not in self._adv:
            self._adv[ch] = float(self.font.getlength(ch))
        return self._adv[ch]

    def kern(self, a, b):
        """קרנינג בין שתי אותיות בסדר התצוגה (פיקסלים ב-SS)"""
        if not self.cmap:
            return 0.0
        g1, g2 = self.cmap.get(ord(a)), self.cmap.get(ord(b))
        if not g1 or not g2:
            return 0.0
        v = self.pairs.get((g1, g2))
        if v is None:
            v = 0
            for cov, c1, c2, mat in self.classes:
                if g1 in cov:
                    v = mat.get((c1.get(g1, 0), c2.get(g2, 0)), 0)
                    if v:
                        break
        return v * self.size / self.upem

    def has(self, ch):
        return not self.cmap or ord(ch) in self.cmap or ch.isspace()


@functools.lru_cache(maxsize=256)
def face(path, px100):
    return Face(path, px100 / 100.0)


def get_face(path, px):
    return face(path, int(round(px * 100)))


# ---------- שורה ----------

class Line:
    """שורה מסודרת לתצוגה: גליפים עם מיקום, ומסכה לכל מילה (לאנימציה)"""

    def __init__(self, text, fc, base=None):
        self.text, self.face = text, fc
        vis = bidi.visual(text, base)
        x, prev, gl = 0.0, None, []
        word_of = {}
        w = 0
        for i, ch in enumerate(text):
            if ch.isspace():
                w += 1
            word_of[i] = w
        for ch, i in vis:
            if prev is not None:
                x += fc.kern(prev, ch)
            gl.append((ch, x, word_of[i]))
            x += fc.adv(ch)
            prev = ch
        self.glyphs, self.width = gl, x
        self.words = sorted({g[2] for g in gl if not g[0].isspace()})

    def mask(self, word=None, stroke=0, pad=None):
        """מסכת דיו ב-SS: (מערך uint8, x0, y0) כאשר (0,0) = תחילת השורה על קו הבסיס"""
        f = self.face
        pad = pad if pad is not None else int(f.size * 0.4) + stroke
        W, H = int(self.width) + 2 * pad + 2, int(f.size * 1.6) + 2 * pad
        base_y = pad + int(f.size * 1.1)
        im = Image.new('L', (W, H), 0)
        d = ImageDraw.Draw(im)
        for ch, x, w in self.glyphs:
            if ch.isspace() or (word is not None and w != word):
                continue
            d.text((pad + x, base_y), ch, fill=255, font=f.font, anchor='ls', stroke_width=stroke, stroke_fill=255)
        return np.asarray(im), -pad, -base_y

    def ink(self):
        """תיבת הדיו בפיקסלים של הפריים ביחס לתחילת השורה ולקו הבסיס: (x0, y0, x1, y1)"""
        m, ox, oy = self.mask()
        ys, xs = np.where(m > 40)
        if not len(xs):
            return (0.0, 0.0, 0.0, 0.0)
        return ((xs.min() + ox) / SS, (ys.min() + oy) / SS, (xs.max() + 1 + ox) / SS, (ys.max() + 1 + oy) / SS)


def clean(text):
    """תצוגה בלי ניקוד ובלי תווי בקרה (המילים עצמן לא משתנות)"""
    t = NIKUD.sub('', text or '')
    t = re.sub(r'[\u200b\u200c\u200d\ufeff]', '', t)
    return re.sub(r'[ \t\r\f\v]+', ' ', t).strip()


def split_balanced(words, measure, max_w):
    """חלוקה לשתי שורות מאוזנות; מעדיפה שורה ראשונה לא קצרה ולא משאירה מילת יחס לבד בסוף שורה"""
    best = None
    for i in range(1, len(words)):
        a, b = ' '.join(words[:i]), ' '.join(words[i:])
        wa, wb = measure(a), measure(b)
        over = max(0.0, max(wa, wb) - max_w)
        orphan = 0.12 * max_w if len(words) > 3 and (i == 1 or i == len(words) - 1) and min(wa, wb) < 0.3 * max(wa, wb) else 0
        cost = over * 1000 + abs(wa - wb) + orphan
        if best is None or cost < best[0]:
            best = (cost, [a, b])
    return best[1] if best else [' '.join(words)]


class Block:
    """
    בלוק טקסט מוכן: שורות, גודל סופי, תיבות דיו. align: 'center' (כתובית, כרטיס סיום) או 'right' (כרטיסי טקסט).
    status: ok / two_lines / shrunk / overflow.
    """

    def __init__(self, text, font_path, px, max_w, align='center', max_lines=MAX_LINES, base=None, prefer_one=False):
        text = clean(text)
        self.align, self.px, self.status = align, float(px), 'ok'
        para = [p.strip() for p in text.split('\n') if p.strip()]
        fc = get_face(font_path, px)

        def measure(t, f=fc):
            ln = Line(t, f, base)
            x0, _, x1, _ = ln.ink()
            return x1 - x0

        if len(para) > 1:
            lines = para
        else:
            t = para[0] if para else ''
            words = t.split()
            if measure(t) <= max_w or len(words) < 2 or max_lines < 2:
                lines = [t]
            else:
                lines = split_balanced(words, measure, max_w)
        widest = max([measure(x) for x in lines] or [0.0])
        if widest > max_w and len(para) <= 1 and max_lines >= 2 and len(lines) == 1 and len(lines[0].split()) > 1:
            lines = split_balanced(lines[0].split(), measure, max_w)
            widest = max(measure(x) for x in lines)
        if widest > max_w:
            k = max_w / widest
            self.status = 'shrunk' if k >= MIN_SHRINK else 'overflow'
            self.px = px * max(k * 0.995, 0.35)
        elif len(lines) > 1 and len(para) <= 1:
            self.status = 'two_lines'
        if len(lines) > max_lines:
            self.status = 'overflow'
        self.face = get_face(font_path, self.px)
        self.lines = [Line(x, self.face, base) for x in lines]
        self.missing = sorted({c for x in lines for c in x if not c.isspace() and bidi.bclass(c) not in ('BN', 'NSM', 'LRI', 'RLI', 'FSI', 'PDI') and ord(c) not in (0x200E, 0x200F) and not self.face.has(c)})
        self._place()

    def _place(self):
        """מיקום כל שורה: קו בסיס בצעדים של 0.88, ויישור לפי הדיו"""
        step = self.px * LINE_STEP
        inks = [ln.ink() for ln in self.lines]
        # בשורות שהדיו שלהן כמעט נוגע (אות יורדת מול אות גבוהה) מרחיבים מעט
        ys = [0.0]
        for a, b in zip(inks, inks[1:]):
            gap = (ys[-1] + step + b[1]) - (ys[-1] + a[3])
            need = 0.10 * self.px
            ys.append(ys[-1] + step + max(0.0, need - gap))
        self.pos = []
        for ln, ink, y in zip(self.lines, inks, ys):
            w = ink[2] - ink[0]
            x = -ink[0] - w / 2 if self.align == 'center' else -ink[2]
            self.pos.append((x, y))
        x0 = min(p[0] + k[0] for p, k in zip(self.pos, inks))
        x1 = max(p[0] + k[2] for p, k in zip(self.pos, inks))
        y0 = min(p[1] + k[1] for p, k in zip(self.pos, inks))
        y1 = max(p[1] + k[3] for p, k in zip(self.pos, inks))
        self.inkbox = (x0, y0, x1, y1)
        self.inks = [(p[0] + k[0], p[1] + k[1], p[0] + k[2], p[1] + k[3]) for p, k in zip(self.pos, inks)]

    def cap_box(self):
        """הגובה האופטי: מגובה האותיות של השורה הראשונה עד קו הבסיס של האחרונה (בלי אותיות יורדות) — למרכוז יציב"""
        ref = Line('אבהם', self.face).ink()
        return self.pos[0][1] + ref[1], self.pos[-1][1]

    def words(self):
        """מילות הבלוק לפי סדר הקריאה: [(שורה, מילה)]"""
        out = []
        for i, ln in enumerate(self.lines):
            out += [(i, w) for w in ln.words]
        return out


def _down(mask_ss, fx, fy):
    """הקטנה פי SS עם היסט תת-פיקסלי (fx,fy בפיקסלים של SS)"""
    h, w = mask_ss.shape
    W, H = (w + fx + SS - 1) // SS, (h + fy + SS - 1) // SS
    big = np.zeros((H * SS, W * SS), np.float32)
    big[fy:fy + h, fx:fx + w] = mask_ss
    return cv2.resize(big, (W, H), interpolation=cv2.INTER_AREA) / 255.0


class Patch:
    """שכבה מוכנה להרכבה: premultiplied RGB + אלפא, ומיקום הפינה בפריים"""

    def __init__(self, x, y, rgb, a):
        self.x, self.y, self.rgb, self.a = x, y, rgb, a

    def draw(self, img, opacity=1.0):
        draw_patch(img, self.x, self.y, self.rgb, self.a, opacity)


def draw_patch(img, x, y, rgb, a, opacity=1.0):
    H, W = img.shape[:2]
    h, w = a.shape[:2]
    x0, y0, x1, y1 = max(0, x), max(0, y), min(W, x + w), min(H, y + h)
    if x1 <= x0 or y1 <= y0 or opacity <= 0:
        return
    sa = a[y0 - y:y1 - y, x0 - x:x1 - x]
    sc = rgb[y0 - y:y1 - y, x0 - x:x1 - x]
    reg = img[y0:y1, x0:x1]
    if opacity < 1:
        sa, sc = sa * opacity, sc * opacity
    reg *= (1.0 - sa)
    reg += sc


def style_layers(fill_mask, stroke_mask, px, fill, dark, shadow, strong):
    """
    מסכות (float 0–1 באותו גודל) ← premultiplied: צל כפול רך בגוון הכהה של הסרט, סטרוק דק ומילוי.
    הפרמטרים נמדדו על כתוביות שאושרו (3px/6px ו-1px/2px לגודל 80); strong 0–1 מוסיף הילה לרקע בהיר.
    """
    k = px / 80.5
    dark = np.float32(dark)
    H, W = fill_mask.shape
    sh = np.zeros((H, W), np.float32)

    def add(dy, sigma, alpha):
        nonlocal sh
        m = fill_mask if stroke_mask is None else np.maximum(fill_mask, stroke_mask)
        if dy:
            M = np.float32([[1, 0, 0], [0, 1, dy]])
            m = cv2.warpAffine(m, M, (W, H), flags=cv2.INTER_LINEAR)
        m = cv2.GaussianBlur(m, (0, 0), max(0.6, sigma))
        a = np.clip(m * alpha, 0, 1)
        sh = sh + a - sh * a

    if shadow > 0:
        add(3 * k, 3.2 * k, shadow)
        add(1 * k, 1.1 * k, shadow * 0.65)
        if strong > 0:
            add(0, 7.5 * k, 0.80 * strong * min(1.0, shadow / 0.55))
            add(0, 2.2 * k, 0.55 * strong * min(1.0, shadow / 0.55))
    a = sh[..., None]
    rgb = a * dark
    if stroke_mask is not None:
        s = stroke_mask[..., None]
        rgb = rgb * (1 - s) + s * dark
        a = a * (1 - s) + s
    f = fill_mask[..., None]
    rgb = rgb * (1 - f) + f * np.float32(fill)
    a = a * (1 - f) + f
    return rgb.astype(np.float32), a.astype(np.float32)


def render_block(block, cx, cy, fill=(1, 1, 1), dark=(0.06, 0.06, 0.07), shadow=0.55, strong=0.0, stroke=0.0, word=None, anchor='cap'):
    """
    ציור בלוק כשהמרכז שלו ב-(cx,cy) בפריים. word=(שורה, מילה) מצייר רק מילה אחת במקומה. מחזיר (Patch, תיבת הדיו).
    anchor: 'cap' ממרכז לפי גובה אותיות (אות יורדת לא מזיזה שורה), 'ink' לפי תיבת הדיו.
    """
    bx0, by0, bx1, by1 = block.inkbox
    if anchor == 'cap':
        top, bottom = block.cap_box()
        oy = cy - (top + bottom) / 2
    else:
        oy = cy - (by0 + by1) / 2
    ox = cx - (bx0 + bx1) / 2
    k = block.px / 80.5
    pad = int(np.ceil((10 + 24 * (strong > 0)) * k + stroke)) + 4
    X0, Y0 = int(np.floor(ox + bx0)) - pad, int(np.floor(oy + by0)) - pad
    X1, Y1 = int(np.ceil(ox + bx1)) + pad, int(np.ceil(oy + by1)) + pad
    W, H = X1 - X0, Y1 - Y0
    fill_m = np.zeros((H, W), np.float32)
    stroke_m = np.zeros((H, W), np.float32) if stroke > 0 else None
    for i, (ln, (lx, ly)) in enumerate(zip(block.lines, block.pos)):
        if word is not None and word[0] != i:
            continue
        for target, st in ((fill_m, 0), (stroke_m, int(round(stroke * SS)))) if stroke > 0 else ((fill_m, 0),):
            m, mx, my = ln.mask(None if word is None else word[1], st)
            # מיקום בפיקסלים של SS
            px_, py_ = (ox + lx - X0) * SS + mx, (oy + ly - Y0) * SS + my
            ix, iy = int(np.floor(px_ / SS)), int(np.floor(py_ / SS))
            fx, fy = int(round(px_ - ix * SS)), int(round(py_ - iy * SS))
            d = _down(m, fx, fy)
            h, w = d.shape
            x0, y0, x1, y1 = max(0, ix), max(0, iy), min(W, ix + w), min(H, iy + h)
            if x1 > x0 and y1 > y0:
                part = d[y0 - iy:y1 - iy, x0 - ix:x1 - ix]
                target[y0:y1, x0:x1] = np.maximum(target[y0:y1, x0:x1], part)
    if word is not None:
        # רק המילה עצמה: האנימציה מתבצעת סביב המרכז שלה ולא של הבלוק
        ys, xs = np.where(fill_m > 0.004)
        if len(xs):
            a0, b0 = max(0, xs.min() - pad), max(0, ys.min() - pad)
            a1, b1 = min(W, xs.max() + 1 + pad), min(H, ys.max() + 1 + pad)
            fill_m = fill_m[b0:b1, a0:a1]
            stroke_m = stroke_m[b0:b1, a0:a1] if stroke_m is not None else None
            X0, Y0 = X0 + int(a0), Y0 + int(b0)
    rgb, a = style_layers(fill_m, stroke_m, block.px, fill, dark, shadow, strong)
    return Patch(X0, Y0, rgb, a), (ox + bx0, oy + by0, ox + bx1, oy + by1)


# ---------- בדיקות ניסוח ----------

PUNCT = re.compile(r'(?<!\d)[.,;:](?!\d)|[.,;:](?=\s|$)')
DASH = re.compile('[\u2013\u2014]')
HE_NUMS = {'שתיים', 'שניים', 'שלוש', 'שלושה', 'ארבע', 'ארבעה', 'חמש', 'חמישה', 'שש', 'שישה', 'שבע', 'שבעה', 'שמונה', 'תשע', 'תשעה', 'עשר', 'עשרה', 'עשרים', 'שלושים', 'ארבעים', 'חמישים', 'שישים', 'שבעים', 'שמונים', 'תשעים', 'מאה', 'מאתיים', 'אלף', 'אלפיים'}


def wording_issues(text, where):
    """ממצאי ניסוח לטקסט על המסך (אזהרות; המנוע לא מתקן)"""
    out = []
    t = clean(text)
    if PUNCT.search(re.sub(r'https?://\S+|www\.\S+|\S+\.(?:co\.il|com|org|net|il)\b\S*', '', t)) and not t.endswith('..'):
        out.append(('text_punctuation', f'{where}: נקודה או פסיק על המסך ("{t[:40]}")'))
    if DASH.search(t):
        out.append(('text_dash', f'{where}: מקף ארוך על המסך ("{t[:40]}")'))
    if any(w.strip('!?"\'') in HE_NUMS for w in t.split()):
        out.append(('text_number_words', f'{where}: מספר במילים במקום בספרות ("{t[:40]}")'))
    return out


def fit_px(pct, w, h, ref):
    return clamp(pct, 0.5, 20) / 100.0 * ref
