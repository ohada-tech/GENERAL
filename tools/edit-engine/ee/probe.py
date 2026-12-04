# -*- coding: utf-8 -*-
"""בדיקת מקורות: גודל, קצב פריימים, טבלת זמנים מדויקת (pts), צבע, ערוצי סאונד. התוצאה נשמרת לפי גיבוב הקובץ."""
import os

from .common import EngineError, ffprobe_json, read_json, run, tool, write_json, log

IMAGE_EXT = ('.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff', '.svg')
PROBE_VERSION = 3


def is_svg(path):
    if path.lower().endswith('.svg'):
        return True
    try:
        with open(path, 'rb') as f:
            head = f.read(512).lstrip()
        return head[:5].lower() == b'<?xml' and b'<svg' in head.lower() or head[:4].lower() == b'<svg'
    except OSError:
        return False


def _num(v, d=0.0):
    try:
        x = float(v)
        return x if x == x else d
    except (TypeError, ValueError):
        return d


def _rate(s):
    try:
        a, b = str(s).split('/')
        return float(a) / float(b) if float(b) else 0.0
    except (ValueError, AttributeError):
        return _num(s)


def _rotation(st):
    for sd in st.get('side_data_list') or []:
        if 'rotation' in sd:
            return int(round(_num(sd['rotation']))) % 360
    return int(round(_num((st.get('tags') or {}).get('rotate')))) % 360


def _pts_table(path, index, seconds):
    """זמני ההצגה של כל פריים. קצר: פענוח מלא (מדויק גם עם edit list); ארוך: לפי חבילות"""
    long = seconds > 150
    ent = 'packet=pts_time,flags' if long else 'frame=best_effort_timestamp_time'
    r = run([tool('ffprobe'), '-v', 'error', '-select_streams', f'v:{index}', '-show_entries', ent, '-of', 'csv=p=0', path], 'ffprobe', timeout=1200)
    out = []
    for line in r.stdout.decode('utf-8', 'replace').splitlines():
        p = line.strip().strip(',').split(',')
        if not p or not p[0] or p[0] == 'N/A':
            continue
        if long and len(p) > 1 and 'D' in p[1]:
            continue  # חבילה שה-edit list זורק
        try:
            out.append(float(p[0]))
        except ValueError:
            continue
    out.sort()
    return out


def probe_video(path):
    j = ffprobe_json(path, '-show_streams', '-show_format')
    vids = [s for s in j.get('streams', []) if s.get('codec_type') == 'video' and not (s.get('disposition') or {}).get('attached_pic')]
    if not vids:
        raise EngineError(f'אין וידאו בקובץ {os.path.basename(path)}')
    st = vids[0]
    index = [s for s in j['streams'] if s.get('codec_type') == 'video'].index(st)
    w, h = int(st.get('width') or 0), int(st.get('height') or 0)
    if not w or not h:
        raise EngineError(f'גודל הפריים לא ידוע בקובץ {os.path.basename(path)}')
    rot = _rotation(st)
    if rot in (90, 270):
        w, h = h, w
    fps = _rate(st.get('r_frame_rate')) or _rate(st.get('avg_frame_rate')) or 30.0
    avg = _rate(st.get('avg_frame_rate')) or fps
    fmt = j.get('format') or {}
    dur = _num(st.get('duration')) or _num(fmt.get('duration'))
    pts = _pts_table(path, index, dur)
    if not pts:
        raise EngineError(f'לא נמצאו פריימים בקובץ {os.path.basename(path)}')
    if len(pts) > 2:
        gaps = sorted(b - a for a, b in zip(pts, pts[1:]))
        med = gaps[len(gaps) // 2]
        if med > 0:
            fps = 1.0 / med if abs(1.0 / med - fps) > 0.02 * fps else (avg if abs(avg - fps) < 0.002 * fps else fps)
    # מטריצת הצבע: מה שמסומן; לא מסומן = כמו הדפדפן (מ-720 ומעלה bt709, מתחת bt601)
    cs = (st.get('color_space') or 'unknown').lower()
    if cs in ('bt709', 'bt470bg', 'smpte170m', 'bt2020nc', 'bt2020c', 'fcc', 'smpte240m'):
        matrix = {'bt470bg': 'bt601', 'smpte170m': 'bt601', 'bt2020nc': 'bt2020', 'bt2020c': 'bt2020'}.get(cs, cs)
    else:
        matrix = 'bt709' if max(w, h) >= 720 else 'bt601'
    pix = (st.get('pix_fmt') or '').lower()
    tags = {k.lower(): v for k, v in (st.get('tags') or {}).items()}
    alpha = any(t in pix for t in ('rgba', 'bgra', 'argb', 'abgr', 'yuva', 'gbrap', 'ya8', 'ya16', 'pal8')) or str(tags.get('alpha_mode', '')) == '1'
    sar = str(st.get('sample_aspect_ratio') or '1:1').split(':')
    sar = _num(sar[0], 1) / _num(sar[1], 1) if len(sar) == 2 and _num(sar[1]) and _num(sar[0]) else 1.0
    frame = 1.0 / fps
    return {
        'w': w, 'h': h, 'fps': fps, 'n': len(pts), 'pts': [round(p, 6) for p in pts], 'start': _num(fmt.get('start_time')), 'index': index,
        'sec': pts[-1] - pts[0] + frame, 'rot': rot, 'sar': sar, 'codec': st.get('codec_name') or '', 'pix': pix, 'alpha': alpha,
        'alphaMode': str(tags.get('alpha_mode', '')) == '1', 'matrix': matrix, 'range': 'pc' if st.get('color_range') == 'pc' or pix.startswith('yuvj') else 'tv',
        'hdr': (st.get('color_transfer') or '') in ('smpte2084', 'arib-std-b67'), 'bitrate': int(_num(st.get('bit_rate')) or _num(fmt.get('bit_rate'))),
    }


def probe_audio(path):
    """None כשאין רצועת סאונד בקובץ"""
    j = ffprobe_json(path, '-show_streams', '-show_format', '-select_streams', 'a')
    st = next((s for s in j.get('streams', []) if s.get('codec_type') == 'audio'), None)
    if not st:
        return None
    fmt = j.get('format') or {}
    return {'channels': int(st.get('channels') or 2), 'rate': int(_num(st.get('sample_rate'), 48000)), 'sec': _num(st.get('duration')) or _num(fmt.get('duration')),
            'start': _num(st.get('start_time')), 'fstart': _num(fmt.get('start_time')), 'codec': st.get('codec_name') or ''}


def probe_image(path):
    from PIL import Image
    if is_svg(path):
        return {'w': 0, 'h': 0, 'svg': True, 'alpha': True}
    try:
        with Image.open(path) as im:
            return {'w': im.width, 'h': im.height, 'svg': False, 'alpha': 'A' in im.getbands() or 'transparency' in im.info}
    except Exception as e:  # קובץ פגום: הודעה ברורה במקום traceback
        raise EngineError(f'קובץ התמונה {os.path.basename(path)} לא נקרא ({str(e)[:80]})')


def is_image(path):
    if path.lower().endswith(IMAGE_EXT) or is_svg(path):
        return True
    try:
        with open(path, 'rb') as f:
            h = f.read(16)
    except OSError:
        return False
    return h[:8] == b'\x89PNG\r\n\x1a\n' or h[:3] == b'\xff\xd8\xff' or (h[:4] == b'RIFF' and h[8:12] == b'WEBP') or h[:2] == b'BM'


def probe_any(path, sha, cache):
    """{'kind': 'video'|'audio'|'image', 'video': …, 'audio': …, 'image': …} עם שמירה לפי תוכן הקובץ"""
    f = os.path.join(cache, 'probe', f'{sha[:24]}.json')
    old = read_json(f, None)
    if isinstance(old, dict) and old.get('v') == PROBE_VERSION:
        return old
    out = {'v': PROBE_VERSION, 'sha': sha, 'video': None, 'audio': None, 'image': None}
    if is_image(path):
        out['kind'], out['image'] = 'image', probe_image(path)
    else:
        try:
            out['audio'] = probe_audio(path)
        except EngineError as e:
            log('probe audio:', e)
        try:
            out['video'] = probe_video(path)
        except EngineError:
            if not out['audio']:
                raise
        out['kind'] = 'video' if out['video'] else 'audio'
    os.makedirs(os.path.dirname(f), exist_ok=True)
    write_json(f, out, indent=None)
    return out
