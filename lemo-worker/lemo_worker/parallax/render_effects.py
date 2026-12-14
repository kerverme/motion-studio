"""Deterministic procedural overlays. Motion uses wall time, never frame count."""

import math

import cv2 as cv
import numpy as np

EFFECTS = (
    "none",
    "smoke",
    "fog",
    "rain",
    "snow",
    "dust",
    "embers",
    "fireflies",
    "stars",
    "rays",
    "flicker",
    "water",
)


class Atmosphere:
    def __init__(self, effect, size, seed):
        self.effect = effect
        self.size = size
        w, h = size
        self.small = max(32, w // 2), max(32, h // 2)
        rng = np.random.default_rng(seed)
        self.particles = rng.random((135 if effect == "rain" else 66, 5)).tolist()
        if effect in ("smoke", "fog", "rays"):
            sw, sh = self.small
            y, x = np.indices((sh, sw), dtype=np.float32)
            if effect == "rays":
                # Angular light shafts radiating from the upper left.
                ray = np.arctan2(x - 0.25 * sw, y + 0.13 * sh)
                density = np.maximum(0, np.cos(ray * 36) * np.sin(ray * 19)) ** 2
                density = cv.GaussianBlur(density, (0, 0), max(1, sw / 120)) * (1 - y / sh) ** 2
            else:
                density = cv.resize(
                    rng.random((14, 9)).astype(np.float32), self.small, interpolation=cv.INTER_CUBIC
                )
                density *= cv.resize(
                    rng.random((7, 6)).astype(np.float32), self.small, interpolation=cv.INTER_CUBIC
                )
                if effect == "smoke":
                    density *= np.exp(-((x / sw - 0.5) ** 2) / 0.045)
            self.mist = np.uint8(np.clip(density, 0, 1) * 55)

    def apply(self, frame, seconds, t, cue):
        name = self.effect
        if name == "none":
            return frame
        w, h = self.size
        sw, sh = self.small
        if name == "flicker":
            pulse = math.exp(-(((t - cue) / 0.12) ** 2))
            gain = 1 - 0.26 * pulse + 0.024 * math.sin(11 * seconds)
            return cv.convertScaleAbs(frame, alpha=gain)
        if name == "water":
            # Restrict subtle highlights to the lower reflection band.
            wave = np.zeros((sh // 4, sw, 3), np.uint8)
            for x, y, z, a, b in self.particles:
                phase = seconds * (1 + z) + a * math.tau
                x0 = int((x + 0.015 * math.sin(phase)) * sw)
                y0 = int((y + 0.01 * math.cos(phase)) * sh / 4)
                v = 13 * (1 + math.sin(phase))
                cv.line(wave, (x0, y0), (x0 + int(sw * 0.07 * b), y0), (v, v, v * 0.9), 1, cv.LINE_AA)
            view = frame[h * 3 // 4 :]
            cv.add(view, cv.resize(wave, (w, len(view))), view)
            return frame
        if name in ("smoke", "fog", "rays"):
            if name == "rays":
                mist = cv.convertScaleAbs(self.mist, alpha=0.8 + 0.2 * math.sin(seconds))
            else:
                tx = 0.018 * seconds * sw
                ty = -0.065 * seconds * sh if name == "smoke" else 0.0
                mist = cv.warpAffine(
                    self.mist,
                    np.float32([[1, 0, tx], [0, 1, ty]]),
                    self.small,
                    borderMode=cv.BORDER_REFLECT_101,
                )
            layer = cv.cvtColor(mist, cv.COLOR_GRAY2BGR)
        else:
            layer = np.zeros((sh, sw, 3), np.uint8)
            speed = {
                "snow": 0.1,
                "dust": -0.024,
                "embers": -0.12,
                "fireflies": -0.034,
                "stars": 0,
                "rain": 1.1,
            }[name]
            for x, y, z, a, b in self.particles:
                phase = math.tau * a + seconds * (1.5 + z)
                dy = speed * seconds * (0.65 + z)
                yy = int(((y + dy) % 1) * sh)
                dx = -0.18 * dy if name == "rain" else 0 if name == "stars" else 0.023 * math.sin(phase)
                xx = int(((x + dx) % 1) * sw)
                if name == "rain":
                    length = max(4, int(sh * (0.016 + 0.02 * z)))
                    cv.line(
                        layer, (xx, yy), (xx - int(length * 0.18), yy + length), (68, 57, 39), 1, cv.LINE_AA
                    )
                else:
                    fade = min(1.0, yy / (0.05 * sh), (sh - yy) / (0.05 * sh))
                    light = fade * (0.25 + 0.75 * b) * (0.7 + 0.3 * math.sin(phase))
                    color = {
                        "snow": (188, 171, 162),
                        "stars": (186, 209, 238),
                        "dust": (56, 66, 71),
                        "embers": (35, 117, 242),
                        "fireflies": (66, 230, 206),
                    }[name]
                    cv.circle(
                        layer,
                        (xx, yy),
                        max(1, int((0.0015 + z * 0.004) * sw)),
                        tuple(v * light for v in color),
                        -1,
                        cv.LINE_AA,
                    )
            if name in ("fireflies", "embers", "stars", "dust"):
                layer = cv.addWeighted(
                    layer, 0.85, cv.GaussianBlur(layer, (0, 0), max(1.0, sw / 120)), 1.8, 0
                )
        return cv.add(frame, cv.resize(layer, self.size))
