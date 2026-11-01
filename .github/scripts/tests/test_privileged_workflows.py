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


@pytest.mark.parametrize('state,repository,permission,accepted', [
    ('open', 'example/project', 'write', True),
    ('open', 'example/project', 'maintain', True),
    ('open', 'example/fork', 'write', False),
    ('closed', 'example/project', 'admin', False),
    ('open', 'example/project', 'read', False),
])
def test_manual_prebuild_authorization(state: str, repository: str, permission: str, accepted: bool) -> None:
    harness = '''
    const result = {outputs: {}, failed: false};
    const context = {repo: {owner: 'example', repo: 'project'}, actor: 'test-user'};
    const core = {setOutput: (k,v) => result.outputs[k] = v,
      setFailed: () => result.failed = true, info: () => {}};
    const mockRequire = require;
    const github = {rest: {repos: {
      getCollaboratorPermissionLevel: async () => ({data: {permission: process.env.TEST_PERMISSION}})
    }, pulls: {
      get: async () => ({data: {number: 42, state: process.env.TEST_STATE,
        head: {repo: {full_name: process.env.TEST_REPO}, ref: 'prebuild/example', sha: 'a'.repeat(40)},
        base: {ref: 'main', sha: 'b'.repeat(40)}}}), listFiles: () => {}
    }}, paginate: async () => [{filename: 'ui/example.ts'}]};
    '''
    result = run_script(workflow_script('prebuild-manual.yml', 'Resolve PR metadata'), harness, {
        'PR_NUMBER': '42', 'TARGET': 'caipe-ui', 'TEST_STATE': state,
        'TEST_REPO': repository, 'TEST_PERMISSION': permission,
    })
    assert result['failed'] is not accepted
    assert ('head_sha' in result['outputs']) is accepted
