# Workflow 批量编排与顺序分批模板

执行 ≥5 项同质对象检查、未知规模全库猎错或免费/IDE 顺序分批时读取本卡。拆并行机械判据、选模与 Swarm 模板见 [swarm-playbook.md](swarm-playbook.md)，`/goal`·`/teamwork`·Subagent/Boost 模板见 [goal-teamwork-playbook.md](goal-teamwork-playbook.md)，完整指令速查见 [desktop-commands-matrix.md](desktop-commands-matrix.md)。

> **模板使用说明**：把示例中的路径、复现命令和指标换成当前项目真实值。生成付费或并发命令前先过技能准入判断；用户主动查看用法时直接展示适用条件与示例。

---

## 一、Workflow 1 · 菱形工业模板（Diamond：已知规模批量检查 / 迁移，App）

标准四段骨架：`Fan-out`（便宜模型并发）→ `Reduce`（纯 Python 代码去重与计数，0 Token）→ `Verify`（独立洁净上下文强模型挑刺）→ `Synthesize`（单节点汇总）。三条防爆硬护栏：
- **首轮 `CAP` 硬上限**：首轮强制限 `<= 20` 项且设总 Agent 硬上限，看清实际耗时与配额再放量。
- **Fan-in Guard（完整性守卫）**：Reduce 脚本核对 `total / dispatched / returned / missing / failed / remaining` 六项计数（例如 41 项目标首轮仅派发 20 项全回传时，仍须显式标明 `dispatched: 20/41`、`remaining: 21`），报告顶部显式列出 `missing / failed / remaining` 清单，严禁拿残缺集或首批截断集当全量报告交付。
- **分层汇聚（Layered Fan-in）**：扇出超过 `30～40` 项时，先按 `15～20` 项分批做中间摘要，再进最终单节点汇总，防止上下文坍塌。

```text
/run-workflow 对照 @docs/package-rules.md 批量检查 @packages/，按四段菱形骨架执行：
1. Fan-out（CAP 硬上限）：先统计全量目标总数 total（例如 41 项），首轮仅派发前 20 项（dispatched=20，remaining=total-dispatched，设总 Agent 上限 25），用便宜模型并发跑每项任务书（含路径、规则、判据与严格 JSON Schema：item/status/issues/evidence），逐项 try/except 捕获超时与异常。
2. Reduce（纯 Python，0 Token）：按 item 去重合并，核对 total / dispatched / returned / missing / failed / remaining，分离 passed / failed / missing / remaining 清单，禁止跳过失败项或把首批 20/20 误报为全量完成。若有效结果超过 35 项，先每 15～20 项分组做中间摘要（Layered Fan-in）。
3. Verify（洁净上下文强模型）：把高危/失败项的相对路径、Diff 或代码证据交给独立强模型核查假阳性（不传前序推理过程）。
4. Synthesize（单节点汇总）：顶部显式给出 total / dispatched / returned / missing / failed / remaining 计数与未完成/待派发清单，再输出分级整改表。
```

---

## 二、Workflow 2 · 未知规模猎错 / 重构收敛模板（App）

适合“不知道全库还有多少同类缺陷/技术债”的场景，靠纯代码历史去重与双停机条件防死循环烧额：

```text
/run-workflow 在 @src/ 开展未知规模缺陷猎杀（设总 Agent 硬上限 30、单轮批次上限 15）：
1. 并行发现：每轮用便宜模型分片扫描未覆盖区域，按 JSON Schema 返回 (file, line, rule_id, snippet)。
2. 历史去重（纯 Python，0 Token）：按 (file, line, rule_id) 签名过滤历轮已记录项，仅保留本轮净新增候选。
3. 独立校验：将本轮净新增候选及对应代码片段交给独立洁净上下文强模型复核，剔除假阳性并产出可复现证据。
4. 自动停机：连续 2 轮验证后净新增为 0 或触及总 Agent 硬上限立即停机，由单节点汇总去重后的最终修复清单（顶部标明覆盖率与未扫/失败分片）。
```

---

## 三、免费默认或 IDE · 主会话顺序分批

```text
对照 @docs/package-rules.md 顺序检查 @packages/ 中每个包，分别记录包名、通过或失败、依据。遇到读不到的包，记下原因并继续，最后汇总待复查项。
```
