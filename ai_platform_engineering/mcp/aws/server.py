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
RESTRICT_KUBECTL_EXEC = os.getenv("RESTRICT_KUBECTL_EXEC", "true").lower() == "true"
RESTRICT_KUBECTL_ATTACH = os.getenv("RESTRICT_KUBECTL_ATTACH", "true").lower() == "true"
RESTRICT_KUBECTL_CP = os.getenv("RESTRICT_KUBECTL_CP", "true").lower() == "true"
RESTRICT_KUBECTL_PORT_FORWARD = os.getenv("RESTRICT_KUBECTL_PORT_FORWARD", "true").lower() == "true"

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

# Read-only verbs, and the subcommands allowed for verbs that also have
# mutating subcommands. Anything else (apply, delete, config, plugins, …) is
# refused before kubectl starts.
_KUBECTL_READ_VERBS: dict[str, frozenset[str] | None] = {
    "api-resources": None,
    "api-versions": None,
    "auth": frozenset({"can-i", "whoami"}),
    "describe": None,
    "events": None,
    "explain": None,
    "get": None,
    "logs": None,
    "rollout": frozenset({"history", "status"}),
    "top": None,
    "version": None,
}

# Long flags accepted with read verbs, mapped to whether they take a value.
# Connection, credential, impersonation, file-input and logging flags are
# deliberately absent: the tool owns the cluster target and credentials.
_KUBECTL_READ_FLAGS: dict[str, bool] = {
    "all-containers": False, "all-namespaces": False, "api-group": True, "api-version": True, "chunk-size": True,
    "container": True, "containers": False, "field-selector": True, "for": True, "ignore-not-found": False,
    "label-columns": True, "limit-bytes": True, "list": False, "max-log-requests": True,
    "namespace": True, "namespaced": False, "no-headers": False, "output": True,
    "prefix": False, "previous": False, "quiet": False, "recursive": False,
    "request-timeout": True, "revision": True, "selector": True, "show-kind": False,
    "show-labels": False, "show-managed-fields": False, "since": True, "since-time": True,
    "sort-by": True, "subresource": True, "sum": False, "tail": True, "timestamps": False,
    "types": True, "verbs": True,
}
_KUBECTL_READ_SHORT_VALUE_FLAGS = {"L": "label-columns", "c": "container", "l": "selector", "n": "namespace", "o": "output"}
_KUBECTL_READ_SHORT_BOOL_FLAGS = {"A": "all-namespaces", "p": "previous"}

# Flags refused even for verbs an operator opts into, because they redirect
# the API server, replace credentials, impersonate, or read or write local files.
_KUBECTL_BLOCKED_FLAGS = frozenset({
    "alsologtostderr", "as", "as-group", "as-uid", "cache-dir", "certificate-authority",
    "client-certificate", "client-key", "cluster", "context", "filename", "insecure-skip-tls-verify",
    "insecure-skip-tls-verify-backend", "kubeconfig", "kuberc", "kustomize", "log-dir", "log-file",
    "log-file-max-size", "logtostderr", "one-output", "password", "profile", "profile-output", "raw",
    "server", "skip-headers", "skip-log-headers", "stderrthreshold", "tls-server-name", "token",
    "user", "username", "v", "vmodule",
})
# Short flags for opted-in verbs: bool shorthands may be combined (-it); a
# value shorthand consumes the rest of the token or the next argument.
_KUBECTL_OPT_IN_SHORT_BOOL_FLAGS = frozenset("iqt")
_KUBECTL_OPT_IN_SHORT_VALUE_FLAGS = frozenset("cn")

_EKS_CLUSTER_NAME_PATTERN = re.compile(r"[0-9A-Za-z][0-9A-Za-z_-]{0,99}")
_KUBECTL_SECRET_RESOURCES = frozenset({"secret", "secrets"})


def _kubectl_opt_in_verbs() -> dict[str, tuple[bool, str]]:
    return {
        "attach": (RESTRICT_KUBECTL_ATTACH, "kubectl attach is blocked — it attaches to a running process."),
        "cp": (RESTRICT_KUBECTL_CP, "kubectl cp is blocked — it can copy files out of pods."),
        "exec": (RESTRICT_KUBECTL_EXEC, "kubectl exec is blocked — it provides shell access inside pods."),
        "port-forward": (RESTRICT_KUBECTL_PORT_FORWARD, "kubectl port-forward is blocked — it tunnels internal services."),
        "proxy": (RESTRICT_KUBECTL_PROXY, "kubectl proxy is blocked — it exposes the entire Kubernetes API server."),
    }


def _names_secret_resource(argument: str) -> bool:
    """True when a resource argument such as 'secrets', 'secret/x' or 'pods,secrets.v1' names Secrets."""
    for resource in argument.split(","):
        kind = resource.split("/", 1)[0].split(".", 1)[0].strip().lower()
        if kind in _KUBECTL_SECRET_RESOURCES:
            return True
    return False


def _check_kubectl_output_format(value: str) -> None:
    # *-file formats (jsonpath-file, go-template-file, …) read local files.
    if "file" in value.lower():
        raise ValueError("kubectl output formats that read local files are disabled.")


def _parse_read_kubectl_arguments(verb: str, arguments: list[str]) -> None:
    positionals: list[str] = []
    index = 0
    while index < len(arguments):
        argument = arguments[index]
        index += 1
        if argument == "--":
            raise ValueError("kubectl argument separator '--' is not supported for read commands.")
        if argument.startswith("--"):
            name, separator, value = argument[2:].partition("=")
            takes_value = _KUBECTL_READ_FLAGS.get(name)
            if takes_value is None:
                raise ValueError(f"kubectl flag '--{name}' is not supported.")
            if takes_value and not separator:
                if index >= len(arguments):
                    raise ValueError(f"kubectl flag '--{name}' requires a value.")
                value = arguments[index]
                index += 1
            if name == "output":
                _check_kubectl_output_format(value)
            continue
        if argument.startswith("-") and len(argument) > 1:
            short = argument[1]
            rest = argument[2:]
            if short in _KUBECTL_READ_SHORT_BOOL_FLAGS and not rest:
                continue
            if short not in _KUBECTL_READ_SHORT_VALUE_FLAGS:
                raise ValueError(f"kubectl flag '{argument}' is not supported; use its long form.")
            value = rest.removeprefix("=")
            if not rest:
                if index >= len(arguments):
                    raise ValueError(f"kubectl flag '-{short}' requires a value.")
                value = arguments[index]
                index += 1
            if short == "o":
                _check_kubectl_output_format(value)
            continue
        positionals.append(argument)

    if RESTRICT_KUBECTL_SECRETS and verb in {"get", "describe"} and any(map(_names_secret_resource, positionals)):
        raise ValueError("kubectl get/describe secret(s) is blocked to prevent secret data from reaching the LLM.")


def _check_opt_in_kubectl_arguments(arguments: list[str]) -> None:
    index = 0
    while index < len(arguments):
        argument = arguments[index]
        index += 1
        if argument == "--":
            return  # Remaining arguments belong to the container command.
        if argument.startswith("--"):
            name = argument[2:].partition("=")[0]
            if name in _KUBECTL_BLOCKED_FLAGS:
                raise ValueError(f"kubectl flag '--{name}' is disabled.")
            if name == "output":
                raise ValueError("kubectl flag '--output' is not supported here.")
            continue
        if argument.startswith("-") and len(argument) > 1:
            for position, short in enumerate(argument[1:], start=1):
                if short in _KUBECTL_OPT_IN_SHORT_VALUE_FLAGS:
                    if position == len(argument) - 1:
                        index += 1  # The value is the next argument.
                    break
                if short not in _KUBECTL_OPT_IN_SHORT_BOOL_FLAGS:
                    raise ValueError(f"kubectl flag '{argument}' is not supported; use its long form.")


def _parse_kubectl_command(kubectl_command: str) -> list[str]:
    """Split and validate a kubectl subcommand; raise ValueError when it is refused."""
    if any(char in kubectl_command for char in ("\r", "\n", "\x00")):
        raise ValueError("Command must be a single line of text.")
    try:
        parts = shlex.split(kubectl_command)
    except ValueError:
        raise ValueError("Command contains invalid quoting.") from None
    if not parts:
        raise ValueError("Empty command provided.")

    verb = parts[0]
    opt_in = _kubectl_opt_in_verbs().get(verb)
    if opt_in is not None:
        restricted, message = opt_in
        if restricted:
            raise ValueError(message)
        _check_opt_in_kubectl_arguments(parts[1:])
        return parts

    if verb not in _KUBECTL_READ_VERBS:
        raise ValueError("Only supported read-only kubectl commands are allowed.")
    subcommands = _KUBECTL_READ_VERBS[verb]
    arguments = parts[1:]
    if subcommands is not None:
        if not arguments or arguments[0] not in subcommands:
            raise ValueError(f"Only 'kubectl {verb} {'|'.join(sorted(subcommands))}' is allowed.")
        arguments = arguments[1:]
    _parse_read_kubectl_arguments(verb, arguments)
    return parts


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

    Supports read-only commands: get, describe, logs, top, events, explain,
    api-resources, api-versions, version, auth can-i/whoami and
    rollout status/history. Connection, credential, impersonation and
    local-file flags are refused.

    Blocked (configurable via env vars):
      - get/describe secret(s)  — RESTRICT_KUBECTL_SECRETS (default: true)
      - proxy                   — RESTRICT_KUBECTL_PROXY   (default: true)
      - exec / attach / cp / port-forward — RESTRICT_KUBECTL_* (default: true)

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
    try:
        kubectl_args = _parse_kubectl_command(kubectl_command)
    except ValueError as exc:
        logger.warning("kubectl command validation failed: %s", exc)
        return f"❌ Command blocked: {exc}"
    if not _EKS_CLUSTER_NAME_PATTERN.fullmatch(cluster_name):
        return "❌ Command blocked: Invalid EKS cluster name."
    if region is not None and not _AWS_REGION_PATTERN.fullmatch(region):
        return "❌ Command blocked: Invalid AWS region."
    configured_profiles = _get_configured_profiles()
    if (configured_profiles or profile) and profile not in configured_profiles:
        return "❌ Command blocked: Select a configured AWS profile."

    logger.info("EKS kubectl: cluster=%s profile=%s command='%s'", cluster_name, profile, kubectl_command)

    async with _kubectl_semaphore:
        loop = asyncio.get_event_loop()
        return await loop.run_in_executor(None, _run_kubectl, cluster_name, kubectl_args, profile, region)


def _run_kubectl(cluster_name: str, kubectl_args: list[str], profile: str, region: Optional[str]) -> str:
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

        kubectl_parts = ["kubectl", *kubectl_args]
        env = {**os.environ, "KUBECONFIG": kubeconfig_path}

        kubectl_result = subprocess.run(kubectl_parts, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                        env=env, timeout=KUBECTL_TIMEOUT, check=False)
        _safe_unlink(kubeconfig_path)

        output = kubectl_result.stdout.decode("utf-8") if kubectl_result.stdout else ""
        err_output = kubectl_result.stderr.decode("utf-8") if kubectl_result.stderr else ""

        if kubectl_result.returncode != 0:
            return f"❌ kubectl command failed:\n{err_output}"

        # Redact before truncating: a truncated JSON document no longer parses.
        output = _sanitize_kubectl_output(output)
        if len(output) > MAX_OUTPUT_SIZE:
            output = output[:MAX_OUTPUT_SIZE] + f"\n\n⚠️ Truncated (original: {len(output)} bytes)"

        return f"✅ kubectl {shlex.join(kubectl_args)}\n\n{output}"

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
