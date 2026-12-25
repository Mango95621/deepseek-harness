#!/usr/bin/env python3
"""Validate a migrated controller-skill package without third-party dependencies.

The validator checks observable package invariants. It does not prove semantic
equivalence; the source behavior ledger and runtime evidence remain necessary.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
import unicodedata
from pathlib import Path


REQUIRED_CONTRACT_KEYS = (
    "schema", "flow", "roots", "source", "target", "invocation", "authority",
    "dispatch", "phases", "gates", "artifacts", "status",
)
CONTRACT_SCHEMA = "yxspec-flow-contract/v2"
LEGACY_CONTRACT_SCHEMA = "yxspec-flow-contract/v1"
RESOURCE_MANIFEST_SCHEMA = "flow-migration-resource-ownership/v2"
ALLOWED_STATUSES = {"pending", "in_progress", "complete", "done", "verified", "blocked"}
REQUIRED_PHASE_KEYS = (
    "id", "name", "workers", "inputs", "outputs", "gates", "user_decisions",
    "completion_criteria",
)
REQUIRED_DISPATCH_FIELDS = {
    "worker_role", "prompt_path", "prompt_file", "prompt_sha256",
    "workspace_root", "script_dir", "attempt", "run_parameters",
    "output_contract", "retry_fix_context", "rules_inline",
}
# LD-027 third ruling / LD-032: the role prompt is delivered by either shape —
# the spawn-file pair (prompt_file + prompt_sha256, current default) or the
# legacy inline field (prompt_text).  A record carrying the legacy field
# satisfies the spawn-file pair requirement; a record carrying neither fails.
LEGACY_PROMPT_FIELD = "prompt_text"
SPAWN_FILE_FIELDS = frozenset({"prompt_file", "prompt_sha256"})
REQUIRED_EXECUTION_CONTRACT_FIELDS = {"source_path", "sha256", "text"}
REQUIRED_PACKAGE_RESOURCES = (
    "SKILL.md",
    "agents/openai.yaml",
    "references/controller-template.md",
    "references/evidence-templates.md",
    "references/flow-contract.template.json",
    "references/lessons-2026-08.md",
    "references/lessons-2026-09.md",
    "references/locked-decisions.md",
    "references/prd-analysis-example.md",
    "references/resource-ownership.md",
    "references/script-ownership.md",
    "references/standalone-contract.md",
    "references/trace-and-test-checklists.md",
    "assets/resolve_workspace.py",
    "assets/render_prompt.py",
    "scripts/validate-migration-package.py",
    "scripts/hash_baseline.py",
)
ALLOWED_SOURCE_FRONTMATTER_KEYS = {"name", "description", "tools", "model"}
CONTROL_PLANE_KEYS = (
    "preflight",
    "workflow_confirmation",
    "running_session_decision",
)
# These are carrier changes only.  They must never be used to smuggle a
# workflow change into a faithful migration.  Workflow additions are handled
# separately by _validate_control_plane_adaptations and require an explicit
# user-approved record.
APPROVED_CARRIER_ADAPTATIONS = {
    "command-to-user-only-skill",
    "named-agent-to-generic-subagent",
    "remove-frontmatter-discovery",
    "remove-model-frontmatter",
    "remove-tools-frontmatter",
    "package-local-resources",
    "package-relative-resource-resolution",
    "workspace-binding",
    "inject-execution-contract",
    "neutralize-harness-primitives",
    "script-rendered-prompt-dispatch",
}
APPROVED_CONTROL_PLANE_ADAPTATIONS = {
    "add-preflight",
    "add-workflow-confirmation",
    "add-running-session-decision",
}
RESOURCE_OWNERSHIPS = {"flow-local", "shared", "reference-only-unwired"}
RESOURCE_KINDS = {"template", "rule", "sidecar", "resolver", "renderer", "contract"}
CONTROL_PLANE_ALIASES = {
    "preflight": ("preflight", "capability_preflight", "capability-preflight"),
    "workflow_confirmation": (
        "workflow_confirmation", "workflow-confirmation", "confirm", "confirmation",
    ),
    "running_session_decision": (
        "running_session_decision", "running-session-decision", "resume", "resume-decision",
    ),
}
CONTROLLER_PATH_ASSIGNMENT = re.compile(
    r"(?mi)^\s*(?:SKILL_DIR|FRAMEWORK_ROOT|PROMPT_DIR|FLOW_SCRIPT_DIR|"
    r"PROJECT_ROOT|REPO_ROOT|SHARED_SCRIPT_ROOT|CONSTRAINTS|CONSTRAINTS_FILE|"
    r"PACKAGE_ROOT|WORKSPACE_ROOT)\s*="
)
# Project-binding gate (LD-017 compatible addition, 2026-09-02): a migrated
# target must be project-neutral in its control plane.  The token list is NOT
# hardcoded here (the gatekeeper must not become the next hardcoding vector);
# it comes only from the flow contract's optional ``project_binding_tokens``
# field.  Compatibility policy: legacy targets (full-text execution_contract,
# no rules_inline) downgrade violations to a surfaced warning; new records
# hard-fail.
FIXED_SKILL_PATH = re.compile(
    r"(?i)(?:^|[/'\\\s])(?:yxspec[/'\\\\])?(?:\.claude|\.agents)[/'\\]skills[/'\\][^/'\\\s]+"
)
RUNTIME_AUDIT_TOKENS = (
    ".agents/migration-records", ".agents\\migration-records",
    "migration-records/", "migration-records\\",
    "flow-contract.json", "prompt-manifest.json", "scripts-manifest.json",
    "component-map.md", "static-validation.md", "migration-ledger.md",
    "resources-manifest.json", "manual_cleanup_candidates",
    "migration_record_root", "migration_record_dir", "record_root",
    ".agents/agents", ".agents\\agents", ".claude/agents", ".claude\\agents",
    # LD-014 zero-reference: the migrated target must not carry old-world
    # carrier literals at all (.claude is slated for full removal), and
    # downstream not-yet-migrated flows are referenced by capability
    # description, not by old slash-command names.
    ".claude/commands", ".claude\\commands",
    ".claude/scripts", ".claude\\scripts",
    "/yxspec:",
)

# Migrator-authored carrier scripts physically copied into a target package
# but having no source counterpart.  (LD-017 compatibility strategy:
# forward-looking additive -- legacy records never declare these names or the
# "renderer" kind, so every branch below behaves unchanged for them; guarded
# by test_carrier_renderer_* regression tests.)
CARRIER_SCRIPT_NAMES = frozenset({"resolve_workspace.py", "render_prompt.py"})

# LD-014 (zero-reference) applies to the controller control plane.  A
# controller-private prompt under prompts/ carries the faithful source role
# body verbatim (LD-001 model/tools already stripped), and that body may
# legitimately mention the legacy slash-command name that spawned it (e.g.
# "由 /yxspec:init 命令 Step 7 批量 spawn").  Such a literal is source
# documentation, not the controller routing to the old entry, so the
# slash-command token is exempt in prompts/ while still hard-blocked
# everywhere else (notably SKILL.md).  Other audit tokens (audit paths,
# .claude/*, .agents/agents) remain hard-blocked even under prompts/.
# Compatibility strategy (LD-017): this exemption is forward-looking and
# applies only to the new rules_inline governance; old records that still
# carry a legacy execution_contract are unaffected.
PROMPT_SLASH_COMMAND_EXEMPT = "/yxspec:"


def _audit_token_exempt(path: Path, skill_dir: Path, token: str) -> bool:
    """Return True when `token` is an exempted carrier literal at `path`.

    Two exemption classes:

    - ``contracts/**``: LD-015 slices shipped inside the package (node
      self-containment, d0ca6816) are governance originals — their bodies
      quote old-world carrier literals while *describing* the rules, and no
      runtime code path reads them.  Treated like migration-records audit
      material, not control plane.
    - the legacy slash-command literal, only for files whose first
      package-relative segment is ``prompts`` (faithful source role bodies).

    All other tokens stay hard-blocked everywhere, and the slash command
    stays hard-blocked in the controller SKILL.md so the control plane is
    never seen routing to the old entry.
    """
    try:
        rel = path.relative_to(skill_dir)
    except ValueError:
        return False
    if bool(rel.parts) and rel.parts[0] == "contracts":
        return True
    if token != PROMPT_SLASH_COMMAND_EXEMPT:
        return False
    return bool(rel.parts) and rel.parts[0] == "prompts"


# Product-command rendering exemption (LD-017 compatible, 2026-09-03, B-001
# adjudication = 方案 B).  A scripts-manifest/resources-manifest file entry
# that declares ``slash_exempt: true`` carries /yxspec: command literals (and
# the .claude/{commands,scripts,agents} tool-target predicate used to validate
# tooling-layer tooling_targets) as *product output* — text the flow renders
# into user-facing deliverables (recommended_command, §9 NEXT-ACTION, state
# history) — not as controller routing to the old entry.  Only the slash
# family of tokens is eligible for this per-file downgrade; every other audit
# token stays hard-blocked even inside a declared-exempt file, and the control
# plane (SKILL.md / prompts) is never exempt.
SLASH_EXEMPT_TOKENS = frozenset({"/yxspec:", ".claude/commands", ".claude\\commands",
                                 ".claude/skills", ".claude\\skills",
                                 ".claude/agents", ".claude\\agents"})


def _product_command_exempt(path: Path, skill_dir: Path, token: str,
                            slash_exempt_targets: frozenset[Path] | set[Path]) -> bool:
    """Return True when `token` is a product-command literal in a
    manifest-declared slash-exempt file (B-001 adjudication, 方案 B)."""
    if token not in SLASH_EXEMPT_TOKENS:
        return False
    if slash_exempt_targets is None:
        return False
    try:
        return path.resolve() in slash_exempt_targets
    except (OSError, ValueError):
        return False


def _project_binding_exempt(path: Path, skill_dir: Path,
                            byte_identical_targets: frozenset[Path] | set[Path] = frozenset()) -> bool:
    """Return True when a project-binding token at `path` is faithful-source.

    Narrow exemptions, all anchored in manifests rather than name shapes:
    1. top-level ``prompts/*.md`` — the prompt-manifest regime inventories
       these as faithful source bodies; project nouns there are source facts.
       Nested dirs / non-.md files under prompts/ stay blocked.
    2. targets declared ``transformation: byte-identical`` in either the
       scripts-manifest or the resources-manifest — their bodies are the
       source's own data (e.g. partition→audience mapping tables kept as
       faithful sidecars); rewriting them would violate faithful-first.
       Adapted files are control plane and stay blocked.
    """
    try:
        rel = path.relative_to(skill_dir)
    except ValueError:
        return False
    if len(rel.parts) == 2 and rel.parts[0] == "prompts" and rel.suffix.lower() == ".md":
        return True
    return path.resolve() in byte_identical_targets


def _derive_project_binding_tokens(contract: dict) -> list[str]:
    """Collect project-binding tokens from the record itself (LD-017).

    Only the explicit ``project_binding_tokens`` list in the flow contract is
    used.  Path-segment heuristics over ``roots.project_root`` were tried and
    removed: they produced unsatisfiable false positives (parent dir names
    like ``work``/``repo``/``temp`` substring-match mandatory carrier words in
    every compliant target).  The gatekeeper must stay a carrier for nothing.
    """
    explicit = contract.get("project_binding_tokens")
    if not isinstance(explicit, list):
        return []
    seen: set[str] = set()
    out: list[str] = []
    for token in explicit:
        if not isinstance(token, str):
            continue
        normalized = unicodedata.normalize("NFKC", token).strip().lower()
        if len(normalized) >= 2 and normalized not in seen:
            seen.add(normalized)
            out.append(normalized)
    return out
# Hex-run stripper for the project-binding gate (2026-09-03): any run of 8+
# hex characters with non-hex (or string-edge) neighbours is treated as a
# digest literal — sha256 registrations, git full/short shas, concatenated
# or hash-named artifacts — never as project prose.
_HEX_RUN_RE = re.compile(r"(?<![0-9a-fA-F])[0-9a-fA-F]{8,}(?![0-9a-fA-F])")

RUNTIME_MODEL_HINT_PATTERNS = (
    ("named-model", re.compile(
        r"(?i)\b(?:sonnet|opus|haiku|claude-[a-z0-9_.-]+|"
        r"gpt-[a-z0-9_.-]+|o[1-9](?:-[a-z0-9_.-]+)?)\b"
    )),
    ("host-model-field", re.compile(
        r"(?mi)^\s*(?:model|thinking|reasoning_effort)\s*:"
    )),
    ("english-tier", re.compile(
        r"(?i)\b(?:low|medium|high|xhigh|max|ultra)\s+"
        r"(?:reasoning|thinking|capability)\b"
    )),
    ("chinese-tier", re.compile(
        r"(?:建议)?(?:高|中|低)档(?:推理|模型|能力)|能力档位|推理档位"
    )),
    ("other-named-model", re.compile(
        r"(?i)\b(?:gemini|llama|mistral|deepseek|qwen)"
        r"(?:[-\s]+[a-z0-9.]+){0,3}\b"
    )),
)
RUNTIME_TOOL_HINT_PATTERNS = (
    ("host-tools-field", re.compile(
        r"(?mi)^\s*(?:tools|allowed_tools|tool_allowlist|allowed_capabilities|capability_contract)\s*:"
    )),
    ("tool-restriction", re.compile(
        r"(?i)(?:tool(?:s)?\s+(?:allowlist|allow|restriction|permission)|"
        r"(?:仅|只能|只允许|禁止).{0,12}(?:工具|tool)|"
        r"\b(?:use|allow)\s+only\b.{0,40}"
        r"\b(?:read|write|edit|bash|glob|grep|tool)s?\b)"
    )),
)
REQUIRED_RUNTIME_EVIDENCE_FIELDS = {
    "harness", "entrypoint", "timestamp", "result", "evidence_path",
    "source_revision", "target_revision", "fixture_sha256",
}


def _read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def _git_show(path: Path, repository_root: Path, revision: str) -> bytes | None:
    """Read a deleted source file from the recorded Git revision.

    A migration record is allowed to outlive the working-tree copy of a
    legacy command/agent/resource.  Validation must therefore use the frozen
    revision as the baseline when the path no longer exists.  This helper is
    deliberately small and has no effect on the target skill at runtime.
    """
    if not isinstance(revision, str) or not revision.strip():
        return None
    # Records may decorate the revision (e.g. "yxspec-submodule:<sha>+
    # working-tree(...);parent:<sha>").  Extract the first bare 40-hex SHA
    # so `git show` receives a revision it can resolve.
    bare = re.search(r"[0-9a-f]{40}", revision)
    if not bare:
        return None
    revision = bare.group(0)
    try:
        relative = path.resolve().relative_to(repository_root.resolve()).as_posix()
    except ValueError:
        return None
    try:
        result = subprocess.run(
            ["git", "show", f"{revision}:{relative}"],
            cwd=repository_root,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return result.stdout if result.returncode == 0 else None


def _source_bytes(
    path: Path,
    repository_root: Path,
    revision: str | None,
) -> bytes | None:
    if path.is_file():
        try:
            return path.read_bytes()
        except OSError:
            return None
    return _git_show(path, repository_root, revision or "")


def _source_text(
    path: Path,
    repository_root: Path,
    revision: str | None,
) -> str | None:
    value = _source_bytes(path, repository_root, revision)
    if value is None:
        return None
    try:
        return value.decode("utf-8")
    except UnicodeDecodeError:
        return None


def _hash_matches(data: bytes, expected: object) -> bool:
    """Match raw bytes, or the LF-normalized form used by Git text blobs."""
    if not isinstance(expected, str):
        return False
    if hashlib.sha256(data).hexdigest() == expected:
        return True
    try:
        normalized = _normalize_newlines(data.decode("utf-8")).encode("utf-8")
    except UnicodeDecodeError:
        return False
    if hashlib.sha256(normalized).hexdigest() == expected:
        return True
    # Windows working trees may have recorded CRLF while Git stores the same
    # text blob as LF.  Reconstruct that representation for provenance-only
    # source verification after the file has been deleted.
    return hashlib.sha256(normalized.replace(b"\n", b"\r\n")).hexdigest() == expected


def _frontmatter(text: str) -> str | None:
    if not text.startswith("---"):
        return None
    body = text[3:]
    match = re.search(r"\n---\s*(?:\n|$)", body)
    return body[: match.start()] if match else None


def _normalize_newlines(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def _body_after_frontmatter(text: str) -> tuple[str, bool]:
    normalized = _normalize_newlines(text)
    lines = normalized.splitlines(keepends=True)
    if not lines or lines[0].strip() != "---":
        return normalized, False
    for index in range(1, len(lines)):
        if lines[index].strip() == "---":
            body_lines = lines[index + 1:]
            if body_lines and not body_lines[0].strip():
                body_lines = body_lines[1:]
            return "".join(body_lines), True
    return normalized, False


def _frontmatter_keys(text: str) -> set[str]:
    frontmatter = _frontmatter(_normalize_newlines(text))
    if frontmatter is None:
        return set()
    return {
        match.group(1)
        for line in frontmatter.splitlines()
        if (match := re.match(r"^([A-Za-z0-9_.-]+)\s*:", line))
    }


def _has_yaml_bool(frontmatter: str, key: str, expected: str) -> bool:
    return bool(re.search(rf"(?m)^\s*{re.escape(key)}\s*:\s*{re.escape(expected)}\s*$", frontmatter))


def _check(checks: list[dict], name: str, passed: bool, detail: str) -> None:
    checks.append({"name": name, "passed": passed, "detail": detail})


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _resolve_declared_path(value: object, repository_root: Path | None) -> Path | None:
    """Resolve a declared path against the contract repository root.

    LD-017 compatibility (M7, 2026-09-05 audit): records from foreign
    workspaces may carry a repository root that does not exist (or resolve
    to None).  A relative declared path then has no anchor — return None so
    callers emit their structured "source-path"/"manifest_path" FAIL lines
    instead of raising TypeError from this helper.
    """
    if not isinstance(value, str) or not value:
        return None
    path = Path(value)
    if path.is_absolute():
        return path.resolve()
    if repository_root is None:
        return None
    return (repository_root / path).resolve()


def _resolve_closure_values(
    values: object,
    repository_root: Path,
) -> set[Path] | None:
    if not isinstance(values, list) or not values:
        return None
    resolved: list[Path] = []
    for value in values:
        path = _resolve_declared_path(value, repository_root)
        if path is None:
            return None
        resolved.append(path)
    if len(resolved) != len(set(resolved)):
        return None
    return set(resolved)


def _below(path: Path | None, root: Path | None) -> bool:
    return bool(path is not None and root is not None and path.is_relative_to(root))


def _paths_overlap(left: Path, right: Path) -> bool:
    return left == right or left.is_relative_to(right) or right.is_relative_to(left)


def _repository_root(contract: dict | None) -> Path | None:
    roots = contract.get("roots") if isinstance(contract, dict) else None
    value = roots.get("repository") if isinstance(roots, dict) else None
    if not isinstance(value, str) or not Path(value).is_absolute():
        return None
    return Path(value).resolve()


def _expected_record_root(contract: dict | None, skill_dir: Path) -> Path | None:
    """Record root anchors to the git repository that owns TARGET_SKILL_DIR.

    In submodule layouts the target skill lives in the inner repository while
    ``roots.repository`` may name the outer working copy; audit records must
    version with the skill, so resolve the owning repo via git, falling back
    to the declared roots.repository.
    """
    for start in (skill_dir, skill_dir.parent):
        if not start.is_dir():
            continue
        try:
            proc = subprocess.run(
                ["git", "rev-parse", "--show-toplevel"],
                cwd=str(start),
                capture_output=True,
                text=True,
                timeout=10,
            )
        except (OSError, subprocess.SubprocessError):
            continue
        if proc.returncode == 0:
            toplevel = proc.stdout.strip()
            if toplevel:
                return (
                    Path(toplevel) / ".agents" / "migration-records" / skill_dir.name
                ).resolve()
    repository_root = _repository_root(contract)
    if repository_root is None:
        return None
    return (
        repository_root / ".agents" / "migration-records" / skill_dir.name
    ).resolve()


def _validate_migration_skill_package(checks: list[dict]) -> None:
    """迁移器包自检 —— 声明式新架构适配（adapted）。

    原实现要求迁移器自身是一个含 SKILL.md / agents/openai.yaml / references/… 的独立 skill 包
    （REQUIRED_PACKAGE_RESOURCES 逐件存在性）。新架构下迁移器是 stage（step-flow.yaml + step cells +
    策略 cell），包形态与完整性由框架 core/scripts/validate_step_templates.py + render.py 承担；
    且 agents/openai.yaml（宿主显式调用策略 → 引擎 frontmatter disable-model-invocation）与
    assets/resolve_workspace.py（marker 探测 → 单仓基线、宿主 cwd 即仓根）按迁移映射总表删除。
    故停用该存在性循环。兼容策略（LD-017）：仅停用 package.* 一组检查，其余分支行为不变；
    对迁移器包正文的扫描（禁外部迁移文档口径）逐字保留。
    """
    package_root = Path(__file__).resolve().parents[1]
    # for relative in REQUIRED_PACKAGE_RESOURCES:  ← 新架构停用（见 docstring）
    #     path = package_root / relative
    #     _check(checks, f"package.{relative}", path.is_file(), str(path))

    forbidden = (
        "docs/" + "migrations/",
        "docs\\" + "migrations\\",
    )
    hits: list[str] = []
    for path in package_root.rglob("*"):
        if not path.is_file() or "__pycache__" in path.parts:
            continue
        if path.suffix.lower() not in {".md", ".json", ".yaml", ".yml", ".py"}:
            continue
        try:
            text = _read(path).lower()
        except (OSError, UnicodeError) as exc:
            hits.append(f"{path.relative_to(package_root)}:unreadable:{exc}")
            continue
        for token in forbidden:
            if token in text:
                hits.append(f"{path.relative_to(package_root)}:{token}")
    _check(checks, "package.no_external_migration_docs", not hits,
           "hits=" + ",".join(hits[:20]))


def _runtime_evidence_items_ok(value: object) -> bool:
    return bool(value) and isinstance(value, list) and all(
        isinstance(item, dict)
        and REQUIRED_RUNTIME_EVIDENCE_FIELDS.issubset(item)
        and all(
            isinstance(item[field], str) and bool(item[field].strip())
            for field in REQUIRED_RUNTIME_EVIDENCE_FIELDS
        )
        and item["result"] == "passed"
        and bool(re.fullmatch(r"[0-9a-f]{64}", item["fixture_sha256"]))
        for item in value
    )


def _structured_execution_contract_bound(text: str) -> bool:
    block = re.search(
        r"(?ms)^[ \t]*execution_contract\s*:\s*\n"
        r"(?P<body>(?:[ \t]+[^\n]*(?:\n|$)){1,20})",
        text,
    )
    if block is None:
        return False
    body = block.group("body")
    return all(
        re.search(rf"(?m)^[ \t]+{re.escape(field)}\s*:", body)
        for field in REQUIRED_EXECUTION_CONTRACT_FIELDS
    )


def _validate_controller_binding(
    skill_dir: Path,
    contract: dict | None,
    checks: list[dict],
    byte_identical_targets: frozenset[Path] | set[Path] = frozenset(),
    slash_exempt_targets: frozenset[Path] | set[Path] = frozenset(),
) -> None:
    controller = skill_dir / "SKILL.md"
    if not controller.is_file() or not isinstance(contract, dict):
        return
    text, _ = _body_after_frontmatter(_read(controller))
    source = contract.get("source") if isinstance(contract.get("source"), dict) else {}
    phases = contract.get("phases") if isinstance(contract.get("phases"), list) else []

    phase_tokens: list[str] = []
    for phase in phases:
        if not isinstance(phase, dict):
            continue
        candidates = [phase.get("id"), phase.get("name")]
        if not any(isinstance(token, str) and token and token in text for token in candidates):
            phase_tokens.append(str(phase.get("id") or phase.get("name") or "<unnamed>"))
    _check(checks, "controller.phase_bindings", not phase_tokens,
           "missing=" + ",".join(phase_tokens))

    # locked-decisions discipline lives in the migration skill itself; a
    # migrated target controller must NOT reference the migrator's records.
    if skill_dir.name == "yxspec-flow-migration":
        decisions_ref = (
            "locked-decisions.md" in text or "locked-decisions\\" in text
        )
        _check(checks, "controller.locked_decisions_ref", decisions_ref,
               f"locked_decisions_referenced={decisions_ref}")

    source_agents = source.get("agents")
    if isinstance(source_agents, list) and source_agents:
        dispatch = contract.get("dispatch") if isinstance(contract.get("dispatch"), dict) else {}
        rules_inline = dispatch.get("rules_inline")
        execution_contract = dispatch.get("execution_contract")
        new_regime = isinstance(rules_inline, list)
        legacy_regime = isinstance(execution_contract, dict) and not new_regime
        required_fields = (
            (REQUIRED_DISPATCH_FIELDS - {"rules_inline"}) | {"execution_contract"}
        ) if legacy_regime else REQUIRED_DISPATCH_FIELDS
        effective_fields = set(required_fields)
        missing_payload = sorted(field for field in effective_fields if field not in text)
        # LD-027 third ruling / LD-032: a controller body carrying the legacy
        # inline field (prompt_text) satisfies the spawn-file pair requirement;
        # a body carrying neither shape keeps both fields in missing_payload.
        if LEGACY_PROMPT_FIELD in text:
            missing_payload = [f for f in missing_payload if f not in SPAWN_FILE_FIELDS]
        prompt_bound = "prompts/" in text or "prompts\\" in text
        _check(checks, "controller.dispatch_bindings",
               not missing_payload and prompt_bound,
               f"missing={','.join(missing_payload)};prompt_bound={prompt_bound}")
        if new_regime:
            # LD-015: slices are inlined into the controller body; the
            # controller must reference its registered slices and carry no
            # legacy execution_contract block.
            slice_ids = [
                item.get("slice_id") for item in rules_inline
                if isinstance(item, dict) and isinstance(item.get("slice_id"), str)
            ]
            inline_bound = bool(slice_ids) and all(sid in text for sid in slice_ids)
            legacy_block_absent = not _structured_execution_contract_bound(text)
            _check(checks, "controller.execution_contract_binding",
                   inline_bound and legacy_block_absent,
                   f"regime=rules_inline;inline_bound={inline_bound};"
                   f"legacy_block_absent={legacy_block_absent}")
        else:
            execution_shape_ok = (
                isinstance(execution_contract, dict)
                and REQUIRED_EXECUTION_CONTRACT_FIELDS.issubset(execution_contract)
                and isinstance(execution_contract.get("source_path"), str)
                and Path(execution_contract["source_path"]).is_absolute()
                and isinstance(execution_contract.get("text"), str)
                and bool(execution_contract["text"].strip())
                and isinstance(execution_contract.get("sha256"), str)
                and bool(re.fullmatch(r"[0-9a-f]{64}", execution_contract["sha256"]))
            )
            execution_bound = _structured_execution_contract_bound(text)
            _check(checks, "controller.execution_contract_binding",
                   execution_shape_ok and execution_bound,
                   f"shape={execution_shape_ok};bound={execution_bound}")

    source_scripts = source.get("scripts")
    if isinstance(source_scripts, list) and source_scripts:
        script_bound = (
            "scripts/" in text
            or any(
            isinstance(value, str) and Path(value).name in text for value in source_scripts
            )
        )
        _check(checks, "controller.script_binding", script_bound,
               f"source_scripts={len(source_scripts)}")

    path_table_hits = CONTROLLER_PATH_ASSIGNMENT.findall(text)
    fixed_path_hits = FIXED_SKILL_PATH.findall(text)
    _check(
        checks,
        "controller.package_relative_binding",
        not path_table_hits and not fixed_path_hits,
        "path_table=" + str(len(path_table_hits)) + ";fixed_skill_paths=" + str(len(fixed_path_hits)),
    )

    runtime_files = [
        path for path in skill_dir.rglob("*")
        if path.is_file()
        and "__pycache__" not in path.parts
        and "migration-records" not in path.parts
    ]
    hits: list[str] = []
    legacy_hits: list[str] = []
    product_command_hits: list[str] = []
    # LD-014 tokens added after the init C round: records whose flow contract
    # still carries a legacy full-text execution_contract predate the
    # zero-reference rule, so their violations downgrade to a surfaced
    # warning instead of failing the package (Q7=a: C stays untouched).
    legacy_target = isinstance(
        (contract.get("dispatch") or {}).get("execution_contract")
        if isinstance(contract.get("dispatch"), dict) else None,
        dict,
    ) and "rules_inline" not in (contract.get("dispatch") or {})
    legacy_tokens = {".claude/commands", ".claude\\commands",
                     ".claude/scripts", ".claude\\scripts", "/yxspec:"}
    for path in runtime_files:
        try:
            runtime_text = _read(path)
        except (OSError, UnicodeError):
            continue
        runtime_text_lower = runtime_text.lower()
        for token in RUNTIME_AUDIT_TOKENS:
            if token.lower() in runtime_text_lower:
                if _audit_token_exempt(path, skill_dir, token):
                    continue
                entry = f"{path.relative_to(skill_dir)}:{token}"
                if _product_command_exempt(path, skill_dir, token,
                                           slash_exempt_targets):
                    # B-001 adjudication (方案 B, 2026-09-03): this file was
                    # declared slash_exempt in its ownership manifest, so its
                    # slash-family literals are product-command rendering, not
                    # controller routing.  Surfaced as a non-failing warning;
                    # the control plane stays hard-blocked (never exempt).
                    product_command_hits.append(entry)
                elif legacy_target and token in legacy_tokens:
                    legacy_hits.append(entry)
                else:
                    hits.append(entry)
    _check(checks, "controller.no_audit_runtime_dependency", not hits,
           "hits=" + ",".join(hits[:20]))
    _check(checks, "controller.zero_reference_legacy_warning",
           True,
           "legacy-target LD-014 violations (warning only): "
           + ",".join(legacy_hits[:20]) if legacy_hits else "clean")
    _check(checks, "controller.product_command_slash_warning",
           True,
           "manifest-declared slash_exempt product-command literals "
           "(warning only): "
           + ",".join(product_command_hits[:20]) if product_command_hits
           else "clean")

    # Project-binding gate (2026-09-02, LD-017 compatible): tokens are derived
    # from the record (contract.project_binding_tokens + roots.project_root
    # segments), never hardcoded.  prompts/ is faithful source (exempt);
    # control-plane hits hard-fail new records, downgrade to warning on
    # legacy targets (full-text execution_contract, no rules_inline).
    # Project-binding gate (2026-09-02, LD-017 compatible): tokens come ONLY
    # from the explicit contract.project_binding_tokens list (path heuristics
    # removed — they were unsatisfiable against mandatory carrier words).
    # The gate always emits a check line: inactive state is surfaced, never
    # silent (audit trail must distinguish "gate passed" from "gate off").
    # Matching is NFKC-normalized substring over file bodies AND relative
    # paths (a project word entering as a filename is still pollution).
    # prompts/*.md top-level files are faithful source (exempt); control-plane
    # hits hard-fail new records, downgrade to warning on legacy targets.
    binding_tokens = _derive_project_binding_tokens(contract)
    if binding_tokens:
        binding_hits: list[str] = []
        binding_legacy_hits: list[str] = []
        for path in runtime_files:
            try:
                runtime_text = _read(path)
            except (OSError, UnicodeError):
                runtime_text = ""
            rel_name = path.relative_to(skill_dir).as_posix()
            # Strip hex digest literals (sha256 registrations, git full/short
            # shas, hash-named files) before matching: digest bytes are
            # content facts, not project nouns, and tokens like "c25" occur
            # inside arbitrary hex substrings (review 2026-09-03: init
            # slice-hash false positive).  NFKC first so full-width hex
            # literals normalize into the strip window; ASCII look-around
            # boundaries instead of \b because CJK chars are word characters
            # under Unicode \b; length 8+ covers git short-shas and
            # concatenated digests, not just well-formed sha256.
            haystack = unicodedata.normalize("NFKC", runtime_text)
            needle_path = unicodedata.normalize("NFKC", rel_name)
            haystack = _HEX_RUN_RE.sub(" ", haystack).lower()
            needle_path = _HEX_RUN_RE.sub(" ", needle_path).lower()
            for token in binding_tokens:
                if token in haystack or token in needle_path:
                    if _project_binding_exempt(path, skill_dir, byte_identical_targets):
                        continue
                    entry = f"{rel_name}:{token}"
                    if legacy_target:
                        binding_legacy_hits.append(entry)
                    else:
                        binding_hits.append(entry)
        _check(checks, "controller.project_binding", not binding_hits,
               "tokens=" + ",".join(binding_tokens[:8])
               + ";hits=" + ",".join(binding_hits[:20]))
        _check(checks, "controller.project_binding_legacy_warning",
               True,
               "legacy-target project-binding violations (warning only): "
               + ",".join(binding_legacy_hits[:20]) if binding_legacy_hits
               else "clean")
    else:
        _check(checks, "controller.project_binding", True,
               "gate inactive: contract has no project_binding_tokens list")

    model_hint_hits: list[str] = []
    # LD-001 extends to worker prompt bodies: a source model self-description
    # ("模型：sonnet") is harness metadata that leaked into the body, so the
    # neutral check must cover prompts/ too, not just controller + policy.
    policy_files = [controller, skill_dir / "agents" / "openai.yaml"]
    policy_files.extend(sorted((skill_dir / "prompts").glob("*.md")))
    for path in policy_files:
        if not path.is_file():
            continue
        policy_text = (
            _body_after_frontmatter(_read(path))[0]
            if path == controller else _read(path)
        )
        for name, pattern in RUNTIME_MODEL_HINT_PATTERNS:
            if match := pattern.search(policy_text):
                model_hint_hits.append(
                    f"{path.relative_to(skill_dir)}:{name}:{match.group(0)}"
                )
    _check(checks, "controller.harness_model_neutral", not model_hint_hits,
           "hits=" + ",".join(model_hint_hits[:20]))

    tool_hint_hits: list[str] = []
    for path in policy_files:
        if not path.is_file():
            continue
        policy_text = (
            _body_after_frontmatter(_read(path))[0]
            if path == controller else _read(path)
        )
        for name, pattern in RUNTIME_TOOL_HINT_PATTERNS:
            if match := pattern.search(policy_text):
                tool_hint_hits.append(
                    f"{path.relative_to(skill_dir)}:{name}:{match.group(0)}"
                )
    _check(checks, "controller.harness_tools_neutral", not tool_hint_hits,
           "hits=" + ",".join(tool_hint_hits[:20]))


def _validate_audit_markdown(root: Path, checks: list[dict]) -> None:
    required_fragments = {
        "component-map.md": ("Source baseline", "Target skill", "| Source | Target |"),
        "static-validation.md": ("Source baseline", "## Checks", "## Scope boundary",
                                 "## Genericity"),
        "migration-ledger.md": ("| ID | Item | Status | Evidence | Next action |",),
    }
    for name, fragments in required_fragments.items():
        path = root / name
        if not path.is_file():
            continue
        text = _read(path)
        missing = [fragment for fragment in fragments if fragment not in text]
        _check(checks, f"records.{name}.structure", not missing,
               "missing=" + ",".join(missing))


def _rules_inline_ok(rules_inline: object, repository: object, repository_ok: bool) -> bool:
    """LD-015: rules_inline entries must reference real slices under
    ``contracts/slices/`` and match their SHA-256."""
    if not isinstance(rules_inline, list) or not rules_inline:
        return False
    slices_root = (
        (Path(repository).resolve() / ".agents" / "contracts" / "slices").resolve()
        if repository_ok else None
    )
    if slices_root is None or not slices_root.is_dir():
        return False
    seen: set[str] = set()
    for item in rules_inline:
        if not isinstance(item, dict):
            return False
        slice_id = item.get("slice_id")
        sha = item.get("sha256")
        if (
            not isinstance(slice_id, str)
            or not re.fullmatch(r"[a-z0-9-]+", slice_id)
            or slice_id in seen
        ):
            return False
        seen.add(slice_id)
        if not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{64}", sha):
            return False
        slice_path = slices_root / f"{slice_id}.md"
        if not slice_path.is_file():
            return False
        if not _hash_matches(slice_path.read_bytes(), sha):
            return False
    return True


def _legacy_execution_contract_ok(
    execution_contract: dict,
    repository: object,
    repository_ok: bool,
) -> bool:
    """Backward-compatible full-text execution_contract check (pre-dissolution
    records, e.g. the init C round).  When the referenced constitution file
    was deleted by the dissolution (Q10), the structural/hash binding is still
    verified against the recorded sha256; only the on-disk file comparison
    degrades, and the caller surfaces a grandfather warning."""
    source = execution_contract.get("source_path")
    text = execution_contract.get("text")
    sha = execution_contract.get("sha256")
    path = (
        Path(source).resolve()
        if isinstance(source, str) and Path(source).is_absolute()
        else None
    )
    contracts_root = (
        (Path(repository).resolve() / ".agents" / "contracts").resolve()
        if repository_ok else None
    )
    shape_ok = (
        REQUIRED_EXECUTION_CONTRACT_FIELDS.issubset(execution_contract)
        and path is not None
        and contracts_root is not None
        and _below(path, contracts_root)
        and isinstance(text, str)
        and bool(text.strip())
        and isinstance(sha, str)
        and bool(re.fullmatch(r"[0-9a-f]{64}", sha))
        and _hash_matches(text.encode("utf-8"), sha)
    )
    if path is not None and path.is_file():
        try:
            file_text = path.read_bytes().decode("utf-8")
        except (OSError, UnicodeDecodeError):
            return False
        return shape_ok and _normalize_newlines(file_text) == _normalize_newlines(text)
    # Grandfather: file deleted (constitution dissolved).  Structural and
    # self-hash checks above still bind the record; the record survives as
    # historical evidence.
    return shape_ok


def _placeholder_paths(value: object, path: str = "") -> list[str]:
    if isinstance(value, str) and re.search(r"<[^>]+>", value):
        # dispatch.execution_contract.text is verified byte-for-byte against
        # the canonical execution constitution (contract.execution_contract);
        # `<stage>`-style tokens there are source document notation, not
        # unfilled template placeholders (user ruling 2026-08-31, C round).
        if path == "dispatch.execution_contract.text":
            return []
        return [path or "$"]
    if isinstance(value, dict):
        found: list[str] = []
        for key, child in value.items():
            found.extend(_placeholder_paths(child, f"{path}.{key}" if path else str(key)))
        return found
    if isinstance(value, list):
        found = []
        for index, child in enumerate(value):
            found.extend(_placeholder_paths(child, f"{path}[{index}]"))
        return found
    return []


def _adaptation_entries(data: dict) -> tuple[object, str]:
    """Return the structured adaptation list and the field that supplied it."""
    for key in ("approved_adaptations", "carrier_adaptations", "adaptations"):
        if key in data:
            return data.get(key), key
    return None, "approved_adaptations"


def _adaptation_id(value: object) -> str | None:
    if isinstance(value, str):
        return value.strip() or None
    if isinstance(value, dict):
        for key in ("id", "kind", "type", "name"):
            item = value.get(key)
            if isinstance(item, str) and item.strip():
                return item.strip()
    return None


def _adaptation_is_approved(value: object) -> bool:
    if isinstance(value, str):
        return True
    if not isinstance(value, dict):
        return False
    # An object is intentionally stricter than a shorthand string.  Once a
    # workflow behavior is changed, the record must say who approved it and
    # must show a user-visible approval gate.
    return (
        value.get("approved") is True
        and value.get("user_approval_gate") is True
    )


def _validate_adaptations(data: dict, checks: list[dict]) -> set[str]:
    raw, field = _adaptation_entries(data)
    if not isinstance(raw, list):
        _check(checks, "contract.adaptations", False,
               f"{field} must be a list")
        return set()
    ids: set[str] = set()
    errors: list[str] = []
    for index, item in enumerate(raw):
        adaptation = _adaptation_id(item)
        if adaptation is None:
            errors.append(f"[{index}]:missing-id")
            continue
        ids.add(adaptation)
        if adaptation not in APPROVED_CARRIER_ADAPTATIONS | APPROVED_CONTROL_PLANE_ADAPTATIONS:
            errors.append(f"[{index}]:unknown={adaptation}")
        if not _adaptation_is_approved(item):
            # Shorthand is useful for pure carrier adaptations; behavior
            # additions must always use the explicit approved object form.
            if adaptation in APPROVED_CONTROL_PLANE_ADAPTATIONS:
                errors.append(f"[{index}]:user-approval-required")
    _check(checks, "contract.adaptations", not errors,
           f"field={field};errors=" + ",".join(errors[:20]))
    return ids


def _control_plane_value(source: dict, key: str) -> bool | None:
    control_plane = source.get("control_plane")
    if not isinstance(control_plane, dict):
        return None
    for alias in CONTROL_PLANE_ALIASES[key]:
        if alias in control_plane:
            value = control_plane[alias]
            if isinstance(value, bool):
                return value
            if isinstance(value, dict) and isinstance(value.get("present"), bool):
                return value["present"]
            return None
    return None


def _controller_control_plane_hits(text: str) -> dict[str, bool]:
    # These patterns focus on executable control-plane wording.  A bare word
    # in a historical note is not enough to classify a target behavior.
    patterns = {
        "preflight": re.compile(
            r"(?i)(?:\bpreflight\b|能力预检|capability\s+check).{0,80}"
            r"(?:before|先于|prior|state|worker|dispatch|派发|写入)"
        ),
        "workflow_confirmation": re.compile(
            r"(?i)(?:workflow\s+confirmation|用户确认|确认本轮|confirm(?:ation)?).{0,80}"
            r"(?:required|需要|before|先于|继续|run|执行|暂停)"
        ),
        "running_session_decision": re.compile(
            r"(?i)(?:running\s+session|断点|resume|result\s*=\s*running).{0,100}"
            r"(?:continue|继续|new\s+run|新跑|stop|停止|decision|询问|ask)"
        ),
    }
    return {key: bool(pattern.search(text)) for key, pattern in patterns.items()}


def _validate_control_plane(
    controller: Path,
    contract: dict,
    adaptation_ids: set[str],
    checks: list[dict],
) -> None:
    source = contract.get("source") if isinstance(contract.get("source"), dict) else {}
    control_plane = source.get("control_plane")
    shape_ok = isinstance(control_plane, dict) and all(
        isinstance(_control_plane_value(source, key), bool)
        for key in CONTROL_PLANE_KEYS
    )
    _check(checks, "contract.source_control_plane", shape_ok,
           "keys=" + ",".join(CONTROL_PLANE_KEYS))
    if not controller.is_file() or not shape_ok:
        return
    text, _ = _body_after_frontmatter(_read(controller))
    hits = _controller_control_plane_hits(text)
    errors: list[str] = []
    for key in CONTROL_PLANE_KEYS:
        source_present = _control_plane_value(source, key)
        if source_present is False and hits[key]:
            addition = "add-" + key.replace("_", "-")
            if addition not in adaptation_ids:
                errors.append(f"{key}:unapproved-target-addition")
    _check(checks, "controller.control_plane_fidelity", not errors,
           "errors=" + ",".join(errors[:20]))


def _manual_cleanup_ok(value: object) -> tuple[bool, str]:
    if not isinstance(value, list):
        return False, "must be a list"
    errors: list[str] = []
    for index, item in enumerate(value):
        if isinstance(item, str):
            if not item.strip():
                errors.append(f"[{index}]:empty")
            continue
        if not isinstance(item, dict):
            errors.append(f"[{index}]:not-object-or-path")
            continue
        if item.get("automatic") is True or item.get("auto_delete") is True \
                or item.get("delete_now") is True:
            errors.append(f"[{index}]:automatic-delete")
        action = item.get("action")
        if isinstance(action, str) and action.strip().lower() in {
            "delete", "remove", "auto-delete", "automatic-delete",
        }:
            errors.append(f"[{index}]:delete-action")
        path = item.get("path") or item.get("source_path")
        if not isinstance(path, str) or not path.strip():
            errors.append(f"[{index}]:missing-path")
    return not errors, ",".join(errors[:20])


def _validate_contract(path: Path, checks: list[dict]) -> dict | None:
    try:
        data = json.loads(_read(path))
    except (OSError, json.JSONDecodeError) as exc:
        _check(checks, "contract.parse", False, str(exc))
        return None
    if not isinstance(data, dict):
        _check(checks, "contract.object", False,
               f"expected object, got {type(data).__name__}")
        return None
    missing = [key for key in REQUIRED_CONTRACT_KEYS if key not in data]
    _check(checks, "contract.required_keys", not missing, "missing=" + ",".join(missing))
    if missing:
        return data
    schema = data.get("schema")
    _check(checks, "contract.schema", schema == CONTRACT_SCHEMA,
           f"schema={schema};legacy={LEGACY_CONTRACT_SCHEMA} is not accepted")
    if schema == LEGACY_CONTRACT_SCHEMA:
        _check(checks, "contract.legacy_schema_rejected", False,
               "v1 contract is legacy; regenerate as yxspec-flow-contract/v2")
    adaptation_ids = _validate_adaptations(data, checks)
    cleanup_ok, cleanup_detail = _manual_cleanup_ok(
        data.get("manual_cleanup_candidates")
    )
    _check(checks, "contract.manual_cleanup_candidates", cleanup_ok,
           cleanup_detail)
    roots = data.get("roots")
    repository = roots.get("repository") if isinstance(roots, dict) else None
    repository_ok = isinstance(repository, str) and Path(repository).is_absolute()
    _check(checks, "contract.repository_root", repository_ok, str(repository))
    target_skill_root = roots.get("target_skill_root") if isinstance(roots, dict) else None
    _check(checks, "contract.target_skill_root", isinstance(target_skill_root, str) and bool(target_skill_root),
           str(target_skill_root))
    record_root = roots.get("migration_record_root") if isinstance(roots, dict) else None
    record_root_ok = isinstance(record_root, str) and bool(record_root)
    _check(checks, "contract.migration_record_root", record_root_ok,
           str(record_root))
    # Baseline reachability (2026-09-03 init round): a record copied from
    # another working copy leaves the frozen revision unresolvable in this
    # repository — every faithful hash probe would fail downstream with
    # confusing per-file errors.  Surface the root cause directly instead.
    _baseline = (data.get("source") or {}).get("baseline") if isinstance(data.get("source"), dict) else {}
    _baseline_rev = _baseline.get("revision") if isinstance(_baseline, dict) else None
    _repo_dir: Path | None = Path(repository) if repository_ok else None
    _git_repo_ok = False
    _git_reason = "git binary unavailable"
    if _repo_dir is not None:
        if not _repo_dir.is_dir():
            _git_reason = "repository path does not exist"
        else:
            try:
                _git_probe = subprocess.run(
                    ["git", "-C", str(repository), "rev-parse", "--git-dir"],
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    check=False, timeout=10,
                )
                if _git_probe.returncode == 0:
                    _git_repo_ok = True
                else:
                    _git_reason = "repository is not a git work tree"
            except (OSError, subprocess.SubprocessError):
                _git_reason = "git binary unavailable"
    if isinstance(_baseline_rev, str) and _baseline_rev.strip() and _git_repo_ok:
        _is_working_tree_form = "working-tree(" in _baseline_rev
        _bare = re.search(r"[0-9a-f]{40}", _baseline_rev)
        _rev_type = None
        if _bare:
            try:
                _probe = subprocess.run(
                    ["git", "-C", str(repository), "cat-file", "-t", _bare.group(0)],
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    check=False, timeout=10,
                )
                if _probe.returncode == 0:
                    _rev_type = _probe.stdout.decode(errors="replace").strip()
            except (OSError, subprocess.SubprocessError):
                _rev_type = None
        _reachable = _rev_type in ("commit", "tag")
        # A working-tree(...) declaration is accepted only when it embeds a
        # reachable parent commit: pure dirty hashes without an anchor are
        # unfaithful-by-construction and cannot be re-verified anywhere
        # (template documents this contract).
        if _reachable or (_is_working_tree_form and _bare and _reachable):
            _note = ";working-tree-form(parent reachable)" if _is_working_tree_form else ""
            _check(checks, "contract.baseline_revision_reachable", True,
                   f"revision={_bare.group(0)[:12]}…;type={_rev_type}{_note};"
                   f"repository={repository}")
        elif isinstance(roots.get("foreign_baseline_note"), str) and roots["foreign_baseline_note"].strip():
            # LD-030 (2026-09-05 audit): a foreign-workspace baseline that is
            # unreachable from this repository is disclosed via the contract's
            # foreign_baseline_note; the gate downgrades to an explicit warning
            # (honest disclosure, not a silent pass).  Records without the note
            # keep failing as before.
            _check(checks, "contract.baseline_revision_foreign_warning", True,
                   f"revision={_bare.group(0)[:12] + '…' if _bare else _baseline_rev};"
                   f"type=foreign-unreachable;note={roots['foreign_baseline_note'][:80]}")
        else:
            _why = ("working-tree form without reachable parent commit"
                    if _is_working_tree_form and not _bare
                    else "unresolvable")
            _check(checks, "contract.baseline_revision_reachable", False,
                   f"revision={_bare.group(0)[:12] + '…' if _bare else _baseline_rev};"
                   f"type={_why};repository={repository}")
    else:
        if not repository_ok:
            _inactive = "repository unavailable"
        elif not _git_repo_ok:
            _inactive = (_git_reason +
                         " — the authoritative check MUST be re-run inside "
                         "the target repository before declaring STATIC_PORTED")
        else:
            _inactive = "no baseline revision declared"
        _check(checks, "contract.baseline_revision_reachable", True,
               "gate inactive: " + _inactive)
    dispatch = data.get("dispatch")
    payload = dispatch.get("required_payload_fields") if isinstance(dispatch, dict) else None
    payload_set = set(payload) if isinstance(payload, list) and all(isinstance(x, str) for x in payload) else set()
    missing_payload = sorted(REQUIRED_DISPATCH_FIELDS - payload_set)
    # LD-027 third ruling / LD-032: legacy records delivered the role prompt
    # inline via prompt_text; that shape satisfies the spawn-file pair
    # requirement (prompt_file + prompt_sha256).  A record carrying either
    # shape passes; one carrying neither keeps both fields missing and fails.
    if LEGACY_PROMPT_FIELD in payload_set:
        missing_payload = [f for f in missing_payload if f not in SPAWN_FILE_FIELDS]
    # Pre-dissolution records registered the full-text execution_contract
    # field; either spelling satisfies the payload-shape check.
    legacy_field_ok = bool(payload_set & {"rules_inline", "execution_contract"})
    _check(checks, "contract.dispatch_payload",
           (not missing_payload) or (missing_payload == ["rules_inline"] and legacy_field_ok),
           "missing=" + ",".join(missing_payload))
    execution_contract = dispatch.get("execution_contract") if isinstance(dispatch, dict) else None
    source_for_dispatch = data.get("source") if isinstance(data.get("source"), dict) else {}
    entrypoint_value = source_for_dispatch.get("entrypoint")
    entrypoint_path = (
        _resolve_declared_path(entrypoint_value, Path(repository).resolve())
        if repository_ok else None
    )
    _check(
        checks,
        "contract.source_entrypoint",
        entrypoint_path is not None
        and _below(entrypoint_path, Path(repository).resolve()),
        f"entrypoint={entrypoint_path};repository={repository}",
    )
    needs_execution_contract = bool(source_for_dispatch.get("agents"))
    rules_inline = dispatch.get("rules_inline") if isinstance(dispatch, dict) else None
    rules_inline_ok = _rules_inline_ok(rules_inline, repository, repository_ok)
    legacy_execution_contract = isinstance(execution_contract, dict)
    # LD-015: the constitution is dissolved; new records must register
    # rules_inline slices.  Records that still carry a full-text
    # execution_contract (pre-dissolution, e.g. the init C round) stay valid
    # via the legacy branch below — backward compatible, not grandfathered to
    # skip checks.
    if legacy_execution_contract:
        execution_shape_ok = _legacy_execution_contract_ok(
            execution_contract, repository, repository_ok
        )
    elif rules_inline is not None:
        execution_shape_ok = rules_inline_ok
    else:
        execution_shape_ok = not needs_execution_contract
    _check(checks, "contract.execution_contract", execution_shape_ok,
           "rules_inline=[{slice_id,sha256}] slices must exist and hash-match "
           + "contracts/slices/ (legacy full-text execution_contract accepted)")
    if rules_inline is not None and not rules_inline_ok:
        pass  # detail already surfaced by contract.execution_contract
    _check(checks, "contract.rules_inline_slices", rules_inline is None or rules_inline_ok,
           f"rules_inline={rules_inline}")
    target = data.get("target")
    required_target_fields = (
        "controller", "private_prompt_dir", "prompt_manifest",
        "distribution_mode", "flow_local_script_dir", "script_manifest",
        "workspace_resolver", "delivery_closure",
    )
    missing_target = [
        key for key in required_target_fields
        if not isinstance(target, dict) or key not in target
    ]
    if isinstance(target, dict) and not any(
        key in target for key in ("resource_manifest", "resources_manifest")
    ):
        missing_target.append("resource_manifest")
    delivery_closure = target.get("delivery_closure") if isinstance(target, dict) else None
    target_shape_ok = not missing_target and isinstance(delivery_closure, list) and bool(delivery_closure)
    _check(checks, "contract.script_delivery", target_shape_ok,
           "missing=" + ",".join(missing_target))
    _check(checks, "contract.phases", isinstance(data.get("phases"), list) and bool(data["phases"]), "phases present")
    phases = data.get("phases") if isinstance(data.get("phases"), list) else []
    phase_missing = []
    for index, phase in enumerate(phases):
        if not isinstance(phase, dict):
            phase_missing.append(f"phases[{index}]:not-object")
            continue
        missing_phase_keys = [key for key in REQUIRED_PHASE_KEYS if key not in phase]
        if missing_phase_keys:
            phase_missing.append(f"phases[{index}]:{','.join(missing_phase_keys)}")
        # workers.max_concurrency / workers.retry_limit must be filled ints —
        # the template ships them as "<...>" placeholders (source-behavior
        # facts), so an unfilled placeholder or a bare default must fail.
        # A non-object workers value (null/string/list) fails outright: the
        # shape gate cannot be bypassed by degrading the container type.
        workers = phase.get("workers")
        if not isinstance(workers, dict):
            phase_missing.append(f"phases[{index}]:workers:not-object")
        else:
            for int_key in ("max_concurrency", "retry_limit"):
                value = workers.get(int_key)
                if not isinstance(value, int) or isinstance(value, bool):
                    phase_missing.append(
                        f"phases[{index}]:workers.{int_key}:not-int"
                    )
    _check(checks, "contract.phase_shape", not phase_missing, "missing=" + ";".join(phase_missing))
    statuses = data.get("status")
    status_keys = ("STATIC_PORTED", "ENTRY_PORTED", "FLOW_PORTABLE")
    status_values = [statuses.get(key) for key in status_keys] if isinstance(statuses, dict) else []
    status_ok = (isinstance(statuses, dict) and all(isinstance(value, str) and value in ALLOWED_STATUSES for value in status_values))
    _check(checks, "contract.status_values", status_ok, "STATIC_PORTED/ENTRY_PORTED/FLOW_PORTABLE are recognized")
    runtime = statuses.get("runtime_evidence") if isinstance(statuses, dict) else None
    entry_probes = runtime.get("entry_probes") if isinstance(runtime, dict) else None
    multi_e2e = runtime.get("multi_harness_e2e") if isinstance(runtime, dict) else None
    entry_ok = (
        statuses.get("ENTRY_PORTED") != "verified"
        or _runtime_evidence_items_ok(entry_probes)
    )
    multi_e2e_ok = _runtime_evidence_items_ok(multi_e2e)
    if multi_e2e_ok:
        harnesses = {item["harness"] for item in multi_e2e}
        fixtures = {item["fixture_sha256"] for item in multi_e2e}
        multi_e2e_ok = len(harnesses) >= 2 and len(fixtures) == 1
    flow_ok = statuses.get("FLOW_PORTABLE") != "verified" or multi_e2e_ok
    _check(checks, "contract.entry_runtime_evidence", entry_ok,
           "verified requires structured runtime_evidence.entry_probes")
    _check(checks, "contract.flow_runtime_evidence", flow_ok,
           "verified requires structured same-fixture evidence from at least two harnesses")
    artifacts = data.get("artifacts")
    evidence = artifacts.get("evidence") if isinstance(artifacts, dict) else None
    required_evidence = {
        "component-map.md", "flow-contract.json", "prompt-manifest.json",
        "scripts-manifest.json", "resources-manifest.json",
        "static-validation.md", "migration-ledger.md",
    }
    evidence_set = (
        set(evidence)
        if isinstance(evidence, list) and all(isinstance(item, str) for item in evidence)
        else set()
    )
    _check(checks, "contract.audit_evidence", required_evidence.issubset(evidence_set),
           f"actual={sorted(evidence_set)};required={sorted(required_evidence)}")
    placeholders = _placeholder_paths(data)
    _check(checks, "contract.no_placeholders", not placeholders, "placeholders=" + ",".join(placeholders[:20]))
    return data


def _validate_prompt_manifest(
    manifest_path: Path,
    contract: dict | None,
    skill_dir: Path,
    record_root: Path,
    checks: list[dict],
) -> None:
    try:
        manifest = json.loads(_read(manifest_path))
    except (OSError, json.JSONDecodeError) as exc:
        _check(checks, "records.prompt-manifest.json", False, str(exc))
        return
    if not isinstance(manifest, dict):
        _check(checks, "records.prompt_manifest_object", False,
               f"expected object, got {type(manifest).__name__}")
        return

    files = manifest.get("files")
    schema_ok = manifest.get("schema") == "flow-migration-prompt-clone/v1"
    mode_ok = manifest.get("mode") == "faithful"
    source_revision = manifest.get("source_revision")
    shape_ok = isinstance(files, list) and isinstance(source_revision, str) and bool(source_revision.strip())
    _check(checks, "records.prompt_manifest_schema",
           schema_ok and mode_ok and shape_ok,
           f"schema={manifest.get('schema')};mode={manifest.get('mode')};"
           f"source_revision={source_revision};files_type={type(files).__name__}")
    if contract is None or not isinstance(files, list):
        return

    roots = contract.get("roots") if isinstance(contract.get("roots"), dict) else {}
    repository_value = roots.get("repository")
    repository_root = (
        Path(repository_value).resolve()
        if isinstance(repository_value, str) and Path(repository_value).is_absolute()
        else None
    )
    if repository_root is None:
        _check(checks, "records.prompt_repository_root", False,
               f"repository={repository_value}")
        return

    target = contract.get("target") if isinstance(contract.get("target"), dict) else {}
    source = contract.get("source") if isinstance(contract.get("source"), dict) else {}
    baseline = source.get("baseline") if isinstance(source.get("baseline"), dict) else {}
    identity_ok = (
        manifest.get("flow") == contract.get("flow")
        and source_revision == baseline.get("revision")
    )
    _check(checks, "records.prompt_manifest_identity", identity_ok,
           f"flow={manifest.get('flow')};revision={source_revision}")
    declared_controller = _resolve_declared_path(target.get("controller"), repository_root)
    _check(checks, "records.controller_path",
           declared_controller == (skill_dir / "SKILL.md").resolve(),
           f"contract={declared_controller};actual={(skill_dir / 'SKILL.md').resolve()}")
    declared_manifest = _resolve_declared_path(target.get("prompt_manifest"), repository_root)
    _check(checks, "records.prompt_manifest_path",
           declared_manifest == manifest_path.resolve(),
           f"contract={declared_manifest};actual={manifest_path.resolve()}")

    source_agents = source.get("agents")
    source_agent_paths = [
        path for value in source_agents
        if (path := _resolve_declared_path(value, repository_root)) is not None
    ] if isinstance(source_agents, list) else []
    prompt_dir = (skill_dir / "prompts").resolve()
    agent_root = _resolve_declared_path(roots.get("agent_root"), repository_root)
    agent_root_ok = not source_agent_paths or (
        agent_root is not None
        and agent_root != repository_root
        and _below(agent_root, repository_root)
        and all(_below(path, agent_root) for path in source_agent_paths)
    )
    _check(checks, "records.source_agent_root", agent_root_ok,
           f"agent_root={agent_root};agents={len(source_agent_paths)}")
    declared_prompt_dir = _resolve_declared_path(
        target.get("private_prompt_dir"), repository_root,
    )
    prompt_dir_ok = (
        declared_prompt_dir == prompt_dir
        if source_agent_paths else declared_prompt_dir in {None, prompt_dir}
    )
    _check(checks, "records.private_prompt_dir", prompt_dir_ok,
           f"contract={declared_prompt_dir};actual={prompt_dir};agents={len(source_agent_paths)}")

    declared_sources: list[Path] = []
    declared_targets: list[Path] = []
    item_errors: list[str] = []
    fidelity_errors: list[str] = []
    for index, item in enumerate(files):
        prefix = f"files[{index}]"
        if not isinstance(item, dict):
            item_errors.append(f"{prefix}:not-object")
            continue
        source_path = _resolve_declared_path(item.get("source_path"), repository_root)
        target_path = _resolve_declared_path(item.get("target_path"), repository_root)
        if source_path is not None:
            declared_sources.append(source_path)
        if target_path is not None:
            declared_targets.append(target_path)

        hashes = {
            field: item.get(field)
            for field in ("source_sha256", "source_body_sha256", "target_sha256")
        }
        if not all(
            isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value)
            for value in hashes.values()
        ):
            item_errors.append(f"{prefix}:hash-shape")
            continue
        source_bytes = (
            _source_bytes(source_path, repository_root, source_revision)
            if source_path is not None else None
        )
        if source_path is None or not _below(source_path, repository_root) or source_bytes is None:
            item_errors.append(f"{prefix}:source-path")
            continue
        if target_path is None or not target_path.is_file() or not _below(target_path, prompt_dir):
            item_errors.append(f"{prefix}:target-path")
            continue
        if source_path == target_path:
            item_errors.append(f"{prefix}:source-target-alias")
        if not _hash_matches(source_bytes, hashes["source_sha256"]):
            item_errors.append(f"{prefix}:source-hash")
        if not _hash_matches(target_path.read_bytes(), hashes["target_sha256"]):
            item_errors.append(f"{prefix}:target-hash")

        try:
            source_text = source_bytes.decode("utf-8")
        except UnicodeDecodeError:
            item_errors.append(f"{prefix}:source-encoding")
            continue
        source_body, removed_frontmatter = _body_after_frontmatter(source_text)
        target_body = _normalize_newlines(_read(target_path))
        if _normalize_newlines(source_text).startswith("---\n") and not removed_frontmatter:
            item_errors.append(f"{prefix}:unterminated-frontmatter")
        actual_frontmatter_keys = _frontmatter_keys(source_text)
        unknown_frontmatter_keys = actual_frontmatter_keys - ALLOWED_SOURCE_FRONTMATTER_KEYS
        declared_removed_keys = item.get("removed_frontmatter_keys")
        removed_keys_ok = (
            isinstance(declared_removed_keys, list)
            and all(isinstance(key, str) for key in declared_removed_keys)
            and len(declared_removed_keys) == len(set(declared_removed_keys))
            and set(declared_removed_keys) == actual_frontmatter_keys
        )
        if unknown_frontmatter_keys:
            item_errors.append(
                f"{prefix}:unknown-frontmatter-keys="
                + ",".join(sorted(unknown_frontmatter_keys))
            )
        if not removed_keys_ok:
            item_errors.append(f"{prefix}:removed-frontmatter-keys")
        body_hash = hashlib.sha256(source_body.encode("utf-8")).hexdigest()
        expected_transformation = (
            "remove-yaml-frontmatter" if removed_frontmatter else "copy-body"
        )
        if item.get("transformation") != expected_transformation:
            item_errors.append(f"{prefix}:transformation")
        if body_hash != hashes["source_body_sha256"]:
            item_errors.append(f"{prefix}:source-body-hash")
        if not source_body or target_body != source_body:
            # LD-001 body adaptation (e.g. neutralizing a source model
            # self-description line) is allowed when the manifest item
            # declares it explicitly with a reason; an undeclared body
            # mismatch is still a fidelity failure.
            adaptation = item.get("body_adaptation")
            if not (isinstance(adaptation, str) and adaptation.strip()):
                fidelity_errors.append(prefix)

    source_coverage_ok = (
        len(source_agent_paths) == len(set(source_agent_paths))
        and len(declared_sources) == len(set(declared_sources))
        and set(declared_sources) == set(source_agent_paths)
    )
    _check(checks, "records.prompt_source_coverage", source_coverage_ok,
           f"contract={len(source_agent_paths)};manifest={len(declared_sources)}")
    actual_targets = {
        path.resolve() for path in prompt_dir.glob("*.md") if path.is_file()
    } if prompt_dir.is_dir() else set()
    target_coverage_ok = (
        len(declared_targets) == len(set(declared_targets))
        and set(declared_targets) == actual_targets
    )
    no_prompts_reason = manifest.get("no_prompts_reason")
    empty_ok = bool(source_agent_paths) or (
        not files and isinstance(no_prompts_reason, str) and bool(no_prompts_reason.strip())
    )
    _check(checks, "records.prompt_target_coverage",
           target_coverage_ok and empty_ok,
           f"actual={len(actual_targets)};manifest={len(declared_targets)};empty_ok={empty_ok}")
    _check(checks, "records.prompt_items", not item_errors,
           "errors=" + ",".join(item_errors[:30]))
    _check(checks, "records.prompt_body_fidelity", not fidelity_errors,
           "mismatches=" + ",".join(fidelity_errors[:30]))


def _validate_script_manifest(
    manifest_path: Path,
    contract: dict | None,
    skill_dir: Path,
    record_root: Path,
    checks: list[dict],
) -> None:
    try:
        manifest = json.loads(_read(manifest_path))
    except (OSError, json.JSONDecodeError) as exc:
        _check(checks, "records.scripts-manifest.json", False, str(exc))
        return
    if not isinstance(manifest, dict):
        _check(checks, "records.script_manifest_object", False,
               f"expected object, got {type(manifest).__name__}")
        return

    schema_ok = manifest.get("schema") == "flow-migration-script-ownership/v2"
    files = manifest.get("files")
    shape_ok = isinstance(files, list)
    _check(checks, "records.script_manifest_schema", schema_ok and shape_ok,
           f"schema={manifest.get('schema')};files_type={type(files).__name__}")
    if contract is None or not isinstance(files, list):
        return

    roots = contract.get("roots") if isinstance(contract.get("roots"), dict) else {}
    source = contract.get("source") if isinstance(contract.get("source"), dict) else {}
    baseline = source.get("baseline") if isinstance(source.get("baseline"), dict) else {}
    identity_ok = (
        manifest.get("flow") == contract.get("flow")
        and manifest.get("source_revision") == baseline.get("revision")
    )
    _check(checks, "records.script_manifest_identity", identity_ok,
           f"flow={manifest.get('flow')};revision={manifest.get('source_revision')}")
    repository_value = roots.get("repository")
    manifest_repository_value = manifest.get("repository_root")
    repository_absolute = isinstance(repository_value, str) and Path(repository_value).is_absolute()
    manifest_repository_absolute = (
        isinstance(manifest_repository_value, str)
        and Path(manifest_repository_value).is_absolute()
    )
    repository_root = Path(repository_value).resolve() if repository_absolute else None
    manifest_repository = (
        Path(manifest_repository_value).resolve()
        if manifest_repository_absolute else None
    )
    repository_ok = repository_root is not None and manifest_repository == repository_root
    _check(checks, "records.script_repository_root", repository_ok,
           f"manifest={manifest_repository};contract={repository_root}")
    if repository_root is None:
        return

    distribution_mode = manifest.get("distribution_mode")
    target = contract.get("target") if isinstance(contract.get("target"), dict) else {}
    contract_distribution_mode = target.get("distribution_mode")
    distribution_mode_ok = (
        distribution_mode in {"standalone", "workspace-integrated"}
        and distribution_mode == contract_distribution_mode
    )
    _check(checks, "records.distribution_mode", distribution_mode_ok,
           f"manifest={distribution_mode};contract={contract_distribution_mode}")

    flow_local_root = _resolve_declared_path(manifest.get("flow_local_root"), repository_root)
    expected_flow_local_root = (skill_dir / "scripts").resolve()
    flow_local_ok = flow_local_root == expected_flow_local_root
    _check(checks, "records.flow_local_root", flow_local_ok,
           f"actual={flow_local_root};expected={expected_flow_local_root}")

    shared_root = _resolve_declared_path(manifest.get("shared_root"), repository_root)
    contract_shared_root = _resolve_declared_path(roots.get("shared_script_root"), repository_root)
    shared_root_owned = (
        shared_root is None
        or (shared_root != repository_root and _below(shared_root, repository_root))
    )
    _check(checks, "records.shared_root",
           shared_root == contract_shared_root and shared_root_owned,
           f"manifest={shared_root};contract={contract_shared_root};repository_owned={shared_root_owned}")

    declared_manifest = _resolve_declared_path(target.get("script_manifest"), repository_root)
    _check(checks, "records.script_manifest_path", declared_manifest == manifest_path.resolve(),
           f"actual={manifest_path.resolve()};contract={declared_manifest}")
    declared_flow_local = _resolve_declared_path(target.get("flow_local_script_dir"), repository_root)
    _check(checks, "records.contract_flow_local_root", declared_flow_local == expected_flow_local_root,
           f"actual={declared_flow_local};expected={expected_flow_local_root}")

    closure_values = manifest.get("delivery_closure")
    contract_closure_values = target.get("delivery_closure")
    closure = _resolve_closure_values(closure_values, repository_root)
    contract_closure = _resolve_closure_values(contract_closure_values, repository_root)
    required_closure = {skill_dir.resolve()}
    if shared_root is not None:
        required_closure.add(shared_root)
    # Each ownership manifest declares only its own portable unit.  The target
    # contract declares the union of script and non-script resource closures.
    closure_ok = (
        closure == required_closure
        and contract_closure is not None
        and required_closure.issubset(contract_closure)
    )
    _check(checks, "records.delivery_closure", closure_ok,
           f"manifest={sorted(map(str, closure or set()))};"
           f"required={sorted(map(str, required_closure))}")
    audit_disjoint = all(
        not _paths_overlap(path, record_root.resolve())
        for path in (closure or set()) | (contract_closure or set())
    )
    _check(checks, "records.audit_root_excluded", audit_disjoint,
           f"record_root={record_root.resolve()};closure="
           f"{sorted(map(str, (closure or set()) | (contract_closure or set())))}")

    source_scripts = source.get("scripts")
    source_script_paths = [
        path for value in source_scripts
        if (path := _resolve_declared_path(value, repository_root)) is not None
    ] if isinstance(source_scripts, list) else []
    declared_sources: list[Path] = []
    declared_canonicals: list[Path] = []
    ownerships: list[str] = []
    item_errors: list[str] = []

    for index, item in enumerate(files):
        prefix = f"files[{index}]"
        if not isinstance(item, dict):
            item_errors.append(f"{prefix}:not-object")
            continue
        source_path = _resolve_declared_path(item.get("source_path"), repository_root)
        canonical_path = _resolve_declared_path(item.get("canonical_path"), repository_root)
        if source_path is not None:
            declared_sources.append(source_path)
        if canonical_path is not None:
            declared_canonicals.append(canonical_path)
        ownership = item.get("ownership")
        if isinstance(ownership, str):
            ownerships.append(ownership)
        consumers = item.get("consumer_flows")
        consumer_set = {
            value for value in consumers if isinstance(value, str) and value.strip()
        } if isinstance(consumers, list) else set()
        if ownership == "flow-local":
            ownership_ok = len(consumer_set) == 1 and _below(canonical_path, flow_local_root)
        elif ownership == "shared":
            ownership_ok = len(consumer_set) >= 2 and _below(canonical_path, shared_root)
        else:
            ownership_ok = False
        if not ownership_ok:
            item_errors.append(f"{prefix}:ownership")

        source_hash = item.get("source_sha256")
        canonical_hash = item.get("canonical_sha256")
        hash_shape_ok = all(
            isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value)
            for value in (source_hash, canonical_hash)
        )
        if not hash_shape_ok:
            item_errors.append(f"{prefix}:hash-shape")
        else:
            source_bytes = (
                _source_bytes(source_path, repository_root, manifest.get("source_revision"))
                if source_path is not None else None
            )
            if (
                source_path is None
                or not _below(source_path, repository_root)
                or source_bytes is None
                or not _hash_matches(source_bytes, source_hash)
            ):
                item_errors.append(f"{prefix}:source-hash")
            if canonical_path is None or not canonical_path.is_file() \
                    or not _hash_matches(canonical_path.read_bytes(), canonical_hash):
                # EOL-agnostic: manifests may register the Git LF-blob hash or
                # the working-tree raw hash; _hash_matches accepts both (plus
                # the CRLF-rebuilt variant) so a fresh checkout on any platform
                # reproduces the final audit (review 2026-09-03: raw-only
                # comparison made LF checkouts deterministically FAIL).
                item_errors.append(f"{prefix}:canonical-hash")

        transformation = item.get("transformation")
        reason = item.get("reason")
        if transformation == "byte-identical":
            if source_hash != canonical_hash:
                item_errors.append(f"{prefix}:byte-identical-hash")
            # anti-alias guard: byte-identical means "copied from a real
            # source"; a self-referencing entry (source == target) would let
            # any file self-certify into the project-binding faithful
            # exemption (review 2026-09-03, escape hatch F2).
            if source_path is not None and canonical_path is not None \
                    and source_path.resolve() == canonical_path.resolve():
                item_errors.append(f"{prefix}:source-target-alias")
        elif transformation == "adapted":
            if not isinstance(reason, str) or not reason.strip():
                item_errors.append(f"{prefix}:adapted-reason")
        else:
            item_errors.append(f"{prefix}:transformation")

    source_coverage_ok = (
        len(source_script_paths) == len(set(source_script_paths))
        and len(declared_sources) == len(set(declared_sources))
        and set(declared_sources) == set(source_script_paths)
    )
    _check(checks, "records.script_source_coverage", source_coverage_ok,
           f"contract={len(source_script_paths)};manifest={len(declared_sources)}")
    canonical_unique = len(declared_canonicals) == len(set(declared_canonicals))
    _check(checks, "records.script_items", not item_errors and canonical_unique,
           "errors=" + ",".join(item_errors[:30]) + f";canonical_unique={canonical_unique}")

    has_shared = "shared" in ownerships
    mode_ownership_ok = (
        (distribution_mode == "standalone" and not has_shared and shared_root is None)
        or (
            distribution_mode == "workspace-integrated"
            and has_shared
            and shared_root is not None
            and shared_root.is_dir()
        )
    )
    _check(checks, "records.distribution_ownership", mode_ownership_ok,
           f"mode={distribution_mode};has_shared={has_shared};shared_root={shared_root}")

    actual_flow_local_files = {
        path.resolve() for path in expected_flow_local_root.rglob("*")
        if path.is_file()
        and "__pycache__" not in path.parts
        # Migrator-authored carrier assets are required bootstrap helpers, not
        # copied source scripts.  Each has its own dedicated coverage check
        # (target.workspace_resolver / resources-manifest carrier triplet).
        and path.name not in CARRIER_SCRIPT_NAMES
    } if expected_flow_local_root.is_dir() else set()
    declared_flow_local_files = {
        path for path in declared_canonicals if _below(path, flow_local_root)
    }
    _check(checks, "records.flow_local_file_coverage",
           actual_flow_local_files == declared_flow_local_files,
           f"actual={len(actual_flow_local_files)};manifest={len(declared_flow_local_files)}")


def _resource_source_values(source: dict) -> list[str]:
    values: list[str] = []
    for key in ("resources", "configs_and_templates", "templates", "assets"):
        value = source.get(key)
        if not isinstance(value, list):
            continue
        values.extend(item for item in value if isinstance(item, str))
    # Preserve declaration order while rejecting duplicate coverage later.
    return values


def _resource_root_value(roots: object, *names: str) -> object:
    if not isinstance(roots, dict):
        return None
    for name in names:
        if name in roots:
            return roots[name]
    return None


def _validate_resource_manifest(
    manifest_path: Path,
    contract: dict | None,
    skill_dir: Path,
    record_root: Path,
    checks: list[dict],
) -> None:
    try:
        manifest = json.loads(_read(manifest_path))
    except (OSError, json.JSONDecodeError) as exc:
        _check(checks, "records.resources-manifest.json", False, str(exc))
        return
    if not isinstance(manifest, dict):
        _check(checks, "records.resource_manifest_object", False,
               f"expected object, got {type(manifest).__name__}")
        return

    schema_ok = manifest.get("schema") == RESOURCE_MANIFEST_SCHEMA
    files = manifest.get("files", manifest.get("resources"))
    shape_ok = isinstance(files, list)
    _check(checks, "records.resource_manifest_schema", schema_ok and shape_ok,
           f"schema={manifest.get('schema')};files_type={type(files).__name__}")
    if contract is None or not isinstance(files, list):
        return

    roots = contract.get("roots") if isinstance(contract.get("roots"), dict) else {}
    source = contract.get("source") if isinstance(contract.get("source"), dict) else {}
    baseline = source.get("baseline") if isinstance(source.get("baseline"), dict) else {}
    revision = manifest.get("source_revision")
    identity_ok = (
        manifest.get("flow") == contract.get("flow")
        and revision == baseline.get("revision")
    )
    _check(checks, "records.resource_manifest_identity", identity_ok,
           f"flow={manifest.get('flow')};revision={revision}")

    repository_root = _repository_root(contract)
    manifest_repository = _resolve_declared_path(
        manifest.get("repository_root"), repository_root or skill_dir,
    )
    _check(checks, "records.resource_repository_root",
           repository_root is not None and manifest_repository == repository_root,
           f"manifest={manifest_repository};contract={repository_root}")
    if repository_root is None:
        return

    target = contract.get("target") if isinstance(contract.get("target"), dict) else {}
    declared_manifest = _resolve_declared_path(
        target.get("resource_manifest", target.get("resources_manifest")), repository_root,
    )
    _check(checks, "records.resource_manifest_path",
           declared_manifest == manifest_path.resolve(),
           f"actual={manifest_path.resolve()};contract={declared_manifest}")

    resource_roots = manifest.get("resource_roots")
    target_root = _resolve_declared_path(
        _resource_root_value(resource_roots, "target", "target_skill_root"),
        repository_root,
    )
    shared_root = _resolve_declared_path(
        _resource_root_value(resource_roots, "shared", "shared_root"),
        repository_root,
    )
    expected_target_root = skill_dir.resolve()
    target_resource_root = target_root or expected_target_root
    roots_shape_ok = (
        isinstance(resource_roots, dict)
        and target_resource_root == expected_target_root
        and target_resource_root.is_dir()
        and (shared_root is None or _below(shared_root, repository_root))
    )
    _check(checks, "records.resource_roots", roots_shape_ok,
           f"target={target_resource_root};skill={expected_target_root};shared={shared_root}")

    closure_values = manifest.get("delivery_closure")
    target_closure_values = target.get("delivery_closure")
    closure = _resolve_closure_values(closure_values, repository_root)
    target_closure = _resolve_closure_values(target_closure_values, repository_root)
    required_closure = {expected_target_root}
    if shared_root is not None:
        required_closure.add(shared_root)
    closure_ok = (
        closure == required_closure
        and target_closure is not None
        and required_closure.issubset(target_closure)
    )
    _check(checks, "records.resource_delivery_closure", closure_ok,
           f"manifest={sorted(map(str, closure or set()))};"
           f"required={sorted(map(str, required_closure))}")
    audit_disjoint = all(
        not _paths_overlap(path, record_root.resolve())
        for path in (closure or set()) | (target_closure or set())
    )
    _check(checks, "records.resource_audit_root_excluded", audit_disjoint,
           f"record_root={record_root.resolve()}")

    source_values = _resource_source_values(source)
    source_paths = [
        path for value in source_values
        if (path := _resolve_declared_path(value, repository_root)) is not None
    ]
    declared_sources: list[Path] = []
    declared_targets: list[Path] = []
    errors: list[str] = []
    target_paths: set[Path] = set()
    resolver_asset = Path(__file__).resolve().parents[1] / "assets" / "resolve_workspace.py"
    expected_resolver = (skill_dir / "scripts" / "resolve_workspace.py").resolve()
    renderer_asset = Path(__file__).resolve().parents[1] / "assets" / "render_prompt.py"
    expected_renderer = (skill_dir / "scripts" / "render_prompt.py").resolve()
    for index, item in enumerate(files):
        prefix = f"files[{index}]"
        if not isinstance(item, dict):
            errors.append(f"{prefix}:not-object")
            continue
        source_path = _resolve_declared_path(item.get("source_path"), repository_root)
        target_path = _resolve_declared_path(
            item.get("target_path", item.get("canonical_path")), repository_root,
        )
        kind = item.get("kind")
        if kind not in RESOURCE_KINDS:
            errors.append(f"{prefix}:kind")
        carrier_asset = (
            (kind == "resolver"
             and source_path == resolver_asset.resolve()
             and target_path == expected_resolver)
            or (kind == "renderer"
                and source_path == renderer_asset.resolve()
                and target_path == expected_renderer)
        )
        if source_path is not None and not carrier_asset:
            declared_sources.append(source_path)
        if target_path is not None:
            declared_targets.append(target_path)
            target_paths.add(target_path)
            if not any(_below(target_path, root) for root in (closure or set())):
                errors.append(f"{prefix}:target-outside-delivery-closure")
        ownership = item.get("ownership")
        consumers = item.get("consumer_flows")
        consumer_set = {
            value for value in consumers
            if isinstance(value, str) and value.strip()
        } if isinstance(consumers, list) else set()
        if ownership not in RESOURCE_OWNERSHIPS:
            errors.append(f"{prefix}:ownership")
        elif ownership == "flow-local":
            if len(consumer_set) != 1 or target_path is None or not _below(target_path, target_resource_root):
                errors.append(f"{prefix}:flow-local-ownership")
        elif ownership == "shared":
            if len(consumer_set) < 2 or shared_root is None or target_path is None \
                    or not _below(target_path, shared_root):
                errors.append(f"{prefix}:shared-ownership")
        else:  # reference-only-unwired
            if target_path is not None or consumer_set:
                errors.append(f"{prefix}:reference-only-wired")

        source_hash = item.get("source_sha256")
        target_hash = item.get("target_sha256")
        hash_shape_ok = isinstance(source_hash, str) and bool(
            re.fullmatch(r"[0-9a-f]{64}", source_hash)
        )
        if not hash_shape_ok:
            errors.append(f"{prefix}:source-hash-shape")
        source_bytes = (
            _source_bytes(source_path, repository_root, None if carrier_asset else revision)
            if source_path is not None else None
        )
        source_owned = carrier_asset or _below(source_path, repository_root)
        # Q10 grandfather: the dissolved constitution may live only at the
        # frozen revision (the working-tree path can be a post-dissolution
        # stub).  When the working-tree bytes don't match the declared hash
        # and the revision can supply matching bytes, the record still holds.
        if (
            source_bytes is not None
            and source_owned
            and hash_shape_ok
            and not _hash_matches(source_bytes, source_hash)
            and kind == "contract"
            and revision
        ):
            revision_bytes = _git_show(source_path, repository_root, revision)
            if revision_bytes is not None and _hash_matches(revision_bytes, source_hash):
                source_bytes = revision_bytes
        if source_path is None or not source_owned or source_bytes is None:
            errors.append(f"{prefix}:source-path")
        elif hash_shape_ok and not _hash_matches(source_bytes, source_hash):
            errors.append(f"{prefix}:source-hash")
        if ownership == "reference-only-unwired":
            if target_hash not in (None, ""):
                errors.append(f"{prefix}:reference-target-hash")
        else:
            if not isinstance(target_hash, str) or not re.fullmatch(r"[0-9a-f]{64}", target_hash):
                errors.append(f"{prefix}:target-hash-shape")
            elif target_path is not None and target_path.is_file() \
                    and not _hash_matches(target_path.read_bytes(), target_hash):
                # EOL-agnostic, same rationale as the scripts-manifest
                # canonical-hash check above.
                errors.append(f"{prefix}:target-hash")
            elif target_path is not None and not target_path.is_file() \
                    and kind == "contract":
                # Q10 grandfather: the dissolved constitution file is gone;
                # a contract-kind entry whose target no longer exists is
                # historical evidence, not a defect.  Its hash still binds.
                pass
            elif target_path is None or not target_path.is_file():
                errors.append(f"{prefix}:target-hash")
        transformation = item.get("transformation")
        if ownership == "reference-only-unwired":
            if transformation != "reference-only-unwired":
                errors.append(f"{prefix}:reference-transformation")
        elif transformation not in {"byte-identical", "adapted"}:
            errors.append(f"{prefix}:transformation")
        elif transformation == "byte-identical" and source_hash != target_hash:
            errors.append(f"{prefix}:byte-identical-hash")
        elif transformation == "byte-identical" and source_path is not None \
                and target_path is not None \
                and source_path.resolve() == target_path.resolve() \
                and kind not in ("sidecar", "template", "rule"):
            # anti-alias guard, mirrors the scripts-manifest rule (F2) —
            # scoped to executable/script payloads.  A self-contained data
            # sidecar (kind=sidecar/template/rule) legitimately carries its
            # source facts inside the same package path.
            errors.append(f"{prefix}:source-target-alias")
        elif transformation == "adapted" and not isinstance(item.get("reason"), str):
            errors.append(f"{prefix}:adapted-reason")

    source_coverage_ok = (
        len(source_paths) == len(set(source_paths))
        and len(declared_sources) == len(set(declared_sources))
        and set(source_paths) == set(declared_sources)
    )
    _check(checks, "records.resource_source_coverage", source_coverage_ok,
           f"contract={len(source_paths)};manifest={len(declared_sources)}")
    target_unique = len(declared_targets) == len(set(declared_targets))
    _check(checks, "records.resource_items", not errors and target_unique,
           "errors=" + ",".join(errors[:30]) + f";target_unique={target_unique}")
    actual_resource_files: set[Path] = set()
    for directory_name in ("assets", "templates", "rules"):
        directory = expected_target_root / directory_name
        if directory.is_dir():
            actual_resource_files.update(
                path.resolve() for path in directory.rglob("*")
                if path.is_file() and "__pycache__" not in path.parts
            )
    if expected_resolver.is_file():
        actual_resource_files.add(expected_resolver)
    if expected_renderer.is_file():
        actual_resource_files.add(expected_renderer)
    local_target_paths = {
        path for path in target_paths if _below(path, target_resource_root)
    }
    resource_coverage_ok = actual_resource_files == local_target_paths
    _check(checks, "records.resource_target_coverage", resource_coverage_ok,
           f"actual={len(actual_resource_files)};manifest_local={len(local_target_paths)}")


def _manifest_delivery_closure(
    manifest_path: Path,
    repository_root: Path,
) -> set[Path] | None:
    try:
        manifest = json.loads(_read(manifest_path))
    except (OSError, json.JSONDecodeError):
        return None
    values = manifest.get("delivery_closure") if isinstance(manifest, dict) else None
    return _resolve_closure_values(values, repository_root)


def _validate_combined_delivery_closure(
    script_manifest_path: Path,
    resource_manifest_path: Path,
    contract: dict | None,
    record_root: Path,
    checks: list[dict],
) -> None:
    repository_root = _repository_root(contract)
    target = contract.get("target") if isinstance(contract, dict) \
        and isinstance(contract.get("target"), dict) else {}
    if repository_root is None:
        _check(checks, "records.combined_delivery_closure", False,
               "repository root unavailable")
        return

    script_closure = _manifest_delivery_closure(script_manifest_path, repository_root)
    resource_closure = _manifest_delivery_closure(resource_manifest_path, repository_root)
    target_values = target.get("delivery_closure")
    target_closure = _resolve_closure_values(target_values, repository_root)
    union = (
        script_closure | resource_closure
        if script_closure is not None and resource_closure is not None
        else set()
    )
    exact = (
        script_closure is not None
        and resource_closure is not None
        and target_closure is not None
        and target_closure == union
    )
    audit_disjoint = all(
        not _paths_overlap(path, record_root.resolve())
        for path in (target_closure or set()) | union
    )
    _check(
        checks,
        "records.combined_delivery_closure",
        exact and audit_disjoint,
        "target=" + str(sorted(map(str, target_closure or set())))
        + ";manifest_union=" + str(sorted(map(str, union)))
        + f";audit_disjoint={audit_disjoint}",
    )


def _validate_workspace_resolver(
    skill_dir: Path,
    contract: dict | None,
    checks: list[dict],
) -> None:
    target = contract.get("target") if isinstance(contract, dict) \
        and isinstance(contract.get("target"), dict) else {}
    value = target.get("workspace_resolver")
    declared = _resolve_declared_path(value, _repository_root(contract) or skill_dir)
    expected = (skill_dir / "scripts" / "resolve_workspace.py").resolve()
    path_ok = declared == expected and expected.is_file()
    _check(checks, "target.workspace_resolver", path_ok,
           f"declared={declared};expected={expected}")
    if not path_ok:
        return
    try:
        text = _read(expected)
    except (OSError, UnicodeError) as exc:
        _check(checks, "target.workspace_resolver_contract", False, str(exc))
        return
    # The package helper is an executable resolver, not a path cache.  These
    # three markers are intentionally modest: the resolver implementation may
    # choose its own CLI shape while retaining deterministic empty/ambiguous
    # handling and JSON output for the controller.
    contract_markers = (
        "workspace_root", "project", "json",
    )
    missing = [marker for marker in contract_markers if marker not in text]
    _check(checks, "target.workspace_resolver_contract", not missing,
           "missing=" + ",".join(missing))
    resolver_asset = Path(__file__).resolve().parents[1] / "assets" / "resolve_workspace.py"
    identity_ok = (
        resolver_asset.is_file()
        and expected.read_bytes() == resolver_asset.read_bytes()
    )
    _check(
        checks,
        "target.workspace_resolver_identity",
        identity_ok,
        f"target={expected};source_asset={resolver_asset}",
    )
    try:
        probe = subprocess.run(
            [sys.executable, str(expected), "--help"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
        cli_ok = probe.returncode == 0
        cli_detail = f"returncode={probe.returncode}"
    except (OSError, subprocess.SubprocessError) as exc:
        cli_ok = False
        cli_detail = str(exc)
    _check(checks, "target.workspace_resolver_cli", cli_ok, cli_detail)


def validate(args: argparse.Namespace) -> tuple[bool, dict]:
    skill_dir = args.skill_dir.resolve()
    checks: list[dict] = []
    _validate_migration_skill_package(checks)
    skill_md = skill_dir / "SKILL.md"
    _check(checks, "skill.directory", skill_dir.is_dir(), str(skill_dir))
    _check(checks, "skill.SKILL.md", skill_md.is_file(), str(skill_md))

    # CLI paths are resolved relative to the CONTRACT's declared repository
    # root, not the caller's cwd — symlinked checkout layouts (outer repo
    # .claude -> inner yxspec/.agents) made cwd resolution produce false
    # FAILs.  Bootstrap: peek at the contract JSON once to learn
    # roots.repository (no checks emitted), anchor the relative contract
    # path, then run the real contract validation exactly once.
    contract_path = args.contract.resolve() if args.contract else None
    bootstrap_data = None
    if contract_path is not None and contract_path.is_file():
        try:
            bootstrap_data = json.loads(_read(contract_path))
        except (OSError, UnicodeError, json.JSONDecodeError):
            bootstrap_data = None
    repository_root = _repository_root(bootstrap_data)
    if args.contract and repository_root is not None and not args.contract.is_absolute():
        anchored = _resolve_declared_path(str(args.contract), repository_root)
        # Guard: only adopt the anchored path when it actually exists, otherwise
        # a cwd that already contains the repository segment double-prefixes the
        # relative path and the real (cwd-resolved) contract path gets clobbered
        # (contract_data -> None -> repository_root None -> crash downstream).
        if anchored is not None and anchored.is_file():
            contract_path = anchored
    contract_data = _validate_contract(contract_path, checks) if contract_path else None
    repository_root = _repository_root(contract_data)
    if repository_root is not None:
        roots = contract_data.get("roots") if isinstance(contract_data, dict) else {}
        declared_target = _resolve_declared_path(roots.get("target_skill_root"), repository_root)
        _check(checks, "records.target_skill_root",
               declared_target == skill_dir,
               f"contract={declared_target};actual={skill_dir};repository={repository_root}")

    # Pre-load the scripts/resources manifests' byte-identical target set so
    # the project-binding gate can exempt faithful source files (their bodies
    # are source business data; adapted files stay blocked).  Self-referencing
    # entries are exempted only when explicitly enumerated by the user in the
    # contract's ``project_binding_alias_exempt`` list.
    byte_identical_targets: set[Path] = set()
    # Pre-load the manifests' ``slash_exempt`` file set so the audit-token
    # gate can downgrade product-command slash literals (B-001 adjudication,
    # 方案 B).  Only files whose ownership-manifest entry declares
    # ``slash_exempt: true`` are eligible; the control plane is never exempt.
    slash_exempt_targets: set[Path] = set()
    alias_exempt_targets: set[Path] = set()
    if isinstance(contract_data, dict):
        _alias_list = contract_data.get("project_binding_alias_exempt")
        if isinstance(_alias_list, list):
            for value in _alias_list:
                resolved_alias = _resolve_declared_path(value, repository_root)
                if resolved_alias is not None:
                    alias_exempt_targets.add(resolved_alias)
    if args.record_root:
        manifest_dir = (
            args.record_root.resolve()
            if args.record_root.is_absolute() or repository_root is None
            else (repository_root / args.record_root).resolve()
        )
        for manifest_name in ("scripts-manifest.json", "resources-manifest.json"):
            manifest_path = manifest_dir / manifest_name
            if not manifest_path.is_file():
                continue
            try:
                manifest_data = json.loads(_read(manifest_path))
            except (OSError, UnicodeError, json.JSONDecodeError):
                continue
            if not isinstance(manifest_data, dict):
                continue
            for item in manifest_data.get("files") or []:
                if not isinstance(item, dict):
                    continue
                if item.get("slash_exempt") is True:
                    resolved = _resolve_declared_path(
                        item.get("canonical_path", item.get("target_path")),
                        repository_root,
                    )
                    if resolved is not None:
                        slash_exempt_targets.add(resolved)
                if item.get("transformation") == "byte-identical":
                    source_declared = _resolve_declared_path(
                        item.get("source_path"), repository_root)
                    resolved = _resolve_declared_path(
                        item.get("canonical_path", item.get("target_path")),
                        repository_root,
                    )
                    if resolved is None:
                        continue
                    # A self-referencing byte-identical entry (kind
                    # sidecar/template/rule legitimately self-carries its
                    # source facts, so the F2 alias guard allows the shape)
                    # must NOT self-certify into the project-binding
                    # exemption: the file would vouch for its own nouns.
                    # Exemption requires an explicit user-approved entry in
                    # the contract's ``project_binding_alias_exempt`` list
                    # (review 2026-09-03: partition-fallback style sidecars).
                    if source_declared is not None \
                            and source_declared.resolve() == resolved.resolve() \
                            and resolved not in alias_exempt_targets:
                        continue
                    byte_identical_targets.add(resolved)

    _validate_controller_binding(
        skill_dir, contract_data, checks,
        byte_identical_targets=byte_identical_targets,
        slash_exempt_targets=slash_exempt_targets,
    )
    if isinstance(contract_data, dict):
        adaptation_values, _ = _adaptation_entries(contract_data)
        adaptation_ids = {
            adaptation
            for value in (adaptation_values if isinstance(adaptation_values, list) else [])
            if (adaptation := _adaptation_id(value)) is not None
        }
        _validate_control_plane(
            skill_md, contract_data,
            adaptation_ids,
            checks,
        )
    # 新架构适配（adapted）：旧世界要求 target 携带 scripts/resolve_workspace.py（workspace marker
    # 探测）——按迁移映射总表删除（单仓基线，宿主 cwd 即仓根；package root 永不参与 workspace 推导）。
    # 故 target.workspace_resolver / target.workspace_resolver_contract / target.workspace_resolver_identity /
    # target.workspace_resolver_cli 四项豁免；其余 target.* 检查不变。
    # _validate_workspace_resolver(skill_dir, contract_data, checks)  ← 新架构停用

    if skill_md.is_file():
        text = _read(skill_md)
        fm = _frontmatter(text)
        _check(checks, "skill.frontmatter", fm is not None, "frontmatter present")
        if fm is not None:
            name_match = re.search(r"(?m)^\s*name\s*:\s*([^\s]+)\s*$", fm)
            expected_name = skill_dir.name
            _check(checks, "skill.name", bool(name_match and name_match.group(1) == expected_name), expected_name)
            _check(checks, "skill.explicit_only", _has_yaml_bool(fm, "disable-model-invocation", "true"), "disable-model-invocation=true")
            _check(checks, "skill.opencode_explicit_only",
                   _has_yaml_bool(fm, "opencode/autoinvoke", "false"),
                   "metadata.opencode/autoinvoke=false")
        else:
            _check(checks, "skill.explicit_only", False, "cannot check without frontmatter")
            _check(checks, "skill.opencode_explicit_only", False, "cannot check without frontmatter")

    prompts_dir = skill_dir / "prompts"
    if prompts_dir.exists():
        prompts = sorted(prompts_dir.glob("*.md"))
        source_contract = (
            contract_data.get("source")
            if isinstance(contract_data, dict) and isinstance(contract_data.get("source"), dict)
            else {}
        )
        prompts_required = bool(source_contract.get("agents"))
        _check(checks, "prompts.nonempty", bool(prompts) or not prompts_required,
               f"path={prompts_dir};required={prompts_required}")
        for prompt in prompts:
            text = _read(prompt)
            if text.startswith("---"):
                fm = _frontmatter(text) or ""
                discovery = any(re.search(rf"(?m)^\s*{key}\s*:", fm) for key in ("name", "description", "model", "tools"))
                _check(checks, f"prompt.{prompt.name}.private", not discovery, "discovery metadata absent")

    scripts_dir = skill_dir / "scripts"
    if scripts_dir.exists():
        scripts = [p for p in scripts_dir.iterdir() if p.is_file() and p.name != "__pycache__"]
        target_contract = (
            contract_data.get("target")
            if isinstance(contract_data, dict) and isinstance(contract_data.get("target"), dict)
            else {}
        )
        source_contract = (
            contract_data.get("source")
            if isinstance(contract_data, dict) and isinstance(contract_data.get("source"), dict)
            else {}
        )
        source_scripts = source_contract.get("scripts")
        local_required = (
            bool(source_scripts)
            and target_contract.get("distribution_mode") == "standalone"
        )
        _check(checks, "scripts.nonempty", bool(scripts) or not local_required,
               f"path={scripts_dir};local_required={local_required}")

    # 新架构适配（adapted）：旧世界要求每个 target 携带 agents/openai.yaml（allow_implicit_invocation:
    # false）作宿主显式调用策略——按迁移映射总表删除（宿主调用策略由引擎 frontmatter
    # disable-model-invocation: true + 宿主技能发现承载）。故 host.openai_yaml / host.explicit_only
    # 两项豁免；其余 host.* 检查不变。

    if args.legacy_command:
        # Anchor relative paths to the contract's declared repository root
        # (cwd-anchored resolution produced false FAILs in symlinked
        # checkout layouts); fall back to cwd behavior when the contract
        # declares no absolute repository root.
        if args.legacy_command.is_absolute() or repository_root is None:
            path = args.legacy_command.resolve()
        else:
            path = _resolve_declared_path(str(args.legacy_command), repository_root)
        source = contract_data.get("source") if isinstance(contract_data, dict) \
            and isinstance(contract_data.get("source"), dict) else {}
        baseline = source.get("baseline") if isinstance(source.get("baseline"), dict) else {}
        revision = baseline.get("revision")
        declared_entrypoint = (
            _resolve_declared_path(source.get("entrypoint"), repository_root)
            if repository_root is not None else None
        )
        preserved = (
            repository_root is not None
            and _below(path, repository_root)
            and path == declared_entrypoint
            and _source_bytes(path, repository_root, revision) is not None
        )
        _check(
            checks,
            "legacy.command_preserved",
            preserved,
            f"path={path};declared={declared_entrypoint};"
            f"working_tree={path.is_file()};revision={revision}",
        )

    if args.record_root:
        root = (
            args.record_root.resolve()
            if args.record_root.is_absolute() or repository_root is None
            else (repository_root / args.record_root).resolve()
        )
        expected_root = _expected_record_root(contract_data, skill_dir)
        _check(checks, "records.root_exact", root == expected_root,
               f"actual={root};expected={expected_root}")
        record_repo_root = (
            expected_root.parents[2] if expected_root is not None else None
        )
        _check(checks, "records.root_inside_repository",
               record_repo_root is not None and _below(root, record_repo_root),
               f"actual={root};repository={record_repo_root}")
        target_local_root = (skill_dir / "migration-records").resolve()
        _check(checks, "records.target_local_absent",
               root != target_local_root and not target_local_root.exists(),
               f"actual={root};legacy={target_local_root};legacy_exists={target_local_root.exists()}")
        roots = contract_data.get("roots") if isinstance(contract_data, dict) else {}
        declared_record_root = (
            _resolve_declared_path(roots.get("migration_record_root"), repository_root)
            if repository_root is not None else None
        )
        _check(checks, "records.contract_record_root",
               declared_record_root == root == expected_root,
               f"contract={declared_record_root};actual={root};expected={expected_root}")
        _check(checks, "records.contract_path",
               contract_path == (root / "flow-contract.json").resolve(),
               f"contract={contract_path};expected={(root / 'flow-contract.json').resolve()}")
        for name in (
            "component-map.md", "flow-contract.json", "prompt-manifest.json",
            "scripts-manifest.json", "resources-manifest.json",
            "static-validation.md", "migration-ledger.md",
        ):
            path = root / name
            present = path.is_file() and path.stat().st_size > 0
            _check(checks, f"records.{name}", present, str(path))
        _validate_audit_markdown(root, checks)
        _validate_prompt_manifest(
            root / "prompt-manifest.json", contract_data, skill_dir, root, checks,
        )
        _validate_script_manifest(
            root / "scripts-manifest.json", contract_data, skill_dir, root, checks,
        )
        _validate_resource_manifest(
            root / "resources-manifest.json", contract_data, skill_dir, root, checks,
        )
        _validate_combined_delivery_closure(
            root / "scripts-manifest.json",
            root / "resources-manifest.json",
            contract_data,
            root,
            checks,
        )

    passed = all(item["passed"] for item in checks)
    return passed, {"schema": "yxspec-migration-validation/v2", "skill_dir": str(skill_dir), "passed": passed, "checks": checks}


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Validate a migrated YXSpec controller-skill package",
        epilog="Path anchoring contract: relative --contract/--legacy-command/"
               "--record-root paths are resolved against the repository root "
               "declared in the contract (roots.repository), not against the "
               "caller's cwd.  Running from the submodule repo root with "
               "repo-relative paths is the recommended invocation.",
    )
    parser.add_argument("skill_dir", type=Path)
    parser.add_argument("--contract", type=Path, required=True, help="filled flow-contract JSON")
    parser.add_argument("--legacy-command", type=Path, required=True,
                        help="old command or equivalent entrypoint that must remain present")
    parser.add_argument("--record-root", dest="record_root", type=Path, required=True,
                        help="repository-level .agents/migration-records/<target-skill-name> directory")
    parser.add_argument("--json", action="store_true", dest="as_json", help="emit machine-readable JSON")
    args = parser.parse_args()
    passed, result = validate(args)
    if args.as_json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        for item in result["checks"]:
            print(f"{'PASS' if item['passed'] else 'FAIL'} {item['name']}: {item['detail']}")
        print(f"RESULT: {'PASS' if passed else 'FAIL'}")
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
