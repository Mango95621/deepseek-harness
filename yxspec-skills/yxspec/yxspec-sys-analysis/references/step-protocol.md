# 步协议细则（按需查阅；常驻纪律见 master「## 步协议」节）

## 台账可选参数

- `--decision "<真实选型/关键参数>" --decision-reason "<为何这么选>"`（只在真有选择时写）
- `--signal none|high_io|cpu_bound|high_duplication|retry_heavy|copyback_overhead|low_balance|other`
- `--note "<优化线索/异常补充>"`
- 命令级事件归 master 台账，步内不重复。

## 快照回溯

表里哈希 = 执行完该步之后的状态：

```bash
git checkout <哈希> -- <产物路径>            # 只回退产物
git reset --hard <哈希>                     # 整仓回退（先 git branch backup-$(date +%s) 兜底）
git tag -l 'yxspec/*' | xargs -r git tag -d # 清快照 tag（快照表仍在）
```

## 失败埋点字段纪律

- `rc/repro/evidence` 机械抄自失败现场（终端回显/宿主工具 stderr），不凭记忆编；`category/guess` 是判断，拿不准选 `other`。
- severity：停步类 = `block`（gate 拦停 / rc≠0 / post 未落盘 / retry 耗尽 / 契约不符）；未停步但异常 = `warn`。
- 可选参数：`[--severity block|warn] [--action <策略/impl>] [--guess "<一句话初判>"]`。
- 重跑中每轮失败各记一条；汇总报告（修 bug 时用）走 fault 策略的 `report` 子命令。
- **双落点**：打包态 record 额外写 `<技能包>/faults/<run>.jsonl`；输出见"已随包记录"时，本会话内执行 `teamai push` 回流团队仓。
