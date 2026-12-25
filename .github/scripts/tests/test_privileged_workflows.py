"""Execute privileged workflow JavaScript against mocked GitHub responses."""

import json
import os
from pathlib import Path
import subprocess

import pytest
import yaml


WORKFLOWS = Path(__file__).parents[2] / 'workflows'


def workflow_script(filename: str, step_name: str) -> str:
    workflow = yaml.safe_load((WORKFLOWS / filename).read_text())
    return next(step['with']['script'] for job in workflow['jobs'].values()
                for step in job.get('steps', []) if step_name in step.get('name', ''))


def run_script(script: str, harness: str, env: dict[str, str]) -> dict:
    program = harness + '\n' + f'''
    const AsyncFunction = Object.getPrototypeOf(async function() {{}}).constructor;
    new AsyncFunction('github', 'context', 'core', 'require', {json.dumps(script)})(
      github, context, core, mockRequire
    ).then(() => console.log('RESULT:' + JSON.stringify(result))).catch(error => {{
      console.error(error); process.exitCode = 1;
    }});
    '''
    completed = subprocess.run(['node', '-e', program], env={**os.environ, **env},
                               check=True, text=True, capture_output=True)
    return json.loads(next(line[7:] for line in completed.stdout.splitlines() if line.startswith('RESULT:')))


@pytest.mark.parametrize('overrides,accepted', [
    ({}, True),
    ({'ROLE': 'maintain'}, True),
    ({'ROLE': 'admin'}, True),
    ({'ROLE': 'read'}, False),
    ({'ROLE': 'triage'}, False),
    ({'ROLE': 'none'}, False),
    ({'STATE': 'closed'}, False),
    ({'REPO': 'example/fork'}, False),
    ({'REPO': ''}, False),
    ({'BRANCH': 'feature/example'}, False),
    ({'REF': 'refs/heads/other'}, False),
    ({'REF': 'refs/tags/primary'}, False),
    ({'PR_NUMBER': '0'}, False),
    ({'PR_NUMBER': '1.5'}, False),
    ({'TARGET': 'unknown'}, False),
    ({'HEAD': ''}, False),
    ({'BASE': 'abc'}, False),
])
def test_manual_prebuild_authorization(overrides: dict[str, str], accepted: bool) -> None:
    harness = '''
    const e = process.env;
    const result = {outputs: {}, failed: false};
    const context = {repo: {owner: 'example', repo: 'project'}, actor: 'test-user',
      ref: e.REF, payload: {repository: {default_branch: 'primary'}}};
    const core = {setOutput: (k,v) => result.outputs[k] = v,
      setFailed: () => result.failed = true, info: () => {}};
    const mockRequire = require;
    const github = {rest: {repos: {
      getCollaboratorPermissionLevel: async ({username}) => {
        if (username !== context.actor) throw Error('wrong caller');
        return {data: {permission: e.ROLE}};
      }
    }, pulls: {
      get: async ({pull_number}) => ({data: {number: pull_number, state: e.STATE,
        head: {repo: e.REPO ? {full_name: e.REPO} : null, ref: e.BRANCH, sha: e.HEAD},
        base: {ref: 'primary', sha: e.BASE}}}), listFiles: () => {}
    }}, paginate: async () => [{filename: 'ui/example.ts'}]};
    '''
    result = run_script(workflow_script('prebuild-manual.yml', 'Resolve PR metadata'), harness, {
        'PR_NUMBER': '42', 'TARGET': 'caipe-ui', 'STATE': 'open', 'ROLE': 'write',
        'REF': 'refs/heads/primary', 'REPO': 'example/project', 'BRANCH': 'prebuild/example',
        'HEAD': 'a' * 40, 'BASE': 'b' * 40, **overrides,
    })
    assert result['failed'] is not accepted
    if not accepted:
        assert not result['outputs']
        return
    outputs = result['outputs']
    assert outputs['head_sha'] == 'a' * 40
    assert outputs['base_sha'] == 'b' * 40
    assert outputs['head_ref'] == 'prebuild/example'
    assert outputs['pr_number'] == '42'
    assert outputs['caipe_ui_changed'] == 'true'


def test_manual_calls_use_resolved_commits_without_secrets() -> None:
    workflow = yaml.safe_load((WORKFLOWS / 'prebuild-manual.yml').read_text())
    jobs = workflow['jobs']
    targets = workflow[True]['workflow_dispatch']['inputs']['target']['options']
    script = workflow_script('prebuild-manual.yml', 'Resolve PR metadata')
    assert all(f"'{target}'" in script for target in targets)
    assert len(jobs) == 12
    for name, job in jobs.items():
        if name == 'resolve-pr':
            continue
        assert job['needs'] == 'resolve-pr'
        assert 'secrets' not in job
        for key in ('head_sha', 'base_sha', 'head_ref', 'base_ref'):
            assert job['with'][key] == '${{ needs.resolve-pr.outputs.' + key + ' }}'
        callee = yaml.safe_load((WORKFLOWS / Path(job['uses']).name).read_text())
        for called in callee['jobs'].values():
            for step in called.get('steps', []):
                if step.get('uses', '').startswith('actions/checkout@'):
                    assert step['with']['ref'] == '${{ inputs.head_sha || github.event.pull_request.head.sha }}'


def test_ui_concurrency_is_scoped_to_component_and_pr() -> None:
    ui = yaml.safe_load((WORKFLOWS / 'prebuild-caipe-ui.yml').read_text())
    # Manual calls share the dispatcher's workflow name and default branch ref.
    # Both triggers must instead cancel only older UI builds for the same PR.
    group = ui['concurrency']['group']
    assert group == 'prebuild-caipe-ui-${{ inputs.pr_number || github.event.pull_request.number }}'
    assert ui['concurrency']['cancel-in-progress'] is True

    dispatcher = yaml.safe_load((WORKFLOWS / 'prebuild-manual.yml').read_text())
    calls = {Path(job['uses']).name: job for job in dispatcher['jobs'].values() if 'uses' in job}
    ui_call = calls.pop('prebuild-caipe-ui.yml')
    assert ui_call['with']['pr_number'] == '${{ fromJSON(needs.resolve-pr.outputs.pr_number) }}'
    for filename in calls:
        sibling = yaml.safe_load((WORKFLOWS / filename).read_text())
        assert not sibling.get('concurrency', {}).get('group', '').lower().startswith('prebuild-caipe-ui-'), filename


@pytest.mark.parametrize('event,ref,repo,number,expected', [
    ('workflow_dispatch', 'refs/heads/primary', '', 42, True),
    ('workflow_dispatch', 'refs/heads/other', '', 42, False),
    ('workflow_dispatch', 'refs/heads/primary', '', 0, False),
    ('pull_request', 'refs/pull/42/merge', 'example/project', 0, True),
    ('pull_request', 'refs/pull/42/merge', 'example/fork', 0, False),
    ('push', 'refs/heads/primary', '', 42, False),
])
def test_ui_gate(event: str, ref: str, repo: str, number: int, expected: bool) -> None:
    jobs = yaml.safe_load((WORKFLOWS / 'prebuild-caipe-ui.yml').read_text())['jobs']
    # Exercise the boolean subset used here with explicit context values.
    gate = jobs['determine-changes']['if']
    harness = '''
    const result = {}, context = {}, core = result, github = {}, mockRequire = require;
    '''
    script = '''
    const {EVENT, REF, REPO, NUMBER} = process.env;
    Object.assign(github, {actor: 'test-user', event_name: EVENT, ref: REF,
      repository: 'example/project', head_ref: 'prebuild/example',
      event: {repository: {default_branch: 'primary'}, action: 'opened',
        pull_request: {head: {repo: {full_name: REPO}}}}});
    const inputs = {pr_number: Number(NUMBER), head_ref: 'prebuild/example', head_sha: 'a'.repeat(40)};
    const startsWith = (value, prefix) => value.startsWith(prefix);
    const format = (pattern, value) => pattern.replace('{0}', value);
    core.allowed = Boolean(''' + gate + ''');'''
    result = run_script(script, harness, {
        'EVENT': event, 'REF': ref, 'REPO': repo, 'NUMBER': str(number),
    })
    assert result['allowed'] is expected
    for name in ('build', 'build-and-push'):
        assert "needs.determine-changes.outputs.should_build == 'true'" in jobs[name]['if']
        assert 'github.event_name' not in jobs[name]['if']
        assert 'pull-requests' not in jobs[name]['permissions']
    publish = next(step for step in jobs['build-and-push']['steps'] if step.get('id') == 'publish')
    assert publish['if'] == "needs.build.result == 'success'"
