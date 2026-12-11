from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock

from dynamic_agents.models import InputFile
from dynamic_agents.services.agent_runtime import SKIP_STORAGE_UNAVAILABLE, _build_user_content
from dynamic_agents.services.attachment_store import ExpiringAttachmentStore
from dynamic_agents.services.middleware import AttachmentRehydrationMiddleware

EXAMPLE_IMAGE = InputFile(name="example.png", mime_type="image/png", data="aW1hZ2U=")


def test_private_storage_scopes_deduplication_and_checks_expiration_on_each_read() -> None:
    collection = MagicMock()
    first = ExpiringAttachmentStore(collection, "private-thread-a", 60)
    second = ExpiringAttachmentStore(collection, "private-thread-b", 60)
    first_key = first.put(b"image", content_type="image/png")
    second_key = second.put(b"image", content_type="image/png")
    assert first_key != second_key
    query, update = collection.update_one.call_args.args
    assert query == {"_id": second_key, "scope": "private-thread-b"}
    assert update["$setOnInsert"]["data"] == b"image"
    assert datetime.now(timezone.utc) < update["$set"]["expires_at"] <= datetime.now(timezone.utc) + timedelta(seconds=60)
    assert collection.update_one.call_args.kwargs == {"upsert": True}

    middleware = AttachmentRehydrationMiddleware(first)
    block = {"type": "image", "mime_type": "image/png", "source": {"store_key": first_key}}
    collection.find_one.side_effect = [{"data": b"image"}, None]
    assert middleware._rehydrate_block(block)["base64"] == "aW1hZ2U="
    assert middleware._rehydrate_block(block)["type"] == "text"
    assert collection.find_one.call_count == 2
    read_query, projection = collection.find_one.call_args.args
    assert read_query["_id"] == first_key
    assert read_query["scope"] == "private-thread-a"
    assert read_query["expires_at"]["$gt"] <= datetime.now(timezone.utc)
    assert projection == {"data": 1}


def test_private_model_content_uses_references_and_never_falls_back_to_inline() -> None:
    collection = MagicMock()
    store = ExpiringAttachmentStore(collection, "private-thread", 60)
    content, skipped = _build_user_content("Check this image", [EXAMPLE_IMAGE], store=store, require_file_store=True)
    assert not skipped
    assert isinstance(content, list) and "store_key" in content[1]["source"] and "base64" not in content[1]

    collection.update_one.side_effect = OSError("Storage unavailable")
    for failed in (store, None):
        content, skipped = _build_user_content("Check this image", [EXAMPLE_IMAGE], store=failed, require_file_store=True)
        assert content == "Check this image"
        assert [item.reason for item in skipped] == [SKIP_STORAGE_UNAVAILABLE]
