#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { parseSpec } from './core/openapi-diff.js';
import { runReplay } from './core/replay-engine.js';
import { getPresetById, DEMO_PRESETS } from './demos/presets.js';
import type { AnalysisReport, ReplayFixture } from './core/types.js';

const USAGE = `ReplayGuard — proof-based API compatibility engine

Usage:
  replayguard demo <preset-id> [--json] [--out-test <path>]
  replayguard check --old <path> --new <path> --fixtures <path> [--json] [--out-test <path>]

Presets:
${DEMO_PRESETS.map((preset) => `  ${preset.id.padEnd(22)} ${preset.tagline}`).join('\n')}

Options:
  --json               Print the machine-readable report
  --out-test <path>    Write the generated Vitest suite to <path>
  -h, --help           Show this help

Exit codes:
  0  replay is compatible
  1  at least one fixture is broken or targets a removed endpoint
  2  invalid invocation or unreadable input
`;

interface ParsedArguments {
  positionals: string[];
  options: Record<string, string | true>;
}

class UsageError extends Error {}

function parseArguments(argv: string[]): ParsedArguments {
  const positionals: string[] = [];
  const options: Record<string, string | true> = {};
  const booleanFlags = new Set(['json', 'help']);

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];

    if (argument === '-h') {
      options.help = true;
      continue;
    }

    if (!argument.startsWith('--')) {
      positionals.push(argument);
      continue;
    }

    const equals = argument.indexOf('=');
    const name = equals >= 0 ? argument.slice(2, equals) : argument.slice(2);

    if (booleanFlags.has(name)) {
      options[name] = true;
      continue;
    }

    const value = equals >= 0 ? argument.slice(equals + 1) : argv[++index];
    if (value === undefined || value.length === 0) {
      throw new UsageError(`Option --${name} requires a value.`);
    }
    options[name] = value;
  }

  return { positionals, options };
}

function readText(path: string, label: string): string {
  try {
    return readFileSync(resolve(path), 'utf8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new UsageError(`Could not read ${label} at ${path}: ${message}`);
  }
}

function readFixtures(path: string): ReplayFixture[] {
  const raw = readText(path, 'fixtures');
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new UsageError(`Fixtures at ${path} are not valid JSON: ${message}`);
  }

  const list =
    Array.isArray(parsed)
      ? parsed
      : parsed !== null && typeof parsed === 'object' && Array.isArray((parsed as { fixtures?: unknown }).fixtures)
        ? (parsed as { fixtures: unknown[] }).fixtures
        : undefined;

  if (!list) {
    throw new UsageError('Fixtures must be a JSON array or an object with a "fixtures" array.');
  }

  return list.map((entry, index) => {
    if (entry === null || typeof entry !== 'object') {
      throw new UsageError(`Fixture at index ${index} is not an object.`);
    }
    const record = entry as Record<string, unknown>;
    const { id, label, operation, direction, statusCode, payload } = record;

    if (typeof id !== 'string' || typeof operation !== 'string') {
      throw new UsageError(`Fixture at index ${index} requires string "id" and "operation".`);
    }
    if (direction !== 'request' && direction !== 'response') {
      throw new UsageError(`Fixture "${id}" requires direction "request" or "response".`);
    }
    if (statusCode !== undefined && typeof statusCode !== 'number') {
      throw new UsageError(`Fixture "${id}" has a non-numeric statusCode.`);
    }

    return {
      id,
      label: typeof label === 'string' ? label : id,
      operation,
      direction,
      statusCode,
      payload,
    };
  });
}

function writeGeneratedSuite(report: AnalysisReport, path: string): void {
  const target = resolve(path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, report.vitestCode, 'utf8');
  process.stdout.write(`Wrote Vitest suite to ${target}\n`);
}

function formatReport(report: AnalysisReport, heading: string): string {
  const { total, broken, passed, alreadyInvalid, endpointRemoved } = report.replay;
  const breaking = report.changes.filter((change) => change.severity === 'breaking');
  const warnings = report.changes.filter((change) => change.severity === 'warning').length;
  const infos = report.changes.filter((change) => change.severity === 'info').length;

  const lines = [
    heading,
    `Fixtures: ${total} total | ${broken} broken | ${passed} passed | ${alreadyInvalid} already invalid | ${endpointRemoved} removed`,
    `Contract changes: ${report.changes.length} (${breaking.length} breaking, ${warnings} warning, ${infos} info)`,
    `SHA-256: ${report.sha256}`,
  ];

  if (report.changes.length > 0) {
    lines.push('', 'Changes:');
    for (const change of report.changes) {
      lines.push(
        `  [${change.severity}] ${change.direction} ${change.jsonPath} — ${change.summary}`,
      );
    }
  }

  const failing = report.replay.results.filter(
    (result) => result.status === 'broken' || result.status === 'endpoint_removed',
  );
  if (failing.length > 0) {
    lines.push('', 'Failing fixtures:');
    for (const result of failing) {
      if (result.status === 'endpoint_removed') {
        lines.push(`  - ${result.fixtureId} · ${result.label} — endpoint removed (${result.operation})`);
        continue;
      }
      const detail = result.failures
        .slice(0, 3)
        .map((failure) => `${failure.jsonPath} ${failure.keyword}: ${failure.message}`)
        .join('; ');
      lines.push(`  - ${result.fixtureId} · ${result.label} — ${detail}`);
    }
  }

  lines.push(
    '',
    broken + endpointRemoved > 0
      ? 'Result: INCOMPATIBLE — fix the failing fixtures before switching traffic.'
      : 'Result: COMPATIBLE — every captured fixture still validates.',
  );

  return `${lines.join('\n')}\n`;
}

function runDemo(rest: string[], options: Record<string, string | true>): number {
  const presetId = rest[0];
  if (!presetId) {
    throw new UsageError('demo requires a preset id. Run "replayguard --help" to list presets.');
  }

  const preset = getPresetById(presetId);
  if (!preset) {
    throw new UsageError(
      `Unknown preset "${presetId}". Available: ${DEMO_PRESETS.map((entry) => entry.id).join(', ')}.`,
    );
  }

  const report = runReplay(
    parseSpec(preset.oldSpecYaml),
    parseSpec(preset.newSpecYaml),
    preset.fixtures,
  );

  if (options.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          preset: {
            id: preset.id,
            title: preset.title,
            tagline: preset.tagline,
            category: preset.category,
          },
          report,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    process.stdout.write(formatReport(report, `ReplayGuard demo — ${preset.title}`));
  }

  if (typeof options['out-test'] === 'string') {
    writeGeneratedSuite(report, options['out-test']);
  }

  return report.replay.broken > 0 || report.replay.endpointRemoved > 0 ? 1 : 0;
}

function runCheck(options: Record<string, string | true>): number {
  const oldPath = requireOption(options, 'old');
  const newPath = requireOption(options, 'new');
  const fixturesPath = requireOption(options, 'fixtures');

  const oldSpec = parseSpec(readText(oldPath, 'old spec'));
  const newSpec = parseSpec(readText(newPath, 'new spec'));
  const fixtures = readFixtures(fixturesPath);

  const report = runReplay(oldSpec, newSpec, fixtures);

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatReport(report, 'ReplayGuard check'));
  }

  if (typeof options['out-test'] === 'string') {
    writeGeneratedSuite(report, options['out-test']);
  }

  return report.replay.broken > 0 || report.replay.endpointRemoved > 0 ? 1 : 0;
}

function requireOption(options: Record<string, string | true>, name: string): string {
  const value = options[name];
  if (typeof value !== 'string') {
    throw new UsageError(`Missing required option --${name} <path>.`);
  }
  return value;
}

function main(argv: string[]): number {
  let parsed: ParsedArguments;

  try {
    parsed = parseArguments(argv);
  } catch (error) {
    process.stderr.write(`ReplayGuard: ${messageOf(error)}\n\n${USAGE}`);
    return 2;
  }

  const { positionals, options } = parsed;
  const [command, ...rest] = positionals;

  if (options.help || command === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }

  if (!command) {
    process.stderr.write(USAGE);
    return 2;
  }

  try {
    switch (command) {
      case 'demo':
        return runDemo(rest, options);
      case 'check':
        return runCheck(options);
      default:
        throw new UsageError(`Unknown command "${command}".`);
    }
  } catch (error) {
    process.stderr.write(`ReplayGuard: ${messageOf(error)}\n`);
    return 2;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

process.exit(main(process.argv.slice(2)));
