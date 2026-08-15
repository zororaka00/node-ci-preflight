import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, resolve, dirname, relative } from 'node:path';

export type PackageManagerName = 'npm' | 'pnpm' | 'yarn' | 'bun' | 'unknown';
export type ManagerSource = 'packageManager' | 'lockfile' | 'workspace' | 'none';

export interface Finding {
  ruleId: string;
  severity: 'error' | 'warning' | 'info';
  evidence: ReadonlyArray<{ path: string; value?: string }>;
  explanation: string;
  remediation: string;
}

export interface PreflightReport {
  root: string;
  workspaceRoot?: string;
  manager: { name: PackageManagerName; source: ManagerSource; version?: string };
  findings: Finding[];
}

export const EXIT_CODES = {
  success: 0,
  findings: 1,
  invalidInput: 2
} as const;

export const RULE_IDS = [
  'lockfile-conflict',
  'node-version-mismatch',
  'package-manager-lockfile-mismatch',
  'unsafe-symlink',
  'workflow-install-manager-mismatch'
] as const;

const RULE_ID_ORDER: ReadonlyMap<string, number> = new Map(RULE_IDS.map((ruleId, index) => [ruleId, index]));

export function orderFindings(findings: ReadonlyArray<Finding>): Finding[] {
  return [...findings].sort((left, right) => {
    const leftIndex = RULE_ID_ORDER.get(left.ruleId) ?? RULE_IDS.length;
    const rightIndex = RULE_ID_ORDER.get(right.ruleId) ?? RULE_IDS.length;
    return leftIndex - rightIndex || codePointCompare(left.ruleId, right.ruleId);
  });
}

const LOCKFILES: ReadonlyArray<readonly [string, Exclude<PackageManagerName, 'unknown'>]> = [
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun']
];

type FileState = 'file' | 'symlink' | 'other' | 'missing';
type DetectedLock = { path: string; name: Exclude<PackageManagerName, 'unknown'> };
type ManagerDeclaration = { name: Exclude<PackageManagerName, 'unknown'>; version?: string };

function codePointCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function fileState(path: string): Promise<FileState> {
  try {
    const stats = await lstat(path);
    if (stats.isSymbolicLink()) return 'symlink';
    return stats.isFile() ? 'file' : 'other';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw new Error('Cannot inspect filesystem metadata');
  }
}

function managerFromPackageManager(value: unknown): ManagerDeclaration | undefined {
  if (typeof value !== 'string' || value !== value.trim()) return undefined;
  const match = /^(npm|pnpm|yarn|bun)(?:@([0-9A-Za-z][0-9A-Za-z._+-]*))?$/.exec(value);
  if (!match) return undefined;
  return { name: match[1] as ManagerDeclaration['name'], version: match[2] };
}

function declaredManager(packageJson: Record<string, unknown> | undefined): ManagerDeclaration | undefined {
  if (!packageJson || !Object.prototype.hasOwnProperty.call(packageJson, 'packageManager')) return undefined;
  const manager = managerFromPackageManager(packageJson.packageManager);
  if (!manager) {
    throw new Error('Invalid packageManager declaration: expected npm, pnpm, yarn, or bun with an optional safe version');
  }
  return manager;
}

async function readPackageJson(path: string): Promise<Record<string, unknown> | undefined> {
  const state = await fileState(path);
  if (state === 'missing') return undefined;
  if (state !== 'file') throw new Error(`Invalid package.json: expected a regular file at ${path}`);
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch (error) {
    throw new Error(`Invalid package.json: ${error instanceof Error ? error.message : 'cannot parse JSON'}`);
  }
  throw new Error('Invalid package.json: expected a JSON object');
}

const SAFE_NODE_RANGE = /^(?=.*\d)[0-9A-Za-z*XxVv.^~<>=| -]+$/;
const SAFE_NODE_FILE_VERSION = /^(?:v?\d+(?:\.\d+){0,2}(?:[-+][0-9A-Za-z.-]+)?|node|stable|system|lts\/(?:\*|[A-Za-z0-9-]+))$/i;

function safeNodeRange(value: string): boolean {
  return SAFE_NODE_RANGE.test(value) && !/[\u0000-\u001F\u007F]|:\/\/|@|(?:^|[^<>])=/.test(value);
}

async function readFirstLine(path: string, label: '.nvmrc' | '.node-version'): Promise<string | undefined> {
  if (await fileState(path) !== 'file') return undefined;
  try {
    const value = (await readFile(path, 'utf8')).split(/\r?\n/, 1)[0]?.trim();
    if (!value) return undefined;
    if (!SAFE_NODE_FILE_VERSION.test(value) || /[\u0000-\u001F\u007F]|:\/\/|@/.test(value)) {
      throw new Error('unsafe version');
    }
    return value;
  } catch {
    throw new Error(`Invalid ${label}: expected a safe Node.js version`);
  }
}

function nodeVersionProperty(value: unknown, property: string, label: string): string | undefined {
  const metadataLabel = label.slice(0, label.lastIndexOf('.'));
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${metadataLabel}: expected an object with an optional ${property} string`);
  }
  const metadata = value as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(metadata, property)) return undefined;
  const valueAtProperty = metadata[property];
  if (typeof valueAtProperty !== 'string' || !valueAtProperty.trim()) {
    throw new Error(`Invalid ${label}: expected a safe Node.js version range`);
  }
  const candidate = valueAtProperty.trim();
  if (!safeNodeRange(candidate)) throw new Error(`Invalid ${label}: expected a safe Node.js version range`);
  return candidate;
}

async function findPnpmWorkspaceRoot(start: string): Promise<string | undefined> {
  let current = start;
  while (true) {
    if (await fileState(join(current, 'pnpm-workspace.yaml')) === 'file') return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

async function findAncestorManagerContext(start: string): Promise<{
  root: string;
  manager: ManagerDeclaration;
  source: Extract<ManagerSource, 'packageManager' | 'lockfile'>;
  declared?: ManagerDeclaration;
  detectedLocks: DetectedLock[];
} | undefined> {
  let current = dirname(start);
  while (true) {
    const packageJson = await readPackageJson(join(current, 'package.json'));
    const declared = declaredManager(packageJson);
    const detectedLocks: DetectedLock[] = [];
    for (const [lockfile, name] of LOCKFILES) {
      if (await fileState(join(current, lockfile)) === 'file') detectedLocks.push({ path: lockfile, name });
    }
    if (declared) return { root: current, manager: declared, source: 'packageManager', declared, detectedLocks };
    const firstLock = detectedLocks[0];
    if (firstLock) return { root: current, manager: { name: firstLock.name }, source: 'lockfile', detectedLocks };
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function inlineWorkflowRunCommand(line: string): string | undefined {
  const match = /^\s*(?:-\s*)?run\s*:\s*(.+?)\s*$/.exec(line);
  if (!match?.[1] || match[1] === '|' || match[1] === '>') return undefined;
  const source = match[1];
  let quote: '"' | "'" | undefined;
  let command = '';
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character === undefined) continue;
    if (character === '"' || character === "'") {
      if (quote === character) quote = undefined;
      else if (!quote) quote = character;
    }
    if (character === '#' && !quote && (index === 0 || /\s/.test(source[index - 1] ?? ''))) break;
    command += character;
  }
  command = command.trim();
  const quoted = /^(['"])(.*)\1$/.exec(command);
  return quoted?.[2]?.trim() || command || undefined;
}

async function findWorkflowInstallMismatches(root: string, manager: Exclude<PackageManagerName, 'unknown'>): Promise<{
  evidence: Array<{ path: string; value: string }>;
  unsafeSymlink: boolean;
}> {
  const directory = join(root, '.github', 'workflows');
  try {
    const directoryStats = await lstat(directory);
    if (directoryStats.isSymbolicLink()) return { evidence: [], unsafeSymlink: true };
    if (!directoryStats.isDirectory()) throw new Error('not a directory');
    const entries = await readdir(directory, { withFileTypes: true });
    const evidence: Array<{ path: string; value: string }> = [];
    const pattern = /(?:^|(?:&&|\|\||;)\s*)((?:npm\s+(?:ci|install|i)|pnpm\s+(?:install|i)|yarn(?:\s+install)?|bun\s+(?:install|i)))(?=$|\s*(?:&&|\|\||;)|\s+--)/g;
    for (const entry of entries.sort((left, right) => codePointCompare(left.name, right.name))) {
      if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) continue;
      const absolute = join(directory, entry.name);
      if (await fileState(absolute) !== 'file') continue;
      const content = await readFile(absolute, 'utf8');
      for (const line of content.split(/\r?\n/)) {
        const commandLine = inlineWorkflowRunCommand(line);
        if (!commandLine) continue;
        for (const match of commandLine.matchAll(pattern)) {
          const command = match[1];
          if (command === undefined) continue;
          const commandManager = command.split(/\s+/, 1)[0];
          if (commandManager !== manager) evidence.push({ path: `.github/workflows/${entry.name}`, value: command });
        }
      }
    }
    return { evidence, unsafeSymlink: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { evidence: [], unsafeSymlink: false };
    throw new Error('Cannot inspect workflow directory');
  }
}

async function addWorkflowFindings(root: string, manager: PackageManagerName, findings: Finding[]): Promise<void> {
  if (manager === 'unknown') return;
  const { evidence, unsafeSymlink } = await findWorkflowInstallMismatches(root, manager);
  if (unsafeSymlink) {
    findings.push({
      ruleId: 'unsafe-symlink',
      severity: 'warning',
      evidence: [{ path: '.github/workflows' }],
      explanation: 'A diagnostic input is a symbolic link and was not followed.',
      remediation: 'Replace the symbolic link with a regular project metadata directory before running preflight.'
    });
  }
  if (evidence.length > 0) {
    findings.push({
      ruleId: 'workflow-install-manager-mismatch',
      severity: 'warning',
      evidence,
      explanation: 'A GitHub Actions workflow contains a recognized install command for a different package manager.',
      remediation: 'Update the workflow install command to use the effective project package manager.'
    });
  }
}

function addManagerConsistencyFindings(
  declared: ManagerDeclaration | undefined,
  detectedLocks: DetectedLock[],
  findings: Finding[]
): void {
  const lockManagers = new Set(detectedLocks.map((lock) => lock.name));
  if (lockManagers.size > 1) {
    findings.push({
      ruleId: 'lockfile-conflict',
      severity: 'error',
      evidence: detectedLocks.map(({ path, name }) => ({ path, value: name })),
      explanation: 'Multiple package-manager lockfiles are present at the project root.',
      remediation: 'Keep only the lockfile for the package manager selected by this project.'
    });
  }
  if (declared && detectedLocks.some((lock) => lock.name !== declared.name)) {
    findings.push({
      ruleId: 'package-manager-lockfile-mismatch',
      severity: 'error',
      evidence: [
        { path: 'package.json', value: `${declared.name}${declared.version ? `@${declared.version}` : ''}` },
        ...detectedLocks.filter((lock) => lock.name !== declared.name).map(({ path, name }) => ({ path, value: name }))
      ],
      explanation: 'The declared package manager does not match every detected lockfile.',
      remediation: 'Use the declared package manager and keep only its generated lockfile.'
    });
  }
}

function managerValue(manager: ManagerDeclaration): string {
  return `${manager.name}${manager.version ? `@${manager.version}` : ''}`;
}

function pathFromWorkspace(workspaceRoot: string, path: string): string {
  return relative(workspaceRoot, path) || 'package.json';
}

function addPnpmWorkspaceConsistencyFinding(
  workspaceRoot: string,
  root: string,
  workspaceDeclared: ManagerDeclaration | undefined,
  workspaceLocks: DetectedLock[],
  localDeclared: ManagerDeclaration | undefined,
  localLocks: DetectedLock[],
  findings: Finding[]
): void {
  const evidence: Array<{ path: string; value: string }> = [];
  const addEvidence = (path: string, value: string): void => {
    if (!evidence.some((item) => item.path === path && item.value === value)) evidence.push({ path, value });
  };
  const workspaceEvidence = (): void => addEvidence('pnpm-workspace.yaml', 'pnpm');

  if (workspaceDeclared && workspaceDeclared.name !== 'pnpm') {
    addEvidence('package.json', managerValue(workspaceDeclared));
    workspaceEvidence();
  }
  for (const lock of workspaceLocks) {
    if (lock.name !== 'pnpm') {
      workspaceEvidence();
      addEvidence(lock.path, lock.name);
    }
  }
  if (root !== workspaceRoot && localDeclared && localDeclared.name !== 'pnpm') {
    workspaceEvidence();
    addEvidence(pathFromWorkspace(workspaceRoot, join(root, 'package.json')), managerValue(localDeclared));
  }
  if (root !== workspaceRoot) {
    for (const lock of localLocks) {
      if (lock.name !== 'pnpm') {
        workspaceEvidence();
        addEvidence(pathFromWorkspace(workspaceRoot, join(root, lock.path)), lock.name);
      }
    }
  }

  if (evidence.length > 0) {
    findings.push({
      ruleId: 'package-manager-lockfile-mismatch',
      severity: 'error',
      evidence,
      explanation: 'A pnpm workspace conflicts with package-manager metadata or lockfiles in its root or inspected package.',
      remediation: 'Use pnpm for the workspace and remove package-manager declarations or lockfiles for other managers from workspace packages.'
    });
  }
}

async function assertInputDirectory(path: string): Promise<void> {
  try {
    const stats = await lstat(path);
    if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error('not a regular directory');
  } catch (error) {
    throw new Error(`Invalid input path: ${error instanceof Error ? error.message : 'cannot inspect path'}`);
  }
}

export async function inspectProject(inputPath: string): Promise<PreflightReport> {
  const root = resolve(inputPath);
  await assertInputDirectory(root);
  const packageJson = await readPackageJson(join(root, 'package.json'));
  const declared = declaredManager(packageJson);
  const detectedLocks: DetectedLock[] = [];
  const unsafeSymlinks: string[] = [];
  for (const [lockfile, name] of LOCKFILES) {
    const state = await fileState(join(root, lockfile));
    if (state === 'file') detectedLocks.push({ path: lockfile, name });
    if (state === 'symlink') unsafeSymlinks.push(lockfile);
  }

  const findings: Finding[] = [];
  const nodeEvidence: Array<{ path: string; value: string }> = [];
  const engineNode = nodeVersionProperty(packageJson?.engines, 'node', 'package.json#engines.node');
  const nvmrc = await readFirstLine(join(root, '.nvmrc'), '.nvmrc');
  const nodeVersion = await readFirstLine(join(root, '.node-version'), '.node-version');
  const voltaNode = nodeVersionProperty(packageJson?.volta, 'node', 'package.json#volta.node');
  if (engineNode) nodeEvidence.push({ path: 'package.json#engines.node', value: engineNode });
  if (nvmrc) nodeEvidence.push({ path: '.nvmrc', value: nvmrc });
  if (nodeVersion) nodeEvidence.push({ path: '.node-version', value: nodeVersion });
  if (voltaNode) nodeEvidence.push({ path: 'package.json#volta.node', value: voltaNode });
  if (new Set(nodeEvidence.map((item) => item.value)).size > 1) {
    findings.push({
      ruleId: 'node-version-mismatch',
      severity: 'warning',
      evidence: nodeEvidence,
      explanation: 'Node.js version declarations differ across supported project metadata.',
      remediation: 'Align engines.node, version files, and Volta to the Node.js version policy used by CI.'
    });
  }

  const workspaceRoot = await findPnpmWorkspaceRoot(root);
  if (workspaceRoot) {
    const workspacePackageJson = await readPackageJson(join(workspaceRoot, 'package.json'));
    const workspaceDeclared = declaredManager(workspacePackageJson);
    const workspaceLocks: DetectedLock[] = [];
    const workspaceUnsafeSymlinks: string[] = [];
    for (const [lockfile, name] of LOCKFILES) {
      const state = await fileState(join(workspaceRoot, lockfile));
      if (state === 'file') workspaceLocks.push({ path: lockfile, name });
      if (state === 'symlink') workspaceUnsafeSymlinks.push(lockfile);
    }
    const allUnsafeSymlinks = [
      ...workspaceUnsafeSymlinks,
      ...unsafeSymlinks.map((path) => pathFromWorkspace(workspaceRoot, join(root, path)))
    ];
    if (allUnsafeSymlinks.length > 0) {
      findings.push({
        ruleId: 'unsafe-symlink',
        severity: 'warning',
        evidence: [...new Set(allUnsafeSymlinks)].map((path) => ({ path })),
        explanation: 'A diagnostic input is a symbolic link and was not followed.',
        remediation: 'Replace the symbolic link with a regular project metadata file before running preflight.'
      });
    }
    addManagerConsistencyFindings(undefined, workspaceLocks, findings);
    addPnpmWorkspaceConsistencyFinding(workspaceRoot, root, workspaceDeclared, workspaceLocks, declared, detectedLocks, findings);
    await addWorkflowFindings(workspaceRoot, 'pnpm', findings);
    return {
      root,
      workspaceRoot,
      manager: { name: 'pnpm', source: 'workspace' },
      findings: orderFindings(findings)
    };
  }

  if (unsafeSymlinks.length > 0) {
    findings.push({
      ruleId: 'unsafe-symlink',
      severity: 'warning',
      evidence: unsafeSymlinks.map((path) => ({ path })),
      explanation: 'A diagnostic input is a symbolic link and was not followed.',
      remediation: 'Replace the symbolic link with a regular project metadata file before running preflight.'
    });
  }
  addManagerConsistencyFindings(declared, detectedLocks, findings);

  if (!declared && detectedLocks.length === 0) {
    const ancestorContext = await findAncestorManagerContext(root);
    if (ancestorContext) {
      addManagerConsistencyFindings(ancestorContext.declared, ancestorContext.detectedLocks, findings);
      await addWorkflowFindings(ancestorContext.root, ancestorContext.manager.name, findings);
      return {
        root,
        manager: { ...ancestorContext.manager, source: ancestorContext.source },
        findings: orderFindings(findings)
      };
    }
  }

  if (declared) {
    await addWorkflowFindings(root, declared.name, findings);
    return { root, workspaceRoot, manager: { ...declared, source: 'packageManager' }, findings: orderFindings(findings) };
  }
  const firstLock = detectedLocks[0];
  if (firstLock) {
    await addWorkflowFindings(root, firstLock.name, findings);
    return { root, manager: { name: firstLock.name, source: 'lockfile' }, findings: orderFindings(findings) };
  }
  return { root, manager: { name: 'unknown', source: 'none' }, findings: orderFindings(findings) };
}
