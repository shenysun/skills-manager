import type { CatalogAgent, CatalogSnapshot, DetectionCondition, PathVariableSpec } from '../model/catalog.js';
import { SkillsManagerError } from '../../shared/errors.js';
import { validateCatalogSnapshot } from './validate-snapshot.js';

/**
 * Build a catalog snapshot from vercel-labs/skills upstream sources.
 * This is the build-time and `catalog refresh` extractor: it translates
 * upstream `src/agents/definitions.ts` + `src/agents/detect.ts` shapes into
 * data and refuses (loudly) anything it cannot translate mechanically.
 */

export const UPSTREAM_CATALOG_FILES = ['src/agents/definitions.ts', 'src/agents/detect.ts'] as const;
export const UPSTREAM_RAW_BASE = 'https://raw.githubusercontent.com/vercel-labs/skills/main';
export const UPSTREAM_COMMIT_API = 'https://api.github.com/repos/vercel-labs/skills/commits?path=src/agents/definitions.ts&per_page=1';

export type UpstreamSources = {
  agentsTs: string;
  detectAgentTs: string;
  commit: string;
  date: string;
};

const NOTICE =
  'Agent table extracted from vercel-labs/skills (src/agents/definitions.ts, src/agents/detect.ts, mirroring @vercel/detect-agent runtime detection). All MIT. Copyright (c) 2026 Vercel, Inc.';

const CONFIG_HOME_VAR: PathVariableSpec = { name: 'configHome', envVar: 'XDG_CONFIG_HOME', default: '~/.config' };
const OPENCLAW_STATE_VAR: PathVariableSpec = { name: 'openclawStateDir', envVar: 'OPENCLAW_STATE_DIR' };

const HOME_HELPERS: Record<string, PathVariableSpec> = {
  getHermesHome: { name: 'hermesHome', envVar: 'HERMES_HOME', default: '~/.hermes' },
  getQwenHome: { name: 'qwenHome', envVar: 'QWEN_HOME', default: '~/.qwen' },
  getReasonixHome: { name: 'reasonixHome', envVar: 'REASONIX_HOME', default: '~/.reasonix' },
};

/**
 * Runtime env-detection rules mirrored from @vercel/detect-agent's
 * determineAgent() (dist/index.js). Its agents.json is a spec document, not
 * runtime truth — the shipped if-chain differs (no CODEX_SANDBOX_NETWORK_
 * DISABLED, no OPENCODE, no ANTIGRAVITY_CLI_ALIAS), so we mirror the code.
 * The AI_AGENT pass-through override is intentionally not modelled.
 */
const DETERMINE_AGENT_RULES: Array<{ name: string; condition: DetectionCondition }> = [
  { name: 'cursor', condition: { kind: 'env-set', variable: 'CURSOR_TRACE_ID' } },
  {
    name: 'cursor-cli',
    condition: {
      kind: 'any',
      conditions: [{ kind: 'env-set', variable: 'CURSOR_AGENT' }, { kind: 'env-value', variable: 'CURSOR_EXTENSION_HOST_ROLE', equals: 'agent-exec' }],
    },
  },
  { name: 'gemini', condition: { kind: 'env-set', variable: 'GEMINI_CLI' } },
  {
    name: 'codex',
    condition: { kind: 'any', conditions: [{ kind: 'env-set', variable: 'CODEX_SANDBOX' }, { kind: 'env-set', variable: 'CODEX_CI' }, { kind: 'env-set', variable: 'CODEX_THREAD_ID' }] },
  },
  { name: 'antigravity', condition: { kind: 'env-set', variable: 'ANTIGRAVITY_AGENT' } },
  { name: 'augment-cli', condition: { kind: 'env-set', variable: 'AUGMENT_AGENT' } },
  { name: 'opencode', condition: { kind: 'env-set', variable: 'OPENCODE_CLIENT' } },
  { name: 'claude', condition: { kind: 'any', conditions: [{ kind: 'env-set', variable: 'CLAUDECODE' }, { kind: 'env-set', variable: 'CLAUDE_CODE' }] } },
  {
    name: 'cowork',
    condition: { kind: 'all', conditions: [{ kind: 'env-set', variable: 'CLAUDE_CODE_IS_COWORK' }, { kind: 'any', conditions: [{ kind: 'env-set', variable: 'CLAUDECODE' }, { kind: 'env-set', variable: 'CLAUDE_CODE' }] }] },
  },
  { name: 'replit', condition: { kind: 'env-set', variable: 'REPL_ID' } },
  {
    name: 'github-copilot',
    condition: { kind: 'any', conditions: [{ kind: 'env-set', variable: 'COPILOT_MODEL' }, { kind: 'env-set', variable: 'COPILOT_ALLOW_ALL' }, { kind: 'env-set', variable: 'COPILOT_GITHUB_TOKEN' }] },
  },
  { name: 'devin', condition: { kind: 'path-exists', path: '/opt/.devin' } },
];

const INSTALL_HELPERS: Record<string, DetectionCondition> = {
  isZCodeInstalled: {
    kind: 'any',
    conditions: [{ kind: 'path-exists', path: '~/.zcode' }, { kind: 'path-exists', path: '/Applications/ZCode.app' }],
  },
  isKimchiInstalled: { kind: 'path-exists', path: '~/.config/kimchi' },
  isMiniMaxCodeInstalled: {
    kind: 'any',
    conditions: [{ kind: 'path-exists', path: '~/.minimax' }, { kind: 'path-exists', path: '/Applications/MiniMax Code.app' }],
  },
  isPositAssistantInstalled: {
    kind: 'any',
    conditions: [{ kind: 'path-exists', path: '~/.posit/assistant' }, { kind: 'path-exists', path: '~/.positai' }],
  },
  isAstrBotInstalled: {
    kind: 'any',
    conditions: [
      { kind: 'env-set', variable: 'ASTRBOT_ROOT' },
      { kind: 'path-exists', path: '~/.astrbot' },
      { kind: 'cwd-path-exists', path: 'astrbot' },
      { kind: 'cwd-path-exists', path: 'data/plugins' },
    ],
  },
  isEveProjectInstalled: {
    kind: 'all',
    conditions: [{ kind: 'cwd-path-exists', path: 'agent' }, { kind: 'cwd-package-dep', package: 'eve' }],
  },
};

function unsupported(agentId: string, detail: string): never {
  throw new SkillsManagerError('catalog_extract_unsupported', `Cannot translate upstream shape for agent "${agentId}": ${detail}. The upstream source layout changed; update the extractor.`);
}

class VariableCollector {
  private readonly vars = new Map<string, PathVariableSpec>();

  ensure(spec: PathVariableSpec): PathVariableSpec {
    if (!this.vars.has(spec.name)) this.vars.set(spec.name, spec);
    return this.vars.get(spec.name)!;
  }

  list(): PathVariableSpec[] {
    return [...this.vars.values()];
  }
}

function envVarToName(envVar: string): string {
  return envVar
    .toLowerCase()
    .split('_')
    .map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join('');
}

/** Remove line and block comments; apostrophes inside them would otherwise break quote-aware scanning. */
function stripComments(source: string): string {
  let result = '';
  let quote: string | null = null;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (quote) {
      result += char;
      if (char === '\\') {
        result += source[index + 1] ?? '';
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      result += char;
      continue;
    }
    if (char === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index += 1;
      result += '\n';
      continue;
    }
    if (char === '/' && next === '*') {
      index += 2;
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) index += 1;
      index += 1;
      continue;
    }
    result += char;
  }
  return result;
}

function balancedBlock(source: string, openIndex: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let index = openIndex; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (char === '\\') {
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      continue;
    }
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex + 1, index);
    }
  }
  throw new SkillsManagerError('catalog_extract_unsupported', 'Unbalanced braces in upstream source');
}

/** Split on a top-level operator, ignoring nested delimiters and string literals. */
function splitTopLevel(expression: string, operator: string): string[] | null {
  let depth = 0;
  let quote: string | null = null;
  const parts: string[] = [];
  let current = '';
  for (let index = 0; index < expression.length; index += 1) {
    const char = expression[index];
    if (quote) {
      current += char;
      if (char === '\\') {
        current += expression[index + 1] ?? '';
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
      current += char;
      continue;
    }
    if (char === '(' || char === '{' || char === '[') depth += 1;
    if (char === ')' || char === '}' || char === ']') depth -= 1;
    if (depth === 0 && expression.startsWith(operator, index)) {
      parts.push(current);
      current = '';
      index += operator.length - 1;
      continue;
    }
    current += char;
  }
  if (parts.length === 0) return null;
  parts.push(current);
  return parts.every((part) => part.trim()) ? parts : null;
}

function unparenthesize(expression: string) {
  let value = expression.trim();
  while (value.startsWith('(') && value.endsWith(')')) {
    let depth = 0;
    let quote: string | null = null;
    let closingAt = -1;
    for (let index = 0; index < value.length; index += 1) {
      const char = value[index];
      if (quote) {
        if (char === '\\') {
          index += 1;
          continue;
        }
        if (char === quote) quote = null;
        continue;
      }
      if (char === "'" || char === '"' || char === '`') {
        quote = char;
        continue;
      }
      if (char === '(') depth += 1;
      if (char === ')') {
        depth -= 1;
        if (depth === 0) {
          closingAt = index;
          break;
        }
      }
    }
    if (closingAt !== value.length - 1) break;
    value = value.slice(1, -1).trim();
  }
  return value;
}

function parseSingleQuoted(literal: string): string | null {
  const match = literal.trim().match(/^'((?:[^'\\]|\\.)*)'$/);
  return match ? match[1] : null;
}

/** Parse top-level `key: value` fields from an object literal body without touching nested objects. */
function parseObjectFields(body: string): Map<string, string> {
  const fields = new Map<string, string>();
  let index = 0;
  while (index < body.length) {
    while (index < body.length && /[\s,]/.test(body[index])) index += 1;
    if (index >= body.length) break;
    const head = body.slice(index).match(/^(?:'([^']+)'|([a-zA-Z0-9_$-]+))\s*:\s*/);
    if (!head) break;
    const key = head[1] || head[2];
    index += head[0].length;
    const start = index;
    let depth = 0;
    let quote: string | null = null;
    while (index < body.length) {
      const char = body[index];
      if (quote) {
        if (char === '\\') {
          index += 2;
          continue;
        }
        if (char === quote) quote = null;
        index += 1;
        continue;
      }
      if (char === "'" || char === '"' || char === '`') {
        quote = char;
        index += 1;
        continue;
      }
      if (char === '(' || char === '{' || char === '[') depth += 1;
      else if (char === ')' || char === '}' || char === ']') depth -= 1;
      else if (char === ',' && depth === 0) break;
      index += 1;
    }
    fields.set(key, body.slice(start, index).trim());
  }
  return fields;
}

function parseEnvHome(expression: string, vars: VariableCollector): string | null {
  const match = expression.trim().match(/^envHome\(\s*'([^']+)'\s*,\s*'([^']+)'\s*,\s*home\s*\)$/);
  if (!match) return null;
  const [, envVar, fallback] = match;
  const spec = vars.ensure({ name: envVarToName(envVar), envVar, default: `~/${fallback}` });
  return `$${spec.name}`;
}

function parseHomeHelper(expression: string, vars: VariableCollector): string | null {
  const match = expression.trim().match(/^(\w+)\(\s*home\s*\)$/);
  if (!match) return null;
  const spec = HOME_HELPERS[match[1]];
  if (!spec) return null;
  vars.ensure(spec);
  return `$${spec.name}`;
}

function translatePathBase(base: string, agentId: string, vars: VariableCollector): string {
  const trimmed = base.trim();
  if (trimmed === 'home') return '~';
  if (trimmed === 'configHome') {
    vars.ensure(CONFIG_HOME_VAR);
    return '$configHome';
  }
  const envBase = parseEnvHome(trimmed, vars);
  if (envBase) return envBase;
  const helperBase = parseHomeHelper(trimmed, vars);
  if (helperBase) return helperBase;
  if (/^[a-zA-Z][a-zA-Z0-9]*$/.test(trimmed)) return `$${trimmed}`;
  return unsupported(agentId, `unrecognized path base "${trimmed}"`);
}

function translateJoinPath(inner: string, agentId: string, vars: VariableCollector): { cwdRelative: boolean; path: string } {
  const args = splitTopLevel(inner, ',') ?? [inner];
  const [first, ...rest] = args.map((arg) => arg.trim());
  const segments = rest.map((arg) => {
    const literal = parseSingleQuoted(arg);
    if (literal === null) unsupported(agentId, `non-literal join() segment "${arg}"`);
    return literal;
  });
  const tail = segments.join('/');
  if (first === 'cwd' || first === 'process.cwd()') {
    return { cwdRelative: true, path: tail };
  }
  const base = translatePathBase(first, agentId, vars);
  return { cwdRelative: false, path: tail ? `${base}/${tail}` : base };
}

function translateExistsArg(arg: string, agentId: string, vars: VariableCollector): DetectionCondition {
  const trimmed = arg.trim();
  if (/^dirname\(\s*getOpenClawGlobalSkillsDir\(\s*home\s*\)\s*\)$/.test(trimmed)) {
    vars.ensure(OPENCLAW_STATE_VAR);
    return {
      kind: 'any',
      conditions: [
        { kind: 'path-exists', path: '$openclawStateDir' },
        { kind: 'path-exists', path: '~/.openclaw' },
        { kind: 'path-exists', path: '~/.clawdbot' },
        { kind: 'path-exists', path: '~/.moltbot' },
      ],
    };
  }
  const joinMatch = trimmed.match(/^join\((.+)\)$/s);
  if (joinMatch) {
    const resolved = translateJoinPath(joinMatch[1], agentId, vars);
    return resolved.cwdRelative
      ? { kind: 'cwd-path-exists', path: resolved.path }
      : { kind: 'path-exists', path: resolved.path };
  }
  const envBase = parseEnvHome(trimmed, vars);
  if (envBase) return { kind: 'path-exists', path: envBase };
  const helperBase = parseHomeHelper(trimmed, vars);
  if (helperBase) return { kind: 'path-exists', path: helperBase };
  const literal = parseSingleQuoted(trimmed);
  if (literal !== null) return { kind: 'path-exists', path: literal };
  if (trimmed === 'home') return { kind: 'path-exists', path: '~' };
  if (/^[a-zA-Z][a-zA-Z0-9]*$/.test(trimmed)) return { kind: 'path-exists', path: `$${trimmed}` };
  return unsupported(agentId, `unrecognized existsSync() argument "${trimmed}"`);
}

function translateExpression(expression: string, agentId: string, vars: VariableCollector): DetectionCondition {
  const value = unparenthesize(expression);
  if (value === 'false') return { kind: 'never' };
  const orParts = splitTopLevel(value, '||');
  if (orParts) return { kind: 'any', conditions: orParts.map((part) => translateExpression(part, agentId, vars)) };
  const andParts = splitTopLevel(value, '&&');
  if (andParts) {
    // `!!variable && existsSync(join(variable, ...))` guards an optional path
    // variable; the guard is redundant because an unset variable resolves to
    // null and the path-exists condition simply cannot match.
    const meaningful = andParts.filter((part) => !/^!![a-zA-Z][a-zA-Z0-9]*$/.test(part.trim()));
    if (meaningful.length === 0) return unsupported(agentId, `expression is only variable guards: ${value}`);
    const conditions = meaningful.map((part) => translateExpression(part, agentId, vars));
    return conditions.length === 1 ? conditions[0] : { kind: 'all', conditions };
  }
  const helperCall = value.match(/^(is\w+Installed)\([^)]*\)$/);
  if (helperCall) {
    const helper = INSTALL_HELPERS[helperCall[1]];
    if (helper) return helper;
    return unsupported(agentId, `unknown installed-helper "${value}"`);
  }
  const packageDep = value.match(/^packageJsonHasDependency\(join\([^)]*\),\s*'([^']+)'\)$/);
  if (packageDep) return { kind: 'cwd-package-dep', package: packageDep[1] };
  const exists = value.match(/^existsSync\((.+)\)$/s);
  if (exists) return translateExistsArg(exists[1], agentId, vars);
  return unsupported(agentId, `unrecognized expression "${value}"`);
}

function unwrapArrow(raw: string): { body: string; isBlock: boolean } | null {
  const arrowMatch = raw.trim().match(/^(?:async\s*)?(?:\([^)]*\)|[a-zA-Z_]\w*)\s*=>\s*([\s\S]+)$/);
  if (!arrowMatch) return null;
  const body = arrowMatch[1].trim();
  if (body.startsWith('{')) return { body: balancedBlock(body, 0), isBlock: true };
  return { body, isBlock: false };
}

function translateDetect(raw: string, agentId: string, vars: VariableCollector): DetectionCondition {
  const literal = parseSingleQuoted(raw);
  if (literal !== null) return { kind: 'path-exists', path: `~/${literal}` };
  const arrow = unwrapArrow(raw);
  if (!arrow) return unsupported(agentId, `unrecognized detect field "${raw}"`);
  if (!arrow.isBlock) return translateExpression(arrow.body, agentId, vars);
  // Capture block-local optional env vars (e.g. Zed's APPDATA / FLATPAK_XDG_CONFIG_HOME).
  collectDeclaredEnvVars(arrow.body, vars);
  const returns = [...arrow.body.matchAll(/return\s+([\s\S]*?);/g)].map((match) => match[1].replace(/\s+/g, ' ').trim());
  if (returns.length === 0) return unsupported(agentId, 'detect block has no return statement');
  return translateExpression(returns.join(' && '), agentId, vars);
}

function translateGlobalSkillsDir(raw: string | undefined, agentId: string, vars: VariableCollector): string | null {
  if (!raw) return null;
  const value = raw.trim();
  if (value === 'undefined' || value === '') return null;
  const literal = parseSingleQuoted(value);
  if (literal !== null) return `~/${literal}`;
  const arrow = unwrapArrow(value);
  if (!arrow || arrow.isBlock) return unsupported(agentId, `unrecognized globalSkillsDir "${value}"`);
  const body = arrow.body.trim();
  if (/^getOpenClawGlobalSkillsDir\(\s*home\s*\)$/.test(body)) return '~/.openclaw/skills';
  const joinMatch = body.match(/^join\((.+)\)$/s);
  if (!joinMatch) return unsupported(agentId, `unrecognized globalSkillsDir resolver "${body}"`);
  const resolved = translateJoinPath(joinMatch[1], agentId, vars);
  if (resolved.cwdRelative) return unsupported(agentId, `globalSkillsDir cannot be cwd-relative: "${body}"`);
  return resolved.path;
}

function collectDeclaredEnvVars(source: string, vars: VariableCollector) {
  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    const envOnly = trimmed.match(/^const (\w+) = process\.env\.(\w+)\?\.trim\(\);$/);
    if (envOnly) {
      vars.ensure({ name: envOnly[1], envVar: envOnly[2] });
    }
  }
}

function parseAgentSpecs(agentsTs: string) {
  const source = stripComments(agentsTs);
  const marker = source.indexOf('const AGENT_SPECS');
  if (marker === -1) throw new SkillsManagerError('catalog_extract_unsupported', 'AGENT_SPECS record not found in upstream definitions.ts');
  const assign = source.indexOf('=', marker);
  const openBrace = source.indexOf('{', assign);
  const body = balancedBlock(source, openBrace);
  const members: Array<{ id: string; fields: Map<string, string> }> = [];
  let index = 0;
  while (index < body.length) {
    const head = body.slice(index).match(/^\s*,?\s*(?:'([^']+)'|([a-zA-Z0-9-]+)):\s*\{/);
    if (!head) break;
    const id = head[1] || head[2];
    const memberStart = index + (head[0].length - 1);
    const memberBody = balancedBlock(body, memberStart);
    members.push({ id, fields: parseObjectFields(memberBody) });
    index = memberStart + memberBody.length + 2;
  }
  return members;
}

function parseEnvProbes(detectAgentTs: string): Map<string, DetectionCondition> {
  const mappingBlock = detectAgentTs.match(/const agentNameToType[^=]*=\s*\{([\s\S]*?)\};/);
  if (!mappingBlock) throw new SkillsManagerError('catalog_extract_unsupported', 'agentNameToType mapping not found in upstream detect.ts');
  const nameToType = new Map<string, string>();
  for (const match of mappingBlock[1].matchAll(/(?:'([^']+)'|([a-zA-Z-]+))\s*:\s*'([^']+)'/g)) {
    nameToType.set(match[1] || match[2], match[3]);
  }
  const rulesByName = new Map(DETERMINE_AGENT_RULES.map((rule) => [rule.name, rule]));

  // Upstream refines cursor/cursor-cli hits down to strong signals only
  // (weak CURSOR_TRACE_ID is present in plain Cursor terminals); replicate
  // that by using the cursor-cli rule for the cursor family.
  const refinesCursor = detectAgentTs.includes('hasStrongCursorAgentSignal');
  const probes = new Map<string, DetectionCondition[]>();
  for (const [name, type] of nameToType) {
    let rule = rulesByName.get(name);
    if (!rule) continue;
    if (refinesCursor && (name === 'cursor' || name === 'cursor-cli')) rule = rulesByName.get('cursor-cli');
    if (!rule) continue;
    const existing = probes.get(type) || [];
    const serialized = JSON.stringify(rule.condition);
    if (!existing.some((condition) => JSON.stringify(condition) === serialized)) probes.set(type, [...existing, rule.condition]);
  }
  const merged = new Map<string, DetectionCondition>();
  for (const [type, conditions] of probes) {
    merged.set(type, conditions.length === 1 ? conditions[0] : { kind: 'any', conditions });
  }
  return merged;
}

export function extractCatalogSnapshot(sources: UpstreamSources): CatalogSnapshot {
  const vars = new VariableCollector();
  const envProbes = parseEnvProbes(sources.detectAgentTs);
  const agents: CatalogAgent[] = parseAgentSpecs(sources.agentsTs).map(({ id, fields }) => {
    const label = parseSingleQuoted(fields.get('displayName') ?? '');
    const skillsDir = parseSingleQuoted(fields.get('skillsDir') ?? '');
    if (!label || !skillsDir) unsupported(id, 'displayName or skillsDir missing');
    const globalSkillsDir = translateGlobalSkillsDir(fields.get('globalSkillsDir'), id, vars);
    const detectRaw = fields.get('detect');
    if (!detectRaw) unsupported(id, 'detect not found');
    const installProbe = translateDetect(detectRaw, id, vars);
    return {
      id,
      label,
      skillsDir,
      globalSkillsDir,
      installProbe,
      envProbe: envProbes.get(id) || null,
    };
  });
  return validateCatalogSnapshot({
    version: 1,
    source: {
      repo: 'vercel-labs/skills',
      files: [...UPSTREAM_CATALOG_FILES],
      commit: sources.commit,
      date: sources.date,
      license: 'MIT',
      notice: NOTICE,
    },
    pathVariables: vars.list(),
    agents,
  });
}
