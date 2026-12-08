# 设备云平台通信协议 v1

本文件是设备端与服务端的**唯一契约**。任何一端改动字段，必须先改本文件再改代码。

## 1. 设计约束

| 约束 | 取值 | 原因 |
|---|---|---|
| 协议版本 | v1 | 字段新增必须向后兼容；破坏性变更递增版本号 |
| 传输 | MQTT 3.1.1 | 轻量、原生支持断线重连与遗嘱消息 |
| 消息编码 | UTF-8 JSON | 便于调试与解析；嵌入式端可用 cJSON |
| 时间基准 | Unix 毫秒（UTC） | 设备与服务端时钟可能不同步，需单独记录接收时间 |
| 上行频率 | 1～50 Hz，默认 20 Hz | 服务端按 `rateHz` 做限速，超出丢弃并计数 |
| 单条上限 | 4 KB | 防止异常设备打爆内存 |

## 2. Topic 命名

统一前缀：`dclab/v1/{deviceId}/...`

| Topic | 方向 | QoS | Retain | 说明 |
|---|---|---|---|---|
| `dclab/v1/{id}/telemetry` | 设备 → 云 | 0 | false | 高频遥测，丢了不重传 |
| `dclab/v1/{id}/status` | 设备 → 云 | 1 | true | 上线/离线，由遗嘱消息保证离线可达 |
| `dclab/v1/{id}/params/set` | 云 → 设备 | 1 | true | 参数下发，retain 保证设备重启后拿到最新值 |
| `dclab/v1/{id}/params/ack` | 设备 → 云 | 1 | false | 参数执行结果确认 |
| `dclab/v1/{id}/event` | 设备 → 云 | 1 | false | 越界、故障等离散事件 |

`deviceId` 只含 `[A-Za-z0-9_-]`，长度 1～32。服务端订阅 `dclab/v1/+/...` 通配符，新增设备无需改服务端。

## 3. 数据格式

### 3.1 telemetry（20 Hz）

```json
{
  "v": 1,
  "ts": 1765022400123,
  "seq": 1042,
  "deviceId": "SIM-001",
  "state": "RUN",
  "imu": { "ax": 0.02, "ay": -0.01, "az": 9.81, "pitch": 1.24, "roll": -0.35 },
  "ball": { "pos": 12.5, "vel": 0.8 },
  "ctrl": { "servo": 1520, "pwmL": 120, "pwmR": -115 },
  "batt": 3.87
}
```

| 字段 | 类型 | 单位 | 范围 | 说明 |
|---|---|---|---|---|
| `v` | int | — | 1 | 协议版本 |
| `ts` | int | ms | > 0 | 设备本地时间戳 |
| `seq` | int | — | 单调递增 | 服务端据此检测丢包与重放 |
| `deviceId` | string | — | 1～32 | 必须与 topic 中的 id 一致 |
| `state` | enum | — | INIT/RUN/FAULT/IDLE | 设备状态机 |
| `imu.ax/ay/az` | number | m/s² | ±20 | 加速度 |
| `imu.pitch/roll` | number | ° | ±90 | 姿态角 |
| `ball.pos` | number | mm | ±200 | 球相对轨道中心位置 |
| `ball.vel` | number | mm/s | ±2000 | 球速度 |
| `ctrl.servo` | int | μs | 500～2500 | 舵机脉宽 |
| `ctrl.pwmL/pwmR` | int | — | ±1000 | 左右电机占空比 |
| `batt` | number | V | 0～5 | 电池电压 |

### 3.2 params/set（用户点击调参时下发）

```json
{
  "v": 1,
  "ts": 1765022400000,
  "requestId": "r-7f3a",
  "params": {
    "kp": 2.5,
    "ki": 0.12,
    "kd": 0.40,
    "target": 0.0,
    "rateHz": 20
  }
}
```

| 参数 | 范围 | 步长 | 默认 | 说明 |
|---|---|---|---|---|
| `kp` | 0～20 | 0.1 | 2.5 | 比例系数 |
| `ki` | 0～5 | 0.01 | 0.12 | 积分系数 |
| `kd` | 0～5 | 0.01 | 0.40 | 微分系数 |
| `target` | -100～100 | 1 | 0 | 球目标位置（mm） |
| `rateHz` | 1～50 | 1 | 20 | 上报频率 |

`requestId` 由服务端生成，用于把 ack 关联回请求。服务端校验不通过时返回 400 且**不发布**。

### 3.3 params/ack

```json
{
  "v": 1,
  "ts": 1765022400150,
  "requestId": "r-7f3a",
  "accepted": true,
  "applied": { "kp": 2.5, "ki": 0.12, "kd": 0.4, "target": 0, "rateHz": 20 }
}
```

`accepted: false` 时必须带 `reason` 字符串，说明哪个参数被拒。

### 3.4 status（遗嘱消息）

上线：`{"v":1,"online":true,"ts":...}`；离线：`{"v":1,"online":false,"ts":...,"reason":"lwt"}`。
设备连接时设置 LWT 到 status topic（retain=true），异常掉线由 Broker 自动发布离线消息。

**会话边界约定**：每次上线（`online:true`）标志一个新会话开始。服务端收到后重置该设备的 `seq` 基线，因此设备重启后 `seq` 可从初值重新计数，不会被误判为回退。同一会话内 `seq` 必须单调递增。

### 3.5 event

```json
{ "v": 1, "ts": 1765022400200, "level": "WARN", "code": "BALL_OUT_OF_RANGE", "msg": "pos=190mm" }
```

`level` 取 `INFO` / `WARN` / `ERROR`。

## 4. 异常与一致性约定

| 场景 | 处理 |
|---|---|
| 时间戳偏差 > 60 s | 记录 `clock_skew` 事件，仍入库但标记可疑 |
| `seq` 回退或重复（同一会话内） | 计为 `seq_anomaly`，不入库，前端展示告警；上线消息会开启新会话并重置基线 |
| 超过 `rateHz` 限频 | 服务端丢弃并计数，返回给前端丢包率 |
| JSON 解析失败 / 字段越界 | 整条丢弃，发布 `event` 说明原因 |
| 设备重启 | 因 params/set 为 retain，自动恢复最后一组参数 |
| 参数下发无 ack | 前端 3 s 后标黄，5 s 后标红提示超时 |

## 5. 后端 HTTP API（供 Web 看板使用）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/devices` | 设备列表及在线状态、最后上报时间 |
| GET | `/api/devices/:id/telemetry?limit=100` | 最近 N 条遥测（倒序） |
| GET | `/api/devices/:id/params` | 当前参数与最近一次 ack |
| POST | `/api/devices/:id/params` | 下发参数，Body 见 3.2 的 `params` 对象 |
| GET | `/api/devices/:id/events?limit=50` | 最近事件 |
| GET | `/api/health` | 健康检查 |

实时推送走 WebSocket `ws://host:3000/ws`，消息形如 `{"type":"telemetry","deviceId":"SIM-001","data":{...}}`。

## 6. 从模拟器迁移到真设备

模拟器与真 MCU 共用本协议，迁移只需替换物理层：

1. 真设备用 ESP32-C3 做 WiFi 透传，MCU 通过 UART 发帧给 ESP32，ESP32 负责 MQTT；
2. MCU 侧的 cJSON 报文与本文件字段一一对应，`deviceId` 烧录在 Flash；
3. 增加 `imu` 原始值到物理量标定系数表（加速度计零偏、陀螺仪比例因子）；
4. 真机接入后先跑同一套服务端校验测试，确认 `seq` 与 `ts` 行为一致。
