#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""gen_rte_signal_map.py 回归：从 MBD 架构文档 §2 接口清单物化 RTE 信号映射。

不变量：信号的结构性来源 = MBD 架构设计件（接口=需求软件接口变量），
不从 registry/SW-IF 启发式臆造；缺架构文档/缺类型/缺提供方一律 fail-closed。
"""
import json
import plan_from_arch_subprocess
import sys
import textwrap
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent.parent / "gen_rte_signal_map.py"

_DOC = """
# MOD-002 架构（灯光状态机）

> 依据：`mbd-arch-skill`；产物：`<module>_arch.slx`

## 1. 架构设计（一功能一 subsystem）

| 子组件 | 需求锚点 | 职责 |
|---|---|---|
| `LightCtrl` | REQ-F-0002-01 | 灯光状态控制 |

## 2. 接口清单（= 需求软件接口变量，G1/G4 绑定锚点）

> SW-IF 未产出：输出缺失变量清单，tentative 规范名供 SW-IF 回填核对。

**输入（2）**：

| 端口名（需求原文） | 类型 | tentative 规范名（mbd-naming） | 需求锚点 | 提供方 | 说明 |
|--------------------|------|--------------------------------|----------|--------|------|
| `PowerOn` | boolean | `LightCtrl Flg PowerOn_Req` | REQ-F-0002-01 | can_gw | 开机请求 |
| `DriveMode` | uint8 | `LightCtrl Enm DriveMode_Sel` | REQ-F-0002-02 | can_gw | 驾驶模式 |

**输出（1）**：

| 端口名（需求原文） | 类型 | tentative 规范名（mbd-naming） | 需求锚点 | 提供方 | 说明 |
|--------------------|------|--------------------------------|----------|--------|------|
| `SwitchState` | uint8 | `LightCtrl Enm SwitchState_Main` | REQ-F-0002-03 |  | 灯光开关状态 |

## 3. 检查结果
"""


def run(*args):
    return subprocess.run([sys.executable, str(SCRIPT), *args],
                          capture_output=True, text=True, encoding="utf-8")


def _slices_for(mid):
    tree = {s: f"project/x/{mid}-{s}.md" for s in
            ("plan", "model", "codegen", "wrapper", "integration", "verification")}
    return [{"id": f"{mid}:{t}", "module_id": mid, "type": t,
             "derived_from": ["x"], "asset_tree": tree}
            for t in ("mbd_model", "c_wrapper", "integration", "verification")]


class GenRteSignalMapTest(unittest.TestCase):
    def setUp(self):
        import tempfile
        self._td = tempfile.TemporaryDirectory()
        self.tmp = Path(self._td.name)
        self.arch = self.tmp / "arch_modules.json"
        self.arch.write_text(json.dumps({
            "spec_id": "2026-888", "arch_file": "x.md",
            "implementation": {"mode": "hybrid"},
            "modules": [
                {"module_id": "MOD-001", "module_name": "can_gw", "mode": "c"},
                {"module_id": "MOD-002", "module_name": "light_ctrl", "mode": "mbd"},
            ],
            "slices": _slices_for("MOD-002"),
        }, ensure_ascii=False), encoding="utf-8")
        self.mbd_dir = self.tmp / "mbd"
        self.mbd_dir.mkdir()
        self.doc = self.mbd_dir / "MOD-002-arch-light-fsm.md"
        self._write_doc(_DOC)
        self.out = self.tmp / "rte-signal-map.json"
        self.ov = self.tmp / "overrides.json"

    def tearDown(self):
        self._td.cleanup()

    def _write_doc(self, text: str):
        self.doc.write_text(textwrap.dedent(text).strip() + "\n", encoding="utf-8")

    def _gen(self):
        r = run("--arch-modules", str(self.arch), "--mbd-arch-dir", str(self.mbd_dir),
                "--out", str(self.out), "--spec-id", "2026-888",
                "--overrides", str(self.ov))
        return r, (json.loads(self.out.read_text(encoding="utf-8"))
                   if self.out.is_file() else None)

    def test_ports_materialized_with_direction_and_name(self):
        r, d = self._gen()
        self.assertEqual(r.returncode, 0, r.stderr)
        mod = d["modules"][0]
        self.assertEqual(mod["module_name"], "light_ctrl")
        got = {(s["direction"], s["rte_name"]) for s in mod["signals"]}
        self.assertEqual(got, {
            ("IN", "LightCtrl_Flg_PowerOn_Req"),
            ("IN", "LightCtrl_Enm_DriveMode_Sel"),
            ("OUT", "LightCtrl_Enm_SwitchState_Main"),
        })

    def test_producer_authoritative_from_arch_doc(self):
        r, d = self._gen()
        self.assertEqual(r.returncode, 0, r.stderr)
        sigs = {s["interface_id"]: s for s in d["modules"][0]["signals"]}
        self.assertEqual(sigs["MOD-002:IN:PowerOn"]["producer"], "MOD-001")  # can_gw → MOD-001
        self.assertEqual(sigs["MOD-002:OUT:SwitchState"]["producer"], "MOD-002")
        self.assertEqual(sigs["MOD-002:IN:PowerOn"]["consumers"], ["MOD-002"])

    def test_ctype_and_anchor_traced(self):
        r, d = self._gen()
        sigs = {s["rte_name"]: s for s in d["modules"][0]["signals"]}
        st = sigs["LightCtrl_Enm_SwitchState_Main"]
        self.assertEqual(st["ctype"], "uint8_t")
        self.assertTrue(any("REQ-F-0002-03" in x for x in st["derived_from"]))
        self.assertTrue(any("MOD-002-arch-light-fsm.md" in x for x in st["derived_from"]))

    def test_hw_provider_yields_hw_producer(self):
        """硬件直采端口：provider=HW → producer=HW（不伪称本模块生产，也不要求解析为模块）。"""
        self._write_doc(_DOC.replace("| REQ-F-0002-01 | can_gw | 开机请求 |",
                                     "| REQ-F-0002-01 | HW | 开机请求 |"))
        r, d = self._gen()
        self.assertEqual(r.returncode, 0, r.stderr)
        sigs = {s["interface_id"]: s for s in d["modules"][0]["signals"]}
        self.assertEqual(sigs["MOD-002:IN:PowerOn"]["producer"], "HW")
        # 仍为跨模块的端口保持解析为模块 ID
        self.assertEqual(sigs["MOD-002:IN:DriveMode"]["producer"], "MOD-001")

    def test_missing_arch_doc_fails_closed(self):
        self.doc.unlink()
        r, _ = self._gen()
        self.assertEqual(r.returncode, 2)
        self.assertIn("缺 MBD 架构文档", r.stderr)

    def test_input_port_without_provider_fails_closed(self):
        self._write_doc(_DOC.replace(
            "| `DriveMode` | uint8 | `LightCtrl Enm DriveMode_Sel` | REQ-F-0002-02 | can_gw | 驾驶模式 |",
            "| `DriveMode` | uint8 | `LightCtrl Enm DriveMode_Sel` | REQ-F-0002-02 |  | 驾驶模式 |"))
        r, _ = self._gen()
        self.assertEqual(r.returncode, 2)
        self.assertIn("缺「提供方」", r.stderr)

    def test_port_without_type_fails_closed(self):
        self._write_doc(_DOC.replace("| `PowerOn` | boolean |", "| `PowerOn` |  |"))
        r, _ = self._gen()
        self.assertEqual(r.returncode, 2)
        self.assertIn("缺类型", r.stderr)

    def test_port_without_tentative_name_fails_closed(self):
        self._write_doc(_DOC.replace(
            "| `PowerOn` | boolean | `LightCtrl Flg PowerOn_Req` |",
            "| `PowerOn` | boolean |  |"))
        r, _ = self._gen()
        self.assertEqual(r.returncode, 2)
        self.assertIn("缺 tentative 规范名", r.stderr)

    def test_override_rewrites_name_and_adds_signal(self):
        self.ov.write_text(json.dumps({"modules": {"MOD-002": {"period_ms": 10, "signals": [
            {"interface_id": "MOD-002:OUT:SwitchState",
             "rte_name": "LightCtrl_Enm_SwitchStateRenamed"},
            {"interface_id": "MOD-002:IN:CallReq", "rte_name": "LightCtrl_Flg_CallReq",
             "ctype": "boolean", "direction": "IN", "producer": "MOD-001",
             "consumers": ["MOD-002"], "add": True}]}}}), encoding="utf-8")
        r, d = self._gen()
        self.assertEqual(r.returncode, 0, r.stderr)
        mod = d["modules"][0]
        self.assertEqual(mod["period_ms"], 10)
        names = {s["rte_name"] for s in mod["signals"]}
        self.assertEqual(names, {"LightCtrl_Flg_PowerOn_Req", "LightCtrl_Enm_DriveMode_Sel",
                                 "LightCtrl_Enm_SwitchStateRenamed", "LightCtrl_Flg_CallReq"})

    def test_period_default_emits_warning_and_source(self):
        """无任务书 → period 回落默认 5 且显式 WARN + period_source=default（可审计，不再静默）。

        历史缺陷：任务书未产出时生成映射表，周期被静默固化为默认值，产物外观正常、下游契约错值。
        """
        r, d = self._gen()
        self.assertEqual(r.returncode, 0, r.stderr)
        mod = d["modules"][0]
        self.assertEqual(mod["period_ms"], 5)
        self.assertEqual(mod["period_source"], "default")
        self.assertIn("WARN", r.stderr)
        self.assertIn("回落默认 5ms", r.stderr)

    def test_period_from_taskbook_recorded(self):
        """任务书就位 → period 取任务书值且 period_source=taskbook，无 WARN。"""
        tb = self.tmp / "mbddev"
        tb.mkdir()
        (tb / "MOD-002-light-ctrl.md").write_text(
            "---\nmodule_id: MOD-002\nperiod_ms: 10\n---\n", encoding="utf-8")
        r = run("--arch-modules", str(self.arch), "--mbd-arch-dir", str(self.mbd_dir),
                "--out", str(self.out), "--spec-id", "2026-888",
                "--overrides", str(self.ov), "--plan-dir", str(tb))
        self.assertEqual(r.returncode, 0, r.stderr)
        mod = json.loads(self.out.read_text(encoding="utf-8"))["modules"][0]
        self.assertEqual(mod["period_ms"], 10)
        self.assertEqual(mod["period_source"], "taskbook")
        self.assertNotIn("WARN", r.stderr)

    def test_corrupt_overrides_fails_closed(self):
        self.ov.write_text("{ not json", encoding="utf-8")
        r, _ = self._gen()
        # 失败路径诊断插桩（用户 2026-09-14 批准，经 9f 转达；**无 UF 载体**）。
        # 只把 stderr / returncode 带进断言消息，**不改任何断言语义**。
        #
        # 背景：本用例曾在**全量跑**中出现过一次失败，而**单跑 30/30 通过**。已排除的假设：
        #   ① 并发写仓内 project/config/rte-signal-map.json —— setUp 全 tmp 路径、
        #      _gen() 只传 tmp 路径，本用例**从不读仓内 config**；
        #   ② 超时 —— run() 是裸 subprocess.run(capture_output=True)，**无 timeout**；
        #   ③ 并行争用 —— 仓内无 xdist / addopts 配置（串行执行）。
        # 机制假设（高置信，但**未捕获现场**，故不写成结论）：
        #   本用例用 subprocess 调用**仓库里的** gen_rte_signal_map.py（见本文件顶部 SCRIPT），
        #   被测行为取决于该文件的**工作区副本** ⇒ 另一会话正在编辑该脚本的瞬间，
        #   子进程行为会瞬时改变。此机制与「只在全量跑出现、单跑不复现」吻合，
        #   且与「与本用例无关」的直觉相反——**它其实是相关的**。
        # 余下候选（同样非结论）：Windows 下新写 tmp 文件被 AV/索引瞬时占用、
        #   全量负载下子进程启动抖动。
        msg = f"rc={r.returncode} stderr={r.stderr!r}"
        self.assertEqual(r.returncode, 2, msg)
        self.assertIn("损坏", r.stderr, msg)

    # ---------------- UF-20260914-008：§2 第 1 列非标识符时的主键回退 ----------------
    #
    # 背景：§2 第 1 列是**文档列**（「端口名（需求原文）」），却被当作 interface_id 令牌。
    # 裁定/实测新增的端口**本无需求原文名**，文档会诚实地写 `—（…）`——若直接取用，非标识符
    # 就成了主键，且与 overrides 失配后造出同名重复信号（2026-09-14 实发）。

    _FALLBACK_DOC = _DOC.replace("| `DriveMode` | uint8 |", "| —（裁定新增 · Q2） | uint8 |")

    def test_non_identifier_first_column_falls_back_to_spec_name(self):
        """T1：第 1 列非标识符 ⇒ 回退用第 3 列规范名派生主键 + id_fallback 标记 +
        WARN 给出**可直接抄用**的完整主键。"""
        self._write_doc(self._FALLBACK_DOC)
        r, d = self._gen()
        self.assertEqual(r.returncode, 0, r.stderr)
        sigs = {s["rte_name"]: s for s in d["modules"][0]["signals"]}
        dm = sigs["LightCtrl_Enm_DriveMode_Sel"]
        self.assertEqual(dm["interface_id"], "MOD-002:IN:LightCtrl_Enm_DriveMode_Sel")
        self.assertIs(dm["id_fallback"], True)
        self.assertEqual(d["id_fallback_count"], 1)
        # WARN 必须含派生后的主键（否则 overrides 无从对齐）
        self.assertIn("非标识符", r.stderr)
        self.assertIn("MOD-002:IN:LightCtrl_Enm_DriveMode_Sel", r.stderr)

    def test_identifier_first_column_keeps_key_and_emits_no_fallback(self):
        """T2：全部第 1 列皆标识符 ⇒ 主键**逐字取该列**、无 id_fallback 键、计数 0、无 WARN。

        这条钉的是「**不得回改既有行主键**」：它们已进契约与 overrides，一改即全链 key 迁移。
        （混合形态「旧行短名 / 新行全规范名」看起来像不一致，而"不一致"的第一反应就是
        "统一一下"——本用例与 id_fallback 标记就是拦这一下的闸。）"""
        r, d = self._gen()
        self.assertEqual(r.returncode, 0, r.stderr)
        mod = d["modules"][0]
        self.assertEqual({s["interface_id"] for s in mod["signals"]},
                         {"MOD-002:IN:PowerOn", "MOD-002:IN:DriveMode",
                          "MOD-002:OUT:SwitchState"})
        self.assertFalse([s for s in mod["signals"] if "id_fallback" in s])
        self.assertEqual(d["id_fallback_count"], 0)
        self.assertNotIn("非标识符", r.stderr)

    def test_duplicate_rte_name_rejected(self):
        """T3：只查 interface_id 时，「同一符号两条声明」会**静默过检**并一路进契约与 RTE 头。

        本用例复现真实成因：override 里 `add` 一条与架构件已有行**同名**的信号
        （主键不同 ⇒ 旧的 interface_id 查重看不见）。"""
        self.ov.write_text(json.dumps({"modules": {"MOD-002": {"signals": [
            {"interface_id": "MOD-002:IN:CallReq", "rte_name": "LightCtrl_Flg_PowerOn_Req",
             "ctype": "boolean", "direction": "IN", "producer": "MOD-001",
             "consumers": ["MOD-002"], "add": True}]}}}), encoding="utf-8")
        r, _ = self._gen()
        self.assertEqual(r.returncode, 2)
        self.assertIn("rte_name 重复", r.stderr)

    def test_override_keyed_by_fallback_id_matches(self):
        """T4：回退后的主键**就是** overrides 该用的键——键对则就地改写，不产生第二条。"""
        self._write_doc(self._FALLBACK_DOC)
        self.ov.write_text(json.dumps({"modules": {"MOD-002": {"signals": [
            {"interface_id": "MOD-002:IN:LightCtrl_Enm_DriveMode_Sel",
             "model_port": "LightCtrl_Enm_DriveMode_Sel"}]}}}), encoding="utf-8")
        r, d = self._gen()
        self.assertEqual(r.returncode, 0, r.stderr)
        sigs = d["modules"][0]["signals"]
        names = [s["rte_name"] for s in sigs]
        self.assertEqual(len(names), len(set(names)))                 # 无重复
        dm = [s for s in sigs if s["rte_name"] == "LightCtrl_Enm_DriveMode_Sel"]
        self.assertEqual(len(dm), 1)
        self.assertEqual(dm[0]["model_port"], "LightCtrl_Enm_DriveMode_Sel")

    def test_pure_c_arch_yields_empty_map(self):
        pure = self.tmp / "pure.json"
        pure.write_text(json.dumps({
            "spec_id": "2026-888", "arch_file": "x.md",
            "implementation": {"mode": "c"},
            "modules": [{"module_id": "MOD-001", "module_name": "can_gw", "mode": "c"}],
        }, ensure_ascii=False), encoding="utf-8")
        r = run("--arch-modules", str(pure), "--mbd-arch-dir", str(self.mbd_dir),
                "--out", str(self.out), "--spec-id", "2026-888", "--overrides", str(self.ov))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(self.out.read_text(encoding="utf-8"))["modules"], [])


if __name__ == "__main__":
    unittest.main()
