import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, mkdtemp, mkdir, writeFile, symlink } from 'node:fs/promises';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { inspectProject } = await import('../dist/index.js');
const execFile = promisify(execFileCallback);

async function fixture(files) {
  const root = await mkdtemp(join(tmpdir(), 'node-ci-preflight-'));
  await Promise.all(Object.entries(files).map(async ([name, content]) => {
    const path = join(root, name);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, content, 'utf8');
  }));
  return root;
}

test('detects npm from a package-lock when packageManager is absent', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'fixture' }),
    'package-lock.json': '{}'
  });

  const report = await inspectProject(root);

  assert.equal(report.manager.name, 'npm');
  assert.equal(report.manager.source, 'lockfile');
  assert.deepEqual(report.findings, []);
});

test('reports conflicting lockfiles in stable manager order', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'fixture' }),
    'package-lock.json': '{}',
    'pnpm-lock.yaml': 'lockfileVersion: 9\n'
  });

  const report = await inspectProject(root);

  assert.equal(report.manager.name, 'npm');
  assert.deepEqual(report.findings.map((finding) => finding.ruleId), ['lockfile-conflict']);
  assert.equal(report.findings[0].severity, 'error');
  assert.deepEqual(report.findings[0].evidence.map((item) => item.path), [
    'package-lock.json',
    'pnpm-lock.yaml'
  ]);
});

test('reports a packageManager and lockfile mismatch', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'fixture', packageManager: 'pnpm@9.0.0' }),
    'package-lock.json': '{}'
  });

  const report = await inspectProject(root);

  assert.equal(report.manager.name, 'pnpm');
  assert.equal(report.manager.version, '9.0.0');
  assert.deepEqual(report.findings.map((finding) => finding.ruleId), ['package-manager-lockfile-mismatch']);
});

test('inherits pnpm workspace manager from an ancestor root', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'workspace-root' }),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    'packages/app/package.json': JSON.stringify({ name: 'app' })
  });

  const report = await inspectProject(join(root, 'packages', 'app'));

  assert.equal(report.manager.name, 'pnpm');
  assert.equal(report.manager.source, 'workspace');
  assert.equal(report.workspaceRoot, root);
});

test('uses the pnpm workspace context over conflicting child package metadata and lockfiles', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'workspace-root', packageManager: 'pnpm@9.0.0' }),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    'packages/app/package.json': JSON.stringify({ name: 'app', packageManager: 'npm@10.0.0' }),
    'packages/app/package-lock.json': '{}'
  });

  const report = await inspectProject(join(root, 'packages', 'app'));

  assert.equal(report.manager.name, 'pnpm');
  assert.equal(report.manager.source, 'workspace');
  assert.equal(report.workspaceRoot, root);
  assert.deepEqual(report.findings.map((finding) => finding.ruleId), ['package-manager-lockfile-mismatch']);
  assert.deepEqual(report.findings[0].evidence, [
    { path: 'pnpm-workspace.yaml', value: 'pnpm' },
    { path: 'packages/app/package.json', value: 'npm@10.0.0' },
    { path: 'packages/app/package-lock.json', value: 'npm' }
  ]);
});

test('reports a root packageManager that conflicts with pnpm workspace semantics deterministically', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'workspace-root', packageManager: 'npm@10.0.0' }),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
    'packages/app/package.json': JSON.stringify({ name: 'app' })
  });

  const first = await inspectProject(join(root, 'packages', 'app'));
  const second = await inspectProject(join(root, 'packages', 'app'));

  assert.equal(first.manager.name, 'pnpm');
  assert.equal(first.manager.source, 'workspace');
  assert.deepEqual(first.findings.map((finding) => finding.ruleId), ['package-manager-lockfile-mismatch']);
  assert.deepEqual(first.findings[0].evidence, [
    { path: 'package.json', value: 'npm@10.0.0' },
    { path: 'pnpm-workspace.yaml', value: 'pnpm' }
  ]);
  assert.deepEqual(first, second);
});

test('recognizes a root pnpm workspace without a lockfile', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'workspace-root' }),
    'pnpm-workspace.yaml': 'packages:\n  - packages/*\n'
  });

  const report = await inspectProject(root);

  assert.equal(report.manager.name, 'pnpm');
  assert.equal(report.manager.source, 'workspace');
  assert.equal(report.workspaceRoot, root);
});

test('inherits package-manager and lockfile contexts from an ancestor project', async () => {
  const cases = [
    [{ packageManager: 'yarn@4.5.0' }, {}, 'yarn', 'packageManager'],
    [{}, { 'package-lock.json': '{}' }, 'npm', 'lockfile']
  ];
  for (const [packageMetadata, files, expectedManager, expectedSource] of cases) {
    const root = await fixture({
      'package.json': JSON.stringify({ name: 'workspace-root', ...packageMetadata }),
      'packages/app/package.json': JSON.stringify({ name: 'app' }),
      ...files
    });

    const report = await inspectProject(join(root, 'packages', 'app'));

    assert.equal(report.manager.name, expectedManager);
    assert.equal(report.manager.source, expectedSource);
  }
});

test('reports inconsistent Node version declarations without exposing unrelated package values', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({
      name: 'fixture',
      engines: { node: '>=20' },
      volta: { node: '22.0.0', npm: '10.0.0' },
      privateConfig: 'do-not-report'
    }),
    '.nvmrc': '18.20.0\n',
    '.node-version': '20.11.1\n'
  });

  const report = await inspectProject(root);

  assert.deepEqual(report.findings.map((finding) => finding.ruleId), ['node-version-mismatch']);
  assert.deepEqual(report.findings[0].evidence, [
    { path: 'package.json#engines.node', value: '>=20' },
    { path: '.nvmrc', value: '18.20.0' },
    { path: '.node-version', value: '20.11.1' },
    { path: 'package.json#volta.node', value: '22.0.0' }
  ]);
});

test('CLI emits one deterministic JSON document with a pass exit code', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'fixture', packageManager: 'npm@10.0.0' }),
    'package-lock.json': '{}'
  });

  const result = await execFile(process.execPath, ['dist/cli/index.js', root, '--json'], {
    cwd: process.cwd(),
    encoding: 'utf8'
  });

  const report = JSON.parse(result.stdout);
  assert.equal(report.manager.name, 'npm');
  assert.deepEqual(report.findings, []);
  assert.equal(result.stderr, '');
});

test('rejects malformed package metadata and does not follow symlinked lockfiles', async () => {
  const malformed = await fixture({ 'package.json': '{not json' });
  await assert.rejects(inspectProject(malformed), /Invalid package\.json/);

  const root = await fixture({ 'package.json': JSON.stringify({ name: 'fixture' }), 'target-lock': '{}' });
  await symlink(join(root, 'target-lock'), join(root, 'package-lock.json'));
  const report = await inspectProject(root);

  assert.equal(report.manager.name, 'unknown');
  assert.deepEqual(report.findings.map((finding) => finding.ruleId), ['unsafe-symlink']);
});

test('rejects invalid packageManager declarations as invalid input', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'fixture', packageManager: 'pip@24.0.0' })
  });

  await assert.rejects(inspectProject(root), /Invalid packageManager/);
  await assert.rejects(
    execFile(process.execPath, ['dist/cli/index.js', root, '--json'], { cwd: process.cwd(), encoding: 'utf8' }),
    (error) => error.code === 2 && /Invalid packageManager/.test(error.stderr)
  );
});

test('conservatively flags a GitHub Actions install command for another manager', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'fixture', packageManager: 'pnpm@9.0.0' }),
    'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    '.github/workflows/ci.yml': 'jobs:\n  test:\n    steps:\n      - run: npm ci\n'
  });

  const report = await inspectProject(root);

  assert.deepEqual(report.findings.map((finding) => finding.ruleId), ['workflow-install-manager-mismatch']);
  assert.deepEqual(report.findings[0].evidence, [{ path: '.github/workflows/ci.yml', value: 'npm ci' }]);
});

test('ignores install-command text in workflow comments and non-run strings', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'fixture', packageManager: 'pnpm@9.0.0' }),
    'pnpm-lock.yaml': 'lockfileVersion: 9\n',
    '.github/workflows/ci.yml': [
      '# npm ci',
      'name: "npm install"',
      'jobs:',
      '  test:',
      '    steps:',
      '      - name: "run yarn install"',
      '      - run: echo "npm ci"',
      '      - run: pnpm install'
    ].join('\n')
  });

  const report = await inspectProject(root);

  assert.deepEqual(report.findings, []);
});

test('detects npm, pnpm, Yarn, and Bun lockfile conventions deterministically', async () => {
  const cases = [
    ['package-lock.json', 'npm'],
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lock', 'bun']
  ];
  for (const [lockfile, expected] of cases) {
    const root = await fixture({ 'package.json': JSON.stringify({ name: 'fixture' }), [lockfile]: 'lock' });
    const first = await inspectProject(root);
    const second = await inspectProject(root);
    assert.equal(first.manager.name, expected);
    assert.deepEqual(first, second);
  }
});

test('rejects missing target directories as invalid input', async () => {
  const root = await fixture({ 'package.json': JSON.stringify({ name: 'fixture' }) });
  await assert.rejects(inspectProject(join(root, 'missing')), /Invalid input/);
});

test('rejects unsafe package-manager declarations without exposing their values', async () => {
  for (const packageManager of ['npm@https://user:password@example.test', 'pnpm@user:password', 'yarn@4.0.0\nsecret']) {
    const root = await fixture({ 'package.json': JSON.stringify({ name: 'fixture', packageManager }) });
    await assert.rejects(inspectProject(root), /Invalid packageManager declaration/);
  }
});

test('rejects unsafe Node version-file values without exposing their values', async () => {
  for (const [file, value] of [['.nvmrc', 'https://user:password@example.test'], ['.node-version', 'token=do-not-report\u0000']]) {
    const root = await fixture({
      'package.json': JSON.stringify({ name: 'fixture', engines: { node: '>=20' } }),
      [file]: `${value}\n`
    });
    await assert.rejects(inspectProject(root), new RegExp(`Invalid ${file.replace('.', '\\.')}`));
  }
});

test('rejects unsafe package Node version metadata without exposing its values', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'fixture', engines: { node: 'token=do-not-report123' } })
  });

  await assert.rejects(inspectProject(root), /Invalid package\.json#engines\.node/);
});

test('rejects present but malformed engines and Volta metadata without exposing values', async () => {
  const cases = [
    { engines: 'do-not-report' },
    { engines: { node: 22 } },
    { volta: [] },
    { volta: { node: null } }
  ];
  for (const metadata of cases) {
    const root = await fixture({ 'package.json': JSON.stringify({ name: 'fixture', ...metadata }) });
    await assert.rejects(inspectProject(root), /Invalid package\.json#(?:engines|volta)/);
  }

  const root = await fixture({ 'package.json': JSON.stringify({ name: 'fixture', engines: { node: 22 } }) });
  await assert.rejects(
    execFile(process.execPath, ['dist/cli/index.js', root, '--json'], { cwd: process.cwd(), encoding: 'utf8' }),
    (error) => error.code === 2 && /Invalid package\.json#engines/.test(error.stderr) && !error.stderr.includes('22')
  );
});

test('rejects inaccessible metadata instead of treating it as missing', async () => {
  const root = await fixture({ 'package.json': JSON.stringify({ name: 'fixture' }) });
  await chmod(root, 0o000);
  try {
    await assert.rejects(
      execFile(process.execPath, ['dist/cli/index.js', root, '--json'], { cwd: process.cwd(), encoding: 'utf8' }),
      (error) => error.code === 2 && /Cannot inspect filesystem metadata/.test(error.stderr)
    );
  } finally {
    await chmod(root, 0o700);
  }
});

test('does not follow a symlinked GitHub workflows directory', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'fixture', packageManager: 'pnpm@9.0.0' })
  });
  const outside = await fixture({ 'ci.yml': 'jobs:\n  test:\n    steps:\n      - run: npm ci\n' });
  await mkdir(join(root, '.github'), { recursive: true });
  await symlink(outside, join(root, '.github', 'workflows'));

  const report = await inspectProject(root);

  assert.deepEqual(report.findings.map((finding) => finding.ruleId), ['unsafe-symlink']);
  assert.deepEqual(report.findings[0].evidence, [{ path: '.github/workflows' }]);
});

test('propagates unreadable workflow directories as invalid input', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'fixture', packageManager: 'pnpm@9.0.0' }),
    '.github/workflows/ci.yml': 'jobs: {}\n'
  });
  const workflows = join(root, '.github', 'workflows');
  await chmod(workflows, 0o000);
  try {
    await assert.rejects(inspectProject(root), /Cannot inspect workflow directory/);
  } finally {
    await chmod(workflows, 0o700);
  }
});

test('orders workflow evidence by code point rather than locale', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'fixture', packageManager: 'pnpm@9.0.0' }),
    '.github/workflows/z.yml': 'jobs:\n  test:\n    steps:\n      - run: npm ci\n',
    '.github/workflows/ä.yml': 'jobs:\n  test:\n    steps:\n      - run: yarn install\n'
  });

  const report = await inspectProject(root);

  assert.deepEqual(report.findings[0].evidence.map((item) => item.path), [
    '.github/workflows/z.yml',
    '.github/workflows/ä.yml'
  ]);
});

test('recognizes only command-boundary-safe common install aliases', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'fixture', packageManager: 'pnpm@9.0.0' }),
    '.github/workflows/ci.yml': [
      'jobs:',
      '  test:',
      '    steps:',
      '      - run: npm i && yarn && bun i',
      '      - run: npm install-ci',
      '      - run: pnpm i'
    ].join('\n')
  });

  const report = await inspectProject(root);

  assert.deepEqual(report.findings[0].evidence, [
    { path: '.github/workflows/ci.yml', value: 'npm i' },
    { path: '.github/workflows/ci.yml', value: 'yarn' },
    { path: '.github/workflows/ci.yml', value: 'bun i' }
  ]);
});

test('inherits manager consistency findings from an ancestor project', async () => {
  const root = await fixture({
    'package.json': JSON.stringify({ name: 'workspace-root', packageManager: 'pnpm@9.0.0' }),
    'package-lock.json': '{}',
    'packages/app/package.json': JSON.stringify({ name: 'app' })
  });

  const report = await inspectProject(join(root, 'packages', 'app'));

  assert.equal(report.manager.name, 'pnpm');
  assert.deepEqual(report.findings.map((finding) => finding.ruleId), ['package-manager-lockfile-mismatch']);
});

test('rejects mutually exclusive JSON and GitHub output options', async () => {
  const root = await fixture({ 'package.json': JSON.stringify({ name: 'fixture' }) });
  await assert.rejects(
    execFile(process.execPath, ['dist/cli/index.js', root, '--json', '--format', 'github'], { cwd: process.cwd(), encoding: 'utf8' }),
    (error) => error.code === 2 && /mutually exclusive/.test(error.stderr)
  );
});
