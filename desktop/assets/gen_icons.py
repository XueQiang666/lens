"""Regenerate lens app icons from a source artwork.

Usage: python gen_icons.py <source.png>

Outputs (written next to this script):
  icon.png     512x512 master, circle-cropped with transparent corners
  icon.ico     16/24/32/48/64/128/256 (window / taskbar icon)
  tray.png     16x16 tray glyph, redrawn for small-size legibility
  tray@2x.png  32x32 tray glyph (loaded automatically at 200% DPI)

The tray glyph is redrawn (not downscaled): white disc, spectrum ring whose
colors are sampled per-angle from the source ring, inner gray ring and an
amber center dot slightly enlarged so it stays visible at 16px.

Geometry comes from a radial profile along the +x ray: the outermost
non-white run is the spectrum ring, the innermost run is the center dot, and
the lowest-saturation run between them is the gray ring (hue-independent).

All RGBA downscales go through premultiplied resize: resizing RGB and alpha
independently with Lanczos lets saturated edge colors ring against the
(0,0,0,0) background and leaves dark speckles on the icon outline.
"""
import io
import math
import os
import struct
import sys

from PIL import Image, ImageChops, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
SS = 1024   # supersample canvas for the redrawn tray glyph
MARGIN = 8  # keep glyph inside the canvas for the resize kernel


def find_circle(im):
    """Return (cx, cy, r_out) of the outer ring from non-white ink coverage."""
    px = im.load()
    w, h = im.size
    minx, miny, maxx, maxy = w, h, -1, -1
    for y in range(0, h, 2):
        for x in range(0, w, 2):
            r, g, b = px[x, y][:3]
            if not (r > 242 and g > 242 and b > 242):
                if x < minx:
                    minx = x
                if x > maxx:
                    maxx = x
                if y < miny:
                    miny = y
                if y > maxy:
                    maxy = y
    if maxx < 0:
        raise SystemExit('no ink found in source image')
    return (minx + maxx) / 2, (miny + maxy) / 2, (maxx - minx + maxy - miny) / 4


def radial_runs(im, cx, cy, r_out):
    """Walk the +x ray inward; return [(r_outer, r_inner, mean_sat)] non-white runs."""
    px = im.load()
    runs = []
    cur = None  # [r_start, sat_sum, count]
    total = int(r_out * 1.02)
    for i in range(total):
        rr = r_out * 1.02 - i
        x = max(0, min(im.size[0] - 1, int(round(cx + rr))))
        y = int(round(cy))
        r, g, b = px[x, y][:3]
        dist = max(255 - r, 255 - g, 255 - b)
        sat = max(r, g, b) - min(r, g, b)
        if dist > 7:
            if cur is None:
                cur = [rr, 0.0, 0]
            cur[1] += sat
            cur[2] += 1
        elif cur is not None:
            if cur[2] >= 3:  # ignore antialiasing slivers
                runs.append((cur[0], rr + 1.0, cur[1] / cur[2]))
            cur = None
    if cur is not None and cur[2] >= 3:
        runs.append((cur[0], 0.0, cur[1] / cur[2]))
    return runs


def ring_color_at(im, cx, cy, radius, angle_deg):
    x = int(round(cx + radius * math.cos(math.radians(angle_deg))))
    y = int(round(cy + radius * math.sin(math.radians(angle_deg))))
    x = max(0, min(im.size[0] - 1, x))
    y = max(0, min(im.size[1] - 1, y))
    return im.getpixel((x, y))[:3]


def premul_resize(img, size):
    """Alpha-aware Lanczos downscale (premultiply -> resize -> unpremultiply)."""
    r, g, b, a = img.split()
    premul = ImageChops.multiply(Image.merge('RGB', (r, g, b)), a.convert('RGB'))
    small_rgb = premul.resize(size, Image.LANCZOS)
    small_a = a.resize(size, Image.LANCZOS)
    out = Image.merge('RGBA', (*small_rgb.split(), small_a))
    px = out.load()
    w, h = size
    for y in range(h):
        for x in range(w):
            pr, pg, pb, pa = px[x, y]
            if pa not in (0, 255):
                px[x, y] = (min(255, pr * 255 // pa), min(255, pg * 255 // pa),
                            min(255, pb * 255 // pa), pa)
    return out


def make_master(src, cx, cy, r_out):
    """Circle-cropped 512 master with transparent corners (RGB stays white
    under the mask edge, so no dark halos on resize)."""
    pad = 4
    side = 2 * r_out + 2 * pad
    left, top = cx - side / 2, cy - side / 2
    crop = src.crop((int(left), int(top), int(left + side), int(top + side)))
    crop = crop.resize((512, 512), Image.LANCZOS)
    mask = Image.new('L', (2048, 2048), 0)
    ImageDraw.Draw(mask).ellipse((4, 4, 2044, 2044), fill=255)
    crop.putalpha(mask.resize((512, 512), Image.LANCZOS))
    return crop


def draw_tray(r_in_ratio, r_out_ratio, gray_color, gray_r_ratio, gray_th_ratio,
              dot_ratio, src, cx, cy, r_mid):
    """Redraw the glyph on a supersampled transparent canvas."""
    canvas = Image.new('RGBA', (SS, SS), (0, 0, 0, 0))
    d = ImageDraw.Draw(canvas)
    c = SS / 2
    scale = (c - MARGIN) / r_out_ratio

    # white disc fills the canvas (RGB, not alpha, reaches past the ring)
    d.ellipse((1, 1, SS - 2, SS - 2), fill=(255, 255, 255, 255))

    # spectrum ring: fill the band pixel-by-pixel, coloring per angle from a
    # lookup table sampled on the source mid-ring (no arc seams, no end caps)
    rin = r_in_ratio * scale
    rout = r_out_ratio * scale
    steps = 1440
    table = [ring_color_at(src, cx, cy, r_mid, 360.0 * i / steps) for i in range(steps)]
    px = canvas.load()
    span = min(int(rout), int(c) - 1)
    for yy in range(int(c) - span, int(c) + span + 1):
        dy = yy - c
        for xx in range(int(c) - span, int(c) + span + 1):
            dx = xx - c
            rr2 = dx * dx + dy * dy
            if rin * rin <= rr2 <= rout * rout:
                ang = math.degrees(math.atan2(dy, dx)) % 360.0
                col = table[int(ang / 360.0 * steps) % steps]
                px[xx, yy] = col + (255,)

    # inner gray ring
    if gray_r_ratio > 0:
        gr = gray_r_ratio * scale
        gth = max(1, int(gray_th_ratio * scale))
        d.arc((c - gr, c - gr, c + gr, c + gr), 0, 360, fill=gray_color + (255,), width=gth)

    # amber dot, slightly enlarged for legibility
    dr = dot_ratio * scale
    d.ellipse((c - dr, c - dr, c + dr, c + dr), fill=(234, 181, 94, 255))
    return canvas


def write_ico(frames, path):
    """Write a PNG-compressed ICO from {size: RGBA Image} (Vista+ format)."""
    sizes = sorted(frames.keys())
    header = struct.pack('<HHH', 0, 1, len(sizes))
    offset = 6 + 16 * len(sizes)
    entries, blobs = b'', b''
    for s in sizes:
        png = frames[s]
        buf = io.BytesIO()
        png.save(buf, 'PNG')
        data = buf.getvalue()
        dim = 0 if s >= 256 else s
        entries += struct.pack('<BBBBHHII', dim, dim, 0, 0, 1, 32, len(data), offset)
        blobs += data
        offset += len(data)
    with open(path, 'wb') as f:
        f.write(header + entries + blobs)


def main():
    src_path = sys.argv[1] if len(sys.argv) > 1 else None
    if not src_path or not os.path.exists(src_path):
        raise SystemExit('usage: python gen_icons.py <source.png>')
    src = Image.open(src_path).convert('RGB')
    cx, cy, r_out = find_circle(src)
    print(f'circle: center=({cx:.0f},{cy:.0f}) r_out={r_out:.0f}')

    master = make_master(src, cx, cy, r_out)
    master.save(os.path.join(HERE, 'icon.png'))
    frames = {s: premul_resize(master, (s, s)) for s in (256, 128, 64, 48, 32, 24, 16)}
    write_ico(frames, os.path.join(HERE, 'icon.ico'))
    print('icon.png / icon.ico written (premultiplied frames)')

    runs = radial_runs(src, cx, cy, r_out)
    for a, b, sat in runs:
        print(f'  run r={b / r_out:.2f}..{a / r_out:.2f} mean_sat={sat:.0f}')
    if len(runs) < 2:
        raise SystemExit('expected ring + dot, got %d runs' % len(runs))
    ring_hi, ring_lo, _ = runs[0]
    dot_hi = runs[-1][0]
    r_mid = (ring_hi + ring_lo) / 2

    mids = runs[1:-1]
    gray_band = min(mids, key=lambda t: t[2]) if mids else None
    gray_color = (ring_color_at(src, cx, cy, (gray_band[0] + gray_band[1]) / 2, 0)
                  if gray_band else (238, 240, 245))
    dot_ratio = max(dot_hi / r_out, 0.20)  # boost for small sizes
    print(f'ring {ring_lo / r_out:.2f}..{ring_hi / r_out:.2f}  gray {gray_band}  dot r={dot_hi / r_out:.2f}')

    canvas = draw_tray(
        r_in_ratio=ring_lo / r_out, r_out_ratio=ring_hi / r_out,
        gray_color=gray_color,
        gray_r_ratio=((gray_band[0] + gray_band[1]) / 2) / r_out if gray_band else 0.0,
        gray_th_ratio=((gray_band[1] - gray_band[0]) / r_out) if gray_band else 0.0,
        dot_ratio=dot_ratio, src=src, cx=cx, cy=cy, r_mid=r_mid,
    )
    premul_resize(canvas, (32, 32)).save(os.path.join(HERE, 'tray@2x.png'))
    premul_resize(canvas, (16, 16)).save(os.path.join(HERE, 'tray.png'))
    print('tray.png / tray@2x.png written')


if __name__ == '__main__':
    main()
