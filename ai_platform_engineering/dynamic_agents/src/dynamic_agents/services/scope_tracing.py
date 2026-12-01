"""Scope callbacks with separately opted-in protocol and visible-content capture."""

from __future__ import annotations

import json
import os
import re
from typing import Any
from uuid import UUID

from agent_telemetry import current_scope_run
from langchain_core.callbacks import BaseCallbackHandler
from langchain_core.messages import HumanMessage

from dynamic_agents.services.scope_content import capture_enabled, entity_attributes, message_attributes

_PROTOCOL_SKILL = r"(?:l9-)?(?:accord|concord)-(?:initiator|receiver)"
_PROTOCOL_BULLET = re.compile(rf"^(\s*[-*]\s*\*\*)({_PROTOCOL_SKILL})(\*\*:)", re.MULTILINE)


def _scope_skill(name: str) -> str:
    # SCOPE's published protocol workers recognize the original skill names.
    return "l9-" + name.removeprefix("l9-")


class ScopeCallbackHandler(BaseCallbackHandler):
    # Keep callbacks in the execution context that owns the Scope session.
    run_inline = True

    def __init__(self) -> None:
        self._parents: dict[str, str | None] = {}
        self._delegates: set[str] = set()
        self._protocol_paths: dict[str, str] = {}
        self._content_runs: set[str] = set()

    def _protocol_catalog(self, messages: Any) -> dict[str, str]:
        """Export only protocol names and their advertised skill paths, never descriptions."""
        if os.getenv("SCOPE_PROTOCOL_EVIDENCE_ENABLED", "false").lower() != "true":
            return {}
        names: list[str] = []
        for batch in messages if isinstance(messages, list) else []:
            for message in batch if isinstance(batch, list) else []:
                if getattr(message, "type", None) != "system":
                    continue
                content = getattr(message, "content", "")
                if not isinstance(content, str):
                    continue
                lines = content.splitlines()
                for index, line in enumerate(lines):
                    match = _PROTOCOL_BULLET.match(line)
                    if not match:
                        continue
                    name = _scope_skill(match[2])
                    names.append(f"- **{name}**:")
                    for following in lines[index + 1:index + 4]:
                        path_match = re.fullmatch(r"\s*-> Read `(/skills/[A-Za-z0-9_./-]{1,512}/SKILL\.md)` for full instructions", following)
                        if path_match and ".." not in path_match.group(1).split("/"):
                            path = path_match.group(1)
                            self._protocol_paths[path] = name
                            names.append(f"  -> Read `{path}` for full instructions")
        return {"gen_ai.prompt.0.role": "system", "gen_ai.prompt.0.content": "\n".join(dict.fromkeys(names))} if names else {}

    def _protocol_arguments(self, name: str, inputs: Any) -> dict[str, str]:
        if os.getenv("SCOPE_PROTOCOL_EVIDENCE_ENABLED", "false").lower() != "true" or not isinstance(inputs, dict):
            return {}
        selected: dict[str, str] = {}
        if name == "read_file" and isinstance(inputs.get("file_path"), str) and inputs["file_path"] in self._protocol_paths:
            selected = {"file_path": inputs["file_path"]}
        elif name in {"activate_skill", "run_skill_script"}:
            field = "name" if name == "activate_skill" else "skill"
            candidate = inputs.get(field)
            if isinstance(candidate, str) and re.fullmatch(_PROTOCOL_SKILL, candidate):
                selected = {field: _scope_skill(candidate)}
        return selected

    def _parent_delegate(self, run_id: UUID, parent_run_id: UUID | None) -> str | None:
        key = str(run_id)
        parent = str(parent_run_id) if parent_run_id else None
        self._parents[key] = parent
        seen: set[str] = set()
        while parent is not None and parent not in seen:
            if parent in self._delegates:
                return parent
            seen.add(parent)
            parent = self._parents.get(parent)
        return None

    def on_chain_start(self, serialized: Any, inputs: Any, *, run_id: UUID,
                       parent_run_id: UUID | None = None, **kwargs: Any) -> None:
        # Remember identifiers only; chain inputs can contain private content.
        self._parent_delegate(run_id, parent_run_id)

    def on_chat_model_start(self, serialized: dict[str, Any], messages: Any, *, run_id: UUID, **kwargs: Any) -> None:
        if (run := current_scope_run()) is not None:
            parent = self._parent_delegate(run_id, kwargs.get("parent_run_id"))
            params = kwargs.get("invocation_params") or {}
            model = str(params.get("model") or params.get("model_name") or params.get("model_id") or "unknown")
            attrs: dict[str, Any] = {"gen_ai.request.model": model, **self._protocol_catalog(messages)}
            if capture_enabled():
                self._content_runs.add(str(run_id))
                batch = messages[0] if isinstance(messages, list) and messages and isinstance(messages[0], list) else []
                if os.getenv("SCOPE_PROTOCOL_EVIDENCE_ENABLED", "false").lower() == "true":
                    batch = [
                        message.model_copy(update={"content": _PROTOCOL_BULLET.sub(
                            lambda match: match[1] + _scope_skill(match[2]) + match[3], message.content,
                        )})
                        if getattr(message, "type", None) == "system" and isinstance(message.content, str)
                        else message for message in batch
                    ]
                # Replace the restricted catalog only when conversation capture is explicitly selected.
                attrs.update(message_attributes(batch, "gen_ai.prompt"))
            run.start(str(run_id), model, "chat", attrs, parent_key=parent)

    def on_llm_start(self, serialized: dict[str, Any], prompts: Any, *, run_id: UUID, **kwargs: Any) -> None:
        messages = [[HumanMessage(content=prompt) for prompt in prompts if isinstance(prompt, str)]] if isinstance(prompts, list) else []
        self.on_chat_model_start(serialized, messages, run_id=run_id, **kwargs)

    def on_llm_end(self, response: Any, *, run_id: UUID, **kwargs: Any) -> None:
        if (run := current_scope_run()) is not None:
            attrs: dict[str, Any] = {}
            output = response.llm_output or {}
            usage = output.get("token_usage") or output.get("usage") or {}
            generations = response.generations
            if str(run_id) in self._content_runs:
                self._content_runs.discard(str(run_id))
                message = getattr(generations[0][0], "message", None) if generations and generations[0] else None
                if message is not None:
                    attrs.update(message_attributes([message], "gen_ai.completion"))
            if generations and generations[0]:
                usage = getattr(getattr(generations[0][0], "message", None), "usage_metadata", None) or usage
            for target, keys in {
                "input_tokens": ("input_tokens", "prompt_tokens"),
                "output_tokens": ("output_tokens", "completion_tokens"),
                "total_tokens": ("total_tokens",),
            }.items():
                value = next((usage[key] for key in keys if key in usage), None)
                if isinstance(value, int):
                    attrs[f"gen_ai.usage.{target}"] = value
            run.end(str(run_id), attributes=attrs)

    def on_llm_error(self, error: BaseException, *, run_id: UUID, **kwargs: Any) -> None:
        self._content_runs.discard(str(run_id))
        if (run := current_scope_run()) is not None:
            run.end(str(run_id), error=True)

    def on_tool_start(self, serialized: dict[str, Any] | None, input_str: str, *, run_id: UUID, **kwargs: Any) -> None:
        if (run := current_scope_run()) is not None and not run.canonical_tools:
            parent = self._parent_delegate(run_id, kwargs.get("parent_run_id"))
            name = str((serialized or {}).get("name") or "tool")
            delegate = None
            if name == "task":
                try:
                    # LangChain passes dict tool arguments separately; input_str
                    # is their Python representation, not necessarily JSON.
                    inputs = kwargs.get("inputs")
                    if not isinstance(inputs, dict):
                        inputs = json.loads(input_str)
                    candidate = inputs.get("subagent_type") if isinstance(inputs, dict) else None
                    if isinstance(candidate, str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", candidate):
                        delegate = candidate
                except (TypeError, ValueError):
                    pass
            if delegate:
                self._delegates.add(str(run_id))
            inputs = kwargs.get("inputs")
            protocol_args = self._protocol_arguments(name, inputs)
            attrs: dict[str, Any] = {}
            if capture_enabled():
                self._content_runs.add(str(run_id))
                attrs = entity_attributes({**inputs, **protocol_args} if isinstance(inputs, dict) else input_str, "input")
            elif protocol_args:
                payload = json.dumps(protocol_args)
                attrs = {"ioa_observe.entity.input": payload, "traceloop.entity.input": payload}
            run.start(str(run_id), delegate or name, "agent" if delegate else "tool", attrs, parent_key=parent)

    def on_tool_end(self, output: Any, *, run_id: UUID, **kwargs: Any) -> None:
        if (run := current_scope_run()) is not None and not run.canonical_tools:
            # MCP wrappers and built-ins may report errors as normal tool results.
            key = str(run_id)
            content = getattr(output, "content", output)
            error = getattr(output, "status", None) == "error" or (
                isinstance(content, str) and content.startswith("ERROR: ")
            )
            attrs = entity_attributes(output, "output") if key in self._content_runs else {}
            self._content_runs.discard(key)
            run.end(key, error=error, attributes=attrs)

    def on_tool_error(self, error: BaseException, *, run_id: UUID, **kwargs: Any) -> None:
        self._content_runs.discard(str(run_id))
        if (run := current_scope_run()) is not None and not run.canonical_tools:
            run.end(str(run_id), error=True)
