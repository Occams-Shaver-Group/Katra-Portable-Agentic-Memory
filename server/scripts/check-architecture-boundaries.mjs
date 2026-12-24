#!/usr/bin/env node
/**
 * F0.4 — architecture boundary baseline check.
 *
 *   node scripts/check-architecture-boundaries.mjs [--update-baseline] [--json]
 *
 * Walks `server/src/**\/*.ts`, maps every file to an architectural AREA,
 * extracts relative module specifiers from static imports, re-exports and
 * dynamic `import('...')`, and records each cross-area edge that violates the
 * RULES below. The recorded violations live in
 * `server/architecture-boundaries.baseline.json`; a run without
 * `--update-baseline` fails only when a NEW violating file pair appears.
 *
 * Dependency-free (node: builtins only), deterministic output.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(SERVER_ROOT, 'src');
const BASELINE_PATH = path.join(SERVER_ROOT, 'architecture-boundaries.baseline.json');

// ── RULES ───────────────────────────────────────────────────────────────────
// Target boundary rules that already apply now. A pair `from -> to` means a
// file in area `from` must not import a file in area `to`. Existing violations
// are expected and frozen in the baseline; new ones fail the check.
const SERVICE_AREAS = [
  'memory',
  'processing',
  'mission-cognition',
  'infrastructure',
  'integration',
  'vault',
  'orchestration',
  'authority',
  'code-graph',
];

const FORBIDDEN = [
  // database must not depend on service layers
  ...SERVICE_AREAS.map((area) => ['database', area]),
  // utils must not depend on anything above it
  ...['database', 'middleware', 'routes', ...SERVICE_AREAS].map((area) => ['utils', area]),
  // middleware must not depend on service layers
  ...SERVICE_AREAS.map((area) => ['middleware', area]),
  // mcp-server must not depend on HTTP routes
  ['mcp-server', 'routes'],
  // routes must not reach into persistence or service layers
  ...['database', 'memory', 'processing', 'mission-cognition', 'infrastructure'].map((area) => [
    'routes',
    area,
  ]),
  // memory must not depend on sibling service layers
  ...['processing', 'mission-cognition', 'integration', 'vault'].map((area) => ['memory', area]),
  // mission-cognition must not depend on processing or memory
  ...['processing', 'memory'].map((area) => ['mission-cognition', area]),
  // infrastructure must not depend on middleware (for later features)
  ['infrastructure', 'middleware'],
  // kernel is the dependency-free foundation: it may import only kernel (and types)
  ...[
    'routes',
    'middleware',
    'mcp-server',
    'index',
    'database',
    'utils',
    'skills',
    'composition',
    'other',
    ...SERVICE_AREAS,
  ].map((area) => ['kernel', area]),
  // composition is the ONLY area that may import across blocks; blocks and
  // supporting layers must never import it. The entrypoints (index.ts,
  // mcp-server.ts) are the only callers of the composition root.
  ...[
    'database',
    'utils',
    'middleware',
    'routes',
    'types',
    'skills',
    'other',
    ...SERVICE_AREAS,
  ].map((area) => [area, 'composition']),
];

const FORBIDDEN_SET = new Set(FORBIDDEN.map(([a, b]) => `${a}->${b}`));
const RULE_STRINGS = FORBIDDEN.map(([a, b]) => `${a} -> ${b}`).sort();

// ── Area mapping ────────────────────────────────────────────────────────────

function areaFor(relPosix) {
  if (relPosix === 'mcp-server.ts') return 'mcp-server';
  if (relPosix === 'index.ts') return 'index';
  if (relPosix.startsWith('database/')) return 'database';
  if (relPosix.startsWith('utils/')) return 'utils';
  if (relPosix.startsWith('middleware/')) return 'middleware';
  if (relPosix.startsWith('routes/')) return 'routes';
  if (relPosix.startsWith('types/')) return 'types';
  if (relPosix.startsWith('skills/')) return 'skills';
  if (relPosix.startsWith('kernel/')) return 'kernel';
  if (relPosix.startsWith('composition/')) return 'composition';
  for (const area of SERVICE_AREAS) {
    if (relPosix.startsWith(`services/${area}/`)) return area;
  }
  return 'other';
}

// ── File walking ────────────────────────────────────────────────────────────

function walkTsFiles(dir) {
  const out = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

// ── Import extraction ───────────────────────────────────────────────────────

/** Remove comments while leaving string/template contents intact. */
function stripComments(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  let quote = null;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractSpecifiers(source) {
  const code = stripComments(source);
  const specs = new Set();
  const patterns = [
    // import ... from '...' (incl. `import type`, multiline, side-effect import)
    /\bimport\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    // export ... from '...' (re-exports: export * / export * as x / export { ... })
    /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[\s\S]*?\})\s+from\s+['"]([^'"]+)['"]/g,
    // dynamic import('...')
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    let match;
    while ((match = re.exec(code)) !== null) {
      specs.add(match[1]);
    }
  }
  return [...specs];
}

function resolveRelative(fromAbs, spec) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromAbs), spec);
  const candidates = [];
  if (base.endsWith('.js')) candidates.push(`${base.slice(0, -3)}.ts`);
  candidates.push(base, `${base}.ts`, path.join(base, 'index.ts'));
  for (const candidate of candidates) {
    if (candidate.startsWith(SRC_DIR + path.sep) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function relFromServer(abs) {
  return path.relative(SERVER_ROOT, abs).split(path.sep).join('/');
}

// ── Analysis ────────────────────────────────────────────────────────────────

function collectViolations() {
  const files = walkTsFiles(SRC_DIR);
  const seen = new Map();

  for (const fromAbs of files) {
    const fromRel = relFromServer(fromAbs);
    const fromSrcRel = path.relative(SRC_DIR, fromAbs).split(path.sep).join('/');
    const fromArea = areaFor(fromSrcRel);
    const source = fs.readFileSync(fromAbs, 'utf8');

    for (const spec of extractSpecifiers(source)) {
      const toAbs = resolveRelative(fromAbs, spec);
      if (!toAbs) continue;
      const toSrcRel = path.relative(SRC_DIR, toAbs).split(path.sep).join('/');
      const toArea = areaFor(toSrcRel);
      if (toArea === fromArea) continue;
      if (!FORBIDDEN_SET.has(`${fromArea}->${toArea}`)) continue;
      const toRel = relFromServer(toAbs);
      const key = `${fromRel} -> ${toRel}`;
      if (!seen.has(key)) {
        seen.set(key, { from: fromRel, to: toRel, fromArea, toArea });
      }
    }
  }

  return [...seen.values()].sort((a, b) =>
    a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0,
  );
}

function loadBaseline() {
  if (!fs.existsSync(BASELINE_PATH)) return null;
  const parsed = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  if (!parsed || !Array.isArray(parsed.violations)) {
    throw new Error('Baseline file is malformed: expected a `violations` array');
  }
  return parsed;
}

function buildBaseline(violations) {
  return {
    generated_from: 'server/src',
    rules: RULE_STRINGS,
    violations,
  };
}

function pairKey(v) {
  return `${v.from} -> ${v.to}`;
}

// ── Main ────────────────────────────────────────────────────────────────────

function main() {
  const args = new Set(process.argv.slice(2));
  const update = args.has('--update-baseline');
  const asJson = args.has('--json');

  const violations = collectViolations();

  if (update) {
    const baseline = buildBaseline(violations);
    fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            status: 'baseline-updated',
            baseline: relFromServer(BASELINE_PATH),
            ruleCount: baseline.rules.length,
            violationCount: baseline.violations.length,
            violations: baseline.violations,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(
        `Baseline updated: ${baseline.violations.length} violation(s) across ${baseline.rules.length} rule(s) -> ${relFromServer(BASELINE_PATH)}`,
      );
    }
    return 0;
  }

  const baseline = loadBaseline();
  if (!baseline) {
    console.error(
      `Baseline not found at ${relFromServer(BASELINE_PATH)}. Run with --update-baseline to create it.`,
    );
    return 1;
  }

  const baselineKeys = new Set(baseline.violations.map(pairKey));
  const currentKeys = new Set(violations.map(pairKey));
  const newViolations = violations.filter((v) => !baselineKeys.has(pairKey(v)));
  const resolved = baseline.violations
    .filter((v) => !currentKeys.has(pairKey(v)))
    .sort((a, b) => (pairKey(a) < pairKey(b) ? -1 : pairKey(a) > pairKey(b) ? 1 : 0));
  const ok = newViolations.length === 0;

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          status: ok ? 'ok' : 'fail',
          baseline: relFromServer(BASELINE_PATH),
          baselineCount: baseline.violations.length,
          currentCount: violations.length,
          resolvedCount: resolved.length,
          newViolations,
          resolved: resolved.map((v) => ({ from: v.from, to: v.to, fromArea: v.fromArea, toArea: v.toArea })),
        },
        null,
        2,
      ),
    );
    return ok ? 0 : 1;
  }

  if (ok) {
    console.log(
      `Architecture boundaries OK: ${violations.length} baselined violation(s), ${resolved.length} resolved.`,
    );
    return 0;
  }

  console.error(`Architecture boundary violations: ${newViolations.length} NEW violation(s)`);
  for (const v of newViolations) {
    console.error(`  [${v.fromArea} -> ${v.toArea}] ${v.from} imports ${v.to}`);
  }
  console.error(
    `(${resolved.length} baselined violation(s) resolved; ${baseline.violations.length} in baseline)`,
  );
  return 1;
}

process.exitCode = main();
