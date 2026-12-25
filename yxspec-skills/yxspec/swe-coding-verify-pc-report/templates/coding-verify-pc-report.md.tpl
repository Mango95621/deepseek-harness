# PC 编码验证报告
verify_start: {run_state.t_verify_start}
verify_done_at: {T_verify_done}
platform: win|linux
result: passed / partial / failed / verify_stuck
verify_rounds: {总轮次数}

## 验证结果汇总
| 验证组 | 通过 | 不完整 | 失败 | 跳过 | 范围外 |
|--------|------|--------|------|------|--------|
| G0 编译 | N | - | N | N | N |
| G1 启动 | N | - | N | N | N |
| S1 看门狗 | N | - | N | N | N |
| U 位置门禁 | N | - | N | N | N |
| G2 冒烟 | N | - | N | N | N |
| G3 注入断言 | N | - | N | N | N |
| V 像素断言 | N | - | N | N | N |

## 范围外事件（out_of_pc_scope）
（逐项列出涉及文件、失败描述、建议走嵌入式 verify）

## 修复记录
（每轮修复的文件、问题、结果）

## 最终结论

## 模块验证状态
| 模块ID | 模块名 | G0 | G1 | S1 | U | G2 | G3 | V | 结果 |
