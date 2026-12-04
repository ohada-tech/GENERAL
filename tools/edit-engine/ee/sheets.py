# -*- coding: utf-8 -*-
"""גיליונות לעיניים: כל הסרט ב-2 פריימים לשנייה, כל חיתוך ±3 פריימים, כל טקסט, וכרטיס הסיום. JPG קטן שאפשר לפתוח ולקרוא."""
import os
import subprocess

import numpy as np
from PIL import Image, ImageDraw, ImageFont

from .common import EngineError, drain, proc_flags, tc, tool


def decode_small(path, W, H, short=216):
    """כל פריימי הסרט בגודל קטן: uint8 [n,h,w,3]"""
    k = short / min(W, H)
    w, h = max(2, int(round(W * k / 2)) * 2), max(2, int(round(H * k / 2)) * 2)
    p = subprocess.Popen([tool('ffmpeg'), '-hide_banner', '-nostdin', '-v', 'error', '-i', path, '-map', '0:v:0', '-vf', f'scale={w}:{h}:flags=area:in_color_matrix=bt709:in_range=tv:out_range=pc',
                          '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=1 << 22, **proc_flags())
    err = drain(p.stderr)
    out, size = [], w * h * 3
    while True:
        b = p.stdout.read(size)
        if len(b) < size:
            break
        out.append(np.frombuffer(b, np.uint8).reshape(h, w, 3))
    p.stdout.close()
    p.wait(60)
    if not out:
        raise EngineError('הסרט לא נפתח לבדיקה: ' + err()[-200:])
    return np.stack(out)


def label_font(px):
    from .text import find_font
    p, _ = find_font('Heebo', 'bold')
    try:
        return ImageFont.truetype(p, px, layout_engine=ImageFont.Layout.BASIC) if p else ImageFont.load_default()
    except OSError:
        return ImageFont.load_default()


def grid(items, cols, out, bg=(18, 18, 20), pad=6, label_h=22, quality=84):
    """items: [(תמונה, טקסט ASCII, צבע)]. כותב JPG אחד"""
    if not items:
        return None
    h, w = items[0][0].shape[:2]
    rows = (len(items) + cols - 1) // cols
    im = Image.new('RGB', (cols * (w + pad) + pad, rows * (h + label_h + pad) + pad), bg)
    d = ImageDraw.Draw(im)
    f = label_font(15)
    for i, (a, t, col) in enumerate(items):
        x, y = pad + (i % cols) * (w + pad), pad + (i // cols) * (h + label_h + pad)
        im.paste(Image.fromarray(a), (x, y + label_h))
        d.text((x + 2, y + 2), t, fill=col, font=f)
    im.save(out, quality=quality, optimize=True)
    return out


def _cols(small, width=1500):
    return max(2, min(12, width // (small.shape[2] + 6)))


def shot_at(plan, f):
    c = [c for c in plan['clips'] if c['f0'] <= f]
    return c[-1]['shotNumber'] if c else 0


def make_all(small, plan, out_dir):
    """כל הגיליונות. מחזיר רשימת נתיבים"""
    os.makedirs(out_dir, exist_ok=True)
    fps, n = plan['fps'], len(small)
    card = plan['endcard']
    files = []
    grey, hot, txt = (190, 190, 196), (255, 196, 80), (120, 220, 255)
    # 2 לשנייה
    step = max(1, int(round(fps / 2)))
    items = []
    for f in range(0, n, step):
        name = 'END' if card and f >= card['f0'] + card['fade'] else f'#{shot_at(plan, f)}'
        items.append((small[f], f'{tc(f / fps)}  {name}', grey))
    cols = _cols(small)
    per = cols * 6
    for k in range(0, len(items), per):
        files.append(grid(items[k:k + per], cols, os.path.join(out_dir, f'overview_{k // per + 1:02d}.jpg')))
    # חיתוכים ±3
    by = {w['i']: w for w in plan['windows']}
    cuts = []
    for c in plan['clips'][1:]:
        w = by.get(c['i'])
        cuts.append((w['c'] if w else c['f0'], c, w))
    items = []
    for f, c, w in cuts:
        if card and f >= card['f0'] + card['fade']:
            continue
        for d in range(-3, 4):
            g = min(n - 1, max(0, f + d))
            tag = f' {w["type"]}' if w else ' cut'
            items.append((small[g], f'#{c["shotNumber"]}{tag} {d:+d}  {tc(g / fps)}', hot if d == 0 else grey))
    per = 7 * 5
    for k in range(0, len(items), per):
        files.append(grid(items[k:k + per], 7, os.path.join(out_dir, f'cuts_{k // per + 1:02d}.jpg')))
    # מעברים לכל אורכם
    items = []
    for w in plan['windows']:
        fs = np.unique(np.linspace(w['w0'] - 1, w['w1'], 9).round().astype(int))
        fs = [int(min(n - 1, max(0, x))) for x in fs]
        fs = fs + [fs[-1]] * (9 - len(fs))
        for x in fs:
            items.append((small[x], f'{w["type"]} {tc(x / fps)}', hot if w['w0'] <= x < w['w1'] else grey))
    per = 9 * 5
    for k in range(0, len(items), per):
        files.append(grid(items[k:k + per], 9, os.path.join(out_dir, f'transitions_{k // per + 1:02d}.jpg')))
    # טקסטים
    items = []
    for c in sorted(plan['captions'] + plan['cards'], key=lambda c: c['f0']):
        f = min(n - 1, (c['f0'] + min(c['f1'], n)) // 2)
        items.append((small[f], f'{tc(c["f0"] / fps)}-{tc(c["f1"] / fps)}', txt))
    per = cols * 5
    for k in range(0, len(items), per):
        files.append(grid(items[k:k + per], cols, os.path.join(out_dir, f'text_{k // per + 1:02d}.jpg')))
    # כרטיס סיום
    if card:
        a = max(0, card['f0'] - 2)
        fs = np.unique(np.concatenate([np.arange(a, min(n, card['f0'] + int(2.2 * fps)), max(1, fps // 10)), [n - 1]]))
        files.append(grid([(small[int(f)], tc(f / fps), hot if f < card['f0'] + card['fade'] else grey) for f in fs if f < n], cols, os.path.join(out_dir, 'endcard.jpg')))
    return [f for f in files if f]
