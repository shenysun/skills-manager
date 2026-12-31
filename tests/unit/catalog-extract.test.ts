import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractCatalogSnapshot } from '../../src/core/catalog/extract.js';
import { validateCatalogSnapshot } from '../../src/core/catalog/validate-snapshot.js';
import { SkillsManagerError } from '../../src/shared/errors.js';

function upstream(name: string) {
  return readFileSync(path.join(import.meta.dirname, '..', 'fixtures', 'upstream', name), 'utf8');
}

function extract(overrides: Partial<Parameters<typeof extractCatalogSnapshot>[0]> = {}) {
  return extractCatalogSnapshot({
    agentsTs: upstream('definitions.ts'),
    detectAgentTs: upstream('detect.ts'),
    commit: '2a0efa6c45000000000000000000000000000000',
    date: '2026-12-22T06:28:45Z',
    ...overrides,
  });
}

describe('extractCatalogSnapshot', () => {
  it('extracts every upstream agent and the result validates as a snapshot', () => {
    const snapshot = extract();
    expect(snapshot.agents.length).toBeGreaterThanOrEqual(70);
    expect(() => validateCatalogSnapshot(snapshot)).not.toThrow();
  });

  it('stamps the snapshot with the upstream commit, date, new file paths, and MIT attribution', () => {
    const snapshot = extract();
    expect(snapshot.source.commit).toBe('2a0efa6c45000000000000000000000000000000');
    expect(snapshot.source.date).toBe('2026-12-22T06:28:45Z');
    expect(snapshot.source.files).toEqual(['src/agents/definitions.ts', 'src/agents/detect.ts']);
    expect(snapshot.source.license).toBe('MIT');
    expect(snapshot.source.notice).toMatch(/Vercel, Inc\./);
  });

  it('extracts string-shorthand home-relative agents', () => {
    const aiderDesk = extract().agents.find((agent) => agent.id === 'aider-desk');
    expect(aiderDesk).toMatchObject({
      label: 'AiderDesk',
      skillsDir: '.aider-desk/skills',
      globalSkillsDir: '~/.aider-desk/skills',
      installProbe: { kind: 'path-exists', path: '~/.aider-desk' },
    });
  });

  it('extracts configHome-based agents and registers configHome path variable', () => {
    const snapshot = extract();
    expect(snapshot.pathVariables).toContainEqual({ name: 'configHome', envVar: 'XDG_CONFIG_HOME', default: '~/.config' });
    expect(snapshot.agents.find((agent) => agent.id === 'amp')).toMatchObject({
      globalSkillsDir: '~/.agents/skills',
      installProbe: { kind: 'path-exists', path: '$configHome/amp' },
    });
    expect(snapshot.agents.find((agent) => agent.id === 'universal')).toMatchObject({
      globalSkillsDir: '$configHome/agents/skills',
      installProbe: { kind: 'never' },
    });
  });

  it('extracts envHome() and dedicated home helpers (CLAUDE_CONFIG_DIR, CODEX_HOME, HERMES_HOME)', () => {
    const snapshot = extract();
    expect(snapshot.pathVariables).toContainEqual({ name: 'claudeConfigDir', envVar: 'CLAUDE_CONFIG_DIR', default: '~/.claude' });
    expect(snapshot.pathVariables).toContainEqual({ name: 'codexHome', envVar: 'CODEX_HOME', default: '~/.codex' });
    expect(snapshot.pathVariables).toContainEqual({ name: 'hermesHome', envVar: 'HERMES_HOME', default: '~/.hermes' });
    expect(snapshot.agents.find((agent) => agent.id === 'claude-code')).toMatchObject({
      globalSkillsDir: '$claudeConfigDir/skills',
      installProbe: { kind: 'path-exists', path: '$claudeConfigDir' },
    });
    expect(snapshot.agents.find((agent) => agent.id === 'codex')).toMatchObject({
      globalSkillsDir: '~/.agents/skills',
      installProbe: { kind: 'any', conditions: [{ kind: 'path-exists', path: '$codexHome' }, { kind: 'path-exists', path: '/etc/codex' }] },
    });
    expect(snapshot.agents.find((agent) => agent.id === 'hermes-agent')).toMatchObject({
      globalSkillsDir: '$hermesHome/skills',
      installProbe: { kind: 'path-exists', path: '$hermesHome' },
    });
  });

  it('extracts Antigravity global path, AstrBot helper, and OpenClaw state-dir fallback', () => {
    const snapshot = extract();
    expect(snapshot.agents.find((agent) => agent.id === 'antigravity')).toMatchObject({
      globalSkillsDir: '~/.gemini/config/skills',
    });
    expect(snapshot.agents.find((agent) => agent.id === 'astrbot')?.installProbe).toEqual({
      kind: 'any',
      conditions: [
        { kind: 'env-set', variable: 'ASTRBOT_ROOT' },
        { kind: 'path-exists', path: '~/.astrbot' },
        { kind: 'cwd-path-exists', path: 'astrbot' },
        { kind: 'cwd-path-exists', path: 'data/plugins' },
      ],
    });
    expect(snapshot.agents.find((agent) => agent.id === 'openclaw')?.installProbe).toEqual({
      kind: 'any',
      conditions: [
        { kind: 'path-exists', path: '$openclawStateDir' },
        { kind: 'path-exists', path: '~/.openclaw' },
        { kind: 'path-exists', path: '~/.clawdbot' },
        { kind: 'path-exists', path: '~/.moltbot' },
      ],
    });
  });

  it('extracts the project-only agents with null global dir and cwd probes', () => {
    const snapshot = extract();
    expect(snapshot.agents.find((agent) => agent.id === 'eve')).toMatchObject({
      globalSkillsDir: null,
      installProbe: { kind: 'all', conditions: [{ kind: 'cwd-path-exists', path: 'agent' }, { kind: 'cwd-package-dep', package: 'eve' }] },
    });
    expect(snapshot.agents.find((agent) => agent.id === 'promptscript')?.globalSkillsDir).toBeNull();
    expect(snapshot.agents.find((agent) => agent.id === 'replit')?.globalSkillsDir).toBeNull();
  });

  it('extracts zed with its block-local optional-variable fallback probes', () => {
    const zed = extract().agents.find((agent) => agent.id === 'zed');
    expect(zed?.installProbe).toEqual({
      kind: 'any',
      conditions: [
        { kind: 'path-exists', path: '$configHome/zed' },
        { kind: 'path-exists', path: '$zedAppDataHome/Zed' },
        { kind: 'path-exists', path: '$zedFlatpakConfigHome/zed' },
      ],
    });
  });

  it('derives env probes from src/agents/detect.ts with the cursor strong-signal refinement', () => {
    const snapshot = extract();
    expect(snapshot.agents.find((agent) => agent.id === 'claude-code')?.envProbe).toEqual({
      kind: 'any',
      conditions: [
        { kind: 'any', conditions: [{ kind: 'env-set', variable: 'CLAUDECODE' }, { kind: 'env-set', variable: 'CLAUDE_CODE' }] },
        { kind: 'all', conditions: [{ kind: 'env-set', variable: 'CLAUDE_CODE_IS_COWORK' }, { kind: 'any', conditions: [{ kind: 'env-set', variable: 'CLAUDECODE' }, { kind: 'env-set', variable: 'CLAUDE_CODE' }] }] },
      ],
    });
    // cursor: weak TRACE_ID signal is refined away upstream; keep only strong signals.
    expect(snapshot.agents.find((agent) => agent.id === 'cursor')?.envProbe).toEqual({
      kind: 'any',
      conditions: [{ kind: 'env-set', variable: 'CURSOR_AGENT' }, { kind: 'env-value', variable: 'CURSOR_EXTENSION_HOST_ROLE', equals: 'agent-exec' }],
    });
    expect(snapshot.agents.find((agent) => agent.id === 'codex')?.envProbe).toEqual({
      kind: 'any',
      conditions: [{ kind: 'env-set', variable: 'CODEX_SANDBOX' }, { kind: 'env-set', variable: 'CODEX_CI' }, { kind: 'env-set', variable: 'CODEX_THREAD_ID' }],
    });
    expect(snapshot.agents.find((agent) => agent.id === 'warp')?.envProbe).toBeNull();
  });

  it('keeps the shared ~/.agents/skills family intact', () => {
    const family = extract().agents.filter((agent) => agent.globalSkillsDir === '~/.agents/skills');
    expect(family.map((agent) => agent.id)).toEqual(expect.arrayContaining(['amp', 'cline', 'codex', 'cursor', 'gemini-cli', 'warp', 'zed']));
  });

  it('fails loudly on an upstream detect shape it cannot translate', () => {
    const mangled = upstream('definitions.ts').replace(
      "detect: '.aider-desk',",
      'detect: () => new FancyDetector().isPresent(),',
    );
    expect(() => extract({ agentsTs: mangled })).toThrowError(SkillsManagerError);
    expect(() => extract({ agentsTs: mangled })).toThrow(/aider-desk/);
  });
});
