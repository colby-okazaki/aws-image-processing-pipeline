"""Generates camera-sized test JPEGs for scripts/bench.py. Needs OpenCV, so it runs in the worker image:

    docker compose run --rm --no-deps -v "$PWD/scripts:/scripts:ro" -v /tmp/bench-images:/out \\
      worker python /scripts/gen_images.py 500 /out

Images mix common phone and camera resolutions (2 to 12 megapixels). Gradients, shapes and
sensor-like noise keep file sizes and decode cost close to real photos. Seeded, so reruns
produce the same files. Writes manifest.json with each file's dimensions.
"""
import json
import os
import sys

import cv2
import numpy as np

SIZES = [(4032, 3024), (3024, 4032), (1920, 1080), (2560, 1920), (1600, 1200)]


def make(w: int, h: int, rng: np.random.Generator) -> np.ndarray:
    xs = np.linspace(0, 1, w, dtype=np.float32)
    ys = np.linspace(0, 1, h, dtype=np.float32)[:, None]
    base = rng.uniform(40, 200, 3).astype(np.float32)
    tilt = rng.uniform(-80, 80, (2, 3)).astype(np.float32)
    img = base + xs[None, :, None] * tilt[0] + ys[:, :, None] * tilt[1]
    img = np.clip(img, 0, 255).astype(np.uint8)
    for _ in range(int(rng.integers(8, 20))):
        center = (int(rng.integers(0, w)), int(rng.integers(0, h)))
        color = tuple(int(c) for c in rng.integers(0, 256, 3))
        cv2.circle(img, center, int(rng.integers(w // 40, w // 6)), color, -1, cv2.LINE_AA)
    img = cv2.GaussianBlur(img, (0, 0), 3)
    noise = rng.normal(0, 6, img.shape).astype(np.float32)
    return np.clip(img.astype(np.float32) + noise, 0, 255).astype(np.uint8)


def main() -> None:
    count, out = int(sys.argv[1]), sys.argv[2]
    os.makedirs(out, exist_ok=True)
    rng = np.random.default_rng(7)
    manifest = {}
    for i in range(count):
        w, h = SIZES[i % len(SIZES)]
        name = f"img{i:04d}.jpg"
        cv2.imwrite(os.path.join(out, name), make(w, h, rng), [cv2.IMWRITE_JPEG_QUALITY, 90])
        manifest[name] = [w, h]
    with open(os.path.join(out, "manifest.json"), "w") as f:
        json.dump(manifest, f)
    total = sum(os.path.getsize(os.path.join(out, n)) for n in manifest)
    print(f"wrote {count} images, {total / 1e6:.0f} MB, to {out}")


if __name__ == "__main__":
    main()
