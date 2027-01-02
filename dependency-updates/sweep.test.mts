import assert from "node:assert/strict";
import { test } from "node:test";
import { type Fetcher, type Outcome, sweep } from "./sweep.mts";

const now = new Date("2026-03-20T12:00:00Z");
const old = "2026-03-01T00:00:00Z";
const fourteenHoursAgo = "2026-03-19T22:00:00Z";

/** A pnpm lockfile that holds these `name@version` entries. */
function pnpmLock(...entries: readonly string[]): string {
  const keys = entries.map((entry) => `  '${entry}':\n    resolution: {}\n`);
  return `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies: {}\n\npackages:\n\n${keys.join("\n")}\nsnapshots:\n\n  'ignored@9.9.9': {}\n`;
}

function manifest(dependencies: Readonly<Record<string, string>>): string {
  return JSON.stringify({ name: "sample", dependencies });
}

interface Sample {
  /** Each changed file, before and after. */
  readonly files: Readonly<Record<string, readonly [string, string]>>;
  /** Registry pages by address. A missing one answers 404, and `down` does not answer. */
  readonly registry?: Readonly<Record<string, unknown>>;
  readonly message?: string;
  readonly author?: string;
  readonly verified?: boolean;
  readonly checks?: readonly Readonly<Record<string, string>>[];
  readonly status?: string;
  readonly dryRun?: boolean;
  readonly mergeStatus?: number;
}

const npm = "https://registry.npmjs.org/";
const ok = 200;
const notFound = 404;
const contents = "contents/";

/** An npm registry page that publishes each version at a time. */
function published(times: Readonly<Record<string, string>>): unknown {
  return { time: times };
}

/** Runs one sweep over a single Dependabot pull request described by the sample. */
async function run(
  sample: Sample,
): Promise<{ outcome: Outcome; merges: string[] }> {
  const merges: string[] = [];
  const repo = "https://api.example.com/repos/o/r/";
  const pages: Record<string, unknown> = {
    pulls: [
      {
        number: 7,
        draft: false,
        user: { login: "dependabot[bot]" },
        head: { sha: "head", repo: { full_name: "o/r" } },
        base: { ref: "main" },
      },
      { number: 8, user: { login: "someone" } },
    ],
    "commits/head/check-runs": {
      check_runs: sample.checks ?? [
        { name: "Required checks", status: "completed", conclusion: "success" },
      ],
    },
    "commits/head/status": {
      state: sample.status ?? "pending",
      statuses: sample.status === undefined ? [] : [{}],
    },
    "pulls/7/commits": [
      {
        author: { login: sample.author ?? "dependabot[bot]" },
        commit: {
          message: sample.message ?? "build(deps): bump",
          verification: { verified: sample.verified ?? true },
        },
      },
    ],
    "pulls/7/files": Object.keys(sample.files).map((filename) => ({
      filename,
      status: "modified",
    })),
    "compare/main...head": { merge_base_commit: { sha: "base" } },
  };
  const answer = (
    status: number,
    body: string,
  ): Awaited<ReturnType<Fetcher>> => ({
    ok: status === ok,
    status,
    text: async () => Promise.resolve(body),
  });
  const fetcher: Fetcher = async (url, init) => {
    if (init.method === "PUT") {
      const status = sample.mergeStatus ?? ok;
      if (status === ok) merges.push(`${url} ${init.body ?? ""}`);
      return Promise.resolve(answer(status, "{}"));
    }
    if (!url.startsWith(repo)) {
      const page = sample.registry?.[url];
      if (page === "down") return Promise.reject(new Error("no answer"));
      return Promise.resolve(
        page === undefined
          ? answer(notFound, "")
          : answer(ok, JSON.stringify(page)),
      );
    }
    const [path = "", query = ""] = url.slice(repo.length).split("?");
    if (path.startsWith(contents)) {
      const sides =
        sample.files[decodeURIComponent(path.slice(contents.length))];
      return Promise.resolve(
        answer(ok, sides?.[query === "ref=base" ? 0 : 1] ?? ""),
      );
    }
    const page = pages[path];
    return Promise.resolve(
      page === undefined
        ? answer(notFound, "")
        : answer(ok, JSON.stringify(page)),
    );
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
const patch = {
  files: {
    "package.json": [manifest({ left: "1.0.0" }), manifest({ left: "1.0.1" })],
    "pnpm-lock.yaml": [pnpmLock("left@1.0.0"), pnpmLock("left@1.0.1")],
  },
  registry: { [`${npm}left`]: published({ "1.0.1": old }) },
} satisfies Sample;

async function expectHeld(
  sample: Sample,
  verdict: Outcome["verdict"],
  reason: Readonly<RegExp>,
): Promise<void> {
  const { outcome, merges } = await run(sample);
  assert.equal(outcome.verdict, verdict, outcome.reason);
  assert.match(outcome.reason, reason);
  assert.deepEqual(merges, []);
}

await test("merges an old enough patch at the commit it judged", async () => {
  const { outcome, merges } = await run(patch);
  assert.equal(outcome.verdict, "merged", outcome.reason);
  assert.deepEqual(merges, [
    'https://api.example.com/repos/o/r/pulls/7/merge {"sha":"head","merge_method":"rebase"}',
  ]);
});

await test("merges nothing in a dry run", async () => {
  const { outcome, merges } = await run({ ...patch, dryRun: true });
  assert.equal(outcome.verdict, "merged");
  assert.deepEqual(merges, []);
});

await test("waits for a version published fourteen hours ago", async () => {
  await expectHeld(
    {
      ...patch,
      registry: { [`${npm}left`]: published({ "1.0.1": fourteenHoursAgo }) },
    },
    "waiting",
    /left 1\.0\.1 is 0\.6 days old/,
  );
});

await test("waits for an indirect version that is too young", async () => {
  await expectHeld(
    {
      files: {
        ...patch.files,
        "pnpm-lock.yaml": [
          pnpmLock("left@1.0.0", "@scope/deep@2.0.0"),
          pnpmLock("left@1.0.1", "@scope/deep@2.0.1"),
        ],
      },
      registry: {
        ...patch.registry,
        [`${npm}@scope%2fdeep`]: published({ "2.0.1": fourteenHoursAgo }),
      },
    },
    "waiting",
    /@scope\/deep 2\.0\.1/,
  );
});

await test("takes a version that is exactly the minimum age", async () => {
  const { outcome } = await run({
    ...patch,
    registry: {
      [`${npm}left`]: published({ "1.0.1": "2026-03-13T12:00:00Z" }),
    },
  });
  assert.equal(outcome.verdict, "merged", outcome.reason);
});

await test("leaves a major update inside a group to a person", async () => {
  await expectHeld(
    {
      files: {
        "package.json": [
          manifest({ left: "1.0.0", right: "^2.3.0" }),
          manifest({ left: "1.0.1", right: "^3.0.0" }),
        ],
        "pnpm-lock.yaml": [
          pnpmLock("left@1.0.0", "right@2.3.0"),
          pnpmLock("left@1.0.1", "right@3.0.0"),
        ],
      },
    },
    "person",
    /right moves to another major version/,
  );
});

await test("leaves a major update Dependabot names to a person", async () => {
  const lockfile = {
    "pnpm-lock.yaml": [pnpmLock("deep@2.0.0"), pnpmLock("deep@3.0.0")],
  } satisfies Sample["files"];
  const listed =
    "build(deps): bump\n\nupdated-dependencies:\n- dependency-name: deep\n  dependency-version: 3.0.0\n";
  for (const message of [
    `${listed}  update-type: version-update:semver-major\n`,
    `${listed}  dependency-type: indirect\n`,
  ]) {
    await expectHeld({ files: lockfile, message }, "person", /deep moves/);
  }
});

await test("fails, and merges nothing, when a registry does not answer", async () => {
  await expectHeld(
    { ...patch, registry: { [`${npm}left`]: "down" } },
    "failed",
    /no answer/,
  );
});

await test("fails when a registry does not know the package or the version", async () => {
  await expectHeld({ files: patch.files }, "failed", /answered 404/);
  await expectHeld(
    { ...patch, registry: { [`${npm}left`]: published({ "1.0.0": old }) } },
    "failed",
    /no text at time\.1\.0\.1/,
  );
});

await test("fails when a registry gives something that is no date", async () => {
  await expectHeld(
    { ...patch, registry: { [`${npm}left`]: published({ "1.0.1": "soon" }) } },
    "failed",
    /no date/,
  );
});

await test("leaves what it cannot judge to a person", async () => {
  const lock = patch.files["pnpm-lock.yaml"];
  const cases: readonly (readonly [Sample["files"], RegExp])[] = [
    [{ ".github/workflows/ci.yml": ["a", "b"] }, /it changes \.github/],
    [{ "package.json": patch.files["package.json"] }, /without its lockfile/],
    [
      {
        "package.json": [
          '{"scripts":{"test":"a"}}',
          '{"scripts":{"test":"b"}}',
        ],
        "pnpm-lock.yaml": lock,
      },
      /changes more than its versions/,
    ],
    [
      {
        "pnpm-lock.yaml": [
          pnpmLock("left@1.0.0"),
          pnpmLock("left@https://codeload.github.com/o/left/tar.gz/abc"),
        ],
      },
      /no publication date/,
    ],
    [
      { "pnpm-lock.yaml": ["lockfileVersion: '6.0'\n", lock[1]] },
      /not lockfile version 9/,
    ],
  ];
  for (const [files, reason] of cases) {
    await expectHeld({ files, registry: patch.registry }, "person", reason);
  }
});

await test("leaves a pull request somebody else has pushed to alone", async () => {
  await expectHeld({ ...patch, author: "someone" }, "person", /not Depend/);
  await expectHeld({ ...patch, verified: false }, "person", /not Depend/);
});

await test("waits for checks that have not passed", async () => {
  const required = {
    name: "Required checks",
    status: "completed",
    conclusion: "success",
  };
  await expectHeld({ ...patch, checks: [] }, "waiting", /has not run/);
  await expectHeld(
    { ...patch, checks: [required, { name: "Build", status: "in_progress" }] },
    "waiting",
    /Build has not finished/,
  );
  await expectHeld(
    {
      ...patch,
      checks: [required, { ...required, name: "Lint", conclusion: "failure" }],
    },
    "waiting",
    /Lint did not pass/,
  );
  await expectHeld({ ...patch, status: "failure" }, "waiting", /commit status/);
});

await test("waits when GitHub refuses the merge, and fails on any other error", async () => {
  await expectHeld({ ...patch, mergeStatus: 409 }, "waiting", /not merge it/);
  await expectHeld({ ...patch, mergeStatus: 403 }, "failed", /answered 403/);
});

await test("dates the packages of a Cargo lockfile", async () => {
  const cargo = (version: string): string =>
    `version = 4\n\n[[package]]\nname = "own"\nversion = "0.1.0"\n\n[[package]]\nname = "rustix"\nversion = "${version}"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n`;
  const page = "https://crates.io/api/v1/crates/rustix/1.1.7";
  const sample = (created: string, yanked: boolean): Sample => ({
    files: {
      "rust/Cargo.toml": ['rustix = "1.1.6"', 'rustix = "1.1.7"'],
      "rust/Cargo.lock": [cargo("1.1.6"), cargo("1.1.7")],
    },
    registry: { [page]: { version: { created_at: created, yanked } } },
  });
  const { outcome } = await run(sample(old, false));
  assert.equal(outcome.verdict, "merged", outcome.reason);
  await expectHeld(
    sample(fourteenHoursAgo, false),
    "waiting",
    /rustix 1\.1\.7/,
  );
  await expectHeld(sample(old, true), "person", /withdrawn/);
});

await test("dates the packages of an npm lockfile, bundled and linked ones aside", async () => {
  const lock = (version: string, registry: string): string =>
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": {},
        "packages/own": { version: "1.0.0" },
        "node_modules/own": { resolved: "packages/own", link: true },
        "node_modules/left": { version, resolved: `${registry}left/-/l.tgz` },
        "node_modules/left/node_modules/in": {
          version: `9.9.${version.slice(-1)}`,
          inBundle: true,
        },
      },
    });
  const { outcome } = await run({
    files: { "package-lock.json": [lock("1.0.0", npm), lock("1.0.1", npm)] },
    registry: patch.registry,
  });
  assert.equal(outcome.verdict, "merged", outcome.reason);
  const elsewhere = "https://example.com/";
  await expectHeld(
    {
      files: {
        "package-lock.json": [lock("1.0.0", npm), lock("1.0.1", elsewhere)],
      },
    },
    "person",
    /no publication date/,
  );
});

await test("reads a catalogue in the workspace file as versions", async () => {
  const workspace = (left: string): string =>
    `packages:\n  - 'packages/*'\n\ncatalog:\n  left: ${left}\n`;
  const sample = (left: string): Sample => ({
    files: {
      "pnpm-workspace.yaml": [workspace("^1.0.0"), workspace(left)],
      "pnpm-lock.yaml": patch.files["pnpm-lock.yaml"],
    },
    registry: patch.registry,
  });
  const { outcome } = await run(sample("^1.0.1"));
  assert.equal(outcome.verdict, "merged", outcome.reason);
  await expectHeld(sample("^2.0.0"), "person", /left moves/);
});
