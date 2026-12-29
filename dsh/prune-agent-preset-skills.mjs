// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

// Packaged skills in @deepseek-ai/dsh-agent-preset document the DSH installation
// and its host filesystem, which guest containers cannot see. Remove every
// packaged skill from the image while keeping the package's preset plugin code
// and an empty skills directory (the presets' customSkillDirs root).
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const installDir = process.argv[2] ?? "/usr/local/lib/node_modules/@deepseek-ai/dsh";
const dshManifest = join(installDir, "package.json");
if (!existsSync(dshManifest)) {
  throw new Error(`DSH installation not found at ${dshManifest}`);
}

const require = createRequire(dshManifest);
let presetManifest;
try {
  presetManifest = require.resolve("@deepseek-ai/dsh-agent-preset/package.json");
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  throw new Error(
    `cannot resolve @deepseek-ai/dsh-agent-preset from ${dshManifest}: ${message}`,
  );
}

const presetDir = dirname(presetManifest);
const skillsDir = join(presetDir, "skills");
if (!existsSync(skillsDir) || !statSync(skillsDir).isDirectory()) {
  throw new Error(
    `skills directory not found at ${skillsDir}; review this patch for the pinned dsh version`,
  );
}

const entries = readdirSync(skillsDir).sort();
for (const entry of entries) {
  rmSync(join(skillsDir, entry), { recursive: true, force: true });
}

const remaining = readdirSync(skillsDir);
if (remaining.length > 0) {
  throw new Error(
    `failed to prune ${skillsDir}: ${remaining.join(", ")} remain`,
  );
}
console.log(
  `pruned ${entries.length} packaged skill(s) from @deepseek-ai/dsh-agent-preset${
    entries.length === 0 ? "" : `: ${entries.join(", ")}`
  }`,
);
