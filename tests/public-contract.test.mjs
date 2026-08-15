import assert from 'node:assert/strict';
import test from 'node:test';
import { materializeFixture } from './helpers/fixture.mjs';

const api = await import('../dist/index.js');

test('exposes stable public contract constants and deterministic finding ordering', () => {
  assert.deepEqual(api.EXIT_CODES, {
    success: 0,
    findings: 1,
    invalidInput: 2
  });
  assert.deepEqual(api.RULE_IDS, [
    'lockfile-conflict',
    'node-version-mismatch',
    'package-manager-lockfile-mismatch',
    'unsafe-symlink',
    'workflow-install-manager-mismatch'
  ]);

  const input = [
    {
      ruleId: 'node-version-mismatch',
      severity: 'warning',
      evidence: [{ path: '.nvmrc', value: '18' }],
      explanation: 'Node.js versions differ.',
      remediation: 'Align Node.js versions.'
    },
    {
      ruleId: 'lockfile-conflict',
      severity: 'error',
      evidence: [{ path: 'yarn.lock' }],
      explanation: 'Lockfiles conflict.',
      remediation: 'Keep one lockfile.'
    }
  ];

  const ordered = api.orderFindings(input);
  assert.notStrictEqual(ordered, input);
  assert.deepEqual(ordered.map((finding) => finding.ruleId), [
    'lockfile-conflict',
    'node-version-mismatch'
  ]);
  assert.deepEqual(input.map((finding) => finding.ruleId), [
    'node-version-mismatch',
    'lockfile-conflict'
  ]);
});

test('checked-in fixtures cover valid and malformed package metadata', async () => {
  const validRoot = await materializeFixture('valid-npm');
  const validReport = await api.inspectProject(validRoot);
  assert.deepEqual(validReport.manager, {
    name: 'npm',
    source: 'packageManager',
    version: '10.0.0'
  });
  assert.deepEqual(validReport.findings, []);

  const malformedRoot = await materializeFixture('malformed-package-json');
  await assert.rejects(api.inspectProject(malformedRoot), /Invalid package\.json/);
});
