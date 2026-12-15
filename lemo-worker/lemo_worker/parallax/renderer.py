"""Bounded portrait renderer, far-to-near BGRA planes and a single scene encoder.

Perspective math adapted from @maobao_ai, banana3-25d-parallax
1d1703239fdd2c8043165a8511d57bc57abcf0e8 (MIT, see LICENSE.maobao-ai).
All paths belong to the worker. No filenames or encoder flags come from prompts.
"""

import hashlib
import math
import os
import stat
import struct
import subprocess
import tempfile
import threading
import zlib
from pathlib import Path

import cv2 as cv
import numpy as np

from .render_effects import EFFECTS, Atmosphere

CAMERAS = (
    "push",
    "pull",
    "pan",
    "tilt",
    "orbit",
    "truck_left",
    "truck_right",
    "depth",
    "focus",
    "drift",
    "reveal",
    "shake",
    "hold",
)
MOTIONS = ("none", "float", "sway", "drift", "breathe")
STRENGTH = {"low": 0.55, "medium": 1.0, "high": 1.45}


def _png(path, label):
    """Check format and allocation limits before decoding. Strip all ancillary metadata."""
    try:
        if ".." in Path(path).parts:
            raise ValueError("unsafe path")
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
            info = os.fstat(f.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > 24 << 20:
                raise ValueError("invalid image file size")
            data = f.read(info.st_size)
        if data[:8] != b"\x89PNG\r\n\x1a\n" or data[8:16] != b"\0\0\0\rIHDR":
            raise ValueError("expected PNG")
        w, h, bits, color = struct.unpack(">IIBB", data[16:26])
        if min(w, h) < 32 or max(w, h) > 3072 or w * h > 5_000_000 or abs(w / h * 16 / 9 - 1) > 0.03:
            raise ValueError("expected 9:16 canvas up to 2K")
        if bits != 8 or color not in (2, 6):
            raise ValueError("expected 8-bit RGB or RGBA")
        buf = bytearray(data[:8])
        i = 8
        for _ in range(4096):
            n, kind = struct.unpack_from(">I4s", data, i)
            end = i + n + 12
            if (
                end > len(data)
                or zlib.crc32(memoryview(data)[i + 4 : end - 4])
                != struct.unpack_from(">I", data, end - 4)[0]
                or (i != 8 and kind == b"IHDR")
                or kind in (b"acTL", b"tRNS")
            ):
                raise ValueError("invalid PNG chunk")
            if kind in (b"IHDR", b"IDAT", b"IEND"):
                buf += memoryview(data)[i:end]
            i = end
            if kind == b"IEND":
                break
        if kind != b"IEND" or i != len(data):
            raise ValueError("invalid PNG end")
        im = cv.imdecode(np.frombuffer(buf, np.uint8), cv.IMREAD_UNCHANGED)
        if im is None or im.shape != (h, w, 3 if color == 2 else 4):
            raise ValueError("PNG decode failed")
        return im, hashlib.sha256(data).hexdigest()
    except (cv.error, OSError, struct.error, ValueError) as exc:
        raise ValueError(f"{label}: invalid PNG, dimensions or file") from exc


def _write_png(path, im):
    ok, data = cv.imencode(".png", im, [cv.IMWRITE_PNG_COMPRESSION, 2])
    if not ok:
        raise RuntimeError("PNG encoding failed")
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600), "wb") as f:
        f.write(memoryview(data))


def _validate_plan(scene, paths):
    try:
        _check_contract(scene, paths)
    except (KeyError, TypeError, OverflowError) as exc:
        raise ValueError("invalid scene plan") from exc


def _check_contract(scene, paths):
    layers = scene["layers"]
    if not 3 <= len(paths) == len(layers) <= 12:
        raise ValueError("expected one file for each of 3–12 layers")
    prev = math.inf
    for i, layer in enumerate(layers, 1):
        z = layer["z"]
        if not 0 < z < prev or layer["id"] != f"l{i}" or layer.get("order", i) != i:
            raise ValueError(f"l{i}: invalid painter order or depth")
        prev = z
        if layer.get("alpha", "opaque" if i == 1 else "rgba") != ("opaque" if i == 1 else "rgba"):
            raise ValueError("invalid alpha contract")
        if layer.get("motion", "none") not in MOTIONS or (i == 1 and layer.get("motion", "none") != "none"):
            raise ValueError("invalid independent motion")
        if (
            not 0 <= layer.get("blur", 0) <= 6
            or not 0 <= layer.get("safe_bound", 0.025) <= 0.2
            or layer.get("scale", 1) != 1
        ):
            raise ValueError("invalid blur, bounds or scale")
        anchor = layer.get("anchor", [0.5, 0.7])
        if len(anchor) != 2 or not all(0 <= x <= 1 for x in anchor):
            raise ValueError("invalid anchor")
    if layers[0]["z"] / prev > 100:
        raise ValueError("invalid depth span")
    if scene.get("camera", "hold") not in CAMERAS or scene.get("effect", "none") not in EFFECTS:
        raise ValueError("invalid camera or effect")


def _images(paths, scene, shape=None):
    _validate_plan(scene, paths)
    seen = set()
    for i, (path, meta) in enumerate(zip(paths, scene["layers"])):
        name = meta["id"]
        im, sha = _png(path, name)
        shape = shape or im.shape[:2]
        if im.shape[:2] != shape:
            raise ValueError(f"{name}: layer canvas misalignment")
        if not i:
            if im.shape[2] == 4 and cv.extractChannel(im, 3).min() != 255:
                raise ValueError("l1: background must be opaque")
            yield np.ascontiguousarray(im[:, :, :3]), sha
            continue
        if im.shape[2] != 4:
            raise ValueError(f"{name}: missing foreground alpha")
        alpha = cv.extractChannel(im, 3)
        if (
            cv.countNonZero(alpha) > 0.99 * alpha.size
            or cv.countNonZero(cv.compare(alpha, 15, cv.CMP_GT)) < 0.0001 * alpha.size
        ):
            raise ValueError(f"{name}: invalid alpha or empty layer")
        # Premultiply before any filtering, including resizing. Transparent
        # RGB values cannot bleed into the silhouette or defeat duplicate QA.
        buf = cv.cvtColor(im, cv.COLOR_RGBA2mRGBA)
        token = hashlib.sha256(buf).digest()
        if token in seen:
            raise ValueError(f"{name}: duplicate plane")
        seen.add(token)
        yield buf, sha


def _over(dst, src):
    mask = cv.bitwise_not(cv.extractChannel(src, 3))
    cv.multiply(dst, cv.cvtColor(mask, cv.COLOR_GRAY2BGR), dst, scale=1.0 / 255)
    cv.add(dst, cv.cvtColor(src, cv.COLOR_BGRA2BGR), dst)


def composition_map(main):
    """Measure source contours before extraction. These are projected regions, not semantic depth labels."""
    cv.setNumThreads(1)
    source, sha = _png(main, "main")
    if source.shape[2] == 4 and cv.extractChannel(source, 3).min() != 255:
        raise ValueError("main: transparent source")
    small = cv.resize(source[:, :, :3], (270, 480), interpolation=cv.INTER_AREA)
    # Equal-luminance objects can differ strongly in hue. Retain all three channels.
    if int(np.max(np.ptp(small, axis=(0, 1)))) < 4:
        raise ValueError("main: blank canvas")
    edges = cv.Canny(cv.GaussianBlur(small, (5, 5), 0), 30, 80)
    closed = cv.morphologyEx(edges, cv.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    _, _, areas, _ = cv.connectedComponentsWithStats(closed, connectivity=8)
    regions = []
    for x, y, w, h, n in sorted(areas[1:].tolist(), key=lambda a: -a[4]):
        if n < 40 or min(w,h) < 6 or w*h > 270*480*.88:
            continue
        regions.append([round(x/270,3),round(y/480,3),round((x+w)/270,3),round((y+h)/480,3)])
        if len(regions) == 10:
            break
    return {"source_sha256": sha, "canvas": [source.shape[1],source.shape[0]],
            "edge_regions_xyxy": regions, "edge_fraction": round(cv.countNonZero(edges)/edges.size,5)}


def validate_layers(main, paths, scene, preview):
    """Fail closed on broken geometry and material reconstruction errors.

    Content, character and inpainting semantics still require visual review.
    """
    cv.setNumThreads(1)
    original, source_sha = _png(main, "main")
    if original.shape[2] == 4 and cv.extractChannel(original, 3).min() != 255:
        raise ValueError("main: transparent source")
    original = np.ascontiguousarray(original[:, :, :3])
    h, w = original.shape[:2]
    report = []
    warnings = []
    # Long black edge strips often indicate a letterboxed reference. Record
    # rather than reject a dark composition on this heuristic alone.
    if any(np.max(edge) < 5 for edge in (original[:3], original[-3:], original[:, :3], original[:, -3:])):
        warnings.append("main: inspect black edges or letterboxing")
    visible = np.zeros((h, w), np.uint8)
    for i, (img, sha) in enumerate(_images(paths, scene, (h, w))):
        name = scene["layers"][i]["id"]
        item = {"id": name, "sha256": sha, "source_sha256": source_sha}
        if i == 0:
            composite = img
            if np.max(img) < 8:
                raise ValueError("l1: black plate")
        else:
            alpha = cv.extractChannel(img, 3)
            mask = cv.compare(alpha, 127, cv.CMP_GT)
            item["coverage"] = round(cv.countNonZero(alpha) / alpha.size, 5)
            item["bounds"] = list(cv.boundingRect(alpha))
            if cv.countNonZero(mask) > 0:
                solid = cv.compare(alpha, 255, cv.CMP_EQ)
                if cv.countNonZero(solid) > 0.005 * solid.size:
                    diff = cv.absdiff(composite, cv.cvtColor(img, cv.COLOR_BGRA2BGR))
                    if max(cv.mean(diff, mask=solid)) < 1:
                        warnings.append(f"{name}: foreground repeated beneath cutout, inspect inpainting")
                if cv.countNonZero(cv.inRange(alpha, 1, 254)) == 0:
                    warnings.append(f"{name}: hard cutout edges, inspect silhouette")
                visible[mask > 0] = i
            _over(composite, img)
        report.append(item)
    delta = cv.absdiff(original, composite)
    mae = round(float(np.mean(delta)), 3)
    severe = cv.bitwise_not(cv.inRange(delta, (0, 0, 0), (72, 72, 72)))
    bad = cv.countNonZero(severe) / severe.size
    if mae > 25 or bad > 0.12:
        raise ValueError(f"composite misalignment or missing content: MAE {mae}, changed area {bad:.1%}")
    for i, item in enumerate(report):
        mask = cv.compare(visible, i, cv.CMP_EQ)
        area = cv.countNonZero(mask)
        item["visible_fraction"] = round(area/mask.size, 5)
        item["visible_bounds"] = list(cv.boundingRect(mask)) if area else None
        item["depth_z"] = scene["layers"][i]["z"]
        if i and not area:
            warnings.append(item["id"] + ": translucent or fully occluded, check layer order")
        if area and cv.countNonZero(cv.bitwise_and(severe, mask)) > 0.45 * area:
            raise ValueError(item["id"] + ": position or appearance differs from source")
        if i:
            edge = cv.morphologyEx(mask, cv.MORPH_GRADIENT, np.ones((5, 5), np.uint8))
            if cv.countNonZero(cv.bitwise_and(edge, severe)) > 0.2 * cv.countNonZero(edge):
                warnings.append(item["id"] + ": possible fringe or displacement")
    _write_png(preview, composite)
    return {
        "ok": True,
        "size": [w, h],
        "layers": report,
        "mae": mae,
        "changed_area": round(bad, 5),
        "warnings": warnings,
        "semantic_review": "manual",
    }


def _ease(t):
    t = max(0.0, min(1.0, t))
    return t * t * (3 - 2 * t)


def _camera(name, t, seconds, cue, power):
    # Ease towards the aligned spoken cue, while preserving a continuous path.
    u = 0.65 * _ease(t) + 0.35 * _ease((t - cue) / 0.55 + 0.5)
    swing = 2 * u - 1
    peak = math.exp(-(((t - cue) / 0.13) ** 2))
    x = y = z = yaw = pitch = 0.0
    if name == "push":
        z = 0.085 * u
    elif name == "pull":
        z = 0.095 * (1 - u)
    elif name == "pan":
        x = 0.045 * swing
        yaw = 0.009 * swing
    elif name == "tilt":
        y = -0.045 * swing
        pitch = 0.015 * swing
    elif name == "orbit":
        x = 0.045 * swing
        yaw = -0.014 * swing
        z = 0.025 * (1 - swing * swing)
    elif name.startswith("truck_"):
        x = (0.06 if name == "truck_right" else -0.06) * swing
    elif name == "depth":
        x = 0.022 * swing
        z = 0.115 * u
    elif name == "drift":
        x = 0.014 * swing
        y = 0.008 * math.sin(math.pi * u)
        pitch = -0.005 * u
    elif name == "reveal":
        z = 0.11 * (1 - u)
        y = -0.018 * u
        yaw = 0.009 * swing
    elif name == "shake":
        x = 0.007 * peak * math.sin(37 * seconds)
        y = 0.004 * peak * math.sin(23 * seconds)
        yaw = 0.0025 * peak * math.sin(15 * seconds)
    return np.array([x, y, z, yaw, pitch]) * power


def _project(w, h, z, pose, layer, t, seconds, cue, power):
    # Adapted plane homography from the MIT upstream. Camera position is
    # expressed in nearest-plane widths, heights and units of depth.
    cx, cy = w * 0.5, h * 0.5
    f = w * 1.35
    x, y, dolly, yaw, pitch = pose
    cyaw, syaw = math.cos(yaw), math.sin(yaw)
    cp, sp = math.cos(pitch), math.sin(pitch)
    ry = np.array([[cyaw, 0, syaw], [0, 1, 0], [-syaw, 0, cyaw]])
    rx = np.array([[1, 0, 0], [0, cp, -sp], [0, sp, cp]])
    corners = np.float32([[0, 0], [w, 0], [w, h], [0, h]])
    points = corners.astype(float)
    motion = layer.get("motion", "none")
    amount = min(layer.get("safe_bound", 0.025), 0.012 * power)
    phase = seconds * 2.4
    if motion == "float":
        points[:, 1] += h * amount * math.sin(phase) * (0.6 + 0.4 * math.exp(-(((t - cue) / 0.18) ** 2)))
    elif motion == "drift":
        points[:, 0] += w * amount * (2 * _ease(t) - 1)
    elif motion in ("sway", "breathe"):
        pivot = np.array(layer.get("anchor", [0.5, 0.7])) * [w, h]
        if motion == "breathe":
            points[:, 1] += (points[:, 1] - pivot[1]) * amount * 0.42 * math.sin(0.83 * phase)
        else:
            angle = amount * 0.42 * math.sin(phase)
            a, b = math.cos(angle), math.sin(angle)
            points = (points - pivot) @ np.array([[a, b], [-b, a]]) + pivot
    world = np.column_stack(((points - [cx, cy]) * z / f, np.full(4, z)))
    p = (world - [x * w / f, y * h / f, dolly]) @ (rx @ ry)
    dst = p[:, :2] * f / p[:, 2, None]
    # Every plane, including any edge-clipped foreground, must continue to
    # cover the viewport. Find the minimum common zoom from the four edge
    # half-spaces. Lock it for the shot to avoid breathing at the edges.
    ed = np.roll(dst, -1, axis=0) - dst
    normal = np.column_stack((ed[:, 1], -ed[:, 0]))
    distance = (normal * dst).sum(axis=1)
    if np.min(distance) <= 0:
        raise ValueError("unsafe projection")
    zoom = float(np.max((np.abs(normal) @ [cx + 2, cy + 2]) / distance))
    return cv.getPerspectiveTransform(corners, np.float32(dst + [cx, cy])), zoom


def _planes(paths, scene, size):
    w, h = size
    layers = []
    for i, (image, _) in enumerate(_images(paths, scene)):
        image = cv.resize(
            image, size, interpolation=cv.INTER_AREA if image.shape[0] > h else cv.INTER_LINEAR
        )
        info = scene["layers"][i]
        sigma = info.get("blur", 0) * w / 1080
        if sigma > 0.1:
            image = cv.GaussianBlur(image, (0, 0), sigma)
        blur = None
        if scene.get("camera") == "focus":
            blur = cv.GaussianBlur(image, (0, 0), max(0.7, 5 * w / 1080))
        x, y, bw, bh = cv.boundingRect(cv.extractChannel(image, 3)) if i else (0, 0, w, h)
        bbox = np.float32([[[x, y], [x + bw, y], [x + bw, y + bh], [x, y + bh]]])
        layers.append((image, blur, bbox))
    return layers


def _compose(layers, matrices, size, focus, save_fg):
    w, h = size
    for idx, ((image, blur, bbox), matrix) in enumerate(zip(layers, matrices)):
        if blur is not None:
            amount = abs(focus - idx / (len(layers) - 1))
            image = cv.addWeighted(image, 1 - amount, blur, amount, 0)
        if idx == 0:
            frame = cv.warpPerspective(image, matrix, size)
        else:
            x, y, bw, bh = cv.boundingRect(cv.perspectiveTransform(bbox, matrix))
            left, top = max(0, x - 3), max(0, y - 3)
            right, bottom = min(w, x + bw + 3), min(h, y + bh + 3)
            if idx == len(layers) - 1 and save_fg:
                foreground = np.zeros((h, w, 4), np.uint8)
            if right <= left or bottom <= top:
                continue
            local = np.array([[1, 0, -left], [0, 1, -top], [0, 0, 1]]) @ matrix
            src = cv.warpPerspective(image, local, (right - left, bottom - top))
            _over(frame[top:bottom, left:right], src)
            if idx == len(layers) - 1 and save_fg:
                foreground[top:bottom, left:right] = cv.cvtColor(src, cv.COLOR_mRGBA2RGBA)
    if save_fg:
        _write_png(save_fg, foreground)
    return frame


def hybrid_samples(path, frames, fps, size):
    """Decode the enhanced clip before caching. Ship previews from the actual final look."""
    from .joins import _frames
    w, h = size
    grabs = ((0, "first"), (frames // 2, "middle"), (frames - 1, "last"))
    for i, raw in enumerate(_frames(path, frames, fps, w, h)):
        for index, label in grabs:
            if i == index:
                yuv = np.frombuffer(raw, np.uint8).reshape((h * 3 // 2, w))
                frame = cv.cvtColor(yuv, cv.COLOR_YUV2BGR_I420)
                if not frame.any():
                    raise ValueError("black render frame")
                _write_png(path + "." + label + ".png", frame)


def render_scene(
    scene, paths, output, frames, fps, *, size=(1080, 1920), intensity="medium", cue=0.5, seed=0
):
    """Encode exactly the approved frame count. The MP4 is committed atomically."""
    output = os.fspath(output)
    w, h = size
    if (
        fps not in (30, 60)
        or not isinstance(frames, int)
        or not 1 <= frames <= fps * 60
        or not 0 <= cue <= 1
        or intensity not in STRENGTH
        or w % 2
        or h % 2
        or min(w, h) < 32
        or w > 1080
        or h > 1920
        or abs(w / h * 16 / 9 - 1) > 0.03
    ):
        raise ValueError("invalid video limits")
    cv.setNumThreads(1)
    planes = _planes(paths, scene, size)
    power = STRENGTH[intensity]
    camera = scene.get("camera", "hold")
    fx = Atmosphere(scene.get("effect", "none"), size, seed)
    zoom = 1.0
    projections = []
    depth = scene["layers"][-1]["z"]
    for i in range(frames):
        t = i / max(1, frames - 1)
        pose = _camera(camera, t, i / fps, cue, power)
        transforms = []
        for meta in scene["layers"]:
            matrix, safe = _project(w, h, meta["z"] / depth, pose, meta, t, i / fps, cue, power)
            zoom = max(zoom, safe)
            transforms.append(matrix)
        projections.append(transforms)
    if zoom > 1.5:
        raise ValueError("excessive camera movement")
    crop = np.array([[zoom, 0, (1 - zoom) * w / 2], [0, zoom, (1 - zoom) * h / 2], [0, 0, 1]])
    grabs = ((0, "first"), (frames // 2, "middle"), (frames - 1, "last"))
    with tempfile.TemporaryDirectory(dir=Path(output).parent) as tmp:
        dest = os.path.abspath(os.path.join(tmp, "scene.mp4"))
        command = [
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "bgr24",
            "-s",
            f"{w}x{h}",
            "-r",
            str(fps),
            "-i",
            "pipe:0",
            "-an",
            "-filter_threads",
            "1",
            "-c:v",
            "libx264",
            "-threads",
            "2",
            "-preset",
            "veryfast",
            "-crf",
            "16",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "+faststart",
            dest,
        ]
        proc = subprocess.Popen(
            command, stdin=subprocess.PIPE, stderr=subprocess.DEVNULL, env={"PATH": os.defpath, "LANG": "C"}
        )
        watchdog = threading.Timer(1200, proc.kill)
        watchdog.start()
        try:
            for i, transforms in enumerate(projections):
                t = i / max(1, frames - 1)
                frame = _compose(
                    planes,
                    [crop @ m for m in transforms],
                    size,
                    _ease((t - cue) / 0.45 + 0.5),
                    output + ".fg.png" if i == frames - 1 else None,
                )
                frame = fx.apply(frame, i / fps, t, cue)
                for index, label in grabs:
                    if i == index:
                        if cv.mean(frame)[:3] == (0.0, 0.0, 0.0):
                            raise ValueError("black render frame")
                        _write_png(output + "." + label + ".png", frame)
                proc.stdin.write(memoryview(frame))
            proc.stdin.close()
            if proc.wait(timeout=60) or os.stat(dest).st_size < 100:
                raise RuntimeError("scene encoding failed")
            os.replace(dest, output)
        finally:
            watchdog.cancel()
            if proc.poll() is None:
                proc.kill()
            proc.wait()
            if not proc.stdin.closed:
                proc.stdin.close()
    return {
        "ok": True,
        "frames": frames,
        "fps": fps,
        "size": [w, h],
        "zoom": round(zoom, 6),
        "camera": camera,
        "cue": cue,
        "effect": scene.get("effect", "none"),
        "seed": seed,
    }
