"""
Optional dual-detector face detection (YuNet for human faces + YOLOv8 ONNX for anime/cartoon faces).
Provides lazy model downloading/caching, NMS deduplication, and multi-face focal point calculation.
"""
from __future__ import annotations

from dataclasses import dataclass
import gc
import threading
from typing import List, Optional, Tuple

import cv2
import numpy as np
import structlog
from huggingface_hub import hf_hub_download

from app.services.ai_tagging import get_app_models_dir

logger = structlog.get_logger(__name__)

# Supported detection modes
MODE_BOTH = "both"
MODE_HUMAN_ONLY = "human_only"
MODE_ANIME_ONLY = "anime_only"
VALID_FACE_DETECTION_MODES = frozenset({MODE_BOTH, MODE_HUMAN_ONLY, MODE_ANIME_ONLY})

# Model repository specifications on Hugging Face
YUNET_REPO_ID = "opencv/face_detection_yunet"
YUNET_FILENAME = "face_detection_yunet_2023mar.onnx"

ANIME_FACE_REPO_ID = "deepghs/anime_face_detection"
ANIME_FACE_FILENAME = "face_detect_v1.4_n/model.onnx"

# Default thresholds and sizing constants
DEFAULT_MAX_DETECT_DIM = 1000
DEFAULT_HUMAN_CONF_THRESHOLD = 0.7
DEFAULT_ANIME_CONF_THRESHOLD = 0.35
DEFAULT_NMS_IOU_THRESHOLD = 0.45
ANIME_INPUT_SIZE = 640
LETTERBOX_FILL_VALUE = 114
YOLO_PREDS_NDIM = 2
MIN_YOLO_DIMS = 3
YOLO_MIN_BOX_COLS = 5
YUNET_ROW_MIN_LEN = 15
SINGLE_FACE_UPWARD_BIAS = 0.05
FACE_PAD_X_RATIO = 0.2
FACE_PAD_Y_RATIO = 0.25
CLUSTER_GAP_RATIO = 0.45
MIN_BOX_SIZE = 1.0


@dataclass(frozen=True)
class FaceBox:
    """Detected face bounding box in pixel coordinates."""

    x1: float
    y1: float
    x2: float
    y2: float
    confidence: float
    source: str = "human"  # "human" | "anime"

    @property
    def width(self) -> float:
        return max(0.0, self.x2 - self.x1)

    @property
    def height(self) -> float:
        return max(0.0, self.y2 - self.y1)

    @property
    def area(self) -> float:
        return self.width * self.height

    @property
    def cx(self) -> float:
        return (self.x1 + self.x2) / 2.0

    @property
    def cy(self) -> float:
        return (self.y1 + self.y2) / 2.0


_detector_lock = threading.Lock()
_yunet_model_path: Optional[str] = None
_anime_session = None


def clear_face_detector_instances() -> None:
    """Releases cached face detector sessions so ONNX files can be deleted cleanly."""
    global _yunet_model_path, _anime_session
    with _detector_lock:
        _yunet_model_path = None
        if _anime_session is not None:
            del _anime_session
            _anime_session = None
    gc.collect()
    logger.info("Cleared face detector instances from memory")


def _get_yunet_model_path() -> str:
    """Lazily downloads and caches the OpenCV YuNet human face detector ONNX model."""
    global _yunet_model_path
    with _detector_lock:
        if _yunet_model_path is not None:
            return _yunet_model_path
        models_dir = get_app_models_dir()
        models_dir.mkdir(parents=True, exist_ok=True)
        path = hf_hub_download(
            repo_id=YUNET_REPO_ID,
            filename=YUNET_FILENAME,
            cache_dir=str(models_dir),
        )
        _yunet_model_path = path
        return path


def _get_anime_session():
    """Lazily downloads and caches the YOLOv8 anime/cartoon face ONNX Runtime session."""
    global _anime_session
    with _detector_lock:
        if _anime_session is not None:
            return _anime_session
        import onnxruntime as ort

        models_dir = get_app_models_dir()
        models_dir.mkdir(parents=True, exist_ok=True)
        model_path = hf_hub_download(
            repo_id=ANIME_FACE_REPO_ID,
            filename=ANIME_FACE_FILENAME,
            cache_dir=str(models_dir),
        )
        session = ort.InferenceSession(
            model_path,
            providers=["CPUExecutionProvider"],
        )
        _anime_session = session
        return session


def _compute_iou(a: FaceBox, b: FaceBox) -> float:
    """Computes Intersection over Union (IoU) between two face boxes."""
    ix1 = max(a.x1, b.x1)
    iy1 = max(a.y1, b.y1)
    ix2 = min(a.x2, b.x2)
    iy2 = min(a.y2, b.y2)

    iw = max(0.0, ix2 - ix1)
    ih = max(0.0, iy2 - iy1)
    inter = iw * ih
    if inter <= 0.0:
        return 0.0

    union = a.area + b.area - inter
    if union <= 0.0:
        return 0.0
    return inter / union


def apply_nms(
    boxes: List[FaceBox],
    iou_threshold: float = DEFAULT_NMS_IOU_THRESHOLD,
) -> List[FaceBox]:
    """Deduplicates overlapping face detections using greedy Non-Maximum Suppression."""
    if len(boxes) <= 1:
        return list(boxes)

    sorted_boxes = sorted(boxes, key=lambda b: b.confidence, reverse=True)
    kept: List[FaceBox] = []

    for candidate in sorted_boxes:
        if all(_compute_iou(candidate, existing) < iou_threshold for existing in kept):
            kept.append(candidate)

    return kept


def _letterbox(
    img_bgr: np.ndarray,
    target_size: int = ANIME_INPUT_SIZE,
) -> Tuple[np.ndarray, float, float, float]:
    """Resizes an image with aspect-preserving letterboxing for YOLO inference."""
    h, w = img_bgr.shape[:2]
    scale = min(target_size / float(w), target_size / float(h))
    new_w = max(1, int(round(w * scale)))
    new_h = max(1, int(round(h * scale)))

    resized = cv2.resize(img_bgr, (new_w, new_h), interpolation=cv2.INTER_AREA if scale < 1.0 else cv2.INTER_LINEAR)
    pad_x = (target_size - new_w) / 2.0
    pad_y = (target_size - new_h) / 2.0

    canvas = np.full((target_size, target_size, 3), LETTERBOX_FILL_VALUE, dtype=np.uint8)
    top = int(round(pad_y))
    left = int(round(pad_x))
    canvas[top:top + new_h, left:left + new_w] = resized
    return canvas, scale, float(left), float(top)


def detect_human_faces(
    img_bgr: np.ndarray,
    conf_threshold: float = DEFAULT_HUMAN_CONF_THRESHOLD,
) -> List[FaceBox]:
    """Detects real human faces using OpenCV YuNet."""
    h, w = img_bgr.shape[:2]
    if h <= 0 or w <= 0:
        return []

    model_path = _get_yunet_model_path()
    detector = cv2.FaceDetectorYN.create(
        model_path,
        "",
        (w, h),
        score_threshold=conf_threshold,
        nms_threshold=DEFAULT_NMS_IOU_THRESHOLD,
        top_k=100,
    )
    _retval, faces = detector.detect(img_bgr)
    if faces is None:
        return []

    results: List[FaceBox] = []
    for row in faces:
        if len(row) < YUNET_ROW_MIN_LEN:
            continue
        x, y, bw, bh = float(row[0]), float(row[1]), float(row[2]), float(row[3])
        conf = float(row[14])
        if bw < MIN_BOX_SIZE or bh < MIN_BOX_SIZE or conf < conf_threshold:
            continue
        x1 = max(0.0, min(float(w), x))
        y1 = max(0.0, min(float(h), y))
        x2 = max(0.0, min(float(w), x + bw))
        y2 = max(0.0, min(float(h), y + bh))
        if x2 > x1 and y2 > y1:
            results.append(FaceBox(x1=x1, y1=y1, x2=x2, y2=y2, confidence=conf, source="human"))

    return results


def _parse_yolo_output(
    raw_output: np.ndarray,
    img_w: int,
    img_h: int,
    scale: float,
    pad_left: float,
    pad_top: float,
    conf_threshold: float,
) -> List[FaceBox]:
    """Parses YOLOv8 ONNX output tensor into FaceBox coordinates mapped to original image space."""
    preds = np.asarray(raw_output)
    if preds.ndim == MIN_YOLO_DIMS:
        preds = preds[0]

    # Standard YOLOv8 export shape is (5, 8400); transpose to (8400, 5)
    if (
        preds.ndim == YOLO_PREDS_NDIM
        and preds.shape[0] >= YOLO_MIN_BOX_COLS
        and (
            preds.shape[0] < preds.shape[1]
            or preds.shape[1] < YOLO_MIN_BOX_COLS
        )
    ):
        preds = preds.T

    if preds.ndim != YOLO_PREDS_NDIM or preds.shape[1] < YOLO_MIN_BOX_COLS:
        return []

    results: List[FaceBox] = []
    for row in preds:
        cx, cy, bw, bh = float(row[0]), float(row[1]), float(row[2]), float(row[3])
        conf = float(np.max(row[4:]))
        if conf < conf_threshold or bw < MIN_BOX_SIZE or bh < MIN_BOX_SIZE:
            continue

        x1 = (cx - bw / 2.0 - pad_left) / scale
        y1 = (cy - bh / 2.0 - pad_top) / scale
        x2 = (cx + bw / 2.0 - pad_left) / scale
        y2 = (cy + bh / 2.0 - pad_top) / scale

        x1 = max(0.0, min(float(img_w), x1))
        y1 = max(0.0, min(float(img_h), y1))
        x2 = max(0.0, min(float(img_w), x2))
        y2 = max(0.0, min(float(img_h), y2))

        if x2 > x1 and y2 > y1:
            results.append(FaceBox(x1=x1, y1=y1, x2=x2, y2=y2, confidence=conf, source="anime"))

    return results


def detect_anime_faces(
    img_bgr: np.ndarray,
    conf_threshold: float = DEFAULT_ANIME_CONF_THRESHOLD,
    input_size: int = ANIME_INPUT_SIZE,
) -> List[FaceBox]:
    """Detects anime/cartoon faces using YOLOv8 ONNX Runtime."""
    h, w = img_bgr.shape[:2]
    if h <= 0 or w <= 0:
        return []

    session = _get_anime_session()
    canvas, scale, pad_left, pad_top = _letterbox(img_bgr, target_size=input_size)
    rgb = cv2.cvtColor(canvas, cv2.COLOR_BGR2RGB).astype(np.float32) / 255.0
    input_tensor = np.transpose(rgb, (2, 0, 1))[np.newaxis, ...]

    input_name = session.get_inputs()[0].name
    outputs = session.run(None, {input_name: input_tensor})
    if not outputs:
        return []

    return _parse_yolo_output(
        outputs[0],
        img_w=w,
        img_h=h,
        scale=scale,
        pad_left=pad_left,
        pad_top=pad_top,
        conf_threshold=conf_threshold,
    )


def detect_faces(
    img_bgr: np.ndarray,
    mode: str = MODE_BOTH,
    max_dim: int = DEFAULT_MAX_DETECT_DIM,
    iou_threshold: float = DEFAULT_NMS_IOU_THRESHOLD,
) -> List[FaceBox]:
    """Runs configured face detector(s) on an image and returns deduplicated FaceBox list.

    Any detector load or inference error is logged and gracefully ignored so callers
    can fall back to saliency.
    """
    if img_bgr is None or img_bgr.size == 0:
        return []

    normalized_mode = mode if mode in VALID_FACE_DETECTION_MODES else MODE_BOTH
    h, w = img_bgr.shape[:2]
    scale = 1.0
    if max(w, h) > max_dim:
        scale = max_dim / float(max(w, h))
        work_img = cv2.resize(
            img_bgr,
            (max(1, int(round(w * scale))), max(1, int(round(h * scale)))),
            interpolation=cv2.INTER_AREA,
        )
    else:
        work_img = img_bgr

    all_boxes: List[FaceBox] = []

    if normalized_mode in (MODE_BOTH, MODE_HUMAN_ONLY):
        try:
            all_boxes.extend(detect_human_faces(work_img))
        except Exception as exc:
            logger.warning("Human face detection failed; continuing without it", error=str(exc))

    if normalized_mode in (MODE_BOTH, MODE_ANIME_ONLY):
        try:
            all_boxes.extend(detect_anime_faces(work_img))
        except Exception as exc:
            logger.warning("Anime face detection failed; continuing without it", error=str(exc))

    if not all_boxes:
        return []

    deduped = apply_nms(all_boxes, iou_threshold=iou_threshold)

    if scale < 1.0:
        inv = 1.0 / scale
        return [
            FaceBox(
                x1=max(0.0, min(float(w), b.x1 * inv)),
                y1=max(0.0, min(float(h), b.y1 * inv)),
                x2=max(0.0, min(float(w), b.x2 * inv)),
                y2=max(0.0, min(float(h), b.y2 * inv)),
                confidence=b.confidence,
                source=b.source,
            )
            for b in deduped
        ]

    return deduped


def pad_face_boxes(
    boxes: List[FaceBox],
    img_w: int,
    img_h: int,
    pad_x_ratio: float = FACE_PAD_X_RATIO,
    pad_y_ratio: float = FACE_PAD_Y_RATIO,
) -> List[FaceBox]:
    """Expands face boxes with horizontal/vertical margins so crops do not clip edges of faces."""
    padded: List[FaceBox] = []
    for b in boxes:
        px = b.width * pad_x_ratio
        py = b.height * pad_y_ratio
        padded.append(
            FaceBox(
                x1=max(0.0, b.x1 - px),
                y1=max(0.0, b.y1 - py),
                x2=min(float(img_w), b.x2 + px),
                y2=min(float(img_h), b.y2 + py),
                confidence=b.confidence,
                source=b.source,
            )
        )
    return padded


def _cluster_faces(
    boxes: List[FaceBox],
    img_w: int,
    img_h: int,
) -> List[List[FaceBox]]:
    """Groups nearby faces so far-apart groups do not pull the focal point into empty space."""
    if len(boxes) <= 1:
        return [boxes] if boxes else []

    max_dist = max(img_w, img_h) * CLUSTER_GAP_RATIO
    visited = [False] * len(boxes)
    clusters: List[List[FaceBox]] = []

    for i in range(len(boxes)):
        if visited[i]:
            continue
        stack = [i]
        visited[i] = True
        cluster: List[FaceBox] = []
        while stack:
            idx = stack.pop()
            cluster.append(boxes[idx])
            for j in range(len(boxes)):
                if visited[j]:
                    continue
                dist = ((boxes[idx].cx - boxes[j].cx) ** 2 + (boxes[idx].cy - boxes[j].cy) ** 2) ** 0.5
                if dist <= max_dist:
                    visited[j] = True
                    stack.append(j)
        clusters.append(cluster)

    return clusters


def compute_face_focal_point(
    boxes: List[FaceBox],
    img_w: int,
    img_h: int,
) -> Optional[Tuple[int, int]]:
    """Computes a percentage focal point (0-100, 0-100) from one or more detected faces.

    - Single face: center of the face nudged slightly upward so hair/forehead stay framed.
    - Multiple faces: clusters nearby faces, picks the highest-total-area cluster when
      separated widely, and returns its area-weighted centroid.
    """
    if not boxes or img_w <= 0 or img_h <= 0:
        return None

    if len(boxes) == 1:
        face = boxes[0]
        cx = face.cx
        cy = face.cy - face.height * SINGLE_FACE_UPWARD_BIAS
        x_pct = int(round((cx / float(img_w)) * 100.0))
        y_pct = int(round((cy / float(img_h)) * 100.0))
        return max(0, min(100, x_pct)), max(0, min(100, y_pct))

    clusters = _cluster_faces(boxes, img_w, img_h)
    best_cluster = max(
        clusters,
        key=lambda c: (sum(b.area for b in c), len(c)),
    )

    total_area = sum(b.area for b in best_cluster)
    if total_area <= 0.0:
        cx = sum(b.cx for b in best_cluster) / len(best_cluster)
        cy = sum(b.cy for b in best_cluster) / len(best_cluster)
    else:
        cx = sum(b.cx * b.area for b in best_cluster) / total_area
        cy = sum(b.cy * b.area for b in best_cluster) / total_area

    x_pct = int(round((cx / float(img_w)) * 100.0))
    y_pct = int(round((cy / float(img_h)) * 100.0))
    return max(0, min(100, x_pct)), max(0, min(100, y_pct))
