import { describe, expect, it } from 'vitest';
import { SPAWN_FIELDS, spawnKind } from './spawnfields.js';

describe('SPAWN_FIELDS harness and kind', () => {
  it('accepts supported harnesses and rejects anything else', () => {
    expect(SPAWN_FIELDS.harness.parse('pi')).toBe('pi');
    expect(SPAWN_FIELDS.harness.parse('codex')).toBe('codex');
    expect(SPAWN_FIELDS.harness.parse('claude')).toBe('claude');
    expect(SPAWN_FIELDS.harness.safeParse('bogus').success).toBe(false);
    expect(SPAWN_FIELDS.harness.safeParse(undefined).success).toBe(true);
  });

  it('accepts the agent kind alongside the legacy claude and terminal kinds', () => {
    expect(SPAWN_FIELDS.kind.parse('agent')).toBe('agent');
    expect(SPAWN_FIELDS.kind.parse('claude')).toBe('claude');
    expect(SPAWN_FIELDS.kind.parse('terminal')).toBe('terminal');
    expect(SPAWN_FIELDS.kind.safeParse('bogus').success).toBe(false);
  });
});

describe('spawnKind', () => {
  it('infers agent when --harness pi has no --kind', () => {
    expect(spawnKind(undefined, 'pi')).toBe('agent');
  });

  it('leaves an explicit kind untouched and defaults nothing without a pi harness', () => {
    expect(spawnKind('claude', 'pi')).toBe('claude');
    expect(spawnKind('terminal', 'pi')).toBe('terminal');
    expect(spawnKind(undefined, undefined)).toBeUndefined();
    expect(spawnKind(undefined, 'claude')).toBeUndefined();
  });
});

describe('profile validation shared by CLI, MCP and WebSocket', () => {
  it('accepts exactly the five task profiles and leaves coordination roles separate', () => {
    for (const profile of ['orchestrator', 'implementation', 'explorer', 'mechanical', 'reviewer']) expect(SPAWN_FIELDS.profile.parse(profile)).toBe(profile);
    expect(SPAWN_FIELDS.profile.parse(undefined)).toBeUndefined();
    for (const profile of ['worker', 'none', 'researcher', 'bogus']) expect(SPAWN_FIELDS.profile.safeParse(profile).success).toBe(false);
    expect(SPAWN_FIELDS.role.safeParse('implementation').success).toBe(false);
  });
});

describe('spawn effort vocabulary', () => {
  it('accepts all generic effort values before harness-specific validation', () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) expect(SPAWN_FIELDS.effort.parse(effort)).toBe(effort);
    expect(SPAWN_FIELDS.effort.parse(undefined)).toBeUndefined();
    for (const effort of ['', 'extreme', 'HIGH', null, 1]) expect(SPAWN_FIELDS.effort.safeParse(effort).success).toBe(false);
  });
});

describe('spawn item', () => {
  it('accepts an Agora item key and rejects one that could read as a flag or carries whitespace', () => {
    expect(SPAWN_FIELDS.item.parse('SymmakOS/agora#424')).toBe('SymmakOS/agora#424');
    for (const bad of ['-x', '--', 'a b', 'a\nb', '', 'x'.repeat(129)]) expect(SPAWN_FIELDS.item.safeParse(bad).success).toBe(false);
  });
});
