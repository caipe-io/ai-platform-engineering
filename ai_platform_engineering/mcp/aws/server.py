# Copyright 2025 CNOE
# SPDX-License-Identifier: Apache-2.0
# assisted-by claude code claude-sonnet-4-6

"""
AWS MCP Server

Provides a Model Context Protocol (MCP) interface for AWS CLI and EKS kubectl
operations. Exposes read-only AWS CLI execute logic as MCP tools.
"""

import asyncio
import functools
import json
import logging
import os
import re
import shlex
import shutil
import tempfile
from typing import Optional

from dotenv import load_dotenv
from fastmcp import FastMCP


# ---------------------------------------------------------------------------
# Configuration (mirrors tools.py constants; read at server startup)
# ---------------------------------------------------------------------------

# Permit only inventory and metadata operations with no local file output.
# A read-style AWS API name alone does not restrict what the CLI does locally.
_AWS_READ_OPERATIONS = {
    "apigateway": {"get-rest-apis", "get-rest-api", "get-resources", "get-stages"},
    "apigatewayv2": {"get-apis", "get-api", "get-routes", "get-stages"},
    "autoscaling": {"describe-auto-scaling-groups", "describe-auto-scaling-instances", "describe-scaling-activities", "describe-policies"},
    "cloudformation": {"describe-stacks", "describe-stack-events", "describe-stack-resources", "list-stacks", "list-stack-resources"},
    "cloudfront": {"list-distributions", "get-distribution"},
    "cloudtrail": {"describe-trails", "list-trails", "get-trail-status"},
    "cloudwatch": {"describe-alarms", "list-metrics", "get-metric-data", "get-metric-statistics"},
    "dynamodb": {"list-tables", "describe-table", "list-tags-of-resource", "get-item"},
    "ec2": {
        "describe-addresses", "describe-availability-zones", "describe-images", "describe-instance-status",
        "describe-instance-types", "describe-instances", "describe-internet-gateways", "describe-launch-templates",
        "describe-launch-template-versions", "describe-nat-gateways", "describe-network-acls",
        "describe-network-interfaces", "describe-regions", "describe-route-tables", "describe-security-group-rules",
        "describe-security-groups", "describe-snapshots", "describe-subnets", "describe-tags", "describe-volumes",
        "describe-vpc-endpoints", "describe-vpcs",
    },
    "ecr": {"describe-images", "describe-repositories", "list-images"},
    "ecs": {"describe-clusters", "describe-services", "describe-task-definition", "describe-tasks", "list-clusters", "list-services", "list-task-definitions", "list-tasks"},
    "eks": {"describe-addon", "describe-cluster", "describe-nodegroup", "list-addons", "list-clusters", "list-nodegroups"},
    "elasticache": {"describe-cache-clusters", "describe-replication-groups", "list-tags-for-resource"},
    "elb": {"describe-load-balancers"},
    "elbv2": {"describe-listeners", "describe-load-balancers", "describe-rules", "describe-target-groups", "describe-target-health"},
    "iam": {"get-role", "get-user", "get-policy", "get-policy-version", "list-account-aliases", "list-attached-role-policies", "list-policies", "list-roles", "list-users"},
    "kms": {"describe-key", "list-aliases", "list-keys"},
    "lambda": {"get-function-configuration", "list-functions", "list-tags"},
    "logs": {"describe-log-groups", "describe-log-streams", "get-log-events"},
    "organizations": {"describe-account", "describe-organization", "list-accounts", "list-accounts-for-parent", "list-organizational-units-for-parent", "list-roots"},
    "rds": {"describe-db-clusters", "describe-db-instances", "describe-db-snapshots", "list-tags-for-resource"},
    "route53": {"get-hosted-zone", "list-hosted-zones", "list-resource-record-sets"},
    "s3": {"ls"},
    "s3api": {"get-bucket-location", "get-bucket-tagging", "head-object", "list-buckets", "list-object-versions", "list-objects", "list-objects-v2"},
    "secretsmanager": {"describe-secret", "list-secrets"},
    "sns": {"get-topic-attributes", "list-subscriptions", "list-topics"},
    "sqs": {"list-queues"},
    "ssm": {"describe-instance-information", "describe-parameters", "list-tags-for-resource"},
    "sts": {"get-caller-identity"},
    "tagging": {"get-resources", "get-tag-keys", "get-tag-values"},
}
_AWS_BLOCKED_OPTIONS = {
    "--ca-bundle", "--cli-auto-prompt", "--cli-binary-format", "--cli-input-json",
    "--cli-input-yaml", "--debug", "--endpoint-url", "--no-verify-ssl", "--no-sign-request",
    "--no-cli-auto-prompt", "--profile",
}
_AWS_REGION_PATTERN = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")

AWS_CLI_TIMEOUT = int(os.getenv("AWS_CLI_MAX_EXECUTION_TIME", "30"))
KUBECTL_TIMEOUT = int(os.getenv("KUBECTL_MAX_EXECUTION_TIME", "45"))
JQ_TIMEOUT = 10

RESTRICT_KUBECTL_SECRETS = os.getenv("RESTRICT_KUBECTL_SECRETS", "true").lower() == "true"
RESTRICT_KUBECTL_PROXY = os.getenv("RESTRICT_KUBECTL_PROXY", "true").lower() == "true"
RESTRICT_KUBECTL_EXEC = os.getenv("RESTRICT_KUBECTL_EXEC", "false").lower() == "true"
RESTRICT_KUBECTL_ATTACH = os.getenv("RESTRICT_KUBECTL_ATTACH", "false").lower() == "true"
RESTRICT_KUBECTL_CP = os.getenv("RESTRICT_KUBECTL_CP", "false").lower() == "true"
RESTRICT_KUBECTL_PORT_FORWARD = os.getenv("RESTRICT_KUBECTL_PORT_FORWARD", "false").lower() == "true"

MAX_OUTPUT_SIZE = int(os.getenv("AWS_CLI_MAX_OUTPUT_SIZE", "20000"))
MAX_CONCURRENT_AWS_CALLS = int(os.getenv("MAX_CONCURRENT_AWS_CALLS", "10"))
MAX_CONCURRENT_KUBECTL_CALLS = int(os.getenv("MAX_CONCURRENT_KUBECTL_CALLS", "5"))

_aws_cli_semaphore: asyncio.Semaphore
_kubectl_semaphore: asyncio.Semaphore

logger = logging.getLogger(__name__)

_SUPPORTED_CREDENTIAL_SOURCES = {
    "Environment",
    "EcsContainer",
    "Ec2InstanceMetadata",
}


# ---------------------------------------------------------------------------
# AWS profile setup
# ---------------------------------------------------------------------------

def _credential_source() -> Optional[str]:
    """Return an explicit or detected AWS CLI credential source.

    EKS Pod Identity exposes credentials through the standard container
    credential endpoint, which the AWS CLI names ``EcsContainer``. An explicit
    ``AWS_CREDENTIAL_SOURCE`` takes precedence over automatic detection.
    Returning None lets profile setup select IRSA or the Environment fallback.
    """
    configured = os.getenv("AWS_CREDENTIAL_SOURCE", "").strip()
    if configured:
        if configured not in _SUPPORTED_CREDENTIAL_SOURCES:
            supported = ", ".join(sorted(_SUPPORTED_CREDENTIAL_SOURCES))
            raise ValueError(
                f"Unsupported AWS_CREDENTIAL_SOURCE '{configured}'. "
                f"Expected one of: {supported}."
            )
        return configured

    if any(
        os.getenv(name, "").strip()
        for name in ("AWS_CONTAINER_CREDENTIALS_FULL_URI", "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI")
    ):
        return "EcsContainer"

    return None


def _single_line_env(name: str) -> str:
    """Read a config value while preventing AWS config-file injection."""
    value = os.getenv(name, "").strip()
    if "\n" in value or "\r" in value:
        raise ValueError(f"{name} must be a single-line value.")
    return value


def _setup_aws_profiles() -> list[dict]:
    """Read AWS_ACCOUNT_LIST and write ~/.aws/config with assume-role profiles."""
    aws_account_list = os.getenv("AWS_ACCOUNT_LIST", "")
    if not aws_account_list:
        return []

    accounts = []
    for entry in aws_account_list.split(","):
        entry = entry.strip()
        if not entry:
            continue
        if ":" in entry:
            name, account_id = entry.split(":", 1)
            accounts.append({"name": name.strip(), "id": account_id.strip()})
        else:
            accounts.append({"name": entry, "id": entry})

    if not accounts:
        return []

    cross_account_role = os.getenv("CROSS_ACCOUNT_ROLE_NAME", "caipe-read-only")
    sections = ["# AUTO-GENERATED PROFILES FROM AWS_ACCOUNT_LIST\n"]
    credential_source = _credential_source()
    web_identity_role = ""
    web_identity_token_file = ""
    if credential_source is None:
        web_identity_role = _single_line_env("AWS_ROLE_ARN")
        web_identity_token_file = _single_line_env("AWS_WEB_IDENTITY_TOKEN_FILE")
        if bool(web_identity_role) != bool(web_identity_token_file):
            raise ValueError("AWS_ROLE_ARN and AWS_WEB_IDENTITY_TOKEN_FILE must be set together for IRSA.")

    # Prefer the selected/container provider when legacy IRSA settings coexist.
    use_web_identity = credential_source is None and bool(web_identity_role and web_identity_token_file)

    if use_web_identity:
        if os.getenv("AWS_WEB_IDENTITY_TOKEN_FILE", "") != web_identity_token_file:
            raise ValueError("AWS_WEB_IDENTITY_TOKEN_FILE must not start or end with whitespace.")
        if any(acc["name"] == "mcp-workload-identity" for acc in accounts):
            raise ValueError("AWS_ACCOUNT_LIST name 'mcp-workload-identity' is reserved when IRSA is used.")
        sections.append(
            "[profile mcp-workload-identity]\n"
            f"role_arn = {web_identity_role}\n"
            f"web_identity_token_file = {web_identity_token_file}\n"
            "role_session_name = mcp-aws\n"
        )
    else:
        credential_source = credential_source or "Environment"

    for acc in accounts:
        profile = (
            f"[profile {acc['name']}]\n"
            f"role_arn = arn:aws:iam::{acc['id']}:role/{cross_account_role}\n"
        )
        if use_web_identity:
            profile += "source_profile = mcp-workload-identity\n"
        else:
            profile += f"credential_source = {credential_source}\n"
        sections.append(profile)

    aws_config_dir = os.path.expanduser("~/.aws")
    os.makedirs(aws_config_dir, exist_ok=True)
    with open(os.path.join(aws_config_dir, "config"), "w", encoding="utf-8") as fh:
        fh.write("\n".join(sections))

    source_type = "WebIdentity" if use_web_identity else credential_source
    logger.info(
        "Generated AWS profiles for %d accounts using %s: %s",
        len(accounts),
        source_type,
        [a["name"] for a in accounts],
    )
    return accounts


@functools.lru_cache(maxsize=None)
def _get_configured_profiles() -> list[str]:
    """Return profile names from AWS_ACCOUNT_LIST. Cached after first call."""
    return [a["name"] for a in _setup_aws_profiles()]


# ---------------------------------------------------------------------------
# AWS CLI tool
# ---------------------------------------------------------------------------

def _parse_aws_command(command: str) -> list[str]:
    if any(char in command for char in ("\r", "\n", "\x00")):
        raise ValueError("Command must be a single line of text.")
    for char in [";", "|", "&", "`", "$", "<", ">", "\\"]:
        if char in command:
            raise ValueError(f"Command contains shell character '{char}'. Use --query for filtering.")
    try:
        parts = shlex.split(command)
    except ValueError:
        raise ValueError("Command contains invalid quoting.") from None
    if len(parts) < 2 or parts[1] not in _AWS_READ_OPERATIONS.get(parts[0], ()):
        raise ValueError("Only supported AWS read operations are allowed.")
    for index, argument in enumerate(parts[2:], start=2):
        option, separator, value = argument.partition("=")
        blocked_option = option.startswith("--") and any(
            blocked.startswith(option) for blocked in _AWS_BLOCKED_OPTIONS
        )
        if argument == "--" or option.startswith("--cli-input-") or blocked_option:
            raise ValueError("AWS CLI configuration overrides are disabled.")
        if "file://" in argument.lower() or "fileb://" in argument.lower():
            raise ValueError("AWS CLI local file arguments are disabled.")
        if option.startswith("--") and "--region".startswith(option):
            if option != "--region":
                raise ValueError("Use the full --region option.")
            region_value = value if separator else (parts[index + 1] if index + 1 < len(parts) else "")
            if not _AWS_REGION_PATTERN.fullmatch(region_value):
                raise ValueError("Invalid AWS region.")
    return parts


async def aws_cli_execute(
    command: str,
    profile: str,
    region: Optional[str] = None,
    output_format: Optional[str] = "json",
    jq_filter: Optional[str] = None,
) -> str:
    """
    Execute an AWS CLI read-only command against a specific AWS account.

    The 'aws' prefix must be omitted — pass only the service and subcommand.
    Supports an allowlist of AWS inventory and read-only operations.

    Args:
        command: AWS CLI command without the 'aws' prefix.
            Examples: 'ec2 describe-instances', 's3 ls', 'iam list-roles',
            'eks list-clusters --region us-west-2'.
        profile: AWS profile name for the target account. REQUIRED — when the
            user asks for 'all accounts', make separate calls with each profile.
            If AWS_ACCOUNT_LIST is not configured, pass an empty string to use
            environment-variable credentials directly.
        region: AWS region override. Defaults to AWS_REGION / AWS_DEFAULT_REGION
            environment variable, or 'us-west-2' if neither is set.
        output_format: CLI output format — json (default), text, table, or yaml.
        jq_filter: Optional jq expression applied to JSON output. Useful for
            extracting specific fields, e.g.
            '.Reservations[].Instances[] | {ID: .InstanceId, State: .State.Name}'.
    """
    try:
        parts = _parse_aws_command(command)
    except ValueError as exc:
        logger.warning("AWS CLI command validation failed: %s", exc)
        return f"❌ Command validation failed: {exc}"

    aws_region = region or os.getenv("AWS_REGION", os.getenv("AWS_DEFAULT_REGION", "us-west-2"))
    if not _AWS_REGION_PATTERN.fullmatch(aws_region):
        return "❌ Command validation failed: Invalid AWS region."
    output_fmt = "json" if jq_filter else (output_format if output_format in ["json", "text", "table", "yaml"] else "json")

    configured_profiles = _get_configured_profiles()
    if (configured_profiles or profile) and profile not in configured_profiles:
        return "❌ Command validation failed: Select a configured AWS profile."
    argv = ["aws"]
    if configured_profiles and profile:
        argv.append(f"--profile={profile}")
    argv.extend(parts)
    if not any(part == "--region" or part.startswith("--region=") for part in parts):
        argv.append(f"--region={aws_region}")
    argv.extend(["--output", output_fmt])

    async with _aws_cli_semaphore:
        try:
            process = await asyncio.create_subprocess_exec(
                *argv,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                env={**os.environ, "AWS_PAGER": "", "AWS_CLI_AUTO_PROMPT": "off"},
            )
            try:
                stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=AWS_CLI_TIMEOUT)
            except asyncio.TimeoutError:
                process.kill()
                await process.wait()
                return f"❌ Command timed out after {AWS_CLI_TIMEOUT} seconds."

            stdout_str = stdout.decode("utf-8", errors="replace")
            stderr_str = stderr.decode("utf-8", errors="replace")

            if process.returncode != 0:
                return f"❌ Command failed (exit {process.returncode}):\n{stderr_str or stdout_str}"

            if jq_filter and stdout_str:
                stdout_str = await _apply_jq(stdout_str, jq_filter)

            if len(stdout_str) > MAX_OUTPUT_SIZE:
                stdout_str = stdout_str[:MAX_OUTPUT_SIZE] + f"\n\n... [Truncated. Total: {len(stdout_str)} chars]"

            return stdout_str or "✅ Command completed (no output)."

        except FileNotFoundError:
            return "❌ AWS CLI not found. Ensure it is installed in the container."
        except Exception as exc:
            logger.error("AWS CLI execution error: %s", exc)
            return f"❌ Error: {exc}"


async def _apply_jq(data: str, jq_filter: str) -> str:
    """Apply a jq filter to JSON data, returning the filtered result or a warning."""
    with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False) as fh:
        fh.write(data)
        tmp = fh.name

    try:
        jq_path = shutil.which("jq")
        if jq_path is None:
            raise FileNotFoundError("jq is not installed")
        # Imports are only valid at the top level of the jq program.
        expression = f"(\n{jq_filter}\n)"
        proc = await asyncio.create_subprocess_exec(
            jq_path, "--", expression, tmp,
            env={},
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            jq_out, jq_err = await asyncio.wait_for(proc.communicate(), timeout=JQ_TIMEOUT)
        except asyncio.TimeoutError:
            proc.kill()
            await proc.wait()
            return f"⚠️ jq filter timed out, showing raw output:\n\n{data}"
        if proc.returncode == 0:
            return jq_out.decode("utf-8", errors="replace")
        err = jq_err.decode("utf-8", errors="replace")
        logger.warning("jq filter failed: %s", err)
        return f"⚠️ jq filter failed ({err}), showing raw output:\n\n{data}"
    except Exception as exc:
        logger.warning("jq processing error: %s", exc)
        return f"⚠️ jq processing failed ({exc}), showing raw output:\n\n{data}"
    finally:
        try:
            os.unlink(tmp)
        except Exception:
            pass


# ---------------------------------------------------------------------------
# kubectl restriction helpers
# ---------------------------------------------------------------------------

def _validate_kubectl_command(kubectl_command: str) -> tuple[bool, str]:
    stripped = kubectl_command.strip()
    checks = [
        (RESTRICT_KUBECTL_SECRETS,
         [r"^\s*get\s+secrets?(\s|/|$)", r"^\s*describe\s+secrets?(\s|/|$)"],
         "kubectl get/describe secret(s) is blocked to prevent secret data from reaching the LLM."),
        (RESTRICT_KUBECTL_PROXY,
         [r"^\s*proxy(\s|$)"],
         "kubectl proxy is blocked — it exposes the entire Kubernetes API server."),
        (RESTRICT_KUBECTL_EXEC,
         [r"^\s*exec(\s|$)"],
         "kubectl exec is blocked — it provides shell access inside pods."),
        (RESTRICT_KUBECTL_ATTACH,
         [r"^\s*attach(\s|$)"],
         "kubectl attach is blocked — it attaches to a running process."),
        (RESTRICT_KUBECTL_CP,
         [r"^\s*cp(\s|$)"],
         "kubectl cp is blocked — it can copy files out of pods."),
        (RESTRICT_KUBECTL_PORT_FORWARD,
         [r"^\s*port-forward(\s|$)"],
         "kubectl port-forward is blocked — it tunnels internal services."),
    ]
    for enabled, patterns, message in checks:
        if enabled:
            for pat in patterns:
                if re.search(pat, stripped, re.IGNORECASE):
                    return False, message
    return True, ""


def _redact_json_secrets(obj):
    """Recursively redact Secret .data fields from parsed JSON."""
    if isinstance(obj, dict):
        if obj.get("kind") == "Secret" and "data" in obj:
            redacted = dict(obj)
            redacted["data"] = {k: "[REDACTED]" for k in obj["data"]}
            return redacted, True
        new_obj, was_redacted = {}, False
        for k, v in obj.items():
            new_v, r = _redact_json_secrets(v)
            new_obj[k] = new_v
            was_redacted = was_redacted or r
        return (new_obj if was_redacted else obj), was_redacted
    if isinstance(obj, list):
        new_list, was_redacted = [], False
        for item in obj:
            new_item, r = _redact_json_secrets(item)
            new_list.append(new_item)
            was_redacted = was_redacted or r
        return (new_list if was_redacted else obj), was_redacted
    return obj, False


def _sanitize_kubectl_output(output: str) -> str:
    """Redact Secret data values from kubectl output before returning to the LLM."""
    if not output or not RESTRICT_KUBECTL_SECRETS:
        return output
    try:
        parsed = json.loads(output)
        redacted, was_redacted = _redact_json_secrets(parsed)
        if was_redacted:
            logger.warning("Secret data found in kubectl output — redacting.")
            return json.dumps(redacted, indent=2)
        return output
    except (json.JSONDecodeError, ValueError):
        pass

    # Fall back to line-by-line YAML sanitization
    lines = output.split("\n")
    result: list[str] = []
    in_secret = in_data = False
    data_indent = -1
    for line in lines:
        stripped = line.strip()
        if stripped == "kind: Secret":
            in_secret, in_data, data_indent = True, False, -1
            result.append(line)
            continue
        if in_secret and re.match(r"^kind:\s+\S", stripped) and stripped != "kind: Secret":
            in_secret = in_data = False
            data_indent = -1
        if in_secret and stripped == "data:":
            in_data = True
            data_indent = len(line) - len(line.lstrip())
            result.append(line)
            continue
        if in_data and stripped:
            current_indent = len(line) - len(line.lstrip())
            if current_indent > data_indent and ":" in stripped:
                key = stripped.split(":", 1)[0]
                result.append(f"{' ' * current_indent}{key}: [REDACTED]")
                continue
            elif current_indent <= data_indent:
                in_data = False
        result.append(line)
    return "\n".join(result)


# ---------------------------------------------------------------------------
# EKS kubectl tool
# ---------------------------------------------------------------------------

async def eks_kubectl_execute(
    cluster_name: str,
    kubectl_command: str,
    profile: str,
    region: Optional[str] = None,
) -> str:
    """
    Execute a kubectl command against an Amazon EKS cluster.

    The tool automatically handles kubeconfig setup via
    'aws eks update-kubeconfig' and cleans up the temporary file afterwards.
    Secret data is redacted from all output before returning to the LLM.

    Blocked (configurable via env vars):
      - get/describe secret(s)  — RESTRICT_KUBECTL_SECRETS (default: true)
      - proxy                   — RESTRICT_KUBECTL_PROXY   (default: true)
      - exec / attach / cp / port-forward — default: false (opt-in)

    Args:
        cluster_name: EKS cluster name, e.g. 'eks-gitops-1'.
        kubectl_command: kubectl subcommand without the 'kubectl' prefix.
            Examples: 'get nodes', 'get pods -n kube-system --all-namespaces',
            'describe node <name>', 'logs <pod> -n <ns> --tail 100',
            'top nodes', 'get events --sort-by=.lastTimestamp'.
        profile: AWS profile name for the account containing the cluster.
            Pass an empty string to use environment-variable credentials.
        region: AWS region where the cluster resides. Defaults to the profile
            default or AWS_REGION / AWS_DEFAULT_REGION env var.
    """
    is_valid, error_msg = _validate_kubectl_command(kubectl_command)
    if not is_valid:
        return f"❌ Command blocked: {error_msg}"

    logger.info("EKS kubectl: cluster=%s profile=%s command='%s'", cluster_name, profile, kubectl_command)

    async with _kubectl_semaphore:
        loop = asyncio.get_event_loop()
        return await loop.run_in_executor(None, _run_kubectl, cluster_name, kubectl_command, profile, region)


def _run_kubectl(cluster_name: str, kubectl_command: str, profile: str, region: Optional[str]) -> str:
    """Synchronous kubectl execution (run in executor to avoid blocking the event loop)."""
    import subprocess

    kubeconfig_path = None
    try:
        tmp = tempfile.NamedTemporaryFile(mode="w", delete=False, suffix=".kubeconfig")
        kubeconfig_path = tmp.name
        tmp.close()

        update_cmd = ["aws", "eks", "update-kubeconfig", "--name", cluster_name, "--kubeconfig", kubeconfig_path]
        if _get_configured_profiles() and profile:
            update_cmd.extend(["--profile", profile])
        if region:
            update_cmd.extend(["--region", region])

        update_result = subprocess.run(update_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                       timeout=KUBECTL_TIMEOUT, check=False)
        if update_result.returncode != 0:
            err = update_result.stderr.decode("utf-8") if update_result.stderr else "Unknown error"
            _safe_unlink(kubeconfig_path)
            return f"❌ Failed to configure kubectl for cluster {cluster_name}: {err}"

        kubectl_parts = ["kubectl"] + shlex.split(kubectl_command)
        env = {**os.environ, "KUBECONFIG": kubeconfig_path}

        kubectl_result = subprocess.run(kubectl_parts, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                        env=env, timeout=KUBECTL_TIMEOUT, check=False)
        _safe_unlink(kubeconfig_path)

        output = kubectl_result.stdout.decode("utf-8") if kubectl_result.stdout else ""
        err_output = kubectl_result.stderr.decode("utf-8") if kubectl_result.stderr else ""

        if kubectl_result.returncode != 0:
            return f"❌ kubectl command failed:\n{err_output}"

        if len(output) > MAX_OUTPUT_SIZE:
            output = output[:MAX_OUTPUT_SIZE] + f"\n\n⚠️ Truncated (original: {len(output)} bytes)"

        output = _sanitize_kubectl_output(output)
        return f"✅ kubectl {kubectl_command}\n\n{output}"

    except subprocess.TimeoutExpired:
        _safe_unlink(kubeconfig_path)
        return f"❌ Command timed out after {KUBECTL_TIMEOUT} seconds."
    except Exception as exc:
        _safe_unlink(kubeconfig_path)
        logger.error("kubectl execution error: %s", exc, exc_info=True)
        return f"❌ Error: {exc}"


def _safe_unlink(path: Optional[str]) -> None:
    if path:
        try:
            os.unlink(path)
        except Exception as exc:
            logger.debug("Could not remove temp file %s: %s", path, exc)


# ---------------------------------------------------------------------------
# Server entry point
# ---------------------------------------------------------------------------

def main():
    load_dotenv()

    logging.basicConfig(level=logging.DEBUG)
    logging.getLogger("sse_starlette.sse").setLevel(logging.INFO)
    logging.getLogger("mcp.server.lowlevel.server").setLevel(logging.INFO)

    MCP_MODE = os.getenv("MCP_MODE", "STDIO")
    MCP_HOST = os.getenv("MCP_HOST", "localhost")
    MCP_PORT = int(os.getenv("MCP_PORT", "8000"))
    SERVER_NAME = os.getenv("SERVER_NAME", "AWS")

    logger.info("Starting %s MCP server in %s mode on %s:%s", SERVER_NAME, MCP_MODE, MCP_HOST, MCP_PORT)

    # Initialize semaphores now that the event loop exists
    global _aws_cli_semaphore, _kubectl_semaphore
    _aws_cli_semaphore = asyncio.Semaphore(MAX_CONCURRENT_AWS_CALLS)
    _kubectl_semaphore = asyncio.Semaphore(MAX_CONCURRENT_KUBECTL_CALLS)

    # Configure cross-account profiles if AWS_ACCOUNT_LIST is set
    accounts = _setup_aws_profiles()
    if accounts:
        logger.info("Configured AWS profiles: %s", [a["name"] for a in accounts])

    mcp = FastMCP(f"{SERVER_NAME} MCP Server")
    mcp.tool()(aws_cli_execute)
    mcp.tool()(eks_kubectl_execute)

    if MCP_MODE.lower() in ["sse", "http"]:
        mcp.run(transport=MCP_MODE.lower(), host=MCP_HOST, port=MCP_PORT)
    else:
        mcp.run(transport=MCP_MODE.lower())


if __name__ == "__main__":
    main()
