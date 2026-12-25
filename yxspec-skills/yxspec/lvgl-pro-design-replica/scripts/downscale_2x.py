"""Make 1x LVGL images from @2x design slices.

RGBA + PIL LANCZOS to half size: the same method the project's existing 1x
images were made with (it reproduces them exactly). The @2x original is copied
to UI_DIR/images_2x_backup/NAME.png, the 1x result goes to UI_DIR/images/NAME.png.
Register each NAME in globals.xml afterwards:
  <data name="NAME" src_path="images/NAME.png" color_format="argb8888" />

usage:
  python downscale_2x.py UI_DIR NAME=PATH_TO_2X_SLICE.png [NAME=... ...]

NAME must be a valid C identifier (no spaces), e.g.
  python downscale_2x.py E:/proj/ui "qt_scrollbar=D:/design/通话记录/图片/qt_progress bar.png"
"""
import os
import re
import shutil
import sys

from PIL import Image


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        sys.exit(1)

    ui_dir = sys.argv[1]
    os.makedirs(os.path.join(ui_dir, "images"), exist_ok=True)
    os.makedirs(os.path.join(ui_dir, "images_2x_backup"), exist_ok=True)

    for arg in sys.argv[2:]:
        name, src = arg.split("=", 1)
        if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name):
            sys.exit(f"bad name {name!r}: use letters, digits and _ only")

        two = Image.open(src).convert("RGBA")
        if two.width % 2 or two.height % 2:
            sys.exit(f"{src}: {two.size} is not an even @2x size")
        size = (two.width // 2, two.height // 2)

        shutil.copyfile(src, os.path.join(ui_dir, "images_2x_backup", name + ".png"))
        two.resize(size, Image.LANCZOS).save(os.path.join(ui_dir, "images", name + ".png"))
        print(f"{name}: {two.size} -> {size}")


if __name__ == "__main__":
    main()
