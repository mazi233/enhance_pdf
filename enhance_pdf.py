#!/usr/bin/env python3
"""
PDF scan enhancement CLI.

The Tauri app invokes this script as a sidecar. It can also be run directly:

    python3 enhance_pdf.py --input in.pdf --output out.pdf --json
"""
from __future__ import annotations

import argparse
import gc
import json
import os
import shutil
import signal
import sys
import tempfile
from pathlib import Path
from typing import Any, Callable

import cv2
import fitz  # PyMuPDF
import numpy as np
from PIL import Image, ImageEnhance


Progress = Callable[[dict[str, Any]], None]
CancelCheck = Callable[[], None]
SIGNAL_CANCELLED = False


class CancelledError(Exception):
    pass


def handle_cancel_signal(signum: int, _frame: object) -> None:
    global SIGNAL_CANCELLED
    SIGNAL_CANCELLED = True


signal.signal(signal.SIGINT, handle_cancel_signal)
signal.signal(signal.SIGTERM, handle_cancel_signal)


def default_output_path(input_pdf: Path) -> Path:
    return input_pdf.with_name(f"{input_pdf.stem}_清晰版.pdf")


def emit_json(event: dict[str, Any]) -> None:
    # Write raw UTF-8 bytes to avoid Windows ANSI encoding issues.
    # Tauri's shell plugin always decodes sidecar stdout as UTF-8;
    # on Windows, Python's print() encodes to the console code page
    # (e.g. cp936 for Chinese Windows) when stdout is a pipe.
    data = json.dumps(event, ensure_ascii=False) + "\n"
    sys.stdout.buffer.write(data.encode("utf-8"))
    sys.stdout.buffer.flush()


def emit_text(event: dict[str, Any]) -> None:
    message = event.get("message")
    if message:
        print(message, flush=True)
        return

    stage = event.get("stage", "progress")
    current = event.get("current")
    total = event.get("total")
    if current is not None and total is not None:
        print(f"{stage}: {current}/{total}", flush=True)


def enhance_image(img_path: Path, scale: float, check_cancelled: CancelCheck) -> np.ndarray:
    """Enhance a single image and return the result in BGR format."""
    check_cancelled()
    img = cv2.imread(str(img_path))
    if img is None:
        raise ValueError(f"Cannot read image: {img_path}")
    check_cancelled()

    if scale > 1.0:
        height, width = img.shape[:2]
        new_width = int(width * scale)
        new_height = int(height * scale)
        img_up = cv2.resize(
            img,
            (new_width, new_height),
            interpolation=cv2.INTER_LANCZOS4,
        )
        del img
    else:
        img_up = img
    check_cancelled()

    lab = cv2.cvtColor(img_up, cv2.COLOR_BGR2LAB)
    lightness, channel_a, channel_b = cv2.split(lab)
    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
    lightness_enhanced = clahe.apply(lightness)
    lab_enhanced = cv2.merge([lightness_enhanced, channel_a, channel_b])
    img_enhanced = cv2.cvtColor(lab_enhanced, cv2.COLOR_LAB2BGR)
    check_cancelled()

    img_denoised = cv2.fastNlMeansDenoisingColored(
        img_enhanced,
        None,
        h=5,
        hColor=5,
        templateWindowSize=7,
        searchWindowSize=21,
    )
    check_cancelled()

    gaussian = cv2.GaussianBlur(img_denoised, (0, 0), 2.5)
    img_sharp = cv2.addWeighted(img_denoised, 1.8, gaussian, -0.8, 0)
    check_cancelled()

    kernel = np.array([[0, -0.5, 0], [-0.5, 3, -0.5], [0, -0.5, 0]])
    img_final = cv2.filter2D(img_sharp, -1, kernel)
    return np.clip(img_final, 0, 255).astype(np.uint8)


def enhance_pdf(
    input_pdf: Path,
    output_pdf: Path,
    *,
    dpi: int,
    scale: float,
    work_dir: Path | None,
    keep_temp: bool,
    cancel_file: Path | None,
    image_format: str,
    jpeg_quality: int,
    progress: Progress,
) -> dict[str, Any]:
    input_pdf = input_pdf.expanduser().resolve()
    output_pdf = output_pdf.expanduser().resolve()

    if not input_pdf.exists():
        raise FileNotFoundError(f"Input PDF does not exist: {input_pdf}")
    if input_pdf.suffix.lower() != ".pdf":
        raise ValueError(f"Input file must be a PDF: {input_pdf}")
    if dpi < 72 or dpi > 400:
        raise ValueError("DPI must be between 72 and 400")
    if scale < 1.0 or scale > 2.0:
        raise ValueError("Scale must be between 1.0 and 2.0")
    if image_format not in {"jpeg", "png"}:
        raise ValueError("Image format must be jpeg or png")
    if jpeg_quality < 65 or jpeg_quality > 95:
        raise ValueError("JPEG quality must be between 65 and 95")

    output_pdf.parent.mkdir(parents=True, exist_ok=True)
    if cancel_file:
        cancel_file = cancel_file.expanduser().resolve()
        cancel_file.parent.mkdir(parents=True, exist_ok=True)
        if cancel_file.exists():
            cancel_file.unlink()

    def check_cancelled() -> None:
        if SIGNAL_CANCELLED or (cancel_file and cancel_file.exists()):
            raise CancelledError("Cancelled by user")

    temp_root: tempfile.TemporaryDirectory[str] | None = None
    run_dir: Path
    if work_dir:
        work_dir = work_dir.expanduser().resolve()
        work_dir.mkdir(parents=True, exist_ok=True)
        run_dir = Path(tempfile.mkdtemp(prefix="enhance-pdf-", dir=str(work_dir)))
    else:
        temp_root = tempfile.TemporaryDirectory(prefix="enhance-pdf-")
        run_dir = Path(temp_root.name)

    doc: fitz.Document | None = None
    doc_out: fitz.Document | None = None
    try:
        progress({"stage": "start", "message": "Starting PDF enhancement"})
        check_cancelled()

        doc = fitz.open(str(input_pdf))
        total_pages = len(doc)
        if total_pages == 0:
            raise ValueError("Input PDF has no pages")

        zoom = dpi / 72
        matrix = fitz.Matrix(zoom, zoom)
        doc_out = fitz.open()

        progress({"stage": "export", "current": 0, "total": total_pages})
        progress({"stage": "enhance", "current": 0, "total": total_pages})
        progress({"stage": "merge", "current": 0, "total": total_pages})
        progress({"stage": "start", "message": f"Processing {total_pages} pages at {dpi} DPI"})

        for page_num in range(total_pages):
            check_cancelled()
            page = doc[page_num]
            page_rect = page.rect
            render_path = run_dir / f"page_{page_num:04d}.png"
            enhanced_suffix = "jpg" if image_format == "jpeg" else "png"
            enhanced_path = run_dir / f"enhanced_{page_num:04d}.{enhanced_suffix}"

            pix = page.get_pixmap(matrix=matrix, alpha=False)
            pix.save(str(render_path))
            del pix
            progress({"stage": "export", "current": page_num + 1, "total": total_pages})
            check_cancelled()

            enhanced_img = enhance_image(render_path, scale=scale, check_cancelled=check_cancelled)
            check_cancelled()

            rgb = cv2.cvtColor(enhanced_img, cv2.COLOR_BGR2RGB)
            del enhanced_img
            pil_img = Image.fromarray(rgb)
            del rgb
            pil_img = ImageEnhance.Contrast(pil_img).enhance(1.15)
            pil_img = ImageEnhance.Sharpness(pil_img).enhance(1.3)
            pil_img = ImageEnhance.Color(pil_img).enhance(1.1)

            if image_format == "jpeg":
                pil_img = pil_img.convert("RGB")
                pil_img.save(enhanced_path, "JPEG", quality=jpeg_quality, optimize=True)
            else:
                pil_img.save(enhanced_path, "PNG", optimize=True)
            pil_img.close()
            progress({"stage": "enhance", "current": page_num + 1, "total": total_pages})
            check_cancelled()

            out_page = doc_out.new_page(width=page_rect.width, height=page_rect.height)
            out_page.insert_image(
                fitz.Rect(0, 0, page_rect.width, page_rect.height),
                filename=str(enhanced_path),
            )
            progress({"stage": "merge", "current": page_num + 1, "total": total_pages})
            render_path.unlink(missing_ok=True)
            enhanced_path.unlink(missing_ok=True)
            gc.collect()
            check_cancelled()

        temp_output_pdf = run_dir / f"{output_pdf.stem}.partial.pdf"
        doc_out.save(str(temp_output_pdf), garbage=4, deflate=True)
        doc_out.close()
        doc_out = None
        check_cancelled()
        temp_output_pdf.replace(output_pdf)

        doc.close()
        doc = None

        output_size_mb = os.path.getsize(output_pdf) / 1024 / 1024
        result = {
            "stage": "done",
            "ok": True,
            "input": str(input_pdf),
            "output": str(output_pdf),
            "size_mb": round(output_size_mb, 2),
            "pages": total_pages,
            "work_dir": str(run_dir) if keep_temp else None,
            "message": "Done",
        }
        progress(result)
        return result
    except CancelledError:
        progress({"stage": "cancelled", "ok": False, "message": "Cancelled"})
        return {"stage": "cancelled", "ok": False}
    finally:
        if doc_out is not None:
            doc_out.close()
        if doc is not None:
            doc.close()
        if cancel_file:
            cancel_file.unlink(missing_ok=True)
        if temp_root is not None:
            temp_root.cleanup()
        elif not keep_temp:
            shutil.rmtree(run_dir, ignore_errors=True)


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Enhance scanned PDFs.")
    parser.add_argument("--input", required=True, type=Path, help="Input PDF path")
    parser.add_argument("--output", type=Path, help="Output PDF path")
    parser.add_argument("--work-dir", type=Path, help="Directory for temporary images")
    parser.add_argument("--dpi", type=int, default=200, help="Rasterization DPI")
    parser.add_argument("--scale", type=float, default=1.0, help="Image upscale factor")
    parser.add_argument("--cancel-file", type=Path, help="Exit when this file appears")
    parser.add_argument("--image-format", choices=["jpeg", "png"], default="jpeg")
    parser.add_argument("--jpeg-quality", type=int, default=88)
    parser.add_argument("--keep-temp", action="store_true", help="Keep temporary images")
    parser.add_argument("--json", action="store_true", help="Emit newline-delimited JSON")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv if argv is not None else sys.argv[1:])
    progress = emit_json if args.json else emit_text
    output = args.output or default_output_path(args.input)

    try:
        enhance_pdf(
            args.input,
            output,
            dpi=args.dpi,
            scale=args.scale,
            work_dir=args.work_dir,
            keep_temp=args.keep_temp,
            cancel_file=args.cancel_file,
            image_format=args.image_format,
            jpeg_quality=args.jpeg_quality,
            progress=progress,
        )
        return 0
    except Exception as exc:
        if args.json:
            emit_json({"stage": "error", "ok": False, "error": str(exc)})
        else:
            print(f"Error: {exc}", file=sys.stderr, flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
