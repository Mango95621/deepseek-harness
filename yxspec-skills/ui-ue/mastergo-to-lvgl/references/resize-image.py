#!/usr/bin/env python3
import argparse
import json
import os
import re
import struct
import sys
import tempfile
import uuid


def write_json(payload, exit_code=0):
    print(json.dumps(payload, ensure_ascii=False))
    sys.exit(exit_code)


def fail(message, **extra):
    payload = {"ok": False, "message": message}
    payload.update(extra)
    write_json(payload, 1)


def get_png_size(path):
    with open(path, "rb") as file:
        header = file.read(24)

    if len(header) < 24 or header[:8] != b"\x89PNG\r\n\x1a\n":
        fail("Input file is not a valid PNG.", imagePath=path)

    width, height = struct.unpack(">II", header[16:24])
    return width, height


def get_default_output_path(source_path, width, height):
    base_name = os.path.splitext(os.path.basename(source_path))[0]
    safe_name = re.sub(r"[^A-Za-z0-9_]", "_", base_name).strip("_") or "image"
    file_name = f"{safe_name}_{width}x{height}_{uuid.uuid4().hex}.png"
    return os.path.join(tempfile.gettempdir(), file_name)


def parse_args():
    parser = argparse.ArgumentParser(description="Resize a generated PNG asset.")
    parser.add_argument("--input-path", required=True, help="Absolute input PNG path.")
    parser.add_argument("--width", required=True, type=int, help="Target width in pixels.")
    parser.add_argument("--height", required=True, type=int, help="Target height in pixels.")
    parser.add_argument("--output-path", help="Optional output PNG path.")
    return parser.parse_args()


def main():
    args = parse_args()

    if args.width <= 0 or args.height <= 0:
        fail(
            "Target width and height must be positive integers.",
            width=args.width,
            height=args.height,
        )

    input_path = os.path.abspath(args.input_path)
    if not os.path.isfile(input_path):
        fail("Input image does not exist.", imagePath=input_path)

    original_width, original_height = get_png_size(input_path)
    if original_width == args.width and original_height == args.height:
        write_json(
            {
                "ok": True,
                "imagePath": input_path,
                "resized": False,
                "originalWidth": original_width,
                "originalHeight": original_height,
                "width": args.width,
                "height": args.height,
            }
        )

    try:
        from PIL import Image
    except Exception as exc:
        fail(
            "Python Pillow package is required to resize PNG images.",
            error=str(exc),
            imagePath=input_path,
            originalWidth=original_width,
            originalHeight=original_height,
            targetWidth=args.width,
            targetHeight=args.height,
        )

    output_path = (
        os.path.abspath(args.output_path)
        if args.output_path
        else get_default_output_path(input_path, args.width, args.height)
    )
    output_dir = os.path.dirname(output_path)
    if output_dir:
        os.makedirs(output_dir, exist_ok=True)

    try:
        resampling = getattr(Image, "Resampling", Image).LANCZOS
        with Image.open(input_path) as image:
            resized = image.convert("RGBA").resize((args.width, args.height), resampling)
            resized.save(output_path, "PNG")
    except Exception as exc:
        fail(str(exc), imagePath=input_path)

    resized_width, resized_height = get_png_size(output_path)
    if resized_width != args.width or resized_height != args.height:
        fail(
            "Resized image size does not match target size.",
            imagePath=output_path,
            width=resized_width,
            height=resized_height,
            targetWidth=args.width,
            targetHeight=args.height,
        )

    write_json(
        {
            "ok": True,
            "imagePath": output_path,
            "resized": True,
            "originalPath": input_path,
            "originalWidth": original_width,
            "originalHeight": original_height,
            "width": resized_width,
            "height": resized_height,
        }
    )


if __name__ == "__main__":
    main()
