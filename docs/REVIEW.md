# 项目自审报告：device-cloud-lab

> 审查范围：`server/src/*`、`simulator/simulate.py`、`web/index.html`、`docs/PROTOCOL.md`、单元测试
> 审查方式：静态通读 + 关键路径动态验证（协议边界、前端联动、DB 清理、安全中间件）
> 结论先行：**核心链路正确、可演示、可讲故事；但存在 1 个真正确性 bug、1 个安全短板、多处健壮性缺口。**
> 问题分四级：🔴 必须修（正确性/安全）｜🟠 重要（健壮性/体验）｜🟡 建议（洁癖/一致性）｜⚪ 观察（架构取舍，面试可答）

---

## 🔴 P0-1 前端「在线设备」KPI 永远为 0（死代码）

**位置**：`web/index.html` 第 54 行定义 `#kpi-online`，但 **JS 中从未对其赋值**（`renderDevices` / `handleMessage` 都没有引用它）。

**影响**：看板左侧 KPI 卡「在线设备」永远显示 0，与下方设备表「在线」状态矛盾。演示时第一眼就是 bug 观感。

**修复**：在 `handleMessage` 的 `snapshot` 分支或 `renderDevices` 里计算：
```js
$('kpi-online').textContent = devices.filter(d => d.online).length;
```
同时在收到 `status` 消息时刷新设备表（当前 `status` 分支只更新状态栏文字，不重渲染表格，设备上/下线变化不会反映到表格里）。

---

## 🔴 P0-2 设备「在线」判定只依赖 status 消息，无心跳超时

**位置**：`db.js` insertTelemetry 无条件 `online = 1`；`setDeviceOnline` 只在收到 status 时置 0。

**问题**：
1. 设备**掉电/LWT 丢失**（网络闪断、broker 未收到 will）→ 永远显示在线；
2. **模拟器被 `Ctrl+C` 强杀**（不走 finally）→ LWT 若也丢 → 看板永远绿。

**影响**：演示中断线重连场景会失真；面试被问「你怎么判断设备真的活着？」答不上来就减分。

**修复（推荐做，这是面试亮点）**：
- 方案 A：`listDevices` 时按 `last_recv < now - N×心跳周期` 动态判离线（SQL 或查询时算），不落库改动最小；
- 方案 B：服务端起定时器，超过阈值把 `online` 置 0 并广播（演示效果最好，能看设备表实时变灰）。
- 协议文档同步加「心跳超时约定」：`status online=true` 之外，连续 N 秒无任何消息即判定离线。

---

## 🟠 P1-1 事件日志与 param_sets 无限增长，只清 telemetry

**位置**：`db.js` 只有 `pruneTelemetry`，`events` / `param_sets` / `counters` 无清理。

**影响**：模拟器 24h 跑 20Hz ≈ 172 万行 telemetry（会被 prune 到 2 万行，OK），但每次故障都写 event；一直演示则事件表无限涨。数据量小不是问题，问题是**面试官问「你的存储策略是什么」时没有策略可讲**。

**修复**：仿 `pruneTelemetry` 加 `pruneEvents(db, keep=5000)`，事件 >5000 条删最旧；param_sets 保留最近 100 条（其实只需最近 1 条 + 当次，但留一批看历史）。在启动时调用一次即可。

---

## 🟠 P1-2 `validateAck` 对 requestId 无长度上限

**位置**：`protocol.js` 第 89 行 `typeof payload.requestId !== 'string' || !payload.requestId`。

**验证结果**：`requestId` 传 1 万字符能通过校验。设备失控时会写一条超长字符串进 `param_sets`（好在 UNIQUE 且 DB 无长度限制，不构成注入——参数化查询已防注入）。

**影响**：低危害，但它是「字段校验不完整」的实证，面试官顺着问 「还有哪个字段没限长？」会让你难堪。`code`/`deviceId`（有 32 位正则）已限，`requestId` 漏了。

**修复**：`typeof payload.requestId === 'string' && payload.requestId.length >= 1 && payload.requestId.length <= 64`。

---

## 🟠 P1-3 时间戳校验只挡「≤0」，不挡「未来时间/极端值」

**位置**：`protocol.js` 第 43 行 `isFiniteNumber(payload.ts)`；`validateStatus`/`validateEvent`/`validateAck` 完全不校验 `ts`。

**验证结果**：
- `ts=1e18`（未来 300 亿年）→ **telemetry 校验通过**；`markClockSkew` 会 +1 但还是入库；
- event 缺 `ts` → 通过校验，落库时 `payload.ts ?? Date.now()` 兜底（这个兜底是对的）；
- status 缺 `ts` → 通过（服务端也不存 ts，影响小）。

**影响**：恶意/损坏设备可把时钟严重拨偏的帧混进「正常」数据，破环曲线 x 轴（前端画图其实不用 ts，所以前端没暴露，但数据是脏的）。

**修复**：三个校验器统一加 `ts` 存在性 + 合理窗口（如 `0 < ts < now + 5min`），protocol.js 是纯函数，加规则 + 单测很干净。

---

## 🟠 P1-4 模拟器故障注入的 `pwmR` 有错误的三元表达式（历史遗留）

**位置**：`simulate.py` 第 173 行。

**代码（当前）**：
```python
"pwmR": int(max(-1000, min(1000, -vel * 20)))
```
**历史问题已修复**：之前那版 `vel > 0 ? min(-1000,...) : ...` 的三元式是错的（vel>0 时直接把右轮 clamp 到 -1000），现在已是干净的 `-vel*20` clamp。**属已修复项，保留在报告里是提醒你面试溯源时能讲得清这个坑**。

---

## 🟡 P2-1 服务端全部用同步 SQLite + 单进程，无任何安全中间件

**观察**（⚪/🟡 之间）：
- 无认证（API / MQTT / WS 全部裸奔）、无 CORS 限制、无请求限流、无 helmet。
- `express.json({limit:'16kb'})` 已挡大包，参数化查询已防 SQL 注入 ✅ —— 这两点要保住，面试必问。

**怎么答**：这是**阶段一的合理取舍**（本地演示、单用户），面试时要主动说「我清楚哪些没做、为什么没做、生产会怎么补」。不要等面试官发现尴尬。补齐优先做：**CORS 白名单 + POST /params 的简单令牌（X-Api-Key）**，10 分钟工作量，但能展示安全意识。

---

## 🟡 P2-2 `validateEvent` 不校验 `code` 长度、`msg` 类型

**位置**：`protocol.js` 第 108 行。`code` 只要求非空字符串，`msg` 不校验。和 P1-2 同类，统一收紧即可。顺带 `validateStatus` 不校验 deviceId 是否与 topic 一致——服务端用 topic 里的 id（第 158 行），payload 里的 deviceId 被忽略，**这点反而安全**，但测试要覆盖「payload deviceId 与 topic 不符不产生误导」。

---

## 🟡 P2-3 前端：切换设备后 KPI 不重置 + 无设备时曲线残留

**位置**：`web/index.html` 第 224-228 行切设备只清了 `points`，不清 KPI（pos/vel/servo 显示上个设备的最后值，最多 120 帧内一致，切换瞬间会闪旧值）。

**修复**：`loadHistory` 开头把 KPI 重置为 `—`；`renderDevices` 无设备时 `points=[]` 重画。

---

## 🟡 P2-4 测试覆盖停留在「协议纯函数」层

**现状**：6 个测试全部针对 `protocol.js`（纯函数），**`db.js` / `index.js` 的行为零覆盖**（seq 异常检测、clockSkew、resetSeqBaseline、ACK 匹配、prune 逻辑都是手动验证的）。

**影响（重要，测开岗）**：你简历写「6 个单测」会被问「测了什么」，答「全是协议校验」显得浅。**这是你测开身份的加分点，必须补**。

**补什么（按优先级）**：
1. `resetSeqBaseline`：上线后 seq=1 不再判异常（把之前手动验证转成自动测试）；
2. seq 回退 → `seq_anomaly+1` 且不落库；
3. rate 过密（<20ms）→ `rate_dropped+1`；
4. `ackParamSet` 找不到 requestId → 不抛错不更新（现在是静默，要有用例钉住行为）；
5. `pruneTelemetry` 超过 keep 行数 → 删到 keep。

---

## ⚪ P3-1 架构观察：aedes 0.51 是 2022 年版本，且用 `net.createServer` 手托 broker

- 已知坑（task1 修复过）：http 层承载 MQTT 会 puback 错乱 → 已用 net 解决 ✅。
- 值得知情：aedes 1.x 改 API（`Aedes.createBroker()` + net stream），将来想升级要看迁移文档。
- 生产建议是 broker 外置（EMQX/Mosquitto）+ 服务端纯订阅，但那是阶段三以后的事。**面试说是「市面常用净 broker 内嵌，省部署」即可，主动说出 trade-off**。

---

## ⚪ P3-2 `import math` / `import uuid` 未使用（simulate.py）

**位置**：`simulate.py` 第 12、15 行。骨架遗留，`flake8`/`ruff` 会报。删掉，顺手展示「我关注代码洁癖」。

---

## ⚪ P3-3 无 README、无 CI、无 Docker（已知待办）

不在本次审查范围内，但和审查结论一起看：**README 是门面（下一步在做），CI 是测开岗硬通货**。CI 至少接 GitHub Actions 跑 `npm test` + 徽章，半小时工作量，简历上就是「6 tests passing」的可信证明。

---

## ✅ 做得对、要守住的部分

| 项 | 说明 |
|---|---|
| 参数化 SQL | 所有查询走 prepared statement，无字符串拼接，防注入扎实 |
| 服务端校验闸门 | validateParams 四层检查 + 短路 400 + WARN 留痕，是简历亮点 |
| 协议边界 | deviceId 32 位白名单正则 + topic 解析优先于 payload，topic 与 payload 分离 |
| 前端防 XSS | 事件日志用 `textContent` 而非 `innerHTML`，设备表 deviceId 已白名单过 |
| seq 会话边界 | resetSeqBaseline 解决重启误判，有 PROTOCOL.md 约定支撑 |
| QoS 分级 | telemetry qos0（高频可丢）、event/ack qos1（离散重要）、status retain（新订阅者拿状态） |
| LWT | 模拟器 finally + will_set 双保险离线通知 |

---

## 修复优先级建议（一次算一个 commit）

1. **P0-1 前端 KPI 死值**（10 分钟）＋ P2-3 一起改
2. **P0-2 心跳超时判定**（1 小时，方案 A 先做）
3. **P2-4 补 db/index 层测试**（半天，测开加分大项）
4. **P1-2/P2-2 字段限长**（10 分钟，连同 3 一起补被测）
5. **P1-1 事件/参数表清理**（30 分钟）
6. **P1-3 时间戳窗口**（30 分钟）

修完 1-2 条就够演示了；面试前尽量把 1、2、4 都做掉。
