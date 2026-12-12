"""
YGCut icon generator - supersampled, no external dependencies.

Design brief: a confident, modern editor mark.
  * deep rounded-square plate with a violet -> cyan diagonal gradient
  * a bold white play triangle with a soft inner glow
  * a curved "timeline scrub" arc underneath carrying three tick marks
  * one pink playhead dot as the accent

Everything is drawn analytically with coverage antialiasing and rendered at 8x
before a box downsample, so small sizes stay crisp.
"""
import math
import os
import struct
import zlib

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "build", "icon.ico")
SS = 8

# ---- palette -------------------------------------------------------------
PLATE_A = (74, 63, 224)     # violet
PLATE_B = (46, 44, 148)     # deep indigo
PLATE_C = (24, 26, 64)      # shadow corner
CYAN = (86, 214, 245)
PINK = (247, 37, 133)
WHITE = (255, 255, 255)


def clamp(x, a=0.0, b=1.0):
    return a if x < a else (b if x > b else x)


def lerp3(a, b, t):
    t = clamp(t)
    return (a[0] + (b[0] - a[0]) * t,
            a[1] + (b[1] - a[1]) * t,
            a[2] + (b[2] - a[2]) * t)


def mix(colors, t):
    """Piecewise gradient through a list of stops."""
    if t <= 0:
        return colors[0]
    if t >= 1:
        return colors[-1]
    n = len(colors) - 1
    f = t * n
    i = int(f)
    if i >= n:
        return colors[-1]
    return lerp3(colors[i], colors[i + 1], f - i)


def smoothstep(e0, e1, x):
    if abs(e1 - e0) < 1e-9:
        return 0.0 if x < e0 else 1.0
    t = clamp((x - e0) / (e1 - e0))
    return t * t * (3.0 - 2.0 * t)


# ---- canvas --------------------------------------------------------------
class Canvas:
    __slots__ = ('s', 'px')

    def __init__(self, s):
        self.s = s
        self.px = [(0.0, 0.0, 0.0, 0.0)] * (s * s)

    def over(self, x, y, rgb, a):
        if a <= 0.0 or x < 0 or y < 0 or x >= self.s or y >= self.s:
            return
        a = clamp(a)
        i = y * self.s + x
        dr, dg, db, da = self.px[i]
        na = a + da * (1.0 - a)
        if na < 1e-7:
            self.px[i] = (0.0, 0.0, 0.0, 0.0)
            return
        w0 = a / na
        w1 = (da * (1.0 - a)) / na
        self.px[i] = (rgb[0] * w0 + dr * w1,
                      rgb[1] * w0 + dg * w1,
                      rgb[2] * w0 + db * w1,
                      na)

    def fade_all(self, f):
        """Multiply every alpha channel; used to make a soft shadow."""
        out = []
        for (r, g, b, a) in self.px:
            out.append((r, g, b, a * f))
        self.px = out


def render(size):
    s = float(size * SS)
    S = int(s)
    cv = Canvas(S)

    # geometry (in supersampled pixels)
    pad = s * 0.055
    sq0 = pad
    sq1 = s - pad
    rad = (sq1 - sq0) * 0.255
    side = sq1 - sq0

    def plate_cov(px, py):
        cx = min(max(px, sq0 + rad), sq1 - rad)
        cy = min(max(py, sq0 + rad), sq1 - rad)
        d = math.hypot(px - cx, py - cy)
        cov = smoothstep(rad + 0.75, rad - 0.75, d)
        if cov <= 0.0:
            return 0.0
        return cov

    # ---- plate + diagonal gradient ----
    for y in range(S):
        py = y + 0.5
        ny = (py - sq0) / side
        for x in range(S):
            px = x + 0.5
            cov = plate_cov(px, py)
            if cov <= 0.003:
                continue
            nx = (px - sq0) / side
            # diagonal gradient (top-left violet -> bottom-right indigo/dark)
            t = clamp((nx * 0.55 + ny * 0.75) / 1.10)
            col = mix([PLATE_A, PLATE_B, PLATE_C], t)
            # cyan bloom from the upper right
            bloom = max(0.0, 1.0 - math.hypot(nx - 0.92, ny - 0.08) * 1.35)
            col = lerp3(col, CYAN, bloom * 0.30)
            # top glass sheen
            if ny < 0.46:
                col = lerp3(col, WHITE, (1.0 - ny / 0.46) * 0.085)
            # bottom vignette for depth
            if ny > 0.72:
                col = lerp3(col, PLATE_C, (ny - 0.72) / 0.28 * 0.35)
            cv.over(x, y, col, cov)

    # ---- inner hairline (white 10%) for edge definition ----
    bw = max(1.0, s * 0.008)
    for y in range(S):
        py = y + 0.5
        for x in range(S):
            px = x + 0.5
            straight = min(px - sq0, sq1 - px, py - sq0, sq1 - py)
            if straight < 0 or straight > rad + bw:
                continue
            if straight < rad:
                dist = straight
            else:
                cx = min(max(px, sq0 + rad), sq1 - rad)
                cy = min(max(py, sq0 + rad), sq1 - rad)
                dist = abs(math.hypot(px - cx, py - cy) - rad)
            if dist > bw:
                continue
            cov = 1.0 - dist / bw
            cv.over(x, y, WHITE, cov * 0.16)

    # ---- play triangle ----
    # optically centred, pointing right, generous size
    tcx, tcy = s * 0.512, s * 0.452
    th = side * 0.400
    tw = side * 0.335
    ax, ay = tcx - tw * 0.46, tcy - th * 0.5
    bx, by = tcx - tw * 0.46, tcy + th * 0.5
    cx2, cy2 = tcx + tw * 0.54, tcy
    verts = ((ax, ay), (bx, by), (cx2, cy2))
    gx = (ax + bx + cx2) / 3.0
    gy = (ay + by + cy2) / 3.0

    edges = []
    for i in range(3):
        p1 = verts[i]
        p2 = verts[(i + 1) % 3]
        ex, ey = p2[0] - p1[0], p2[1] - p1[1]
        ln = max(1e-6, math.hypot(ex, ey))
        sgn = 1.0 if ((ex * (gy - p1[1]) - ey * (gx - p1[0])) / ln) >= 0 else -1.0
        edges.append((p1[0], p1[1], ex / ln, ey / ln, sgn))

    y_lo = int(max(0, min(ay, by) - 3))
    y_hi = int(min(S, max(ay, by) + 4))
    x_lo = int(max(0, ax - 3))
    x_hi = int(min(S, cx2 + 4))
    for y in range(y_lo, y_hi):
        py = y + 0.5
        for x in range(x_lo, x_hi):
            px = x + 0.5
            dmin = 1e9
            for (ox, oy, ex, ey, sgn) in edges:
                d = ((ex * (py - oy) - ey * (px - ox))) * sgn
                if d < dmin:
                    dmin = d
            cov = smoothstep(-0.8, 0.8, dmin)
            if cov <= 0.003:
                continue
            # white body with a cyan tint towards the tip
            t = clamp((px - ax) / max(1e-6, (cx2 - ax)))
            col = lerp3(WHITE, (196, 240, 255), t * 0.55)
            cv.over(x, y, col, cov)

    # ---- curved timeline arc with ticks ----
    arc_cy = s * 0.760
    arc_r = side * 0.335
    arc_cx = s * 0.5
    arc_thick = max(1.0, s * 0.0175)
    y_lo = int(max(0, arc_cy - arc_r - 4))
    y_hi = int(min(S, arc_cy + arc_r + 4))
    x_lo = int(max(0, arc_cx - arc_r - 4))
    x_hi = int(min(S, arc_cx + arc_r + 4))
    for y in range(y_lo, y_hi):
        py = y + 0.5
        for x in range(x_lo, x_hi):
            px = x + 0.5
            d = math.hypot(px - arc_cx, py - arc_cy)
            if abs(d - arc_r) > arc_thick:
                continue
            # only the lower half (a smile)
            if py < arc_cy + arc_r * 0.12:
                continue
            ang = math.atan2(py - arc_cy, px - arc_cx)   # 0..pi for lower half
            u = (ang - 0.28) / (math.pi - 0.56)
            if u < 0.0 or u > 1.0:
                continue
            cov = smoothstep(arc_thick, arc_thick - 0.9, abs(d - arc_r))
            taper = smoothstep(0.0, 0.10, u) * smoothstep(1.0, 0.90, u)
            col = lerp3(CYAN, WHITE, 0.25)
            cv.over(x, y, col, cov * taper * 0.55)

    # ---- three ticks along the arc ----
    tick_len = side * 0.052
    for k, ang in enumerate((0.62, math.pi / 2, math.pi - 0.62)):
        dx, dy = math.cos(ang), math.sin(ang)
        for step in range(int(tick_len * SS)):
            f = step / max(1.0, tick_len * SS)
            px = arc_cx + dx * (arc_r - tick_len * 0.55 + tick_len * f) + 0.5
            py = arc_cy + dy * (arc_r - tick_len * 0.55 + tick_len * f) + 0.5
            r = max(0.9, s * 0.0085) * (1.0 - f * 0.35)
            x0 = int(px - r - 1); x1 = int(px + r + 2)
            y0 = int(py - r - 1); y1 = int(py + r + 2)
            for yy in range(y0, y1):
                for xx in range(x0, x1):
                    dd = math.hypot(xx + 0.5 - px, yy + 0.5 - py)
                    cov = smoothstep(r, r - 0.7, dd)
                    if cov > 0.003:
                        cv.over(xx, yy, WHITE, cov * (0.75 - f * 0.25))

    # ---- pink playhead dot on the arc ----
    dot_x = arc_cx + math.cos(math.pi / 2) * arc_r
    dot_y = arc_cy + math.sin(math.pi / 2) * arc_r
    dot_r = max(1.2, side * 0.040)
    for y in range(int(dot_y - dot_r * 2.2), int(dot_y + dot_r * 2.2) + 2):
        for x in range(int(dot_x - dot_r * 2.2), int(dot_x + dot_r * 2.2) + 2):
            if x < 0 or y < 0 or x >= S or y >= S:
                continue
            dd = math.hypot(x + 0.5 - dot_x, y + 0.5 - dot_y)
            # outer glow
            if dd < dot_r * 2.1:
                glow = smoothstep(dot_r * 2.1, dot_r * 0.95, dd)
                if glow > 0.003:
                    cv.over(x, y, PINK, glow * 0.22)
            cov = smoothstep(dot_r, dot_r - 0.8, dd)
            if cov > 0.003:
                cv.over(x, y, PINK, cov)

    # ---- box downsample ----
    inv = 1.0 / (SS * SS)
    rows = []
    stride = S
    for y in range(size):
        row = []
        by = y * SS
        for x in range(size):
            bx = x * SS
            r = g = b = a = 0.0
            for oy in range(SS):
                base = (by + oy) * stride + bx
                for ox in range(SS):
                    pr, pg, pb, pa = cv.px[base + ox]
                    r += pr * pa
                    g += pg * pa
                    b += pb * pa
                    a += pa
            a *= inv
            if a > 1e-6:
                r = (r * inv) / a
                g = (g * inv) / a
                b = (b * inv) / a
            else:
                r = g = b = 0.0
            row.append((int(round(clamp(r, 0, 255))),
                        int(round(clamp(g, 0, 255))),
                        int(round(clamp(b, 0, 255))),
                        int(round(clamp(a * 255.0, 0, 255)))))
        rows.append(row)
    return rows


# ---- encoders ------------------------------------------------------------
def ico_bytes(sizes):
    images = []
    for sz in sizes:
        rows = render(sz)
        px = bytearray()
        for y in range(sz - 1, -1, -1):
            for x in range(sz):
                r, g, b, a = rows[y][x]
                px += bytes((b, g, r, a))
        stride = ((sz + 31) // 32) * 4
        mask = bytearray()
        for y in range(sz - 1, -1, -1):
            bits = bytearray(stride)
            for x in range(sz):
                if rows[y][x][3] < 128:
                    bits[x >> 3] |= (1 << (7 - (x & 7)))
            mask += bits
        dib = struct.pack('<IiiHHIIiiII', 40, sz, sz * 2, 1, 32, 0, 0, 0, 0, 0, 0)
        images.append((sz, bytes(dib) + bytes(px) + bytes(mask)))

    head = struct.pack('<HHH', 0, 1, len(images))
    off = 6 + 16 * len(images)
    dirs = b''
    body = b''
    for sz, data in images:
        b = 0 if sz >= 256 else sz
        dirs += struct.pack('<BBBBHHII', b, b, 0, 0, 1, 32, len(data), off)
        body += data
        off += len(data)
    return head + dirs + body


def png_bytes(rows, size):
    raw = bytearray()
    for y in range(size):
        raw.append(0)
        for x in range(size):
            r, g, b, a = rows[y][x]
            raw += bytes((r, g, b, a))

    def chunk(tag, data):
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)

    out = b'\x89PNG\r\n\x1a\n'
    out += chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0))
    out += chunk(b'IDAT', zlib.compress(bytes(raw), 9))
    out += chunk(b'IEND', b'')
    return out


def main():
    sizes = [16, 24, 32, 48, 64, 128, 256]
    data = ico_bytes(sizes)
    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    with open(OUT, 'wb') as f:
        f.write(data)
    print('wrote', OUT, len(data), 'bytes,', len(sizes), 'sizes')

    prev_dir = os.path.dirname(OUT)
    for sz in (256, 64, 32):
        p = os.path.join(prev_dir, 'icon-preview-%d.png' % sz)
        with open(p, 'wb') as f:
            f.write(png_bytes(render(sz), sz))
        print('preview', p)


if __name__ == '__main__':
    main()
