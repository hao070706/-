import mqtt from 'mqtt';
const device = 'SIM-VERIFY';
const client = mqtt.connect('mqtt://127.0.0.1:1883', { clientId: `${device}-sim` });
const P = 'dclab/v1';
const faultAt = 20, faultDuration = 40;
let seq = 0, faultActive = false, pos = 0, vel = 0;
client.on('connect', () => {
  client.publish(`${P}/${device}/status`, JSON.stringify({v:1,online:true,ts:Date.now()}), {qos:1,retain:true});
  const timer = setInterval(() => {
    seq++;
    const justFaulted = seq === faultAt;
    const justRecovered = faultActive && seq === faultAt + faultDuration;
    if (justFaulted) faultActive = true;
    if (justRecovered) faultActive = false;
    let reportPos = pos;
    if (faultActive) {
      const progress = (seq - faultAt) / Math.max(faultDuration, 1);
      reportPos = Math.min(pos + progress * 200, 190);
    }
    if (justFaulted) client.publish(`${P}/${device}/event`, JSON.stringify({v:1,ts:Date.now(),level:'ERROR',code:'BALL_OUT_OF_RANGE',msg:`pos=${reportPos.toFixed(1)}mm`}), {qos:1});
    if (justRecovered) client.publish(`${P}/${device}/event`, JSON.stringify({v:1,ts:Date.now(),level:'INFO',code:'RECOVERED',msg:`pos=${reportPos.toFixed(1)}mm`}), {qos:1});
    const frame = { v:1, ts:Date.now(), seq, deviceId:device,
      state: faultActive?'FAULT':'RUN',
      imu:{ax:0,ay:0,az:9.81,pitch:1.2,roll:0},
      ball:{pos:Math.round(reportPos*100)/100, vel:Math.round(vel*100)/100},
      ctrl:{servo:1500,pwmL:0,pwmR:0}, batt:3.9 };
    client.publish(`${P}/${device}/telemetry`, JSON.stringify(frame), {qos:0});
    if (seq >= 80) { clearInterval(timer); console.log('sent 80 frames'); setTimeout(()=>{client.end(true);process.exit(0)},500); }
  }, 25);
});
client.on('error', e => { console.log('client error', e.message); process.exit(1); });
