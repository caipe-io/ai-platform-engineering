#!/bin/sh
# Starts a CLI coding agent (Claude Code or Codex) as an AgentBridge listener on
# the SLIM node. Only DIDs in SLIM_MEMBER_DIDS (the team coordinator) may send
# it tasks. It refuses to start unless its tools are off and its network is
# confined (confinement_check.py).
set -eu
: "${SLIM_MEMBER_DIDS:?SLIM_MEMBER_DIDS must hold the team coordinator DID}"
: "${MODEL_GATEWAY_URL:?MODEL_GATEWAY_URL must be set}"
: "${MODEL:?MODEL must name the gateway model}"
: "${MODEL_GATEWAY_API_KEY:?MODEL_GATEWAY_API_KEY must be set}"
: "${TEAMMATE_LISTENER:?TEAMMATE_LISTENER must match the listener in the identity binding}"
tool="${TEAMMATE_TOOL:-claude-code}"
case "$tool" in
  claude-code)
    mkdir -p "$HOME/.claude"
    # No tools that write, run commands, browse or start sub-agents, and no reads of secrets or process data.
    cat > "$HOME/.claude/settings.json" <<'JSON'
{"permissions":{"deny":["Bash","Edit","Write","NotebookEdit","WebFetch","WebSearch","Task","Read(//etc/**)","Read(//run/**)","Read(//proc/**)","Read(//app/**)"]}}
JSON
    export ANTHROPIC_BASE_URL="$MODEL_GATEWAY_URL" ANTHROPIC_API_KEY="$MODEL_GATEWAY_API_KEY" ANTHROPIC_MODEL="$MODEL"
    ;;
  codex)
    : "${CODEX_HOME:?CODEX_HOME must be set}"
    mkdir -p "$CODEX_HOME"
    sed -e "s|@MODEL@|$MODEL|" -e "s|@MODEL_GATEWAY_URL@|$MODEL_GATEWAY_URL|" /etc/sandbox-teammate/codex-config.toml \
      > "$CODEX_HOME/config.toml"
    grep -q '^shell_tool = false$' "$CODEX_HOME/config.toml" || { echo "codex tools are not switched off" >&2; exit 1; }
    ;;
  *) echo "unsupported TEAMMATE_TOOL: $tool" >&2; exit 1 ;;
esac
/app/.venv/bin/python -I /usr/local/lib/sandbox-teammate/confinement_check.py
tries=0
until [ -s "$SLIM_AUTH_TOKEN_FILE" ]; do
  tries=$((tries + 1))
  [ "$tries" -le 60 ] || { echo "no SLIM node token" >&2; exit 1; }
  sleep 1
done
POLIS_AGENT_KEY="$(cat /run/teammate/teammate.key)"
export POLIS_AGENT_KEY
cd /work
exec /opt/slim/agentbridge register --tool "$tool" --name "$TEAMMATE_LISTENER" --slim-endpoint "$SLIM_ENDPOINT"
