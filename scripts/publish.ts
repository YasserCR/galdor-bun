#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
/**
 * Publish the packed @galdor/* tarballs to the npm registry, in dependency
 * order, with public access.
 *
 * We publish the TARBALLS in ./dist-tarballs (not `npm publish` from each
 * package directory) because `bun pm pack` has already rewritten every
 * `workspace:*` dependency to the concrete version — publishing straight from a
 * package dir with plain npm would ship an unresolvable `workspace:*` range.
 *
 * SAFE BY DEFAULT: this is a dry run unless you pass `--publish`. A dry run asks
 * npm to validate and print exactly what would be uploaded, without uploading.
 *
 * Prerequisites (once):
 *   1. `npm login`                       (or set an automation token: NPM_TOKEN)
 *   2. Own the `@galdor` scope on npm     (create the org / scope)
 *   3. `bun run pack`                     (build + write dist-tarballs/)
 *
 * Usage:
 *   bun scripts/publish.ts                 # dry run (default) — prints the plan
 *   bun scripts/publish.ts --publish       # actually publish
 *   bun scripts/publish.ts --publish --otp=123456   # 2FA one-time code
 *   bun scripts/publish.ts --publish --tag=next      # a dist-tag other than latest
 *
 * Flags:
 *   --publish            actually upload (omit for a dry run)
 *   --otp=<code>         npm 2FA one-time password
 *   --tag=<name>         npm dist-tag (default: latest)
 *   --registry=<url>     override the registry
 */
import { $ } from "bun";

// Dependency order: core first, the provider adapters before providerset
// (which depends on all of them), then the leaf packages. npm does not enforce
// this, but publishing deps first keeps the registry consistent at every step.
const PUBLISH_ORDER = [
  "core",
  "provider-anthropic",
  "provider-openai",
  "provider-google",
  "provider-bedrock",
  "provider-deepseek",
  "memory-sqlite",
  "memory-okf",
  "memory-qdrant",
  "memory-pgvector",
  "memory-s3vectors",
  "providerset",
  "mcp",
  "a2a",
  "agui",
  "temporalagent",
  "dashboard",
];

const root = join(import.meta.dir, "..");
const tarballDir = join(root, "dist-tarballs");

const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const val = (name: string): string | undefined => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
};

const dryRun = !has("--publish");
const otp = val("otp");
const tag = val("tag") ?? "latest";
const registry = val("registry");

// The concrete version every package shares (they are bumped together).
const version = JSON.parse(readFileSync(join(root, "packages", "core", "package.json"), "utf8")).version as string;

console.log(`galdor-bun publish — v${version} → ${registry ?? "https://registry.npmjs.org"}`);
console.log(dryRun ? "MODE: dry run (pass --publish to upload for real)\n" : `MODE: PUBLISH  (tag: ${tag})\n`);

// Verify every tarball exists before uploading any of them.
const tarballs = PUBLISH_ORDER.map((name) => {
  const file = join(tarballDir, `galdor-${name}-${version}.tgz`);
  if (!existsSync(file)) {
    console.error(`✗ missing tarball: ${file}\n  Run \`bun run pack\` first to build dist-tarballs/ at v${version}.`);
    process.exit(1);
  }
  return { name, file };
});

/** True when @galdor/<name>@<version> already exists on the registry. */
async function alreadyPublished(name: string): Promise<boolean> {
  const reg = registry ? ["--registry", registry] : [];
  try {
    const out = await $`npm view @galdor/${name}@${version} version ${reg}`.cwd(root).quiet();
    return out.stdout.toString().trim() === version;
  } catch {
    // `npm view` exits non-zero when the version (or package) does not exist.
    return false;
  }
}

let done = 0;
let skipped = 0;
for (const { name, file } of tarballs) {
  process.stdout.write(`→ @galdor/${name} … `);

  // Idempotent: a version can only be published once, so skip anything already
  // on the registry instead of failing the whole run on a re-run.
  if (await alreadyPublished(name)) {
    console.log(`skipped (already ${version} on npm)`);
    skipped++;
    continue;
  }

  const flags = ["--access", "public", "--tag", tag];
  if (dryRun) flags.push("--dry-run");
  if (otp) flags.push("--otp", otp);
  if (registry) flags.push("--registry", registry);

  try {
    await $`npm publish ${file} ${flags}`.cwd(root).quiet();
    console.log(dryRun ? "ok (dry run)" : "published");
    done++;
  } catch (e) {
    console.log("FAILED");
    console.error(`\nnpm publish failed for @galdor/${name}. Stopping so dependents aren't published ahead of it.`);
    console.error(String((e as { stderr?: unknown }).stderr ?? e).trim());
    process.exit(1);
  }
}

console.log(
  dryRun
    ? `\n✓ dry run — ${done} to publish, ${skipped} already live. Re-run with --publish to upload.`
    : `\n✓ done — published ${done}, skipped ${skipped} (already live), at v${version}.`,
);
