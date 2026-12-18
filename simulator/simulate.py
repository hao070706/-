"""模拟平衡滚球设备：按 PROTOCOL.md 上报遥测，订阅参数下发。

没有硬件时用它跑通全链路；后续换成真 MCU 只需替换物理层，报文不变。

用法：
    pip install paho-mqtt
    python simulate.py --device SIM-001 --target 0
"""

import argparse
import json
import math
import random
import threading
import time

import paho.mqtt.client as mqtt

PREFIX = "dclab/v1"
DEFAULT_PARAMS = {"kp": 2.5, "ki": 0.12, "kd": 0.4, "target": 0.0, "rateHz": 20}


class BallPlant:
    """一阶+扰动简化模型，仅为产生可信曲线，不追求物理精确。"""

    def __init__(self):
        self.pos = 0.0
        self.vel = 0.0
        self.servo = 1500
        self.t = 0.0

    def step(self, kp, ki, kd, target, dt):
        # 简单 PID 负反馈：球位置低于目标时舵机正向偏转，推动球向目标加速
        error = target - self.pos
        self.integral = getattr(self, "integral", 0.0) + error * dt
        self.integral = max(-10, min(10, self.integral))
        servo_cmd = 1500 + kp * error + ki * self.integral - kd * self.vel * 0.02
        self.servo = int(max(500, min(2500, servo_cmd)))
        accel = (self.servo - 1500) * 0.004 - self.vel * 0.6 + random.gauss(0, 0.35)
        self.vel += accel * dt
        self.pos += self.vel * dt
        self.pos = max(-190, min(190, self.pos))
        self.t += dt
        return self.pos, self.vel


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--device", default="SIM-001")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=1883)
    parser.add_argument("--token", default="", help="可选 MQTT 鉴权令牌（匹配服务端 MQTT_TOKEN）")
    parser.add_argument("--seconds", type=float, default=0, help="0 means forever")
    parser.add_argument("--fault-at", type=int, default=0,
                        help="第 N 帧触发故障，0 表示不注入")
    parser.add_argument("--fault-duration", type=int, default=40,
                        help="故障持续帧数")
    args = parser.parse_args()

    device = args.device
    params = dict(DEFAULT_PARAMS)
    params_lock = threading.Lock()
    seq = 0
    started = time.time()
    plant = BallPlant()
    fault_active = False

    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=f"{device}-sim")
    if args.token:
        client.username_pw_set(device, args.token)
    will_payload = json.dumps({"v": 1, "online": False, "ts": int(time.time() * 1000), "reason": "lwt"})
    client.will_set(f"{PREFIX}/{device}/status", will_payload, qos=1, retain=True)

    def on_connect(c, userdata, flags, reason_code, properties=None):
        print(f"[sim] connected: {reason_code}")
        c.subscribe(f"{PREFIX}/{device}/params/set", qos=1)
        c.publish(
            f"{PREFIX}/{device}/status",
            json.dumps({"v": 1, "online": True, "ts": int(time.time() * 1000)}),
            qos=1, retain=True
        )

    def publish_event(level, code, msg):
        event = {
            "v": 1,
            "ts": int(time.time() * 1000),
            "level": level,
            "code": code,
            "msg": msg
        }
        client.publish(f"{PREFIX}/{device}/event", json.dumps(event), qos=1)

    def on_message(c, userdata, msg):
        nonlocal params
        try:
            body = json.loads(msg.payload.decode("utf-8"))
            incoming = body.get("params", {})
            limits = {
                "kp": (0, 20), "ki": (0, 5), "kd": (0, 5),
                "target": (-100, 100), "rateHz": (1, 50)
            }
            accepted = isinstance(incoming, dict) and all(
                k in incoming
                and not isinstance(incoming[k], bool)
                and isinstance(incoming[k], (int, float))
                and math.isfinite(incoming[k])
                and limits[k][0] <= incoming[k] <= limits[k][1]
                for k in limits
            )
            with params_lock:
                if accepted:
                    params.update({k: incoming[k] for k in limits})
                applied = dict(params) if accepted else {}
            c.publish(
                f"{PREFIX}/{device}/params/ack",
                json.dumps({
                    "v": 1,
                    "ts": int(time.time() * 1000),
                    "requestId": body.get("requestId", ""),
                    "accepted": accepted,
                    "applied": applied,
                    "reason": "" if accepted else "missing or invalid params"
                }),
                qos=1
            )
            print(f"[sim] params -> {applied or params}, accepted={accepted}")
        except Exception as exc:
            print(f"[sim] bad params frame: {exc}")

    client.on_connect = on_connect
    client.on_message = on_message
    client.connect(args.host, args.port, keepalive=30)
    client.loop_start()

    try:
        while True:
            if args.seconds and time.time() - started > args.seconds:
                break
            with params_lock:
                cur = dict(params)
            dt = 1.0 / cur["rateHz"]
            pos, vel = plant.step(
                cur["kp"], cur["ki"], cur["kd"], cur["target"], dt
            )
            seq += 1

            # ① 记录本帧的状态转换
            just_faulted = args.fault_at and seq == args.fault_at
            just_recovered = fault_active and seq == args.fault_at + args.fault_duration
            if just_faulted:
                fault_active = True
            if just_recovered:
                fault_active = False

            # ② 算出这一帧要上报的位置，event 和 telemetry 共用
            report_pos = pos
            if fault_active:
                progress = (seq - args.fault_at) / max(args.fault_duration, 1)
                report_pos = min(pos + progress * 200, 190)

            # ③ 发 event，msg 用 report_pos
            if just_faulted:
                publish_event("ERROR", "BALL_OUT_OF_RANGE", f"pos={report_pos:.1f}mm")
            if just_recovered:
                publish_event("INFO", "RECOVERED", f"pos={report_pos:.1f}mm")

            frame = {
                "v": 1,
                "ts": int(time.time() * 1000),
                "seq": seq,
                "deviceId": device,
                "state": "FAULT" if fault_active else "RUN",
                "imu": {
                    "ax": round(random.gauss(0, 0.05), 3),
                    "ay": round(random.gauss(0, 0.05), 3),
                    "az": round(9.81 + random.gauss(0, 0.02), 3),
                    "pitch": round((plant.servo - 1500) * 0.02, 3),
                    "roll": round(random.gauss(0, 0.2), 3)
                },
                "ball": {"pos": round(report_pos, 2), "vel": round(vel, 2)},
                "ctrl": {
                    "servo": plant.servo,
                    "pwmL": int(max(-1000, min(1000, vel * 20))),
                    "pwmR": int(max(-1000, min(1000, -vel * 20)))
                },
                "batt": round(3.9 + random.uniform(-0.05, 0.05), 3)
            }
            client.publish(f"{PREFIX}/{device}/telemetry", json.dumps(frame), qos=0)
            time.sleep(dt)
    except KeyboardInterrupt:
        print("\n[sim] stopping")
    finally:
        client.publish(
            f"{PREFIX}/{device}/status",
            json.dumps({"v": 1, "online": False, "ts": int(time.time() * 1000), "reason": "shutdown"}),
            qos=1, retain=True
        )
        client.loop_stop()
        client.disconnect()


if __name__ == "__main__":
    main()
