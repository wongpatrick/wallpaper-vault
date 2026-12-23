"""
Image cropping utilities, including saliency-based smart cropping for wallpapers.
"""
from typing import Optional
import os
from pathlib import Path
import cv2
import numpy as np
import structlog

from app.core.face_detection import (
    FaceBox,
    MODE_BOTH,
    compute_face_focal_point,
    detect_faces,
    pad_face_boxes,
)

logger = structlog.get_logger(__name__)

# Simple orientation constants (simplified rule: height > width => vertical)
VERT_AR = 9.0 / 16.0      # vertical: 9:16
HORZ_AR = 16.0 / 10.0     # horizontal: 16:10

def load_image(path: str | Path) -> Optional[np.ndarray]:
    """Loads an image from the filesystem.

    Args:
        path: Path to the image file.

    Returns:
        The loaded image as a NumPy array (BGR format), or None if loading fails.
    """
    path = os.path.normpath(str(path))
    try:
        with open(path, 'rb') as f:
            data = f.read()
        nparr = np.asarray(bytearray(data), dtype=np.uint8)
        img = cv2.imdecode(nparr, cv2.IMREAD_COLOR)
        if img is not None:
            return img
    except Exception as e:
        logger.warning("Failed to load image", path=path, error=str(e), exc_info=True)
    return None

def save_image_buffer(path: str | Path, img: np.ndarray) -> bool:
    """Saves an image buffer to the filesystem.

    Args:
        path: Target file path.
        img: The image as a NumPy array.

    Returns:
        True if the image was successfully saved, False otherwise.
    """
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)

    ext = p.suffix.lower()
    if ext not in {".jpg", ".jpeg", ".png", ".bmp", ".webp"}:
        ext = ".png"

    success, buf = cv2.imencode(ext, img)
    if not success:
        return False

    with open(str(p), "wb") as f:
        buf.tofile(f)
    return True

def save_image(path: str | Path, img: np.ndarray) -> bool:
    """Convenience wrapper around save_image_buffer.

    Args:
        path: Target file path.
        img: The image as a NumPy array.

    Returns:
        True if the image was successfully saved, False otherwise.
    """
    return save_image_buffer(path, img)

def compute_saliency_map(img_gray: np.ndarray) -> Optional[np.ndarray]:
    """Computes a saliency map using Spectral Residual approach.

    Args:
        img_gray: Grayscale input image.

    Returns:
        The computed saliency map normalized to 0-255 uint8, or None if computation fails.
    """
    saliency = cv2.saliency.StaticSaliencySpectralResidual_create()
    (success, sal_map) = saliency.computeSaliency(img_gray)
    if not success or sal_map is None:
        return None
    sal_map = (sal_map * 255).astype('uint8')
    return sal_map

def compute_focal_point(
    img_bgr: np.ndarray,
    use_face_detection: bool = False,
    face_detection_mode: str = MODE_BOTH,
) -> tuple[int, int]:
    """Computes the focal point as a percentage (0-100).

    When ``use_face_detection`` is enabled, attempts to locate human and/or anime
    faces first and computes a multi-face focal point. Falls back to the center of
    mass of the Spectral Residual saliency map when disabled or when no faces are found.

    Args:
        img_bgr: The original BGR image.
        use_face_detection: Whether to run face detection before saliency.
        face_detection_mode: Detector mode ('both', 'human_only', or 'anime_only').

    Returns:
        A tuple (x_percent, y_percent) representing the focal point.
    """
    h, w = img_bgr.shape[:2]
    if use_face_detection:
        faces = detect_faces(img_bgr, mode=face_detection_mode)
        face_focal = compute_face_focal_point(faces, w, h)
        if face_focal is not None:
            return face_focal

    max_dim = 1000
    scale = 1.0
    if w > max_dim or h > max_dim:
        scale = max_dim / max(w, h)
        w_s, h_s = int(w * scale), int(h * scale)
        img_for_sal = cv2.resize(img_bgr, (w_s, h_s), interpolation=cv2.INTER_AREA)
    else:
        img_for_sal = img_bgr

    img_gray = cv2.cvtColor(img_for_sal, cv2.COLOR_BGR2GRAY)
    sal_map = compute_saliency_map(img_gray)

    if sal_map is None:
        return 50, 50

    sal_f = sal_map.astype(np.float32) / 255.0
    thresh = max(0.01, float(sal_f.mean()))
    ys, xs = np.where(sal_f > thresh)

    if xs.size > 0:
        cx = xs.mean()
        cy = ys.mean()
        h_s, w_s = sal_map.shape
        x_pct = int((cx / w_s) * 100)
        y_pct = int((cy / h_s) * 100)
        return max(0, min(100, x_pct)), max(0, min(100, y_pct))

    return 50, 50

def window_sum(ii: np.ndarray, x: int, y: int, cw: int, ch: int) -> float:
    """Computes the sum of pixels within a window using an integral image.

    Args:
        ii: Integral image.
        x: Top-left x-coordinate of the window.
        y: Top-left y-coordinate of the window.
        cw: Width of the window.
        ch: Height of the window.

    Returns:
        The sum of pixel values inside the specified window.
    """
    x2 = x + cw
    y2 = y + ch
    return float(ii[y2, x2] - ii[y, x2] - ii[y2, x] + ii[y, x])

def _intersection_area(
    x: int,
    y: int,
    cw: int,
    ch: int,
    box: FaceBox,
) -> float:
    """Computes intersection area between a crop window and a FaceBox."""
    ix1 = max(float(x), box.x1)
    iy1 = max(float(y), box.y1)
    ix2 = min(float(x + cw), box.x2)
    iy2 = min(float(y + ch), box.y2)
    return max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)


def _best_face_crop_coords(
    W: int,
    H: int,
    cw: int,
    ch: int,
    face_boxes: list[FaceBox],
    sal_map_uint8: Optional[np.ndarray],
) -> tuple[int, int]:
    """Selects crop coordinates prioritizing padded face enclosure, coverage, and focal centering."""
    padded = pad_face_boxes(face_boxes, W, H)
    focal_pct = compute_face_focal_point(face_boxes, W, H)
    if focal_pct is not None:
        target_cx = (focal_pct[0] / 100.0) * W
        target_cy = (focal_pct[1] / 100.0) * H
    else:
        target_cx, target_cy = W / 2.0, H / 2.0

    ii = cv2.integral(sal_map_uint8.astype(np.float32)) if sal_map_uint8 is not None else None

    max_x = max(0, W - cw)
    max_y = max(0, H - ch)
    step_x = max(1, max_x // 20) if max_x > 0 else 1
    step_y = max(1, max_y // 20) if max_y > 0 else 1

    # Candidate positions include regular grid plus positions centered on the focal point and each face.
    xs_set = set(range(0, max_x + 1, step_x))
    ys_set = set(range(0, max_y + 1, step_y))
    xs_set.add(max_x)
    ys_set.add(max_y)
    xs_set.add(max(0, min(max_x, int(round(target_cx - cw / 2.0)))))
    ys_set.add(max(0, min(max_y, int(round(target_cy - ch / 2.0)))))
    for b in padded:
        xs_set.add(max(0, min(max_x, int(round(b.cx - cw / 2.0)))))
        ys_set.add(max(0, min(max_y, int(round(b.cy - ch / 2.0)))))

    best_key: Optional[tuple[int, float, int, float, float]] = None
    best_x = max(0, min(max_x, int(round(target_cx - cw / 2.0))))
    best_y = max(0, min(max_y, int(round(target_cy - ch / 2.0))))

    for y in sorted(ys_set):
        y2 = y + ch
        for x in sorted(xs_set):
            x2 = x + cw
            padded_enclosed = sum(
                1 for b in padded if b.x1 >= x and b.y1 >= y and b.x2 <= x2 and b.y2 <= y2
            )
            padded_area = sum(_intersection_area(x, y, cw, ch, b) for b in padded)
            raw_enclosed = sum(
                1 for b in face_boxes if b.x1 >= x and b.y1 >= y and b.x2 <= x2 and b.y2 <= y2
            )
            cx_win = x + cw / 2.0
            cy_win = y + ch / 2.0
            dist = ((cx_win - target_cx) ** 2 + (cy_win - target_cy) ** 2) ** 0.5
            sal_sum = window_sum(ii, x, y, cw, ch) if ii is not None else 0.0

            key = (padded_enclosed, round(padded_area, 2), raw_enclosed, -dist, sal_sum)
            if best_key is None or key > best_key:
                best_key = key
                best_x, best_y = int(x), int(y)

    return best_x, best_y


def best_crop_coords(
    W: int,
    H: int,
    cw: int,
    ch: int,
    sal_map_uint8: Optional[np.ndarray],
    face_boxes: Optional[list[FaceBox]] = None,
) -> tuple[int, int]:
    """Finds the optimal crop coordinates based on faces (when provided) and saliency.

    When ``face_boxes`` are provided, prefers windows that fully enclose padded faces
    and breaks ties by face area coverage, proximity to the multi-face focal point,
    and saliency. Otherwise searches for a crop window maximizing saliency sum while
    minimizing distance to the saliency center of mass.

    Args:
        W: Width of the original image.
        H: Height of the original image.
        cw: Target crop width.
        ch: Target crop height.
        sal_map_uint8: Precomputed saliency map (uint8).
        face_boxes: Optional detected faces in coordinates matching ``W`` and ``H``.

    Returns:
        A tuple (x, y) representing the top-left corner of the best crop window.
    """
    if face_boxes:
        return _best_face_crop_coords(W, H, cw, ch, face_boxes, sal_map_uint8)

    if sal_map_uint8 is None:
        return max(0, (W - cw) // 2), max(0, (H - ch) // 2)

    sal_f = sal_map_uint8.astype(np.float32) / 255.0
    thresh = max(0.01, float(sal_f.mean()))
    ys, xs = np.where(sal_f > thresh)
    if xs.size > 0:
        cx = xs.mean()
        cy = ys.mean()
    else:
        cx, cy = W / 2.0, H / 2.0

    ii = cv2.integral(sal_map_uint8.astype(np.float32))

    best_score = -1e30
    best_x, best_y = max(0, (W - cw) // 2), max(0, (H - ch) // 2)

    max_x = W - cw
    max_y = H - ch
    step_x = max(1, (W - cw) // 10)
    step_y = max(1, (H - ch) // 10)
    m = max(W, H) * 0.0008

    for y in range(0, max_y + 1, step_y):
        for x in range(0, max_x + 1, step_x):
            s = window_sum(ii, x, y, cw, ch)
            cx_win = x + cw / 2.0
            cy_win = y + ch / 2.0
            dist = ((cx_win - cx) ** 2 + (cy_win - cy) ** 2) ** 0.5
            score = s - dist * m
            if score > best_score:
                best_score = score
                best_x, best_y = int(x), int(y)

    return best_x, best_y

def orientation_for_dims(cw: int, ch: int, vert_ar: float=VERT_AR, horz_ar: float=HORZ_AR) -> str:
    """Determines the best matching orientation (vertical/horizontal) for given dimensions.

    Args:
        cw: Crop width.
        ch: Crop height.
        vert_ar: Target vertical aspect ratio.
        horz_ar: Target horizontal aspect ratio.

    Returns:
        A string, either 'vertical' or 'horizontal'.
    """
    ratio = cw / ch if ch else 0
    vert_diff = abs(ratio - vert_ar)
    horz_diff = abs(ratio - horz_ar)
    return "vertical" if vert_diff <= horz_diff else "horizontal"

def process_image(img_path: str | Path, out_path: str | Path, target_w: int=1920, target_h: int=1080, exact: bool=False, downscale_max: int=1200, sort_output: bool=True, auto_orient: bool=False, vert_ar: float=VERT_AR, horz_ar: float=HORZ_AR, horz_label: str="horizontal", vert_label: str="vertical", use_face_detection: bool=False, face_detection_mode: str=MODE_BOTH) -> tuple[bool, Optional[str]]:
    """Processes and crops an image to a target resolution or aspect ratio using saliency.

    Args:
        img_path: Path to the input image.
        out_path: Desired path for the output image.
        target_w: Target width.
        target_h: Target height.
        exact: If True, enforce exact target dimensions.
        downscale_max: Max dimension for internal saliency processing downscaling.
        sort_output: Whether to sort the output (unused here but kept for API compatibility).
        auto_orient: Whether to automatically decide horizontal/vertical crop.
        vert_ar: Aspect ratio used for vertical crops.
        horz_ar: Aspect ratio used for horizontal crops.
        horz_label: Label prefix for horizontal crops.
        vert_label: Label prefix for vertical crops.

    Returns:
        A tuple containing a success boolean and the final output path (or None if failed).
    """
    img = load_image(img_path)
    if img is None:
        return False, None

    H, W = img.shape[:2]

    # Decide ar based on simple rule if auto_orient is on
    ar = None
    if auto_orient:
        orient = "vertical" if H > W else "horizontal"
        ar = vert_ar if orient == "vertical" else horz_ar
    else:
        ar = float(target_w) / float(target_h) if target_h != 0 else 1.0

    # Downscale for saliency
    scale = 1.0
    max_dim = max(W, H)
    if max_dim > downscale_max:
        scale = downscale_max / float(max_dim)
        W_s = int(round(W * scale))
        H_s = int(round(H * scale))
        img_for_sal = cv2.resize(img, (W_s, H_s), interpolation=cv2.INTER_AREA)
    else:
        img_for_sal = img.copy()
        W_s, H_s = W, H

    if exact and (target_w <= W and target_h <= H):
        cw_s, ch_s = int(round(target_w * scale)), int(round(target_h * scale))
    else:
        if W_s / H_s >= ar:
            ch_s = min(H_s, int(round(W_s / ar)))
            cw_s = int(round(ar * ch_s))
        else:
            cw_s = min(W_s, int(round(H_s * ar)))
            ch_s = int(round(cw_s / ar)) if ar != 0 else H_s

        cw_s = max(1, cw_s)
        ch_s = max(1, ch_s)
        cw_s = min(cw_s, W_s)
        ch_s = min(ch_s, H_s)

    sal_map = compute_saliency_map(cv2.cvtColor(img_for_sal, cv2.COLOR_BGR2GRAY))
    face_boxes = detect_faces(img_for_sal, mode=face_detection_mode) if use_face_detection else None
    x_s, y_s = best_crop_coords(W_s, H_s, cw_s, ch_s, sal_map, face_boxes=face_boxes)

    if scale < 1.0:
        inv = 1.0 / scale
        x = int(round(x_s * inv))
        y = int(round(y_s * inv))
        cw = int(round(cw_s * inv))
        ch = int(round(ch_s * inv))
    else:
        x, y, cw, ch = x_s, y_s, cw_s, ch_s

    x = max(0, min(x, max(0, W - cw)))
    y = max(0, min(y, max(0, H - ch)))
    cw = min(cw, W - x)
    ch = min(ch, H - y)

    crop = img[y:y+ch, x:x+cw]

    # Handle naming with prefix
    orientation = orientation_for_dims(cw, ch, vert_ar=vert_ar, horz_ar=horz_ar)
    label = horz_label if orientation == "horizontal" else vert_label
    
    p = Path(out_path)
    # New filename: 16x9.original_name.jpg
    new_name = f"{label}.{p.name}"
    final_out_path = p.parent / new_name

    final_out_path.parent.mkdir(parents=True, exist_ok=True)
    ok = save_image(str(final_out_path), crop)
    
    if not ok:
        return False, None

    return True, str(final_out_path)

def collect_image_paths(input_path: str | Path, recursive: bool=True) -> list[str]:
    """Collects paths to all supported image files in a directory or single file path.

    Args:
        input_path: Target directory or file path.
        recursive: Whether to search recursively in subdirectories.

    Returns:
        A list of string paths to image files.
    """
    image_exts = {".jpg", ".jpeg", ".png", ".bmp", ".tiff", ".webp"}
    p = Path(input_path)
    if p.is_dir():
        if recursive:
            paths = [f for f in p.rglob("*") if f.suffix.lower() in image_exts]
        else:
            paths = [f for f in p.glob("*") if f.suffix.lower() in image_exts]
    elif p.is_file():
        paths = [p] if p.suffix.lower() in image_exts else []
    else:
        paths = []
    return sorted([str(p) for p in paths])
