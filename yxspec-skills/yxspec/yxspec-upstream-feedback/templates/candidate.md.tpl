# 反馈候选（上游反馈候选生成命令输出骨架）

> 本骨架由宿主工具 `yxspec_product_candidate_build` 在运行期替换其中的 `@@…@@` 记号（模板不经渲染期，
> 故这些记号不进渲染槽命名域）。占位记号清单（去除两侧 `@@` 后的名字）：HEADLINE、CONCLUSION_READY_YAML、
> CONCLUSION_MISSING_YAML、MISSING、COMMAND_INTRO、COMMAND_BLOCK、PARAM_ROWS、CANDIDATE_YAML、
> ARTIFACT_PATH、DRAFT_NOTE。改骨架只改本文件，不改脚本逻辑；上面的清单行本身不含被替换的记号。

@@HEADLINE@@

## 1. 结论

参数完整时（`feedback_command_ready: true`）——**只识别根因归属并给候选命令，不落盘 UF**：

```yaml
@@CONCLUSION_READY_YAML@@
```

参数不足时（`feedback_command_ready: false`）——只列缺字段与待答问题，**不得输出可执行命令、不得编造**：

```yaml
@@CONCLUSION_MISSING_YAML@@
```

@@MISSING@@

## 2. 可复制执行的精确命令

@@COMMAND_INTRO@@

@@COMMAND_BLOCK@@

## 3. 参数表

| 参数 | 值 | 来源证据 |
|------|----|----------|
@@PARAM_ROWS@@

## 4. 机器可读 payload

候选件 `@@ARTIFACT_PATH@@` 的 `feedback_candidate` 键即下列 payload（可直接交正式落盘命令的 payload 入口；@@DRAFT_NOTE@@）：

```yaml
@@CANDIDATE_YAML@@
```
