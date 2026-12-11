"""Search release-matched product guides and their fixed public URLs."""

import asyncio
import logging
import re
from dataclasses import dataclass
from functools import lru_cache
from html.parser import HTMLParser
from pathlib import Path

import httpx
from langchain_core.tools import tool

logger = logging.getLogger(__name__)

_PUBLIC_DOCS = "https://caipe.io/docs/"
_BUNDLED_DOCS = Path("/app/help-docs")
_CHECKOUT_DOCS = Path(__file__).resolve().parents[5] / "docs" / "docs"
_MAX_PAGE_BYTES = 512 * 1024
_MAX_RESULTS = 3
_MAX_EXCERPT = 1_200
_WORDS = re.compile(r"[^\W_]+", re.UNICODE)
_STOP_WORDS = frozenset("a an and are can do does for how i in is it me my of on or the to use what where with you".split())


@dataclass(frozen=True)
class _Guide:
    path: str
    title: str
    topics: str

    @property
    def url(self) -> str:
        path = self.path.removesuffix(".md").removesuffix("/index")
        return f"{_PUBLIC_DOCS}{path}/"


_GUIDES = (
    _Guide("getting-started/first-agent.md", "Your first agent", "agent create clone prompt model tool sharing private"),
    _Guide("getting-started/user-interfaces.md", "User interfaces", "chat navigation interface help conversation"),
    _Guide("features/admin-settings.md", "Settings and Admin", "defaults system configuration platform llm admin settings"),
    _Guide("features/platform-mcp.md", "Platform MCP", "helper connect codex claude oauth proposals review permissions"),
    _Guide("features/agent-builder.md", "Agent Builder", "agent prompt testing editing clone models"),
    _Guide("features/model-providers.md", "Model provider connections", "llm provider models platform default credentials"),
    _Guide("features/workflows.md", "Workflows", "workflow steps approval retry workflow runs"),
    _Guide("features/harness-runtimes.md", "Harness Engine and runtimes", "harness session streaming native runtime"),
    _Guide("knowledge_bases/index.md", "Knowledge Bases", "RAG search collection datasource agent attach permissions sharing"),
    _Guide("knowledge_bases/ingestors.md", "Ingestors", "ingest crawl website web loader datasource documentation"),
    _Guide("knowledge_bases/mcp-tools.md", "Knowledge Base MCP tools", "mcp knowledge search tools availability"),
    _Guide("architecture/scheduler.md", "Scheduler", "schedule scheduled cron agent recurring execution"),
    _Guide("architecture/autonomous-agents.md", "Autonomous agents", "autonomous task trigger schedule webhook"),
    _Guide("security/rbac/feature-guide.md", "Roles and permissions", "role rbac share ownership read write visibility team"),
)


def _terms(text: str) -> set[str]:
    words = _WORDS.findall(text.casefold())
    return {word.removesuffix("s") if len(word) > 4 else word for word in words if word not in _STOP_WORDS}


@lru_cache(maxsize=2)
def _bundled_guides(root: Path) -> tuple[tuple[_Guide, str], ...]:
    guides = []
    for guide in _GUIDES:
        path = root / guide.path
        try:
            with path.open(encoding="utf-8") as source:
                body = source.read(_MAX_PAGE_BYTES + 1)
        except FileNotFoundError:
            continue
        except (OSError, UnicodeError):
            logger.warning("Could not read a bundled helper guide")
            continue
        if len(body) <= _MAX_PAGE_BYTES:
            body = re.sub(r"\A---\n.*?\n---\n", "", body, flags=re.S)
            body = re.sub(r"^ *(```|~~~).*?^ *\1[^\n]*", "", body, flags=re.M | re.S)
            guides.append((guide, body))
    return tuple(guides)


class _ArticleText(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self._article = False
        self._skip: str | None = None
        self.text: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "article":
            self._article = True
        if self._article and self._skip is None and tag in {"script", "style", "nav", "pre", "svg"}:
            self._skip = tag

    def handle_endtag(self, tag: str) -> None:
        if tag == self._skip:
            self._skip = None
        if tag == "article":
            self._article = False
        if self._article and self._skip is None and tag in {"p", "li", "tr", "h1", "h2", "h3"}:
            self.text.append("\n\n")

    def handle_data(self, data: str) -> None:
        if self._article and self._skip is None and data.strip():
            self.text.append(data.strip())


async def _pull_public_guide(client: httpx.AsyncClient, guide: _Guide) -> tuple[_Guide, str]:
    try:
        async with client.stream("GET", guide.url) as response:
            response.raise_for_status()
            if "text/html" not in response.headers.get("content-type", ""):
                return guide, ""
            body = bytearray()
            async for chunk in response.aiter_bytes():
                if len(body) + len(chunk) > _MAX_PAGE_BYTES:
                    return guide, ""
                body.extend(chunk)
        parser = _ArticleText()
        parser.feed(body.decode("utf-8", errors="replace"))
        return guide, " ".join(parser.text)
    except httpx.HTTPError:
        return guide, ""


def _references(guides: tuple[tuple[_Guide, str], ...], query: set[str]) -> list[dict[str, str]]:
    ranked: list[tuple[int, _Guide, str]] = []
    for guide, body in guides:
        title_score = len(query & _terms(f"{guide.title} {guide.topics}"))
        sections = re.split(r"\n(?=#{1,6} )|\n\s*\n", body)
        relevant = max(sections, key=lambda section: len(query & _terms(section)), default="")
        score = title_score * 2 + len(query & _terms(relevant))
        if score and relevant.strip():
            ranked.append((score, guide, relevant))
    ranked.sort(key=lambda result: -result[0])
    return [
        {"title": guide.title, "source": guide.url, "excerpt": " ".join(excerpt.split())[:_MAX_EXCERPT]}
        for _, guide, excerpt in ranked[:_MAX_RESULTS]
    ]


@tool
async def search_caipe_documentation(query: str) -> dict[str, object]:
    """Find official product guidance about CAIPE features, setup, and permissions."""
    if not query.strip() or len(query) > 300:
        return {"error": "Use a nonempty documentation query of at most 300 characters."}
    query_terms = _terms(query)
    local = _bundled_guides(_BUNDLED_DOCS) or _bundled_guides(_CHECKOUT_DOCS)
    if local:
        return {"references": _references(local, query_terms)}

    # Only fixed product paths are reachable. The query stays in this process.
    candidates = sorted(_GUIDES, key=lambda guide: -len(query_terms & _terms(f"{guide.title} {guide.topics}")))
    selected = candidates[:_MAX_RESULTS]
    try:
        async with (
            asyncio.timeout(6),
            httpx.AsyncClient(follow_redirects=False, trust_env=False, timeout=4, headers={"Accept": "text/html"}) as client,
        ):
            pulled = await asyncio.gather(*(_pull_public_guide(client, guide) for guide in selected))
    except TimeoutError:
        return {"references": [], "documentation": _PUBLIC_DOCS}
    references = _references(tuple(pulled), query_terms)
    return {"references": references, **({"documentation": _PUBLIC_DOCS} if not references else {})}
