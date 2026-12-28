import { LINEAR_API_URL, LINEAR_TEAM_KEY } from "../config.ts";

export interface LinearIssue {
  id: string; identifier: string; title: string; state: string; labels: string[];
  description: string; completedAt: string | null; canceledAt: string | null; createdAt: string;
}
export interface LinearClient {
  teamId(): Promise<string>;
  issues(includeArchived: boolean): Promise<LinearIssue[]>;
  ensureLabel(name: string): Promise<string>;
  ensureState(name: string, type: "started" | "completed"): Promise<string>;
  createIssue(input: { title: string; description: string; labelIds: string[]; stateId: string }): Promise<LinearIssue>;
  setState(issueId: string, stateName: string): Promise<void>;
  updateDescription(issueId: string, description: string): Promise<void>;
  comment(issueId: string, body: string): Promise<void>;
  archive(issueId: string): Promise<void>;
}

const ISSUE_FIELDS = "id identifier title description createdAt completedAt canceledAt state { name } labels { nodes { name } }";

interface IssueNode {
  id: string; identifier: string; title: string; description: string | null;
  createdAt: string; completedAt: string | null; canceledAt: string | null;
  state: { name: string }; labels: { nodes: Array<{ name: string }> };
}
interface Named { id: string; name: string; }

const toIssue = (node: IssueNode): LinearIssue => ({
  id: node.id, identifier: node.identifier, title: node.title,
  description: node.description ?? "", createdAt: node.createdAt, completedAt: node.completedAt, canceledAt: node.canceledAt,
  state: node.state.name, labels: node.labels.nodes.map((label) => label.name),
});

export function makeLinear(apiKey: string, fetchImpl: typeof fetch = fetch): LinearClient {
  async function gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const res = await fetchImpl(LINEAR_API_URL, {
      method: "POST",
      headers: { authorization: apiKey, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const text = await res.text();
    let body: { data?: T; errors?: unknown } | undefined;
    try {
      body = JSON.parse(text);
    } catch {
      // Gateway errors are not JSON; the raw text goes into the Error below.
    }
    if (!res.ok || body?.errors || !body?.data) {
      throw new Error(`Linear ${res.status}: ${body?.errors ? JSON.stringify(body.errors) : text}`);
    }
    return body.data;
  }

  async function teamId(): Promise<string> {
    const data = await gql<{ teams: { nodes: Array<{ id: string }> } }>(
      "query($teamKey: String!) { teams(filter: { key: { eq: $teamKey } }) { nodes { id } } }",
      { teamKey: LINEAR_TEAM_KEY },
    );
    const team = data.teams.nodes[0];
    if (!team) throw new Error(`Linear team ${LINEAR_TEAM_KEY} not found`);
    return team.id;
  }

  async function teamStates(id: string): Promise<Named[]> {
    const data = await gql<{ team: { states: { nodes: Named[] } } }>(
      "query($id: String!) { team(id: $id) { states(first: 100) { nodes { id name } } } }",
      { id },
    );
    return data.team.states.nodes;
  }

  return {
    teamId,

    async issues(includeArchived) {
      const all: LinearIssue[] = [];
      let after: string | null = null;
      do {
        const data: { issues: { nodes: IssueNode[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } } =
          await gql(
            `query($teamKey: String!, $includeArchived: Boolean, $after: String) {
              issues(filter: { team: { key: { eq: $teamKey } } }, includeArchived: $includeArchived, first: 100, after: $after) {
                nodes { ${ISSUE_FIELDS} }
                pageInfo { hasNextPage endCursor }
              }
            }`,
            { teamKey: LINEAR_TEAM_KEY, includeArchived, after },
          );
        all.push(...data.issues.nodes.map(toIssue));
        after = data.issues.pageInfo.hasNextPage ? data.issues.pageInfo.endCursor : null;
      } while (after);
      return all;
    },

    async ensureLabel(name) {
      // Label names collide case-insensitively across the workspace and the team, so search both.
      const existing = await gql<{ issueLabels: { nodes: Array<{ id: string; team: { key: string } | null }> } }>(
        "query($name: String!) { issueLabels(filter: { name: { eqIgnoreCase: $name } }) { nodes { id name team { key } } } }",
        { name },
      );
      const found = existing.issueLabels.nodes.find((label) => !label.team || label.team.key === LINEAR_TEAM_KEY);
      if (found) return found.id;
      const team = await teamId();
      const data = await gql<{ issueLabelCreate: { issueLabel: { id: string } } }>(
        "mutation($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { issueLabel { id } } }",
        { input: { teamId: team, name } },
      );
      return data.issueLabelCreate.issueLabel.id;
    },

    async ensureState(name, type) {
      const team = await teamId();
      const found = (await teamStates(team)).find((state) => state.name === name);
      if (found) return found.id;
      // Linear requires a color when creating a workflow state.
      const data = await gql<{ workflowStateCreate: { workflowState: { id: string } } }>(
        "mutation($input: WorkflowStateCreateInput!) { workflowStateCreate(input: $input) { workflowState { id } } }",
        { input: { teamId: team, name, type, color: "#5e6ad2" } },
      );
      return data.workflowStateCreate.workflowState.id;
    },

    async createIssue(input) {
      const data = await gql<{ issueCreate: { issue: IssueNode } }>(
        `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { ${ISSUE_FIELDS} } } }`,
        { input: { teamId: await teamId(), ...input } },
      );
      return toIssue(data.issueCreate.issue);
    },

    async setState(issueId, stateName) {
      const state = (await teamStates(await teamId())).find((s) => s.name === stateName);
      if (!state) throw new Error(`Linear state "${stateName}" not found`);
      await gql(
        "mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }",
        { id: issueId, input: { stateId: state.id } },
      );
    },

    async updateDescription(issueId, description) {
      await gql(
        "mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }",
        { id: issueId, input: { description } },
      );
    },

    async comment(issueId, body) {
      await gql(
        "mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }",
        { input: { issueId, body } },
      );
    },

    async archive(issueId) {
      await gql("mutation($id: String!) { issueArchive(id: $id) { success } }", { id: issueId });
    },
  };
}

export function pickedCounts(
  issues: LinearIssue[],
  labels: { bot: string; feature: string; fix: string },
): { feature: number; fix: number } {
  // ensureLabel reuses existing labels whatever their case, so match the same way.
  const has = (issue: LinearIssue, name: string) => issue.labels.some((l) => l.toLowerCase() === name.toLowerCase());
  const ours = issues.filter((issue) => has(issue, labels.bot));
  return {
    feature: ours.filter((issue) => has(issue, labels.feature)).length,
    fix: ours.filter((issue) => has(issue, labels.fix)).length,
  };
}

/** Every finished issue of the team, ours or not: they all count toward the plan's 250. */
export function dueForArchive(issues: LinearIssue[], now: Date, retentionDays: number): LinearIssue[] {
  const cutoff = now.getTime() - retentionDays * 86_400_000;
  return issues.filter((issue) => {
    const endedAt = issue.state === "Done" ? issue.completedAt : issue.state === "Canceled" ? issue.canceledAt : null;
    return endedAt !== null && Date.parse(endedAt) < cutoff;
  });
}
