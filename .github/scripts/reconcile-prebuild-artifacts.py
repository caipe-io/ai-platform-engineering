#!/usr/bin/env python3
"""Render the managed PR prebuild comment from status artifacts."""

from __future__ import annotations

import http.client
import io
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
import zipfile
import zlib
from datetime import datetime, timezone
from typing import Any


API_ROOT = "https://api.github.com"
STATUS_LABELS = {
    "building": "Build in process",
    "published": "Published",
    "failed": "Failed",
}
DOWNLOAD_ATTEMPTS = 5
DOWNLOAD_RETRY_SECONDS = 2
LOAD_ATTEMPTS = 3
LOAD_RETRY_SECONDS = 2
USER_AGENT = "prebuild-artifact-comment-reconciler"
MAX_STATUS_BYTES = 64 * 1024
MAX_ARCHIVE_BYTES = 1024 * 1024
PRODUCER_WORKFLOWS = {
    f".github/workflows/prebuild-{name}.yml"
    for name in (
        "mcp-servers", "caipe-ui", "audit-service", "scheduler",
        "skill-scanner", "dynamic-agents", "slack-bot", "webex-bot", "rag",
        "openfga-authz-bridge", "autonomous-agents", "helm",
    )
}


class ApiError(RuntimeError):
    def __init__(self, method: str, url: str, status: int, details: str):
        self.method = method
        self.url = url
        self.status = status
        self.details = details
        super().__init__(f"GitHub API {method} {url} failed: {status} {details}")


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> urllib.request.Request | None:
        return None


def env(name: str) -> str:
    value = os.environ.get(name, "")
    if not value:
        raise SystemExit(f"Missing required environment variable: {name}")
    return value


REPO = env("GITHUB_REPOSITORY")
DEFAULT_BRANCH = env("DEFAULT_BRANCH")
COMMENT_AUTHOR = env("COMMENT_APP_SLUG") + "[bot]"
TOKEN = env("GITHUB_TOKEN")
PR_NUMBER = env("PR_NUMBER")
HEAD_SHA = env("HEAD_SHA")
if not re.fullmatch(r"[1-9][0-9]*", PR_NUMBER) or not re.fullmatch(r"[0-9a-f]{40}", HEAD_SHA):
    raise SystemExit("Invalid PR number or head SHA")
MARKER = f"<!-- prebuild-artifacts pr={PR_NUMBER} sha={HEAD_SHA} -->"
MARKER_PREFIX = f"<!-- prebuild-artifacts pr={PR_NUMBER} sha="


def api(
    method: str,
    path_or_url: str,
    payload: dict[str, Any] | None = None,
    binary: bool = False,
) -> Any:
    url = path_or_url if path_or_url.startswith("http") else f"{API_ROOT}{path_or_url}"
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {TOKEN}",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": USER_AGENT,
    }
    if payload is not None:
        headers["Content-Type"] = "application/json"

    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request) as response:
            body = response.read()
    except urllib.error.HTTPError as error:
        details = error.read().decode("utf-8", errors="replace")
        raise ApiError(method, url, error.code, details) from error
    except urllib.error.URLError as error:
        raise ApiError(method, url, 0, str(error.reason)) from error

    if binary:
        return body
    if not body:
        return None
    return json.loads(body.decode("utf-8"))


def download_artifact_archive(artifact_id: Any) -> bytes:
    url = f"{API_ROOT}/repos/{REPO}/actions/artifacts/{artifact_id}/zip"
    request = urllib.request.Request(
        url,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {TOKEN}",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": USER_AGENT,
        },
        method="GET",
    )
    opener = urllib.request.build_opener(NoRedirectHandler)

    try:
        with opener.open(request) as response:
            return read_archive(response)
    except urllib.error.HTTPError as error:
        if error.code not in {301, 302, 303, 307, 308}:
            details = error.read().decode("utf-8", errors="replace")
            raise ApiError("GET", url, error.code, details) from error

        location = error.headers.get("Location")
        if not location:
            raise ApiError("GET", url, error.code, "Redirect did not include a Location header") from error
    except urllib.error.URLError as error:
        raise ApiError("GET", url, 0, str(error.reason)) from error

    blob_request = urllib.request.Request(
        location,
        headers={"User-Agent": USER_AGENT},
        method="GET",
    )
    try:
        with urllib.request.urlopen(blob_request) as response:
            return read_archive(response)
    except urllib.error.HTTPError as error:
        details = error.read().decode("utf-8", errors="replace")
        raise ApiError("GET", location, error.code, details) from error
    except urllib.error.URLError as error:
        raise ApiError("GET", location, 0, str(error.reason)) from error


def read_archive(response: Any) -> bytes:
    try:
        archive = response.read(MAX_ARCHIVE_BYTES + 1)
    except (OSError, http.client.IncompleteRead) as error:
        raise ApiError("GET", "artifact archive", 0, "Interrupted download") from error
    if len(archive) > MAX_ARCHIVE_BYTES:
        raise ValueError("Status archive exceeds size limit")
    return archive


def parse_time(value: str | None) -> datetime:
    if not value:
        return datetime.min.replace(tzinfo=timezone.utc)
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return datetime.min.replace(tzinfo=timezone.utc)


def list_runs(query: str) -> list[dict[str, Any]]:
    """Fail closed if a filtered GitHub search would truncate the run history."""
    runs: list[dict[str, Any]] = []
    for page in range(1, 11):
        data = api("GET", f"/repos/{REPO}/actions/{query}&per_page=100&page={page}")
        batch = data["workflow_runs"]
        runs.extend(batch)
        if len(runs) == data["total_count"]:
            return runs
    raise ValueError("Incomplete run history, leaving the comment unchanged")


def list_workflow_runs_for_head() -> list[dict[str, Any]]:
    return list_runs(f"runs?head_sha={HEAD_SHA}")


def list_artifacts_for_run(run_id: Any) -> list[dict[str, Any]]:
    artifacts: list[dict[str, Any]] = []
    page = 1
    while True:
        data = api(
            "GET",
            f"/repos/{REPO}/actions/runs/{run_id}/artifacts?per_page=100&page={page}",
        )
        page_artifacts = data["artifacts"]
        artifacts.extend(page_artifacts)
        if len(page_artifacts) < 100:
            if len(artifacts) < data.get("total_count", 0):
                raise ValueError("Incomplete artifact listing")
            return artifacts
        page += 1


def manual_runs() -> list[dict[str, Any]]:
    """An exact-name index narrows discovery but cannot authorize a target."""
    name = f"prebuild-target-pr-{PR_NUMBER}-sha-{HEAD_SHA}"
    ids: set[int] = set()
    seen = 0
    for page in range(1, 11):
        data = api("GET", f"/repos/{REPO}/actions/artifacts?name={name}&per_page=100&page={page}")
        batch = data["artifacts"]
        for artifact in batch:
            if artifact.get("name") == name and not artifact.get("expired"):
                ids.add(int(artifact["workflow_run"]["id"]))
        seen += len(batch)
        if seen == data["total_count"]:
            break
    else:
        raise ValueError("Incomplete manual target index")
    return [api("GET", f"/repos/{REPO}/actions/runs/{run_id}") for run_id in sorted(ids)]


def authorized_target(run_id: int) -> bool:
    # Step names come from the default-branch workflow. The resolver never checks out PR code.
    expected = f"Authorized prebuild PR {PR_NUMBER} at {HEAD_SHA}"
    for page in range(1, 11):
        data = api("GET", f"/repos/{REPO}/actions/runs/{run_id}/jobs?filter=latest&per_page=100&page={page}")
        for job in data["jobs"]:
            if job["name"] == "Resolve and Validate PR" and job["conclusion"] == "success":
                return any(step["name"] == expected and step["conclusion"] == "success" for step in job["steps"])
        if page * 100 >= data["total_count"]:
            return False
    raise ValueError("Incomplete manual job listing")


def list_artifacts() -> list[dict[str, Any]]:
    artifacts: list[dict[str, Any]] = []
    runs = list_workflow_runs_for_head() + manual_runs()
    for workflow_run in {run["id"]: run for run in runs}.values():
        if not trusted_producer(workflow_run):
            continue
        for artifact in list_artifacts_for_run(workflow_run["id"]):
            artifacts.append({**artifact, "producer": workflow_run})
    return artifacts


def trusted_producer(run: dict[str, Any]) -> bool:
    """Only consume status data from the supported same-repository producers."""
    if (run.get("head_repository") or {}).get("full_name") != REPO:
        return False
    if run.get("path") == ".github/workflows/prebuild-manual.yml":
        return (run.get("event") == "workflow_dispatch" and run.get("head_branch") == DEFAULT_BRANCH
                and authorized_target(run["id"]))
    if run.get("path") not in PRODUCER_WORKFLOWS:
        return False
    return run.get("event") == "pull_request" and run.get("head_sha") == HEAD_SHA


def newest_matching_artifacts() -> list[dict[str, Any]]:
    prefix = f"prebuild-status-pr-{PR_NUMBER}-sha-{HEAD_SHA}-"
    candidates = [a for a in list_artifacts() if not a.get("expired") and a.get("name", "").startswith(prefix)]
    if len({a["name"] for a in candidates}) > 256:
        raise ValueError("Too many status archives to safely reconcile")
    return sorted(candidates, key=lambda a: (parse_time(a["created_at"]), a["id"]), reverse=True)


def log_rejection(artifact: dict[str, Any], reason: str) -> None:
    # Only log GitHub metadata and fixed reasons. Download URLs may contain credentials.
    run_id = artifact.get("producer", {}).get("id", "unknown")
    print(f"Skipping artifact {artifact['id']} from run {run_id}: {reason}", file=sys.stderr)


def download_status(artifact: dict[str, Any]) -> dict[str, Any] | None:
    artifact_id = artifact["id"]

    for attempt in range(1, DOWNLOAD_ATTEMPTS + 1):
        try:
            archive = download_artifact_archive(artifact_id)

            with zipfile.ZipFile(io.BytesIO(archive)) as zip_file:
                entries = zip_file.infolist()
                if len(entries) != 1 or entries[0].filename != "status.json" or entries[0].file_size > MAX_STATUS_BYTES:
                    log_rejection(artifact, "invalid archive layout or member size")
                    return None

                if entries[0].flag_bits & 1 or entries[0].compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                    log_rejection(artifact, "encrypted or unsupported archive")
                    return None
                with zip_file.open(entries[0]) as status_file:
                    payload = status_file.read(MAX_STATUS_BYTES + 1)
                if len(payload) > MAX_STATUS_BYTES:
                    log_rejection(artifact, "status exceeds size limit")
                    return None
                status = json.loads(payload)
            break
        except (ValueError, zipfile.BadZipFile, zlib.error, EOFError, RecursionError, NotImplementedError):
            log_rejection(artifact, "invalid archive or JSON")
            return None
        except ApiError as error:
            if error.status == 410:
                log_rejection(artifact, "expired (410)")
                return None
            transient = error.status in (0, 404, 408, 429) or 500 <= error.status < 600
            if not transient or attempt == DOWNLOAD_ATTEMPTS:
                raise ValueError(f"Artifact {artifact_id} download failed (status {error.status})") from None
            print(f"Retrying artifact {artifact_id} download (status {error.status})", file=sys.stderr)
            time.sleep(DOWNLOAD_RETRY_SECONDS)

    if not isinstance(status, dict) or str(status.get("pr_number")) != str(PR_NUMBER) or status.get("head_sha") != HEAD_SHA:
        log_rejection(artifact, "invalid record or PR/SHA mismatch")
        return None

    return status


def validate_row(row: dict[str, Any], artifact: dict[str, Any]) -> bool:
    """Bind the status to its producer and rebuild commands from safe fields."""
    run = artifact["producer"]
    if str(row.get("run_id")) != str(run["id"]) or row.get("status") not in ("building", "failed", "published"):
        return False
    source, name = row.get("source"), row.get("name")
    if not all(isinstance(v, str) and re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,127}", v) for v in (source, name)):
        return False
    workflow = "mcp-servers" if source == "mcp-agent" else source
    path = f".github/workflows/prebuild-{workflow}.yml"
    if path not in PRODUCER_WORKFLOWS:
        return False
    if run["event"] == "pull_request" and path != run["path"]:
        return False
    if not artifact["name"].startswith(f"prebuild-status-pr-{PR_NUMBER}-sha-{HEAD_SHA}-{source}-{name}-"):
        return False
    helm = source == "helm"
    if row.get("type") != ("helm" if helm else "docker"):
        return False
    registry = f"ghcr.io/{REPO.split('/')[0]}"
    repository = f"{registry}/charts" if helm else f"{registry}/{name}"
    if row.get("repository") != repository:
        return False
    if row["status"] == "published":
        version = row.get("version" if helm else "tag")
        if not isinstance(version, str) or not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.+-]{0,255}", version):
            return False
        row["ref"] = f"oci://{repository}/{name}" if helm else f"{repository}:{version}"
    row.pop("releaseName", None)
    row.pop("release_name", None)
    row["run_url"] = f"https://github.com/{REPO}/actions/runs/{run['id']}"
    return True


def load_rows() -> list[dict[str, Any]]:
    rows_by_key: dict[tuple[str, str], dict[str, Any]] = {}
    for attempt in range(1, LOAD_ATTEMPTS + 1):
        artifacts = newest_matching_artifacts()
        if artifacts or attempt == LOAD_ATTEMPTS:
            break
        print("No matching artifacts visible yet, retrying discovery", file=sys.stderr)
        time.sleep(LOAD_RETRY_SECONDS)

    # Try older copies only when a newer copy failed permanent validation.
    accepted: set[str] = set()
    downloads = 0
    for artifact in artifacts:
        if artifact["name"] in accepted:
            continue
        downloads += 1
        if downloads > 256:
            raise ValueError("Too many status archives to safely reconcile")
        status = download_status(artifact)
        if status is None:
            continue
        if not validate_row(status, artifact):
            log_rejection(artifact, "invalid producer binding or status fields")
            continue
        accepted.add(artifact["name"])
        rows_by_key.setdefault((status["type"], status["name"]), status)

    return sorted(rows_by_key.values(), key=lambda row: (row["type"], row["name"]))


def clean(value: Any) -> str:
    return str(value or "").replace("\n", " ").replace("|", "\\|")


def code(value: Any) -> str:
    text = clean(value)
    return f"`{text}`" if text else "-"


def table_row(cells: list[str]) -> str:
    return f"| {' | '.join(cells)} |"


def ci_link(row: dict[str, Any]) -> str:
    run_url = clean(row.get("run_url"))
    return f"[CI]({run_url})" if run_url else "-"


def status_label(row: dict[str, Any]) -> str:
    return STATUS_LABELS.get(row.get("status", ""), "Unknown")


def artifact_value(row: dict[str, Any], value: Any) -> str:
    if row.get("status") != "published":
        return "-"
    return code(value)


def published_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [row for row in rows if row.get("status") == "published"]


def command_rows(rows: list[dict[str, Any]], *fields: str) -> list[dict[str, Any]]:
    return [
        row
        for row in published_rows(rows)
        if all(clean(row.get(field)) for field in fields)
    ]


def release_name_for(row: dict[str, Any]) -> str:
    release_name = clean(row.get("releaseName") or row.get("release_name"))
    if release_name:
        return release_name
    if row.get("name") == "rag-stack":
        return "rag"
    if row.get("name") == "ai-platform-engineering":
        return "ai-platform"
    return clean(row.get("name"))


def render_comment(rows: list[dict[str, Any]]) -> str:
    docker_rows = [row for row in rows if row.get("type") == "docker"]
    helm_rows = [row for row in rows if row.get("type") == "helm"]
    short_sha = HEAD_SHA[:7]
    head_ref = next((clean(row.get("head_ref")) for row in rows if row.get("head_ref")), "")

    lines = [
        MARKER,
        f"## Prebuild Artifacts for `{short_sha}`",
        "",
    ]
    if head_ref:
        lines.extend([f"**Branch:** `{head_ref}`", f"**Commit:** `{short_sha}`", ""])
    else:
        lines.extend([f"**Commit:** `{short_sha}`", ""])

    if docker_rows:
        lines.extend(
            [
                "### Docker Images",
                "",
                "| Artifact | Image | Tag | Status | CI |",
                "| --- | --- | --- | --- | --- |",
            ]
        )
        for row in docker_rows:
            lines.append(
                table_row(
                    [
                        clean(row.get("name")),
                        artifact_value(row, row.get("repository")),
                        artifact_value(row, row.get("tag")),
                        status_label(row),
                        ci_link(row),
                    ]
                )
            )
        lines.append("")

        pullable = command_rows(docker_rows, "ref")
        if pullable:
            lines.extend(
                [
                    "<details>",
                    "<summary>Docker pull commands</summary>",
                    "",
                    "```bash",
                    *[f"docker pull {clean(row.get('ref'))}" for row in pullable],
                    "```",
                    "",
                    "</details>",
                    "",
                ]
            )

    if helm_rows:
        lines.extend(
            [
                "### Helm Charts",
                "",
                "| Chart | Registry | Version | Status | CI |",
                "| --- | --- | --- | --- | --- |",
            ]
        )
        for row in helm_rows:
            lines.append(
                table_row(
                    [
                        clean(row.get("name")),
                        artifact_value(row, row.get("repository")),
                        artifact_value(row, row.get("version")),
                        status_label(row),
                        ci_link(row),
                    ]
                )
            )
        lines.append("")

        installable = command_rows(helm_rows, "ref", "version")
        if installable:
            lines.extend(
                [
                    "<details>",
                    "<summary>Helm install commands</summary>",
                    "",
                    "```bash",
                    *[
                        (
                            f"helm upgrade --install {release_name_for(row)} "
                            f"{clean(row.get('ref'))} --version {clean(row.get('version'))}"
                        )
                        for row in installable
                    ],
                    "```",
                    "",
                    "</details>",
                    "",
                ]
            )

    if not docker_rows and not helm_rows:
        lines.extend(["No prebuild artifacts have been reported yet.", ""])

    lines.append("> These prebuild artifacts will be automatically cleaned up when the PR is closed or merged.")
    return "\n".join(lines).rstrip() + "\n"


def list_issue_comments() -> list[dict[str, Any]]:
    comments: list[dict[str, Any]] = []
    page = 1
    while True:
        data = api(
            "GET",
            f"/repos/{REPO}/issues/{PR_NUMBER}/comments?per_page=100&page={page}",
        )
        comments.extend(data)
        if len(data) < 100:
            return comments
        page += 1


def artifact_comments_for_head(comments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    managed = [
        comment
        for comment in comments
        if comment.get("user", {}).get("login") == COMMENT_AUTHOR and (comment.get("body") or "").startswith(MARKER)
    ]
    return sorted(managed, key=lambda comment: comment.get("id", 0))


def reconcile_comment(body: str, retry: bool = True) -> int | None:
    managed = artifact_comments_for_head(list_issue_comments())

    if not current_pr():
        return None

    if managed:
        target = managed[0]
        try:
            if target.get("body") != body:
                api(
                    "PATCH",
                    f"/repos/{REPO}/issues/comments/{target['id']}",
                    {"body": body},
                )
                print(f"Updated managed prebuild comment {target['id']}.")
            else:
                print(f"Managed prebuild comment {target['id']} is already current.")
        except ApiError as error:
            if error.status != 404 or not retry:
                raise
            print(f"Managed prebuild comment {target['id']} disappeared; retrying.")
            return reconcile_comment(body, retry=False)

        for duplicate in managed[1:]:
            if not current_pr():
                break
            try:
                api("DELETE", f"/repos/{REPO}/issues/comments/{duplicate['id']}")
                print(f"Deleted duplicate managed prebuild comment {duplicate['id']}.")
            except ApiError as error:
                if error.status != 404:
                    raise
        return target["id"] if target.get("body") != body else None

    created = api(
        "POST",
        f"/repos/{REPO}/issues/{PR_NUMBER}/comments",
        {"body": body},
    )
    print(f"Created managed prebuild comment {created['id']}.")
    return created["id"]


def current_pr() -> dict[str, Any] | None:
    pull = api("GET", f"/repos/{REPO}/pulls/{PR_NUMBER}")
    head = pull.get("head") or {}
    if (pull.get("state") != "open" or head.get("sha") != HEAD_SHA
            or (head.get("repo") or {}).get("full_name") != REPO):
        return None
    return head


def archived_body(body: str) -> str | None:
    if "(archived)</summary>" in body:
        return None

    old_marker = re.search(r"<!-- prebuild-artifacts pr=\d+ sha=([^ ]+) -->", body)
    if not old_marker:
        return None

    old_short_sha = old_marker.group(1)[:7] or "previous"
    return "\n".join(
        [
            old_marker.group(0),
            "<details>",
            f"<summary>Prebuild Artifacts for `{old_short_sha}` (archived)</summary>",
            "",
            body.replace(old_marker.group(0), "", 1).strip(),
            "",
            "</details>",
        ]
    )


def archive_stale_write(comment_id: int, written_body: str) -> None:
    path = f"/repos/{REPO}/issues/comments/{comment_id}"
    try:
        comment = api("GET", path)
        if comment.get("body") != written_body or not artifact_comments_for_head([comment]):
            return
        archived = archived_body(written_body)
        if archived and not current_pr():
            api("PATCH", path, {"body": archived})
            print(f"Archived stale prebuild comment {comment_id}.")
    except ApiError as error:
        if error.status != 404:
            raise
        print(f"Stale comment {comment_id} already disappeared.")


def archive_older_comments() -> None:
    for comment in list_issue_comments():
        body = comment.get("body") or ""
        if comment.get("user", {}).get("login") != COMMENT_AUTHOR:
            continue
        if not body.startswith(MARKER_PREFIX) or body.startswith(MARKER):
            continue

        body = archived_body(body)
        if not body:
            continue

        if not current_pr():
            return
        api(
            "PATCH",
            f"/repos/{REPO}/issues/comments/{comment['id']}",
            {"body": body},
        )
        print(f"Archived older prebuild artifact comment {comment['id']}.")


def main() -> None:
    try:
        if not current_pr():
            print("Skipping closed, stale, or fork PR dispatch.")
            return
        rows = load_rows()
        print(f"Reconciling {len(rows)} prebuild artifact row(s).")
        head = current_pr()
        if not rows or not head:
            print("No valid results or stale PR; leaving the PR comment unchanged.")
            return

        for row in rows:
            row["head_ref"] = head.get("ref", "").replace("`", "")
        body = render_comment(rows)
        written = reconcile_comment(body)

        if current_pr():
            archive_older_comments()
        elif written is not None:
            archive_stale_write(written, body)
    except (ApiError, ValueError) as error:
        raise SystemExit(str(error)) from error


if __name__ == "__main__":
    main()
