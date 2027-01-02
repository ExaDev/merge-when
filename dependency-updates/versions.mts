import {
  exactVersion,
  type Lockfile,
  lockfileReaders,
  type PackageVersion,
  UnjudgeableError,
  unquote,
} from "./lockfiles.mts";

/** A changed file of a pull request, before and after. */
export interface ChangedFile {
  readonly path: string;
  readonly before: string;
  readonly after: string;
}

/** What a pull request does to the repository's dependencies. */
export interface Changes {
  /** Every version that is new to a lockfile or that changed at a place in it, and every version Dependabot says it updated to. */
  readonly versions: readonly PackageVersion[];
  /** The first dependency that moves to another major version, or undefined when none does. */
  readonly major: string | undefined;
}

interface ManifestKind {
  readonly lockfiles: readonly string[];
  /** Matches a line that holds one version and nothing else that may change: what comes before the range, the range, and what comes after. */
  readonly line: RegExp;
  /** Matches a line that begins or ends a part of the file. */
  readonly boundary: RegExp;
  /** Matches the boundary that begins a list of dependencies. */
  readonly dependencies: RegExp;
}

const range = String.raw`[~^=v]*\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?`;

const manifests: ReadonlyMap<string, ManifestKind> = new Map([
  [
    "package.json",
    {
      lockfiles: ["pnpm-lock.yaml"],
      line: new RegExp(String.raw`^(\s*"[^"]+": ")(${range})(",?)$`),
      boundary: /^\s*(?:"[^"]+": [{[]|[}\]])/,
      dependencies: /^\s*"(?:d|devD|optionalD|peerD)ependencies": \{/,
    },
  ],
  [
    "pnpm-workspace.yaml",
    {
      lockfiles: ["pnpm-lock.yaml"],
      line: new RegExp(
        String.raw`^(\s+['"]?[^\s'"]+['"]?: ['"]?)(${range})(['"]?)$`,
      ),
      boundary: /^[^\s#]/,
      dependencies: /^(?:catalogs?|overrides):/,
    },
  ],
  [
    "Cargo.toml",
    {
      lockfiles: ["Cargo.lock"],
      line: new RegExp(
        String.raw`^([\w-]+ = "|[\w-]+ = \{.*\bversion = "|version = ")(${range})(".*)$`,
      ),
      boundary: /^\[/,
      dependencies: /^\[(?:.+\.)?(?:dev-|build-)?dependencies(?:\..+)?\]/,
    },
  ],
]);

function split(path: string): { folder: string; name: string } {
  const at = path.lastIndexOf("/") + 1;
  return { folder: path.slice(0, at), name: path.slice(at) };
}

function majorOf(version: string): string {
  return version.slice(0, version.indexOf("."));
}

/** Whether this action can judge a change to the file at a path. */
export function isJudgeable(path: string): boolean {
  const { name } = split(path);
  return lockfileReaders.has(name) || manifests.has(name);
}

/** Whether one of the changed lockfiles covers the manifest at a path. */
function isCovered(
  path: string,
  kind: ManifestKind,
  lockfiles: ReadonlyMap<string, Lockfile>,
): boolean {
  const own = split(path).folder;
  return [...lockfiles].some(([lockfile, { members }]) => {
    const { folder, name } = split(lockfile);
    if (!kind.lockfiles.includes(name) || !own.startsWith(folder)) return false;
    const inside = own.slice(folder.length, -1);
    return members?.has(inside === "" ? "." : inside) ?? true;
  });
}

/**
 * Checks that a manifest differs only in the plain versions of its dependencies, line by line.
 * @returns the first dependency that moves to another major version.
 */
function manifestMajor(
  file: ChangedFile,
  kind: ManifestKind,
): string | undefined {
  const other = new UnjudgeableError(
    `${file.path} changes more than its versions`,
  );
  const before = file.before.split("\n");
  const after = file.after.split("\n");
  if (before.length !== after.length) throw other;
  const number = /\d+/;
  let major: string | undefined;
  let inDependencies = false;
  for (const [index, line] of after.entries()) {
    if (kind.boundary.test(line)) inDependencies = kind.dependencies.test(line);
    if (before[index] === line) continue;
    const from = kind.line.exec(before[index] ?? "");
    const to = kind.line.exec(line);
    if (
      !inDependencies ||
      from === null ||
      to?.[1] !== from[1] ||
      to?.[3] !== from[3]
    ) {
      throw other;
    }
    if (number.exec(from[2] ?? "")?.[0] !== number.exec(to?.[2] ?? "")?.[0]) {
      major ??= /[@\w/.-]+/.exec(line)?.[0];
    }
  }
  return major;
}

interface Listed {
  readonly name: string;
  readonly version: string;
  readonly major: boolean;
}

/** The updates Dependabot lists in its commit messages. */
function listedUpdates(messages: readonly string[]): Listed[] {
  const listed = messages.flatMap((message) => {
    const block = /^updated-dependencies:\n((?:[- ] .*\n)+)\.\.\.$/m.exec(
      message,
    )?.[1];
    if (block === undefined) {
      throw new UnjudgeableError("a commit does not list what it updates");
    }
    return block
      .split(/^- /m)
      .slice(1)
      .map((entry): Listed => {
        const field = (key: string): string | undefined => {
          const value = new RegExp(`^ *${key}: (.*)$`, "m").exec(entry)?.[1];
          return value === undefined ? undefined : unquote(value.trim());
        };
        const name = field("dependency-name");
        const version = field("dependency-version");
        if (name === undefined || !exactVersion.test(version ?? "")) {
          throw new UnjudgeableError(
            "a commit lists an update without version",
          );
        }
        return {
          name,
          version: version ?? "",
          major: field("update-type") === "version-update:semver-major",
        };
      });
  });
  if (listed.length === 0) {
    throw new UnjudgeableError("no commit lists what it updates");
  }
  return listed;
}

/** Refuses a setting that a lockfile changes, adds or drops without a change to the manifest it comes from, or that only one of the two lockfiles holds. */
function assertSettings(
  path: string,
  before: Lockfile,
  after: Lockfile,
  changed: ReadonlySet<string>,
): void {
  for (const place of new Set([
    ...before.settings.keys(),
    ...after.settings.keys(),
  ])) {
    const old = before.settings.get(place);
    const updated = after.settings.get(place);
    if (old?.value === updated?.value) continue;
    if (
      old === undefined ||
      updated === undefined ||
      !changed.has(split(path).folder + updated.manifest)
    ) {
      throw new UnjudgeableError(
        `${path} changes a setting its manifest does not: ${String(updated?.value ?? old?.value)}`,
      );
    }
  }
}

/** What one lockfile brings in that it did not have at the same place before. */
function lockfileChanges(
  path: string,
  before: Lockfile,
  after: Lockfile,
  targeted: ReadonlySet<string>,
): Changes {
  const foreign = (text: string): UnjudgeableError =>
    new UnjudgeableError(
      `${path} changes something that is not from a registry: ${text}`,
    );
  for (const text of after.local) {
    if (!before.local.has(text)) throw foreign(text);
  }
  const versions = [...after.packages].flatMap(([id, item]) =>
    before.packages.get(id)?.checksum === item.checksum ? [] : [item],
  );
  let major: string | undefined;
  for (const [place, { name, target, direct }] of after.uses) {
    const old = before.uses.get(place)?.target;
    if (old === target) continue;
    // pnpm writes the peers a package was resolved with behind it, in brackets.
    const bare = target.replace(/\(.*$/, "");
    const item =
      after.packages.get(`${name}@${bare}`) ?? after.packages.get(bare);
    if (item === undefined || target.includes("patch_hash=")) {
      throw foreign(`${name} ${target}`);
    }
    const oldVersion = old?.replace(/\(.*$/, "").replace(/^.+@/, "");
    if (
      oldVersion !== undefined &&
      majorOf(oldVersion) !== majorOf(item.version) &&
      (direct || targeted.has(name))
    ) {
      major ??= name;
    }
  }
  return { versions, major };
}

function named(lockfiles: readonly Lockfile[], name: string): PackageVersion[] {
  return lockfiles.flatMap(({ packages }) =>
    [...packages.values()].filter((item) => item.name === name),
  );
}

/**
 * Reads what a pull request changes.
 *
 * The versions to date are those the repository does not install yet. One it already installs was accepted before. Places are compared all the same, because a major version or a link shows only where it is used. A major version is looked for in the manifests, at every place where a manifest's own dependency is resolved, and for every package Dependabot says it set out to update. An indirect package that changes major only because its parent was updated is not counted.
 * @throws an UnjudgeableError when anything other than registry versions changes.
 */
export function readChanges(
  files: readonly ChangedFile[],
  commitMessages: readonly string[],
): Changes {
  const listed = listedUpdates(commitMessages);
  const targeted = new Set(listed.map(({ name }) => name));
  const changed = new Set(files.map(({ path }) => path));
  const before = new Map<string, Lockfile>();
  const after = new Map<string, Lockfile>();
  for (const file of files) {
    const read = lockfileReaders.get(split(file.path).name);
    if (read === undefined) continue;
    before.set(file.path, read(file.before, file.path));
    after.set(file.path, read(file.after, file.path));
  }
  const versions: PackageVersion[] = [];
  let major = listed.find((update) => update.major)?.name;
  for (const file of files) {
    const kind = manifests.get(split(file.path).name);
    if (kind === undefined) continue;
    if (!isCovered(file.path, kind, after)) {
      throw new UnjudgeableError(`${file.path} changed without its lockfile`);
    }
    major ??= manifestMajor(file, kind);
  }
  for (const [path, lockfile] of after) {
    const old = before.get(path);
    if (old === undefined) continue;
    assertSettings(path, old, lockfile, changed);
    const changes = lockfileChanges(path, old, lockfile, targeted);
    versions.push(...changes.versions);
    major ??= changes.major;
  }
  for (const { name, version } of listed) {
    const held = named([...after.values()], name);
    const [first] = held;
    if (first === undefined) {
      throw new UnjudgeableError(`no lockfile holds ${name}`);
    }
    // The list can name another version than the lockfile took. That one is dated too, without a checksum to compare.
    versions.push(
      held.find((item) => item.version === version) ?? {
        ...first,
        version,
        checksum: undefined,
      },
    );
    const old = named([...before.values()], name).map((item) => item.version);
    const added = held.filter((item) => !old.includes(item.version));
    const majors = new Set(old.map(majorOf));
    const leaves = [version, ...added.map((item) => item.version)].some(
      (target) => !majors.has(majorOf(target)),
    );
    if (majors.size > 0 && leaves) major ??= name;
  }
  const unique = new Map(
    versions.map((item) => [
      [item.ecosystem, item.name, item.version, item.checksum].join(" "),
      item,
    ]),
  );
  return { versions: [...unique.values()], major };
}
