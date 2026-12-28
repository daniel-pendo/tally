export interface BacklogIssue {
  id: string; type: "feature" | "fix"; area: string; title: string; body: string; size: "S" | "M" | "L";
}

const ID = /^(feat|fix)-\d{4}$/;
const PREFIX = { feature: "feat", fix: "fix" } as const;

export function validateBacklog(issues: unknown): BacklogIssue[] {
  if (!Array.isArray(issues)) throw new Error("backlog must be an array");
  const seen = new Set<string>();
  const valid = issues.map((raw, index): BacklogIssue => {
    const { id, type, area, title, body, size } = (raw ?? {}) as Record<string, unknown>;
    const fail = (field: string): never => {
      throw new Error(`backlog issue ${typeof id === "string" ? id : `#${index}`}: bad ${field}`);
    };
    const text = (value: unknown, field: string): string =>
      typeof value === "string" && value.trim() !== "" ? value : fail(field);

    if (type !== "feature" && type !== "fix") return fail("type");
    if (typeof id !== "string" || !ID.test(id) || !id.startsWith(`${PREFIX[type]}-`)) return fail("id");
    if (size !== "S" && size !== "M" && size !== "L") return fail("size");
    if (seen.has(id)) throw new Error(`backlog issue ${id}: duplicate id`);
    seen.add(id);
    return { id, type, area: text(area, "area"), title: text(title, "title"), body: text(body, "body"), size };
  });
  return valid.sort((a, b) => a.id.localeCompare(b.id));
}

/** `picked` is how many of each type are already taken, so it is also the next index. */
export function pickNext(
  issues: BacklogIssue[],
  picked: { feature: number; fix: number },
): { feature: BacklogIssue; fixes: BacklogIssue[] } {
  const feature = issues.filter((i) => i.type === "feature")[picked.feature];
  const fixes = issues.filter((i) => i.type === "fix").slice(picked.fix, picked.fix + 3);
  if (!feature || fixes.length < 3) throw new Error("backlog exhausted");
  return { feature, fixes };
}
