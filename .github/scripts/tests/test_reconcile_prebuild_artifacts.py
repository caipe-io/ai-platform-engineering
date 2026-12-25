"""Trust-boundary tests for privileged prebuild status consumption."""

import importlib.util
import io
import json
from pathlib import Path
from types import ModuleType
from unittest.mock import MagicMock
import zipfile

import pytest
import yaml


@pytest.fixture
def reconciler(monkeypatch: pytest.MonkeyPatch) -> ModuleType:
    for key, value in {
        'GITHUB_REPOSITORY': 'example/project', 'GITHUB_TOKEN': 'test-token',
        'DEFAULT_BRANCH': 'primary', 'COMMENT_APP_SLUG': 'example', 'PR_NUMBER': '42', 'HEAD_SHA': 'a' * 40,
    }.items():
        monkeypatch.setenv(key, value)
    spec = importlib.util.spec_from_file_location(
        'reconciler', Path(__file__).parents[1] / 'reconcile-prebuild-artifacts.py',
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_archive_read_retries(reconciler: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    stream = io.BytesIO()
    record = {'pr_number': 42, 'head_sha': reconciler.HEAD_SHA}
    with zipfile.ZipFile(stream, 'w') as archive:
        archive.writestr('status.json', json.dumps(record))
    opener = MagicMock()
    read = opener.open.return_value.__enter__.return_value.read
    read.side_effect = [ConnectionResetError(), stream.getvalue()]
    monkeypatch.setattr(reconciler.urllib.request, 'build_opener', lambda *_: opener)
    monkeypatch.setattr(reconciler.time, 'sleep', lambda _: None)
    assert reconciler.download_status({'id': 1}) == record
    assert opener.open.call_count == 2

    opener.reset_mock()
    read.side_effect = TimeoutError()
    with pytest.raises(ValueError, match='download failed .*status 0'):
        reconciler.download_status({'id': 1})
    assert opener.open.call_count == reconciler.DOWNLOAD_ATTEMPTS


def test_run_search_limit(reconciler: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    page = {'workflow_runs': [{}] * 100, 'total_count': 1000}
    monkeypatch.setattr(reconciler, 'api', lambda *_: page)
    assert len(reconciler.list_workflow_runs_for_head()) == 1000
    page['total_count'] = 1001
    with pytest.raises(ValueError, match='Incomplete run history'):
        reconciler.list_workflow_runs_for_head()


def test_manual_index_limit(reconciler: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    page = {'artifacts': [{'expired': True}] * 100, 'total_count': 1000}
    monkeypatch.setattr(reconciler, 'api', lambda *_: page)
    assert reconciler.manual_runs() == []
    page['total_count'] = 1001
    with pytest.raises(ValueError, match='Incomplete manual target index'):
        reconciler.manual_runs()


@pytest.mark.parametrize('event,path,repo,sha,expected', [
    ('pull_request', 'prebuild-helm', 'example/project', 'a', True),
    ('pull_request', 'prebuild-helm', 'example/fork', 'a', False),
    ('pull_request', 'tests-unit-tests', 'example/project', 'a', False),
    ('pull_request', 'prebuild-helm', 'example/project', 'b', False),
    ('workflow_dispatch', 'prebuild-manual', 'example/fork', 'b', False),
    ('workflow_dispatch', 'prebuild-helm', 'example/project', 'a', False),
    ('push', 'prebuild-helm', 'example/project', 'a', False),
])
def test_producer_trust(reconciler: ModuleType, event: str, path: str, repo: str, sha: str, expected: bool) -> None:
    assert reconciler.trusted_producer({
        'event': event, 'path': f'.github/workflows/{path}.yml',
        'head_repository': {'full_name': repo}, 'head_sha': sha * 40, 'head_branch': 'primary',
    }) is expected


@pytest.mark.parametrize('filename,payload,accepted', [
    ('status.json', {'pr_number': 42, 'head_sha': 'a' * 40}, True),
    ('../status.json', {'pr_number': 42, 'head_sha': 'a' * 40}, False),
    ('status.json', {'pr_number': 43, 'head_sha': 'a' * 40}, False),
    ('status.json', {'pr_number': 42, 'head_sha': 'b' * 40}, False),
    ('status.json', [], False),
    ('status.json', {'padding': 'x' * 65536}, False),
])
def test_artifact_validation(reconciler: ModuleType, monkeypatch: pytest.MonkeyPatch, filename: str, payload: object, accepted: bool) -> None:
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, 'w') as zipped:
        zipped.writestr(filename, json.dumps(payload))
    monkeypatch.setattr(reconciler, 'download_artifact_archive', lambda _: archive.getvalue())
    assert (reconciler.download_status({'id': 1, 'name': 'test'}) is not None) is accepted


@pytest.mark.parametrize('state,repo,sha', [
    ('closed', 'example/project', 'a'),
    ('open', 'example/fork', 'a'),
    ('open', 'example/project', 'b'),
])
def test_reject_dispatch_before_reading_artifacts(reconciler: ModuleType, monkeypatch: pytest.MonkeyPatch, state: str, repo: str, sha: str) -> None:
    calls = []

    def api(method: str, path: str) -> dict:
        calls.append((method, path))
        return {'state': state, 'head': {'sha': sha * 40, 'repo': {'full_name': repo}}}

    monkeypatch.setattr(reconciler, 'api', api)
    reconciler.main()
    assert calls == [('GET', '/repos/example/project/pulls/42')]


def test_archive_download_is_bounded(reconciler: ModuleType) -> None:
    with pytest.raises(ValueError, match='size limit'):
        reconciler.read_archive(io.BytesIO(b'x' * (reconciler.MAX_ARCHIVE_BYTES + 1)))


@pytest.mark.parametrize('bad_field', ['version', 'run_id', 'repository', 'status', 'source', None])
def test_helm_command_uses_validated_fields(reconciler: ModuleType, bad_field: str | None) -> None:
    artifact = {'producer': {'id': 42, 'event': 'pull_request', 'path': '.github/workflows/prebuild-helm.yml'},
                'name': f'prebuild-status-pr-42-sha-{reconciler.HEAD_SHA}-helm-example-final'}
    row = {'name': 'example', 'type': 'helm', 'source': 'helm', 'run_id': '42', 'version': '1.0.0-test.1',
           'status': 'published', 'repository': 'ghcr.io/example/charts', 'ref': 'invalid',
           'releaseName': 'invalid', 'run_url': 'https://invalid.test'}
    if bad_field:
        row[bad_field] = 'invalid value'
        assert not reconciler.validate_row(row, artifact)
        return
    assert reconciler.validate_row(row, artifact)
    body = reconciler.render_comment([row])
    assert 'helm upgrade --install example oci://ghcr.io/example/charts/example --version 1.0.0-test.1' in body
    assert 'invalid' not in body


def test_foreign_bot_comment_is_ignored(reconciler: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    comments = [{'id': 1, 'user': {'type': 'Bot', 'login': 'other[bot]'}, 'body': reconciler.MARKER}]
    assert not reconciler.artifact_comments_for_head(comments)
    comments[0]['body'] = reconciler.MARKER_PREFIX + 'b' * 40 + ' -->'
    monkeypatch.setattr(reconciler, 'list_issue_comments', lambda: comments)
    monkeypatch.setattr(reconciler, 'api', lambda *_: pytest.fail('unexpected comment write'))
    reconciler.archive_older_comments()


def test_malformed_zip_is_ignored(reconciler: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(reconciler, 'download_artifact_archive', lambda _: b'invalid')
    assert reconciler.download_status({'id': 1}) is None


@pytest.mark.parametrize('code,attempts', [(401, 1), (403, 1), (503, 5), (429, 5), (0, 5)])
def test_download_failure_preserves_comment(reconciler: ModuleType, monkeypatch: pytest.MonkeyPatch,
                                             code: int, attempts: int, capsys: pytest.CaptureFixture[str]) -> None:
    calls = []

    def download(i: int) -> bytes:
        calls.append(i)
        raise reconciler.ApiError('GET', 'https://example.test/?secret', code, 'private')

    monkeypatch.setattr(reconciler, 'current_pr', lambda: {'ref': 'primary'})
    monkeypatch.setattr(reconciler, 'newest_matching_artifacts', lambda: [{'id': 1, 'name': 'example'}])
    monkeypatch.setattr(reconciler, 'download_artifact_archive', download)
    monkeypatch.setattr(reconciler.time, 'sleep', lambda _: None)
    monkeypatch.setattr(reconciler, 'api', lambda *_: pytest.fail('unexpected comment write'))
    with pytest.raises(SystemExit, match='download failed') as exc:
        reconciler.main()
    assert calls == [1] * attempts
    output = str(exc.value) + capsys.readouterr().err
    assert 'secret' not in output and 'private' not in output


@pytest.mark.parametrize('failure', ['expired', 'malformed', 'invalid'])
def test_bad_copy_does_not_block_updates(reconciler: ModuleType, monkeypatch: pytest.MonkeyPatch,
                                         failure: str, capsys: pytest.CaptureFixture[str]) -> None:
    calls = []
    comments = []
    names = {1: 'primary', 2: 'secondary', 3: 'primary'}
    sha = reconciler.HEAD_SHA
    artifacts = [{'id': i, 'name': f'prebuild-status-pr-42-sha-{sha}-helm-{name}-final',
                  'created_at': '2026-01-01T00:00:00Z', 'producer': {'id': i, 'event': 'pull_request', 'path': '.github/workflows/prebuild-helm.yml'}}
                 for i, name in names.items()]

    def download(i: int) -> bytes:
        calls.append(i)
        if i == 3 and failure == 'expired':
            raise reconciler.ApiError('GET', 'https://example.test/?secret', 410, 'private')
        if i == 3 and failure == 'malformed':
            return b'invalid'
        stream = io.BytesIO()
        with zipfile.ZipFile(stream, 'w') as archive:
            archive.writestr('status.json', json.dumps({
                'pr_number': 42, 'head_sha': sha, 'run_id': i, 'type': 'helm', 'name': names[i],
                'repository': 'ghcr.io/example/charts', 'version': 'invalid value' if i == 3 else '1.0.0',
                'status': 'published', 'source': 'helm',
            }))
        return stream.getvalue()

    monkeypatch.setattr(reconciler, 'list_artifacts', lambda: artifacts)
    monkeypatch.setattr(reconciler, 'download_artifact_archive', download)
    monkeypatch.setattr(reconciler, 'current_pr', lambda: {'ref': 'primary'})
    monkeypatch.setattr(reconciler, 'reconcile_comment', comments.append)
    monkeypatch.setattr(reconciler, 'archive_older_comments', lambda: None)
    monkeypatch.setattr(reconciler.time, 'sleep', lambda _: pytest.fail('unexpected retry'))
    reconciler.main()
    assert calls == [3, 2, 1]
    assert len(comments) == 1
    assert all(f'charts/{name} --version 1.0.0' in comments[0] for name in ('primary', 'secondary'))
    log = capsys.readouterr().err
    assert 'artifact 3 from run 3' in log and 'secret' not in log and 'private' not in log


@pytest.mark.parametrize('case', ['empty', 'stale', 'invalid'])
def test_no_update(reconciler: ModuleType, monkeypatch: pytest.MonkeyPatch, case: str) -> None:
    heads = iter([{'ref': 'primary'}, None if case == 'stale' else {'ref': 'primary'}])
    sleeps = []
    monkeypatch.setattr(reconciler, 'current_pr', lambda: next(heads))
    monkeypatch.setattr(reconciler.time, 'sleep', sleeps.append)
    monkeypatch.setattr(reconciler, 'api', lambda *_: pytest.fail('unexpected comment write'))
    monkeypatch.setattr(reconciler, 'newest_matching_artifacts',
                        lambda: [] if case == 'empty' else [{'id': 1, 'name': 'example'}])
    monkeypatch.setattr(reconciler, 'download_artifact_archive', lambda _: b'invalid')
    if case == 'stale':
        monkeypatch.setattr(reconciler, 'load_rows', lambda: [{}])
    reconciler.main()
    assert len(sleeps) == (2 if case == 'empty' else 0)


def test_incomplete_artifact_listing(reconciler: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(reconciler, 'api', lambda *_: {'total_count': 2, 'artifacts': [{}]})
    with pytest.raises(ValueError, match='Incomplete artifact listing'):
        reconciler.list_artifacts_for_run(1)


def test_bounded_member_read(reconciler: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, 'w') as archive:
        archive.writestr('status.json', '{}')
    monkeypatch.setattr(reconciler, 'download_artifact_archive', lambda _: stream.getvalue())

    def read(self: zipfile.ZipExtFile, n: int = -1) -> bytes:
        assert n == reconciler.MAX_STATUS_BYTES + 1
        return b' ' * n

    monkeypatch.setattr(zipfile.ZipExtFile, 'read', read)
    assert reconciler.download_status({'id': 1}) is None


def test_consecutive_manual_and_automatic_comments(reconciler: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    runs = []
    comments = []
    names = {1: 'primary', 2: 'secondary', 3: 'example'}
    sha = reconciler.HEAD_SHA

    def api(method: str, path: str, payload: dict | None = None) -> dict | list:
        if path.endswith('/pulls/42'):
            return {'state': 'open', 'head': {'sha': sha, 'repo': {'full_name': reconciler.REPO}}}
        if 'head_sha=' in path:
            return {'workflow_runs': runs[2:], 'total_count': len(runs[2:])}
        if '/actions/artifacts?name=' in path:
            name = f'prebuild-target-pr-42-sha-{sha}'
            assert f'name={name}&' in path
            items = [{'name': name, 'workflow_run': r} for r in runs[:2]]
            return {'artifacts': items, 'total_count': len(items)}
        if '/jobs?' in path:
            step = {'name': f'Authorized prebuild PR 42 at {sha}', 'conclusion': 'success'}
            return {'jobs': [{'name': 'Resolve and Validate PR', 'conclusion': 'success', 'steps': [step]}]}
        if '/artifacts?' in path:
            i = int(path.split('/')[-2])
            return {'artifacts': [{'id': i, 'name': f'prebuild-status-pr-42-sha-{sha}-scheduler-{names[i]}-final',
                                   'created_at': '2026-01-01T00:00:00Z'}]}
        if '/actions/runs/' in path:
            return runs[int(path.split('/')[-1]) - 1]
        if '/comments?' in path:
            return comments
        assert method == ('PATCH' if comments else 'POST')
        comments[:] = [{'id': 42, 'user': {'type': 'Bot', 'login': 'example[bot]'}, **payload}]
        return comments[0]

    def archive(i: int) -> bytes:
        stream = io.BytesIO()
        with zipfile.ZipFile(stream, 'w') as zipped:
            zipped.writestr('status.json', json.dumps({
                'pr_number': 42, 'head_sha': sha, 'run_id': str(i), 'type': 'docker', 'name': names[i],
                'repository': f'ghcr.io/example/{names[i]}', 'tag': 'test', 'status': 'published',
                'source': 'scheduler', 'ref': f'ghcr.io/example/{names[i]}:test',
            }))
        return stream.getvalue()

    monkeypatch.setattr(reconciler, 'api', api)
    monkeypatch.setattr(reconciler, 'download_artifact_archive', archive)
    for i in names:
        manual = i < 3
        runs.append({'id': i, 'event': 'workflow_dispatch' if manual else 'pull_request',
                     'path': f".github/workflows/prebuild-{'manual' if manual else 'scheduler'}.yml",
                     'head_repository': {'full_name': reconciler.REPO}, 'head_branch': 'primary',
                     'head_sha': 'b' * 40 if manual else sha})
        reconciler.main()
        for previous in range(1, i + 1):
            assert f'docker pull ghcr.io/example/{names[previous]}:test' in comments[0]['body']


@pytest.mark.parametrize('pr,sha,conclusion', [(43, 'a', 'success'), (42, 'b', 'success'), (42, 'a', 'failure')])
def test_untrusted_manual_index(reconciler: ModuleType, monkeypatch: pytest.MonkeyPatch,
                                pr: int, sha: str, conclusion: str) -> None:
    run = {'id': 42, 'head_repository': {'full_name': reconciler.REPO}, 'event': 'workflow_dispatch',
           'head_branch': 'primary', 'path': '.github/workflows/prebuild-manual.yml'}
    step = {'name': f'Authorized prebuild PR {pr} at {sha * 40}', 'conclusion': conclusion}
    job = {'name': 'Resolve and Validate PR', 'conclusion': 'success', 'steps': [step]}
    monkeypatch.setattr(reconciler, 'api', lambda *_: {'jobs': [job], 'total_count': 1})
    monkeypatch.setattr(reconciler, 'manual_runs', lambda: [run])
    monkeypatch.setattr(reconciler, 'list_workflow_runs_for_head', lambda: [])
    monkeypatch.setattr(reconciler, 'list_artifacts_for_run', lambda _: pytest.fail('unauthorized read'))
    assert reconciler.list_artifacts() == []


def test_manual_index_pagination(reconciler: ModuleType, monkeypatch: pytest.MonkeyPatch) -> None:
    pages = []
    name = f'prebuild-target-pr-42-sha-{reconciler.HEAD_SHA}'

    def api(method: str, path: str) -> dict:
        if path.endswith('/runs/42'):
            return {'id': 42}
        pages.append(path)
        items = [{'name': name, 'expired': True}] * 100 if len(pages) == 1 else [
            {'name': name, 'workflow_run': {'id': 42}}, {'name': 'unrelated'}]
        return {'total_count': 102, 'artifacts': items}

    monkeypatch.setattr(reconciler, 'api', api)
    assert reconciler.manual_runs() == [{'id': 42}]
    assert pages[-1].endswith('page=2')


def test_resolver_contract() -> None:
    workflow = yaml.safe_load((Path(__file__).parents[2] / 'workflows/prebuild-manual.yml').read_text())
    resolver = workflow['jobs']['resolve-pr']
    assert resolver['name'] == 'Resolve and Validate PR'
    assert all('checkout@' not in step.get('uses', '') for step in resolver['steps'])
    binding, index = resolver['steps'][-2:]
    assert binding['name'] == 'Authorized prebuild PR ${{ steps.pr.outputs.pr_number }} at ${{ steps.pr.outputs.head_sha }}'
    assert index['with']['name'] == 'prebuild-target-pr-${{ steps.pr.outputs.pr_number }}-sha-${{ steps.pr.outputs.head_sha }}'
    assert index['with']['retention-days'] == 7


@pytest.mark.parametrize('existing', [False, True])
@pytest.mark.parametrize('move', ['before', 'during', 'edited', 'foreign', 'restored'])
def test_publication_race(reconciler: ModuleType, monkeypatch: pytest.MonkeyPatch, existing: bool, move: str) -> None:
    head = {'ref': 'primary'}
    state = [head]
    body = reconciler.MARKER + '\ncurrent'
    target = {'id': 42, 'user': {'login': reconciler.COMMENT_AUTHOR}, 'body': reconciler.MARKER + '\nold'}
    writes = []

    def api(method: str, path: str, payload: dict | None = None) -> dict | list:
        if '/comments?' in path:
            if move == 'before':
                state[0] = None
            return [target] if existing else []
        if method == 'GET':
            assert path.endswith('/comments/42')
            if move == 'restored':
                state[0] = head
            if move == 'foreign':
                return {**target, 'user': {'login': 'other'}}
            return {**target, 'body': 'edited' if move == 'edited' else body}
        writes.append((method, path, payload['body']))
        state[0] = None
        return {'id': 42}

    monkeypatch.setattr(reconciler, 'api', api)
    monkeypatch.setattr(reconciler, 'current_pr', lambda: state[0])
    monkeypatch.setattr(reconciler, 'load_rows', lambda: [{}])
    monkeypatch.setattr(reconciler, 'render_comment', lambda _: body)
    reconciler.main()
    if move == 'before':
        assert not writes
        return
    assert writes[0][0] == ('PATCH' if existing else 'POST')
    assert writes[0][2] == body
    if move == 'during':
        assert writes[1:] == [('PATCH', '/repos/example/project/issues/comments/42', reconciler.archived_body(body))]
    else:
        assert len(writes) == 1
