"""Check the filters delegated to the applications API."""

import asyncio
import os
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

os.environ.setdefault("ARGOCD_API_URL", "https://example.test")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from tools.api_v1_applications import list_applications  # noqa: E402


def test_list_applications_forwards_filters() -> None:
    request = AsyncMock(return_value=(True, {"items": []}))
    with patch("tools.api_v1_applications.make_api_request", request):
        result = asyncio.run(list_applications(
            name="example", project="primary", repo="https://example.test/repo",
            namespace="secondary", summary_only=True,
        ))

    request.assert_awaited_once_with(
        "/api/v1/applications",
        params={
            "name": "example",
            "project": "primary",
            "repo": "https://example.test/repo",
            "appNamespace": "secondary",
        },
    )
    assert result["items"] == []
    assert result["pagination"]["total_items"] == 0


if __name__ == "__main__":
    test_list_applications_forwards_filters()
