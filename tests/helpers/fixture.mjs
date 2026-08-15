import { cp, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixturesDirectory = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

/**
 * Copy a checked-in fixture to an isolated temporary directory for a test.
 * Fixture inputs stay deterministic and are never mutated in the repository.
 */
export async function materializeFixture(name) {
  const root = await mkdtemp(join(tmpdir(), 'node-ci-preflight-'));
  await cp(join(fixturesDirectory, name), root, { recursive: true });
  return root;
}
