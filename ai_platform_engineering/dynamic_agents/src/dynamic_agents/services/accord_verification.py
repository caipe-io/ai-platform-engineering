"""Apply CAIPE's verification ownership policy to the pinned ACCORD CLI."""

import json
import runpy
import sys


def owned_holdings(
    universe: list[str], claims: dict[str, list[str]], owners: dict[str, str],
) -> tuple[dict[str, list[str]], list[str]]:
    assigned = {agent: [] for agent in claims}
    uncovered = []
    for item in dict.fromkeys(universe):
        owner = owners[item]
        if item in claims.get(owner, []):
            assigned[owner].append(item)
        else:
            uncovered.append(item)
    return assigned, uncovered


def eligible_checks(checks: list[dict], owners: dict[str, str]) -> list[dict]:
    eligible = []
    for check in checks:
        criterion, covers = check.get("criterion"), check.get("covers")
        if not isinstance(criterion, str) or not criterion.strip() or not isinstance(covers, list):
            continue
        owned = [item for item in covers if isinstance(item, str) and owners.get(item) == check["agent"]]
        if owned:
            eligible.append({**check, "covers": owned})
    return eligible


def run(script: str, owners: dict[str, str], argv: list[str]) -> int:
    main = runpy.run_path(script)["main"]
    cli = main.__globals__
    assign_checks = cli["assign_checks"]
    build_verify_msg = cli["build_verify_msg"]
    validate_reply = cli["validate_reply"]
    assemble_lock = cli["assemble_lock"]
    cmd_handle, cmd_verify = cli["cmd_handle"], cli["cmd_verify"]

    def build_scoped_verify(state):
        body = build_verify_msg(state).partition("\n\n")[2]
        body += f"\n\nVERIFICATION_OWNERS: {json.dumps(owners)}"
        body += "\nClaim only the requirements and check coverage assigned to your own agent ID."
        return cli["_wrap_msg"](state, body)

    def validate_scoped_reply(state, phase, agent, reply):
        validate_reply(state, phase, agent, reply)
        if phase == "verify" and cli["parse_responses"]([reply])[0].get("agent") != agent:
            raise cli["AccordError"](f"VERIFY reply must name its replying agent {agent}. Nothing was recorded.")

    def assemble_scoped_lock(state):
        contract = assemble_lock(state)
        checked = {item for check in state["checks"] for item in check["covers"]}
        objective = contract["verifiable_objective"]
        objective["verification_owners"] = owners
        objective["unverifiable_clauses"] = [item for item in state["objective_clauses"] if item not in checked]
        return contract

    def handle_with_plan(args, state):
        state["verification_owners"] = owners
        return cmd_handle(args, state)

    def verify_with_plan(args, state):
        state["verification_owners"] = owners
        state["required_knowledge"] = cli["read_json"](args.required_knowledge, [])
        state["objective_clauses"] = cli["read_json"](args.objective_clauses, [])
        return cmd_verify(args, state)

    # Keep the CLI's protocol phases, delivery checks, and state handling.
    cli.update(
        assign_holdings=lambda requirements, claims: owned_holdings(requirements, claims, owners),
        assign_checks=lambda checks, clauses: assign_checks(eligible_checks(checks, owners), clauses),
        _covered_clauses=lambda check, clauses: {i for i, item in enumerate(clauses) if item in check["covers"]},
        build_verify_msg=build_scoped_verify,
        validate_reply=validate_scoped_reply,
        assemble_lock=assemble_scoped_lock,
        cmd_handle=handle_with_plan,
        cmd_verify=verify_with_plan,
    )
    return main(argv)


if __name__ == "__main__":
    script, serialized_owners, *argv = sys.argv[1:]
    sys.exit(run(script, json.loads(serialized_owners), argv))
