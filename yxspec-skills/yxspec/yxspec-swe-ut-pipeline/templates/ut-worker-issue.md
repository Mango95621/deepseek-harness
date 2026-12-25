# UT Worker Issue Description Template（远端 multica 执行面）
#
# 迁移自 skills/coding/swe-ut-pipeline/templates/ut-worker-issue.md（逐字搬迁；**唯一改动**：
#   源用 `${VAR}` shell 变量形制标注待渲染变量，本仓改为 `<VAR>` 锚点形制——理由有二：
#   ① `${...}` 与宿主 bash 变量展开歧义，注入正文里直接出现 `${MODULE_ID}` 会被 agent 误当
#      shell 变量而非「待填锚点」；② 本 cell 的 yxspec_render_prompt（同源拷贝）就是机械锚点渲染器，
#      统一锚点形制即统一工具）。
# 渲染方式：由 remote-dispatch 策略用本 cell 的机械锚点渲染器（scripts/yxspec_render_prompt；
#   strategy.md ③ 给出完整命令行）按 --map 逐锚点替换后，
#   作为 multica issue_create 的 description 全文发出（渲染产物全文不经主 agent 上下文）。
#   必含锚点（缺失即渲染 rc=3 停步）：<MODULE_ID> <MODULE_NAME> <BASELINE_ACTION> <BRIEFING_PACK>
#   <BASE_BRANCH> <APP_BRANCH> <REPO_URL> <REPO_DIR> <PIPELINE_VERSION>
#
# 变量（由协调器渲染）：
#   <MODULE_ID>        — MOD020
#   <MODULE_NAME>      — power
#   <BASELINE_ACTION>  — evolve / new
#   <APP_BRANCH>       — 由项目配置提供的 app_src 分支（基线无默认值，未配置即上游停步）
#   <BASE_BRANCH>      — 由项目配置提供的基线分支
#   <REPO_URL>         — 由项目配置提供的业务仓 ssh 地址（基线不内置 git 服务器地址/账号）
#   <REPO_DIR>         — checkout 后的工作仓目录名（与仓库名一致，由协调器渲染）
#   <PIPELINE_VERSION> — swe-ut-pipeline v1.0
#   <BRIEFING_PACK>    — Briefing Pack 全文内嵌
#   <ISSUE_ID>         — 运行时由 worker 自行获取

---

## <MODULE_ID> <MODULE_NAME> 单元测试（<PIPELINE_VERSION>）

⚠️ **强制要求**：
- 必须显式 push 到 `develop/UT-<MODULE_ID>-main-<TS>` 分支（`<TS>` = push 时刻 unix 秒）
- push 失败必须 `multica issue status <ISSUE_ID> blocked` + comment 含 `PUSH_BLOCKER:`
- 禁止修改 project/tests/unit/CMakeLists.txt（生成 snippet 文件由协调器合并）

⚠️ **Worker 写入边界（强制）**：
- ✅ `project/tests/unit/test_<MODULE_NAME>.c`
- ✅ `project/tests/unit/_cmake_snippet_<MODULE_ID>.txt`
- ✅ `project/tests/reports/traceability/mod-<MODULE_ID_LOWER>_trace.yml`
- ❌ 其他任何路径

## 元数据
- module_id: <MODULE_ID>
- module_name: <MODULE_NAME>
- baseline_action: <BASELINE_ACTION>
- base_branch: <BASE_BRANCH>
- app_branch: <APP_BRANCH>
- pipeline_version: <PIPELINE_VERSION>

## Step 0 — 工作区准备 + 环境验证

```bash
ISSUE_ID="<ISSUE_ID>"

# 工作区准备
cd "$(ls -td /****/multica_workspaces/*/*/workdir | head -1)/<REPO_DIR>" \
    || { multica repo checkout <REPO_URL> --ref <BASE_BRANCH>; \
         cd "$(ls -td /****/multica_workspaces/*/*/workdir | head -1)/<REPO_DIR>"; }

# submodule init
git submodule update --init project/source/app_src project/source/sdk 2>&1 | tail -5

# app_src 切到正确分支
cd project/source/app_src
git fetch origin <APP_BRANCH> 2>&1 | tail -3
git checkout <APP_BRANCH> 2>&1 | tail -3

# 拉取 Linux Twins 支持
git fetch origin develop/platform/linux 2>&1 | tail -3
git checkout origin/develop/platform/linux -- al/linux/ Makefile config/build.mk 2>&1 | tail -3
cd ../../..

# 环境检查
gcc --version > /dev/null 2>&1 || { multica issue comment add $ISSUE_ID --content "BLOCKED: gcc not found"; multica issue status $ISSUE_ID blocked; exit 1; }
cmake --version > /dev/null 2>&1 || { multica issue comment add $ISSUE_ID --content "BLOCKED: cmake not found"; multica issue status $ISSUE_ID blocked; exit 1; }
ruby --version > /dev/null 2>&1 || { multica issue comment add $ISSUE_ID --content "BLOCKED: ruby not found"; multica issue status $ISSUE_ID blocked; exit 1; }
[ -f "$UNITY_ROOT/src/unity.h" ] || { multica issue comment add $ISSUE_ID --content "BLOCKED: UNITY_ROOT not set or invalid"; multica issue status $ISSUE_ID blocked; exit 1; }
[ -f "$CMOCK_ROOT/src/cmock.h" ] || { multica issue comment add $ISSUE_ID --content "BLOCKED: CMOCK_ROOT not set or invalid"; multica issue status $ISSUE_ID blocked; exit 1; }

# 验证被测源码存在
[ -d "project/source/app_src/features" ] && [ "$(ls project/source/app_src/features | wc -l)" -gt 5 ] \
    || { multica issue comment add $ISSUE_ID --content "BLOCKED: app_src/features empty"; multica issue status $ISSUE_ID blocked; exit 1; }
```

## Step 1 — Read Briefing Pack + 被测源码

Read 以下内容：
- 下方内嵌的 Briefing Pack
- 被测 .c 源文件（路径见 Briefing Pack §1）
- project/tests/unit/cmock_config.yml
- project/tests/unit/support/（桩文件列表）

## Briefing Pack（内嵌）

<BRIEFING_PACK>

## Step 2 — 生成测试代码

按 Briefing Pack §3 函数清单，为每个 public 函数生成测试用例。

产出文件：
1. `project/tests/unit/test_<MODULE_NAME>.c` — 测试代码
2. `project/tests/reports/traceability/mod-<MODULE_ID_LOWER>_trace.yml` — 追溯映射
3. `project/tests/unit/_cmake_snippet_<MODULE_ID>.txt` — CMake 注册片段

CMake snippet 必须遵循以下模板：
```cmake
# ── <MODULE_NAME> 单元测试 (<MODULE_ID>) ────────────────────
generate_mocks(
    HEADERS
        <需要 Mock 的头文件，每行一个，含 ${APP_SRC_DIR}/... 路径>
    CONFIG ${MOCK_CONFIG}
    OUTPUT_DIR ${MOCK_OUTPUT_DIR}
    OUTPUT_SOURCES <MODULE_UPPER>_MOCK_SOURCES
)

add_executable(test_<MODULE_NAME>
    test_<MODULE_NAME>.c
    <被测 .c 文件，含 ${APP_SRC_DIR}/... 路径>
    ${APP_SRC_UTILS}
    support/stub_debug.c
    support/stub_fw.c
    ${<MODULE_UPPER>_MOCK_SOURCES}
)
target_include_directories(test_<MODULE_NAME> PRIVATE
    ${MOCK_OUTPUT_DIR}/_preproc
    ${MOCK_OUTPUT_DIR}
    ${APP_SRC_INCLUDES}
)
target_compile_definitions(test_<MODULE_NAME> PRIVATE ${APP_SRC_DEFINITIONS})
target_link_libraries(test_<MODULE_NAME> unity cmock_lib)
add_test(NAME unit_<MODULE_NAME> COMMAND test_<MODULE_NAME>)
add_dependencies(unit_tests test_<MODULE_NAME>)
```

## Step 3 — 编译验证（≤3 轮修复）

```bash
cd project/tests
mkdir -p build-<MODULE_ID> && cd build-<MODULE_ID>
cmake .. -DAPP_SRC_DIR=../../source/app_src 2>&1 | tail -20
make test_<MODULE_NAME> 2>&1 | tail -30

# 编译失败 → 分析错误 → 修复 → 重试（最多 3 轮）
# 编译通过后运行测试
ctest -R unit_<MODULE_NAME> --output-on-failure 2>&1
```

若 3 轮后仍编译失败：
```bash
multica issue comment add $ISSUE_ID --content "COMPILE_FAILED: $(tail -20 build.log)"
multica issue status $ISSUE_ID blocked
exit 1
```

## Step 4 — Push 结果分支（chain isolation）

```bash
cd ../..  # 回到工作仓根目录（<REPO_DIR>）
TS=$(date +%s)
MAIN_BR="develop/UT-<MODULE_ID>-main-$TS"

# Chain isolation
git fetch origin <BASE_BRANCH> 2>&1 | tail -3
BASE_SHA=$(git rev-parse FETCH_HEAD)
git stash push --include-untracked --message "<MODULE_ID>-ut" 2>&1 | tail -3
git reset --hard "$BASE_SHA"
git stash pop 2>&1 | tail -3 || {
    git checkout -- . 2>/dev/null || true
    git stash drop 2>/dev/null || true
    multica issue comment add $ISSUE_ID --content "PUSH_BLOCKER (stash pop conflict)"
    multica issue status $ISSUE_ID blocked; exit 1
}

# 仅 add 本模块产出
git add project/tests/unit/test_<MODULE_NAME>.c
git add project/tests/unit/_cmake_snippet_<MODULE_ID>.txt
git add project/tests/reports/traceability/mod-<MODULE_ID_LOWER>_trace.yml

git diff --cached --stat | head -10

if git diff --cached --quiet; then
    multica issue comment add $ISSUE_ID --content "PUSH_BLOCKER: no files staged"
    multica issue status $ISSUE_ID blocked; exit 1
fi

git commit -m "Added: <MODULE_ID>(<MODULE_NAME>) unit-test — <PIPELINE_VERSION>

UT_DONE_<MODULE_ID>"

# Push
POUT=$(git push origin HEAD:refs/heads/$MAIN_BR 2>&1); RC=$?
if [ $RC -ne 0 ] || echo "$POUT" | grep -qE "remote: ERROR|declined|rejected"; then
    multica issue comment add $ISSUE_ID --content "PUSH_BLOCKER (main): $(echo "$POUT" | tail -5)"
    multica issue status $ISSUE_ID blocked; exit 1
fi
echo "✅ PUSH: $MAIN_BR"
```

## Step 5 — Comment + Status 收尾

```bash
# 收集 ctest 结果
TEST_COUNT=$(grep -c "RUN_TEST" project/tests/unit/test_<MODULE_NAME>.c || echo "0")

multica issue comment add $ISSUE_ID --content "## <MODULE_ID> <MODULE_NAME> 单元测试完成 ✅ (<PIPELINE_VERSION>)

branch: $MAIN_BR
test_count: $TEST_COUNT
compile: passed
ctest: passed

UT_DONE_<MODULE_ID>"

multica issue status $ISSUE_ID in_review
```

## 完成判定

1. commit body 含 `UT_DONE_<MODULE_ID>`
2. push 到 `develop/UT-<MODULE_ID>-main-<TS>` 成功
3. multica comment 含 `UT_DONE_<MODULE_ID>`
4. multica status = `in_review`
5. 产出文件齐全（test_*.c + trace.yml + snippet）

**严禁** push 失败但 status=in_review。
