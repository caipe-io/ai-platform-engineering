import { baselineMemberTuples, type BaselineFgaProfile } from "@/lib/rbac/baseline-access";
import { writeOpenFgaTuples, type TeamResourceTupleDiff } from "@/lib/rbac/openfga";
import { organizationObjectId } from "@/lib/rbac/organization";
import { getOrLoad, type CacheState } from "@/lib/server-cache";

/** Only skip redundant reconciliation. A successful repair never authorizes a request. */
export async function repairReadGrants(
  namespace: "rbac.member-repair" | "dynamic-agents.wildcard-repair",
  diff: TeamResourceTupleDiff,
  freshMs: number,
  revision?: unknown,
): Promise<CacheState> {
  const repair = async () => {
    const result = await writeOpenFgaTuples(diff);
    if (!result.enabled) throw new Error("OpenFGA reconciliation is disabled");
    return true;
  };
  if (!freshMs) {
    await repair();
    return "miss";
  }
  const result = await getOrLoad({
    namespace,
    freshMs,
    staleMs: freshMs,
    loadPool: "routes",
    allowLocalOnContention: true,
    maxEntries: 512,
  }, { organization: organizationObjectId(), diff, revision }, repair);
  return result.state;
}

export function repairMemberBaseline(
  subject: string,
  profile: BaselineFgaProfile,
  freshMs: number,
): Promise<CacheState> {
  // Only login reconciliation may repair privileged administrator grants.
  return repairReadGrants("rbac.member-repair", {
    writes: baselineMemberTuples(subject, profile),
    deletes: [],
  }, freshMs, profile.updated_at);
}
