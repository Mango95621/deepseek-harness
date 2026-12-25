"""config_completeness.py — PRD 流水线配置完备性门禁（UF-20260921-001）

缺陷背景
--------
config.base.yaml 只声明了 36 个叶子键，而代码实际读取 60 个。缺口键从未落盘，
运行时静默走 `config.get(k, DEFAULT)` 的隐式 fallback，无告警；项目参数缺口要等到
流水线末端（Step 9 Review / Step 10 sign-off）才以 escalated 形式暴露，被误判为
「需人工裁决」。同类缺陷已复发 4 次：F-9（model 标定）/ S2-5（OI 责任人）/ 封面
project_meta / N-8（agent 悬空引用）。

本模块提供三件事
----------------
1. `collect_code_keys(scripts_dir)`  — AST 扫描，提取「代码读取的配置键」集合
2. `build_report(base, effective)`   — 与生效配置求差集 + auto 策略分类
3. `check_agent_paths(scripts_dir)`  — agent 文件路径存在性（N-8 对症）

设计要点
--------
- **作用域感知**：父路径映射按函数作用域构建。跨函数同名局部变量（如 `product_type`
  在一处是配置字符串、另一处是数据 dict）不会串味 —— 这是纯正则/全局映射方案
  最主要的误报来源。
- **白名单兜底**：只认「配置变量」的读取（`cfg` / `config` / `_cfg` 及其派生的父字典
  变量），不认数据字典。
- **只读**：本模块不写任何文件；落盘由调用方（pipeline.py config-completeness）决定。

零硬编码：本模块不含任何产品形态 / 项目标识 / 领域专有值。
"""
from __future__ import annotations

import ast
import re
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple

# ── 配置变量根名（读取的起点）────────────────────────────────────────────
CONFIG_ROOTS: Set[str] = {"cfg", "config", "_cfg"}

# ── 被读取的「配置键」必须落在这两类之一 ────────────────────────────────
#   ① 带点的嵌套键（几乎不可能是数据字典字段）
#   ② 顶层键且不在「数据字段高频名」黑名单中
DATA_FIELD_NAMES: Set[str] = {
    "title", "name", "value", "count", "entries", "params", "mode", "type",
    "id", "status", "file", "section", "sentence", "reason", "source", "desc",
    "path", "text", "index", "level", "label", "kind", "action", "result",
    "items", "data", "key", "content", "body", "line", "size", "unit",
}

# ── agent 路径常量（N-8：悬空引用在 Step 0.5 就要报，而不是 Step 6d）────
AGENT_PATH_RE = re.compile(r"""["'](@pkg/prompts/[\w.\-]+\.md)["']""")

# ── 派生键：由 yxspec.json / 约定探测注入，**不应**出现在 config.base.yaml 中 ──
#   权威定义在 config_gen.DERIVED_KEYS；此处保留字面量兜底（避免循环 import）。
#   ⚠ UF-20260921-002：`product_type` / `form_factor` 已**移出派生集**（迁入
#     config.base.yaml 显式声明 + 项目覆盖层）。若仍列在此，门禁会把它们当成
#     「已派生」而**漏报**缺失 —— 直接导致空 product_type 静默选错锚点模板。
DERIVED_KEY_PATHS: Set[str] = {
    "spec_id",         # ← yxspec.json: spec_id（产物命名 prd-{spec_id}.md）
    "anchor_overlay",  # ← 约定探测 anchor-overlay-{project_id}.yaml
}

# ── 项目 override 专属键：由项目知识层提供，基线**有意不声明** ──────────
#   见 config.base.yaml 尾部「来源 = PROJECT OVERRIDE 段」。
#   ⚠ 仅保留「含后端名称、与 base 头部契约『不得出现后端名称』冲突」的键。
#   `extract.max_lines_per_batch` / `extract.concurrency` 是纯数值，已于
#   2026-09-21 移入 config.base.yaml（缺省 1500 / 7），**不在此豁免**。
OVERRIDE_ONLY_KEYS: Set[str] = {
    "extract.model",
    "extract.model_overrides",
}


def derived_key_paths() -> Set[str]:
    """取派生键集合 = config_gen.DERIVED_KEYS ∪ 本模块字面量。

    取**并集**而非二选一：config_gen 只登记 gen-config 会主动发射的派生键
    （product_type / form_factor / anchor_overlay），而 `spec_id` 由产物命名
    链路消费、同样不属基线，需由本模块补齐。
    """
    out = set(DERIVED_KEY_PATHS)
    try:
        import config_gen  # noqa: PLC0415 - 延迟导入避免循环依赖

        for path in getattr(config_gen, "DERIVED_KEYS", ()):
            out.add(".".join(str(p) for p in path))
    except Exception:
        pass
    return out

# ── @meta auto= 标注解析 ────────────────────────────────────────────────
#   写入形式（行内注释）：
#       customer_name: ""          # @meta auto=required
#       extract:
#         model: ""                # @meta auto=warn
META_RE = re.compile(r"#\s*@meta\s+(?P<kv>[^\n]*)$")
KEY_RE = re.compile(r"^(?P<indent>\s*)(?P<key>[A-Za-z_][\w\-]*)\s*:")

# auto 策略取值（与 UF-20260921-001 §6.2 一致）
POLICY_REQUIRED = "required"   # 无合理默认（外部事实）→ 缺失即阻断
POLICY_FILL = "fill"           # 有合理默认 → 静默补
POLICY_WARN = "warn"           # 有默认但换环境须重标定 → 补 + 告警
POLICY_POLICY = "policy"       # 策略开关 → 补 + 记录
POLICY_DERIVED = "derived"     # 从 yxspec.json / 约定派生 → 不由本门禁处置
VALID_POLICIES = {POLICY_REQUIRED, POLICY_FILL, POLICY_WARN,
                  POLICY_POLICY, POLICY_DERIVED}


# ============================================================================
# 1. AST 扫描：代码读取的配置键
# ============================================================================
def _read_path(call: ast.Call, parent_map: Dict[str, str]) -> Optional[str]:
    """解析一次读取调用的完整键路径，支持内联链。

        config.get("f0", {}).get("enum_row_exclude_files")  → f0.enum_row_exclude_files
        cfg.get("extract", {}).get("concurrency", 4)        → extract.concurrency

    Python 的 `.get()` 链在 AST 里表现为「接收者是另一个 Call」，所以必须递归解析
    接收者，否则只能拿到链头（`f0`），丢掉叶子键名。
    """
    fn = call.func
    if not (isinstance(fn, ast.Attribute) and fn.attr in ("get", "setdefault", "pop")
            and call.args and isinstance(call.args[0], ast.Constant)
            and isinstance(call.args[0].value, str)):
        return None
    key = call.args[0].value
    recv = _unwrap_receiver(fn.value)
    if isinstance(recv, ast.Name):
        if recv.id in CONFIG_ROOTS:
            return key
        base = parent_map.get(recv.id)
        return f"{base}.{key}" if base else None
    if isinstance(recv, ast.Call):                     # 内联链
        base = _read_path(recv, parent_map)
        return f"{base}.{key}" if base else None
    return None


def _unwrap_receiver(expr: ast.expr) -> ast.expr:
    """把接收者表达式规约到可解析形态，穿透 `or` / 三元包装。

    本仓库高频写法 `(config.get("f0", {}) or {}).get("x")` 里，接收者是 BoolOp
    而非 Call —— 不做穿透就会丢掉叶子键名（只能拿到链头 `f0`）。
    """
    if isinstance(expr, ast.BoolOp):
        for v in expr.values:
            r = _unwrap_receiver(v)
            if not isinstance(r, (ast.Dict, ast.Constant)):
                return r
        return expr
    if isinstance(expr, ast.IfExp):
        r = _unwrap_receiver(expr.body)
        return r if not isinstance(r, ast.Dict) else _unwrap_receiver(expr.orelse)
    return expr


def _scan_scope(body: Iterable[ast.stmt], parent_map: Dict[str, str],
                keys: Set[str],
                defaults: Optional[Dict[str, List[Any]]] = None) -> None:
    """扫描单个作用域的语句体，收集配置键读取（及可选的 fallback 默认值）。

    不进入嵌套函数体 —— 由 `_scan_tree` 统一按函数逐个下沉，避免跨函数作用域串味
    （典型误报：`product_type` 在一处是配置字符串、另一处是数据 dict）。
    """
    for node in body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        for sub in ast.walk(node):
            if not isinstance(sub, ast.Call):
                continue
            path = _read_path(sub, parent_map)
            if not path:
                continue
            keys.add(path)
            if defaults is not None and len(sub.args) >= 2:
                defaults.setdefault(path, []).append(display_default(sub.args[1]))


def _scan_tree(tree: ast.AST) -> Tuple[Set[str], Dict[str, List[Any]]]:
    """扫描单个模块：先建模块级父路径映射，再逐个函数用其独立映射解析。

    每个函数的映射以**模块级映射**为起点（函数可访问模块级配置变量），但不继承
    其它函数的局部映射 —— 这正是早前版本误报 `product_type.*` 的根因。
    """
    keys: Set[str] = set()
    defaults: Dict[str, List[Any]] = {}

    module_body = getattr(tree, "body", [])
    module_map: Dict[str, str] = {}
    _assign_scan(module_body, module_map)
    _scan_scope(module_body, module_map, keys, defaults)

    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            local = dict(module_map)
            _assign_scan(node.body, local)
            _scan_scope(node.body, local, keys, defaults)
    return keys, defaults


def _resolve_base(expr: ast.expr, parent_map: Dict[str, str]) -> Optional[str]:
    """从赋值右侧表达式中解析出 config 父路径。

    必须穿透三种高频包装写法，否则会漏键：
        `X = config.get("sign_off", {}) or {}`          → BoolOp
        `X = config.get("f0", {}) if c else {}`         → IfExp
        `X = config.get("merge", {})`                   → 直接 Call

    返回 None 表示该表达式与配置无关。
    """
    if isinstance(expr, ast.BoolOp):                       # `or {}` / `and {}`
        for v in expr.values:
            r = _resolve_base(v, parent_map)
            if r:
                return r
        return None
    if isinstance(expr, ast.IfExp):
        return _resolve_base(expr.body, parent_map) or _resolve_base(expr.orelse, parent_map)
    if isinstance(expr, ast.Call):
        fn = expr.func
        if not (isinstance(fn, ast.Attribute) and fn.attr in ("get", "setdefault")
                and isinstance(fn.value, ast.Name)
                and expr.args and isinstance(expr.args[0], ast.Constant)
                and isinstance(expr.args[0].value, str)):
            return None
        recv, key = fn.value.id, expr.args[0].value
        if recv in CONFIG_ROOTS:
            return key
        b = parent_map.get(recv)
        return f"{b}.{key}" if b else None
    return None


def _assign_scan(body: Iterable[ast.stmt], parent_map: Dict[str, str]) -> None:
    """在给定语句列表内传播「变量 → config 父路径」（不进入子函数）。"""
    for node in body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        for sub in ast.walk(node):
            if not isinstance(sub, ast.Assign):
                continue
            new_base = _resolve_base(sub.value, parent_map)
            if new_base is None:
                continue
            for t in sub.targets:
                if isinstance(t, ast.Name):
                    parent_map[t.id] = new_base


def collect_code_keys(scripts_dir: Path, extra_skip: Optional[Set[str]] = None
                      ) -> Tuple[Set[str], Dict[str, List[str]]]:
    """AST 扫描脚本目录，提取「代码读取的配置键」集合。

    Returns:
        (keys, origins)
        keys    — 归一化后的键路径集合（含顶层键与 dotted 嵌套键）
        origins — {key: ["file:line", ...]}，供报告定位
    """
    skip = set(DATA_FIELD_NAMES) | set(extra_skip or set())
    keys: Set[str] = set()
    origins: Dict[str, List[str]] = {}

    for py in sorted(Path(scripts_dir).glob("*.py")):
        if py.name == Path(__file__).name:
            continue  # 自身含大量示例字面量，跳过
        try:
            tree = ast.parse(py.read_text(encoding="utf-8", errors="replace"))
        except SyntaxError:
            continue

        raw, _ = _scan_tree(tree)
        for k in raw:
            if k.startswith("_"):
                continue                      # config.py 注入的内部键
            if "." not in k and k in skip:
                continue                      # 数据字段高频名，判为误报
            if len(k) < 2:
                continue                      # 单字符键必为循环变量/临时名
            keys.add(k)
            origins.setdefault(k, []).append(f"{py.name}")
    return keys, origins


def display_default(node: ast.expr) -> Any:
    """把默认值表达式渲染成可写进 YAML 的 Python 值。

    - 字面量 → literal_eval 的真实值（`False` / `"str"` / `[]` / `{}` / `0.7`）
    - 常量名 → 保留符号原样（如 `DEFAULT_SOURCE_CATALOG`），由调用方人工解析，
      避免把未求值的常量误当成字符串写进配置
    - 其它表达式 → `"<expr:...>"` 占位，强制人工确认
    """
    try:
        return ast.literal_eval(node)
    except Exception:
        if isinstance(node, ast.Name):
            return f"<const:{node.id}>"
        return f"<expr:{ast.unparse(node)[:48]}>"


def collect_code_defaults(scripts_dir: Path) -> Dict[str, List[Any]]:
    """提取每个配置键在代码中的 fallback 默认值（可多个，取并集供比对）。

    这是「补基线」防错的命门：写进 config.base.yaml 的默认值**必须等于**代码现行
    fallback，否则补基线会静默改变所有项目的行为（UF-20260921-001 §5.2 实测出
    4 处此类冲突，含 1 处类型冲突 `source_aliases: [] vs {}`）。
    """
    out: Dict[str, List[Any]] = {}
    for py in sorted(Path(scripts_dir).glob("*.py")):
        if py.name == Path(__file__).name:
            continue
        try:
            tree = ast.parse(py.read_text(encoding="utf-8", errors="replace"))
        except SyntaxError:
            continue
        _, defaults = _scan_tree(tree)
        for k, vals in defaults.items():
            if k.startswith("_"):
                continue
            out.setdefault(k, []).extend(vals)
    return out


# ============================================================================
# 2. @meta auto= 策略解析
# ============================================================================
def parse_meta_policies(base_text: str) -> Dict[str, str]:
    """从 config.base.yaml 原始文本解析 `# @meta auto=<policy>` 标注。

    按缩进栈还原嵌套路径：`extract:` → `  model: ""  # @meta auto=warn`
    得 `extract.model -> warn`。
    """
    out: Dict[str, str] = {}
    stack: List[Tuple[int, str]] = []  # [(indent, key)]
    for line in base_text.splitlines():
        km = KEY_RE.match(line)
        if km:
            indent, key = len(km.group("indent")), km.group("key")
            while stack and stack[-1][0] >= indent:
                stack.pop()
            stack.append((indent, key))
            path = ".".join(k for _, k in stack)
            mm = META_RE.search(line)
            if mm:
                policy = ""
                for tok in mm.group("kv").split():
                    if tok.startswith("auto="):
                        policy = tok.split("=", 1)[1].strip()
                if policy in VALID_POLICIES:
                    out[path] = policy
            continue
        # 独立的 @meta 行（独占一行，作用于下一个键）—— 暂不支持，保持简单
    return out


# ============================================================================
# 3. 差集与分类
# ============================================================================
def _has_key(config_keys: Set[str], k: str) -> bool:
    """键 k 是否已被声明。

    双向判定：
      - 直接命中；
      - k 是某个已声明键的父前缀（声明了 `extract.concurrency` ⇒ `extract` 存在）；
      - 某个已声明键是 k 的子键（声明了 `domain_filter.exclude` ⇒ 运行时
        `config.get("domain_filter", {})` 能取到该字典，故 `domain_filter` 存在）。
    """
    if k in config_keys:
        return True
    if any(x.startswith(k + ".") for x in config_keys):
        return True
    return any(k.startswith(x + ".") for x in config_keys)


def _is_blank(val: Any) -> bool:
    """判定「空值」：None / 空串 / 纯空白串 / 空 list / 空 dict。"""
    if val is None or val is _ABSENT:
        return True
    if isinstance(val, str):
        return not val.strip()
    if isinstance(val, (list, dict)):
        return len(val) == 0
    return False


def build_report(code_keys: Set[str], effective_keys: Set[str],
                 origins: Optional[Dict[str, List[str]]] = None,
                 policies: Optional[Dict[str, str]] = None,
                 exempt: Optional[Set[str]] = None,
                 effective_doc: Optional[Dict[str, Any]] = None,
                 base_keys: Optional[Set[str]] = None,
                 ) -> Dict[str, Any]:
    """生成完备性报告。

    Args:
        code_keys      — collect_code_keys() 的产物
        effective_keys — 生效配置的叶子键集合
        origins        — 键 → 来源文件（用于报告定位）
        policies       — 键 → auto 策略（parse_meta_policies() 的产物）
        exempt         — 豁免键（派生键 + 项目 override 专属键）；传 None 时
                         自动装配 `derived_key_paths() | OVERRIDE_ONLY_KEYS`
        effective_doc  — 生效配置的**原始文档**（非叶子键集）。提供后启用
                         `required` 键的「存在但为空」判定 —— 否则 `--apply`
                         落盘 `customer_name: ""` 就会让门禁假绿（键在、值为空、
                         封面照样残留 [CUSTOMER-PENDING]）。

    Returns:
        {missing: {key: {policy, sources, reason}}, by_policy, declared_count,
         code_read_count, missing_count, exempt_count}
    """
    origins = origins or {}
    policies = policies or {}
    if exempt is None:
        exempt = derived_key_paths() | OVERRIDE_ONLY_KEYS
    missing: Dict[str, Dict[str, Any]] = {}
    for k in sorted(code_keys):
        if k in exempt:
            continue
        if _has_key(effective_keys, k):
            continue
        missing[k] = {
            "policy": policies.get(k, ""),
            "sources": sorted(set(origins.get(k, []))),
            "reason": "undeclared",
        }

    # required 键的「存在但为空」判定 —— 防 --apply 落盘空串后门禁假绿。
    # 语义：auto=required 表示「必须有真实外部事实」，`customer_name: ""` 不满足。
    if effective_doc is not None:
        for k, pol in policies.items():
            if pol != POLICY_REQUIRED or k in missing or k in exempt:
                continue
            if _is_blank(_dig_path(effective_doc, k)):
                missing[k] = {
                    "policy": POLICY_REQUIRED,
                    "sources": sorted(set(origins.get(k, []))),
                    "reason": "empty_value",
                }

    by_policy: Dict[str, List[str]] = {}
    for k, info in missing.items():
        by_policy.setdefault(info["policy"] or "(未标注)", []).append(k)

    # ── 三档分流：把「需人决策」从噪音里捞出来 ──────────────────────────
    # 背景：配置整份缺失时，若把「基线本就会自动补的键」也当待决项报出，会得到
    # 90 条噪音淹没 3 条真信号（UF-20260921-001 实战复现）。正确的 Step 0.5 顺序是
    # **先 gen-config --write 生成，再查真正缺口**；本分流让门禁自身就能说清这件事。
    #
    #   needs_decision — 人必须提供真值（auto=required 且为空/缺）
    #   auto_fillable  — 基线已声明，跑 `gen-config --write` 即自动补齐，无需人决
    #   undeclared     — 既不在生效配置、也不在基线 → 真缺陷（基线漏声明）
    bk = base_keys or set()
    for k, info in missing.items():
        info["in_base"] = bool(
            k in bk or any(x.startswith(k + ".") for x in bk)
            or any(k.startswith(x + ".") for x in bk))
    needs_decision = sorted(k for k, i in missing.items()
                            if i["policy"] == POLICY_REQUIRED)
    auto_fillable = sorted(k for k, i in missing.items()
                           if i["policy"] != POLICY_REQUIRED and i["in_base"])
    undeclared = sorted(k for k, i in missing.items() if not i["in_base"])

    return {
        "declared_count": len(effective_keys),
        "code_read_count": len(code_keys),
        "missing_count": len(missing),
        "exempt_count": len(exempt),
        "needs_decision": needs_decision,
        "auto_fillable": auto_fillable,
        "undeclared": undeclared,
        "missing": missing,
        "by_policy": {p: sorted(v) for p, v in sorted(by_policy.items())},
    }


# ============================================================================
# 3b. framework_defaults_check：base.yaml ↔ config.py setdefault 一致性
# ============================================================================
def _py_constants(tree: ast.AST) -> Dict[str, Any]:
    """提取模块级常量赋值（`NAME = "literal"`），用于解析 `<const:NAME>` 占位。"""
    out: Dict[str, Any] = {}
    for node in getattr(tree, "body", []):
        if isinstance(node, ast.Assign) and isinstance(node.value, ast.Constant):
            for t in node.targets:
                if isinstance(t, ast.Name):
                    out[t.id] = node.value.value
    return out


def check_framework_defaults(scripts_dir: Path, base_path: Path) -> List[Dict[str, Any]]:
    """断言 `config.py` 的 setdefault 默认值 ↔ `config.base.yaml` 一致。

    治本文件头部承诺但从未实现的 `framework_defaults_check`（UF-20260921-001）。
    两处默认值一旦漂移，同一键在「显式基线」与「兜底安全网」下取值不同，
    运行时按哪条路径加载就得到不同结果 —— 这正是 F-9 的成因形态。

    豁免：派生键 / 项目 override 专属键（基线有意不声明）。

    Returns: [{"key", "base", "code", "kind"}]，空列表 = 一致。
    """
    import yaml

    base_text = Path(base_path).read_text(encoding="utf-8")
    base = yaml.safe_load(base_text) or {}
    py = Path(scripts_dir) / "config.py"
    if not py.is_file():
        return [{"key": "<config.py>", "base": "", "code": "",
                 "kind": "file_missing"}]
    tree = ast.parse(py.read_text(encoding="utf-8", errors="replace"))
    consts = _py_constants(tree)
    _, defaults = _scan_tree(tree)

    exempt = derived_key_paths() | OVERRIDE_ONLY_KEYS
    bad: List[Dict[str, Any]] = []
    for key, vals in sorted(defaults.items()):
        if key in exempt or any(key.startswith(e + ".") for e in exempt):
            continue
        base_val = _dig_path(base, key)
        if base_val is _ABSENT:
            bad.append({"key": key, "base": "<未声明>",
                        "code": " / ".join(sorted({repr(v) for v in vals})),
                        "kind": "missing_in_base"})
            continue
        # 逐一比对：代码侧同一键可能有多处默认（setdefault 常量 + 防御性 cfg.get(key, "") 再读）。
        # 有效默认是 setdefault 落的常量；其后 `cfg.get(key, "")` 的空串属 setdefault 之后
        # 不可达的防御再读 —— 取「任一候选等于基线」语义，全部候选不等才报冲突
        # （原「首个不等即 break 报」会把防御性空串误报成 value_mismatch）。
        resolved_all = [_resolve_const(v, consts) for v in vals]
        if any(r == base_val for r in resolved_all):
            continue
        # 容器引导语句：`cfg.setdefault("extract", {})` 只是建空字典占位，
        # 真正的默认值由后续 `extract.setdefault(k, v)` 逐键给出 —— 不能当值比对。
        if any(r == {} for r in resolved_all) and isinstance(base_val, dict):
            continue
        # 类型等价但字面不同（0.7 vs 0.70）不算冲突
        if any(isinstance(r, (int, float)) and isinstance(base_val, (int, float))
               and float(r) == float(base_val) for r in resolved_all):
            continue
        bad.append({"key": key, "base": repr(base_val),
                    "code": " / ".join(sorted({repr(r) for r in resolved_all})),
                    "kind": "value_mismatch"})
    return bad


def _resolve_const(val: Any, consts: Dict[str, Any]) -> Any:
    """把 `<const:NAME>` 占位替换为 config.py 中的常量真值（非占位则原样返回）。"""
    if isinstance(val, str) and val.startswith("<const:") and val.endswith(">"):
        return consts.get(val[len("<const:"):-1], val)
    return val


_ABSENT = object()


def _dig_path(doc: Any, dotted: str) -> Any:
    """按点分路径取值；不存在返回 `_ABSENT`（区别于值为 None）。"""
    cur = doc
    for part in dotted.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return _ABSENT
        cur = cur[part]
    return cur


# ============================================================================
# 4. agent 文件路径存在性（N-8）
# ============================================================================
def check_agent_paths(scripts_dir: Path, root: Path) -> List[Dict[str, str]]:
    """扫描脚本中的 agent 路径字面量，校验文件是否存在。

    N-8：包内 @pkg/prompts/ 角色文件引用须实际存在（域判定角色已内联
    于生成 prompt，见 worker_prompt.JUDGE_ROLE）—— 悬空引用在 Step 0.5 就报。

    Returns: [{"path": ..., "defined_in": ...}] —— 仅缺失项，空列表 = 全通过。
    """
    bad: List[Dict[str, str]] = []
    seen: Set[str] = set()
    for py in sorted(Path(scripts_dir).glob("*.py")):
        if py.name == Path(__file__).name:
            continue
        text = py.read_text(encoding="utf-8", errors="replace")
        for m in AGENT_PATH_RE.finditer(text):
            rel = m.group(1)
            if rel in seen:
                continue
            seen.add(rel)
            _p = (Path(__file__).resolve().parent.parent / rel[len("@pkg/"):]) \
                if rel.startswith("@pkg/") else (Path(root) / rel)
            if not _p.is_file():
                bad.append({"path": rel, "defined_in": py.name})
    return bad


def format_report(report: Dict[str, Any], agent_missing: Optional[List[Dict]] = None,
                  framework_mismatch: Optional[List[Dict]] = None) -> str:
    """人读报告（供 CLI 打印）。"""
    L: List[str] = []
    need = report.get("needs_decision") or []
    auto = report.get("auto_fillable") or []
    undecl = report.get("undeclared") or []

    L.append("=" * 72)
    L.append("PRD 配置完备性门禁（UF-20260921-001）")
    L.append("=" * 72)
    L.append(f"  生效配置声明键 : {report['declared_count']}")
    L.append(f"  代码读取键     : {report['code_read_count']}")
    L.append("")
    L.append(f"  ┌─ 需人决策（外部事实，禁止自动填）: {len(need)}")
    L.append(f"  ├─ 自动可补（基线已声明，--write 即补齐）: {len(auto)}")
    L.append(f"  └─ 真未声明（基线漏声明，属缺陷）: {len(undecl)}")

    if need:
        L.append("")
        L.append("  ── ★ 需人决策（Step 0.5 一次性呈现，勿逐项追问）")
        for k in need:
            info = report["missing"][k]
            src = ",".join(info["sources"][:3]) or "—"
            L.append(f"     [{info.get('reason', '?')}] {k:<32} <- {src}")
    if undecl:
        L.append("")
        L.append("  ── 真未声明（基线漏声明 → 补 config.base.yaml）")
        for k in undecl:
            src = ",".join(report["missing"][k]["sources"][:3]) or "—"
            L.append(f"     {k:<44} <- {src}")
    if auto:
        L.append("")
        L.append("  ── 自动可补（无需人决；跑 gen-config --write 即落盘）")
        for k in auto[:12]:
            L.append(f"     {k}")
        if len(auto) > 12:
            L.append(f"     ... 其余 {len(auto) - 12} 项（--json 查看全量）")
        if report["declared_count"] == 0:
            L.append("")
            L.append("  ⚠ 生效配置整份缺失：请先 `gen-config --write` 生成，")
            L.append("    再重跑本门禁 —— 届时只剩「需人决策」项。")
    if agent_missing:
        L.append("")
        L.append(f"  ── agent 路径悬空（{len(agent_missing)}）")
        for a in agent_missing:
            L.append(f"     {a['path']}  <- {a['defined_in']}")
    if framework_mismatch:
        L.append("")
        L.append(f"  ── framework_defaults_check 不一致（{len(framework_mismatch)}）")
        L.append("     （config.base.yaml ↔ config.py setdefault 漂移）")
        for b in framework_mismatch:
            L.append(f"     [{b['kind']}] {b['key']}")
            L.append(f"        base={b['base']}")
            L.append(f"        code={b['code']}")
    return "\n".join(L)


# ============================================================================
# 5. 独立 CLI（供人工排查；正式门禁走 pipeline.py config-completeness）
# ============================================================================
def _load_leaves(path: Path) -> Set[str]:
    import yaml

    def leaves(obj: Any, prefix: Tuple[str, ...] = ()) -> Set[str]:
        out: Set[str] = set()
        if isinstance(obj, dict):
            for k, v in obj.items():
                # 只对**非空 dict** 下钻；list（含非空）整体视作叶子终端。
                # 反例（本模块早期 bug）：把非空 list 当下钻容器 → leaves(list)
                # 返回空集 → supplement.bases / f0.enum_row_exclude_files 等所有
                # list 型键被误判为「未声明」，门禁虚报。
                if isinstance(v, dict) and v:
                    out |= leaves(v, prefix + (str(k),))
                else:
                    out.add(".".join(prefix + (str(k),)))
        return out

    return leaves(yaml.safe_load(path.read_text(encoding="utf-8")) or {})


def _load_leaves_obj(obj: Any) -> Set[str]:
    out: Set[str] = set()

    def rec(o: Any, prefix: Tuple[str, ...] = ()) -> None:
        if isinstance(o, dict):
            for k, v in o.items():
                if isinstance(v, dict) and v:
                    rec(v, prefix + (str(k),))
                else:
                    out.add(".".join(prefix + (str(k),)))

    rec(obj or {})
    return out


def load_effective_doc(config_path: Path) -> Dict[str, Any]:
    """读取生效配置（prd-pipeline-config.yaml）的完整文档；不存在返回 {}。"""
    p = Path(config_path)
    if not p.exists():
        return {}
    import yaml

    return yaml.safe_load(p.read_text(encoding="utf-8")) or {}


def collect_effective_keys(config_path: Path) -> Set[str]:
    """读取生效配置的叶子键集合（等价 `_load_leaves_obj(load_effective_doc(...))`）。"""
    return _load_leaves_obj(load_effective_doc(config_path))


def main(argv: Optional[List[str]] = None) -> int:
    """返回码：0=完备 / 1=有未声明键 / 2=有 required 类未声明（阻断）。"""
    import argparse
    import json

    ap = argparse.ArgumentParser(
        description="PRD 配置完备性检查（UF-20260921-001）")
    ap.add_argument("--scripts", default=str(Path(__file__).parent),
                    help="脚本目录（默认本文件所在目录）")
    ap.add_argument("--config", default="project/inputs/clarify/prd/prd-pipeline-config.yaml",
                    help="生效配置文件")
    ap.add_argument("--base", default=str(Path(__file__).parent / "config.base.yaml"),
                    help="框架基线（读 @meta auto= 标注）")
    ap.add_argument("--root", default=".", help="项目根（校验 agent 路径用）")
    ap.add_argument("--json", action="store_true", help="输出 JSON")
    ap.add_argument("--diff", action="store_true", help="仅打印差集（默认即此行为）")
    args = ap.parse_args(argv)

    scripts_dir = Path(args.scripts)
    base_path = Path(args.base)
    policies = (parse_meta_policies(base_path.read_text(encoding="utf-8"))
                if base_path.exists() else {})

    code_keys, origins = collect_code_keys(scripts_dir)
    eff_doc = load_effective_doc(Path(args.config))
    eff_keys = _load_leaves_obj(eff_doc)
    base_keys = collect_effective_keys(base_path) if base_path.exists() else set()
    report = build_report(code_keys, eff_keys, origins, policies,
                          effective_doc=eff_doc, base_keys=base_keys)
    agent_bad = check_agent_paths(scripts_dir, Path(args.root))
    fw_bad = check_framework_defaults(scripts_dir, base_path) if base_path.exists() else []
    report["agent_paths_missing"] = agent_bad
    report["framework_defaults_mismatch"] = fw_bad
    required_missing = report["by_policy"].get(POLICY_REQUIRED, [])

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(format_report(report, agent_bad, fw_bad))
        if required_missing:
            print()
            print(f"  [BLOCK] auto=required 缺失：{required_missing}")

    if required_missing:
        return 2
    return 1 if (report["missing_count"] or agent_bad or fw_bad) else 0


if __name__ == "__main__":
    raise SystemExit(main())
