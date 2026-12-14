# Reference image for an operator-run sandbox teammate: the team worker image
# (AgentBridge and Python) plus a CLI agent binary from the operator's own image.
#
#   docker build -f deploy/agentbridge-slim/sandbox/Dockerfile \
#     --build-arg WORKER_IMAGE=<team worker image> \
#     --build-arg CLI_IMAGE=<image holding the CLI> --build-arg CLI_PATH=<path of the CLI in it> \
#     --build-arg CLI_NAME=claude   # or codex
#     deploy/agentbridge-slim/sandbox
ARG WORKER_IMAGE
ARG CLI_IMAGE
FROM ${CLI_IMAGE} AS cli

FROM ${WORKER_IMAGE}
ARG CLI_PATH
ARG CLI_NAME=claude
USER root
COPY --from=cli ${CLI_PATH} /usr/local/bin/${CLI_NAME}
COPY start-teammate.sh /usr/local/bin/start-teammate
COPY landlock_exec.py confinement_check.py /usr/local/lib/sandbox-teammate/
COPY codex-config.toml /etc/sandbox-teammate/codex-config.toml
# Fail the build, not a turn, if a shared library is missing.
RUN chmod 0755 /usr/local/bin/start-teammate /usr/local/bin/${CLI_NAME} \
    && /opt/slim/agentbridge --help >/dev/null && /usr/local/bin/${CLI_NAME} --version
USER 65532:65532
WORKDIR /work
ENTRYPOINT ["/app/.venv/bin/python", "-I", "/usr/local/lib/sandbox-teammate/landlock_exec.py", "/usr/local/bin/start-teammate"]
