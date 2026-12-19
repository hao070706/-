# Device Cloud Lab · 嵌入式设备遥测与远程调参云平台

[![CI](https://github.com/hao070706/device-cloud-lab/actions/workflows/ci.yml/badge.svg)](https://github.com/hao070706/device-cloud-lab/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/hao070706/device-cloud-lab)](https://github.com/hao070706/device-cloud-lab/releases)
[![GHCR](https://img.shields.io/badge/GHCR-device--cloud--lab-blue?logo=docker)](https://github.com/hao070706/device-cloud-lab/pkgs/container/device-cloud-lab)

面向平衡滚球等嵌入式控制设备的轻量级物联网云平台原型，涵盖 **MQTT 遥测上报 → 协议校验与 SQLite 持久化 → WebSocket 实时推流 → 交互式 3D 模型与实时曲线 → 在线调参 / 回滚 / ACK 闭环** 完整链路。

## 系统架构

```mermaid
flowchart LR
  Sim["物理模拟器 / 真机 MCU<br/>(MQTT 3.1.1 + LWT)"] <-->|dclab/v1/{id}/...| Broker["内嵌 Aedes MQTT Broker<br/>(鉴权 + Topic ACL 隔离)"]
  Broker <--> Core["Node.js 服务端<br/>协议校验 · 动态限频 · 心跳超时"]
  Core <--> DB[("SQLite (WAL)<br/>telemetry / device_state / param_sets / events")]
  Core <-->|HTTP REST + WebSocket /ws| Web["Web 实时看板<br/>3D 滚球模型 · 曲线 · PID 调参/回滚"]
```

## 核心特性

- **契约先行**：通信协议统一沉淀在 [docs/PROTOCOL.md](docs/PROTOCOL.md)，服务端通过纯函数模块校验字段范围、步长、长度与时间戳窗口。
- **安全与隔离**：
  - 可选 HTTP `X-Api-Key` 写接口鉴权、CORS 白名单、写接口滑动窗口限流、`:id` 防 Topic 注入校验、MQTT 单包 4 KB 上限。
  - 可选 MQTT `MQTT_TOKEN` 鉴权 + 设备级 Topic ACL 隔离（设备只能发布自身 Topic、只能订阅自身 `params/set`）。
- **可靠性保障**：
  - SQLite WAL 模式 + 遥测事务写入 + `telemetry` / `events` / `param_sets` 自动裁剪。
  - 按设备生效 `rateHz` 动态限频、上线重置 `seq` 会话基线、心跳超时自动判离线。
- **零依赖实时看板**：单文件 HTML 实现交互式 3D 平衡滚球模型、实时位置曲线、PID 预设方案（保守/标准/激进）、一键回滚上一组参数及 ACK 超时（3s/5s）提示。

## 快速开始

### 本地运行（需 Node.js >= 22.5 与 Python 3.10+）

```bash
# 1. 安装并启动服务端（HTTP 3000 + MQTT 1883）
cd server
npm install
npm start

# 2. 新终端启动物理模拟器
cd simulator
pip install -r requirements.txt
python simulate.py --device SIM-001
```

打开浏览器访问 `http://localhost:3000/` 即可查看 3D 实时看板并进行在线调参。

### Docker 一键启动

```bash
# 本地构建并启动服务端 + 物理模拟器
docker compose up --build

# 或直接拉取 GHCR 预构建镜像运行服务端
docker pull ghcr.io/hao070706/device-cloud-lab:latest
docker run -d --name device-cloud-lab -p 3000:3000 -p 1883:1883 ghcr.io/hao070706/device-cloud-lab:latest
```

## 环境变量配置

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `3000` | HTTP / WebSocket 监听端口 |
| `MQTT_PORT` | `1883` | MQTT Broker 监听端口 |
| `HOST` | `0.0.0.0` | 绑定监听地址 |
| `OFFLINE_TIMEOUT_MS` | `15000` | 设备无上报自动判离线超时（ms） |
| `API_KEY` | *(空，不启用)* | 设置后写接口需携带 `X-Api-Key` 请求头 |
| `MQTT_TOKEN` | *(空，不启用)* | 设置后设备连接 MQTT 需传入对应密码（模拟器用 `--token`） |
| `CORS_ORIGINS` | 本机 localhost | 逗号分隔的允许跨域来源白名单 |
| `RATE_LIMIT_MAX` | `30` | 单 IP 每分钟写接口最大请求数 |

## HTTP API 一览

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/health` | 健康检查、鉴权状态与丢包/异常计数 |
| `GET` | `/api/devices` | 设备列表、在线状态与统计 |
| `GET` | `/api/devices/:id/telemetry?limit=100` | 最近遥测记录（倒序） |
| `GET` | `/api/devices/:id/params` | 最新下发参数与 ACK 状态 |
| `GET` | `/api/devices/:id/params/history?limit=10` | 历史参数下发记录 |
| `POST` | `/api/devices/:id/params` | 校验并下发新参数 |
| `POST` | `/api/devices/:id/params/rollback` | 一键回滚至上一组历史参数 |
| `GET` | `/api/devices/:id/events?limit=50` | 最近事件日志 |

## 运行测试

```bash
cd server
npm test          # 运行全部单元测试 + 端到端集成测试
npm run test:unit # 仅协议与数据库单元测试
npm run test:e2e  # 仅 HTTP/MQTT/WS 端到端测试
```
