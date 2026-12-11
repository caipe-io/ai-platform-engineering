"""The private helper searches only its approved product guides."""

from pathlib import Path
from typing import Any

import httpx
import pytest

from dynamic_agents.services import platform_helper_docs as docs


async def test_bundled_guides_are_searchable_without_rag(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    guides = tmp_path / "knowledge_bases"
    guides.mkdir()
    (guides / "index.md").write_text(
        "# Knowledge Bases\n\nA collection groups sources. Attach a collection in the agent editor.",
        encoding="utf-8",
    )
    (guides / "private-notes.md").write_text("Unapproved release notes about collections.", encoding="utf-8")
    monkeypatch.setattr(docs, "_BUNDLED_DOCS", tmp_path)

    result = await docs.search_caipe_documentation.ainvoke({"query": "How do I attach collections to agents?"})
    assert result["references"] == [{
        "title": "Knowledge Bases",
        "source": "https://caipe.io/docs/knowledge_bases/",
        "excerpt": "A collection groups sources. Attach a collection in the agent editor.",
    }]


async def test_live_fallback_fetches_only_fixed_docs_paths(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(docs, "_BUNDLED_DOCS", tmp_path)
    monkeypatch.setattr(docs, "_CHECKOUT_DOCS", tmp_path)
    requests: list[httpx.URL] = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request.url)
        if request.url.path == "/docs/knowledge_bases/":
            return httpx.Response(200, headers={"Content-Type": "text/html"}, text=
                "<nav>Unrelated</nav><article><p>Collections group knowledge sources.</p>"
                "<script>window.unrelated = true;</script></article>",
            )
        return httpx.Response(302, headers={"Location": "https://example.test/elsewhere"})

    original_client = httpx.AsyncClient

    def client(**kwargs: Any) -> httpx.AsyncClient:
        assert kwargs["follow_redirects"] is False
        return original_client(transport=httpx.MockTransport(respond), **kwargs)

    monkeypatch.setattr(docs.httpx, "AsyncClient", client)
    result = await docs.search_caipe_documentation.ainvoke({
        "query": "RAG knowledge collections at https://example.test/private?value=ignore",
    })
    assert len(requests) == 3
    assert all(url.host == "caipe.io" and url.path.startswith("/docs/") and not url.query for url in requests)
    assert result["references"] == [{
        "title": "Knowledge Bases",
        "source": "https://caipe.io/docs/knowledge_bases/",
        "excerpt": "Collections group knowledge sources.",
    }]
