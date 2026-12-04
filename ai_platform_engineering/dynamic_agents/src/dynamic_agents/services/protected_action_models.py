"""Opt-in, provider-neutral contracts for ownership-checked mutations."""

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator


def check_ownership_conditions(attributes: Any, conditions: dict[str, str | None]) -> None:
    """Reusable narrowing check; providers must also enforce canonical access."""
    if not isinstance(attributes, dict):
        raise ValueError("Live ownership attributes are required")
    found = False
    for key, expected in conditions.items():
        if key not in attributes:
            continue
        found = True
        actual = attributes[key]
        if not isinstance(expected, str) or not expected or not isinstance(actual, str) or actual != expected:
            raise ValueError("Resource ownership does not match the authenticated caller")
    if not found:
        raise ValueError("No configured ownership attribute is present")


class OwnershipRule(BaseModel):
    """Match one exact live resource attribute to an authenticated claim."""

    model_config = ConfigDict(extra="forbid")

    resource_key: str = Field(min_length=1)
    claim: str = Field(min_length=1)
    email_domain: str | None = Field(default=None, pattern=r"^[a-z0-9]+(?:[.-][a-z0-9]+)*$")

    @model_validator(mode="after")
    def validate_mapping(self) -> "OwnershipRule":
        if self.email_domain and self.claim != "email":
            raise ValueError("An email local-part mapping requires the email claim")
        return self


class OwnershipPolicy(BaseModel):
    """At least one owner must be present; every configured owner must agree."""

    model_config = ConfigDict(extra="forbid")
    rules: list[OwnershipRule] = Field(min_length=1)

    @model_validator(mode="after")
    def unique_keys(self) -> "OwnershipPolicy":
        keys = [rule.resource_key for rule in self.rules]
        if len(keys) != len(set(keys)):
            raise ValueError("Ownership resource keys must be unique")
        return self


class AppActionTransport(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["app"]
    app_id: str = Field(pattern=r"^[a-z0-9][a-z0-9-]*$")
    path: str = Field(pattern=r"^/api/[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*$")


class McpActionTransport(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["mcp"]
    server_id: str = Field(pattern=r"^[A-Za-z0-9_-]+$")
    prepare_tool: str = Field(pattern=r"^[A-Za-z0-9_.-]+$")
    confirm_tool: str = Field(pattern=r"^[A-Za-z0-9_.-]+$")

    @model_validator(mode="after")
    def separate_operations(self) -> "McpActionTransport":
        if self.prepare_tool == self.confirm_tool:
            raise ValueError("Prepare and confirm must be separate MCP tools")
        return self


class ProtectedActionConfig(BaseModel):
    """Saved agent configuration, never supplied by the model's tool arguments."""

    model_config = ConfigDict(extra="forbid")
    name: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_-]{0,63}$")
    description: str = Field(min_length=1)
    parameters: dict[str, Any]
    transport: AppActionTransport | McpActionTransport = Field(discriminator="kind")
    # None delegates to the backend's canonical policy, as the EC2 adapter does.
    # Rules can only narrow that backend policy; they do not grant access.
    ownership: OwnershipPolicy | None = None
