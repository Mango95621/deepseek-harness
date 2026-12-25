
> **本步原则**：本步是本命令唯一的人工交互点，且是设计内分支：凭证缺失即停步问人，禁止用任何默认值、环境变量猜测或上一轮残留冒充（源 §0.9「不复用 raw 旧 token」）。PAT 只以「写入 gitignored 凭据文件」的方式落地——不进对话回显、不进命令回显、不进 git、不被打印；正文与快照一律只记「已提供/长度档」这一事实。fileId 必须从用户给的**文件链接** `file/<fileId>` 路径段解析；`files/invite-member/<数字>` 是邀请号非文件号，出现即拒（源 §5 故障行：用错 invite 号会报「获取文件key异常」）。复用前次凭据须用户确认（源 A2：≤24h 复用需确认）；试连拉元素树失败立即停步报错，不带病进入枚举。CDP 只认 URL 命中 `/file/` 的页面（多标签选页规则），否则 `mg` 未定义。CDP 页面来源 = MasterGo 桌面客户端或浏览器（`--remote-debugging-port=9334`）均可——处置见 gate-check 步 ④；导出时窗口须在前台可见。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage uiue-parse --node acquire-credentials \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：pat-link（A2 凭证，脚本 + 一次人工问答）** —— 本步只有一件事：拿到可用的 fileId 与会话。

**第一步（人工，必须做在前）**：用一次提问**同时**索取两件东西（源 A2 逐字口径，勿拆成两轮）：① MasterGo **个人访问令牌（PAT）**；② **文件链接**，形如 `https://mastergo.com/file/<fileId>`。
- PAT 由你把用户答案**直接写入凭据文件** `project/traceability/uiue-parse/.mg_token`（该文件在 `project/traceability/` 下、已 gitignored）——**不得**把 PAT 打进终端、写进对话、写进任何正文或命令回显；后续步骤一律引用文件路径，不引用值。
- 若凭据文件已存在：先问用户是否复用（复用确认窗口 24 小时内）；确认复用才继续，否则让用户重新给。
- 文件链接非机密，可原样作为参数传入。

**第二步（机械）**：

```bash
python3 project/traceability/mounts/scripts/credential-pat-link.py --link "<用户给的文件链接>" --token-file project/traceability/uiue-parse/.mg_token \
  --context project/traceability/uiue-parse/credentials.json --cdp-port 9334 --json
```

判定（源 A2 + §5）：

| 判据 | 不过的处置 |
|---|---|
| 链接含 `file/<fileId>` 段 | rc=2 停步，请用户给**文件链接**（不是首页/不是分享页） |
| 链接命中 `files/invite-member/<数字>`（邀请号） | rc=2 停步：邀请号非文件号，用错会报「获取文件key异常」 |
| 凭据文件存在且非空 | rc=2 停步，回到第一步向用户索取 PAT |
| CDP `9334` 有 `/file/` 页且 URL 含该 fileId | rc=3 停步：未打开文件页 / 未登录（`mg` 未定义）/ 多标签未选中文件页 |

`project/traceability/uiue-parse/credentials.json` 只记 `file_id`、链接、凭据文件路径与「已提供」事实、CDP 页 URL、时间戳——**任何情况下不写 PAT 值**。后续步（枚举/拓扑/导出/复验）都从该上下文取 fileId 与 CDP 端口。

> 幂等：重跑即「回收」——凭据文件仍在、链接仍有效则 rc=0 且快照覆盖写。**不复用旧世界 token**：源 §0.9 硬口径（raw 内旧 token 一律不读）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/traceability/uiue-parse/credentials.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage uiue-parse \
  --node acquire-credentials --outputs "project/traceability/uiue-parse/credentials.json" --repo "" \
  --tag true --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage uiue-parse \
  --node acquire-credentials --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
