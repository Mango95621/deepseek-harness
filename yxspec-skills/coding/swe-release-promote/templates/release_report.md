# 发布报告 — {{FULL_VERSION}}

> {{REPORT_KIND}} （首版 / 迭代版本）

## 1. 文档信息

| 项目 | 值 |
|------|----|
| APP 版本号 | `{{APP_VERSION}}` |
| 平台适配版本 | `{{CHIP_VERSION}}` |
| 固件版本 | `{{FIRMWARE_VERSION}}` |
| 完整版本串 | `{{FULL_VERSION}}` |
| 发布日期 | {{RELEASE_DATE}} |
| 阶段 | {{STAGE}} |
| Git 分支 | `{{GIT_BRANCH}}` |
| HEAD commit | `{{HEAD_SHA}}` |
| Git tag | `{{GIT_TAG}}` |
| BSP tag | `{{BSP_TAG}}` |
| 上一版本 tag | `{{LAST_TAG}}` |
| 作者 | {{GIT_USER}} |

## 2. {{SECTION_2_TITLE}}

> 首版本节标题：「已实现功能清单（初始版本）」
> 迭代本节标题：「功能项验证清单」

### 2.1 产品需求覆盖（PRD-REQ）

| PRD-REQ | 描述 | 关联 SYS-REQ | 关联 SWR | 综合结论 |
|---------|------|-------------|----------|---------|
{{PRD_TABLE_ROWS}}

### 2.2 系统需求覆盖（SYS-REQ）

| SYS-REQ | 描述 | 关联 SWR | UT | IT | 综合结论 |
|---------|------|---------|----|----|---------|
{{SYS_TABLE_ROWS}}

### 2.3 软件需求覆盖（SWR，主锚）

| SWR | 类型 | 描述 | UT 验证 | IT 验证 | 实现状态 | 综合结论 |
|-----|------|------|--------|--------|---------|---------|
{{SWR_TABLE_ROWS}}

> 实现状态：✅ 已实现 / 🆕 本版本新增 / 🔧 本版本变更 / 🐛 本版本修复 / 📝 本版本删除 / ⏸ 待实现
> 综合结论：PASS / FAIL / N/A（未覆盖）

## 3. 变更记录

> 区间：{{CHANGE_RANGE}}（首版为 git log -50；迭代为 上一 tag..HEAD）

### 3.1 新增（Added）

| commit | 日期 | 描述 |
|--------|------|------|
{{ADDED_TABLE_ROWS}}

### 3.2 修复（Fixed）

| commit | 日期 | 描述 |
|--------|------|------|
{{FIXED_TABLE_ROWS}}

### 3.3 变更（Changed）

| commit | 日期 | 描述 |
|--------|------|------|
{{CHANGED_TABLE_ROWS}}

### 3.4 删除（Removed）

| commit | 日期 | 描述 |
|--------|------|------|
{{REMOVED_TABLE_ROWS}}

### 3.5 回流 main 的公共改动（标记 [portable]）

| commit | 日期 | 描述 |
|--------|------|------|
{{PORTABLE_TABLE_ROWS}}

## 4. 验证汇总

### 4.1 单元测试（SWE.4）

| 模块 | 报告 | 用例数 | 通过 | 结论 |
|------|------|--------|------|------|
{{UT_TABLE_ROWS}}

### 4.2 集成测试（SWE.5）

| 分组 | 报告 | 用例数 | 通过 | 结论 |
|------|------|--------|------|------|
{{IT_TABLE_ROWS}}

### 4.3 静态分析（MISRA / Cppcheck）

| 会话 | 报告 | 关键问题数 | 结论 |
|------|------|----------|------|
{{STATIC_TABLE_ROWS}}

### 4.4 缺陷状态

| 缺陷 ID | 严重度 | 状态 | 关联模块 |
|---------|-------|------|---------|
{{DEFECT_TABLE_ROWS}}

## 5. 交付物清单

| 文件 | 大小 | sha256 | 说明 |
|------|------|--------|------|
{{DELIVERY_TABLE_ROWS}}

## 6. 安装与升级

### 6.1 完整烧录

`{{FIRMWARE_PACKAGE}}`：经 `{{PACK_TOOL}}` 打包，含 `download.json`，可直接喂给 `{{FLASH_TOOL}}` 工具。

### 6.2 OTA 升级

`{{FIRMWARE_OTA}}`：仅 APP 镜像，用于差分升级流程。

### 6.3 兼容性

- 兼容 BSP：`{{CHIP_VERSION}}` 及以上
- 兼容固件基线：`{{FIRMWARE_VERSION}}`
- 不兼容情况：{{INCOMPATIBILITY_NOTES}}

## 7. 已知问题与备注

{{KNOWN_ISSUES}}

## 8. 追溯

- 状态文件：`project/releases/version-state.json`（含完整 history[]）
- CHANGELOG：`project/source/app_src/changelog.md`
- Git tag：`{{GIT_TAG}}`
- 子模块 BSP tag：`{{BSP_TAG}}`
