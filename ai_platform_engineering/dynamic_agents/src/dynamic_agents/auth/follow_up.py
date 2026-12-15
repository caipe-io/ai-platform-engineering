"""Bearer-bound identity for private autonomous follow-up copies."""

from dynamic_agents.auth.identity import get_verified_user as get_follow_up_user

__all__ = ["get_follow_up_user"]
