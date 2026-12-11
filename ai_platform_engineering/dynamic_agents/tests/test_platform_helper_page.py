"""Page references enter model requests without becoming tool or history content."""

from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
from langchain.agents.middleware import ModelRequest
from langchain_core.messages import ToolMessage

from dynamic_agents.auth.token_context import platform_chat_token
from dynamic_agents.services import platform_helper_page as page


@pytest.mark.asyncio
async def test_page_description_has_no_selector_and_uses_current_turn_projection(monkeypatch: pytest.MonkeyPatch) -> None:
    post = AsyncMock(return_value=httpx.Response(
        200, json={"page": "Admin / Defaults", "fields": [{"label": "Model", "current": "Example model"}]},
        request=httpx.Request("POST", "https://example.test"),
    ))
    client = MagicMock()
    client.__aenter__.return_value.post = post
    monkeypatch.setattr(page.httpx, "AsyncClient", lambda **kwargs: client)
    tool = page.build_helper_page_tool("https://example.test")
    token = platform_chat_token.set("example-browser-bearer")
    try:
        with page.helper_page_scope("example-lease"):
            marker = await tool.ainvoke({})
            assert "Example model" not in marker
            post.assert_awaited_once_with(
                "https://example.test/api/platform/helper/page",
                headers={"Authorization": "Bearer example-browser-bearer", "X-Caipe-Helper-Turn": "example-lease"},
            )
            state_message = ToolMessage(content=marker, tool_call_id="test-call", name=tool.name)
            request = ModelRequest(model=MagicMock(), messages=[state_message], state={"messages": [state_message]}, tools=[tool])
            adapted = page.HelperPageMiddleware._adapt(request)
            assert "Example model" in adapted.messages[0].content
            assert adapted.state["messages"][0].content == marker

        removed = page.HelperPageMiddleware._adapt(request)
        assert not removed.tools
        assert "Example model" not in removed.messages[0].content
        with page.helper_page_scope("another-lease"):
            later = page.HelperPageMiddleware._adapt(request)
            assert "Earlier page details are unavailable" in later.messages[0].content
            assert "Example model" not in later.messages[0].content
        assert "unavailable" in await tool.ainvoke({})
        assert post.await_count == 1
    finally:
        platform_chat_token.reset(token)
