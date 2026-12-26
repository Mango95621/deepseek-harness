# Standalone evidence templates

Store these audit records at `<git repository root of TARGET_SKILL_DIR>/.agents/migration-records/<target-skill-name>/`（子模块场景在子模块内，不是外层父仓）. Confirm the location is not covered by `.gitignore` before writing (`git check-ignore`); audit records that cannot be versioned are not archived. They are migration-validator inputs, not target-controller runtime dependencies, and they are excluded from the target delivery closure.

## `component-map.md`

```markdown
# <flow> component and behavior map

Source baseline: <branch/commit or dirty working-tree hash>
Target skill: <absolute path>
Resolved source roots: COMMAND_ROOT=<...>; SOURCE_AGENT_ROOT=<...>; SKILL_ROOT=<...>
Target/package binding: TARGET_SKILL_DIR=<...>; workspace binding=<explicit/resolver>; audit root=<...>

| Source | Target | Type | Status | Evidence/hash | Notes |
|---|---|---|---|---|---|
| <path> | <path> | command/skill/agent/script/config/test | ported/already-authoritative/removed-harness-metadata/deferred-by-decision | <hash or test> | <...> |

## Behavior ledger

| Old location | Observed behavior | Target location | Evidence | Status | Blocker |
|---|---|---|---|---|---|
|  |  |  |  |  |  |
```

## `prompt-manifest.json`

```json
{
  "schema": "flow-migration-prompt-clone/v1",
  "flow": "<flow>",
  "mode": "faithful",
  "source_revision": "<commit or dirty-working-tree-hash>",
  "no_prompts_reason": null,
  "files": [
    {
      "source_path": "<old-agent-path>",
      "target_path": "<target-skill-dir>/prompts/<role>.md",
      "source_sha256": "<64 lowercase hex of source file>",
      "source_body_sha256": "<64 lowercase hex after leading YAML frontmatter removal and newline normalization>",
      "target_sha256": "<64 lowercase hex of target file>",
      "transformation": "remove-yaml-frontmatter|copy-body",
      "removed_frontmatter_keys": ["name", "description", "tools", "model"]
    }
  ]
}
```

In `faithful` mode, the target prompt is exactly the normalized source body after removing only the leading YAML frontmatter and one conventional separator blank line. `removed_frontmatter_keys` must exactly match the source frontmatter and may contain only harness discovery keys (`name`, `description`, `tools`, `model`); an unknown key blocks migration for review. Store provenance here rather than adding a header to the private prompt. For a script-only flow, use an empty `files` list, the frozen source revision, and a concrete `no_prompts_reason`.

## `scripts-manifest.json`

```json
{
  "schema": "flow-migration-script-ownership/v2",
  "flow": "<flow>",
  "source_revision": "<commit or dirty-working-tree-hash>",
  "distribution_mode": "standalone|workspace-integrated",
  "repository_root": "<absolute repository root>",
  "flow_local_root": "<target-skill-dir>/scripts",
  "shared_root": "<repository-shared-script-root-or-null>",
  "delivery_closure": ["<target-skill-dir>", "<shared-root-when-used>"],
  "files": [
    {
      "source_path": "<absolute or repository-relative script path>",
      "canonical_path": "<absolute or repository-relative canonical path>",
      "ownership": "flow-local|shared",
      "consumer_flows": ["<verified flow name>"],
      "source_sha256": "<64 lowercase hex>",
      "canonical_sha256": "<64 lowercase hex>",
      "transformation": "byte-identical|adapted",
      "reason": "<required when adapted>"
    }
  ]
}
```

`flow-local` requires exactly one unique consumer flow and a canonical path below `flow_local_root`. `shared` requires at least two unique consumer flows, a canonical path below `shared_root`, and the shared root in `delivery_closure`. Every script listed by the flow contract must appear exactly once.

Use `standalone` when every item is flow-local. Use `workspace-integrated` when the controller has at least one shared item; the target skill and shared root then form one declared delivery closure.

## `resources-manifest.json`

Use this audit file for templates, rules, sidecars, package workspace resolvers and execution-contract resources that are not scripts. It is never read by the target controller.

```json
{
  "schema": "flow-migration-resource-ownership/v2",
  "flow": "<flow>",
  "source_revision": "<commit or dirty-working-tree-hash>",
  "repository_root": "<absolute repository root>",
  "resource_roots": {
    "target": "<absolute target skill root>",
    "shared_root": "<absolute shared root or null>"
  },
  "distribution_mode": "standalone|workspace-integrated",
  "delivery_closure": ["<target-skill-dir>", "<shared-root-when-used>"],
  "files": [
    {
      "source_path": "<source path>",
      "target_path": "<target or shared path, null for reference-only-unwired>",
      "kind": "template|rule|sidecar|resolver|contract",
      "ownership": "flow-local|shared|reference-only-unwired",
      "consumer_flows": ["<verified flow>"],
      "source_sha256": "<64 lowercase hex>",
      "target_sha256": "<64 lowercase hex or null for reference-only-unwired>",
      "transformation": "byte-identical|adapted|reference-only-unwired",
      "reason": "<required for adaptation or deferred item>"
    }
  ]
}
```

`flow-local` resources resolve below the target package; `shared` resources resolve below the declared shared root and have at least two verified consumer flows. `reference-only-unwired` resources have no target path and do not enter target delivery closure. Every runtime resource appears exactly once and every hash mismatch fails validation.

## `static-validation.md`

```markdown
# <flow> static migration validation

Date: <YYYY-MM-DD>
Source baseline: <...>
Target baseline: <...>
Fixture: <path and source hash>

## Checks

| Check | Command/evidence | Result |
|---|---|---|
| frontmatter/host policy |  | PASS/FAIL |
| component map complete |  | PASS/FAIL |
| script manifest |  | PASS/FAIL |
| script ownership and delivery closure |  | PASS/FAIL |
| resource ownership and delivery closure |  | PASS/FAIL |
| prompt faithful clone manifest |  | PASS/FAIL |
| package/symlink resource binding |  | PASS/FAIL |
| workspace binding (explicit/ancestor/ambiguous) |  | PASS/FAIL |
| focused tests |  | N passed |
| self-check |  | PASS/FAIL |
| diff check |  | PASS/FAIL |
| **validator final gate (mandatory)** | `yxspec_product_validate_migration_package { skillDir: '<target>', contract: '<record-root>/flow-contract.json', legacyCommand: '<old-command>', recordRoot: '<record-root>' }` → rc=<exit code> | PASS(rc=0)/FAIL |

## Genericity

| 自查项 | 结论 | 依据 |
|---|---|---|
| 专名分层扫描 | 达标/豁免注明 | <evidence> |
| 行为常量三态（config-tunable/fallback-only/hardcoded） | | <evidence> |
| 覆盖语义按键合并 | | <evidence> |
| 隐式假设（cwd/静默丢弃/死常量） | | <evidence> |
| 常量多副本=0 | | <evidence> |

## Scope boundary

- `STATIC_PORTED`: PASS/PENDING
- `ENTRY_PORTED`: pending until explicit harness probe
- `FLOW_PORTABLE`: pending until required multi-harness E2E

## Known blockers and warnings

- <...>
```

## `migration-ledger.md`

```markdown
# <flow> migration ledger

| ID | Item | Status | Evidence | Next action |
|---|---|---|---|---|
| M-001 | source behavior inventory | pending/in-progress/done | <path/hash> | <...> |
| M-002 | controller target | pending/in-progress/done | <path/hash> | <...> |
| M-003 | faithful private prompts | pending/in-progress/done | <prompt manifest> | <...> |
| M-004 | script ownership + delivery closure | pending/in-progress/done | <manifest + consumer evidence> | <...> |
| M-005 | focused verification | pending/in-progress/done | <validation> | <...> |
| M-006 | explicit harness probe | pending | <none yet> | <...> |
| M-007 | multi-harness E2E | pending | <none yet> | <...> |
```

The ledger must preserve unresolved ownership, missing source evidence, and user decisions. It must not convert a pending runtime item to verified because static tests passed.

The audit directory is optional at target runtime. Remove or isolate the whole directory for a smoke check; the target must still resolve its package resources and workspace.

## Runtime evidence when a status becomes `verified`

Each `status.runtime_evidence.entry_probes` or `multi_harness_e2e` item is an object with nonempty string fields:

```json
{
  "harness": "<host name and version>",
  "entrypoint": "<exact invocation>",
  "timestamp": "<ISO-8601>",
  "result": "<passed|failed|blocked>",
  "evidence_path": "<persisted log/result path>",
  "source_revision": "<frozen source revision>",
  "target_revision": "<tested target revision or working-tree hash>",
  "fixture_sha256": "<64 lowercase hex>"
}
```

For a `verified` status, every evidence item must have `result: passed` and a 64-character lowercase SHA-256 fixture identity. `FLOW_PORTABLE=verified` additionally requires at least two distinct harness values using the same `fixture_sha256`. A truthy placeholder, free-form string, or unstructured object is not runtime evidence.
