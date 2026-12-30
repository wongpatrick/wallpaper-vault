"""
Wallpaper image pre-scaling and transcoding utilities.
Reduces Windows Explorer shell-thread stalls by downscaling oversized images
and transcoding slow-to-decode formats (e.g., PNG, WebP) to JPEG or BMP.
"""

import io
from pathlib import Path
from typing import Dict, Literal, Optional, Tuple
from urllib.parse import quote

import anyio
from fastapi.responses import FileResponse, Response
from PIL import Image, ImageOps

FAST_FORMATS = {"JPEG", "BMP"}
OutputFormat = Literal["jpeg", "jpg", "bmp"]

_JPEG_QUALITY = 92


def _normalize_format(output_format: Optional[str]) -> Optional[str]:
    if output_format is None:
        return None
    lower = output_format.lower()
    if lower in ("jpeg", "jpg"):
        return "JPEG"
    if lower == "bmp":
        return "BMP"
    return None


def _to_rgb(img: Image.Image) -> Image.Image:
    if img.mode == "RGB":
        return img
    if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
        rgba = img.convert("RGBA")
        background = Image.new("RGB", rgba.size, (0, 0, 0))
        background.paste(rgba, mask=rgba.split()[3])
        return background
    return img.convert("RGB")


def _transcode_pil_image(
    raw_img: Image.Image,
    target_width: Optional[int],
    target_height: Optional[int],
    norm_format: Optional[str],
) -> Optional[Tuple[bytes, str, str]]:
    orig_format = (raw_img.format or "").upper()
    img = ImageOps.exif_transpose(raw_img)
    width, height = img.size

    scale = 1.0
    if target_width is not None and width > target_width:
        scale = min(scale, target_width / width)
    if target_height is not None and height > target_height:
        scale = min(scale, target_height / height)

    needs_resize = scale < 1.0
    if norm_format is not None:
        needs_transcode = orig_format != norm_format
    else:
        needs_transcode = orig_format not in FAST_FORMATS

    if not needs_resize and not needs_transcode:
        return None

    dest_format = norm_format or (orig_format if orig_format in FAST_FORMATS else "JPEG")

    if needs_resize:
        new_w = max(1, round(width * scale))
        new_h = max(1, round(height * scale))
        img = img.resize((new_w, new_h), Image.Resampling.LANCZOS)

    img = _to_rgb(img)
    buf = io.BytesIO()
    if dest_format == "BMP":
        img.save(buf, format="BMP")
        return buf.getvalue(), "image/bmp", ".bmp"

    img.save(buf, format="JPEG", quality=_JPEG_QUALITY)
    return buf.getvalue(), "image/jpeg", ".jpg"


def _transcode_sync(
    file_path: Path,
    target_width: Optional[int],
    target_height: Optional[int],
    norm_format: Optional[str],
) -> Optional[Tuple[bytes, str, str]]:
    with Image.open(file_path) as raw_img:
        return _transcode_pil_image(raw_img, target_width, target_height, norm_format)


def _transcode_bytes_sync(
    raw_bytes: bytes,
    target_width: Optional[int],
    target_height: Optional[int],
    norm_format: Optional[str],
) -> Optional[Tuple[bytes, str, str]]:
    try:
        with Image.open(io.BytesIO(raw_bytes)) as raw_img:
            return _transcode_pil_image(raw_img, target_width, target_height, norm_format)
    except Exception:
        return None


async def prepare_wallpaper_bytes_response(
    raw_bytes: bytes,
    content_type: str = "image/jpeg",
    filename: Optional[str] = None,
    target_width: Optional[int] = None,
    target_height: Optional[int] = None,
    output_format: Optional[OutputFormat] = None,
    headers: Optional[Dict[str, str]] = None,
) -> Response:
    """
    Return a wallpaper response from raw image bytes (e.g., proxied from another vault),
    optionally downscaling to target bounds and transcoding to JPEG or BMP.
    """
    resp_headers = dict(headers) if headers else {}
    if "Content-Disposition" not in resp_headers:
        resp_headers["Content-Disposition"] = "inline"

    if target_width is None and target_height is None and output_format is None:
        return Response(content=raw_bytes, media_type=content_type, headers=resp_headers)

    norm_format = _normalize_format(output_format)
    result = await anyio.to_thread.run_sync(
        _transcode_bytes_sync, raw_bytes, target_width, target_height, norm_format
    )
    if result is None:
        return Response(content=raw_bytes, media_type=content_type, headers=resp_headers)

    data, media_type, ext = result
    if filename:
        out_name = f"{Path(filename).stem}{ext}"
        ascii_name = out_name.encode("ascii", "ignore").decode("ascii").replace('"', "") or f"wallpaper{ext}"
        resp_headers["Content-Disposition"] = (
            f'inline; filename="{ascii_name}"; filename*=utf-8\'\'{quote(out_name)}'
        )
    return Response(content=data, media_type=media_type, headers=resp_headers)


async def prepare_wallpaper_response(
    file_path: Path,
    filename: Optional[str] = None,
    target_width: Optional[int] = None,
    target_height: Optional[int] = None,
    output_format: Optional[OutputFormat] = None,
    headers: Optional[Dict[str, str]] = None,
) -> Response:
    """
    Return a wallpaper response, optionally downscaling to fit target bounds
    and transcoding slow-to-decode formats into JPEG or BMP.
    """
    if target_width is None and target_height is None and output_format is None:
        return FileResponse(
            str(file_path),
            filename=filename,
            content_disposition_type="inline",
            headers=headers,
        )

    norm_format = _normalize_format(output_format)
    result = await anyio.to_thread.run_sync(
        _transcode_sync, file_path, target_width, target_height, norm_format
    )
    if result is None:
        return FileResponse(
            str(file_path),
            filename=filename,
            content_disposition_type="inline",
            headers=headers,
        )

    data, media_type, ext = result
    resp_headers = dict(headers) if headers else {}
    if filename:
        out_name = f"{Path(filename).stem}{ext}"
        ascii_name = out_name.encode("ascii", "ignore").decode("ascii").replace('"', "") or f"wallpaper{ext}"
        resp_headers["Content-Disposition"] = (
            f'inline; filename="{ascii_name}"; filename*=utf-8\'\'{quote(out_name)}'
        )
    return Response(content=data, media_type=media_type, headers=resp_headers)
