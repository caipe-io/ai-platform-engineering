"""Exercise release preparation boundaries without a GitHub token."""

import json
import os
import stat
import struct
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[3]
WORKFLOW = yaml.safe_load((ROOT / ".github/workflows/pr-version-bump.yml").read_text())
JOBS = WORKFLOW["jobs"]
PUBLISH = JOBS["publish"]["steps"]
STAGE = ROOT / ".github/actions/prepare-release/stage.py"


def test_job_boundaries() -> None:
    read = {"contents": "read", "pull-requests": "read"}
    assert WORKFLOW["permissions"] == {}
    assert {job: spec["permissions"] for job, spec in JOBS.items()} == {
        "eligibility": read, "version-bump": {**read, "pull-requests": "write"},
        "prepare": {"contents": "read"}, "publish": read,
    }
    for job, spec in JOBS.items():
        assert ("secrets." in str(spec)) == (job == "publish")
        for step in spec["steps"]:
            if step.get("uses", "").startswith("actions/checkout@"):
                assert step["with"]["persist-credentials"] is False
                ref = "base" if job == "publish" else "head"
                assert f"pull_request.{ref}.sha" in step["with"]["ref"]
    prepare = JOBS["prepare"]["steps"]
    assert any(step.get("with", {}).get("enable-cache") is False for step in prepare)
    assert 'git restore --source="$BASE_SHA"' in prepare[-4]["run"]
    assert prepare[-4]["run"].strip().endswith("python3 -I .github/actions/prepare-release/stage.py validate")
    assert prepare[-3]["uses"] == "./.github/actions/prepare-release"
    assert prepare[-1]["with"]["archive"] is False
    assert JOBS["publish"]["needs"] == ["version-bump", "prepare"]
    assert "if" not in JOBS["publish"]
    assert PUBLISH[2]["with"]["skip-decompress"] is True
    assert PUBLISH[-2]["uses"].startswith("actions/create-github-app-token@")
    assert PUBLISH[-2]["with"]["permission-contents"] == "write"
    assert "app-token.outputs.token" in PUBLISH[-1]["env"]["GH_TOKEN"]


@pytest.mark.parametrize("case,expected", [
    ("ordinary", True), ("release", True), ("fork", False),
    ("dependabot", False), ("docs", False), ("closed", False),
    ("unknown", False), ("retry", True), ("stale", False), ("base", True), ("retarget", False), ("conflict", False),
])
def test_pr_checks(case: str, expected: bool) -> None:
    eligible = JOBS["eligibility"]["steps"][0]["with"]["script"]
    recheck = PUBLISH[-3]["with"]["script"]
    script = """
    const scenario = process.argv[1];
    const pr = {number: 1, state: 'open', mergeable: true,
      base: {ref: 'main', sha: 'base'},
      head: {repo: {full_name: 'example/primary'}, ref: 'release/1.2.3', sha: 'head'}};
    Object.assign(process.env, {GITHUB_REPOSITORY: 'example/primary', HEAD_REF: pr.head.ref,
      RELEASE_VERSION: '1.2.3', HEAD_SHA: 'head', BASE_SHA: 'base'});
    const context = {payload: {pull_request: pr}, repo: {owner:'example', repo:'primary'}};
    if (scenario === 'fork') pr.head.repo.full_name = 'example/secondary';
    if (scenario === 'dependabot') context.actor = 'dependabot[bot]';
    if (scenario === 'closed') pr.state = 'closed';
    if (scenario === 'conflict') pr.mergeable = false;
    if (scenario === 'stale') pr.head.sha = 'changed';
    if (scenario === 'base') pr.base.sha = 'changed';
    if (scenario === 'retarget') pr.base.ref = 'secondary';
    if (['ordinary', 'docs'].includes(scenario)) pr.head.ref = 'feature';
    let run = false;
    const core = {info(){}, notice(){}, setFailed(){run = false},
      setOutput(key,value){if(key === 'should_run') run = value === 'true'}};
    const setTimeout = resolve => resolve();
    let calls = 0;
    const github = {rest:{pulls:{get:async () => {
      calls++;
      const pending = scenario === 'unknown' || (scenario === 'retry' && calls === 1);
      return {data: {...pr, mergeable: pending ? null : pr.mergeable}};
    }}},
      paginate:async () => [{filename:scenario === 'ordinary' ? 'ui/example' : 'docs/example'}]};
    (async () => {
    """ + eligible + """
    })().then(async () => {
      if (run && scenario !== 'ordinary') {
        await (async () => {
    """ + recheck + """
        })();
      }
      if (scenario === 'unknown' && calls !== 3) throw Error('expected three attempts');
      console.log(JSON.stringify(run));
    });
    """
    output = subprocess.check_output(["node", "-e", script, case])
    assert json.loads(output) is expected


@pytest.mark.parametrize("case", ["valid", "extra", "missing", "traversal", "link", "large", "version",
                                  "deflated", "understated", "unequal", "invalid-charts"])
def test_publish(tmp_path: Path, case: str) -> None:
    def git(*args: str) -> str:
        return subprocess.check_output(["git", *args], cwd=tmp_path, text=True).strip()

    git("init", "-q")
    git("config", "user.name", "test-user")
    git("config", "user.email", "test-user@example.test")
    git("config", "core.hooksPath", "/dev/null")
    files = ["pyproject.toml", "uv.lock", "CHANGELOG.md", "docs/docusaurus.config.ts",
             "docs/src/pages/index.tsx", "charts/example/Chart.yaml"]
    if case == "valid":
        files.append("charts/primary-agent/charts/secondary_v2.0/Chart.yaml")
    if case == "invalid-charts":
        files.extend(["charts/primary+agent/Chart.yaml", "charts/example/secondary @/Chart.yaml",
                      "charts/example\n::warning::test/Chart.yaml"])
    for name in files:
        path = tmp_path / name
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_text("original")
    git("add", ".")
    tree = git("write-tree")
    base = git("commit-tree", tree, "-m", "initial")
    head = git("commit-tree", tree, "-p", base, "-m", "head")
    git("update-ref", "HEAD", head)
    archive = tmp_path / "release"
    archive.mkdir()
    path = archive / "files.zip"
    if case == "invalid-charts":
        env = {**os.environ, "HEAD_SHA": head, "RELEASE_VERSION": "1.2.3"}
        for args in (["validate"], ["pack", str(path)], [str(archive)]):
            check = subprocess.run([sys.executable, "-I", STAGE, *args], cwd=tmp_path, env=env,
                                   capture_output=True, text=True)
            assert check.returncode != 0
            assert "charts/primary+agent/Chart.yaml' — unsupported characters: ['+']" in check.stderr
            assert "charts/example/secondary @/Chart.yaml' — unsupported characters: [' ', '@']" in check.stderr
            assert r"example\n" in check.stderr and "::warning::" not in check.stderr
            assert "Rename the affected directories" in check.stderr
            assert not path.exists()
        return
    if case == "valid":
        subprocess.run([sys.executable, "-I", STAGE, "validate"], cwd=tmp_path, check=True)
        (tmp_path / "pyproject.toml").write_text('[project]\nversion = "1.2.3"')
        (tmp_path / "uv.lock").write_text("updated")
        subprocess.run([sys.executable, "-I", STAGE, "pack", path], cwd=tmp_path, check=True)
        with zipfile.ZipFile(path) as bundle:
            assert set(bundle.namelist()) == set(files)
        (tmp_path / "uv.lock").write_text("original")
    else:
        write_fixture(path, files, case)
    env = {**os.environ, "HEAD_SHA": head, "RELEASE_VERSION": "1.2.4" if case == "version" else "1.2.3"}
    result = subprocess.run([sys.executable, "-I", STAGE, archive], cwd=tmp_path, env=env, capture_output=True)
    if case in ("deflated", "understated", "unequal"):
        assert b"Expected uncompressed release files" in result.stderr
    if case != "valid":
        assert result.returncode != 0
        return
    assert result.returncode == 0
    assert git("show", ":uv.lock") == "updated"
    assert (tmp_path / "uv.lock").read_text() == "original"
    git("remote", "add", "origin", str(tmp_path))
    branch = "refs/heads/release/1.2.3"
    git("update-ref", branch, head)
    candidate = git("commit-tree", git("write-tree"), "-p", head, "-m", "release")
    # Exercise the actual push script against a local remote without GitHub credentials.
    push = PUBLISH[-1]["run"].replace("gh auth setup-git", ":")
    env.update(RUNNER_TEMP=str(tmp_path), HEAD_REF="release/1.2.3")
    commit_file = tmp_path / "release-commit"
    commit_file.write_text(candidate)
    subprocess.run(["bash", "-ec", push], cwd=tmp_path, env=env, check=True)
    assert git("rev-parse", branch) == candidate

    other = git("commit-tree", tree, "-p", head, "-m", "concurrent")
    for remote in (other, base, None):
        if remote:
            git("update-ref", branch, remote)
        else:
            git("update-ref", "-d", branch)
        rejected = subprocess.run(["bash", "-ec", push], cwd=tmp_path, env=env)
        assert rejected.returncode != 0
        actual = git("for-each-ref", "--format=%(objectname)", branch)
        assert actual == (remote or "")

    git("update-ref", branch, head)
    commit_file.write_text(base)
    rejected = subprocess.run(["bash", "-ec", push], cwd=tmp_path, env=env)
    assert rejected.returncode != 0
    assert git("rev-parse", branch) == head



def write_fixture(path: Path, files: list[str], case: str) -> None:
    with zipfile.ZipFile(path, "w") as bundle:
        for name in files:
            if case == "missing" and name == "uv.lock":
                continue
            if case == "link" and name == "uv.lock":
                link = zipfile.ZipInfo(name)
                link.external_attr = (stat.S_IFLNK | 0o777) << 16
                bundle.writestr(link, "example")
                continue
            value = "updated"
            if name == "pyproject.toml":
                value = '[project]\nversion = "1.2.3"'
            if case in ("large", "understated") and name == "uv.lock":
                value = "x" * (17 * 1024 * 1024)
            if name == "uv.lock" and case in ("deflated", "understated"):
                bundle.writestr(name, value, compress_type=zipfile.ZIP_DEFLATED)
            else:
                bundle.writestr(name, value)
        if case in ("extra", "traversal"):
            bundle.writestr("../example" if case == "traversal" else "example", "unexpected")
    if case in ("understated", "unequal"):
        # Simulate a central directory claiming only the first byte, with its valid CRC.
        data = bytearray(path.read_bytes())
        offset = data.index(b"PK\x01\x02", data.index(b"PK\x01\x02") + 1)
        prefix = b"x" if case == "understated" else b"u"
        struct.pack_into("<I", data, offset + 16, zipfile.crc32(prefix))
        struct.pack_into("<I", data, offset + 24, 1)
        path.write_bytes(data)


@pytest.mark.parametrize("responses,needs,failed", [
    ([None, None, None], True, True),
    ([None, True], True, False),
    ([None, None, None], False, False),
])
def test_mergeability(responses: list[bool | None], needs: bool, failed: bool) -> None:
    steps = {step.get("id"): step for step in JOBS["version-bump"]["steps"]}
    script = """
    const values = JSON.parse(process.argv[1]);
    const context = {payload:{pull_request:{number:1}}};
    const setTimeout = resolve => resolve();
    const github = {rest:{pulls:{get:async () => ({data:{mergeable:values.shift()}})}}};
    const outputs = {};
    const core = {setOutput(key,value){outputs[key] = value}};
    (async () => {
    """ + steps["mergeability"]["with"]["script"] + """
      console.log(JSON.stringify(outputs));
    })();
    """
    output = subprocess.check_output(["node", "-e", script, json.dumps(responses)])
    result = json.loads(output.splitlines()[-1])
    assert result["mergeable"] == json.dumps(responses[-1])
    env = dict(os.environ, NEEDS_PREPARE=json.dumps(needs),
               MERGEABLE=result["mergeable"])
    check = subprocess.run(["bash", "-ec", steps["require-mergeability"]["run"]], env=env)
    assert check.returncode == int(failed)
    assert "mergeable == 'true'" in JOBS["version-bump"]["outputs"]["prepare"]


@pytest.mark.parametrize("existing", [True, False])
@pytest.mark.parametrize("denied", [True, False])
def test_conflict_guidance(existing: bool, denied: bool) -> None:
    steps = JOBS["version-bump"]["steps"]
    comment = next(step for step in steps if step.get("id") == "branch-update-comment")
    fallback = steps[-1]
    assert "!cancelled() && steps.mergeability.outputs.has_conflicts == 'true'" in fallback["if"]
    env = dict(os.environ, HEAD_REF="feature", BASE_REF="main", HEAD_SHA="abc",
               HEAD_REPO="example/primary", BASE_REPO="example/primary", HAS_CONFLICTS="true")
    script = """
    const context = {payload:{pull_request:{number:1}}, repo:{owner:'example', repo:'primary'}};
    const outputs = {};
    const core = {notice(){}, setOutput(k,v){outputs[k]=v}, setFailed(){outputs.failed=true}};
    const body = '<!-- pr-version-bump:update-branch sha=old -->';
    const comments = [{id:1, user:{login:'example-bot'}, body}];
    if (process.argv[1] === 'True') comments.push({id:2, user:{login:'github-actions[bot]'}, body});
    const write = async args => {
      outputs.target = args.comment_id ?? args.issue_number;
      if (process.argv[2] === 'True') throw Error('HTTP 403');
      return {data:{html_url:'https://example.test/comment'}};
    };
    const github = {paginate:async () => comments, rest:{issues:{createComment:write, updateComment:write}}};
    (async () => {
    """ + comment["with"]["script"] + """
    })().then(() => console.log(JSON.stringify(outputs)));
    """
    raw = subprocess.check_output(["node", "-e", script, str(existing), str(denied)], env=env)
    outputs = json.loads(raw)
    assert outputs["target"] == (2 if existing else 1)
    assert outputs.get("failed", False) == denied
    assert outputs["result"] == ("failed" if denied else "updated" if existing else "created")
    env.update(COMMENT_RESULT=outputs["result"], COMMENT_URL=outputs.get("comment_url", ""),
               COMMENT_ERROR=outputs.get("error", ""))
    result = subprocess.run(["bash", "-ec", fallback["run"]], env=env, text=True, capture_output=True)
    assert result.returncode == 1
    if denied:
        assert "HTTP 403" in result.stdout
        assert "git fetch origin main\ngit checkout feature\ngit merge FETCH_HEAD\ngit push" in result.stdout
    else:
        assert "https://example.test/comment" in result.stdout


@pytest.mark.parametrize(("stable", "conflict", "reason"), [
    (False, False, "Branch is up to date"),
    (True, False, "stable release preparation"),
    (False, True, "Merge conflicts resolved"),
])
def test_advisory_lifecycle(stable: bool, conflict: bool, reason: str) -> None:
    step = next(s for s in JOBS["version-bump"]["steps"] if s.get("id") == "branch-update-comment")
    script = """
    const context = {payload:{pull_request:{number:1}}, repo:{owner:'example', repo:'primary'}};
    const core = {notice(){}, setOutput(){}, setFailed(message){throw Error(message)}};
    const bot = {login:'github-actions[bot]'};
    const comments = [
      {id:1, user:{login:'example-user'}, body:'<!-- pr-version-bump:update-branch sha=old -->'},
      {id:2, user:bot, body:'Unrelated'}
    ];
    const writes = [];
    const github = {paginate:async () => comments, rest:{issues:{
      async createComment({body}) {
        comments.push({id:comments.length+1, user:bot, body});
        writes.push(comments.length);
        return {data:{}};
      },
      async updateComment({comment_id, body}) {
        comments[comment_id-1].body = body;
        writes.push(comment_id);
        return {data:{}};
      }
    }}};
    async function run() {
    """ + step["with"]["script"] + """
    }
    (async () => {
      await run();
      await run();
      const original = comments[2].body;
      Object.assign(process.env, {HAS_CONFLICTS:'false', MERGEABLE:'null', HEAD_SHA:'123456789',
        STABLE_RELEASE:process.argv[1], NEEDS_UPDATE:process.argv[1] === 'true' ? '' : 'false'});
      await run();
      const pending = comments[2].body;
      process.env.MERGEABLE = 'true';
      await run();
      await run();
      Object.assign(process.env, {STABLE_RELEASE:'false', NEEDS_UPDATE:'true'});
      await run();
      console.log(JSON.stringify({writes, original, pending, archive:comments[2].body}));
    })();
    """
    env = dict(os.environ, HEAD_REF="feature", BASE_REF="main", HEAD_SHA="old",
               HEAD_REPO="example/primary", HAS_CONFLICTS=str(conflict).lower(),
               MERGEABLE=str(not conflict).lower(), STABLE_RELEASE="false", NEEDS_UPDATE="true")
    result = json.loads(subprocess.check_output(["node", "-e", script, str(stable).lower()], env=env))
    assert result["writes"] == [3, 3, 3, 4]
    assert result["pending"] == result["original"]
    archive = result["archive"]
    assert reason in archive and "12345678" in archive
    assert "<details>" in archive and result["original"] in archive and "</details>" in archive


def test_release_freshness_is_independent_of_main() -> None:
    management = JOBS["version-bump"]
    steps = management["steps"]
    ids = [step.get("id") for step in steps]
    assert ids.index("release-check") < ids.index("branch-status")
    freshness = steps[ids.index("branch-status")]
    assert freshness["if"] == "steps.release-check.outputs.is_release_merge != 'true'"
    assert "branch-status" not in management["outputs"]["prepare"]
    assert "has_conflicts == 'false'" in management["outputs"]["prepare"]
    comment = steps[ids.index("branch-update-comment")]
    assert "if" not in comment
    assert "branch-status.outputs.needs_update" in comment["env"]["NEEDS_UPDATE"]
    assert "release-check.outputs.is_release_merge" in comment["env"]["STABLE_RELEASE"]
    assert "merge-base" not in str(PUBLISH)
    assert "pull_request.base.sha" in PUBLISH[1]["with"]["ref"]
    assert "pull_request.base.sha" in JOBS["prepare"]["steps"][-4]["env"]["BASE_SHA"]
