# -*- coding: utf-8 -*-
"""
תוכנית הרינדור: רשת פריימים, ידיות וחלונות מעבר, התאמת צבע, טקסטים, כרטיס סיום וחלוקה לסגמנטים.
הכול JSON, כדי שכל תהליך רינדור יעבוד ממנו לבד ושהגיבוב של סגמנט יכלול בדיוק את מה שמשפיע עליו.
"""
import os

import numpy as np

from . import analysis, color, endcard, text as T
from .common import code_hash, digest, parse_color, log
from .edl import OVERLAPPED, frames, text_ref, transition_sec
from .frames import FrameMap, Geometry, zoom_at

RENDER_MODULES = ('common', 'bidi', 'color', 'compose', 'endcard', 'frames', 'text', 'transitions', 'edl')


# ---------- רשת הזמן ----------

def build_clips(edl, media):
    """שוטים על רשת הפריימים. media: src ← {'path','sha','probe'}"""
    fps, N = edl['fps'], frames(edl['durationSec'], edl['fps'])
    out = []
    for i, c in enumerate(edl['clips']):
        m = media[c['src']]
        pv = m['probe'].get('video')
        still = pv is None
        f0, f1 = frames(c['start'], fps), frames(c['end'], fps)
        if i == 0 and f0 == 1:
            f0 = 0
        if out and abs(f0 - out[-1]['f1']) == 1 and out[-1]['f1'] != f0:
            out[-1]['f1'] = f0
        out.append({
            'i': i, 'src': c['src'], 'path': m['path'], 'sha': m['sha'], 'still': still, 'video': pv, 'image': m['probe'].get('image'),
            'inSec': c['inSec'], 'f0': f0, 'f1': min(f1, N), 'kind': c['kind'], 'focus': c['focus'], 'zoom': c['zoom'], 'mode': 'auto',
            'matrix': None, 'finish': 0.0 if c['kind'] == 'motion' else 1.0, 'shotNumber': c['shotNumber'] or i + 1, 'shotId': c['shotId'],
            'holdOk': c['holdOk'], 'lock': c['lock'], 'grade': c['grade'], 'audio': c['audio'], 'avSync': c['audio']['role'] == 'dialogue',
            'transition': c['transition'], 'transSec': transition_sec(c), 'narration': c['narration'],
        })
    out = [c for c in out if c['f1'] > c['f0']]
    for i, c in enumerate(out):
        c['i'] = i
    return out, N


def fmap(c, fps):
    return FrameMap(c['video'], c['inSec'], fps, c['mode'], c['avSync'])


def handles(c, fps):
    if c['still']:
        return 90, 240
    m = fmap(c, fps)
    return m.head(), m.tail(c['f1'] - c['f0'])


def build_windows(edl, clips, issues):
    """
    חלון לכל מעבר: [w0, w1) סביב החיתוך c. מעבר חופף משתמש בחומר אמיתי מעבר לחיתוך (ידיות), מתקצר או זז אם אין מספיק,
    ונופל לחיתוך עם אזהרה כשאין — אף פעם לא פריים קפוא. חפיפה שכבר קיימת ב-EDL משמשת כחלון עצמו.
    """
    fps = edl['fps']
    out = []
    for i in range(1, len(clips)):
        a, b = clips[i - 1], clips[i]
        t = b['transition']
        kind, sec = t['type'], b['transSec']
        cut = b['f0']
        shot = b['shotNumber']
        ov = a['f1'] - cut
        if ov > 0:
            if kind in OVERLAPPED and ov >= 3:
                out.append({'i': i, 'type': kind, 'c': cut + ov // 2, 'w0': cut, 'w1': a['f1'], 'sfx': t.get('sfx', '')})
                continue
            if kind == 'cut':
                issues.warn('clips_overlap', f'שוט {a["shotNumber"]} ושוט {shot} חופפים ב-{ov / fps:.2f} שנ׳ בלי מעבר; נחתך בתחילת שוט {shot}', at=cut / fps, shot=shot)
            a['f1'] = cut
        if kind == 'cut':
            continue
        d = max(2, frames(sec, fps))
        la, lb = a['f1'] - a['f0'], b['f1'] - b['f0']
        if kind not in OVERLAPPED:
            left, right = min(d // 2, la // 2), min(d - d // 2, lb // 2)
            if left + right >= 4:
                out.append({'i': i, 'type': kind, 'c': cut, 'w0': cut - left, 'w1': cut + right, 'sfx': t.get('sfx', '')})
            continue
        head, tail = handles(b, fps)[0], handles(a, fps)[1]
        head, tail = max(0, min(head, la // 2)), max(0, min(tail, lb // 2))
        left = min(d // 2, head)
        right = min(d - left, tail)
        left = min(d - right, head)
        got = left + right
        least = min(d, max(4, int(round(0.3 * fps))))
        if got < least:
            issues.warn('transition_no_handles', f'למעבר אל שוט {shot} אין מספיק חומר מעבר לחיתוך ({got / fps:.2f} שנ׳ מתוך {sec:.2f}); הוחלף בחיתוך', at=cut / fps, shot=shot)
            continue
        if got < d - 1:
            issues.warn('transition_short', f'המעבר אל שוט {shot} קוצר ל-{got / fps:.2f} שנ׳ כי אין עוד חומר בקליפים', at=cut / fps, shot=shot)
        out.append({'i': i, 'type': kind, 'c': cut, 'w0': cut - left, 'w1': cut + right, 'sfx': t.get('sfx', '')})
    # חלונות שנוגעים זה בזה (שוט קצר עם מעבר משני צדדיו): מצמצמים לאמצע
    for x, y in zip(out, out[1:]):
        if x['w1'] > y['w0']:
            mid = (x['w1'] + y['w0']) // 2
            x['w1'], y['w0'] = max(x['w0'] + 2, mid), min(y['w1'] - 2, mid)
    return out


# ---------- ניתוח וצבע ----------

def used_range(c, fps, windows):
    """(אינדקס ראשון, אחרון) במקור, כולל הידיות של המעברים"""
    m = fmap(c, fps)
    k0, k1 = 0, c['f1'] - c['f0'] - 1
    for w in windows:
        if w['i'] == c['i']:
            k0 = min(k0, w['w0'] - c['f0'])
        elif w['i'] == c['i'] + 1:
            k1 = max(k1, w['w1'] - c['f0'] - 1)
    return m.get(k0)[0], min(m.n - 1, m.get(k1)[0] + 1)


def analyze_clips(clips, windows, fps, cache, pool, on=None, fps_mode='auto'):
    """ניתוח לכל שוט במקביל; קובע native / interp / nearest. מחזיר {i: ניתוח}"""
    res = {}

    def one(c):
        n0, n1 = used_range(c, fps, windows)
        need = fmap(c, fps).step == 0
        return c['i'], analysis.analyze_range(c['path'], c['sha'], c['video'], n0, n1, cache, need), need

    jobs = [pool.submit(one, c) for c in clips if not c['still']]
    for k, j in enumerate(jobs):
        i, an, need = j.result()
        res[i] = an
        c = clips[i]
        c['mode'] = 'native' if not need else (fps_mode if fps_mode in ('interp', 'nearest') else analysis.fps_mode(an))
        if on:
            on((k + 1) / len(jobs))
    for c in clips:
        if c['still']:
            c['mode'] = 'native'
    return res


def clip_span(c, an, fps):
    """אינדקסים בתוך an['frames'] של הפריימים שעל המסך (בלי ידיות)"""
    m = fmap(c, fps)
    n0 = int(an['n0'])
    a, b = m.get(0)[0] - n0, m.get(c['f1'] - c['f0'] - 1)[0] - n0
    top = len(an['frames']) - 1
    return max(0, min(a, top)), max(0, min(b, top))


def grade_clips(edl, clips, ans, issues):
    """מטריצת צבע לכל שוט: התאמה לייחוס (grade.matchTo) ואז גרייד גלובלי"""
    fps = edl['fps']
    stats = {}
    for c in clips:
        if c['i'] in ans:
            stats[c['i']] = analysis.color_stats(ans[c['i']], *clip_span(c, ans[c['i']], fps))
    film = [stats[c['i']] for c in clips if c['i'] in stats and c['kind'] != 'motion']
    med = (np.median([s[0] for s in film], 0), np.median([s[1] for s in film], 0)) if film else None
    g = color.grade_params(edl['grade'])
    sat = color.saturation_matrix(g['sat']) if abs(g['sat'] - 1) > 1e-4 else None
    for c in clips:
        if c['finish'] == 0.0 or c['i'] not in stats:
            continue
        m = None
        gr = c['grade']
        if gr and gr['strength'] > 0:
            to = gr['matchTo'].strip()
            ref = None
            if to == 'film':
                ref = med
            else:
                key = to[5:] if to.startswith('shot:') else to
                t = next((x for x in clips if x['shotId'] == key or str(x['shotNumber']) == key), None)
                if t is not None and t['i'] in stats:
                    ref = stats[t['i']]
                    if t is c:
                        ref = None
                else:
                    issues.warn('grade_ref_missing', f'שוט {c["shotNumber"]}: שוט הייחוס לצבע ({to}) לא נמצא', shot=c['shotNumber'])
            if ref is not None:
                m = color.match_matrix(stats[c['i']], ref, gr['strength'])
        if sat is not None:
            m = color.compose(sat, m) if m is not None else sat
        c['matrix'] = None if m is None else [[round(float(v), 6) for v in r] for r in m]
    return stats, {'curve': g['curve'], 'gamma': g['gamma']}


# ---------- טקסט ----------

def fonts_for(edl, issues=None):
    cs = edl['captionStyle']
    out = {}
    for role, weight in (('caption', cs['weight']), ('extrabold', 'extrabold'), ('bold', 'bold')):
        p, exact = T.find_font(cs['font'], weight)
        if p is None:
            p, exact = T.find_font('Assistant', weight)
        out[role] = p
        if issues is not None and role == 'caption' and edl['captionMode'] == 'burn' and edl['captions']:
            if p is None:
                issues.fail('font_missing', f'הפונט {cs["font"]} ולא אף פונט עברי אחר נמצאים במחשב הרינדור')
            elif not exact:
                issues.warn('font_fallback', f'הפונט {cs["font"]} לא נמצא במחשב הרינדור; הכתוביות ב-{os.path.basename(p)}')
    return out


def region_luma(clips, ans, fps, W, H, box, fa, fb):
    """בהירות (0–1, אחוזון 80) של אזור בפריים בין שני פריימים, מהפרוקסי של השוט שמתחתיו"""
    vals = []
    for f in np.unique(np.linspace(fa, max(fa, fb - 1), 3).round().astype(int)):
        c = next((c for c in clips if c['f0'] <= f < c['f1']), None)
        if c is None or c['i'] not in ans:
            continue
        an = ans[c['i']]
        fr = an['frames']
        idx = min(len(fr) - 1, max(0, fmap(c, fps).get(int(f) - c['f0'])[0] - int(an['n0'])))
        sw, sh = c['video']['w'] * c['video'].get('sar', 1.0), c['video']['h']
        geo = Geometry(sw, sh, W, H, c['focus'])
        k, x0, y0 = geo.window(1.0)
        ph, pw = fr.shape[1:3]
        sx, sy = pw / geo.sw, ph / geo.sh
        a0, b0 = int((box[0] + x0) / k * sx), int((box[1] + y0) / k * sy)
        a1, b1 = int(np.ceil((box[2] + x0) / k * sx)), int(np.ceil((box[3] + y0) / k * sy))
        reg = fr[idx][max(0, b0):max(1, b1), max(0, a0):max(1, a1)]
        if reg.size:
            # רקע עמוס עם נקודות בהירות מסתיר טקסט לבן גם כשהממוצע בינוני: אחוזון 80 ולא ממוצע
            vals.append(float(np.percentile(reg.astype(np.float32) / 255.0 @ color.LUMA, 80)))
    return float(np.mean(vals)) if vals else None


def plan_text(edl, clips, ans, W, H, issues, report=True):
    """כתוביות צרובות וכרטיסי טקסט: גודל סופי, שורות, תיבות דיו, חוזק הצל לפי הרקע"""
    fps = edl['fps']
    ref = text_ref(W, H)
    fonts = fonts_for(edl, issues if report else None)
    cs = edl['captionStyle']
    max_w = W * (1 - 2 * T.SAFE_SIDE)
    caps, cards = [], []

    def note(kind, block, at, txt, box):
        if not report and block.status != 'overflow':
            return
        name = 'כתובית' if kind == 'caption' else 'כרטיס טקסט'
        if block.status == 'overflow':
            issues.fail(f'{kind}_overflow', f'{name} לא נכנסת לפריים {W}x{H} גם אחרי הקטנה: "{txt[:40]}"', at=at)
        elif block.status == 'shrunk':
            issues.warn(f'{kind}_shrunk', f'{name} הוקטנה כדי להיכנס: "{txt[:40]}"', at=at)
        elif block.status == 'two_lines' and kind == 'caption':
            issues.warn('caption_two_lines', f'כתובית בשתי שורות: "{txt[:40]}"', at=at)
        m = 0.05
        if block.status != 'overflow' and (box[0] < W * m - 0.5 or box[2] > W * (1 - m) + 0.5 or box[1] < H * m - 0.5 or box[3] > H * (1 - m) + 0.5):
            issues.fail(f'{kind}_unsafe', f'{name} חורגת מהשוליים הבטוחים: "{txt[:40]}"', at=at)
        if block.missing:
            issues.warn('glyph_missing', f'{name}: תווים שאין בפונט ({" ".join(block.missing)[:20]})', at=at)

    if edl['captionMode'] == 'burn' and fonts['caption']:
        px = T.fit_px(cs['sizePct'], W, H, ref)
        stroke = cs['stroke'] * W / 1080.0 if W < H else cs['stroke'] * H / 1080.0
        for c in edl['captions']:
            f0, f1 = frames(c['start'], fps), frames(c['end'], fps)
            if f1 <= f0:
                continue
            b = T.Block(c['text'], fonts['caption'], px, max_w, 'center', 2)
            if not any(ln.glyphs for ln in b.lines):
                continue
            cx, cy = W / 2, cs['yPct'] / 100 * H
            _, box = T.render_block(b, cx, cy, shadow=0)
            lum = region_luma(clips, ans, fps, W, H, box, f0, f1)
            strong = 0.0 if lum is None else max(0.0, min(1.0, (lum - 0.52) / 0.28))
            note('caption', b, c['start'], c['text'], box)
            caps.append({'f0': f0, 'f1': f1, 'text': c['text'], 'px': b.px, 'cx': cx, 'cy': cy, 'maxW': max_w, 'strong': round(strong, 2), 'box': [round(v, 1) for v in box],
                         'status': b.status, 'rows': len(b.lines), 'bg': None if lum is None else round(lum, 3), 'stroke': round(stroke, 2), 'shadow': cs['shadow'], 'font': fonts['caption']})
    if fonts['extrabold']:
        for c in edl['cards']:
            f0, f1 = frames(c['start'], fps), frames(c['end'], fps)
            if f1 <= f0:
                continue
            px = T.fit_px(c['sizePct'], W, H, ref)
            b = T.Block(c['text'], fonts['extrabold'], px, max_w, 'right', 2)
            if not any(ln.glyphs for ln in b.lines):
                continue
            cx, cy = W / 2, c['yPct'] / 100 * H
            _, box = T.render_block(b, cx, cy, shadow=0)
            lum = region_luma(clips, ans, fps, W, H, box, f0, f1)
            strong = 0.0 if lum is None else max(0.0, min(1.0, (lum - 0.52) / 0.28))
            note('card', b, c['start'], c['text'], box)
            cards.append({'f0': f0, 'f1': f1, 'text': c['text'], 'px': b.px, 'cx': cx, 'cy': cy, 'maxW': max_w, 'strong': round(strong, 2), 'box': [round(v, 1) for v in box], 'status': b.status, 'rows': len(b.lines), 'font': fonts['extrabold']})
    return caps, cards, fonts


# ---------- כרטיס סיום ושכבות ----------

def plan_endcard(edl, media, clips, N, W, H, fonts, out, issues, report=True):
    ec = edl['endCard']
    if not ec:
        return None
    fps = edl['fps']
    f0 = frames(ec['startSec'], fps)
    fade = frames(ec['fadeSec'], fps)
    last = clips[-1]
    tail = max(0, handles(last, fps)[1])
    # הכרטיס נכנס בפייד מעל השוט האחרון: צריך שוט חי מתחתיו לכל הפייד
    room = last['f1'] - f0
    if room < fade:
        use = min(fade - max(0, room), tail) if room >= 0 else 0
        if room + use < fade:
            new = max(last['f0'] + frames(0.5, fps), last['f1'] + tail - fade)
            if report and new < f0:
                issues.warn('endcard_moved', f'כרטיס הסיום הוקדם ב-{(f0 - new) / fps:.2f} שנ׳ כדי שייכנס בפייד מעל השוט האחרון', at=new / fps)
            f0 = min(f0, new)
    f0 = max(0, min(f0, N - 1))
    if report and fade == 0:
        issues.warn('endcard_hard', 'כרטיס הסיום נכנס בחיתוך במקום בפייד', at=f0 / fps)
    card = {'f0': f0, 'fade': fade, 'fadeSec': fade / fps, 'durationSec': (N - f0) / fps, 'background': ec['background'], 'color': ec['color'], 'lines': ec['lines'], 'src': None, 'logo': None, 'logoBox': None, 'layout': {'logo': None, 'lines': []}}
    if ec['src'] and ec['src'] in media:
        m = media[ec['src']]
        card['src'] = {'path': m['path'], 'sha': m['sha'], 'video': m['probe'].get('video'), 'image': m['probe'].get('image')}
        if report and not m['probe'].get('video'):
            issues.warn('endcard_static', 'כרטיס הסיום הוא תמונה: בלי לוגו מונפש', at=f0 / fps)
        return card
    logo = info = None
    if ec['logo'] and ec['logo'] in media:
        m = media[ec['logo']]
        logo, info = endcard.load_logo(m['path'], out)
        if logo is None:
            issues.fail('endcard_logo', {'svg': 'הלוגו הוא SVG ואין דפדפן במחשב הרינדור שימיר אותו', 'empty': 'קובץ הלוגו ריק'}.get(info, 'קובץ הלוגו לא נקרא'), at=f0 / fps)
            info = None
        else:
            card['logo'] = {'path': m['path'], 'sha': m['sha']}
            card['logoBox'] = info['box']
            bg = np.float64(parse_color(ec['background'])) / 255
            ink = logo[..., :3][logo[..., 3] > 0.5] if not info['opaque'] else logo[..., :3].reshape(-1, 3)
            box_same = info['box'] is not None and np.abs(np.float64(info['box']) - bg).max() < 0.06
            if info['opaque'] and not box_same and report:
                issues.warn('logo_box', 'ללוגו יש רקע אטום בצבע אחר מהכרטיס: ייראה כמלבן', at=f0 / fps)
            con = endcard.contrast(ink, bg) if len(ink) else np.zeros(1)
            if float((con > 1.5).mean()) < 0.04:
                issues.fail('endcard_logo_invisible', 'הלוגו כמעט בצבע הרקע של כרטיס הסיום ולא ייראה', at=f0 / fps)
            elif report and float((con > 1.5).mean()) < 0.25:
                issues.warn('endcard_logo_low_contrast', 'חלק גדול מהלוגו כמעט בצבע הרקע של כרטיס הסיום', at=f0 / fps)
    if not logo is None or ec['lines']:
        if ec['lines'] and not fonts['extrabold']:
            issues.fail('font_missing', 'אין פונט עברי במחשב הרינדור לשורות כרטיס הסיום')
            ec = {**ec, 'lines': []}
        card['layout'] = endcard.layout({**ec, 'lines': ec['lines']}, logo, info, W, H, fonts)
        for ln in card['layout']['lines']:
            if ln['status'] == 'overflow':
                issues.fail('endcard_overflow', f'שורה בכרטיס הסיום לא נכנסת ({W}x{H}): "{ln["text"][:40]}"', at=f0 / fps)
            elif ln['status'] == 'shrunk' and report:
                issues.warn('endcard_shrunk', f'שורה בכרטיס הסיום הוקטנה: "{ln["text"][:40]}"', at=f0 / fps)
        if report:
            L = card['layout']['logo']
            if L and L['w'] < 0.2 * W and L['h'] < 0.06 * H:
                issues.warn('logo_low_res', f'הלוגו קטן ברזולוציה שלו ({int(L["w"])} פיקסל): מוצג קטן כדי לא למרוח אותו', at=f0 / fps)
            con = float(endcard.contrast(np.float64(parse_color(ec['color'], (17, 17, 17))) / 255, np.float64(parse_color(ec['background'])) / 255))
            if ec['lines'] and con < 3:
                issues.fail('endcard_text_contrast', f'הטקסט בכרטיס הסיום כמעט לא נראה על הרקע (ניגודיות {con:.1f})', at=f0 / fps)
            if card['layout']['total'] > 0.62 * H:
                issues.warn('endcard_crowded', 'כרטיס הסיום עמוס', at=f0 / fps)
    else:
        issues.fail('endcard_empty', 'כרטיס הסיום ריק: אין לוגו, שורות או קובץ', at=f0 / fps)
    return card


def plan_overlays(edl, media, N):
    fps = edl['fps']
    out = []
    for o in edl['overlays']:
        m = media.get(o['src'])
        if not m:
            continue
        f0, f1 = frames(o['start'], fps), min(N, frames(o['end'], fps))
        if f1 <= f0:
            continue
        last = f1 >= N - 1
        out.append({'path': m['path'], 'sha': m['sha'], 'video': m['probe'].get('video'), 'image': m['probe'].get('image'), 'f0': f0, 'f1': N if last else f1, 'x': o['x'], 'y': o['y'], 'w': o['w'],
                    'opacity': o['opacity'], 'fadeIn': o['fadeIn'], 'fadeOut': 0.0 if last else o['fadeOut'], 'z': o['z'], 'kind': o['kind']})
    return out


# ---------- סגמנטים ----------

def build_segments(clips, windows, card, N, fps, max_sec=0.0):
    """גבולות: תחילת חלון המעבר (או החיתוך) לכל שוט; כרטיס הסיום אחרי הפייד הוא סגמנט נפרד"""
    by = {w['i']: w for w in windows}
    bounds = [0]
    for c in clips[1:]:
        b = by[c['i']]['w0'] if c['i'] in by else c['f0']
        if b > bounds[-1]:
            bounds.append(b)
    full = card['f0'] + card['fade'] if card else None
    if full is not None and full < N:
        bounds = [b for b in bounds if b < full] + [full]
    bounds = [b for b in bounds if b < N] + [N]
    return [{'id': i, 'f0': a, 'f1': b} for i, (a, b) in enumerate(zip(bounds, bounds[1:])) if b > a]


def seg_key(plan, seg, code):
    """מה שמשפיע על הסגמנט, יחסית לתחילתו: הזזה של שוטים קודמים לא מבטלת אותו"""
    a, b = seg['f0'], seg['f1']
    rel = lambda o: {**{k: v for k, v in o.items() if k not in ('path', 'video', 'image', 'i', 'c', 'shotNumber', 'shotId', 'src', 'sfx', 'audio', 'grade', 'transition', 'transSec', 'narration', 'holdOk', 'lock')}, 'f0': o['f0'] - a, 'f1': o['f1'] - a}
    used = set()
    wins = []
    for w in plan['windows']:
        if w['w0'] < b and w['w1'] > a:
            wins.append({'type': w['type'], 'w0': w['w0'] - a, 'w1': w['w1'] - a, 'c': w['c'] - a, 'A': plan['clips'][w['i'] - 1]['sha'], 'B': plan['clips'][w['i']]['sha']})
            used |= {w['i'] - 1, w['i']}
    card = plan['endcard']
    covered = card and card['f0'] + card['fade'] <= a
    if not covered:
        for c in plan['clips']:
            if c['f0'] < b and c['f1'] > a:
                used.add(c['i'])
        used.add(max((c['i'] for c in plan['clips'] if c['f0'] <= a), default=0))
    k = {'code': code, 'size': [plan['W'], plan['H']], 'fps': plan['fps'], 'n': b - a, 'finish': plan['finish'], 'brand': plan['brand'], 'dark': plan['dark'],
         'clips': [rel(plan['clips'][i]) for i in sorted(used) if i < len(plan['clips'])], 'wins': wins,
         'ov': [rel(o) for o in plan['overlays'] if o['f0'] < b and o['f1'] > a],
         'caps': [rel(o) for o in plan['captions'] if o['f0'] < b and o['f1'] > a], 'cards': [rel(o) for o in plan['cards'] if o['f0'] < b and o['f1'] > a], 'card': None}
    if card and card['f0'] < b:
        k['card'] = {**{x: y for x, y in card.items() if x not in ('src', 'logo')}, 'f0': card['f0'] - a, 'srcSha': (card['src'] or {}).get('sha'), 'logoSha': (card['logo'] or {}).get('sha')}
        k['fontSha'] = plan['fontStamp']
    if k['caps'] or k['cards']:
        k['fontSha'] = plan['fontStamp']
    return digest(k, 32)


def finalize(plan):
    plan['segments'] = build_segments(plan['clips'], plan['windows'], plan['endcard'], plan['N'], plan['fps'])
    code = code_hash(*RENDER_MODULES)
    for s in plan['segments']:
        s['key'] = seg_key(plan, s, code)
    return plan


def base_plan(edl, media, clips, windows, N, ans, curve, out, issues, W, H, ident='main', report=True):
    """תוכנית מלאה לגודל פריים נתון (הסרט הראשי, 4K או גרסת יחס)"""
    caps, cards, fonts = plan_text(edl, clips, ans, W, H, issues, report)
    card = plan_endcard(edl, media, clips, N, W, H, fonts, out, issues, report)
    sample = [a['frames'][::max(1, len(a['frames']) // 4)].reshape(-1, 3) for i, a in sorted(ans.items())]
    dark = color.dark_tone(np.concatenate(sample).astype(np.float32) / 255.0) if sample else [0.06, 0.06, 0.07]
    brand = parse_color(edl['brandColor'], None)
    brand = [round(v / 255.0, 4) for v in brand] if brand else [round(v, 4) for v in dark]
    stamp = {}
    for r, p in fonts.items():
        if p:
            st = os.stat(p)
            stamp[r] = [os.path.basename(p), st.st_size]
    plan = {
        'ident': ident, 'W': W, 'H': H, 'fps': edl['fps'], 'N': N, 'clips': clips, 'windows': windows, 'captions': caps, 'cards': cards, 'endcard': card,
        'overlays': plan_overlays(edl, media, N), 'finish': {**curve, 'vignette': edl['grade']['vignette'], 'grain': edl['grade']['grain']},
        'brand': brand, 'dark': dark, 'fonts': fonts, 'fontStamp': stamp, 'outDir': os.path.abspath(out),
    }
    return finalize(plan)


def source_resolution(clips, windows, W, H, issues):
    """אזהרות רזולוציה וחיתוך לכל שוט"""
    for c in clips:
        if c['still']:
            continue
        sw, sh = c['video']['w'] * c['video'].get('sar', 1.0), c['video']['h']
        z = max(zoom_at(c['zoom'], 0), zoom_at(c['zoom'], 1))
        g = Geometry(sw, sh, W, H, c['focus'])
        if g.upscale * z > 1.35:
            issues.warn('low_res_source', f'שוט {c["shotNumber"]}: הקליפ {c["video"]["w"]}x{c["video"]["h"]} מוגדל פי {g.upscale * z:.2f}', shot=c['shotNumber'], level='shot', scale=round(g.upscale * z, 3))
        if g.cropped > 0.34:
            issues.warn('heavy_crop', f'שוט {c["shotNumber"]}: {g.cropped * 100:.0f}% מהפריים נחתך כדי להתאים ליחס {W}x{H}', shot=c['shotNumber'], level='shot')


def describe_modes(clips):
    out = []
    for c in clips:
        if c['mode'] != 'native' and not c['still']:
            out.append(f'{c["shotNumber"]}:{c["mode"]}({c["video"]["fps"]:.2f})')
    if out:
        log('fps:', ' '.join(out))
    return out
