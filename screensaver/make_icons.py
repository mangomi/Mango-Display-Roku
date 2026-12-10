"""White-background icons for the Mango Display screensaver.
Takes the two words from images/logo.png (transparent, brand colours) and puts
them where the channel's dark icons have them, on a white canvas.
Usage: python3 -I make_white_icons.py <repo root> <out dir>
"""
import subprocess, sys, os

root, out = sys.argv[1], sys.argv[2]
os.makedirs(out, exist_ok=True)

def size(path):
    r = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                        "stream=width,height", "-of", "csv=p=0", path], capture_output=True, text=True, check=True)
    w, h = r.stdout.strip().split(",")[:2]
    return int(w), int(h)

def rgba(path, vf=None):
    cmd = ["ffmpeg", "-v", "error", "-i", path]
    if vf: cmd += ["-vf", vf]
    cmd += ["-f", "rawvideo", "-pix_fmt", "rgba", "-"]
    return subprocess.run(cmd, capture_output=True, check=True).stdout

def bbox(buf, w, h, test, x0=0, x1=None):
    x1 = w if x1 is None else x1
    xs, ys = [], []
    for y in range(h):
        row = y * w * 4
        for x in range(x0, x1):
            i = row + x * 4
            if test(buf[i], buf[i+1], buf[i+2], buf[i+3]):
                xs.append(x); ys.append(y)
    return min(xs), min(ys), max(xs) + 1, max(ys) + 1

logo = os.path.join(root, "images/logo.png")
lw, lh = size(logo)
lb = rgba(logo)
ink = lambda r, g, b, a: a > 40
# the gap between the two words = the widest run of empty columns inside the logo
cols = [any(lb[(y * lw + x) * 4 + 3] > 40 for y in range(lh)) for x in range(lw)]
first, last = cols.index(True), lw - 1 - cols[::-1].index(True)
best, run, start = (0, 0), 0, 0
for x in range(first, last + 1):
    if not cols[x]:
        if run == 0: start = x
        run += 1
        if run > best[0]: best = (run, start)
    else:
        run = 0
split = best[1] + best[0] // 2
words = [bbox(lb, lw, lh, ink, 0, split), bbox(lb, lw, lh, ink, split, lw)]
print("logo words:", words)

for name in ("icon_fhd.png", "icon_hd.png", "icon_sd.png"):
    src = os.path.join(root, "images", name)
    w, h = size(src)
    b = rgba(src)
    # text in the dark icon: clearly brighter than the navy backdrop
    green = lambda r, g, bl, a: g > 110 and g > r + 30
    orange = lambda r, g, bl, a: r > 150 and r > bl + 60
    targets = [bbox(b, w, h, green), bbox(b, w, h, orange)]
    canvas = bytearray(b"\xff" * (w * h * 3))
    for (sx0, sy0, sx1, sy1), (tx0, ty0, tx1, ty1) in zip(words, targets):
        tw, th = tx1 - tx0, ty1 - ty0
        piece = rgba(logo, f"crop={sx1-sx0}:{sy1-sy0}:{sx0}:{sy0},scale={tw}:{th}:flags=lanczos")
        for y in range(th):
            for x in range(tw):
                i = (y * tw + x) * 4
                a = piece[i + 3]
                if a == 0: continue
                o = ((ty0 + y) * w + tx0 + x) * 3
                for c in range(3):
                    canvas[o + c] = (piece[i + c] * a + 255 * (255 - a) + 127) // 255
    dst = os.path.join(out, name)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{w}x{h}",
                    "-i", "-", "-frames:v", "1", dst], input=bytes(canvas), check=True)
    print(name, f"{w}x{h}", "words at", targets, os.path.getsize(dst), "bytes")
