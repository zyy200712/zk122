# syntax=docker/dockerfile:1

# ---------- 下载阶段：用构建机原生架构下载，避免 arm64 在 QEMU 下龟速解压 ----------
FROM --platform=$BUILDPLATFORM alpine:3.22 AS fetch

ARG TARGETARCH
ARG SINGBOX_VERSION=1.14.6

RUN apk add --no-cache curl tar

# sing-box：Alpine 用 musl 变体（默认包是 glibc 动态链接，在 musl 上会 not found）
RUN set -eux; \
    case "${TARGETARCH}" in amd64|arm64) ;; *) echo "unsupported arch: ${TARGETARCH}"; exit 1 ;; esac; \
    mkdir -p /out /tmp/sb; got=""; \
    for flavor in "-musl" ""; do \
      url="https://github.com/SagerNet/sing-box/releases/download/v${SINGBOX_VERSION}/sing-box-${SINGBOX_VERSION}-linux-${TARGETARCH}${flavor}.tar.gz"; \
      if curl -fsSL -o /tmp/sb.tgz "$url"; then got="$url"; break; fi; \
      echo "download failed: $url"; \
    done; \
    test -n "$got" || { echo "no usable sing-box archive"; exit 1; }; \
    tar -xzf /tmp/sb.tgz -C /tmp/sb; \
    install -m 0755 "$(find /tmp/sb -type f -name sing-box | head -n 1)" /out/sing-box

RUN set -eux; \
    curl -fsSL -o /out/cloudflared \
      "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${TARGETARCH}"; \
    chmod 0755 /out/cloudflared

# ---------- 运行阶段 ----------
FROM alpine:3.22

LABEL org.opencontainers.image.title="web" \
      org.opencontainers.image.description="web service" \
      org.opencontainers.image.licenses="MIT"

RUN apk add --no-cache \
      ca-certificates \
      gcompat \
      nodejs \
      tzdata \
      wget \
 && addgroup -S -g 10001 app \
 && adduser -S -u 10001 -G app -h /app app

COPY --from=fetch /out/sing-box /usr/local/bin/sing-box
COPY --from=fetch /out/cloudflared /usr/local/bin/cloudflared

# 在目标架构下自检：musl/架构不匹配会在这里就失败，而不是等容器启动
RUN sing-box version && cloudflared --version

WORKDIR /app
COPY index.js ./
RUN chown -R app:app /app

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    NODE_OPTIONS=--max-old-space-size=64

USER app
EXPOSE 3000

# 用 ${PORT} 而不是写死 3000：Railway / Koyeb 会注入动态端口
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-3000}/healthz" || exit 1

CMD ["node", "/app/index.js"]
