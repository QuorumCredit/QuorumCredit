#!/usr/bin/env node
// Issue #2294: every environment variable the server reads must be documented.
//
// Scans server/src (non-test .ts files) for environment reads and fails if any
// variable is missing from docs/SERVER_ENVIRONMENT.md or from server/.env.example.
// Run from server/: `npm run check:env-docs`.

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const serverRoot = resolve(here, "..");
const srcRoot = join(serverRoot, "src");
const docPath = resolve(serverRoot, "..", "docs", "SERVER_ENVIRONMENT.md");
const examplePath = join(serverRoot, ".env.example");

// process.env.NAME, process.env["NAME"], process.env['NAME']
const PROCESS_ENV = /process\.env(?:\.([A-Z][A-Z0-9_]*)|\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\])/g;
// An `env` parameter or object: env.NAME, env?.NAME, env["NAME"]
const ENV_OBJECT = /(?<![\w$.])env(?:\?\.\s*|\.|\[\s*["'])([A-Z][A-Z0-9_]*)/g;
// Helpers that read a named variable: envInt("NAME", ...), envFloat("NAME"), ...
const ENV_HELPER = /\benv[A-Za-z]*\(\s*["']([A-Z][A-Z0-9_]*)["']/g;

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      walk(full, out);
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

function collectReads() {
  const reads = new Map(); // NAME -> Set of "file:line"
  const add = (name, file, index, text) => {
    const line = text.slice(0, index).split("\n").length;
    if (!reads.has(name)) reads.set(name, new Set());
    reads.get(name).add(`${relative(serverRoot, file)}:${line}`);
  };
  for (const file of walk(srcRoot)) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(PROCESS_ENV)) add(m[1] ?? m[2], file, m.index, text);
    for (const m of text.matchAll(ENV_OBJECT)) add(m[1], file, m.index, text);
    for (const m of text.matchAll(ENV_HELPER)) add(m[1], file, m.index, text);
  }
  return reads;
}

function mentions(text, name) {
  return new RegExp(`(?<![A-Z0-9_])${name}(?![A-Z0-9_])`).test(text);
}

const reads = collectReads();
// A missing file counts as empty, so every variable is reported as undocumented.
const readOptional = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const docText = readOptional(docPath);
const exampleText = readOptional(examplePath);

const problems = [];
for (const name of [...reads.keys()].sort()) {
  const where = [...reads.get(name)].slice(0, 3).join(", ");
  if (!mentions(docText, name)) {
    problems.push(`${name} is read (${where}) but is not documented in docs/SERVER_ENVIRONMENT.md`);
  }
  if (!mentions(exampleText, name)) {
    problems.push(`${name} is read (${where}) but is missing from server/.env.example`);
  }
}

if (problems.length > 0) {
  console.error(`Undocumented environment variables (${problems.length}):`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log(`All ${reads.size} environment variables read by server/src are documented.`);
