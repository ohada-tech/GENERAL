# -*- coding: utf-8 -*-
"""EDL: ברירות המחדל של shared/src/edl.ts (הקלט יכול להיות חלקי), מקורות, ותזמון לפי פריימים."""
import math
import os

from .common import EngineError, clamp

TRANSITIONS = ('cut', 'dissolve', 'fadeblack', 'fadewhite', 'slideleft', 'slideup', 'smooth', 'zoom', 'whip', 'wipe', 'flash', 'split')
# מעברים ששני השוטים נראים בהם יחד: צריכים חומר אמיתי מעבר לנקודת החיתוך (אף פעם לא פריים קפוא)
OVERLAPPED = ('dissolve', 'slideleft', 'slideup', 'smooth')
TRANSITION_SEC = {'dissolve': 0.6, 'fadeblack': 0.7, 'fadewhite': 0.7, 'slideleft': 0.5, 'slideup': 0.5, 'smooth': 0.6, 'zoom': 0.5, 'whip': 0.5, 'wipe': 0.64, 'flash': 0.5, 'split': 0.66}
# עוצמה יחסית לקריינות לפי תפקיד (זהה ל-SFX_ROLES בצד השרת)
SFX_ROLES = {'whoosh': -24, 'hit': -18, 'ui': -20, 'foley': -14, 'bed': -24}
EXPORTS = ('master', '4k', 'phone', 'nomusic', 'stems', 'srt', 'sheets', 'capcut')
MIN_SHOT_SEC = 2.0
MUSIC_FADE_OUT_SEC = 2.0
VO_CUT_FLOOR_DB = -65.0


def _f(v, d, lo=None, hi=None):
    try:
        x = float(v)
        if not math.isfinite(x):
            x = d
    except (TypeError, ValueError):
        x = d
    if x is None:
        return None
    if lo is not None:
        x = max(lo, x)
    if hi is not None:
        x = min(hi, x)
    return x


def _s(v, d=''):
    return v if isinstance(v, str) else d


def _d(v):
    return v if isinstance(v, dict) else {}


def _l(v):
    return v if isinstance(v, (list, tuple)) else []


def _pair(v, d):
    v = _l(v)
    return [_f(v[0], d[0], 0, 1), _f(v[1], d[1], 0, 1)] if len(v) >= 2 else list(d)


def norm_clip(c, i):
    c = _d(c)
    a, g, z, t = _d(c.get('audio')), c.get('grade'), c.get('zoom'), _d(c.get('transition'))
    ttype = t.get('type') if t.get('type') in TRANSITIONS else 'cut'
    zoom = None
    if isinstance(z, dict):
        zoom = {'from': _f(z.get('from'), 1.0, 1.0, 1.4), 'to': _f(z.get('to'), 1.0, 1.0, 1.4)}
        if abs(zoom['from'] - 1) < 1e-4 and abs(zoom['to'] - 1) < 1e-4:
            zoom = None
    return {
        'shotId': _s(c.get('shotId')), 'shotNumber': int(_f(c.get('shotNumber'), 0, 0)), 'src': _s(c.get('src')),
        'inSec': _f(c.get('inSec'), 0.0, 0.0), 'start': _f(c.get('start'), 0.0, 0.0), 'end': _f(c.get('end'), 0.0, 0.0),
        'sourceSec': _f(c.get('sourceSec'), None, 0.0) if c.get('sourceSec') is not None else None,
        'kind': c.get('kind') if c.get('kind') in ('clip', 'motion', 'still') else 'clip', 'narration': _s(c.get('narration')),
        'audio': {'role': a.get('role') if a.get('role') in ('mute', 'ambience', 'dialogue') else 'mute', 'gainDb': _f(a.get('gainDb'), -16.0, -60, 12),
                  'env': sorted([[_f(p[0], 0.0, 0), _f(p[1], -16.0, -60, 12)] for p in _l(a.get('env')) if len(_l(p)) >= 2])},
        'focus': _pair(c.get('focus'), (0.5, 0.5)), 'zoom': zoom,
        'grade': {'matchTo': _s(g.get('matchTo')), 'strength': _f(g.get('strength'), 0.7, 0, 1)} if isinstance(g, dict) and _s(g.get('matchTo')) else None,
        'holdOk': bool(c.get('holdOk')), 'lock': [x for x in _l(c.get('lock')) if isinstance(x, str)],
        'transition': {'type': ttype if i else 'cut', 'sec': _f(t.get('sec'), 0.0, 0, 1.5), 'sfx': _s(t.get('sfx'))},
    }


def norm_edl(e):
    if not isinstance(e, dict):
        raise EngineError('תוכנית העריכה (EDL) חסרה')
    w, h, fps, dur = _f(e.get('width'), 0), _f(e.get('height'), 0), _f(e.get('fps'), 30, 12, 60), _f(e.get('durationSec'), 0)
    if not w or not h or w < 64 or h < 64:
        raise EngineError('בתוכנית העריכה חסר גודל פריים')
    if not dur or dur <= 0:
        raise EngineError('בתוכנית העריכה חסר אורך סרט')
    clips = [norm_clip(c, i) for i, c in enumerate(sorted([c for c in _l(e.get('clips')) if isinstance(c, dict)], key=lambda c: _f(c.get('start'), 0.0)))]
    if not clips:
        raise EngineError('אין שוטים בתוכנית העריכה')
    v, m, cs, ec, gr, ld = e.get('voice'), e.get('music'), _d(e.get('captionStyle')), e.get('endCard'), _d(e.get('grade')), _d(e.get('loudness'))
    voice = None
    if isinstance(v, dict) and _s(v.get('src')):
        voice = {'src': v['src'], 'startSec': _f(v.get('startSec'), 0.0, 0), 'durationSec': _f(v.get('durationSec'), None) if v.get('durationSec') is not None else None, 'gainDb': _f(v.get('gainDb'), 0.0, -60, 24),
                 'words': [{'text': _s(x.get('text')), 'start': _f(x.get('start'), 0.0, 0), 'end': _f(x.get('end'), 0.0, 0)} for x in _l(v.get('words')) if isinstance(x, dict) and _s(x.get('text')).strip()],
                 'pieces': [[_f(p[0], 0.0, 0), _f(p[1], 0.0, 0), _f(p[2], 0.0, 0)] for p in _l(v.get('pieces')) if len(_l(p)) >= 3 and _f(p[1], 0) > _f(p[0], 0)]}
    music = None
    if isinstance(m, dict) and _s(m.get('src')):
        music = {'src': m['src'], 'underVoiceDb': _f(m.get('underVoiceDb'), 16.0, 6, 30), 'gainDb': _f(m.get('gainDb'), -16.0, -60, 24), 'duckDb': _f(m.get('duckDb'), 6.0, 0, 24),
                 'startSec': _f(m.get('startSec'), 0.0, 0), 'fadeInSec': _f(m.get('fadeInSec'), 0.4, 0, 5), 'fadeOutSec': _f(m.get('fadeOutSec'), 2.0, 0, 10), 'licence': _s(m.get('licence')),
                 'candidates': [{'src': _s(c.get('src')), 'label': _s(c.get('label'))} for c in _l(m.get('candidates')) if isinstance(c, dict) and _s(c.get('src'))]}
    endcard = None
    if isinstance(ec, dict):
        endcard = {'startSec': _f(ec.get('startSec'), max(0.0, dur - 4), 0), 'durationSec': _f(ec.get('durationSec'), 4.0, 0.5, 12), 'overlapSec': _f(ec.get('overlapSec'), 0.6, 0, 1.5), 'fadeSec': _f(ec.get('fadeSec'), 0.5, 0, 1.5),
                   'background': _s(ec.get('background')) or '#FFFFFF', 'color': _s(ec.get('color')) or '#111111', 'logo': _s(ec.get('logo')), 'lines': [x.strip() for x in _l(ec.get('lines')) if isinstance(x, str) and x.strip()][:3], 'src': _s(ec.get('src'))}
    fps_i = int(round(fps))
    out = {
        'version': 1, 'projectId': _s(e.get('projectId')), 'title': _s(e.get('title')), 'language': _s(e.get('language')) or 'he',
        'width': int(w) // 2 * 2, 'height': int(h) // 2 * 2, 'fps': fps_i, 'durationSec': dur, 'clips': clips, 'voice': voice, 'music': music,
        'sfx': [{'src': _s(s.get('src')), 'atSec': _f(s.get('atSec'), 0.0, 0), 'gainDb': _f(s.get('gainDb'), None) if s.get('gainDb') is not None else None,
                 'role': s.get('role') if s.get('role') in SFX_ROLES else 'foley', 'label': _s(s.get('label'))} for s in _l(e.get('sfx')) if isinstance(s, dict) and _s(s.get('src'))],
        'captionMode': 'burn' if e.get('captionMode') == 'burn' else 'off',
        'captions': sorted([{'start': _f(c.get('start'), 0.0, 0), 'end': _f(c.get('end'), 0.0, 0), 'text': _s(c.get('text')).strip()} for c in _l(e.get('captions')) if isinstance(c, dict) and _s(c.get('text')).strip()], key=lambda c: c['start']),
        'captionStyle': {'font': _s(cs.get('font')) or 'Assistant', 'sizePct': _f(cs.get('sizePct'), 4.4, 1, 12), 'weight': cs.get('weight') if cs.get('weight') in ('regular', 'semibold', 'bold') else 'bold',
                         'yPct': _f(cs.get('yPct'), 67.0, 5, 95), 'maxWords': int(_f(cs.get('maxWords'), 3, 1, 8)), 'stroke': _f(cs.get('stroke'), 0.0, 0, 12), 'shadow': _f(cs.get('shadow'), 0.55, 0, 1)},
        'cards': [{'start': _f(c.get('start'), 0.0, 0), 'end': _f(c.get('end'), 0.0, 0), 'text': _s(c.get('text')).strip(), 'yPct': _f(c.get('yPct'), 50.0, 5, 95), 'sizePct': _f(c.get('sizePct'), 6.0, 1, 16)} for c in _l(e.get('cards')) if isinstance(c, dict) and _s(c.get('text')).strip()],
        'overlays': [{'src': _s(o.get('src')), 'start': _f(o.get('start'), 0.0, 0), 'end': _f(o.get('end'), 0.0, 0), 'x': _f(o.get('x'), 0.5, -0.5, 1.5), 'y': _f(o.get('y'), 0.5, -0.5, 1.5), 'w': _f(o.get('w'), 0.5, 0.01, 2),
                      'opacity': _f(o.get('opacity'), 1.0, 0, 1), 'fadeIn': _f(o.get('fadeIn'), 0.25, 0, 2), 'fadeOut': _f(o.get('fadeOut'), 0.25, 0, 2), 'z': int(_f(o.get('z'), 10, 0, 50)),
                      'kind': o.get('kind') if o.get('kind') in ('title', 'legal', 'logo', 'screen', 'alpha') else 'title'} for o in _l(e.get('overlays')) if isinstance(o, dict) and _s(o.get('src'))],
        'endCard': endcard,
        'grade': {'preset': gr.get('preset') if gr.get('preset') in ('none', 'subtle') else 'subtle', 'contrast': _f(gr.get('contrast'), 1.03, 0.8, 1.3), 'saturation': _f(gr.get('saturation'), 1.03, 0, 2),
                  'gamma': _f(gr.get('gamma'), 1.0, 0.5, 2), 'grain': _f(gr.get('grain'), 3.0, 0, 20), 'vignette': _f(gr.get('vignette'), 0.0, 0, 1)},
        'loudness': {'lufs': _f(ld.get('lufs'), -14.0, -30, -8), 'peakDb': _f(ld.get('peakDb'), -1.0, -6, 0)},
        'brandColor': _s(e.get('brandColor')),
        'variants': [{'id': ''.join(ch for ch in _s(x.get('id')) if ch.isalnum() or ch in '-_')[:12] or f'v{k + 1}', 'width': int(_f(x.get('width'), 0)) // 2 * 2, 'height': int(_f(x.get('height'), 0)) // 2 * 2} for k, x in enumerate(_l(e.get('variants'))) if isinstance(x, dict) and _f(x.get('width'), 0) >= 64 and _f(x.get('height'), 0) >= 64],
        'exports': [x for x in (_l(e.get('exports')) or ['master', 'srt', 'sheets']) if x in EXPORTS],
    }
    out['overlays'].sort(key=lambda o: o['z'])
    return out


def source_list(edl):
    """כל המקורות שהעריכה צריכה: [(src, סוג, תפקיד)]. מועמדי מוזיקה הם רשות"""
    out = []

    def add(src, kind, role):
        if src and not any(o[0] == src for o in out):
            out.append((src, kind, role))

    for c in edl['clips']:
        add(c['src'], 'image' if c['kind'] == 'still' else 'video', 'clip')
    if edl['voice']:
        add(edl['voice']['src'], 'audio', 'voice')
    if edl['music']:
        add(edl['music']['src'], 'audio', 'music')
        for c in edl['music']['candidates']:
            add(c['src'], 'audio', 'candidate')
    for s in edl['sfx']:
        add(s['src'], 'audio', 'sfx')
    for o in edl['overlays']:
        add(o['src'], 'image', 'overlay')
    if edl['endCard']:
        add(edl['endCard']['src'], 'video', 'endcard')
        add(edl['endCard']['logo'], 'image', 'logo')
    return out


def resolve_src(src, files):
    """נתיב מקומי של מקור, או None"""
    p = (files or {}).get(src)
    if not p and src.startswith('file:'):
        p = src[5:]
        if p.startswith('///'):
            p = p[3:]
    return os.path.abspath(p) if p else None


def transition_sec(c):
    t = c['transition']
    return 0.0 if t['type'] == 'cut' else (t['sec'] or TRANSITION_SEC[t['type']])


def text_ref(w, h):
    """
    הגובה שאליו מתייחסים גדלי הטקסט: sizePct הוא אחוז מגובה הפריים ב-9:16 (4.4% = 84 פיקסל ב-1080x1920).
    ביחסים אחרים הטקסט נשאר קריא: לא יורד יחד עם הגובה ולא חורג מהרוחב.
    """
    return min(h * 1.25, w * 16 / 9)


def voice_map(voice):
    """קטעי הקריינות: [(מ, עד, איפה בטיימליין)]; בלי חיתוכים זה הקובץ כולו"""
    if voice['pieces']:
        return [tuple(p) for p in voice['pieces']]
    return [(0.0, voice['durationSec'] if voice['durationSec'] else None, voice['startSec'])]


def words_to_timeline(voice):
    """
    זמני המילים מהמקור לטיימליין לפי הקטעים. מילה שנחתכה (לא כולה בתוך קטע אחד) חוזרת עם cut=True.
    בלי קטעים: הסטה של startSec.
    """
    out = []
    pieces = voice_map(voice)
    for w in voice['words']:
        hit = None
        for a, b, at in pieces:
            if w['start'] >= a - 0.02 and (b is None or w['end'] <= b + 0.02):
                hit = at + (w['start'] - a), at + (w['end'] - a)
                break
        if hit:
            out.append({'text': w['text'], 'start': hit[0], 'end': hit[1], 'cut': False})
        else:
            part = next(((a, b, at) for a, b, at in pieces if w['end'] > a and (b is None or w['start'] < b)), None)
            if part:
                a, b, at = part
                s = max(w['start'], a)
                e = w['end'] if b is None else min(w['end'], b)
                out.append({'text': w['text'], 'start': at + s - a, 'end': at + e - a, 'cut': True})
            else:
                out.append({'text': w['text'], 'start': -1.0, 'end': -1.0, 'cut': True})
    return out


def frames(sec, fps):
    return int(round(sec * fps))


def clamp01(x):
    return clamp(x, 0.0, 1.0)
