# Argo CD MCP tests

Run these commands from the Argo CD MCP directory with its dependencies installed.
The client and application tests mock HTTP requests.

```bash
ARGOCD_API_URL=https://example.test ARGOCD_API_TOKEN=example uv run python tests/run_all_tests.py
```

The script runner executes each file as a program. Use pytest for the status
filter cases, which have no script entry point.

```bash
uv run --with pytest pytest -q tests/test_api_client.py tests/test_applications_filter.py tests/test_applications_status_filter.py
```

- `test_api_client.py` checks response handling, connection errors and nested request bodies.
- `test_applications_filter.py` checks the query parameters sent to the applications API.
- `test_applications_status_filter.py` checks local status filtering before pagination.
- `test_applications_none_handling.py` covers missing data and summary responses.
- `test_api_version.py` and `test_projects.py` cover version lookup and project listing.
