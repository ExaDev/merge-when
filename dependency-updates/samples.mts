import assert from "node:assert/strict";
import { type Fetcher, type Outcome, sweep } from "./sweep.mts";

const now = new Date("2026-03-20T12:00:00Z");
export const old = "2026-03-01T00:00:00Z";
export const fourteenHoursAgo = "2026-03-19T22:00:00Z";
export const npm = "https://registry.npmjs.org/";
const ok = 200;
const notFound = 404;
const contents = "contents/";
/** A SHA-256 checksum has this many bytes, each two hexadecimal digits. */
export const sha256Bytes = 32;

/** The checksum both the sample lockfiles and the sample registry give for a package file. */
function sha512(entry: string): string {
  return `sha512-${Buffer.from(entry).toString("base64")}`;
}

/** The lines pnpm writes for one package, with the registry's checksum unless another resolution is given. */
export function pnpmPackage(
  entry: string,
  resolution = `{integrity: ${sha512(entry)}}`,
): string {
  return `  '${entry}':\n    resolution: ${resolution}\n    engines: {node: '>=18'}\n`;
}

/** What each importer and each package of a pnpm lockfile uses. */
type Uses = Readonly<Record<string, Readonly<Record<string, string>>>>;

/** A pnpm lockfile that holds these packages, each a `name@version` or the lines of one. */
export function pnpmLock(...packages: readonly string[]): string {
  return pnpmTree(packages, { ".": { "simple-git": "3.0.0" } }, {});
}

/** A pnpm lockfile with the places that use its packages. */
export function pnpmTree(
  packages: readonly string[],
  importers: Uses,
  snapshots: Uses,
): string {
  const blocks = packages.map((item) =>
    item.includes("\n") ? item : pnpmPackage(item),
  );
  const importerLines = Object.entries(importers).map(
    ([folder, uses]) =>
      `  ${folder}:\n    dependencies:\n${Object.entries(uses)
        .map(
          ([name, version]) =>
            `      ${name}:\n        specifier: '*'\n        version: ${version}\n`,
        )
        .join("")}`,
  );
  const snapshotLines = Object.entries(snapshots).map(
    ([entry, uses]) =>
      `  ${entry}:\n    dependencies:\n${Object.entries(uses)
        .map(([name, version]) => `      ${name}: ${version}\n`)
        .join("")}    transitivePeerDependencies:\n      - supports-color\n`,
  );
  return `lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n\noverrides:\n  spare@>=3.1.3 <3.1.6: '>=3.1.6'\n\nimporters:\n\n${importerLines.join("\n")}\npackages:\n\n${blocks.join("\n")}\nsnapshots:\n\n${snapshotLines.join("\n")}\n  'ignored@9.9.9': {}\n`;
}

export function manifest(
  dependencies: Readonly<Record<string, string>>,
): string {
  return JSON.stringify({ name: "sample", dependencies }, undefined, "  ");
}

/** An npm registry page that publishes each version of a package at a time. */
export function published(
  name: string,
  times: Readonly<Record<string, string>>,
): unknown {
  const versions: Record<string, unknown> = {};
  for (const version of Object.keys(times)) {
    const integrity = sha512(`${name}@${version}`);
    versions[version] = { name, version, dist: { integrity } };
  }
  return { time: times, versions };
}

/** The message Dependabot writes, with one list entry per update. */
export function message(
  ...updates: readonly (readonly [
    name: string,
    version: string,
    update?: string,
  ])[]
): string {
  const entries = updates.map(([name, version, update]) =>
    [
      `- dependency-name: "${name}"`,
      `  dependency-version: ${version}`,
      ...(update === undefined
        ? ["  dependency-type: indirect"]
        : [`  update-type: version-update:semver-${update}`]),
    ].join("\n"),
  );
  return `build(deps): bump\n\n---\nupdated-dependencies:\n${entries.join("\n")}\n...\n\nSigned-off-by: dependabot[bot] <support@github.com>`;
}

export const required = {
  id: 1,
  name: "Required checks",
  status: "completed",
  conclusion: "success",
  app: { slug: "github-actions" },
};

export interface Sample {
  /** Each changed file, before and after. */
  readonly files: Readonly<Record<string, readonly [string, string]>>;
  /** Files the pull request leaves alone. Any other one is missing. */
  readonly others?: Readonly<Record<string, string>>;
  readonly message: string;
  /** Registry pages by address. A missing one answers 404, and `down` does not answer. */
  readonly registry?: Readonly<Record<string, unknown>>;
  /** Replaces parts of the one commit. */
  readonly commit?: Readonly<Record<string, unknown>>;
  /** Replaces parts of GitHub's comparison. */
  readonly comparison?: Readonly<Record<string, unknown>>;
  readonly checks?: readonly unknown[];
  /** What the checks are once the versions have been looked up, when that differs. */
  readonly laterChecks?: readonly unknown[];
  readonly checkCount?: number;
  readonly status?: string;
  readonly statusCount?: number;
  /** Replaces parts of the pull request when it is read again before the merge. */
  readonly changed?: Readonly<Record<string, unknown>>;
  readonly dryRun?: boolean;
  readonly mergeStatus?: number;
}

/** Runs one sweep over a single Dependabot pull request described by the sample. */
export async function run(
  sample: Sample,
): Promise<{ outcome: Outcome; merges: string[] }> {
  const merges: string[] = [];
  let lookedUp = false;
  const repo = "https://api.example.com/repos/o/r/";
  const pullRequest = {
    number: 7,
    state: "open",
    draft: false,
    user: { login: "dependabot[bot]" },
    head: { sha: "head", repo: { full_name: "o/r" } },
    base: { ref: "main" },
  };
  const checks = sample.checks ?? [required];
  const pages: Record<string, unknown> = {
    pulls: [pullRequest, { number: 8, user: { login: "someone" } }],
    "pulls/7": { ...pullRequest, ...sample.changed },
    "commits/head/check-runs": {
      total_count: sample.checkCount ?? checks.length,
      check_runs: checks,
    },
    "commits/head/status": {
      state: sample.status ?? "pending",
      total_count: sample.statusCount ?? (sample.status === undefined ? 0 : 1),
      statuses: sample.status === undefined ? [] : [{}],
    },
    "compare/main...head": {
      merge_base_commit: { sha: "base" },
      total_commits: 1,
      commits: [
        {
          author: { login: "dependabot[bot]" },
          committer: { login: "web-flow" },
          commit: { message: sample.message, verification: { verified: true } },
          ...sample.commit,
        },
      ],
      files: Object.keys(sample.files).map((filename) => ({
        filename,
        status: "modified",
      })),
      ...sample.comparison,
    },
  };
  const answer = (
    status: number,
    body: string,
  ): Awaited<ReturnType<Fetcher>> => ({
    ok: status === ok,
    status,
    text: async () => Promise.resolve(body),
  });
  const page = (found: unknown): Awaited<ReturnType<Fetcher>> =>
    found === undefined
      ? answer(notFound, "")
      : answer(ok, JSON.stringify(found));
  const fetcher: Fetcher = async (url, init) => {
    if (init.method === "PUT") {
      const status = sample.mergeStatus ?? ok;
      if (status === ok) merges.push(`${url} ${init.body ?? ""}`);
      return Promise.resolve(answer(status, "{}"));
    }
    if (!url.startsWith(repo)) {
      lookedUp = true;
      const found = sample.registry?.[url];
      return found === "down"
        ? Promise.reject(new Error("no answer"))
        : Promise.resolve(page(found));
    }
    const [path = "", query = ""] = url.slice(repo.length).split("?");
    if (path.startsWith(contents)) {
      const name = decodeURIComponent(path.slice(contents.length));
      const text =
        sample.files[name]?.[query === "ref=base" ? 0 : 1] ??
        sample.others?.[name];
      return Promise.resolve(
        text === undefined ? answer(notFound, "") : answer(ok, text),
      );
    }
    if (path.endsWith("/check-runs") && lookedUp && sample.laterChecks) {
      const later = sample.laterChecks;
      return Promise.resolve(
        page({ total_count: later.length, check_runs: later }),
      );
    }
    return Promise.resolve(page(pages[path]));
  };
  const outcomes = await sweep(
    {
      repository: "o/r",
      apiUrl: "https://api.example.com",
      readToken: "read",
      mergeToken: "merge",
      requiredCheck: "Required checks",
      minimumAgeDays: 7,
      mergeMethod: "rebase",
      dryRun: sample.dryRun ?? false,
      now,
      fetcher,
    },
    "main",
  );
  assert.equal(outcomes.length, 1, "only Dependabot's pull request is judged");
  const [outcome] = outcomes;
  assert.ok(outcome);
  return { outcome, merges };
}

/** A patch update of one direct package, which is old enough unless a test says otherwise. */
export const patch = {
  files: {
    "package.json": [manifest({ left: "1.0.0" }), manifest({ left: "1.0.1" })],
    "pnpm-lock.yaml": [pnpmLock("left@1.0.0"), pnpmLock("left@1.0.1")],
  },
  message: message(["left", "1.0.1", "patch"]),
  registry: { [`${npm}left`]: published("left", { "1.0.1": old }) },
} satisfies Sample;

export async function expectMerged(sample: Sample): Promise<void> {
  const { outcome, merges } = await run(sample);
  assert.equal(outcome.verdict, "merged", outcome.reason);
  assert.equal(merges.length, 1);
}

export async function expectHeld(
  sample: Sample,
  verdict: Outcome["verdict"],
  reason: Readonly<RegExp>,
): Promise<void> {
  const { outcome, merges } = await run(sample);
  assert.equal(outcome.verdict, verdict, outcome.reason);
  assert.match(outcome.reason, reason);
  assert.deepEqual(merges, []);
}

/** The patch sample with other lockfile contents. */
export function withLock(before: string, after: string): Sample {
  return {
    ...patch,
    files: { ...patch.files, "pnpm-lock.yaml": [before, after] },
  };
}
