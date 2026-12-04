# -*- coding: utf-8 -*-
"""
אלגוריתם הדו-כיווניות של יוניקוד (UAX #9) לשורה אחת: עברית, מספרים, אנגלית, סוגריים ופיסוק בסדר הנכון.
ל-Pillow במחשב הרינדור אין raqm/fribidi, ולכן הסידור נעשה כאן; selftest משווה אותו למימוש חיצוני.
"""
import unicodedata

MAX_DEPTH = 125
EMBED = {'LRE', 'RLE', 'LRO', 'RLO'}
ISOLATE = {'LRI', 'RLI', 'FSI'}
NEUTRAL = {'B', 'S', 'WS', 'ON', 'LRI', 'RLI', 'FSI', 'PDI'}
MIRROR = {'(': ')', ')': '(', '[': ']', ']': '[', '{': '}', '}': '{', '<': '>', '>': '<', '«': '»', '»': '«', '‹': '›', '›': '‹',
          '⟨': '⟩', '⟩': '⟨', '≤': '≥', '≥': '≤', '⟪': '⟫', '⟫': '⟪'}
OPEN = {'(': ')', '[': ']', '{': '}', '⟨': '⟩', '⟪': '⟫', '〈': '〉', '「': '」'}
CLOSE = {v: k for k, v in OPEN.items()}


def bclass(ch):
    return unicodedata.bidirectional(ch) or 'L'


def first_strong(types, start=0, stop=None):
    depth, i, n = 0, start, len(types) if stop is None else stop
    while i < n:
        t = types[i]
        if t in ISOLATE:
            depth += 1
        elif t == 'PDI':
            if depth == 0 and stop is None and start:
                return None
            depth = max(0, depth - 1)
        elif depth == 0 and t in ('L', 'R', 'AL'):
            return t
        i += 1
    return None


def matching_pdi(types, i):
    depth = 1
    for j in range(i + 1, len(types)):
        if types[j] in ISOLATE:
            depth += 1
        elif types[j] == 'PDI':
            depth -= 1
            if depth == 0:
                return j
    return None


def levels(text, base):
    """רמת כיוון לכל תו. base: 0 = שמאל לימין, 1 = ימין לשמאל"""
    types = [bclass(c) for c in text]
    orig = list(types)
    n = len(types)
    lev = [base] * n
    # X1–X8
    stack = [(base, 'N', False)]
    over_iso = over_emb = valid_iso = 0
    removed = [False] * n
    for i, t in enumerate(orig):
        if t in EMBED:
            rtl = t in ('RLE', 'RLO')
            new = (stack[-1][0] + 1) | 1 if rtl else (stack[-1][0] + 2) & ~1
            lev[i] = stack[-1][0]
            removed[i] = True
            if new <= MAX_DEPTH and over_iso == 0 and over_emb == 0:
                stack.append((new, {'LRO': 'L', 'RLO': 'R'}.get(t, 'N'), False))
            elif over_iso == 0:
                over_emb += 1
        elif t in ISOLATE:
            lev[i] = stack[-1][0]
            if stack[-1][1] != 'N':
                types[i] = stack[-1][1]
            rtl = t == 'RLI'
            if t == 'FSI':
                end = matching_pdi(orig, i)
                rtl = first_strong(orig, i + 1, end if end is not None else n) in ('R', 'AL')
            new = (stack[-1][0] + 1) | 1 if rtl else (stack[-1][0] + 2) & ~1
            if new <= MAX_DEPTH and over_iso == 0 and over_emb == 0:
                valid_iso += 1
                stack.append((new, 'N', True))
            else:
                over_iso += 1
        elif t == 'PDI':
            if over_iso > 0:
                over_iso -= 1
            elif valid_iso > 0:
                over_emb = 0
                while not stack[-1][2]:
                    stack.pop()
                stack.pop()
                valid_iso -= 1
            lev[i] = stack[-1][0]
            if stack[-1][1] != 'N':
                types[i] = stack[-1][1]
        elif t == 'PDF':
            lev[i] = stack[-1][0]
            removed[i] = True
            if over_iso == 0:
                if over_emb > 0:
                    over_emb -= 1
                elif not stack[-1][2] and len(stack) >= 2:
                    stack.pop()
        elif t == 'B':
            lev[i] = base
        elif t == 'BN':
            lev[i] = stack[-1][0]
            removed[i] = True
        else:
            lev[i] = stack[-1][0]
            if stack[-1][1] != 'N':
                types[i] = stack[-1][1]
    idx = [i for i in range(n) if not removed[i]]
    # X10: רצפי ריצות מבודדים
    runs = []
    for i in idx:
        if runs and lev[runs[-1][-1]] == lev[i]:
            runs[-1].append(i)
        else:
            runs.append([i])
    pos_run = {r[0]: r for r in runs}
    used, seqs = set(), []
    pdi_of = {}
    for i in idx:
        if orig[i] in ISOLATE:
            m = matching_pdi(orig, i)
            if m is not None:
                pdi_of[i] = m
    targets = set(pdi_of.values())
    for r in runs:
        if r[0] in used or (orig[r[0]] == 'PDI' and r[0] in targets):
            continue
        seq = list(r)
        used.add(r[0])
        while orig[seq[-1]] in ISOLATE and seq[-1] in pdi_of:
            nxt = pos_run.get(pdi_of[seq[-1]])
            if nxt is None or nxt[0] in used:
                break
            used.add(nxt[0])
            seq.extend(nxt)
        seqs.append(seq)
    for seq in seqs:
        _resolve(text, seq, types, orig, lev, base, idx)
    # L1
    out = list(lev)
    reset = True
    for i in range(n - 1, -1, -1):
        t = orig[i]
        if t in ('B', 'S'):
            out[i] = base
            reset = True
        elif t in ('WS', 'LRI', 'RLI', 'FSI', 'PDI') or removed[i]:
            if reset:
                out[i] = base
        else:
            reset = False
    return out, removed


def _resolve(text, seq, types, orig, lev, base, idx):
    level = lev[seq[0]]
    e = 'R' if level & 1 else 'L'
    first, last = seq[0], seq[-1]
    before = [i for i in idx if i < first]
    after = [i for i in idx if i > last]
    lp = lev[before[-1]] if before else base
    ln = lev[after[0]] if after else base
    if orig[last] in ISOLATE:
        ln = base  # מבודד בלי סגירה
    sos = 'R' if max(level, lp) & 1 else 'L'
    eos = 'R' if max(level, ln) & 1 else 'L'
    t = [types[i] for i in seq]
    m = len(t)
    # W1
    prev = sos
    for k in range(m):
        if t[k] == 'NSM':
            t[k] = 'ON' if orig[seq[k - 1]] in ISOLATE or (k and orig[seq[k - 1]] == 'PDI') else prev
        prev = t[k]
    # W2
    strong = sos
    for k in range(m):
        if t[k] in ('L', 'R', 'AL'):
            strong = t[k]
        elif t[k] == 'EN' and strong == 'AL':
            t[k] = 'AN'
    # W3
    t = ['R' if x == 'AL' else x for x in t]
    # W4
    for k in range(1, m - 1):
        if t[k] == 'ES' and t[k - 1] == 'EN' and t[k + 1] == 'EN':
            t[k] = 'EN'
        elif t[k] == 'CS' and t[k - 1] == t[k + 1] and t[k - 1] in ('EN', 'AN'):
            t[k] = t[k - 1]
    # W5
    k = 0
    while k < m:
        if t[k] == 'ET':
            j = k
            while j < m and t[j] == 'ET':
                j += 1
            if (k and t[k - 1] == 'EN') or (j < m and t[j] == 'EN'):
                for x in range(k, j):
                    t[x] = 'EN'
            k = j
        else:
            k += 1
    # W6
    t = ['ON' if x in ('ES', 'ET', 'CS') else x for x in t]
    # W7
    strong = sos
    for k in range(m):
        if t[k] in ('L', 'R'):
            strong = t[k]
        elif t[k] == 'EN' and strong == 'L':
            t[k] = 'L'
    # N0: זוגות סוגריים
    stack, pairs = [], []
    for k in range(m):
        ch = text[seq[k]]
        if t[k] != 'ON':
            continue
        if ch in OPEN:
            if len(stack) >= 63:
                stack = None
                break
            stack.append((OPEN[ch], k))
        elif ch in CLOSE:
            for s in range(len(stack) - 1, -1, -1):
                if stack[s][0] == ch:
                    pairs.append((stack[s][1], k))
                    del stack[s:]
                    break
    strong_of = lambda x: 'R' if x in ('EN', 'AN', 'R') else 'L' if x == 'L' else None
    for a, b in sorted(pairs):
        inside = [strong_of(t[k]) for k in range(a + 1, b)]
        if e in inside:
            new = e
        elif any(inside):
            ctx = sos
            for k in range(a - 1, -1, -1):
                if strong_of(t[k]):
                    ctx = strong_of(t[k])
                    break
            new = ctx if ctx != e else e
        else:
            continue
        for k in (a, b):
            t[k] = new
            j = k + 1
            while j < m and orig[seq[j]] == 'NSM':
                t[j] = new
                j += 1
    # N1, N2
    k = 0
    while k < m:
        if t[k] in NEUTRAL:
            j = k
            while j < m and t[j] in NEUTRAL:
                j += 1
            a = strong_of(t[k - 1]) if k else sos
            b = strong_of(t[j]) if j < m else eos
            for x in range(k, j):
                t[x] = a if a == b else e
            k = j
        else:
            k += 1
    # I1, I2
    for k in range(m):
        i = seq[k]
        if level & 1:
            lev[i] = level + (1 if t[k] in ('L', 'EN', 'AN') else 0)
        else:
            lev[i] = level + (1 if t[k] == 'R' else 2 if t[k] in ('AN', 'EN') else 0)


def base_dir(text, default=1):
    """כיוון הפסקה: יש עברית/ערבית בשורה = ימין לשמאל; רק לטינית = שמאל לימין; רק סימנים ומספרים = ברירת המחדל"""
    types = [bclass(c) for c in text]
    if any(t in ('R', 'AL') for t in types):
        return 1
    return 0 if any(t == 'L' for t in types) else default


def visual(text, base=None):
    """סדר התצוגה משמאל לימין: [(תו מוצג, אינדקס לוגי)] — בלי תווי כיוון, עם סוגריים במראה"""
    if not text:
        return []
    if base is None:
        base = base_dir(text)
    lev, removed = levels(text, base)
    order = [i for i in range(len(text)) if not removed[i]]
    vis = list(order)
    if vis:
        hi = max(lev[i] for i in vis)
        lo_odd = min([lev[i] for i in vis if lev[i] & 1] or [hi + 1])
        for L in range(hi, lo_odd - 1, -1):
            k = 0
            while k < len(vis):
                if lev[vis[k]] >= L:
                    j = k
                    while j < len(vis) and lev[vis[j]] >= L:
                        j += 1
                    vis[k:j] = reversed(vis[k:j])
                    k = j
                else:
                    k += 1
    hide = {'LRI', 'RLI', 'FSI', 'PDI'}
    out = []
    for i in vis:
        if bclass(text[i]) in hide:
            continue
        ch = text[i]
        if lev[i] & 1 and ch in MIRROR:
            ch = MIRROR[ch]
        if ch in '‎‏؜':
            continue
        out.append((ch, i))
    # סימן צמוד (ניקוד) אחרי שהסדר התהפך: הוא חייב לבוא אחרי האות שלו
    fixed, k = [], 0
    while k < len(out):
        if unicodedata.combining(out[k][0]):
            j = k
            while j < len(out) and unicodedata.combining(out[j][0]):
                j += 1
            if j < len(out) and out[j][1] < out[k][1]:
                fixed.append(out[j])
                fixed.extend(reversed(out[k:j]))
                k = j + 1
                continue
        fixed.append(out[k])
        k += 1
    return fixed


def display(text, base=None):
    return ''.join(c for c, _ in visual(text, base))
