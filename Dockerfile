FROM node:22-alpine

LABEL org.opencontainers.image.source="https://github.com/hao070706/device-cloud-lab" \
      org.opencontainers.image.description="Embedded device telemetry and remote PID tuning cloud platform"

WORKDIR /app
COPY server/package*.json ./server/
RUN cd server && npm ci --omit=dev

COPY server/src ./server/src
COPY web ./web
RUN mkdir -p /app/data

ENV PORT=3000
ENV MQTT_PORT=1883
ENV HOST=0.0.0.0

EXPOSE 3000 1883
CMD ["node", "server/src/index.js"]
