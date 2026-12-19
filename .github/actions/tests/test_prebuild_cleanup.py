"""Run prebuild cleanup against fake package, registry and CLI responses."""

import json
import os
import subprocess
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = yaml.safe_load((ROOT / "workflows/prebuild-image-cleanup.yml").read_text())
JOBS = WORKFLOW["jobs"]
ACTION = yaml.safe_load((ROOT / "actions/cleanup-prebuild-images/action.yml").read_text())
BRANCH = "prebuild/Fix/Example_2"
TAG = "1.2.3-fix-example-2-4"


def test_cleanup_permissions_and_publishers() -> None:
    assert WORKFLOW[True]["pull_request"]["types"] == ["closed"]
    assert WORKFLOW["permissions"] == {"contents": "read"}
    gate = JOBS["load-packages"]["if"]
    assert "head.repo.full_name == github.repository" in gate
    assert "startsWith(github.event.pull_request.head.ref, 'prebuild/')" in gate
    for name in ("helm", "caipe-ui", "mcp-servers"):
        publisher = (ROOT / f"workflows/prebuild-{name}.yml").read_text()
        assert "head.repo.full_name == github.repository" in publisher
        assert "github.head_ref, 'prebuild/')" in publisher
    for name in ("cleanup-images", "cleanup-charts"):
        assert JOBS[name]["needs"] == "load-packages"
        assert "if" not in JOBS[name]
    assert JOBS["cleanup-charts"]["permissions"] == {}
    assert JOBS["cleanup-charts"]["steps"][0]["with"]["permission-packages"] == "write"
    checkout = JOBS["cleanup-images"]["steps"][0]["with"]
    assert checkout["ref"] == "${{ github.event.pull_request.base.sha }}"
    for job in JOBS.values():
        for step in job["steps"]:
            if step.get("uses", "").startswith("actions/checkout@"):
                assert step["with"]["persist-credentials"] is False


@pytest.mark.parametrize("agent", ["secondary", "../invalid", "bad/name", "bad\nname"])
def test_inventory(tmp_path: Path, agent: str) -> None:
    for side, name in (("base", "primary"), ("head", agent)):
        path = tmp_path / side / ".github/agents.json"
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps({"mcp_agents": [name]}))
    output = tmp_path / "output"
    step = JOBS["load-packages"]["steps"][-1]
    result = subprocess.run(["bash", "-eo", "pipefail", "-c", step["run"]], cwd=tmp_path,
                            env={**os.environ, "GITHUB_OUTPUT": str(output)})
    if agent == "secondary":
        assert result.returncode == 0
        assert {"mcp-primary", "mcp-secondary"} <= set(json.loads(output.read_text().split("=", 1)[1]))
    else:
        assert result.returncode != 0
        assert not output.exists()


def version(number: int, *tags: str) -> dict:
    return {"id": number, "name": f"sha256:{number}", "metadata": {"container": {"tags": tags}}}


@pytest.mark.parametrize("case", ["shared", "mixed", "sibling", "ui", "invalid", "orphan"])
def test_images(case: str) -> None:
    versions = [version(1, TAG), version(2, "latest"), version(3), version(4), version(5, "1.2.3")]
    expected = [1, 4]
    if case == "mixed":
        versions.append(version(6, TAG, "latest"))
        expected = []
    if case == "sibling":
        versions = [version(1, "1.2.3-fix-example-2-more-4")]
        expected = []
    if case == "ui":
        versions = [version(1, "pr-12-abcdef123456"), version(2, "pr-123-abcdef123456")]
        expected = [1]
    if case == "orphan":
        versions = [version(4)]
        expected = [4]
    script = """
    const deleted = [];
    const github = {rest:{packages:{deletePackageVersionForOrg: async args =>
      deleted.push(args.package_version_id)}}, paginate:async () => JSON.parse(process.env.VERSIONS)};
    const core = {info(){}};
    const exec = {getExecOutput:async (_, args) => {
      const digest = args.at(-1).split('@')[1];
      const children = {'sha256:1':[3,4,5], 'sha256:2':[3]}[digest] || [];
      const value = args.includes('--raw') ?
        {manifests:children.map(n => ({digest:'sha256:'+n}))} :
        {config:{Labels:{'io.cnoe.prebuild.branch':digest === 'sha256:4' ? 'fix-example-2' : ''}}};
      return {exitCode:0, stdout:JSON.stringify(value)};
    }};
    (async () => {
    """ + ACTION["runs"]["steps"][-1]["with"]["script"] + """
    })().catch(error => {console.error(error.message);process.exitCode=1})
        .finally(() => console.log(JSON.stringify(deleted)));
    """
    env = dict(os.environ, HEAD_REF=BRANCH, PR_NUMBER="12", OWNER="example",
               PACKAGE_NAME="caipe-ui" if case == "ui" else "example", VERSIONS=json.dumps(versions))
    if case == "invalid":
        env["HEAD_REF"] = "primary"
        expected = []
    result = subprocess.run(["node", "-e", script], env=env, text=True, capture_output=True)
    assert result.returncode == int(case in ("mixed", "invalid")), result.stderr
    assert json.loads(result.stdout) == expected


@pytest.mark.parametrize("mixed", [False, True])
def test_chart_pages(tmp_path: Path, mixed: bool) -> None:
    pages = [[version(1, TAG), version(2, "1.2.3-fix-example-2-more-4")],
              [{"id": 4, "metadata": {"container": {}}},
               {"id": 5, "metadata": {"container": {"tags": None}}}, version(6)],
             [version(3, TAG, "latest") if mixed else version(3, "latest")]]
    stub = """
    gh() {
      case "$*" in
        "api --paginate --slurp "*) echo "$PAGES" ;;
        "api --method DELETE "*) echo "$4" >> deleted ;;
        *) exit 2 ;;
      esac
    }
    """
    script = JOBS["cleanup-charts"]["steps"][-1]["run"]
    result = subprocess.run(["bash", "-ec", stub + script], cwd=tmp_path, capture_output=True, text=True,
                            env=dict(os.environ, PAGES=json.dumps(pages), OWNER="example",
                                     OWNER_TYPE="Organization", BRANCH_NAME=BRANCH))
    deleted = tmp_path / "deleted"
    assert (result.returncode != 0) == mixed
    if mixed:
        assert "Refusing mixed or invalid chart version" in result.stderr
        assert not deleted.exists()
    else:
        assert deleted.read_text().splitlines() == [
            f"/orgs/example/packages/container/charts%2F{name}/versions/1"
            for name in ("rag-stack", "ai-platform-engineering")
        ]


@pytest.mark.parametrize("ref,blocked", [("prebuild/fix-example-2", True), ("prebuild/secondary", False)])
def test_branch_collision(ref: str, blocked: bool) -> None:
    script = """
    const head = ref => ({ref, repo:{full_name:'example/primary'}});
    const context = {payload:{pull_request:{head:head(process.argv[1])}}};
    const github = {rest:{pulls:{}}, paginate:async () => [{head:head(process.argv[2])}]};
    const core = {setFailed(){process.exitCode=2}};
    (async () => {
    """ + JOBS["load-packages"]["steps"][0]["with"]["script"] + """
    })();
    """
    result = subprocess.run(["node", "-e", script, BRANCH, ref])
    assert result.returncode == (2 if blocked else 0)
