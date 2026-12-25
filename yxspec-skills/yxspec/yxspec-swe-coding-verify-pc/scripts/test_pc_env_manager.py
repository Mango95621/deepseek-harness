import os
import tempfile

import pc_env_manager as m


def _legacy():
    """legacy 内置清单（过渡兜底用）。"""
    return m._LEGACY_PULL_SPECS


def test_pull_specs_single_source_no_duplicate_lists():
    # 旧的三份清单常量必须已删除（合一）
    assert not hasattr(m, "TRACK_PATTERNS")
    assert not hasattr(m, "BUSINESS_PATCH_FILES")
    # 2026-09-07 可移植性改造：清单来源改为 params.yaml pc_env.pull_specs，
    # 模块级 PULL_SPECS 硬编码取消（保留 None 占位兼容旧 import），权威常量 = _LEGACY_PULL_SPECS
    assert m.PULL_SPECS is None
    assert hasattr(m, "_LEGACY_PULL_SPECS")
    assert hasattr(m, "load_pull_specs")


def test_win_specs_cover_previously_leaked_paths():
    specs = _legacy()
    paths = {s["path"] for s in m.specs_for_platform("win", specs)}
    # 原 TRACK_PATTERNS 漏掉、导致还原泄漏的三处必须被覆盖
    assert "al/api/" in paths
    assert "letter-shell/" in paths
    assert "common/fw/fw_main.c" in paths


def test_linux_specs_scoped():
    specs = _legacy()
    paths = {s["path"] for s in m.specs_for_platform("linux", specs)}
    assert "al/linux/" in paths
    assert "al/win/" not in paths            # win 专属不进 linux
    assert "Makefile" in paths               # platform=all 进两个平台


def test_business_patch_kind_marked():
    specs = _legacy()
    assert m.is_patch_path("common/system/sys_ntp.c", specs) is True
    assert m.is_patch_path("features/net/net_tcp.c", specs) is True
    assert m.is_patch_path("al/api/", specs) is False


def test_baseline_paths_dedup_and_sorted():
    paths = m.baseline_paths("win", _legacy())
    assert paths == sorted(set(paths))


# ====== 2026-09-07 可移植性改造：params.yaml 为清单权威源 ======

_PARAMS_TMPL = """\
pc_sim:
  exe_name: x_sim

pc_env:
  pull_specs:
    - {path: alpha/win/, platform: win, kind: pull}
    - {path: beta/all.c, platform: all, kind: pull}
    - {path: gamma/patch.c, platform: win, kind: patch}
"""


def _write_params(tmpdir, text):
    proj = os.path.join(tmpdir, "proj")
    os.makedirs(os.path.join(proj, "project"), exist_ok=True)
    with open(os.path.join(proj, "project", "params.yaml"), "w", encoding="utf-8") as f:
        f.write(text)
    return proj


def test_load_pull_specs_reads_params_source():
    with tempfile.TemporaryDirectory() as tmp:
        proj = _write_params(tmp, _PARAMS_TMPL)
        specs, src = m.load_pull_specs(proj)
        assert src == "params"
        assert len(specs) == 3
        assert specs[0] == {"path": "alpha/win/", "platform": "win", "kind": "pull"}
        assert m.is_patch_path("gamma/patch.c", specs) is True
        # all 平台进 win 清单
        win_paths = {s["path"] for s in m.specs_for_platform("win", specs)}
        assert "beta/all.c" in win_paths


def test_load_pull_specs_falls_back_to_legacy_without_params():
    with tempfile.TemporaryDirectory() as tmp:
        specs, src = m.load_pull_specs(tmp)     # 无 params.yaml
        assert src == "legacy_fallback"
        assert specs is m._LEGACY_PULL_SPECS


def test_load_pull_specs_falls_back_when_key_missing():
    with tempfile.TemporaryDirectory() as tmp:
        proj = _write_params(tmp, "pc_sim:\n  exe_name: x_sim\n")
        specs, src = m.load_pull_specs(proj)    # 有 params.yaml 但无 pc_env 节
        assert src == "legacy_fallback"
