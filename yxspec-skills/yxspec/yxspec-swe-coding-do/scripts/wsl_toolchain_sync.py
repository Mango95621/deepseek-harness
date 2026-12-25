#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
WSL 工具链自动同步（方案 B 的环境识别 + 幂等同步层）。

问题：WSL2 中交叉工具链常放在 Windows 盘（/mnt/<drive>），WSL 经 9P 协议
访问会显著拖慢编译 I/O（工具链二进制 + 运行时库被反复读取）。

对策：编译前把 Linux 工具链幂等同步到 WSL 原生 ext4，并返回新的
CROSS_TOOLCHAIN_ROOT，让 build.py 走原生 I/O。

设计要点：
- 环境识别：/proc/version 含 microsoft（或 WSLENV/WSL_DISTRO_NAME）即 WSL。
- 源定位：优先 CROSS_TOOLCHAIN_ROOT 环境变量，回退候选 /mnt 路径。
- 幂等：marker 文件记源指纹（关键二进制 size+mtime 哈希，纯 stat 不执行 gcc），
  指纹不变即跳过；rsync 增量同步，无 rsync 时 fallback 全量复制。
- 非 WSL / 找不到源 / 源已在原生盘：静默返回 active=False，不改变现状。

调用方（build_check.py）据返回的 active/cross_root/ninja_dir/cmake_dir
更新传给 build.py 的 env。可独立运行调试：python3 wsl_toolchain_sync.py
"""

import hashlib
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

# build.py 期望：{cross_root}/prebuilts/linux/riscv64-elf-tools/<ver>/bin/...
# GCC_VERSION 必须与 project/source/app_src/build.py 的 GCC_VERSION 一致。
LINUX_TC_REL = "prebuilts/linux/riscv64-elf-tools"
GCC_VERSION = "10.2.0"

# 同步整个 prebuilts/linux 子树（含 riscv64-elf-tools + cmake + ninja），
# 保证 build.py 的 APP 编译与 xybuild.sh 固件阶段都能从 ext4 取到工具。
SYNC_SUBDIRS = ["prebuilts/linux"]

# ext4 目标根（用户 home cache，不进 git，跨项目复用）。
DEFAULT_DEST_ROOT = Path.home() / ".cache" / "cross_toolchain"

# 源工具链路径由环境变量 CROSS_TOOLCHAIN_ROOT 指定；无默认候选。
CANDIDATE_SRCS = []

# 用于源指纹的关键二进制（riscv64-elf-tools bin 下，代表整个工具链版本）。
_FINGERPRINT_FILES = (
    "riscv64-unknown-elf-gcc",
    "riscv64-unknown-elf-ld",
    "riscv64-unknown-elf-ar",
    "riscv64-unknown-elf-objcopy",
)


def _read_proc_version():
    try:
        return Path("/proc/version").read_text().lower()
    except OSError:
        return ""


def is_wsl():
    """检测当前是否运行在 WSL 中（含 WSL2）。"""
    if "microsoft" in _read_proc_version():
        return True
    return bool(os.environ.get("WSL_DISTRO_NAME"))


def _gcc_path(cross_root):
    return (Path(cross_root) / LINUX_TC_REL / GCC_VERSION / "bin"
            / "riscv64-unknown-elf-gcc")


def _has_linux_tc(cross_root):
    return _gcc_path(cross_root).is_file()


# PowerShell 绝对路径（WSL 的 PATH 通常不含 Windows 可执行文件）
_POWERSHELL_EXE = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"


def _read_win_env_var(name):
    """WSL 下经 PowerShell 读 Windows User/Machine 级环境变量，转成 WSL 路径返回。

    WSL→Windows 互操作启动的子进程会话不继承 Windows 用户环境变量，故不能用
    cmd.exe echo；用 PowerShell [Environment]::GetEnvironmentVariable(..., scope)
    直读（等价读注册表）。非 WSL 或读不到返回 None。
    """
    if not is_wsl():
        return None
    ps = shutil.which("powershell.exe") or _POWERSHELL_EXE
    try:
        for scope in ("User", "Machine"):
            r = subprocess.run(
                [ps, "-NoProfile", "-Command",
                 "[Environment]::GetEnvironmentVariable('%s','%s')" % (name, scope)],
                capture_output=True, text=True, timeout=10,
            )
            val = (r.stdout or "").strip()
            if not val:
                continue
            val = val.rstrip("\\/").strip()  # 去末尾斜杠 F:\CAT1_Cross\ → F:\CAT1_Cross
            w = subprocess.run(["wslpath", val], capture_output=True, text=True, timeout=5)
            wsl_val = (w.stdout or "").strip()
            if wsl_val and Path(wsl_val).exists():
                return wsl_val
    except Exception:
        return None
    return None


def find_source_root():
    """
    定位源工具链 cross_root。

    优先级：1) Linux/WSL 环境变量 CROSS_TOOLCHAIN_ROOT（若指向存在的工具链）
            2) Windows 环境变量 CROSS_TOOLCHAIN_ROOT（PowerShell 读 + wslpath 转；仅 WSL）
            3) CANDIDATE_SRCS 中第一个命中的 /mnt 路径
    返回 Path 或 None。
    """
    env_root = os.environ.get("CROSS_TOOLCHAIN_ROOT", "").strip()
    if env_root and _has_linux_tc(env_root):
        return Path(env_root)
    win_root = _read_win_env_var("CROSS_TOOLCHAIN_ROOT")
    if win_root and _has_linux_tc(win_root):
        return Path(win_root)
    for cand in CANDIDATE_SRCS:
        if _has_linux_tc(cand):
            return Path(cand)
    return None


def _source_fingerprint(src_root):
    """
    源工具链指纹：关键二进制 size+mtime 的 sha1（纯 stat，不执行 gcc）。
    用于幂等判定——指纹与 marker 一致则源未变，跳过同步。
    返回 hex 字符串；源不完整返回 None。
    """
    bin_dir = Path(src_root) / LINUX_TC_REL / GCC_VERSION / "bin"
    parts = []
    for name in _FINGERPRINT_FILES:
        try:
            st = (bin_dir / name).stat()
        except OSError:
            return None
        parts.append(f"{name}:{st.st_size}:{int(st.st_mtime)}")
    return hashlib.sha1("|".join(parts).encode()).hexdigest()


def _rsync_available():
    return shutil.which("rsync") is not None


def _sync_one(src, dst):
    """幂等同步单个子目录 src → dst，返回 method 名。"""
    dst.parent.mkdir(parents=True, exist_ok=True)
    if _rsync_available():
        # -a 归档；--delete 与源保持一致；src 末尾 / 同步内容而非目录本身
        subprocess.run(["rsync", "-a", "--delete", f"{src}/", f"{dst}/"],
                       check=True)
        return "rsync"
    if dst.exists():
        shutil.rmtree(dst)
    shutil.copytree(src, dst)
    return "cp"


def _fill_path_dirs(result, cross_root):
    """填充 ninja_dir / cmake_dir（供调用方加入 PATH）。"""
    base = Path(cross_root) / "prebuilts" / "linux"
    ninja_dir = base / "ninja"
    cmake_dir = base / "cmake" / "bin"
    if ninja_dir.is_dir():
        result["ninja_dir"] = str(ninja_dir)
    if cmake_dir.is_dir():
        result["cmake_dir"] = str(cmake_dir)
    return result


def ensure_native_toolchain():
    """
    主入口：WSL 下确保工具链在 ext4；否则返回 active=False。

    返回 dict：{active, cross_root, ninja_dir, cmake_dir,
               action, src, dest, note, sync_elapsed_s}
    """
    result = {
        "active": False, "cross_root": None, "ninja_dir": None,
        "cmake_dir": None, "action": "not_wsl", "src": None,
        "dest": None, "note": "", "sync_elapsed_s": 0.0,
    }

    if not is_wsl():
        result["note"] = "非 WSL，跳过工具链同步"
        return result

    src_root = find_source_root()
    if src_root is None:
        result["action"] = "source_not_found"
        result["note"] = "WSL 下未在 /mnt 找到 Linux 工具链源，保持现状"
        return result

    # 源本身已在原生文件系统（用户已手动放到 home 等），直接复用，不复制。
    if not str(src_root).startswith("/mnt/"):
        result.update(active=True, action="skipped_already_native",
                      cross_root=str(src_root), src=str(src_root),
                      note=f"源工具链已在原生文件系统，直接复用 {src_root}")
        return _fill_path_dirs(result, src_root)

    dest_root = DEFAULT_DEST_ROOT / src_root.name
    marker = dest_root / ".sync_marker"
    fp = _source_fingerprint(src_root)
    if fp is None:
        result.update(action="source_incomplete", src=str(src_root),
                      note="源工具链不完整（缺关键二进制），保持现状")
        return result

    # 幂等：指纹命中 → 复用已有 ext4 副本
    if marker.exists() and marker.read_text().strip() == fp:
        result.update(active=True, action="skipped_uptodate",
                      cross_root=str(dest_root), src=str(src_root),
                      dest=str(dest_root),
                      note=f"工具链已是最新（指纹命中），复用 ext4 副本")
        return _fill_path_dirs(result, dest_root)

    # 同步各子目录
    methods = []
    t0 = time.time()
    print(f"[INFO] 同步工具链到 ext4（首次约需数分钟，之后增量跳过）: {src_root} -> {dest_root}", flush=True)
    for sub in SYNC_SUBDIRS:
        src_sub = src_root / sub
        if not src_sub.exists():
            continue
        methods.append(_sync_one(src_sub, dest_root / sub))
    elapsed = round(time.time() - t0, 1)

    dest_root.mkdir(parents=True, exist_ok=True)
    marker.write_text(fp)

    result.update(active=True, action="synced",
                  cross_root=str(dest_root), src=str(src_root),
                  dest=str(dest_root), sync_elapsed_s=elapsed,
                  note=f"已同步工具链到 ext4（{','.join(methods)}，{elapsed}s）→ {dest_root}")
    return _fill_path_dirs(result, dest_root)


if __name__ == "__main__":
    import json
    _args = sys.argv[1:]
    _res = ensure_native_toolchain()
    if "--print-root" in _args:
        # 供 build.mk 消费：仅打印 cross_root 单行；未启用(active=False)时打印空行
        print(_res["cross_root"] or "", end="")
    elif "--print-ninja-dir" in _args:
        print(_res["ninja_dir"] or "", end="")
    else:
        print(json.dumps(_res, ensure_ascii=False, indent=2))
