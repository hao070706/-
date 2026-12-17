# 设备云平台 · 嵌入式设备上云与远程调参（device-cloud-lab）

> 一套**从设备端到云端到看板的完整数据链路**，用于嵌入式平衡滚球控制系统（MSPM0G3507 + MPU6050）的遥测上报、在线调参与故障告警。当前以 Python 模拟器代替物理硬件跑通全链路，后续替换真实 MCU 只需换物理层、报文不改。

[![MQTT](https://img.shields.io/badge/MQTT-3.1.1-660066)](./docs/PROTOCOL.md)
[![Node](https://img.shields.io/badge/Node.js-22-green)](./server/package.json)
[![Tests](https://img.shields.io/badge/tests-10%20passing-brightgreen)](./server/test)

---

## 问题与动机

嵌入式项目常见的痛点：**设备跑起来后是"黑盒"**——姿态、球位置、电流这些数据只能靠串口一条条看，参数要靠烧录才能改，出了问题要等复现。

本项目把这套闭环搬到云端：

```
设备(或模拟器) --MQTT--> Broker --subscribe--> Node 服务 --WebSocket--> 浏览器看板
                      ↑                                        ↓
                      +----- 参数下发 (retain)  <---- REST API <--+
```

- 设备 20 Hz 上报遥测，云端落库、实时推给看板
- 网页上拖一个滑块改 PID 参数，**设备端几毫秒内收到并回 ACK**
- 故障注入时看板实时弹红告警
- 设备断线/重启由心跳超时与遗嘱消息自动感知

---

## 架构

```
┌──────────────────────────┐        ┌──────────────────────────────────────┐
│  设备端 (Python 模拟器)   │        │              Node.js 服务端             │
│                          │  MQTT  │                                      │
│  BallPlant 动力学模型     │◄──────►│  aedes Broker (net 承托, 内嵌)         │
│  故障注入                  │  3.1.1 │  protocol 校验闸门 (四层)             │
│  参数 ACK / 心跳          │        │  SQLite (WAL)  :memory 支持           │
└────────────┬─────────────┘        │  REST API (deviceId 白名单)          │
             │                      │  WebSocket 实时推送                   │
             ▼                      └──────────────┬───────────────────────┘
   文档: docs/PROTOCOL.md                          │  ws://localhost:3000/ws
                                              ┌────▼────────────┐
                                              │  Web 看板         │
                                              │  实时曲线 / KPI   │
                                              │  在线调参滑块     │
                                              │  事件日志         │
                                              └─────────────────┘
```

| 组件 | 技术 | 说明 |
|---|---|---|
| Broker | **aedes**（Node，内嵌进程） | `net.createServer` 承托 TCP MQTT，免部署 Mosquitto |
| 服务端 | **Express + ws + node:sqlite** | 订阅→校验→落库→广播 全链路 |
| 数据库 | **SQLite (WAL)** | 内置 `node:sqlite`，零原生编译依赖 |
| 看板 | **原生 HTML/CSS/JS** | 无框架无 CDN，单文件可离线打开 |
| 模拟器 | **Python + paho-mqtt** | 先替代硬件验证协议；真机换物理层即可 |

---

## 核心功能

### 1. 遥测上报与实时看板
- 20 Hz 上报 `telemetry`，含 IMU 六轴、球位置/速度、舵机、电机占空比、电量
- 服务端做协议校验、时钟偏差检测、seq 单调性检测、限速（<20ms 丢弃计数）
- 看板 WebSocket 实时绘制曲线，刷新后从 REST 自动回填历史

### 2. 在线调参
- 看板拖 `kp/ki/kd/target/rateHz` 滑块 → `POST /api/devices/:id/params`
- 参数经 `params/set`（**retain**）下发——**设备重启后自动拿到最新值**
- 设备执行后回 `params/ack`，看板显示"参数已生效 / 被拒绝"
- **服务端校验闸门**（`validateParams` 四层）：类型→必填→范围→步长→未知字段，失败即 400 短路 + 记 WARN，非法参数不进 MQTT

### 3. 故障注入与告警
- 模拟器支持 `--fault-at N --fault-duration M`：第 N 帧注入越界故障，持续 M 帧后恢复
- 故障期间 `state=FAULT`、球位置斜坡发散，发 `ERROR BALL_OUT_OF_RANGE` 事件
- 恢复时 `state=RUN` + `INFO RECOVERED`，看板事件日志实时滚动

### 4. 设备生命周期
- 上线/离线通过 `status`（retain + 遗嘱消息 LWT）
- **心跳超时**：连续 15s 无消息自动判离线（`markTimedOutDevices`）
- **会话边界**：设备重启 seq 归零不误判（`resetSeqBaseline` on 上线）

### 5. 存储与清理
- SQLite WAL 模式，遥测/事件/参数设定自动 prune，长跑不胀库
- 全库参数化查询防注入

---

## 快速开始

需要：**Node.js 22+** · **Python 3.10+**（paho-mqtt）

### 1. 起服务端

```bash
cd server
npm install
npm test          # 10 个测试应全过
npm start         # 监听 1883(MQTT) + 3000(HTTP/WS)
```

### 2. 起模拟器

```bash
cd simulator
py -m pip install paho-mqtt    # 换镜像/开代理，见 docs/TASK-CARD.md
py simulate.py --device SIM-001 --fault-at 20 --fault-duration 40
```

### 3. 打开看板

浏览器访问 <http://localhost:3000>

- 左侧：实时曲线、KPI、设备表
- 右侧：在线调参滑块 + "下发参数"，事件日志
- 拖 `kp` 到 5.0 点"下发参数"——模拟器终端应打印 `accepted=True`，第 20 帧曲线爬升、看板弹红

### 常用命令速查

| 目的 | 命令 |
|---|---|
| 下发参数 | `curl -X POST localhost:3000/api/devices/SIM-001/params -H "Content-Type: application/json" -d '{"params":{"kp":5.0,"ki":0.12,"kd":0.4,"target":0,"rateHz":20}}'` |
| 越界应被拒 | 同上但 `rateHz:99`（预期 400 `rateHz out of range`） |
| 看设备 | `curl localhost:3000/api/devices` |
| 看历史曲线 | `curl "localhost:3000/api/devices/SIM-001/telemetry?limit=100"` |
| 看事件 | `curl "localhost:3000/api/devices/SIM-001/events?limit=50"` |

---

## 通信协议（摘要）

完整契约见 [`docs/PROTOCOL.md`](docs/PROTOCOL.md)——**两份实现必须与此一致**。

| Topic | 方向 | QoS | Retain | 内容 |
|---|---|---|---|---|
| `dclab/v1/{id}/telemetry` | 设备→云 | 0 | × | 高频遥测 20Hz |
| `dclab/v1/{id}/status` | 设备→云 | 1 | ✓ | 上线/离线 + LWT |
| `dclab/v1/{id}/params/set` | 云→设备 | 1 | ✓ | 参数下发 |
| `dclab/v1/{id}/params/ack` | 设备→云 | 1 | × | 执行结果确认 |
| `dclab/v1/{id}/event` | 设备→云 | 1 | × | 越界/故障事件 |

所有消息 UTF-8 JSON；`v=1`；时间戳 Unix 毫秒；单条 ≤4KB；`deviceId ∈ [A-Za-z0-9_-]{1,32}`。

---

## 目录结构

```
device-cloud-lab/
├── server/
│   ├── src/
│   │   ├── index.js       # Express + aedes + WS，消息分发与广播
│   │   ├── protocol.js    # 纯函数协议校验（无 I/O，可单测）
│   │   └── db.js          # SQLite 存取 + 心跳超时 + prune
│   └── test/              # node:test，10 用例
├── simulator/
│   └── simulate.py        # 动力学模拟 + 故障注入 + 参数 ACK
├── web/
│   └── index.html         # 单文件实时看板（无依赖）
└── docs/
    ├── PROTOCOL.md        # 通信契约
    ├── REVIEW.md          # 自审报告（缺陷分级 + 修复记录）
    └── TASK-CARD*.md      # 开发任务卡
```

---

## 测试

```bash
cd server && npm test
```

10 个测试全部通过，覆盖：

- **协议层**：topic 解析、telemetry 范围/版本、参数范围/步长/未知字段、ACK 长度边界与拒绝原因、事件字段边界与时间窗
- **存储层**：事务性插入、seq 基线重置、心跳超时判定、ACK 已知/未知匹配、telemetry/event/param_sets prune 边界

---

## 面试讲点

一个项目串起三条线的考点：

| 方向 | 可讲点 |
|---|---|
| **嵌入式** | MQTT QoS 分级与 retain、LWT 遗嘱、心跳保活、断线重连、seq 会话边界、功耗/带宽权衡（4KB 上限、20Hz 限速） |
| **后端/云** | 内嵌 broker 权衡 vs 外置 EMQX、参数化 SQL 防注入、REST→MQTT 桥接、WebSocket 实时广播、WAL 与事务、优雅停机 |
| **测试开发** | 协议纯函数化便于单测、边界值/负面用例（越界拒绝、未知字段、超长字段）、心跳/重启/丢包场景、10 tests 覆盖分层 |

**一个可讲的"踩坑修复"**：`simulate.py` 原动力学模型里加速度符号反向（`-(servo-1500)`），导致系统永不收敛——改成正反馈朝向目标后曲线正常。这类"发现符号级 bug 并修正"是面试的高光片段。

---

## 路线图

- [x] 阶段一：协议 + 项目骨架
- [x] 阶段二：服务端 + 看板 + 故障注入
- [x] 阶段三：参数下发全链路验证 + 协议/存储加固
- [ ] 阶段四：GitHub Actions CI（`npm test` + 徽章）
- [ ] 阶段五：OTA 固件升级（分块传输 + CRC + 回滚）
- [ ] 阶段六：README 完成 + 演示视频 + 面试讲稿

## 许可

教育/个人作品，供学习与面试展示使用。
