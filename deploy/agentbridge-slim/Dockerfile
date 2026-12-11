# Agent Team worker and actor broker. One image, two commands:
#   python team_worker.py     (default)
#   python actor_broker.py

# ---------- Stage 1: AgentBridge CLI, verified by SHA-256 ----------
FROM python:3.14-slim AS agentbridge

ARG TARGETARCH
ARG AGENTBRIDGE_VERSION=0.8.1
ARG AGENTBRIDGE_SHA256_AMD64=42bafe53009b798295a7772f314bfc6923bb9e17098f9f361c70e4dba17e436f
ARG AGENTBRIDGE_SHA256_ARM64=71f7bc684d47345111e174fef4655d5bdf9ee800497ae985a4f2d84c74592e5a

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

RUN set -eu; \
    case "${TARGETARCH:-amd64}" in \
      amd64) triple=x86_64-unknown-linux-gnu; sha="${AGENTBRIDGE_SHA256_AMD64}" ;; \
      arm64) triple=aarch64-unknown-linux-gnu; sha="${AGENTBRIDGE_SHA256_ARM64}" ;; \
      *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    archive="agentbridge-v${AGENTBRIDGE_VERSION}-${triple}.tar.gz"; \
    curl -fsSL --proto '=https' --tlsv1.2 -o "/tmp/${archive}" \
      "https://github.com/a2aproject/agentbridge/releases/download/agntcy-agentbridge-cli-v${AGENTBRIDGE_VERSION}/${archive}"; \
    echo "${sha}  /tmp/${archive}" | sha256sum -c -; \
    mkdir /tmp/agentbridge && tar -xzf "/tmp/${archive}" -C /tmp/agentbridge; \
    binary="$(find /tmp/agentbridge -type f -name agentbridge | head -n 1)"; \
    test -n "${binary}"; \
    install -D -m 0755 "${binary}" /opt/slim/agentbridge

# ---------- Stage 2: Python dependencies from the lockfile ----------
FROM python:3.14-slim AS builder

RUN pip install --no-cache-dir uv==0.13.4

WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN --mount=type=cache,target=/root/.cache/uv \
    UV_HTTP_TIMEOUT=900 uv sync --locked --no-dev --no-install-project
COPY actor_broker.py identity.py node_token.py provision_identity.py team_worker.py ./

# ---------- Stage 3: Runtime ----------
FROM cgr.dev/chainguard/wolfi-base

RUN echo "https://packages.wolfi.dev/os" > /etc/apk/repositories
# AgentBridge links against OpenSSL 3 (libcrypto.so.3, libssl.so.3).
RUN for i in 1 2 3; do \
        apk add --no-cache python-3.14 openssl-3.6-libcrypto openssl-3.6-libssl && break; \
        [ $i -lt 3 ] && sleep $((i * 5)); \
    done && \
    apk upgrade --no-cache

RUN mkdir -p /usr/local/bin \
    && ln -sf /usr/bin/python3.14 /usr/local/bin/python3.14 \
    && ln -sf /usr/bin/python3.14 /usr/local/bin/python3 \
    && ln -sf /usr/bin/python3.14 /usr/local/bin/python

WORKDIR /app
ENV PATH="/app/.venv/bin:${PATH}" \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    AGENTBRIDGE_BIN=/opt/slim/agentbridge

COPY --from=agentbridge /opt/slim/agentbridge /opt/slim/agentbridge
# Fail the build, not a team turn, if a shared library is missing.
RUN /opt/slim/agentbridge slim --help >/dev/null
COPY --from=builder --chown=root:root /app /app

# Socket and token directories owned by the runtime user, so a fresh named
# volume (Compose) inherits writable ownership. Kubernetes mounts emptyDirs here.
RUN install -d -o 65532 -g 65532 -m 0770 /run/slim-team /run/actors /run/slim-token

# Non-root. The service socket's group (65533) is shared with caipe-ui.
USER 65532:65532

CMD ["python", "team_worker.py"]
