# -*- coding: utf-8 -*-
"""כלים משותפים: ffmpeg, הרצת תהליכים, גיבוב, קובץ מצב (stage.json), איסוף ממצאים וביטול."""
import glob
import hashlib
import json
import os
import shutil
import subprocess
import sys
import threading
import time

from . import VERSION

WIN = os.name == 'nt'
HERE = os.path.dirname(os.path.abspath(__file__))

# קוד ההחלטות של ה-CLI (חוזה עם העובד): 0 רונדר ועבר, 2 רונדר ונכשל בבדיקות, 1 שגיאה, 3 בוטל
EXIT_OK, EXIT_ERROR, EXIT_QC, EXIT_CANCELLED = 0, 1, 2, 3


class EngineError(Exception):
    """שגיאה שעוצרת את הרינדור, עם הודעה בעברית לבעלים."""


class Cancelled(Exception):
    """העובד ביקש לעצור (קובץ cancel בתיקיית הריצה)."""


def log(*a):
    print(*a, file=sys.stderr, flush=True)


# ---------- תהליכים ----------

def proc_flags():
    """עדיפות נמוכה וללא חלון: המחשב משמש גם לעבודה אחרת"""
    if not WIN:
        return {}
    return {'creationflags': getattr(subprocess, 'BELOW_NORMAL_PRIORITY_CLASS', 0x4000) | getattr(subprocess, 'CREATE_NO_WINDOW', 0x8000000)}


_tools = {}


def tool(name):
    """נתיב של ffmpeg / ffprobe: משתנה סביבה, התקנת WinGet (הקישור ב-Links לא עובד דרך ssh), PATH"""
    if name in _tools:
        return _tools[name]
    env = os.environ.get('EDIT_FFMPEG_DIR', '')
    exe = name + ('.exe' if WIN else '')
    cand = [os.path.join(env, exe)] if env else []
    if WIN:
        base = os.path.join(os.environ.get('LOCALAPPDATA', ''), 'Microsoft', 'WinGet', 'Packages')
        cand += sorted(glob.glob(os.path.join(base, 'Gyan.FFmpeg*', 'ffmpeg-*', 'bin', exe)), reverse=True)
    w = shutil.which(name)
    if w:
        cand.append(w)
    for c in cand:
        if c and os.path.isfile(c):
            try:
                r = subprocess.run([c, '-version'], capture_output=True, timeout=30, stdin=subprocess.DEVNULL, **proc_flags())
                if r.returncode == 0:
                    _tools[name] = c
                    return c
            except (OSError, subprocess.SubprocessError):
                continue
    raise EngineError(f'לא נמצא {name} במחשב הזה')


def run(cmd, what='', input=None, timeout=3600, check=True):
    r = subprocess.run(cmd, input=input, capture_output=True, timeout=timeout,
                       **({} if input is not None else {'stdin': subprocess.DEVNULL}), **proc_flags())
    if check and r.returncode != 0:
        tail = r.stderr.decode('utf-8', 'replace').strip().splitlines()[-4:]
        raise EngineError(f'{what or os.path.basename(str(cmd[0]))} נכשל: ' + ' | '.join(t[:240] for t in tail))
    return r


def ffmpeg(args, what='ffmpeg', input=None, timeout=3600):
    return run([tool('ffmpeg'), '-hide_banner', '-nostdin' if input is None else '-y', '-v', 'error', '-y', *args], what, input=input, timeout=timeout)


def ffprobe_json(path, *args):
    r = run([tool('ffprobe'), '-v', 'error', *args, '-of', 'json', path], 'ffprobe ' + os.path.basename(path), timeout=600)
    try:
        return json.loads(r.stdout.decode('utf-8', 'replace') or '{}')
    except ValueError:
        raise EngineError(f'ffprobe החזיר פלט לא תקין על {os.path.basename(path)}')


def drain(pipe, keep=4000):
    """
    קורא stderr של תהליך בצינור ברקע (אחרת הוא נתקע), ושומר רק את הסוף. החוט הזה הוא היחיד שסוגר את הצינור:
    סגירה מחוט אחר בזמן ש-readline חוסם מפילה את פייתון בווינדוס (access violation).
    """
    buf = []

    def go():
        try:
            for line in iter(pipe.readline, b''):
                buf.append(line)
                while sum(len(b) for b in buf) > keep:
                    buf.pop(0)
        except (OSError, ValueError):
            pass
        finally:
            try:
                pipe.close()
            except (OSError, ValueError):
                pass

    t = threading.Thread(target=go, daemon=True)
    t.start()
    return lambda: (t.join(5), b''.join(buf).decode('utf-8', 'replace'))[1]


# ---------- קבצים וגיבוב ----------

def write_atomic(path, data):
    """כתיבה שלא משאירה חצי קובץ; בווינדוס ההחלפה נכשלת אם מישהו קורא, אז מנסים שוב"""
    if isinstance(data, str):
        data = data.encode('utf-8')
    tmp = f'{path}.{os.getpid()}.{threading.get_ident()}.tmp'
    with open(tmp, 'wb') as f:
        f.write(data)
    for i in range(40):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            time.sleep(0.05 * (1 + i // 8))
    os.replace(tmp, path)


def write_json(path, obj, indent=1):
    write_atomic(path, json.dumps(obj, ensure_ascii=False, indent=indent))


def read_json(path, default=None):
    try:
        with open(path, 'rb') as f:
            return json.loads(f.read().decode('utf-8-sig'))
    except (OSError, ValueError):
        return default


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''):
            h.update(b)
    return h.hexdigest()


class Hashes:
    """sha256 של קבצי מקור, עם זיכרון לפי נתיב+גודל+זמן (מקורות גדולים לא מגובבים שוב בכל סבב)"""

    def __init__(self, cache):
        os.makedirs(cache, exist_ok=True)
        self.path = os.path.join(cache, 'sha.json')
        self.d = read_json(self.path, {}) or {}
        self.lock = threading.Lock()

    def get(self, path):
        st = os.stat(path)
        key = f'{os.path.abspath(path)}|{st.st_size}|{st.st_mtime_ns}'
        with self.lock:
            if key in self.d:
                return self.d[key]
        s = sha256_file(path)
        with self.lock:
            self.d[key] = s
            if len(self.d) > 4000:
                self.d = dict(list(self.d.items())[-2000:])
            try:
                write_json(self.path, self.d, indent=0)
            except OSError:
                pass
        return s


def _norm(o):
    if isinstance(o, float):
        return round(o, 6)
    if isinstance(o, dict):
        return {k: _norm(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_norm(v) for v in o]
    return o


def digest(obj, n=20):
    return hashlib.sha256(json.dumps(_norm(obj), ensure_ascii=False, sort_keys=True, default=str).encode('utf-8')).hexdigest()[:n]


def code_hash(*names):
    """גיבוב של קוד המנוע: שינוי בקוד הרינדור מבטל סגמנטים שמורים בלי לזכור להעלות גרסה"""
    h = hashlib.sha256(VERSION.encode())
    for n in sorted(names):
        with open(os.path.join(HERE, n + '.py'), 'rb') as f:
            h.update(f.read().replace(b'\r\n', b'\n'))
    return h.hexdigest()[:12]


# ---------- ממצאים ----------

class Issues:
    """אוסף ממצאים: כל ממצא פעם אחת (code+שוט+זמן)"""
    LEVELS = ('edit', 'shot', 'voice', 'music')

    def __init__(self, items=None):
        self.items = list(items or [])

    def add(self, code, severity, message, at=None, shot=None, level='edit', **data):
        assert severity in ('fail', 'warn') and level in self.LEVELS
        it = {'code': code, 'severity': severity, 'message': message, 'level': level}
        if at is not None:
            it['atSec'] = round(float(at), 3)
        if shot:
            it['shotNumber'] = int(shot)
        if data:
            it['data'] = data
        key = (code, it.get('shotNumber'), it.get('atSec'), message)
        if not any((i['code'], i.get('shotNumber'), i.get('atSec'), i['message']) == key for i in self.items):
            self.items.append(it)
        return it

    def fail(self, code, message, **k):
        return self.add(code, 'fail', message, **k)

    def warn(self, code, message, **k):
        return self.add(code, 'warn', message, **k)

    @property
    def ok(self):
        return not any(i['severity'] == 'fail' for i in self.items)

    def sorted(self):
        return sorted(self.items, key=lambda i: (i['severity'] != 'fail', i.get('atSec', 1e9)))

    def codes(self, severity=None):
        return [i['code'] for i in self.items if severity is None or i['severity'] == severity]


# ---------- שלבים וביטול ----------

class Stages:
    """stage.json: איפה הריצה עומדת, להמשך אחרי הפסקה ולדיווח של העובד"""
    NAMES = ['fetch', 'probe', 'lint', 'proxy', 'render', 'mix', 'mux', 'qc', 'package', 'upload']
    WEIGHT = {'fetch': 1, 'probe': 2, 'lint': 1, 'proxy': 8, 'render': 50, 'mix': 6, 'mux': 14, 'qc': 14, 'package': 4, 'upload': 0}

    def __init__(self, out, job_hash, restart_from=None):
        self.out = out
        self.path = os.path.join(out, 'stage.json')
        old = read_json(self.path, None)
        same = isinstance(old, dict) and old.get('jobHash') == job_hash and isinstance(old.get('stages'), dict)
        self.d = {'version': 1, 'engine': VERSION, 'jobHash': job_hash, 'stage': 'fetch', 'progress': 0.0, 'note': '',
                  'startedAt': self.now(), 'updatedAt': self.now(), 'stages': old['stages'] if same else {}}
        if restart_from:
            if restart_from not in self.NAMES:
                raise EngineError(f'שלב לא מוכר: {restart_from}')
            for n in self.NAMES[self.NAMES.index(restart_from):]:
                self.d['stages'].pop(n, None)
        self.frac = 0.0
        self.lock = threading.Lock()
        self.last = 0.0
        self.save(force=True)

    @staticmethod
    def now():
        return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())

    def save(self, force=False):
        with self.lock:
            t = time.time()
            if not force and t - self.last < 0.7:
                return
            self.last = t
            done = sum(self.WEIGHT[n] for n in self.NAMES if self.d['stages'].get(n, {}).get('status') == 'done')
            cur = self.WEIGHT.get(self.d['stage'], 0) * self.frac if self.d['stages'].get(self.d['stage'], {}).get('status') != 'done' else 0
            self.d['progress'] = round(min(1.0, (done + cur) / sum(self.WEIGHT.values())), 3)
            self.d['updatedAt'] = self.now()
            try:
                write_json(self.path, self.d)
            except OSError:
                pass

    def is_done(self, name):
        return self.d['stages'].get(name, {}).get('status') == 'done'

    def data(self, name):
        return self.d['stages'].get(name, {}).get('data') or {}

    def start(self, name, note=''):
        self.d['stage'], self.d['note'], self.frac = name, note, 0.0
        self.d['stages'][name] = {'status': 'running', 'at': self.now()}
        self._t0 = time.time()
        self.save(force=True)
        log(f'[{name}] {note}')

    def progress(self, frac, note=None):
        self.frac = max(0.0, min(1.0, frac))
        if note is not None:
            self.d['note'] = note
        self.save()

    def done(self, name, **data):
        self.d['stages'][name] = {'status': 'done', 'at': self.now(), 'sec': round(time.time() - getattr(self, '_t0', time.time()), 1), **({'data': data} if data else {})}
        self.save(force=True)

    def finish(self, note, error=''):
        self.d['note'] = note
        if error:
            self.d['error'] = error[:800]
        else:
            self.d.pop('error', None)
        self.save(force=True)


def cancelled(out):
    return os.path.exists(os.path.join(out, 'cancel'))


def check_cancel(out):
    if cancelled(out):
        raise Cancelled()


# ---------- מספרים ----------

def clamp(x, a, b):
    return a if x < a else b if x > b else x


def smoothstep(p):
    p = clamp(p, 0.0, 1.0)
    return p * p * (3 - 2 * p)


def ease_io(p, k=3):
    """ease in-out בחזקה k"""
    p = clamp(p, 0.0, 1.0)
    return 0.5 * (2 * p) ** k if p < 0.5 else 1 - 0.5 * (2 - 2 * p) ** k


def ease_out(p, k=3):
    return 1 - (1 - clamp(p, 0.0, 1.0)) ** k


def expo_out(p):
    return 1.0 if p >= 1 else 0.0 if p <= 0 else 1 - 2 ** (-10 * p)


def back_out(p, s=1.4):
    p = clamp(p, 0.0, 1.0) - 1
    return 1 + (s + 1) * p ** 3 + s * p ** 2


def tc(sec):
    sec = max(0.0, float(sec))
    m = int(sec // 60)
    return f'{m}:{sec - 60 * m:05.2f}'


def parse_color(s, default=(255, 255, 255)):
    """#RGB / #RRGGBB / rgb(r,g,b) ← שלשה 0–255"""
    s = str(s or '').strip()
    try:
        if s.startswith('#'):
            h = s[1:]
            if len(h) in (3, 4):
                h = ''.join(c * 2 for c in h[:3])
            if len(h) >= 6:
                return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))
        if s.lower().startswith('rgb'):
            n = [float(x) for x in s[s.index('(') + 1:s.rindex(')')].replace('%', '').split(',')[:3]]
            if len(n) == 3:
                return tuple(int(clamp(v, 0, 255)) for v in n)
    except ValueError:
        pass
    return default


def is_color(s):
    return parse_color(s, None) is not None
