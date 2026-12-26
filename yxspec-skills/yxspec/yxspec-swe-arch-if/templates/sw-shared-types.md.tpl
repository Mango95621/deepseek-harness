# {{ spec_id }}-ST — 跨模块共享类型索引 (SW-SHARED-TYPES)

**文档编号：** {{ spec_id }}-ST
**项目名称：** {{ project_name | default(spec_id, true) }}
**版本：** V{{ major }}.{{ minor }}
**日期：** {{ datetime }}
**ASPICE过程：** SWE.2 / SWE.3
**作者：** {{ author }}
**父文档：** {{ spec_id }}-SA_SW（SW-ARCH）
**数据源：** sw-shared-types-classify.json
**状态：** Draft

---

## 变更历史 / Change History

| 版本 | 日期 | 作者 | 变更描述 |
|------|------|------|----------|
| V1.0 | {{ datetime }} | {{ author }} | 初始版本 |

---

> 本文档判定维度为**「源码中是否已定义」**，而非「被几个模块引用」。
> - **第一区**：源码中尚未定义、**需要新增**的公共定义（核心产出）。
> - **第二区**：源码中已定义的共享类型索引，仅记录定义位置与使用方，不重复定义。
> - **第三区**：上游数据缺口（message_bus 等需 SWE.2 补充的项）。
> 数据由 `yxspec_swe_scan_arch { command: 'shared-types-classify', variant: 'arch-if' }` 生成的 classify JSON 渲染，不得手工臆造。

---

## 1. 需新增的公共定义清单 / New Public Definitions [definition_status=new]

> 来源 classify JSON 的 `new_definitions[]`：源码 `project/source/app_src/**/*.h` 中未检索到定义的项。

### 1.1 接口签名引入的新类型 / New Types from IF Signatures

| 类型名 | 类别 | 引用模块 | 来源 API | 建议定义头文件 |
|--------|------|---------|---------|---------------|
{% for item in new_definitions %}{% if item.origin == 'if_signature' %}
| `{{ item.name }}` | {{ item.kind }} | {{ item.ref_modules|join(', ') }} | {{ item.derived_from|join(', ') }} | {{ item.suggested_header | default(default_dsc_header, true) }} |
{% endif %}{% endfor %}

### 1.2 跨模块共享数据块（DSC）/ Shared DSC Data Blocks

| DSC 数据项 | 类型 | 写方模块 | 读方模块 | 建议定义位置 | 说明 |
|-----------|------|---------|---------|-------------|------|
{% for item in new_definitions %}{% if item.origin == 'dsc_table' %}
| `{{ item.type_name | default(item.name, true) }}` | {{ item.kind }} | {{ item.publisher_modules|join(', ') }} | {{ item.subscriber_modules|join(', ') }} | {{ item.suggested_header | default(default_dsc_header, true) }} | {{ item.name }}：{{ item.description or '' }} |
{% endif %}{% endfor %}

### 1.3 消息总线 payload（如上游已提供 message_bus）/ Message Bus Payloads

| payload 类型 | 消息 ID | 发布方 | 订阅方 | 建议定义位置 |
|-------------|---------|--------|--------|-------------|
{% for item in new_definitions %}{% if item.origin == 'message_bus_table' %}
| `{{ item.name }}` | {{ item.message_id or '—' }} | {{ item.ref_modules|join(', ') }} | {{ item.ref_modules|join(', ') }} | {{ item.suggested_header | default(default_dsc_header, true) }} |
{% endif %}{% endfor %}

---

## 2. 已存在共享类型索引 / Existing Shared Type Index [definition_status=existing]

> 来源 classify JSON 的 `existing_shared_types[]`：源码已定义，仅索引不重复定义。

| 类型名 | 类别 | 定义位置 | 使用方模块 |
|--------|------|---------|-----------|
{% for item in existing_shared_types %}
| `{{ item.type_name | default(item.name, true) }}` | {{ item.kind }} | `{{ item.definition_at or '—' }}` | {{ item.ref_modules|join(', ') }} |
{% endfor %}

---

## 3. 上游数据缺口 / Upstream Gaps

> 来源 classify JSON 的 `upstream_gaps[]`：上游 SW-ARCH 缺失的共享定义来源。

| 缺口项 | 状态 | 说明 |
|--------|------|------|
{% for item in upstream_gaps %}
| `{{ item.item or item.name or '—' }}` | {{ item.status or '—' }} | {{ item.reason or '' }} |
{% endfor %}
