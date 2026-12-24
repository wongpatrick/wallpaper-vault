"""Unit tests for optional dual-detector face detection and face-aware cropping."""
from unittest.mock import AsyncMock, patch
import numpy as np
import pytest

from app.core.crop import best_crop_coords, compute_focal_point
from app.core.face_config import load_face_detection_config
from app.core.face_detection import (
    FaceBox,
    MODE_ANIME_ONLY,
    MODE_BOTH,
    MODE_HUMAN_ONLY,
    _parse_yolo_output,
    apply_nms,
    compute_face_focal_point,
    detect_faces,
    pad_face_boxes,
)


def _blank_img(w: int = 1000, h: int = 600) -> np.ndarray:
    return np.zeros((h, w, 3), dtype=np.uint8)


class _FakeSetting:
    def __init__(self, value: str):
        self.value = value


def test_apply_nms_deduplicates_overlapping_boxes():
    human = FaceBox(x1=100, y1=100, x2=200, y2=200, confidence=0.85, source="human")
    anime_dup = FaceBox(x1=105, y1=102, x2=205, y2=202, confidence=0.70, source="anime")
    other = FaceBox(x1=500, y1=100, x2=600, y2=200, confidence=0.80, source="anime")

    kept = apply_nms([anime_dup, human, other], iou_threshold=0.45)

    assert len(kept) == 2
    assert kept[0] == human
    assert kept[1] == other


def test_pad_face_boxes_clamps_to_image_bounds():
    boxes = [FaceBox(x1=10, y1=10, x2=110, y2=110, confidence=0.9)]
    padded = pad_face_boxes(boxes, img_w=120, img_h=120, pad_x_ratio=0.2, pad_y_ratio=0.25)

    assert len(padded) == 1
    assert padded[0].x1 == 0.0
    assert padded[0].y1 == 0.0
    assert padded[0].x2 == 120.0
    assert padded[0].y2 == 120.0


def test_compute_face_focal_point_single_face_slight_upward_bias():
    box = FaceBox(x1=600, y1=200, x2=800, y2=400, confidence=0.9)
    fx, fy = compute_face_focal_point([box], img_w=1000, img_h=1000)

    assert fx == 70
    # Center y is 300 (30%); slight upward bias nudges it to 290 (29%)
    assert fy == 29


def test_compute_face_focal_point_multiple_nearby_faces_weighted_centroid():
    left = FaceBox(x1=200, y1=200, x2=300, y2=300, confidence=0.9)
    right = FaceBox(x1=400, y1=200, x2=500, y2=300, confidence=0.9)
    fx, fy = compute_face_focal_point([left, right], img_w=1000, img_h=1000)

    assert fx == 35
    assert fy == 25


def test_compute_face_focal_point_far_apart_clusters_picks_dominant_cluster():
    # Two faces clustered on the right side vs one smaller face on the far left
    far_left = FaceBox(x1=20, y1=450, x2=80, y2=510, confidence=0.9)
    right_a = FaceBox(x1=750, y1=200, x2=850, y2=300, confidence=0.9)
    right_b = FaceBox(x1=860, y1=200, x2=960, y2=300, confidence=0.9)

    fx, fy = compute_face_focal_point([far_left, right_a, right_b], img_w=1000, img_h=1000)

    assert fx > 75
    assert 20 <= fy <= 30


def test_compute_face_focal_point_empty_returns_none():
    assert compute_face_focal_point([], img_w=1000, img_h=1000) is None


def test_parse_yolo_output_yolov8_layout():
    # Shape (1, 5, 2) -> [cx, cy, w, h, conf]
    raw = np.array(
        [
            [
                [320.0, 100.0],
                [320.0, 100.0],
                [100.0, 50.0],
                [120.0, 50.0],
                [0.85, 0.10],
            ]
        ],
        dtype=np.float32,
    )
    boxes = _parse_yolo_output(
        raw,
        img_w=640,
        img_h=640,
        scale=1.0,
        pad_left=0.0,
        pad_top=0.0,
        conf_threshold=0.35,
    )
    assert len(boxes) == 1
    assert boxes[0].source == "anime"
    assert boxes[0].x1 == pytest.approx(270.0)
    assert boxes[0].y1 == pytest.approx(260.0)
    assert boxes[0].x2 == pytest.approx(370.0)
    assert boxes[0].y2 == pytest.approx(380.0)


def test_detect_faces_respects_mode_and_deduplicates():
    img = _blank_img(800, 600)
    human_box = FaceBox(x1=100, y1=100, x2=200, y2=200, confidence=0.9, source="human")
    anime_box = FaceBox(x1=102, y1=102, x2=202, y2=202, confidence=0.8, source="anime")

    with (
        patch("app.core.face_detection.detect_human_faces", return_value=[human_box]) as mock_h,
        patch("app.core.face_detection.detect_anime_faces", return_value=[anime_box]) as mock_a,
    ):
        res_h = detect_faces(img, mode=MODE_HUMAN_ONLY)
        assert len(res_h) == 1
        assert mock_h.call_count == 1
        assert mock_a.call_count == 0

        mock_h.reset_mock()
        mock_a.reset_mock()
        res_a = detect_faces(img, mode=MODE_ANIME_ONLY)
        assert len(res_a) == 1
        assert mock_h.call_count == 0
        assert mock_a.call_count == 1

        mock_h.reset_mock()
        mock_a.reset_mock()
        res_b = detect_faces(img, mode=MODE_BOTH)
        assert len(res_b) == 1
        assert res_b[0].source == "human"
        assert mock_h.call_count == 1
        assert mock_a.call_count == 1


def test_detect_faces_handles_detector_failure_gracefully():
    img = _blank_img(800, 600)
    anime_box = FaceBox(x1=300, y1=150, x2=400, y2=250, confidence=0.8, source="anime")

    with (
        patch("app.core.face_detection.detect_human_faces", side_effect=RuntimeError("boom")),
        patch("app.core.face_detection.detect_anime_faces", return_value=[anime_box]),
    ):
        res = detect_faces(img, mode=MODE_BOTH)
        assert res == [anime_box]


def test_compute_focal_point_disabled_skips_face_detection():
    img = _blank_img(400, 400)
    with patch("app.core.crop.detect_faces") as mock_detect:
        fx, fy = compute_focal_point(img, use_face_detection=False)
        mock_detect.assert_not_called()
        assert 0 <= fx <= 100
        assert 0 <= fy <= 100


def test_compute_focal_point_enabled_uses_faces_and_falls_back_when_empty():
    img = _blank_img(1000, 1000)
    face = FaceBox(x1=700, y1=100, x2=900, y2=300, confidence=0.9)

    with patch("app.core.crop.detect_faces", return_value=[face]):
        fx, fy = compute_focal_point(img, use_face_detection=True, face_detection_mode=MODE_ANIME_ONLY)
        assert fx == 80
        assert fy == 19

    with (
        patch("app.core.crop.detect_faces", return_value=[]),
        patch("app.core.crop.compute_saliency_map", return_value=None) as mock_sal,
    ):
        fx, fy = compute_focal_point(img, use_face_detection=True)
        mock_sal.assert_called_once()
        assert (fx, fy) == (50, 50)


def test_best_crop_coords_encloses_single_and_multiple_faces():
    # High saliency on the far left should NOT beat enclosing face(s) on the right
    sal = np.zeros((400, 1000), dtype=np.uint8)
    sal[:, :200] = 255

    right_face = FaceBox(x1=760, y1=120, x2=880, y2=240, confidence=0.9)
    x, y = best_crop_coords(1000, 400, 400, 400, sal, face_boxes=[right_face])
    assert x <= right_face.x1 and (x + 400) >= right_face.x2

    # Two faces that fit together in a 400px-wide crop window
    f1 = FaceBox(x1=560, y1=120, x2=640, y2=220, confidence=0.9)
    f2 = FaceBox(x1=760, y1=120, x2=840, y2=220, confidence=0.9)
    x2, _y2 = best_crop_coords(1000, 400, 400, 400, sal, face_boxes=[f1, f2])
    assert x2 <= f1.x1 and (x2 + 400) >= f2.x2


@pytest.mark.asyncio
async def test_load_face_detection_config_defaults_and_validation():
    mock_db = AsyncMock()

    with patch("app.core.face_config.get_setting", new=AsyncMock(return_value=None)):
        cfg = await load_face_detection_config(mock_db)
        assert cfg.enabled is False
        assert cfg.mode == MODE_BOTH

    async def _fake_get_setting(_db, key: str):
        if key == "face_detection_enabled":
            return _FakeSetting("true")
        if key == "face_detection_mode":
            return _FakeSetting("human_only")
        return None

    with patch("app.core.face_config.get_setting", new=AsyncMock(side_effect=_fake_get_setting)):
        cfg = await load_face_detection_config(mock_db)
        assert cfg.enabled is True
        assert cfg.mode == MODE_HUMAN_ONLY

    async def _fake_invalid_mode(_db, key: str):
        if key == "face_detection_enabled":
            return _FakeSetting("true")
        if key == "face_detection_mode":
            return _FakeSetting("invalid_mode")
        return None

    with patch("app.core.face_config.get_setting", new=AsyncMock(side_effect=_fake_invalid_mode)):
        cfg = await load_face_detection_config(mock_db)
        assert cfg.enabled is True
        assert cfg.mode == MODE_BOTH
