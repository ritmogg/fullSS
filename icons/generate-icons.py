#!/usr/bin/env python3
"""Generate FullSS extension icons (16/32/48/128 px).

Draws a rounded-square indigo -> violet gradient with a white "page capture"
motif (a page with corner brackets and a camera lens), supersampled 8x and
downscaled with LANCZOS for crisp small sizes.

Usage: python3 icons/generate-icons.py   (requires Pillow)
"""
import os
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
SIZES = (16, 32, 48, 128)
SS = 8  # supersampling factor
TOP = (79, 70, 229)      # indigo-600
BOTTOM = (147, 51, 234)  # purple-600


def gradient(n):
    img = Image.new("RGB", (n, n))
    px = img.load()
    for y in range(n):
        for x in range(n):
            t = (x * 0.35 + y * 0.65) / (n - 1)
            px[x, y] = tuple(round(a + (b - a) * t) for a, b in zip(TOP, BOTTOM))
    return img


def render(size):
    n = size * SS
    s = n / 128.0  # design on a 128 grid
    small = size <= 16

    bg = gradient(n).convert("RGBA")
    mask = Image.new("L", (n, n), 0)
    pad = 0 if small else 4 * s
    ImageDraw.Draw(mask).rounded_rectangle(
        (pad, pad, n - 1 - pad, n - 1 - pad), radius=28 * s, fill=255)

    fg = Image.new("L", (n, n), 0)
    d = ImageDraw.Draw(fg)
    w = (12 if small else 9) * s  # bracket stroke width

    # Corner capture brackets
    m0, m1, L = 22 * s, 106 * s, 24 * s
    for cx, cy, dx, dy in ((m0, m0, 1, 1), (m1, m0, -1, 1), (m0, m1, 1, -1), (m1, m1, -1, -1)):
        d.rounded_rectangle(_box(cx, cy, cx + dx * L, cy + dy * w), radius=w / 2, fill=255)
        d.rounded_rectangle(_box(cx, cy, cx + dx * w, cy + dy * L), radius=w / 2, fill=255)

    # Camera body
    body = (34 * s, 46 * s, 94 * s, 88 * s)
    d.rounded_rectangle(body, radius=10 * s, fill=255)
    d.rounded_rectangle((50 * s, 38 * s, 72 * s, 50 * s), radius=4 * s, fill=255)
    # Lens (cut out, then inner dot)
    cx, cy = 64 * s, 67 * s
    r_out, r_in = (14 if small else 15) * s, (6 if small else 8) * s
    d.ellipse((cx - r_out, cy - r_out, cx + r_out, cy + r_out), fill=0)
    if not small:
        d.ellipse((cx - r_in, cy - r_in, cx + r_in, cy + r_in), fill=255)
        d.ellipse((80 * s, 52 * s, 86 * s, 58 * s), fill=0)  # flash

    white = Image.new("RGBA", (n, n), (255, 255, 255, 255))
    out = Image.composite(white, bg, fg)
    out.putalpha(mask)
    return out.resize((size, size), Image.LANCZOS)


def _box(x0, y0, x1, y1):
    return (min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))


def main():
    for size in SIZES:
        path = os.path.join(HERE, f"icon{size}.png")
        render(size).save(path, optimize=True)
        print("wrote", path)


if __name__ == "__main__":
    main()
