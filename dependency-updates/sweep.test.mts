import assert from "node:assert/strict";
import { test } from "node:test";
import {
  expectHeld,
  expectMerged,
  fourteenHoursAgo,
  manifest,
  message,
  npm,
  old,
  patch,
  pnpmLock,
  pnpmPackage,
  pnpmTree,
  published,
  required,
  run,
  type Sample,
  sha256Bytes,
  sha512,
  withLock,
} from "./samples.mts";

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
    [published("left", { "1.0.1": "soon" }), /no full date/],
    [published("left", { "1.0.1": "2000" }), /no full date/],
    [
      published("left", { "1.0.1": "2026-02-31T00:00:00.000Z" }),
      /no full date/,
    ],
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
      pnpmLock("left@1.0.1").replace("version: 3.0.0", "version: link:../own"),
      /not from a registry/,
    ],
    [
      pnpmLock("left@1.0.1").replace(
        "version: 3.0.0",
        "version: 3.0.0(patch_hash=abc)",
      ),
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

await test("leaves versions outside the dependency lists to a person", async () => {
  const json = (node: string): string =>
    `{\n  "dependencies": {\n    "left": "1.0.0"\n  },\n  "engines": {\n    "node": "${node}"\n  }\n}`;
  await expectHeld(
    {
      ...patch,
      files: {
        ...patch.files,
        "package.json": [json("22.12.0"), json("22.13.0")],
      },
    },
    "person",
    /more than its versions/,
  );
});

await test("leaves a manifest its lockfile does not cover to a person", async () => {
  await expectHeld(
    {
      ...patch,
      files: {
        "packages/a/package.json": patch.files["package.json"],
        "pnpm-lock.yaml": patch.files["pnpm-lock.yaml"],
      },
    },
    "person",
    /packages\/a\/package\.json changed without its lockfile/,
  );
});

await test("judges a version again when another package starts to use it", async () => {
  const packages = ["parent@1.0.0", "deep@1.9.0", "deep@2.0.0"];
  const other = { b: { deep: "2.0.0" } };
  const tree = (parent: string, deep: string): string =>
    pnpmTree(
      [...packages, `parent@${parent}`],
      { a: { parent }, ...other },
      { [`parent@${parent}`]: { deep } },
    );
  const sample = (listed: string, deepAge: string): Sample => ({
    files: {
      "pnpm-lock.yaml": [tree("1.0.0", "1.9.0"), tree("1.0.1", "2.0.0")],
    },
    message: listed,
    registry: {
      [`${npm}parent`]: published("parent", { "1.0.1": old }),
      [`${npm}deep`]: published("deep", { "2.0.0": deepAge }),
    },
  });
  const parentOnly = message(["parent", "1.0.1", "patch"]);
  await expectHeld(
    sample(parentOnly, fourteenHoursAgo),
    "waiting",
    /deep 2\.0\.0/,
  );
  await expectMerged(sample(parentOnly, old));
});

await test("leaves a major one importer makes to a version another already had to a person", async () => {
  const tree = (left: string): string =>
    pnpmTree(
      ["left@1.0.0", "left@2.0.0"],
      { a: { left }, b: { left: "2.0.0" } },
      {},
    );
  await expectHeld(
    {
      files: { "pnpm-lock.yaml": [tree("1.0.0"), tree("2.0.0")] },
      message: message(["left", "2.0.0"]),
      registry: { [`${npm}left`]: published("left", { "2.0.0": old }) },
    },
    "person",
    /left moves/,
  );
});

await test("leaves a link another importer already had to a person", async () => {
  const tree = (left: string, helper: string): string =>
    pnpmTree(
      [`left@${left}`, "helper@1.0.0"],
      { a: { left, helper }, b: { helper: "link:../helper" } },
      {},
    );
  await expectHeld(
    {
      ...patch,
      files: {
        "pnpm-lock.yaml": [
          tree("1.0.0", "1.0.0"),
          tree("1.0.1", "link:../helper"),
        ],
      },
    },
    "person",
    /not from a registry: helper link/,
  );
});

await test("leaves a setting only the lockfile changes to a person", async () => {
  const before = pnpmLock("left@1.0.0");
  const after = pnpmLock("left@1.0.1");
  for (const changed of [
    after.replace("overrides:\n", "overrides:\n  ajv@<8.18.0: '>=8.18.0'\n"),
    after.replace("'>=3.1.6'", "'>=3.1.7'"),
    after.replace("specifier: '*'", "specifier: '>=3'"),
  ]) {
    await expectHeld(
      { ...patch, files: { "pnpm-lock.yaml": [before, changed] } },
      "person",
      /a setting its manifest does not/,
    );
  }
});

await test("reads keys in double quotes", async () => {
  const quoted = (entry: string): string =>
    pnpmPackage(entry).replace(/'(.*@.*)':/, '"$1":');
  await expectMerged(
    withLock(pnpmLock(quoted("left@1.0.0")), pnpmLock(quoted("left@1.0.1"))),
  );
});

await test("follows an alias to the package it installs", async () => {
  const tree = (left: string): string =>
    pnpmTree(
      [`left@${left}`, "real@4.0.0"],
      { ".": { left } },
      { [`left@${left}`]: { short: "real@4.0.0" } },
    );
  const sample = (time: string): Sample => ({
    ...patch,
    files: { "pnpm-lock.yaml": [tree("1.0.0"), tree("1.0.1")] },
    registry: {
      ...patch.registry,
      [`${npm}real`]: published("real", { "4.0.0": time }),
    },
  });
  await expectMerged(sample(old));
  await expectHeld(sample(fourteenHoursAgo), "waiting", /real 4\.0\.0/);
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

await test("dates both versions when Dependabot lists another than the lockfile took", async () => {
  const listed = { ...patch, message: message(["left", "1.0.2", "patch"]) };
  const pages = (time: string): Sample["registry"] => ({
    [`${npm}left`]: published("left", { "1.0.1": old, "1.0.2": time }),
  });
  await expectMerged({ ...listed, registry: pages(old) });
  await expectHeld(
    { ...listed, registry: pages(fourteenHoursAgo) },
    "waiting",
    /left 1\.0\.2/,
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
  await expectHeld({ ...patch, statusCount: 1 }, "failed", /commit status/);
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
  const unused =
    '\n[[patch.unused]]\nname = "spare"\nversion = "1.0.0"\nsource = "git+https://example.com/spare#abc"\n';
  const cargo = (version: string, source: string, checksum = sum): string =>
    `# generated\nversion = 4\n\n[[package]]\nname = "own"\nversion = "0.1.0"\ndependencies = [\n "rustix",\n]\n\n[[package]]\nname = "rustix"\nversion = "${version}"\nsource = ${source}\nchecksum = "${checksum}"\n${unused}`;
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

await test("sees a Cargo major where the lockfile stops naming the version", async () => {
  const source =
    'source = "registry+https://github.com/rust-lang/crates.io-index"';
  const crate = (version: string): string =>
    `[[package]]\nname = "idna"\nversion = "${version}"\n${source}\nchecksum = "${"ab".repeat(sha256Bytes)}"\n\n`;
  const member = (name: string, need: string): string =>
    `[[package]]\nname = "${name}"\nversion = "0.1.0"\ndependencies = [\n "${need}",\n]\n\n`;
  const before = `version = 4\n\n${member("a", "idna 0.5.0")}${member("b", "idna 1.0.0")}${crate("0.5.0")}${crate("1.0.0")}`;
  const after = `version = 4\n\n${member("a", "idna")}${member("b", "idna")}${crate("1.0.0")}`;
  await expectHeld(
    {
      files: { "Cargo.lock": [before, after] },
      message: message(["idna", "1.0.0"]),
    },
    "person",
    /idna moves/,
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
        "node_modules/held": { version: "1.0.0", inBundle: true },
      },
    });
  const address = (version: string): string =>
    `${npm}left/-/left-${version}.tgz`;
  const resolved = address("1.0.1");
  const sample = (after: string): Sample => ({
    ...patch,
    files: {
      "package-lock.json": [
        lock("1.0.0", { resolved: address("1.0.0") }),
        after,
      ],
    },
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
    sample(lock("1.0.1", { resolved: `${npm}right/-/right-1.0.1.tgz` })),
    "person",
    /not from a registry/,
  );
  await expectHeld(
    sample(lock("1.0.1", { resolved: address("1.0.1"), inBundle: true })),
    "person",
    /not from a registry/,
  );
  await expectHeld(
    sample(lock("1.0.1", { resolved }, 2)),
    "person",
    /lockfile version 3/,
  );
});
