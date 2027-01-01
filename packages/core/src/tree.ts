import type { JobSummary } from "./api.ts";
import { stackParent, type DependencyGraph } from "./graph.ts";

export type TreeRow =
  | { kind: "repo"; label: string }
  | { kind: "job"; job: JobSummary; prefix: string; hiddenParent: string | null };

export type JobRow = Extract<TreeRow, { kind: "job" }>;

export function isJobRow(row: TreeRow): row is JobRow {
  return row.kind === "job";
}

// Finished jobs left out of a list are passed over, so what was stacked on them moves up. Any other
// unlisted parent is still returned, so the list can name it.
export function treeParent(
  graph: DependencyGraph,
  id: string,
  passedOver: ReadonlySet<string>,
): string | null {
  let parent = stackParent(graph, id) ?? null;

  while (parent !== null && passedOver.has(parent)) {
    parent = stackParent(graph, parent) ?? null;
  }

  return parent;
}

export function jobTree(jobs: readonly JobSummary[]): TreeRow[] {
  const repos = Map.groupBy(jobs, (job) => job.repoId);

  return [...repos].flatMap(([repoId, repoJobs]) => {
    const rows = repoTree(repoJobs);

    return repos.size > 1
      ? [{ kind: "repo" as const, label: repoLabel(repoId, [...repos.keys()]) }, ...rows]
      : rows;
  });
}

function repoTree(jobs: readonly JobSummary[]): JobRow[] {
  const listed = new Set(jobs.map((job) => job.id));
  const children = Map.groupBy(jobs, ({ parentId }) =>
    parentId !== null && listed.has(parentId) ? parentId : null,
  );

  function below(parent: string, indent: string): JobRow[] {
    const siblings = children.get(parent) ?? [];

    return siblings.flatMap((job, index) => {
      const last = index === siblings.length - 1;

      return [
        { kind: "job", job, prefix: `${indent}${last ? "└─ " : "├─ "}`, hiddenParent: null },
        ...below(job.id, `${indent}${last ? "   " : "│  "}`),
      ];
    });
  }

  return (children.get(null) ?? []).flatMap((job) => [
    { kind: "job", job, prefix: "", hiddenParent: job.parentId },
    ...below(job.id, ""),
  ]);
}

function repoLabel(repo: string, repos: readonly string[]): string {
  const segments = repo.split("/").filter(Boolean);

  for (let count = 1; count < segments.length; count += 1) {
    const label = segments.slice(-count).join("/");

    if (repos.filter((other) => other.endsWith(`/${label}`)).length === 1) {
      return label;
    }
  }

  return repo;
}
