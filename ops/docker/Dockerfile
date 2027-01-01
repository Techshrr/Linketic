# syntax=docker/dockerfile:1.7
# Linketic v1.2.0 多阶段生产镜像（linux/amd64）
# 强制要求传入非空 VERSION、GIT_COMMIT、BUILD_TIME；禁止以 latest 单独交付。

ARG GO_IMAGE=golang:1.24-alpine
ARG CADDY_IMAGE=caddy:2.9-alpine
ARG RUNTIME_IMAGE=alpine:3.21

FROM --platform=linux/amd64 ${GO_IMAGE} AS go-builder

ARG VERSION
ARG GIT_COMMIT
ARG BUILD_TIME

RUN test -n "${VERSION}" || (echo "错误：必须传入非空 --build-arg VERSION=..." >&2; exit 1) \
 && test -n "${GIT_COMMIT}" || (echo "错误：必须传入非空 --build-arg GIT_COMMIT=..." >&2; exit 1) \
 && test -n "${BUILD_TIME}" || (echo "错误：必须传入非空 --build-arg BUILD_TIME=..." >&2; exit 1)

WORKDIR /src
RUN apk add --no-cache ca-certificates git

COPY go.mod go.sum ./
RUN go mod download

COPY cmd/ ./cmd/
COPY internal/ ./internal/

ENV CGO_ENABLED=0 GOOS=linux GOARCH=amd64
RUN set -eu; \
    LDFLAGS="-s -w -X github.com/linketic/linketic/internal/platform/version.Version=${VERSION} -X github.com/linketic/linketic/internal/platform/version.GitCommit=${GIT_COMMIT} -X github.com/linketic/linketic/internal/platform/version.BuildTime=${BUILD_TIME}"; \
    mkdir -p /out/bin; \
    for svc in core-api edge-router worker analytics-worker linketic-cli; do \
      echo "编译 ${svc} (${VERSION} / ${GIT_COMMIT})..."; \
      go build -trimpath -ldflags "${LDFLAGS}" -o "/out/bin/${svc}" "./cmd/${svc}"; \
    done

FROM --platform=linux/amd64 ${CADDY_IMAGE} AS caddy-bin

FROM --platform=linux/amd64 ${RUNTIME_IMAGE} AS runtime

ARG VERSION
ARG GIT_COMMIT
ARG BUILD_TIME

RUN test -n "${VERSION}" || (echo "错误：必须传入非空 --build-arg VERSION=..." >&2; exit 1) \
 && test -n "${GIT_COMMIT}" || (echo "错误：必须传入非空 --build-arg GIT_COMMIT=..." >&2; exit 1) \
 && test -n "${BUILD_TIME}" || (echo "错误：必须传入非空 --build-arg BUILD_TIME=..." >&2; exit 1)

LABEL org.opencontainers.image.title="Linketic" \
      org.opencontainers.image.description="Linketic 多租户链接与内容分发系统（简体中文版）" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${GIT_COMMIT}" \
      org.opencontainers.image.created="${BUILD_TIME}" \
      com.linketic.deploy-mode="docker" \
      com.linketic.arch="linux/amd64"

RUN apk add --no-cache ca-certificates tzdata bash curl jq postgresql16-client \
 && addgroup -g 10001 -S linketic \
 && adduser -u 10001 -S -G linketic -h /app -s /sbin/nologin linketic \
 && mkdir -p /app/bin /app/static-src/web /app/static-src/dashboard /app/static-src/admin \
             /app/product /app/db /app/gateway \
             /var/lib/linketic/static /var/lib/linketic/exports /var/lib/linketic/caddy \
             /data/caddy /config/caddy /tmp/linketic-caddy \
 && chown -R linketic:linketic /app /var/lib/linketic /data /config /tmp/linketic-caddy

WORKDIR /app

COPY --from=go-builder --chown=linketic:linketic /out/bin/ /app/bin/
COPY --from=caddy-bin /usr/bin/caddy /usr/local/bin/caddy

COPY --chown=linketic:linketic LICENSE COPYRIGHT NOTICE THIRD-PARTY-NOTICES.md TRADEMARK-POLICY.md COMMERCIAL-LICENSE.md /app/rights/
COPY --chown=linketic:linketic compliance/components.tsv compliance/inventory.json compliance/texts-*.txt /app/rights/compliance/
COPY --chown=linketic:linketic apps/web/dist/ /app/static-src/web/
COPY --chown=linketic:linketic apps/dashboard/dist/ /app/static-src/dashboard/
COPY --chown=linketic:linketic apps/admin/dist/ /app/static-src/admin/
COPY --chown=linketic:linketic product/mail/ /app/product/mail/
COPY --chown=linketic:linketic product/legal/ /app/product/legal/
COPY --chown=linketic:linketic product/plans.json /app/product/plans.json
COPY --chown=linketic:linketic db/postgres/ /app/db/postgres/
COPY --chown=linketic:linketic db/clickhouse/ /app/db/clickhouse/
COPY --chown=linketic:linketic ops/docker/gateway/ /app/gateway/
COPY --chown=linketic:linketic ops/docker/entrypoint.sh /app/entrypoint.sh

RUN find /app/entrypoint.sh /app/gateway /app/db /app/product -type f -exec sed -i 's/\r$//' {} + \
 && find /app/static-src/web -maxdepth 1 -type f -name '*.txt' -exec sed -i 's/\r$//' {} + \
 && chmod 0755 /app/entrypoint.sh /app/bin/* /usr/local/bin/caddy \
 && printf '%s\n' "${VERSION}" > /app/VERSION \
 && CLI_VER_JSON="$(/app/bin/linketic-cli version --json)" \
 && printf '%s' "${CLI_VER_JSON}" | jq \
      --arg version "${VERSION}" \
      --arg commit "${GIT_COMMIT}" \
      --arg built_at "${BUILD_TIME}" \
      '{version: $version, stage: (.stage // ("V" + $version)), commit: $commit, built_at: $built_at, released_at: $built_at, expected_schema: .expected_schema, target_schema_version: .expected_schema, deploy_mode: "docker", platform: "linux/amd64", arch: "linux/amd64", components: ["core-api","worker","edge-router","analytics-worker","linketic-cli","db_postgres","db_clickhouse","product_mail","product_legal","product_plans","static_web","static_dashboard","static_admin","gateway"]}' > /app/manifest.json \
 && chown linketic:linketic /app/manifest.json /app/VERSION \
 && chmod 0644 /app/manifest.json /app/VERSION

ENV LINKETIC_DEPLOY_MODE=docker \
    LINKETIC_VERSION="${VERSION}" \
    LINKETIC_GIT_COMMIT="${GIT_COMMIT}" \
    LINKETIC_BUILD_TIME="${BUILD_TIME}" \
    WEB_DIST_DIR=/app/static-src/web \
    PATH="/app/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    TZ=UTC \
    XDG_DATA_HOME=/data \
    XDG_CONFIG_HOME=/config

USER 10001:10001

ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["core-api"]
