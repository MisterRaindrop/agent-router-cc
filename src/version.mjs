import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PACKAGE_JSON_PATH = path.join(REPO_ROOT, "package.json");
export const REPOSITORY_SLUG = "MisterRaindrop/agent-router-cc";
export const REPOSITORY_GIT_URL = `git+https://github.com/${REPOSITORY_SLUG}.git`;
export const REMOTE_PACKAGE_JSON_URL = `https://raw.githubusercontent.com/${REPOSITORY_SLUG}/main/package.json`;

export function readPackageVersion(repoRoot = REPO_ROOT) {
  try {
    const raw = fs.readFileSync(path.join(repoRoot, "package.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // ignore
  }
  return "0.0.0";
}

export const VERSION = readPackageVersion(REPO_ROOT);
