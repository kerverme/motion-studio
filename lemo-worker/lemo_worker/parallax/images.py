"""Gemini Developer API v1beta. Only call generate from a reserved paid operation.

The GET checks catalog visibility. Successful visibility cannot certify the
project's billing, quota or generation quality. See docs/parallax/PROVIDER.md.
"""
import base64
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import re
import tempfile
import struct
import threading
import time

from PIL import Image, ImageOps, __version__ as pillow_version
from motion_worker import config

MODEL = "gemini-nano-banana-3"
API_REVISION = "2026-05-20"
HOST = "generativelanguage.googleapis.com"
MODEL_PATH = f"/v1beta/models/{MODEL}"
SIZES = {"1K": (756, 1344), "2K": (1530, 2720)}
REQUEST_VERSION = 2  # Nano Banana image requests must omit max_output_tokens.
MAX_REFS = 14
MIB = 1024 ** 2
MAX_IMAGE_BYTES = 18 * MIB
# A completed interaction can carry more than the requested outputs: interim images from
# thinking and, depending on the API revision, the submitted input. Size the read for both.
# An over-tight limit throws away a result the provider already generated and billed.
EXTRA_IMAGES = 3
MAX_RESPONSE_BYTES = 320 * MIB
_PROBE_LOCK = threading.Lock()
_GENERATION_LOCK = threading.Lock()  # one paid call at a time per worker process
_cached = None
_next_call = 0.0


class ImageProviderError(RuntimeError):
    """Only local error codes and a small allowlist of counters leave the adapter."""

    def __init__(self, code, *, uncertain=False, retry_after=0, usage=None):
        self.code = code
        self.uncertain = uncertain
        self.retry_after = retry_after
        self.usage = usage or {}
        super().__init__(f"Nano Banana 3 · {code}")


def _key():
    key = os.getenv("GEMINI_API_KEY", "").strip()
    if not key or not key.isascii() or not key.isprintable() or " " in key:
        raise ImageProviderError("missing_key")
    return key


def _bad_request(response):
    """Expose only known local reasons. Never store provider text, inputs or credentials."""
    try:
        raw = response.read(16385)
        if len(raw) > 16384:
            raise ValueError()
        data = json.loads(raw)
        if not isinstance(data, dict) or any(k in data for k in ('id', 'usage', 'steps', 'outputs')):
            raise ValueError()
        error = data.get('error')
        if not isinstance(error, dict):
            raise ValueError()
        status = error.get('status') or error.get('code')
        message = str(error.get('message', '')).lower()
        if 'max_output_tokens' in message or 'maxoutputtokens' in message:
            return ImageProviderError('http_400_token_limit')
        if status in ('INVALID_ARGUMENT', 'invalid_argument'):
            return ImageProviderError('http_400_invalid_argument')
        return ImageProviderError('http_400')
    except (ValueError, RecursionError, OSError, http.client.HTTPException):
        return ImageProviderError('http_400', uncertain=True)


def _request(key, body=None, max_bytes=MIB):
    """One TLS request to a constant origin. No redirects, retries or logged response bodies."""
    paid = body is not None
    headers = {"x-goog-api-key": key, "Accept": "application/json"}
    if paid:
        headers.update({"Api-Revision": API_REVISION, "Content-Type": "application/json"})
    conn = http.client.HTTPSConnection(HOST, timeout=10 if paid else 4)
    try:
        conn.request("POST" if paid else "GET", "/v1beta/interactions" if paid else MODEL_PATH,
                     body=body, headers=headers)
        if paid:
            conn.sock.settimeout(360)
        response = conn.getresponse()
        if response.status == 429:
            value = response.getheader("Retry-After", "")
            delay = int(value) if re.fullmatch(r"[0-9]{1,5}", value) else 60
            raise ImageProviderError("rate_limited", retry_after=max(delay, 1))
        if response.status in (401, 403):
            raise ImageProviderError("auth")
        if response.status == 404:
            raise ImageProviderError("model_unavailable")
        if paid and response.status == 400:
            raise _bad_request(response)
        if response.status != 200:
            raise ImageProviderError(f"http_{response.status}", uncertain=paid)
        if response.length is not None and response.length > max_bytes:
            raise ImageProviderError("response_too_large", uncertain=paid,
                                     usage={"response_bytes": response.length, "response_limit": max_bytes})
        # Bound chunked responses too. Never fetch a file URI supplied in a result.
        raw = response.read(max_bytes + 1)
        if len(raw) > max_bytes:
            raise ImageProviderError("response_too_large", uncertain=paid, usage={"response_limit": max_bytes})
        data = json.loads(raw)
        del raw
        if not isinstance(data, dict):
            raise ImageProviderError("invalid_response", uncertain=paid)
        return data
    except TimeoutError:
        raise ImageProviderError("timeout", uncertain=paid) from None
    except (OSError, http.client.HTTPException):
        raise ImageProviderError("network", uncertain=paid) from None
    except (ValueError, RecursionError):
        raise ImageProviderError("invalid_response", uncertain=paid) from None
    finally:
        conn.close()


def _deny(key, reason, ttl):
    global _cached
    with _PROBE_LOCK:
        fingerprint = hashlib.sha256(key.encode()).digest()
        _cached = (fingerprint, time.monotonic() + ttl, reason)


def _visibility(key):
    global _cached
    fingerprint = hashlib.sha256(key.encode()).digest()
    with _PROBE_LOCK:
        if _cached and _cached[0] == fingerprint and time.monotonic() < _cached[1]:
            return _cached[2]
        try:
            model = _request(key)
            methods = model.get("supportedGenerationMethods")
            if (model.get("name") != f"models/{MODEL}" or not isinstance(methods, list)
                    or "generateContent" not in methods):
                raise ImageProviderError("model_unavailable")
            reason, ttl = "", 300
        except ImageProviderError as error:
            reason, ttl = error.code, max(15, error.retry_after)
        _cached = (fingerprint, time.monotonic() + ttl, reason)
        return reason


def probe():
    """Cache the exact model metadata result without persisting any credentials."""
    try:
        reason = _visibility(_key())
    except ImageProviderError as error:
        reason = error.code
    return {"model": MODEL, "available": not reason, "reason": reason,
            "api": "gemini_developer_v1beta", "generation_verified": False}


def _path(name):
    root = Path(config.WORKDIR).resolve()
    try:
        path = Path(name)
        resolved = path.resolve()
        if path.is_symlink() or ".." in path.parts or root not in resolved.parents:
            raise ValueError("path outside worker")
        return resolved
    except (OSError, TypeError, RuntimeError, ValueError):
        raise ImageProviderError("invalid_path") from None


def _reference(path, expected_size=None):
    if not path.is_file() or path.stat().st_size > MAX_IMAGE_BYTES:
        raise ImageProviderError("invalid_reference")
    try:
        with Image.open(path, formats=("PNG", "JPEG")) as image:
            if (image.width * image.height > 5_000_000 or max(image.size) > 4096
                    or getattr(image, "is_animated", False)
                    or (expected_size and image.size != expected_size)):
                raise ImageProviderError("invalid_reference_size")
            # Keep registration, honor camera rotation, strip EXIF, appended data and text metadata.
            # Avoid EXIF parsing on old installs (GHSA-g4qv-2jxx-769h).
            oriented = ImageOps.exif_transpose(image) if int(pillow_version.split(".")[0]) >= 13 else image
            if expected_size and oriented.size != expected_size:
                raise ImageProviderError("invalid_reference_size")
            picture = oriented.convert("RGBA" if image.has_transparency_data else "RGB")
            picture.info.clear()
            stream = io.BytesIO()
            picture.save(stream, "PNG", compress_level=2)
            return stream.getvalue()
    except (OSError, ValueError, Image.DecompressionBombError, SyntaxError, struct.error, OverflowError):
        raise ImageProviderError("invalid_reference") from None


def _payload(prompt, references, resolution, mode, count):
    if (not isinstance(resolution, str) or resolution not in SIZES or not isinstance(mode, str)
            or mode not in {"main", "reference", "plate", "layer", "decompose"}
            or not isinstance(prompt, str) or not prompt.strip() or len(prompt.encode(errors="replace")) > 24576
            or re.search(r"[\ud800-\udfff]", prompt)
            or not isinstance(references, list) or len(references) > MAX_REFS
            or (not 3 <= count <= 6 if mode == "decompose" else count != 1)):
        raise ImageProviderError("invalid_request")
    registered = mode in ("plate", "layer", "decompose")
    if registered and len(references) != 1:
        raise ImageProviderError("missing_source")
    parts, total = [], 0
    for name in references:
        png = _reference(_path(name), SIZES[resolution] if registered else None)
        total += len(png)
        if total > 32 * MIB:
            raise ImageProviderError("reference_limit")
        parts.append({"type": "image", "mime_type": "image/png",
                      "data": base64.b64encode(png).decode("ascii")})
    instruction = {
        "main": "Create ONE full-bleed cinematic scene. Follow references for identity and style. "
                "Leave extra scenery around the subject for camera moves and clear space at the bottom.",
        "reference": "Create ONE character or style reference on a neutral opaque background.",
        "plate": "Remove the described foreground objects and inpaint the missing background. "
                 "Return ONE complete opaque plate with the original perspective and canvas.",
        "layer": "Isolate only the requested elements on ONE transparent full-canvas RGBA PNG. "
                 "Preserve position, edge coverage, lighting, and scale exactly.",
        "decompose": f"Decompose the input into exactly {count} registered full-canvas PNG images in "
                     "the specified far-to-near order. First return the clean opaque background with "
                     "occluded areas inpainted. Return the remaining groups as transparent RGBA images. "
                     "Keep original pixel coordinates and scale. No recentering, cropping or contact sheet."
    }[mode]
    parts.append({"type": "text", "text": f"{instruction} Omit lettering and captions.\n{prompt}"})
    fmt = {"type": "image", "image_size": resolution, "aspect_ratio": "9:16", "mime_type": "image/png"}
    if mode != "decompose":  # auto is required to keep the background opaque and cutouts transparent
        fmt["background"] = "transparent" if mode == "layer" else "opaque"
    return json.dumps({
        "model": MODEL, "store": False, "input": parts, "response_format": fmt,
        "generation_config": {"thinking_level": "high" if registered else "medium"},
    }, ensure_ascii=False, separators=(",", ":")).encode()


def _validate_png(raw, size, cutout, check_content=False):
    if (len(raw) > MAX_IMAGE_BYTES or len(raw) < 33 or raw[24] != 8 or raw[25] not in (2, 6)
            or not raw.endswith(b"\x00\x00\x00\x00IEND\xaeB\x60\x82")):
        raise ValueError("png")
    with Image.open(io.BytesIO(raw), formats=("PNG",)) as img:
        if img.size != size or getattr(img, "is_animated", False):
            raise ValueError("canvas")
        img.verify()  # check chunk integrity before decoding
    with Image.open(io.BytesIO(raw), formats=("PNG",)) as img:
        img.load()
        if cutout:
            if img.mode != "RGBA":
                raise ValueError("alpha")
            lo, hi = img.getchannel("A").getextrema()
            if lo >= 16 or hi < 32:
                raise ValueError("alpha")
        elif img.has_transparency_data and img.convert("RGBA").getchannel("A").getextrema()[0] != 255:
            raise ValueError("opacity")
        if check_content and all(hi - lo < 3 for lo, hi in img.getextrema()[:3]):
            raise ValueError("blank")
        return hashlib.sha256(img.tobytes()).digest()


def _write(data, paths, mode, resolution):
    usage = {"model": MODEL, "resolution": resolution, "mode": mode, "outputs": 0}
    try:
        receipt = data.get("id")
        if isinstance(receipt, str) and re.fullmatch(r"v1_[A-Za-z0-9_-]{12,512}", receipt):
            usage["provider_id"] = receipt
        blocks = [b for step in data["steps"] if step["type"] == "model_output"
                  for b in step["content"] if b["type"] == "image"]
        usage["outputs"] = len(blocks)
        raw_usage = data.get("usage") or {}
        for name in ("total_input_tokens", "total_output_tokens", "total_thought_tokens",
                     "total_cached_tokens", "total_tool_use_tokens", "total_tokens"):
            value = raw_usage.get(name)
            if type(value) is int and 0 <= value <= 1_000_000:
                usage[name] = value
        if data.get("status") != "completed" or data.get("model") != MODEL or len(blocks) != len(paths):
            raise ValueError("incomplete")
        seen, pending = set(), []
        try:
            for i, (block, path) in enumerate(zip(blocks, paths)):
                if mode == "decompose":
                    usage["invalid_layer"] = i + 1
                if block.get("mime_type") != "image/png" or not isinstance(block.get("data"), str):
                    raise ValueError("format")
                if len(block["data"]) > 4 * MAX_IMAGE_BYTES // 3:
                    raise ValueError("size")
                raw = base64.b64decode(block["data"], validate=True)
                digest = _validate_png(raw, SIZES[resolution], mode == "layer" or i > 0,
                                       check_content=mode in ("main", "reference"))
                if digest in seen:
                    raise ValueError("duplicate")
                seen.add(digest)
                with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
                    pending.append((Path(tmp.name), path))
                    tmp.write(raw)
            usage.pop("invalid_layer", None)
            # Never expose a partial collection when any returned layer fails QA.
            for temp, dest in pending:
                os.replace(temp, dest)
        finally:
            for temp, _ in pending:
                temp.unlink(missing_ok=True)
        return usage
    except (ValueError, TypeError, IndexError, KeyError, AttributeError, OSError,
            Image.DecompressionBombError, SyntaxError, struct.error, OverflowError):
        raise ImageProviderError("invalid_output", uncertain=True, usage=usage) from None


def response_limit(request_bytes, outputs):
    """Bytes to accept: the echoed request, the outputs and interim images, each base64 PNG."""
    return min(MAX_RESPONSE_BYTES, request_bytes + (1 + 24 * (outputs + EXTRA_IMAGES)) * MIB)


def generate(prompt, references, resolution, mode, outputs):
    """Submit exactly once. Return counters, never a speculative final USD charge."""
    global _next_call
    if not isinstance(outputs, list) or not isinstance(references, list) or len(outputs) > 6 or len(references) > MAX_REFS:
        raise ImageProviderError("invalid_request")
    paths = [_path(name) for name in outputs]
    if len(set(paths)) != len(paths) or any(path.is_dir() for path in paths) or any(_path(r) in paths for r in references):
        raise ImageProviderError("invalid_path")
    with _GENERATION_LOCK:
        if _next_call > time.monotonic() + 1:
            raise ImageProviderError("rate_limited", retry_after=int(_next_call - time.monotonic()) + 1)
        key = _key()
        reason = _visibility(key)
        if reason:
            raise ImageProviderError(reason)
        payload = _payload(prompt, references, resolution, mode, len(paths))
        for path in paths:
            path.parent.mkdir(parents=True, exist_ok=True)
        time.sleep(max(0, _next_call - time.monotonic()))
        _next_call = time.monotonic() + 1
        try:
            data = _request(key, payload, response_limit(len(payload), len(paths)))
        except ImageProviderError as error:
            if error.retry_after:
                _next_call = time.monotonic() + error.retry_after
                _deny(key, error.code, error.retry_after)
            elif error.code in ("auth", "model_unavailable"):
                _deny(key, error.code, 60)
            raise
        return _write(data, paths, mode, resolution)
