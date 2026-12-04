# -*- coding: utf-8 -*-
"""
הרכבת פריימים לסגמנט אחד (תהליך נפרד לכל סגמנט): שוט/מעבר ← וינייט ← שכבות, כתוביות וכרטיסי טקסט ← כרטיס סיום ← yuv420p ללא אובדן.
סדר השכבות: שכבות z<40, כתוביות וכרטיסים, כרטיס הסיום, ושכבות z≥40 מעליו.
"""
import os
import subprocess
import sys

import cv2
import numpy as np

from . import endcard, text as T, transitions as TR
from .color import Noise, apply_grade, to_yuv420, vignette_mask
from .common import EngineError, clamp, drain, expo_out, proc_flags, read_json, smoothstep, tool
from .frames import ClipSource, FrameMap, Geometry, read_image, zoom_at


class StillSource:
    """תמונה במקום וידאו (כרטיס בלבד; שוט סטילס נכשל בבדיקות)"""

    def __init__(self, path):
        self.img = read_image(path)[..., :3].copy()
        self.h, self.w = self.img.shape[:2]

    def get(self, k):
        return self.img

    def close(self):
        pass


class Overlay:
    def __init__(self, o, W, H, fps):
        self.o, self.W, self.H, self.fps = o, W, H, fps
        self.src = None
        self.img = None
        self.tw = max(2, int(round(o['w'] * W)))
        if o['video']:
            v = o['video']
            self.th = max(2, int(round(self.tw * v['h'] / (v['w'] * v.get('sar', 1.0)))))
        else:
            im = read_image(o['path'])
            self.th = max(2, int(round(self.tw * im.shape[0] / im.shape[1])))
            self.img = self._prep(im)

    def _prep(self, rgba):
        if rgba.shape[2] == 3:
            rgba = np.dstack([rgba, np.ones(rgba.shape[:2], np.float32)])
        p = rgba.astype(np.float32).copy()
        p[..., :3] *= p[..., 3:4]
        if p.shape[:2] != (self.th, self.tw):
            p = cv2.resize(p, (self.tw, self.th), interpolation=cv2.INTER_AREA if p.shape[1] > self.tw else cv2.INTER_LANCZOS4)
        return np.clip(p, 0, 1)

    def draw(self, img, f):
        o = self.o
        if not o['f0'] <= f < o['f1']:
            return
        t, left = (f - o['f0'] + 0.5) / self.fps, (o['f1'] - f - 0.5) / self.fps
        op = o['opacity']
        if o['fadeIn'] > 0:
            op *= smoothstep(t / o['fadeIn'])
        if o['fadeOut'] > 0:
            op *= smoothstep(left / o['fadeOut'])
        if op <= 0.003:
            return
        if o['video']:
            if self.src is None:
                fm = FrameMap(o['video'], 0.0, self.fps, 'nearest')
                self.src = ClipSource(o['path'], o['video'], fm, None, 0, alpha=o['video']['alpha'])
            p = self._prep(self.src.get(f - o['f0']))
        else:
            p = self.img
        x, y = o['x'] * self.W - self.tw / 2, o['y'] * self.H - self.th / 2
        ix, iy = int(round(x)), int(round(y))
        T.draw_patch(img, ix, iy, p[..., :3], p[..., 3:4], op)

    def close(self):
        if self.src:
            self.src.close()


class TextCard:
    """כרטיס טקסט מונפש: כל מילה מבלור 18 לחדה, סקייל 1.14 ל-1, דירוג 0.09 שנ׳; יציאה קצרה בבלור"""
    STAGGER, IN, OUT = 0.09, 0.42, 0.22

    def __init__(self, c, W, H, fps, N, dark):
        self.c, self.fps = c, fps
        b = T.Block(c['text'], c['font'], c['px'], c['maxW'] * 1.02, 'right', 2)
        self.items = []
        for w in b.words():
            patch, _ = T.render_block(b, c['cx'], c['cy'], dark=dark, shadow=0.55, strong=c['strong'], word=w)
            h, wd = patch.a.shape[:2]
            self.items.append(endcard.Element(np.concatenate([patch.rgb, patch.a], 2), patch.x + wd / 2, patch.y + h / 2))
        self.k = W / 1080.0
        self.dur = (c['f1'] - c['f0']) / fps
        self.out = 0.0 if c['f1'] >= N - 1 else min(self.OUT, self.dur * 0.2)
        n = max(1, len(self.items))
        # כרטיס קצר: הדירוג מתכווץ כך שכל המילים במקום עד אמצע הזמן
        self.step = min(self.STAGGER, max(0.0, self.dur * 0.5 - self.IN) / n) if self.dur < 2 * (self.IN + n * self.STAGGER) else self.STAGGER

    def draw(self, img, f):
        c = self.c
        if not c['f0'] <= f < c['f1']:
            return
        t = (f - c['f0'] + 0.5) / self.fps
        q = 1.0 if self.out <= 0 else clamp((self.dur - t) / self.out, 0, 1)
        for i, el in enumerate(self.items):
            u = (t - i * self.step) / self.IN
            if u <= 0:
                continue
            e = expo_out(u)
            settled = u >= 1 and q >= 1
            el.add(img, s=1.0 if settled else 1.14 - 0.14 * e, blur=0.0 if settled else (18 * (1 - e) + 14 * (1 - q)) * self.k * 0.5, op=clamp(u / 0.45, 0, 1) * smoothstep(q))


class Captions:
    """כתובית צרובה: נכנסת ויוצאת בחיתוך, אחידה לכל הסרט"""

    def __init__(self, caps, dark):
        self.caps, self.dark, self.cache = caps, dark, {}

    def draw(self, img, f):
        for i, c in enumerate(self.caps):
            if c['f0'] <= f < c['f1']:
                if i not in self.cache:
                    b = T.Block(c['text'], c['font'], c['px'], c['maxW'] * 1.02, 'center', 2)
                    self.cache[i], _ = T.render_block(b, c['cx'], c['cy'], dark=self.dark, shadow=c['shadow'], strong=c['strong'], stroke=c['stroke'])
                self.cache[i].draw(img)
            elif i in self.cache and f >= c['f1']:
                del self.cache[i]


class EndCard:
    def __init__(self, card, W, H, fps, fonts, out_dir='.'):
        self.c, self.W, self.H, self.fps = card, W, H, fps
        self.anim = self.src = None
        self.img = None
        if card['src']:
            self.bg = np.float32(endcard.parse_color(card['background'])) / 255.0
            s = card['src']
            if s['video']:
                v = s['video']
                self.ratio = (v['w'] * v.get('sar', 1.0)) / v['h']
            else:
                im = read_image(s['path'])
                a = im[..., 3:4]
                self.img = im[..., :3] * a + self.bg * (1 - a)
                self.ratio = im.shape[1] / im.shape[0]
        else:
            logo = endcard.load_logo(card['logo']['path'], out_dir)[0] if card['logo'] else None
            self.anim = endcard.Card(card, W, H, fps, logo, fonts)

    def alpha(self, f):
        j = f - self.c['f0']
        if j < 0:
            return 0.0
        return 1.0 if self.c['fade'] <= 0 or j >= self.c['fade'] else smoothstep((j + 0.5) / self.c['fade'])

    def _fit(self, img):
        """כרטיס מוכן: ממלא כשהיחס זהה, אחרת נכנס שלם על הרקע (לא נחתך ולא נמתח)"""
        h, w = img.shape[:2]
        if (w, h) == (self.W, self.H):
            return np.array(img, np.float32)
        if abs(self.ratio / (self.W / self.H) - 1) < 0.02:
            g = Geometry(w, h, self.W, self.H, prescale=False)
            return np.array(g.apply(img), np.float32)
        s = min(self.W / w, self.H / h)
        tw, th = int(round(w * s)), int(round(h * s))
        out = np.empty((self.H, self.W, 3), np.float32)
        out[:] = self.bg
        x, y = (self.W - tw) // 2, (self.H - th) // 2
        out[y:y + th, x:x + tw] = cv2.resize(img, (tw, th), interpolation=cv2.INTER_AREA if s < 1 else cv2.INTER_LANCZOS4)
        return out

    def frame(self, f):
        t = max(0, f - self.c['f0']) / self.fps
        if self.anim:
            return self.anim.frame(t)
        s = self.c['src']
        if s['video']:
            if self.src is None:
                self.src = ClipSource(s['path'], s['video'], FrameMap(s['video'], 0.0, self.fps, 'nearest'), None, 0)
            return self._fit(self.src.get(f - self.c['f0']))
        if self.img is not None and not isinstance(self.img, tuple):
            self.img = (self._fit(self.img),)
        return self.img[0]

    def close(self):
        if self.src:
            self.src.close()


class Composer:
    def __init__(self, plan, seg):
        self.p, self.seg = plan, seg
        self.W, self.H, self.fps, self.N = plan['W'], plan['H'], plan['fps'], plan['N']
        a, b = seg['f0'], seg['f1']
        self.src = {}
        self.geo = {}
        self.wins = [w for w in plan['windows'] if w['w0'] < b and w['w1'] > a]
        self.over = [Overlay(o, self.W, self.H, self.fps) for o in plan['overlays'] if o['f0'] < b and o['f1'] > a]
        self.caps = Captions([c for c in plan['captions'] if c['f0'] < b and c['f1'] > a], plan['dark'])
        self.cards = [TextCard(c, self.W, self.H, self.fps, self.N, plan['dark']) for c in plan['cards'] if c['f0'] < b and c['f1'] > a]
        card = plan['endcard']
        self.card = EndCard(card, self.W, self.H, self.fps, plan['fonts'], plan.get('outDir', '.')) if card and card['f0'] < b else None
        fin = plan['finish']
        self.vig = vignette_mask(self.W, self.H, fin['vignette'])
        self.noise = Noise(self.W, self.H, fin['grain'])
        self.brand = plan['brand']

    # -- שוטים --
    def clip_frame(self, i, f):
        c = self.p['clips'][i]
        k = f - c['f0']
        if i not in self.src:
            z = max(1.0, (c['zoom'] or {}).get('from', 1.0), (c['zoom'] or {}).get('to', 1.0)) * 1.02 if c['zoom'] else 1.0
            if c['still']:
                s = StillSource(c['path'])
                self.geo[i] = Geometry(s.w, s.h, self.W, self.H, c['focus'], z, prescale=False)
            else:
                v = c['video']
                self.geo[i] = Geometry(int(round(v['w'] * v.get('sar', 1.0) / 2)) * 2 if abs(v.get('sar', 1.0) - 1) > 0.01 else v['w'], v['h'], self.W, self.H, c['focus'], z)
                s = ClipSource(c['path'], v, FrameMap(v, c['inSec'], self.fps, c['mode'], c['avSync']), self.geo[i], k)
            self.src[i] = s
        n = max(1, c['f1'] - c['f0'] - 1)
        img = self.src[i].get(k)
        out = self.geo[i].apply(img, zoom_at(c['zoom'], k / n))
        if c['finish'] > 0:
            g = self.p['finish']
            if c['matrix'] is not None or abs(g['curve']) > 1e-4 or abs(g['gamma'] - 1) > 1e-4:
                return apply_grade(out, c['matrix'], g['curve'], g['gamma'])
        return out

    def release(self, f):
        """סוגר קוראים של שוטים שכבר לא יופיעו"""
        for i in list(self.src):
            c = self.p['clips'][i]
            end = c['f1']
            for w in self.wins:
                if w['i'] == i + 1:
                    end = max(end, w['w1'])
            if i == len(self.p['clips']) - 1:
                end = self.N
            if f >= end:
                self.src.pop(i).close()

    def base(self, f):
        """(תמונה, משקל גימור)"""
        clips = self.p['clips']
        for w in self.wins:
            if w['w0'] <= f < w['w1']:
                n = w['w1'] - w['w0']
                pr = (f - w['w0'] + 0.5) / n
                ia, ib = w['i'] - 1, w['i']
                fa, fb = clips[ia]['finish'], clips[ib]['finish']
                if w['type'] in ('dissolve', 'smooth', 'slideleft', 'slideup'):
                    A, B = self.clip_frame(ia, f), self.clip_frame(ib, f)
                    fin = fa + (fb - fa) * smoothstep(pr)
                else:
                    # שוט אחד בכל רגע: החילוף בדיוק בפריים החיתוך
                    out = f < w['c']
                    span = max(1, w['c'] - w['w0']) if out else max(1, w['w1'] - w['c'])
                    pr = 0.5 * (f - w['w0'] + 0.5) / span if out else 0.5 + 0.5 * (f - w['c'] + 0.5) / span
                    A = self.clip_frame(ia, f) if out else None
                    B = None if out else self.clip_frame(ib, f)
                    fin = fa if out else fb
                return TR.render(w['type'], A, B, pr, self.W, self.H, n, self.brand), fin
        i = max((c['i'] for c in clips if c['f0'] <= f), default=None)
        if i is None:
            return np.zeros((self.H, self.W, 3), np.float32), 1.0
        return self.clip_frame(i, f), clips[i]['finish']

    def frame(self, f):
        """(תמונה RGB, משקל גרעין, דית'ר)"""
        ca = self.card.alpha(f) if self.card else 0.0
        if ca >= 1:
            img, fin = np.array(self.card.frame(f), np.float32), 0.0
            moving = self.card.anim is None or self.card.anim.moving((f - self.card.c['f0']) / self.fps)
        else:
            img, fin = self.base(f)
            img = np.array(img, np.float32)  # עותק: הפריים המקורי נשאר בחיץ
            if self.vig is not None and fin > 0:
                img *= 1.0 - fin * (1.0 - self.vig)
            for o in self.over:
                if o.o['z'] < 40:
                    o.draw(img, f)
            self.caps.draw(img, f)
            for c in self.cards:
                c.draw(img, f)
            if ca > 0:
                img = cv2.addWeighted(img, 1 - ca, np.array(self.card.frame(f), np.float32), ca, 0)
            moving = True
        for o in self.over:
            if o.o['z'] >= 40:
                o.draw(img, f)
        np.clip(img, 0, 1, out=img)
        self.release(f + 1)
        return img, fin * (1 - ca), 1.0 if moving and (fin > 0 or ca > 0) else 0.0

    def close(self):
        for s in self.src.values():
            s.close()
        for o in self.over:
            o.close()
        if self.card:
            self.card.close()


def encoder(path, W, H, fps):
    """סגמנט ללא אובדן (x264 qp 0): המאסטר והעותקים מקודדים ממנו, לא זה מזה"""
    return subprocess.Popen([tool('ffmpeg'), '-hide_banner', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-color_range', 'tv', '-s', f'{W}x{H}', '-r', str(fps), '-i', '-',
                             '-an', '-c:v', 'libx264', '-qp', '0', '-preset', 'ultrafast', '-bf', '0', '-g', str(fps), '-threads', '2', '-pix_fmt', 'yuv420p',
                             '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', '-f', 'matroska', path],
                            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, **proc_flags())


def render_segment(plan_path, seg_id, out):
    """נקודת הכניסה של תהליך סגמנט; מדפיס f<n> להתקדמות"""
    cv2.setNumThreads(2)
    plan = read_json(plan_path)
    seg = next(s for s in plan['segments'] if s['id'] == seg_id)
    comp = Composer(plan, seg)
    tmp = f'{out}.{os.getpid()}.tmp'
    enc = encoder(tmp, plan['W'], plan['H'], plan['fps'])
    err = drain(enc.stderr)
    try:
        for n, f in enumerate(range(seg['f0'], seg['f1'])):
            img, fin, dz = comp.frame(f)
            # הרעש לפי מיקום בסגמנט: סגמנט שמור נשאר תקף גם כשהזמנים שלפניו זזו
            enc.stdin.write(to_yuv420(img, comp.noise, n + 1, fin, dz).tobytes())
            if n % 5 == 0:
                print(f'f{n}', flush=True)
        enc.stdin.close()
        if enc.wait(600) != 0:
            raise EngineError('קידוד הסגמנט נכשל: ' + err()[-240:])
    except BaseException:
        if enc.poll() is None:
            enc.kill()
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise
    finally:
        comp.close()
    os.replace(tmp, out)
    print('done', flush=True)


def render_frames(plan, wanted, on_frame):
    """פריימים בודדים (לתצוגה/בדיקה) בלי קידוד: on_frame(f, RGB uint8)"""
    for seg in plan['segments']:
        fs = [f for f in wanted if seg['f0'] <= f < seg['f1']]
        if not fs:
            continue
        comp = Composer(plan, seg)
        try:
            for f in fs:
                img, _, _ = comp.frame(f)
                on_frame(f, np.clip(img * 255 + 0.5, 0, 255).astype(np.uint8))
        finally:
            comp.close()


if __name__ == '__main__':
    render_segment(sys.argv[1], int(sys.argv[2]), sys.argv[3])
