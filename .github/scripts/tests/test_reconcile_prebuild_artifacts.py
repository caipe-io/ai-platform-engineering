"""Trust-boundary tests for privileged prebuild status consumption."""

import importlib.util
import io
import json
from pathlib import Path
from types import ModuleType
from unittest.mock import MagicMock
import zipfile

import pytest


@pytest.fixture
def reconciler(monkeypatch: pytest.MonkeyPatch) -> ModuleType:
    for key, value in {
        'GITHUB_REPOSITORY': 'example/project', 'GITHUB_TOKEN': 'test-token',
        'COMMENT_APP_SLUG': 'example', 'PR_NUMBER': '42', 'HEAD_SHA': 'a' * 40,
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


@pytest.mark.parametrize('event,path,repo,sha,expected', [
    ('pull_request', 'prebuild-helm', 'example/project', 'a', True),
    ('pull_request', 'prebuild-helm', 'example/fork', 'a', False),
    ('pull_request', 'tests-unit-tests', 'example/project', 'a', False),
    ('pull_request', 'prebuild-helm', 'example/project', 'b', False),
    ('workflow_dispatch', 'prebuild-manual', 'example/project', 'b', False),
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
