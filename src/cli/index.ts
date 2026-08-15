#!/usr/bin/env node
import { inspectProject, type Finding, type PreflightReport } from '../index.js';

type OutputFormat = 'human' | 'json' | 'github';

function usage(): string {
  return 'Usage: node-ci-preflight [path] [--json | --format github]';
}

function parseArgs(args: string[]): { path: string; format: OutputFormat } {
  let path = '.';
  let format: OutputFormat = 'human';
  let sawPath = false;
  let sawJson = false;
  let sawFormat = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) break;
    if (arg === '--json') {
      if (sawFormat) throw new Error('--json and --format are mutually exclusive.');
      format = 'json';
      sawJson = true;
    } else if (arg === '--format') {
      const value = args[index + 1];
      if (value === undefined || value !== 'github') throw new Error('Invalid --format value. Only github is supported.');
      if (sawJson) throw new Error('--json and --format are mutually exclusive.');
      format = 'github';
      sawFormat = true;
      index += 1;
    } else if (arg.startsWith('-') || sawPath) {
      throw new Error(`Unknown argument: ${arg}`);
    } else {
      path = arg;
      sawPath = true;
    }
  }
  return { path, format };
}

function annotationEscape(value: string): string {
  return value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A').replace(/:/g, '%3A').replace(/,/g, '%2C');
}

function githubAnnotation(finding: Finding): string {
  const evidence = finding.evidence[0];
  const file = evidence?.path ? ` file=${annotationEscape(evidence.path)}` : '';
  return `::${finding.severity}${file}::[${finding.ruleId}] ${annotationEscape(finding.explanation)}`;
}

function renderHuman(report: PreflightReport): string {
  const lines = [
    'Node CI Preflight Report',
    `Root: ${report.root}`,
    `Manager: ${report.manager.name}${report.manager.version ? `@${report.manager.version}` : ''} (${report.manager.source})`,
    `Findings: ${report.findings.length}`
  ];
  for (const finding of report.findings) {
    lines.push('', `[${finding.severity}] ${finding.ruleId}`, finding.explanation, `Remediation: ${finding.remediation}`);
    for (const evidence of finding.evidence) lines.push(`Evidence: ${evidence.path}${evidence.value ? ` = ${evidence.value}` : ''}`);
  }
  return lines.join('\n');
}

async function main(): Promise<number> {
  let parsed: { path: string; format: OutputFormat };
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Invalid arguments'}\n${usage()}\n`);
    return 2;
  }

  try {
    const report = await inspectProject(parsed.path);
    if (parsed.format === 'json') process.stdout.write(`${JSON.stringify(report)}\n`);
    else if (parsed.format === 'github') process.stdout.write(`${report.findings.map(githubAnnotation).join('\n')}${report.findings.length ? '\n' : ''}`);
    else process.stdout.write(`${renderHuman(report)}\n`);
    return report.findings.length === 0 ? 0 : 1;
  } catch (error) {
    process.stderr.write(`Invalid input: ${error instanceof Error ? error.message : 'unknown error'}\n`);
    return 2;
  }
}

void main().then((code) => {
  process.exitCode = code;
});
