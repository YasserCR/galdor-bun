#!/usr/bin/env bun
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
/**
 * Set the version on every workspace package at once.
 *
 * The packages reference each other with `workspace:*`, which `bun pm pack`
 * rewrites to the concrete version at pack time — so they must all carry the
 * SAME version for the published tarballs to satisfy each other on install.
 *
 * Usage:  bun run version:set 0.1.0
 */
import { $ } from "bun";

const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(version)) {
  console.error("usage: bun run version:set <x.y.z>  (e.g. 0.1.0 or 1.0.0-rc.1)");
  process.exit(64);
}

const root = join(import.meta.dir, "..");
for (const dir of readdirSync(join(root, "packages"))) {
  const path = join(root, "packages", dir, "package.json");
  if (!existsSync(path)) continue;
  const pkg = JSON.parse(readFileSync(path, "utf8"));
  pkg.version = version;
  writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);
  console.log(`${pkg.name} → ${version}`);
}

// The CLI reports its version from a constant compiled into the binary.
const cliMain = join(root, "packages", "cli", "src", "main.ts");
const cliSrc = readFileSync(cliMain, "utf8");
const versioned = cliSrc.replace(/^const VERSION = "[^"]*";$/m, `const VERSION = "${version}";`);
if (versioned === cliSrc && !cliSrc.includes(`const VERSION = "${version}";`)) {
  console.error("set-version: VERSION constant not found in packages/cli/src/main.ts");
  process.exit(1);
}
writeFileSync(cliMain, versioned);
console.log(`galdor CLI → ${version}`);

// `bun pm pack` rewrites each `workspace:*` to the depended-upon package's
// version as recorded in the lockfile, so refresh the lockfile's workspace
// entries. The lockfile is updated in place, not regenerated: a regenerated
// lockfile takes the running Bun's newest format, which older Bun releases CI
// still tests cannot read.
await $`bun install`.cwd(root).quiet();
console.log("\nlockfile updated — ready to `bun run pack`");
