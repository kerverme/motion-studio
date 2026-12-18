"""Offline integration checks. No service credentials, upstream checkout or model calls."""

import copy
import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

import cv2 as cv
import numpy as np
from lemo_worker.parallax import renderer as r


def artwork(root, n=3, size=(180, 320)):
    w, h = size
    paths = []
    meta = []
    # Hidden bright pixels in the transparent area expose interpolation fringes.
    base = np.full((h, w, 3), (77, 108, 132), np.uint8)
    composite = base.copy()
    for i in range(n):
        path = str(root / f"l{i + 1}.png")
        paths.append(path)
        meta.append({"id": f"l{i + 1}", "z": n - i, "order": i + 1, "motion": "none"})
        if not i:
            img = base
        else:
            img = np.full((h, w, 4), (245, 255, 252, 0), np.uint8)
            x = w * i // n
            y = h * i // n
            bgr = (20 + i * 8, 85, 250)
            cv.circle(img, (x, y), w // 10, (*bgr, 255), -1)
            cv.circle(composite, (x, y), w // 10, bgr, -1)
        cv.imwrite(path, img)
    main = str(root / "main.png")
    cv.imwrite(main, composite)
    return main, paths, {"camera": "hold", "effect": "none", "layers": meta}


class Renderer(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.preview = self.folder / "qa.png"
        self.output = str(self.folder / "media clip;check.mp4")
        self.main, self.paths, self.scene = artwork(self.folder)

    def test_main_analysis_uses_registered_source(self):
        mapping = r.composition_map(self.main)
        self.assertEqual(mapping["canvas"], [180, 320])
        self.assertEqual(mapping["source_sha256"], hashlib.sha256(Path(self.main).read_bytes()).hexdigest())
        self.assertTrue(mapping["edge_regions_xyxy"])
        for x, y, xmax, ymax in mapping["edge_regions_xyxy"]:
            self.assertTrue(0 <= x < xmax <= 1 and 0 <= y < ymax <= 1)
        with self.assertRaisesRegex(ValueError, "blank canvas"):
            r.composition_map(self.paths[0])

    def test_actual_1k_2k_layer_qa_and_streamed_mp4(self):
        for n, size, fps in (
            (3, (756, 1344), 30),
            (4, (1530, 2720), 60),
            (5, (756, 1344), 60),
            (6, (1530, 2720), 30),
            (12, (756, 1344), 30),
        ):
            with self.subTest(n=n):
                main, paths, scene = artwork(self.folder, n, size)
                report = r.validate_layers(main, paths, scene, self.preview)
                self.assertEqual(report["mae"], 0)
                self.assertEqual(report["size"], list(size))
                self.assertEqual(len(report["layers"]), n)
                self.assertEqual(
                    report["layers"][-1]["sha256"], hashlib.sha256(Path(paths[-1]).read_bytes()).hexdigest()
                )
                self.assertTrue(np.array_equal(cv.imread(main), cv.imread(str(self.preview))))
                scene["camera"] = "orbit"
                scene["effect"] = "rain"
                result = r.render_scene(scene, paths, self.output, 5, fps)
                stream = json.loads(
                    subprocess.check_output(
                        [
                            "ffprobe",
                            "-v",
                            "error",
                            "-show_streams",
                            "-count_frames",
                            "-of",
                            "json",
                            self.output,
                        ]
                    )
                )["streams"]
                self.assertEqual(len(stream), 1)
                video = stream[0]
                self.assertEqual(
                    (video["codec_name"], video["width"], video["height"]), ("h264", 1080, 1920)
                )
                self.assertEqual(video["r_frame_rate"], str(fps) + "/1")
                self.assertEqual(int(video["nb_read_frames"]), result["frames"])
                self.assertEqual(
                    cv.imread(self.output + ".fg.png", cv.IMREAD_UNCHANGED).shape, (1920, 1080, 4)
                )

    def test_hero_requests_one_group_per_layer_even_when_packing_is_enabled(self):
        from unittest.mock import MagicMock, patch
        from lemo_worker.parallax import production
        ctx = MagicMock()
        ctx.pkg = {'production': {'packed': True, 'plan': {}}}
        ctx.path.side_effect = lambda *p: '/'.join(p)
        layers = [{'id': 'l' + str(i)} for i in range(1, 13)]
        with patch.object(production, '_generate') as generate, patch.object(r, 'composition_map') as analysis:
            generate.return_value = {'entries': [{'sha256': 'main'}]}
            analysis.return_value = {'source_sha256': 'main', 'edge_regions_xyxy': []}
            production._layers(ctx, {'id': 's01', 'layers': layers, 'references': []},
                               {'direction': 'light', 'groups': [l['id'] for l in layers]}, {}, (0, 0))
            self.assertEqual([c.args[2] for c in generate.call_args_list], ['main', 'plate'] + ['layer'] * 11)
            self.assertEqual(generate.call_args_list[-1].args[1], 'layer:s01:l12')

    def test_all_cameras_effects_and_independent_motion(self):
        for i, camera in enumerate(r.CAMERAS):
            with self.subTest(camera=camera):
                s = copy.deepcopy(self.scene)
                s.update(camera=camera, effect=r.EFFECTS[i % len(r.EFFECTS)])
                s["layers"][1].update(motion=r.MOTIONS[i % len(r.MOTIONS)], anchor=[0.5, 0.85], blur=1)
                r.render_scene(
                    s,
                    self.paths,
                    self.output,
                    9,
                    30,
                    size=(180, 320),
                    cue=0.33,
                    intensity=("low", "medium", "high")[i % 3],
                    seed=10,
                )
                frames = [
                    cv.imread(self.output + "." + label + ".png") for label in ("first", "middle", "last")
                ]
                for frame in frames:
                    # Projection must never introduce a black border.
                    self.assertGreater(frame.min(), 8)
                self.assertTrue(any(not np.array_equal(frames[0], f) for f in frames[1:]))

    def test_repeatable_and_premultiplied(self):
        self.scene.update(camera="pan")

        def run():
            r.render_scene(self.scene, self.paths, self.output, 7, 30, size=(180, 320), seed=99)
            return [Path(self.output + "." + k + ".png").read_bytes() for k in ("first", "middle", "last")]

        self.assertEqual(run(), run())
        middle = cv.imread(self.output + ".middle.png")
        self.assertLessEqual(middle[:, :, 1].max(), 109)
        self.scene["effect"] = "embers"
        self.assertEqual(run(), run())

    def test_depth_cue_and_motion(self):
        z = np.zeros(5)
        pose = r._camera("truck_right", 1, 1, 0.4, 1)

        def center(zplane, motion, pose):
            m, _ = r._project(1080, 1920, zplane, pose, {"motion": motion}, 0.4, 0.6, 0.4, 1)
            return cv.perspectiveTransform(np.float32([[[540, 960]]]), m)[0, 0]

        near = center(1, "none", pose)
        far = center(4, "none", pose)
        self.assertGreater(abs(near[0] - 540), 3 * abs(far[0] - 540))
        self.assertGreater(abs(center(1, "float", z)[1] - 960), 10)
        self.assertGreater(
            np.linalg.norm(r._camera("shake", 0.4, 0.6, 0.4, 1)),
            np.linalg.norm(r._camera("shake", 0.4, 0.6, 0.9, 1)) * 100,
        )

    def test_invalid_plan_canvas_alpha_duplicates_and_missing(self):
        def check(paths=None, scene=None):
            with self.assertRaises(ValueError):
                r.validate_layers(self.main, paths or self.paths, scene or self.scene, self.preview)

        check(self.paths[:2])
        check([self.paths[0], self.paths[1], self.paths[1]])
        check([self.paths[0], self.paths[2], self.main])
        check([self.paths[1], self.paths[0], self.paths[2]])
        check([self.paths[0], self.paths[1], str(self.folder / "missing")])
        for change in (
            {"order": 2},
            {"id": "l1"},
            {"z": float("nan")},
            {"z": 5},
            {"motion": "bad"},
            {"scale": 5},
        ):
            s = copy.deepcopy(self.scene)
            s["layers"][-1].update(change)
            check(scene=s)
        for shape, alpha in (((160, 90), 128), ((320, 180), 0), ((320, 180), 255)):
            im = np.full((*shape, 4), (92, 130, 100, alpha), np.uint8)
            cv.imwrite(self.paths[1], im)
            check()
        bad = Path(self.paths[1])
        bad.write_bytes(b"invalid image")
        check()
        bad.unlink()
        bad.symlink_to(self.paths[2])
        check()
        self.assertFalse(self.preview.exists())

    def test_failed_composite_names_the_worst_layer_and_keeps_a_preview(self):
        # Production: "composite misalignment or missing content: MAE 21.407, changed area 16.4%"
        # gave the owner no layer to repair and no image to inspect.
        main = cv.imread(self.main, cv.IMREAD_UNCHANGED)
        layer = cv.imread(self.paths[2], cv.IMREAD_UNCHANGED)
        cv.rectangle(main, (10, 150), (170, 300), (40, 200, 40), -1)
        cv.rectangle(layer, (10, 150), (170, 300), (200, 40, 200, 255), -1)
        cv.imwrite(self.main, main)
        cv.imwrite(self.paths[2], layer)
        with self.assertRaisesRegex(ValueError, r"^composite misalignment or missing content: MAE [0-9.]+, "
                                                r"changed area [0-9.]+%, most in l3 [0-9]+%$") as error:
            r.validate_layers(self.main, self.paths, self.scene, self.preview)
        self.assertRegex(str(error.exception), r"^[a-zA-Z0-9 :.,%–-]{1,130}$")
        self.assertTrue(self.preview.exists())
        # The plate is blamed when source content is in no cutout.
        main, paths, scene = artwork(self.folder)
        source = cv.imread(main)
        cv.rectangle(source, (0, 0), (180, 160), (250, 250, 250), -1)
        cv.imwrite(main, source)
        with self.assertRaisesRegex(ValueError, r"most in l1 [0-9]+%$"):
            r.validate_layers(main, paths, scene, self.preview)

    def test_production_publishes_the_failed_composite_for_review(self):
        from unittest.mock import MagicMock
        from lemo_worker.parallax import production
        source = cv.imread(self.main)
        cv.rectangle(source, (0, 0), (180, 160), (250, 250, 250), -1)
        cv.imwrite(self.main, source)
        ctx = MagicMock(prefix='jobs/j1')
        with self.assertRaisesRegex(ValueError, "most in l1"):
            production._check_layers(ctx, {'id': 's02', **self.scene}, self.main, self.paths, str(self.preview))
        ctx.save.assert_called_once_with('px_composite', str(self.preview), 'jobs/j1/review/s02/composite-failed.png',
                                         'image/png', {'scene_id': 's02', 'failed': True})
        ctx.save.reset_mock()
        main, paths, scene = artwork(self.folder)
        with self.assertRaisesRegex(ValueError, "l1: black plate"):
            black = np.zeros((320, 180, 3), np.uint8)
            cv.imwrite(paths[0], black)
            production._check_layers(ctx, {'id': 's02', **scene}, main, paths, str(self.folder / 'other.png'))
        ctx.save.assert_not_called()

    def test_misalignment_and_anomalous_dimensions_fail(self):
        img = cv.imread(self.paths[1], cv.IMREAD_UNCHANGED)
        cv.imwrite(self.paths[1], np.roll(img, 80, axis=0))
        with self.assertRaisesRegex(ValueError, "l2|misalignment"):
            r.validate_layers(self.main, self.paths, self.scene, self.preview)
        for frames, fps, size in (
            (1, 24, (180, 320)),
            (1, 30, (1920, 1080)),
            (0, 60, (180, 320)),
            (4000, 60, (180, 320)),
        ):
            with self.assertRaises(ValueError):
                r.render_scene(self.scene, self.paths, self.output, frames, fps, size=size)
        self.assertFalse(Path(self.output).exists())


if __name__ == "__main__":
    unittest.main()
