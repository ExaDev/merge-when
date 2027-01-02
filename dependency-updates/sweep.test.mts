import assert from "node:assert/strict";
import { test } from "node:test";
import { type Fetcher, type Outcome, sweep } from "./sweep.mts";

const now = new Date("2026-03-20T12:00:00Z");
const old = "2026-03-01T00:00:00Z";
const fourteenHoursAgo = "2026-03-19T22:00:00Z";
const npm = "https://registry.npmjs.org/";
const ok = 200;
const notFound = 404;
const contents = "contents/";
/** A SHA-256 checksum has this many bytes, each two hexadecimal digits. */
const sha256Bytes = 32;

/** The checksum both the sample lockfiles and the sample registry give for a package file. */
function sha512(entry: string): string {
  return `sha512-${Buffer.from(entry).toString("base64")}`;
}

/** The lines pnpm writes for one package, with the registry's checksum unless another resolution is given. */
function pnpmPackage(
  entry: string,
  resolution = `{integrity: ${sha512(entry)}}`,
): string {
  return `  '${entry}':\n    resolution: ${resolution}\n    engines: {node: '>=18'}\n`;
}

/** A pnpm lockfile that holds these packages, each a `name@version` or the lines of one. */
function pnpmLock(...packages: readonly string[]): string {
  const blocks = packages.map((item) =>
    item.includes("\n") ? item : pnpmPackage(item),
  );
  return `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      simple-git: 3.0.0\n\npackages:\n\n${blocks.join("\n")}\nsnapshots:\n\n  'ignored@9.9.9': {}\n`;
}

function manifest(dependencies: Readonly<Record<string, string>>): string {
  return JSON.stringify({ name: "sample", dependencies }, undefined, "  ");
}

/** An npm registry page that publishes each version of a package at a time. */
function published(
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
function message(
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

const required = {
  name: "Required checks",
  status: "completed",
  conclusion: "success",
  app: { slug: "github-actions" },
};

interface Sample {
  /** Each changed file, before and after. */
  readonly files: Readonly<Record<string, readonly [string, string]>>;
  readonly message: string;
  /** Registry pages by address. A missing one answers 404, and `down` does not answer. */
  readonly registry?: Readonly<Record<string, unknown>>;
  /** Replaces parts of the one commit. */
  readonly commit?: Readonly<Record<string, unknown>>;
  /** Replaces parts of GitHub's comparison. */
  readonly comparison?: Readonly<Record<string, unknown>>;
  readonly checks?: readonly unknown[];
  readonly checkCount?: number;
  readonly status?: string;
  /** Replaces parts of the pull request when it is read again before the merge. */
  readonly changed?: Readonly<Record<string, unknown>>;
  readonly dryRun?: boolean;
  readonly mergeStatus?: number;
}

/** Runs one sweep over a single Dependabot pull request described by the sample. */
async function run(
  sample: Sample,
): Promise<{ outcome: Outcome; merges: string[] }> {
  const merges: string[] = [];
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
      const found = sample.registry?.[url];
      return found === "down"
        ? Promise.reject(new Error("no answer"))
        : Promise.resolve(page(found));
    }
    const [path = "", query = ""] = url.slice(repo.length).split("?");
    if (path.startsWith(contents)) {
      const sides =
        sample.files[decodeURIComponent(path.slice(contents.length))];
      return Promise.resolve(
        answer(ok, sides?.[query === "ref=base" ? 0 : 1] ?? ""),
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
const patch = {
  files: {
    "package.json": [manifest({ left: "1.0.0" }), manifest({ left: "1.0.1" })],
    "pnpm-lock.yaml": [pnpmLock("left@1.0.0"), pnpmLock("left@1.0.1")],
  },
  message: message(["left", "1.0.1", "patch"]),
  registry: { [`${npm}left`]: published("left", { "1.0.1": old }) },
} satisfies Sample;

async function expectMerged(sample: Sample): Promise<void> {
  const { outcome, merges } = await run(sample);
  assert.equal(outcome.verdict, "merged", outcome.reason);
  assert.equal(merges.length, 1);
}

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

/** The patch sample with other lockfile contents. */
function withLock(before: string, after: string): Sample {
  return {
    ...patch,
    files: { ...patch.files, "pnpm-lock.yaml": [before, after] },
  };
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
      registry: {
        [`${npm}left`]: published("left", { "1.0.1": fourteenHoursAgo }),
      },
    },
    "waiting",
    /left 1\.0\.1 is 0\.6 days old/,
  );
});

await test("waits for an indirect version that is too young", async () => {
  const deep = "@scope/deep";
  await expectHeld(
    {
      ...withLock(
        pnpmLock("left@1.0.0", `${deep}@2.0.0`),
        pnpmLock("left@1.0.1", `${deep}@2.0.1`),
      ),
      registry: {
        ...patch.registry,
        [`${npm}@scope%2fdeep`]: published(deep, { "2.0.1": fourteenHoursAgo }),
      },
    },
    "waiting",
    /@scope\/deep 2\.0\.1/,
  );
});

await test("dates a young version the lockfile already held elsewhere", async () => {
  await expectHeld(
    {
      ...withLock(pnpmLock("left@1.0.0", "left@1.0.1"), pnpmLock("left@1.0.1")),
      registry: {
        [`${npm}left`]: published("left", { "1.0.1": fourteenHoursAgo }),
      },
    },
    "waiting",
    /left 1\.0\.1/,
  );
});

await test("takes a version that is exactly the minimum age", async () => {
  await expectMerged({
    ...patch,
    registry: {
      [`${npm}left`]: published("left", { "1.0.1": "2026-03-13T12:00:00Z" }),
    },
  });
});

await test("leaves a major update inside a group to a person", async () => {
  const group = {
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
  } satisfies Pick<Sample, "files">;
  for (const updates of [
    message(["left", "1.0.1", "patch"], ["right", "3.0.0", "major"]),
    message(["left", "1.0.1", "patch"], ["right", "3.0.0", "minor"]),
    message(["left", "1.0.1", "patch"]),
  ]) {
    await expectHeld({ ...group, message: updates }, "person", /right.* moves/);
  }
});

await test("leaves an indirect major that Dependabot set out to make to a person", async () => {
  await expectHeld(
    {
      files: {
        "pnpm-lock.yaml": [pnpmLock("deep@2.0.0"), pnpmLock("deep@3.0.0")],
      },
      message: message(["deep", "3.0.0"]),
    },
    "person",
    /deep moves/,
  );
});

await test("takes an indirect major that comes with its parent's update", async () => {
  await expectMerged({
    ...withLock(
      pnpmLock("left@1.0.0", "deep@2.0.0"),
      pnpmLock("left@1.0.1", "deep@3.0.0"),
    ),
    registry: {
      ...patch.registry,
      [`${npm}deep`]: published("deep", { "3.0.0": old }),
    },
  });
});

await test("fails, and merges nothing, when a registry does not answer in full", async () => {
  const page = `${npm}left`;
  const cases: readonly (readonly [unknown, RegExp])[] = [
    ["down", /no answer/],
    [undefined, /answered 404/],
    [published("left", { "1.0.0": old }), /does not describe 1\.0\.1/],
    [{ time: { "1.0.1": old } }, /does not describe 1\.0\.1/],
    [published("other", { "1.0.1": old }), /does not describe 1\.0\.1/],
    [published("left", { "1.0.1": "soon" }), /no date/],
  ];
  for (const [answer, reason] of cases) {
    await expectHeld(
      { ...patch, registry: { [page]: answer } },
      "failed",
      reason,
    );
  }
});

await test("leaves a package whose checksum is not the registry's to a person", async () => {
  const other = pnpmPackage("left@1.0.1", "{integrity: sha512-b3RoZXI=}");
  await expectHeld(
    withLock(pnpmLock("left@1.0.0"), pnpmLock(other)),
    "person",
    /checksum for left 1\.0\.1/,
  );
  await expectHeld(
    withLock(pnpmLock("left@1.0.1"), pnpmLock(other)),
    "person",
    /checksum for left 1\.0\.1/,
  );
});

await test("leaves sources other than a registry, and forms pnpm does not write, to a person", async () => {
  const before = pnpmLock("left@1.0.0");
  const cases: readonly (readonly [string, RegExp])[] = [
    [
      pnpmLock(
        pnpmPackage(
          "left@1.0.1",
          "{integrity: sha512-bGVmdA==, tarball: https://example.com/l.tgz}",
        ),
      ),
      /not from a registry/,
    ],
    [
      pnpmLock(
        pnpmPackage("left@https://example.com/l.tgz", "{tarball: l.tgz}"),
      ),
      /not from a registry/,
    ],
    [
      pnpmLock("left@1.0.1").replace("simple-git: 3.0.0", "own: link:../own"),
      /not from a registry/,
    ],
    [
      pnpmLock("left@1.0.1").replace("3.0.0", "3.0.0(patch_hash=abc)"),
      /not from a registry/,
    ],
    [
      pnpmLock("left@1.0.1").replace(
        "packages:\n",
        "packages:\n  odd@1.2.3: {resolution: {integrity: sha512-b2Rk}}\n",
      ),
      /a line pnpm does not write/,
    ],
    [pnpmLock("left@1.0.1").replace("'9.0'", "'10.0'"), /lockfile version 9/],
  ];
  for (const [after, reason] of cases) {
    await expectHeld(withLock(before, after), "person", reason);
  }
});

await test("leaves changes that are not plain version updates to a person", async () => {
  const lock = patch.files["pnpm-lock.yaml"];
  const workspace = (one: string, two: string): string =>
    `catalogs:\n  one:\n    left: ${one}\n  two:\n    left: ${two}\n`;
  const cases: readonly (readonly [Sample["files"], RegExp])[] = [
    [{ ".github/workflows/ci.yml": ["a", "b"] }, /it changes \.github/],
    [{ "package.json": patch.files["package.json"] }, /without its lockfile/],
    [
      {
        "lib/package.json": patch.files["package.json"],
        "tools/pnpm-lock.yaml": lock,
      },
      /lib\/package\.json changed without its lockfile/,
    ],
    [
      {
        "package.json": ['{\n"test": "a 1"\n}', '{\n"test": "b 1"\n}'],
        "pnpm-lock.yaml": lock,
      },
      /more than its versions/,
    ],
    [
      {
        "package.json": [
          manifest({ left: "npm:tool@^1.0.0" }),
          manifest({ left: "npm:tool@^2.0.0" }),
        ],
        "pnpm-lock.yaml": lock,
      },
      /more than its versions/,
    ],
    [
      {
        "package.json": [
          manifest({ left: "^1.0.0" }),
          manifest({ left: ">=1.0.0 <3.0.0" }),
        ],
        "pnpm-lock.yaml": lock,
      },
      /more than its versions/,
    ],
    [
      {
        "pnpm-workspace.yaml": [
          workspace("^1.0.0", "^2.0.0"),
          workspace("^2.0.0", "^1.0.0"),
        ],
        "pnpm-lock.yaml": lock,
      },
      /left moves to another major version/,
    ],
  ];
  for (const [files, reason] of cases) {
    await expectHeld({ ...patch, files }, "person", reason);
  }
});

await test("reads a catalogue in the workspace file as versions", async () => {
  const workspace = (left: string): string =>
    `packages:\n  - 'packages/*'\n\ncatalog:\n  left: ${left}\n`;
  await expectMerged({
    ...patch,
    files: {
      "pnpm-workspace.yaml": [workspace("^1.0.0"), workspace("^1.0.1")],
      "pnpm-lock.yaml": patch.files["pnpm-lock.yaml"],
    },
  });
});

await test("leaves a commit that GitHub did not sign for Dependabot to a person", async () => {
  const signed = { message: patch.message, verification: { verified: true } };
  for (const commit of [
    { author: { login: "someone" } },
    { committer: { login: "someone" } },
    { commit: { ...signed, verification: { verified: false } } },
  ]) {
    await expectHeld({ ...patch, commit }, "person", /not Dependabot's own/);
  }
});

await test("leaves a commit that does not list its updates to a person", async () => {
  const unlisted = patch.message.replace("  dependency-version: 1.0.1\n", "");
  await expectHeld({ ...patch, message: "bump" }, "person", /does not list/);
  await expectHeld(
    { ...patch, message: unlisted },
    "person",
    /without version/,
  );
  await expectHeld(
    { ...patch, message: message(["other", "1.0.1", "patch"]) },
    "person",
    /no lockfile holds other/,
  );
});

await test("goes by the lockfile when Dependabot lists an older version than it took", async () => {
  const stale = message(["left", "1.0.0", "patch"]);
  await expectMerged({ ...patch, message: stale });
  await expectHeld(
    {
      files: {
        "pnpm-lock.yaml": [pnpmLock("left@1.0.0"), pnpmLock("left@2.0.0")],
      },
      message: stale,
    },
    "person",
    /left moves/,
  );
});

await test("does not take a list GitHub cut short for a whole one", async () => {
  const files = Array.from({ length: 300 }, () => ({
    filename: "pnpm-lock.yaml",
    status: "modified",
  }));
  await expectHeld(
    { ...patch, comparison: { total_commits: 2 } },
    "person",
    /every commit/,
  );
  await expectHeld(
    { ...patch, comparison: { commits: [] } },
    "person",
    /commit/,
  );
  await expectHeld({ ...patch, comparison: { files } }, "person", /every file/);
  await expectHeld({ ...patch, checkCount: 2 }, "failed", /every check run/);
});

await test("waits for checks that have not passed", async () => {
  const cases: readonly (readonly [readonly unknown[], RegExp])[] = [
    [[], /has not run/],
    [[{ ...required, app: { slug: "another-app" } }], /has not run/],
    [
      [required, { ...required, name: "Build", status: "in_progress" }],
      /Build has not finished/,
    ],
    [
      [required, { ...required, name: "Lint", conclusion: "failure" }],
      /Lint did not pass/,
    ],
  ];
  for (const [checks, reason] of cases) {
    await expectHeld({ ...patch, checks }, "waiting", reason);
  }
  await expectHeld({ ...patch, status: "failure" }, "waiting", /commit status/);
});

await test("waits when the pull request changes before the merge", async () => {
  for (const changed of [
    { base: { ref: "release" } },
    { head: { sha: "newer", repo: { full_name: "o/r" } } },
    { state: "closed" },
  ]) {
    await expectHeld({ ...patch, changed }, "waiting", /while it was being/);
  }
});

await test("waits when GitHub refuses the merge, and fails on any other error", async () => {
  await expectHeld({ ...patch, mergeStatus: 409 }, "waiting", /not merge it/);
  await expectHeld({ ...patch, mergeStatus: 403 }, "failed", /answered 403/);
});

await test("dates the packages of a Cargo lockfile", async () => {
  const sum = "ab".repeat(sha256Bytes);
  const cargo = (version: string, source: string, checksum = sum): string =>
    `# generated\nversion = 4\n\n[[package]]\nname = "own"\nversion = "0.1.0"\ndependencies = [\n "rustix",\n]\n\n[[package]]\nname = "rustix"\nversion = "${version}"\nsource = ${source}\nchecksum = "${checksum}"\n`;
  const registry = '"registry+https://github.com/rust-lang/crates.io-index"';
  const toml = (version: string, features: string): string =>
    `[dependencies]\nrustix = { version = "${version}", ${features} }\n`;
  const crate = (created: string, yanked = false): Sample["registry"] => ({
    "https://crates.io/api/v1/crates/rustix/1.1.7": {
      version: {
        crate: "rustix",
        num: "1.1.7",
        checksum: sum,
        created_at: created,
        yanked,
      },
    },
  });
  const update = {
    files: {
      "rust/core/Cargo.toml": [
        toml("1.1.6", 'features = ["fs"]'),
        toml("1.1.7", 'features = ["fs"]'),
      ],
      "rust/Cargo.lock": [cargo("1.1.6", registry), cargo("1.1.7", registry)],
    },
    message: message(["rustix", "1.1.7", "patch"]),
  } satisfies Sample;
  await expectMerged({ ...update, registry: crate(old) });
  await expectHeld(
    { ...update, registry: crate(fourteenHoursAgo) },
    "waiting",
    /rustix 1\.1\.7/,
  );
  await expectHeld(
    { ...update, registry: crate(old, true) },
    "person",
    /withdrawn/,
  );
  const lock = (after: string): Sample => ({
    ...update,
    registry: crate(old),
    files: {
      ...update.files,
      "rust/Cargo.lock": [cargo("1.1.6", registry), after],
    },
  });
  await expectHeld(
    lock(cargo("1.1.7", registry, "cd".repeat(sha256Bytes))),
    "person",
    /checksum for rustix/,
  );
  await expectHeld(
    lock(cargo("1.1.7", '"git+https://example.com/rustix#abc"')),
    "person",
    /not from a registry/,
  );
  await expectHeld(
    lock(cargo("1.1.7", "'git+https://example.com/rustix#abc'")),
    "person",
    /Cargo does not write/,
  );
  await expectHeld(
    {
      ...update,
      files: {
        ...update.files,
        "rust/core/Cargo.toml": [
          toml("1.1.6", 'features = ["fs"]'),
          toml("1.1.7", "default-features = false"),
        ],
      },
    },
    "person",
    /more than its versions/,
  );
});

await test("dates the packages of an npm lockfile", async () => {
  const lock = (
    version: string,
    entry: Readonly<Record<string, unknown>>,
    lockfileVersion = 3,
  ): string =>
    JSON.stringify({
      lockfileVersion,
      packages: {
        "": {},
        "packages/own": { version: "1.0.0" },
        "node_modules/own": { resolved: "packages/own", link: true },
        "node_modules/left": {
          version,
          integrity: sha512(`left@${version}`),
          ...entry,
        },
        "node_modules/left/node_modules/in": { version, inBundle: true },
      },
    });
  const resolved = `${npm}left/-/left.tgz`;
  const sample = (after: string): Sample => ({
    ...patch,
    files: { "package-lock.json": [lock("1.0.0", { resolved }), after] },
  });
  await expectMerged(sample(lock("1.0.1", { resolved })));
  await expectMerged(sample(lock("1.0.1", {})));
  await expectHeld(
    sample(lock("1.0.1", { resolved: "https://example.com/left.tgz" })),
    "person",
    /not from a registry/,
  );
  await expectHeld(
    sample(lock("1.0.1", { resolved, integrity: "sha512-b3RoZXI=" })),
    "person",
    /checksum for left/,
  );
  await expectHeld(
    sample(lock("1.0.1", { resolved }, 2)),
    "person",
    /lockfile version 3/,
  );
});
