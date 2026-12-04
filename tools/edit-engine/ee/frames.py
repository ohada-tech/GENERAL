# -*- coding: utf-8 -*-
"""קריאת פריימים מדויקת, מיפוי לקצב הסרט (24 ← 30 בלי כפילות קבועה ובלי מריחה), ומסגור crop-to-fill עם נקודת עניין."""
import bisect
import math
import subprocess

import cv2
import numpy as np

from .common import EngineError, clamp, drain, ease_io, proc_flags, tool

EPS = 0.002  # סובלנות לעיגול של זמני ffprobe


# ---------- מיפוי פריימים ----------

class FrameMap:
    """
    פריים k של השוט (0 = הפריים הראשון על המסך, שלילי = ידית לפני) ← (אינדקס במקור, שבר לאינטרפולציה).
    native: קצב המקור כפולה שלמה של קצב הסרט — אחד לאחד. אחרת לפי זמן.
    """

    def __init__(self, video, in_sec, fps, mode='auto', av_sync=False):
        self.pts = video['pts']
        self.n = video['n']
        self.fps = fps
        origin = video['start'] if av_sync else self.pts[0]
        self.rel = [p - origin for p in self.pts]
        self.in_sec = in_sec
        ratio = video['fps'] / fps
        near = round(ratio)
        self.step = near if near >= 1 and abs(ratio - near) < 0.003 * near else 0
        self.mode = 'native' if self.step else ('nearest' if mode == 'nearest' else 'interp' if mode == 'interp' else 'nearest')
        self.base = self._at(in_sec)

    def _at(self, t):
        return max(0, bisect.bisect_right(self.rel, t + EPS) - 1)

    def raw(self, k):
        """בלי תחום: אינדקס (יכול לצאת מהמקור) ושבר"""
        if self.step:
            return self.base + k * self.step, 0.0
        t = self.in_sec + k / self.fps
        if t < -EPS:
            return -1, 0.0
        i = self._at(t)
        if i >= self.n - 1:
            end = self.rel[-1] + (self.rel[-1] - self.rel[0]) / max(1, self.n - 1)
            return (self.n if t > end - EPS else self.n - 1), 0.0
        if self.mode != 'interp':
            return i, 0.0
        a, b = self.rel[i], self.rel[i + 1]
        fr = clamp((t - a) / (b - a), 0.0, 1.0) if b > a else 0.0
        if fr < 0.04:
            return i, 0.0
        if fr > 0.96:
            return i + 1, 0.0
        return i, fr

    def get(self, k):
        i, fr = self.raw(k)
        if i < 0:
            return 0, 0.0
        if i >= self.n:
            return self.n - 1, 0.0
        if fr and i + 1 >= self.n:
            return i, 0.0
        return i, fr

    def head(self, limit=90):
        """כמה פריימים אמיתיים יש לפני הפריים הראשון"""
        k = 0
        while k < limit and self.raw(-(k + 1))[0] >= 0 and (self.step or self.in_sec - (k + 1) / self.fps >= -EPS):
            k += 1
        return k

    def tail(self, length, limit=240):
        """כמה פריימים אמיתיים יש אחרי length פריימים (שלילי = חסר)"""
        k = 0
        if self.raw(length - 1)[0] >= self.n:
            while k > -length and self.raw(length - 1 + k)[0] >= self.n:
                k -= 1
            return k
        while k < limit and self.raw(length + k)[0] < self.n:
            k += 1
        return k


# ---------- קריאה ----------

def tonemap():
    return 'zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=pc'


class Reader:
    """פריימים רצופים (float32 RGB/RGBA 0–1) מאינדקס n0. פענוח 16 סיביות כדי לא לאבד דיוק בדרך"""

    def __init__(self, path, video, n0=0, size=None, alpha=False, threads=2):
        self.w, self.h = size or (video['w'], video['h'])
        if not size and abs(video.get('sar', 1.0) - 1.0) > 0.01:
            self.w = int(round(video['w'] * video['sar'] / 2)) * 2
            size = (self.w, self.h)
        self.ch = 4 if alpha else 3
        self.next = n0
        pre, vf = [], []
        n0 = max(0, int(n0))
        if n0 >= 600:
            # חיפוש מדויק: ffmpeg מוסיף את תחילת הקובץ ל-ss בעצמו
            pre = ['-ss', f'{max(0.0, video["pts"][n0] - video["start"] - 0.5 / video["fps"]):.6f}']
        elif n0:
            vf.append(f'select=gte(n\\,{n0})')
        if video.get('hdr'):
            vf.append(tonemap())
        sc = f'scale={self.w}:{self.h}:' if size else 'scale='
        rgb_src = any(t in video['pix'] for t in ('rgb', 'bgr', 'gbr', 'pal8', 'argb', 'abgr', 'gray', 'ya'))
        mat = '' if rgb_src or video.get('hdr') else f':in_color_matrix={video["matrix"]}:in_range={video["range"]}'
        vf.append(f'{sc}flags=lanczos+accurate_rnd+full_chroma_int+full_chroma_inp{mat}:out_range=pc')
        dec = []
        if alpha and video.get('alphaMode') and video['codec'] in ('vp8', 'vp9'):
            dec = ['-c:v', 'libvpx' if video['codec'] == 'vp8' else 'libvpx-vp9']
        cmd = [tool('ffmpeg'), '-hide_banner', '-nostdin', '-v', 'error', '-threads', str(threads), *pre, *dec, '-i', path, '-map', f'0:v:{video["index"]}',
               '-vf', ','.join(vf), '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgba64le' if alpha else 'rgb48le', '-']
        self.size = self.w * self.h * self.ch * 2
        self.buf = bytearray(self.size)
        self.p = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=1 << 22, **proc_flags())
        self.err = drain(self.p.stderr)
        self.count = 0

    def read(self):
        mv, got = memoryview(self.buf), 0
        while got < self.size:
            n = self.p.stdout.readinto(mv[got:])
            if not n:
                break
            got += n
        if got < self.size:
            if self.count == 0:
                raise EngineError('המקור לא נפתח לקריאה: ' + self.err().strip()[-240:])
            return None
        self.count += 1
        self.next += 1
        return np.multiply(np.frombuffer(self.buf, '<u2').reshape(self.h, self.w, self.ch), 1.0 / 65535.0, dtype=np.float32)

    def close(self):
        # רק stdout נסגר כאן; את stderr סוגר חוט הקריאה שלו כשהתהליך מת (ראו drain)
        try:
            self.p.stdout.close()
        except OSError:
            pass
        if self.p.poll() is None:
            self.p.kill()
        try:
            self.p.wait(10)
        except subprocess.SubprocessError:
            pass
        self.err()


def read_image(path, want=None):
    """תמונה ← RGBA float32 0–1 (נתיב עברי בסדר); want: רוחב מינימלי ל-SVG"""
    from PIL import Image, ImageOps
    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im).convert('RGBA')
        return np.asarray(im, np.float32) / 255.0


# ---------- מסגור ----------

class Geometry:
    """crop-to-fill: אף פעם לא מותח. focus = נקודת העניין (0–1) שנשארת בפריים. זום סביב נקודת העניין בדיוק תת-פיקסלי"""

    def __init__(self, sw, sh, W, H, focus=(0.5, 0.5), zmax=1.0, prescale=True):
        self.W, self.H, self.focus = W, H, focus
        self.native = (sw, sh)
        s0 = max(W / sw, H / sh)
        self.upscale = s0
        self.cropped = 1 - (W * H) / (sw * s0 * sh * s0)
        self.size = None  # גודל קריאה מוקטן מראש (מקור גדול בהרבה מהיעד)
        if prescale and s0 * zmax < 0.66:
            k = s0 * zmax
            self.size = (max(2, int(math.ceil(sw * k / 2)) * 2), max(2, int(math.ceil(sh * k / 2)) * 2))
            sw, sh = self.size
        self.sw, self.sh = sw, sh
        self.sx, self.sy = max(W / sw, H / sh), max(W / sw, H / sh)

    def window(self, z=1.0):
        """(k, x0, y0): קנה מידה ופינת החלון בקואורדינטות מוגדלות"""
        k = self.sx
        fx, fy = self.focus[0] * self.sw * k, self.focus[1] * self.sh * k
        x0 = clamp(fx - self.W / 2, 0, max(0.0, self.sw * k - self.W))
        y0 = clamp(fy - self.H / 2, 0, max(0.0, self.sh * k - self.H))
        if z != 1.0:
            px, py = fx - x0, fy - y0
            x0 = clamp(fx * z - px, 0, max(0.0, self.sw * k * z - self.W))
            y0 = clamp(fy * z - py, 0, max(0.0, self.sh * k * z - self.H))
        return k * z, x0, y0

    def apply(self, img, z=1.0):
        k, x0, y0 = self.window(z)
        if abs(k - 1.0) < 1e-6 and abs(x0 - round(x0)) < 1e-6 and abs(y0 - round(y0)) < 1e-6:
            x, y = int(round(x0)), int(round(y0))
            out = img[y:y + self.H, x:x + self.W]
            if out.shape[0] == self.H and out.shape[1] == self.W:
                return out
        if k < 0.97:
            img = cv2.GaussianBlur(img, (0, 0), 0.45 * math.sqrt(1 / (k * k) - 1))
        M = np.float32([[1 / k, 0, (x0 + 0.5) / k - 0.5], [0, 1 / k, (y0 + 0.5) / k - 0.5]])
        return cv2.warpAffine(img, M, (self.W, self.H), flags=cv2.INTER_LANCZOS4 | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REPLICATE)


def zoom_at(zoom, u):
    """זום לאורך השוט: פנימה ליניארי, החוצה בעקומה חלקה (ההרגל שנמדד). u מעבר ל-0..1 = ידיות המעבר"""
    if not zoom:
        return 1.0
    a, b = zoom['from'], zoom['to']
    if b >= a:
        return max(1.0, a + (b - a) * u)
    return max(1.0, a + (b - a) * ease_io(u, 2))


# ---------- אינטרפולציה בין פריימים ----------

class Flow:
    """
    פריים ביניים לפי תנועה (DIS) — רק לשוטים שנמדדו כבטוחים. המרקם תמיד מפריים מקור אחד (הקרוב), בלי מיזוג שמרכך,
    ובאזורים שהתנועה בהם לא עקבית חוזרים לפריים המקור כמו שהוא.
    """

    def __init__(self, w, h):
        self.w, self.h = w, h
        k = 540.0 / max(1, min(w, h)) if min(w, h) > 540 else 1.0
        self.lw, self.lh = max(32, int(round(w * k))), max(32, int(round(h * k)))
        self.dis = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_MEDIUM)
        self.grid = np.dstack(np.meshgrid(np.arange(self.lw, dtype=np.float32), np.arange(self.lh, dtype=np.float32)))
        self.key = None

    def small(self, img):
        g = cv2.cvtColor(img[..., :3], cv2.COLOR_RGB2GRAY)
        g = cv2.resize(g, (self.lw, self.lh), interpolation=cv2.INTER_AREA)
        return np.clip(g * 255 + 0.5, 0, 255).astype(np.uint8)

    def pair(self, ga, gb):
        ab, ba = self.dis.calc(ga, gb, None), self.dis.calc(gb, ga, None)
        return ab, ba

    def trust(self, ab, ba):
        """מפה 0–1: איפה התנועה קדימה ואחורה מסכימות"""
        p = self.grid + ab
        back = cv2.remap(ba, p[..., 0], p[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        e = np.linalg.norm(ab + back, axis=2)
        mag = np.linalg.norm(ab, axis=2)
        t = np.clip(1.6 - e / (0.6 + 0.12 * mag), 0.0, 1.0)
        return cv2.GaussianBlur(cv2.erode(t, np.ones((5, 5), np.uint8)), (0, 0), 2.0)

    def mid(self, a, b, fr, key=None):
        """a,b: פריימים מלאים float32; fr בתוך (0,1)"""
        if key is None or key != self.key:
            ga, gb = self.small(a), self.small(b)
            self.ab, self.ba = self.pair(ga, gb)
            self.key = key
        use_a = fr <= 0.5
        fwd, back, base, t = (self.ab, self.ba, a, fr) if use_a else (self.ba, self.ab, b, 1 - fr)
        pos = self.grid - t * fwd
        for _ in range(2):
            pos = self.grid - t * cv2.remap(fwd, pos[..., 0], pos[..., 1], cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
        tr = self.trust(fwd, back)
        disp = (pos - self.grid) * tr[..., None]
        kx, ky = self.w / self.lw, self.h / self.lh
        full = cv2.resize(disp, (self.w, self.h), interpolation=cv2.INTER_LINEAR)
        mx = np.arange(self.w, dtype=np.float32)[None, :] + full[..., 0] * kx
        my = np.arange(self.h, dtype=np.float32)[:, None] + full[..., 1] * ky
        return cv2.remap(base, mx, my, cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)


def choose_fps_mode(samples, w):
    """
    samples: [(תזוזה p95 בפיקסלים לרוחב w, שבר שטח לא עקבי)] לזוגות פריימים. תנועה איטית ועקבית = אינטרפולציה;
    תנועה מהירה או לא עקבית = הפריים הקרוב (בלי פריימים מומצאים).
    """
    if not samples:
        return 'nearest'
    k = 1080.0 / max(1, w)
    mags = sorted(m * k for m, _ in samples)
    bad = sorted(b for _, b in samples)
    q = lambda a, p: a[min(len(a) - 1, int(p * len(a)))]
    return 'interp' if q(mags, 0.9) <= 26 and q(bad, 0.85) <= 0.12 else 'nearest'


class ClipSource:
    """מקור של שוט: מחזיר פריים לפי k, עם חיץ קטן ואינטרפולציה כשצריך. הקריאה רצופה קדימה"""

    def __init__(self, path, video, fmap, geo, k0, alpha=False):
        self.path, self.video, self.map, self.geo, self.alpha = path, video, fmap, geo, alpha
        self.reader = None
        self.buf = {}
        self.flow = None
        self.k0 = k0

    def _frame(self, i):
        if i in self.buf:
            return self.buf[i]
        if self.reader is None or i < self.reader.next:
            if self.reader:
                self.reader.close()
            self.reader = Reader(self.path, self.video, i, self.geo.size if self.geo else None, self.alpha)
        last = None
        while self.reader.next <= i:
            n = self.reader.next
            fr = self.reader.read()
            if fr is None:
                # הקובץ נגמר לפני הטבלה (חבילות שבורות בסוף): נשארים על הפריים האחרון שנקרא
                last = last if last is not None else (self.buf[max(self.buf)] if self.buf else None)
                if last is None:
                    raise EngineError('המקור קצר מהצפוי')
                self.buf[i] = last
                break
            last = fr
            self.buf[n] = fr
            for old in [x for x in self.buf if x < n - 1]:
                del self.buf[old]
        return self.buf[i]

    def get(self, k):
        i, fr = self.map.get(k)
        a = self._frame(i)
        if not fr:
            return a
        b = self._frame(i + 1)
        if self.flow is None:
            self.flow = Flow(a.shape[1], a.shape[0])
        a = self.buf.get(i, a)
        return self.flow.mid(a, b, fr, key=i)

    def close(self):
        if self.reader:
            self.reader.close()
            self.reader = None
        self.buf.clear()
