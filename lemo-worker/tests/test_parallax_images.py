"""All HTTP and credentials are local fakes. No paid provider is contacted."""
import base64
from contextlib import ExitStack
from io import BytesIO
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image
from lemo_worker.parallax import images as im


def png(index, tier="1K", *, flat=False, opaque=False, size=None):
    buf = BytesIO()
    size = size or im.SIZES[tier]
    image = Image.new("RGBA" if index else "RGB", size,
                      (23, 45, 67, 255 if opaque else 0) if index else (15, 16, 17))
    if not flat:
        image.paste((23, 45 + index, 67, 253 if index else 255), (2, 2, 200, 200))
    image.save(buf, "PNG", compress_level=1)
    return buf.getvalue()


def reply(*images):
    return {"status": "completed", "model": im.MODEL,
            "steps": [{"type": "thought", "content": [{"type": "text", "text": "private"}]},
                      {"type": "model_output", "content": [
                          {"type": "image", "mime_type": "image/png", "data": base64.b64encode(raw).decode()}
                          for raw in images]}],
            "usage": {"total_input_tokens": 4000, "total_output_tokens": 1120 * len(images),
                      "total_thought_tokens": 55, "extra_field": "private", "total_tokens": "malformed"}}


class MockResponse:
    def __init__(self, json_data=None, status=200, *, retry="", length=None):
        self.status = status
        self.body = json.dumps(json_data).encode()
        self.length = length
        self.retry = retry

    def getheader(self, name, default):
        return self.retry if name == "Retry-After" else default

    def read(self, length):
        return self.body[:length]


class ImageAdapterTests(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.work = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        stack.enter_context(patch.object(im.config, "WORKDIR", str(self.work)))
        stack.enter_context(patch.dict(os.environ, {"GEMINI_API_KEY": "dev-fake-key"}))
        stack.enter_context(patch.object(im, "_cached", None))
        stack.enter_context(patch.object(im, "_next_call", 0.))
        stack.enter_context(patch.object(im.time, "sleep"))
        self.transport = stack.enter_context(patch.object(im.http.client, "HTTPSConnection"))
        self.conn = self.transport.return_value
        self.metadata = {"name": "models/" + im.MODEL, "supportedGenerationMethods": ["generateContent"]}
        self.visible = MockResponse(self.metadata)
        self.source = self.work / "main.png"
        self.source.write_bytes(png(0))
        self.dest = self.work / "out" / "target.png"

    def submit(self, mode="main", size="1K", refs=None, outputs=None):
        return im.generate("A canoe on a lake.", refs or [], size, mode, outputs or [self.dest])

    def test_missing_key_never_calls_google(self):
        os.environ["GEMINI_API_KEY"] = " "
        self.assertEqual(im.probe()["reason"], "missing_key")
        with self.assertRaisesRegex(im.ImageProviderError, "missing_key"):
            self.submit()
        self.transport.assert_not_called()

    def test_probe_is_exact_cached_get_key_rotation_invalidates_success(self):
        self.conn.getresponse.side_effect = [self.visible, MockResponse({"name": "models/gemini-other"}),
                                            MockResponse({"name": self.metadata["name"]})]
        for _ in range(2):
            result = im.probe()
            self.assertTrue(result["available"])
            self.assertFalse(result["generation_verified"])
            self.assertNotIn("dev-fake-key", str(result))
        self.conn.request.assert_called_once()
        self.assertEqual(self.conn.request.call_args.args, ("GET", "/v1beta/models/gemini-nano-banana-3"))
        for value in ("other", "third"):
            os.environ["GEMINI_API_KEY"] = value
            self.assertFalse(im.probe()["available"])
            with self.assertRaisesRegex(im.ImageProviderError, "model_unavailable"):
                self.submit()
        self.assertTrue(all(c.args[0] == "GET" for c in self.conn.request.call_args_list))

    def test_catalog_auth_unavailable_redirect_timeout_closed(self):
        for status, code in ((401, "auth"), (403, "auth"), (404, "model_unavailable"),
                             (302, "http_302"), (429, "rate_limited"), (500, "http_500")):
            os.environ["GEMINI_API_KEY"] = f"dev-{status}"
            self.conn.getresponse.return_value = MockResponse({"error": "private"}, status)
            self.assertEqual(im.probe()["reason"], code)
        os.environ["GEMINI_API_KEY"] = "timeout"
        self.conn.getresponse.side_effect = TimeoutError("private")
        self.assertEqual(im.probe()["reason"], "timeout")
        self.assertEqual(self.conn.request.call_count, 7)

    def test_main_image_reference_and_usage_1k_2k(self):
        self.conn.getresponse.side_effect = [self.visible, MockResponse(reply(png(0))),
                                            MockResponse(reply(png(0, "2K")))]
        jpeg = self.work / "style.jpg"
        Image.new("RGB", (64, 64)).save(jpeg, "JPEG")
        for mode, tier, refs in (("reference", "1K", []), ("main", "2K", [jpeg])):
            usage = self.submit(mode, tier, refs)
            self.assertEqual(usage["outputs"], 1)
            self.assertEqual(usage["total_thought_tokens"], 55)
            self.assertNotIn("verified_usd", usage)
            self.assertNotIn("total_tokens", usage)
            self.assertNotIn("private", str(usage))
            with Image.open(self.dest) as picture:
                self.assertEqual(picture.size, im.SIZES[tier])
            args, kw = self.conn.request.call_args
            self.assertEqual(args, ("POST", "/v1beta/interactions"))
            self.assertEqual(self.transport.call_args.args, ("generativelanguage.googleapis.com",))
            self.assertEqual(kw["headers"]["Api-Revision"], "2026-05-20")
            self.assertEqual(kw["headers"]["x-goog-api-key"], "dev-fake-key")
            self.assertNotIn(b"dev-fake-key", kw["body"])
            payload = json.loads(kw["body"])
            self.assertEqual(payload["model"], im.MODEL)
            self.assertEqual(payload["generation_config"], {"thinking_level": "medium"})
            self.assertFalse(payload["store"])
            self.assertNotIn("tools", payload)
            self.assertEqual(payload["response_format"], dict(type="image", image_size=tier,
                             aspect_ratio="9:16", mime_type="image/png", background="opaque"))
            self.assertEqual(len(payload["input"]), 1 + len(refs))
            if refs:
                self.assertTrue(base64.b64decode(payload["input"][0]["data"]).startswith(b"\x89PNG"))

    def test_packed_decomposition_in_z_order(self):
        layers = [png(i) for i in range(6)]
        self.conn.getresponse.side_effect = [self.visible] + [
            MockResponse(reply(*layers[:n])) for n in range(3, 7)]
        for count in range(3, 7):
            paths = [self.work / f"l{i}.png" for i in range(count)]
            usage = self.submit("decompose", refs=[self.source], outputs=paths)
            self.assertEqual(usage["outputs"], count)
            self.assertEqual([p.read_bytes() for p in paths], layers[:count])
            payload = json.loads(self.conn.request.call_args.kwargs["body"])
            self.assertNotIn("background", payload["response_format"])
            self.assertEqual(payload["generation_config"], {"thinking_level": "high"})
            self.assertIn(str(count), payload["input"][-1]["text"])
        self.assertEqual(self.conn.request.call_count, 5)

    def test_individual_plate_and_rgba_extraction(self):
        self.conn.getresponse.side_effect = [self.visible, MockResponse(reply(png(0))),
                                            MockResponse(reply(png(1)))]
        for mode, alpha in (("plate", "opaque"), ("layer", "transparent")):
            self.submit(mode, refs=[self.source])
            payload = json.loads(self.conn.request.call_args.kwargs["body"])
            self.assertEqual(payload["response_format"]["background"], alpha)
            self.assertEqual(payload["generation_config"], {"thinking_level": "high"})

    def test_bad_request_is_sanitized_and_never_reposted(self):
        for body, code, uncertain in (
            ({"error": {"status": "INVALID_ARGUMENT", "message": "max_output_tokens private"}},
             "http_400_token_limit", False),
            ({"error": {"status": "INVALID_ARGUMENT", "message": "private"}}, "http_400_invalid_argument", False),
            ({"error": {"code": 400, "message": "private"}}, "http_400", False),
            ({"id": "private", "error": {}}, "http_400", True),
            ({"usage": {}, "error": {}}, "http_400", True),
            ({"error": {"message": "private" * 3000}}, "http_400", True),
        ):
            self.conn.getresponse.return_value = MockResponse(body, status=400)
            self.conn.request.reset_mock()
            with self.assertRaises(im.ImageProviderError) as error:
                im._request("dev-fake-key", b"{}")
            self.assertEqual((error.exception.code, error.exception.uncertain), (code, uncertain))
            self.assertNotIn("private", str(error.exception))
            self.conn.request.assert_called_once()

    def test_post_errors_never_retry_or_include_provider_text(self):
        self.conn.getresponse.side_effect = [self.visible, TimeoutError("private"), OSError("private"),
                                            MockResponse(status=500),
                                            MockResponse(status=429, retry="20")]
        for code, ambiguous in (("timeout", True), ("network", True), ("http_500", True), ("rate_limited", False), ("rate_limited", False)):
            with self.assertRaisesRegex(im.ImageProviderError, code) as error:
                self.submit()
            self.assertEqual(error.exception.uncertain, ambiguous)
            self.assertNotIn("private", str(error.exception))
            if code == "rate_limited":
                self.assertGreater(error.exception.retry_after, 0)
        self.assertEqual(self.conn.request.call_count, 5)  # one GET, four POSTs, one local block
        self.assertFalse(self.dest.exists())
        self.assertEqual(im.probe()["reason"], "rate_limited")

    def test_post_denial_overrides_previously_visible_model(self):
        self.conn.getresponse.side_effect = [self.visible, MockResponse(status=403)]
        self.assertTrue(im.probe()["available"])
        with self.assertRaisesRegex(im.ImageProviderError, "auth"):
            self.submit()
        self.assertEqual(im.probe()["reason"], "auth")
        with self.assertRaisesRegex(im.ImageProviderError, "auth"):
            self.submit()
        self.assertEqual(self.conn.request.call_count, 2)

    def test_invalid_outputs_preserve_observed_count_without_publishing_partial_set(self):
        a, b, c = png(0), png(1), png(2)
        outputs = [self.work / f"l{i}.png" for i in range(3)]
        cases = [(a, b), (a, b, c, b), (a, b, b), (a, b, b"invalid"),
                 (a, b, png(2, flat=True)), (a, b, png(2, opaque=True)),
                 (a, b, png(2, size=(512, 960))), (a, b, a), (b, c, a)]
        self.conn.getresponse.side_effect = [self.visible] + [MockResponse(reply(*items)) for items in cases]
        for items in cases:
            with self.assertRaisesRegex(im.ImageProviderError, "invalid_output") as error:
                self.submit("decompose", refs=[self.source], outputs=outputs)
            self.assertEqual(error.exception.usage["outputs"], len(items))
            self.assertTrue(error.exception.uncertain)
            if len(items) == 3:
                self.assertIn(error.exception.usage["invalid_layer"], (1, 3))
            self.assertEqual(list(self.work.iterdir()), [self.source])

    def test_blank_incomplete_external_and_oversized_response(self):
        bad = reply(png(0))
        bad["steps"][1]["content"] = [{"type": "image", "uri": "https://invalid.example/no-fetch"}]
        cases = [bad, {}, reply(png(0, flat=True)), dict(reply(png(0)), status="in_progress"),
                 dict(reply(png(0)), model="other-model")]
        self.conn.getresponse.side_effect = ([self.visible] + [MockResponse(d) for d in cases] +
                                             [MockResponse(length=1000 * im.MIB)])
        for _ in cases:
            with self.assertRaisesRegex(im.ImageProviderError, "invalid_output"):
                self.submit()
        with self.assertRaisesRegex(im.ImageProviderError, "response_too_large"):
            self.submit()
        self.assertEqual(self.conn.request.call_count, len(cases) + 2)
        self.assertFalse(self.dest.exists())

    def test_large_2k_reply_with_interim_images_and_echoed_input_is_read(self):
        # Production: a 2K main image failed with response_too_large after the provider generated it.
        interim = {"type": "image", "mime_type": "image/png", "data": "A" * (12 * im.MIB)}
        data = reply(png(0, "2K"))
        data["steps"][0]["content"] += [interim, interim]
        data["input"] = [{"type": "image", "mime_type": "image/png", "data": "B" * (8 * im.MIB)}]
        body = MockResponse(data)
        body.length = len(body.body)
        self.assertGreater(body.length, 25 * im.MIB)
        self.conn.getresponse.side_effect = [self.visible, body]
        usage = self.submit(size="2K")
        self.assertEqual(usage["outputs"], 1)
        self.assertTrue(self.dest.exists())

    def test_oversized_reply_records_size_without_body(self):
        limit = im.response_limit(1000, 1)
        self.assertLessEqual(limit, im.MAX_RESPONSE_BYTES)
        self.conn.getresponse.side_effect = [self.visible, MockResponse(length=im.MAX_RESPONSE_BYTES + 1)]
        with self.assertRaisesRegex(im.ImageProviderError, "response_too_large") as error:
            self.submit()
        self.assertTrue(error.exception.uncertain)
        self.assertEqual(error.exception.usage["response_bytes"], im.MAX_RESPONSE_BYTES + 1)
        self.assertNotIn("data", error.exception.usage)

    def test_invalid_inputs_are_rejected_before_post(self):
        self.conn.getresponse.return_value = self.visible
        bad = self.work / "other.png"
        bad.write_text("invalid")
        link = self.work / "link.png"
        link.symlink_to(self.source)
        for inputs in (dict(size="4K"), dict(mode="video"), dict(mode="layer"), dict(mode="decompose"),
                       dict(refs=[self.source] * 15), dict(refs=[bad]), dict(refs=[link]), dict(refs=[self.source], outputs=[self.source]),
                       dict(refs=[self.work / ".." / "input.png"]), dict(outputs=[self.work.parent / "x.png"]),
                       dict(outputs=[link]), dict(outputs=[bad, bad]), dict(refs=[self.work])):
            with self.assertRaises(im.ImageProviderError):
                self.submit(**inputs)
        self.assertEqual(self.conn.request.call_count, 1)
        self.assertEqual(self.conn.request.call_args.args[0], "GET")
