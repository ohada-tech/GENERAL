# -*- coding: utf-8 -*-
"""
כרטיס הסיום: רקע סוליד, לוגו שנכנס בקפיץ עדין ומטשטוש, ברק אור אחד, ושורות בדירוג — והכל יציב לגמרי ב-1.5 השניות האחרונות.
מותאם ממנוע הכרטיסים שאושר (easing של expo/back, 3 דגימות motion blur). כרטיס שכבר רונדר (src) מוצג כמו שהוא.
"""
import os
import pathlib
import shutil
import subprocess
import tempfile

import cv2
import numpy as np

from . import text as T
from .common import WIN, back_out, clamp, ease_io, expo_out, parse_color, proc_flags, smoothstep
from .edl import text_ref

STABLE_SEC = 1.5
LINE_PCT = (5.4, 3.8, 3.8)
LINE_WEIGHT = ('extrabold', 'bold', 'bold')


def find_browser():
    cand = [os.environ.get('EDIT_CHROME', '')]
    if WIN:
        for root in (os.environ.get('ProgramFiles', r'C:\Program Files'), os.environ.get('ProgramFiles(x86)', r'C:\Program Files (x86)'), os.environ.get('LOCALAPPDATA', '')):
            cand += [os.path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'), os.path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')]
    else:
        cand += ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', shutil.which('google-chrome') or '', shutil.which('chromium') or '']
    return next((c for c in cand if c and os.path.isfile(c)), None)


def svg_to_png(svg, out_png, width=1400):
    """SVG ← PNG שקוף דרך דפדפן מקומי בלי ממשק. False כשאין דפדפן או שהציור נכשל"""
    exe = find_browser()
    if not exe:
        return False
    tmp = tempfile.mkdtemp(prefix='ee-svg-')
    try:
        page = os.path.join(tmp, 'p.html')
        with open(page, 'w', encoding='utf-8') as f:
            f.write('<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:transparent;overflow:hidden}img{display:block;width:%dpx;height:auto;max-height:%dpx;object-fit:contain}</style><img src="%s">'
                    % (width, width, pathlib.Path(svg).resolve().as_uri()))
        subprocess.run([exe, '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--allow-file-access-from-files', f'--user-data-dir={os.path.join(tmp, "u")}',
                        '--default-background-color=00000000', f'--window-size={width},{width}', '--virtual-time-budget=3000', f'--screenshot={out_png}', pathlib.Path(page).as_uri()],
                       capture_output=True, timeout=90, stdin=subprocess.DEVNULL, **proc_flags())
        return os.path.isfile(out_png) and os.path.getsize(out_png) > 200
    except (OSError, subprocess.SubprocessError):
        return False
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def load_logo(path, out_dir):
    """לוגו ← RGBA float חתוך לדיו. מחזיר (מערך, מידע) או (None, סיבה)"""
    from PIL import Image
    from .probe import is_svg
    svg = is_svg(path)
    if svg:
        png = os.path.join(out_dir, 'logo_svg.png')
        if not os.path.isfile(png) and not svg_to_png(path, png):
            return None, 'svg'
        path = png
    try:
        with Image.open(path) as im:
            rgba = np.asarray(im.convert('RGBA'), np.float32) / 255.0
    except Exception:
        return None, 'unreadable'
    info = {'svg': svg, 'opaque': False, 'box': None}
    a = rgba[..., 3]
    if a.min() > 0.98:
        # לוגו בלי שקיפות: רקע אחיד בשוליים = קופסה
        edge = np.concatenate([rgba[0, :, :3], rgba[-1, :, :3], rgba[:, 0, :3], rgba[:, -1, :3]])
        med = np.median(edge, 0)
        info['opaque'] = True
        if np.abs(edge - med).max(1).mean() < 0.03:
            info['box'] = [float(v) for v in med]
            d = np.abs(rgba[..., :3] - med).max(2)
            ys, xs = np.where(d > 0.06)
        else:
            ys, xs = np.where(a > 0)
    else:
        ys, xs = np.where(a > 0.03)
    if not len(xs):
        return None, 'empty'
    return rgba[ys.min():ys.max() + 1, xs.min():xs.max() + 1].copy(), info


def rel_luma(c):
    c = np.asarray(c, np.float64)
    lin = np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)
    return lin @ np.float64([0.2126, 0.7152, 0.0722])


def contrast(a, b):
    la, lb = rel_luma(a), rel_luma(b)
    hi, lo = np.maximum(la, lb), np.minimum(la, lb)
    return (hi + 0.05) / (lo + 0.05)


def layout(card, logo, info, W, H, fonts):
    """
    מיקומים קבועים של הלוגו והשורות (ממורכז, שוליים 8%, באזור הבטוח האנכי). מחזיר dict ל-plan (בלי מערכים).
    """
    ref = text_ref(W, H)
    portrait = H / W > 1.3
    max_w = 0.84 * W
    blocks = []
    for i, line in enumerate(card['lines'][:3]):
        px = LINE_PCT[i] / 100 * ref
        blocks.append(T.Block(line, fonts[LINE_WEIGHT[i]], px, max_w, 'center', 2 if i == 0 else 1))
    lw = lh = 0.0
    scale = 1.0
    if logo is not None:
        h0, w0 = logo.shape[:2]
        box_w, box_h = (0.60 * W, 0.22 * H) if portrait else (0.40 * W, 0.34 * H)
        # לוגו מרובע/גבוה לא ממלא את כל הגובה המותר
        scale = min(box_w / w0, box_h / h0)
        if not (info or {}).get('svg'):
            scale = min(scale, 1.0)
        lw, lh = w0 * scale, h0 * scale
    heights, gaps = [], []
    if lh:
        heights.append(lh)
    for i, b in enumerate(blocks):
        heights.append(b.inkbox[3] - b.inkbox[1])
    if lh and blocks:
        gaps.append(max(0.045 * ref, 0.28 * lh if lh < 0.1 * H else 0.05 * ref))
    for i in range(1, len(blocks)):
        gaps.append(0.20 * blocks[i - 1].px if i == 1 else 0.34 * blocks[i].px)
    total = sum(heights) + sum(gaps)
    cy = 0.42 * H if portrait else 0.5 * H
    top = cy - total / 2
    if portrait:
        top = clamp(top, 0.13 * H, max(0.13 * H, 0.706 * H - total))
    else:
        top = clamp(top, 0.08 * H, max(0.08 * H, 0.92 * H - total))
    out = {'logo': None, 'lines': [], 'total': total, 'top': top}
    y = top
    k = 0
    if lh:
        out['logo'] = {'cx': W / 2, 'cy': y + lh / 2, 'w': lw, 'h': lh, 'scale': scale}
        y += lh + (gaps[0] if gaps and blocks else 0)
        k = 1 if blocks else 0
    for i, b in enumerate(blocks):
        h = b.inkbox[3] - b.inkbox[1]
        out['lines'].append({'text': card['lines'][i], 'px': b.px, 'cx': W / 2, 'cy': y + h / 2, 'w': b.inkbox[2] - b.inkbox[0], 'h': h, 'status': b.status, 'weight': LINE_WEIGHT[i], 'missing': b.missing, 'rows': len(b.lines)})
        y += h + (gaps[k + i] if k + i < len(gaps) else 0)
    return out


def _premult(rgba):
    out = rgba.astype(np.float32).copy()
    out[..., :3] *= out[..., 3:4]
    return out


class Element:
    """שכבה premultiplied עם מרכז קבוע; מצוירת בקנה מידה/היסט/טשטוש תת-פיקסלי"""

    def __init__(self, rgba_p, cx, cy):
        self.p, self.cx, self.cy = rgba_p, cx, cy

    def add(self, canvas, s=1.0, dx=0.0, dy=0.0, blur=0.0, op=1.0, weight=1.0):
        if op <= 0.003:
            return
        h, w = self.p.shape[:2]
        pad = int(np.ceil(blur * 3)) + 2
        tw, th = int(np.ceil(w * s)) + 2 * pad + 2, int(np.ceil(h * s)) + 2 * pad + 2
        x, y = self.cx + dx - tw / 2, self.cy + dy - th / 2
        ix, iy = int(np.floor(x)), int(np.floor(y))
        # מרכז השכבה ← מרכז היעד עם השארית התת-פיקסלית
        ox, oy = (self.cx + dx) - ix - 0.5, (self.cy + dy) - iy - 0.5
        M = np.float32([[1 / s, 0, (w - 1) / 2 - ox / s], [0, 1 / s, (h - 1) / 2 - oy / s]])
        exact = abs(s - 1) < 1e-5 and blur < 0.3
        out = cv2.warpAffine(self.p, M, (tw, th), flags=(cv2.INTER_LINEAR if exact else cv2.INTER_CUBIC) | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_CONSTANT)
        if blur >= 0.3:
            out = cv2.GaussianBlur(out, (0, 0), blur)
        out = np.clip(out, 0, 1) * op
        H, W = canvas.shape[:2]
        x0, y0, x1, y1 = max(0, ix), max(0, iy), min(W, ix + tw), min(H, iy + th)
        if x1 <= x0 or y1 <= y0:
            return
        o = out[y0 - iy:y1 - iy, x0 - ix:x1 - ix]
        reg = canvas[y0:y1, x0:x1]
        reg *= (1.0 - o[..., 3:4])
        reg += o[..., :3]


class Card:
    """כרטיס מוכן לציור: frame(t) עם t שניות מתחילת הכרטיס (תחילת הפייד)"""

    def __init__(self, plan_card, W, H, fps, logo=None, fonts=None):
        self.c, self.W, self.H, self.fps = plan_card, W, H, fps
        self.bg = np.float32(parse_color(plan_card['background'])) / 255.0
        color = np.float32(parse_color(plan_card['color'], (17, 17, 17))) / 255.0
        self.dur = plan_card['durationSec']
        self.fade = plan_card['fadeSec']
        lay = plan_card['layout']
        self.logo = None
        self.sweep_mask = None
        if lay['logo'] and logo is not None:
            L = lay['logo']
            s = L['scale']
            p = _premult(logo)
            tw, th = max(1, int(round(L['w']))), max(1, int(round(L['h'])))
            if abs(s - 1) > 1e-4 or p.shape[:2] != (th, tw):
                # הקטנה איכותית פעם אחת; האנימציה עובדת על השכבה בגודל הסופי
                p = cv2.resize(p, (tw, th), interpolation=cv2.INTER_AREA if s < 1 else cv2.INTER_LANCZOS4)
            p = np.clip(p, 0, 1)
            box = plan_card.get('logoBox')
            if box is not None and np.abs(np.float32(box) - self.bg).max() < 0.06:
                # קופסה בצבע הרקע: הופכים אותה לשקופה כדי שהכניסה תהיה של הלוגו ולא של מלבן
                d = np.clip(np.abs(p[..., :3] - np.float32(box)).max(2) / 0.10, 0, 1)[..., None]
                p = np.concatenate([p[..., :3] * d, d], 2).astype(np.float32)
            # פינה על פיקסל שלם: במצב היציב הלוגו חד בלי דגימה מחדש
            self.logo = Element(p, round(L['cx'] - tw / 2) + tw / 2, round(L['cy'] - th / 2) + th / 2)
            lum = float((p[..., :3] @ np.float32([0.2126, 0.7152, 0.0722]))[p[..., 3] > 0.5].mean()) if (p[..., 3] > 0.5).any() else 0.5
            self.sweep_gain = 0.55 if lum < 0.75 else 0.0  # ברק לבן נראה רק על לוגו שאינו לבן
        self.lines = []
        for ln in lay['lines']:
            b = T.Block(ln['text'], fonts[ln['weight']], ln['px'], self.W * 0.9, 'center', 2)
            patch, _ = T.render_block(b, ln['cx'], ln['cy'], fill=tuple(color), shadow=0, anchor='ink')
            h, w = patch.a.shape[:2]
            self.lines.append(Element(np.concatenate([patch.rgb, patch.a], 2), patch.x + w / 2, patch.y + h / 2))
        self._still = None
        end = 0.55 * self.fade + 0.85 + 0.9 if self.logo is not None else 0.55 * self.fade + 0.3 + 0.12 * len(self.lines) + 0.6
        room = max(0.6, self.dur - STABLE_SEC)
        self.k = min(1.0, room / end) if end > 0 else 1.0   # כרטיס קצר: האנימציה מתקצרת כדי להישאר יציב בסוף
        self.settled = end * self.k + 0.04

    def alpha(self, t):
        if t < 0:
            return 0.0
        if self.fade <= 0:
            return 1.0
        return smoothstep((t + 0.5 / self.fps) / self.fade)

    def _draw(self, t):
        canvas = np.empty((self.H, self.W, 3), np.float32)
        canvas[:] = self.bg
        t = t / self.k
        t0 = 0.55 * self.fade
        ref = text_ref(self.W, self.H)
        if self.logo is not None:
            u = (t - t0) / 0.85
            if u > 0:
                s = 0.84 + 0.16 * back_out(u, 1.5)
                self.logo.add(canvas, s=s, dy=0.012 * ref * (1 - expo_out(u)), blur=(0.008 * ref) * (1 - expo_out(u * 1.15)), op=clamp(u / 0.4, 0, 1))
                v = (t - t0 - 0.8) / 0.95
                if 0 < v < 1 and self.sweep_gain > 0:
                    self._sweep(canvas, v)
        for i, el in enumerate(self.lines):
            u = (t - t0 - 0.30 - 0.12 * i) / 0.62
            if u > 0:
                e = expo_out(u)
                el.add(canvas, dy=0.026 * ref * (1 - e), blur=0.0045 * ref * (1 - e), op=clamp(u / 0.4, 0, 1))
        return canvas

    def _sweep(self, canvas, v):
        """ברק אור אחד שחוצה את הלוגו באלכסון, רק בתוך הצורה שלו"""
        h, w = self.logo.p.shape[:2]
        x = np.arange(w, dtype=np.float32)[None, :] + 0.45 * np.arange(h, dtype=np.float32)[:, None]
        span = w + 0.45 * h
        c = -0.25 * span + 1.5 * span * ease_io(v, 2)
        band = np.exp(-((x - c) / (0.085 * span)) ** 2) * self.sweep_gain * np.sin(np.pi * v)
        a = (band * self.logo.p[..., 3])[..., None]
        Element(np.concatenate([np.repeat(a, 3, 2), a], 2).astype(np.float32), self.logo.cx, self.logo.cy).add(canvas)

    def frame(self, t):
        if t >= self.settled:
            if self._still is None:
                self._still = self._draw(1e6)
            return self._still
        # צמצם 180 מעלות: 3 דגימות בתוך חצי פריים
        acc = None
        for i in range(3):
            f = self._draw(max(0.0, t - i * (0.5 / self.fps) / 3))
            acc = f if acc is None else acc + f
        return acc / 3.0

    def moving(self, t):
        return t < self.settled
