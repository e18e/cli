import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach
} from 'vitest';
import {spawn} from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {execSync} from 'node:child_process';
import {
  createTempDir,
  cleanupTempDir,
  createTestPackage,
  createTestPackageWithDependencies
} from './utils.js';

let tempDir: string;
let fixableTempDir: string;
const stripVersion = (str: string): string =>
  str.replace(
    new RegExp(/\(cli v\d+\.\d+\.\d+(?:-\S+)?\)/, 'g'),
    '(cli <version>)'
  );

const normalizeStderr = (str: string): string =>
  str.replace(/\(node:\d+\)/g, '(node:<pid>)');

const basicChalkFixture = path.join(
  __dirname,
  '../../test/fixtures/basic-chalk'
);

beforeAll(async () => {
  // Create temp dir for mock package (no fixable replacements)
  tempDir = await createTempDir();
  await createTestPackage(tempDir, {
    name: 'mock-package',
    version: '1.0.0',
    type: 'module',
    main: 'index.js',
    dependencies: {
      'some-dep': '1.0.0'
    }
  });
  await fs.writeFile(
    path.join(tempDir, 'index.js'),
    'console.log("Hello, world!");'
  );
  const nodeModules = path.join(tempDir, 'node_modules');
  await fs.mkdir(nodeModules, {recursive: true});
  await fs.mkdir(path.join(nodeModules, 'some-dep'), {recursive: true});
  await fs.writeFile(
    path.join(nodeModules, 'some-dep', 'package.json'),
    JSON.stringify({
      name: 'some-dep',
      version: '1.0.0',
      type: 'module'
    })
  );

  // Create temp dir for fixable replacements (chalk)
  fixableTempDir = await createTempDir();
  await createTestPackageWithDependencies(
    fixableTempDir,
    {
      name: 'foo',
      version: '0.0.1',
      type: 'module',
      main: 'lib/main.js',
      dependencies: {chalk: '^4.0.0'}
    },
    [{name: 'chalk', version: '4.1.2', type: 'module'}]
  );
});

afterAll(async () => {
  await cleanupTempDir(tempDir);
  await cleanupTempDir(fixableTempDir);
});

function runCliProcess(
  args: string[],
  cwd?: string
): Promise<{stdout: string; stderr: string; code: number | null}> {
  return new Promise((resolve) => {
    const cliPath = path.resolve(__dirname, '../../lib/cli.js');
    const proc = spawn('node', [cliPath, ...args], {
      env: process.env,
      cwd: cwd || process.cwd()
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (data) => (stdout += data.toString()));
    proc.stderr.on('data', (data) => (stderr += data.toString()));
    proc.on('error', (err) => {
      stderr += String(err);
      resolve({stdout, stderr, code: 1});
    });
    proc.on('close', (code) => resolve({stdout, stderr, code}));
  });
}

describe('CLI', () => {
  it('should run successfully with default options', async () => {
    const {stdout, stderr, code} = await runCliProcess(
      ['analyze', '--log-level=debug'],
      tempDir
    );
    if (code !== 0) {
      console.error('CLI Error:', stderr);
    }
    expect(code).toBe(0);
    expect(stripVersion(stdout)).toMatchSnapshot();
    expect(normalizeStderr(stderr)).toMatchSnapshot();
  });

  it('should display package report', async () => {
    const {stdout, stderr, code} = await runCliProcess(
      ['analyze', '--log-level=debug'],
      tempDir
    );
    expect(code).toBe(0);
    expect(stripVersion(stdout)).toMatchSnapshot();
    expect(normalizeStderr(stderr)).toMatchSnapshot();
  });
});

describe('analyze exit codes', () => {
  beforeAll(async () => {
    const nodeModules = path.join(basicChalkFixture, 'node_modules');
    if (!existsSync(nodeModules)) {
      execSync('npm install', {cwd: basicChalkFixture, stdio: 'pipe'});
    }
  });

  it('exits 1 when path is not a directory', async () => {
    const {code} = await runCliProcess(['analyze', '/nonexistent-path']);
    expect(code).toBe(1);
  });

  describe('outside of a project', () => {
    let emptyDir: string;

    beforeAll(async () => {
      emptyDir = await createTempDir();
    });

    afterAll(async () => {
      await cleanupTempDir(emptyDir);
    });

    it('exits 1 without a stack trace when there is no package.json', async () => {
      const {stdout, stderr, code} = await runCliProcess(['analyze'], emptyDir);
      expect(code).toBe(1);
      expect(stdout).toContain('No valid package.json found');
      expect(stderr).toBe('');
    });

    it('checks the given directory', async () => {
      const {stdout, code} = await runCliProcess(
        ['analyze', emptyDir],
        tempDir
      );
      expect(code).toBe(1);
      expect(stdout).toContain(`No valid package.json found in ${emptyDir}`);
    });

    it('keeps stdout empty with --json', async () => {
      const {stdout, stderr, code} = await runCliProcess(
        ['analyze', '--json'],
        emptyDir
      );
      expect(code).toBe(1);
      expect(stdout).toBe('');
      expect(stderr).toMatch(/^Error: No valid package\.json found.*\n$/);
    });

    it('exits 1 without a stack trace when there is no lockfile', async () => {
      await fs.writeFile(
        path.join(emptyDir, 'package.json'),
        JSON.stringify({name: 'no-lockfile', version: '1.0.0'})
      );
      const {stdout, stderr, code} = await runCliProcess(['analyze'], emptyDir);
      expect(code).toBe(1);
      expect(stdout).toContain('No lockfile found');
      expect(stderr).toBe('');
    });
  });

  it('exits 0 with --log-level=debug', async () => {
    const {code} = await runCliProcess(
      ['analyze', '--log-level=debug'],
      tempDir
    );
    expect(code).toBe(0);
  });

  it('exits 1 with default log-level when analysis has messages', async () => {
    const {code} = await runCliProcess(['analyze'], basicChalkFixture);
    expect(code).toBe(1);
  });

  it('exits 0 with --log-level=debug when analysis has messages', async () => {
    const {code} = await runCliProcess(
      ['analyze', '--log-level=debug'],
      basicChalkFixture
    );
    expect(code).toBe(0);
  });

  it('with --log-level=error hides warnings when there are no errors', async () => {
    const {stdout, stderr, code} = await runCliProcess(
      ['analyze', '--log-level=error'],
      basicChalkFixture
    );
    expect(code).toBe(0);
    const output = stdout + stderr;
    expect(output).not.toContain('warning');
    expect(output).toMatch(/below --report-level error/);
  });

  it('with --log-level=warn shows warnings but not suggestions', async () => {
    const {stdout, stderr, code} = await runCliProcess(
      ['analyze', '--log-level=warn'],
      basicChalkFixture
    );
    expect(code).toBe(1);
    const output = stdout + stderr;
    expect(output).toContain('warning');
    expect(output).not.toContain('suggestion');
  });

  it('--quiet hides non-errors like ESLint (default log-level still fails on warnings)', async () => {
    const {stdout, stderr, code} = await runCliProcess(
      ['analyze', '--quiet'],
      basicChalkFixture
    );
    expect(code).toBe(1);
    const output = stdout + stderr;
    expect(output).not.toContain('warning');
    expect(output).toContain('hidden by --quiet');
  });
});

describe('analyze --json', () => {
  beforeAll(async () => {
    const nodeModules = path.join(basicChalkFixture, 'node_modules');
    if (!existsSync(nodeModules)) {
      execSync('npm install', {cwd: basicChalkFixture, stdio: 'pipe'});
    }
  });

  it('outputs valid JSON to stdout', async () => {
    const {stdout, code} = await runCliProcess(
      ['analyze', '--json', '--log-level=error'],
      tempDir
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed).toHaveProperty('stats');
    expect(parsed).toHaveProperty('messages');
    expect(parsed.stats).toHaveProperty('name', 'mock-package');
    expect(parsed.stats).toHaveProperty('version', '1.0.0');
    expect(parsed.stats).toHaveProperty('dependencyCount');
    expect(Array.isArray(parsed.messages)).toBe(true);
  });

  it('exits 1 with --json when messages meet fail threshold', async () => {
    const {stdout, code} = await runCliProcess(
      ['analyze', '--json'],
      basicChalkFixture
    );
    expect(code).toBe(1);
    const parsed = JSON.parse(stdout);
    expect(parsed.messages.length).toBeGreaterThan(0);
  });

  it('filters JSON messages to match --log-level=error', async () => {
    const {stdout, code} = await runCliProcess(
      ['analyze', '--json', '--log-level=error'],
      basicChalkFixture
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.messages).toEqual([]);
  });

  it('--report-level=info includes all messages when --log-level=error', async () => {
    const {stdout, code} = await runCliProcess(
      ['analyze', '--json', '--log-level=error', '--report-level=info'],
      basicChalkFixture
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.messages.length).toBeGreaterThanOrEqual(2);
    expect(
      parsed.messages.some((m: {severity: string}) => m.severity === 'warning')
    ).toBe(true);
    expect(
      parsed.messages.some(
        (m: {severity: string}) => m.severity === 'suggestion'
      )
    ).toBe(true);
  });

  it('--quiet JSON omits warnings when there are no errors', async () => {
    const {stdout, code} = await runCliProcess(
      ['analyze', '--json', '--quiet', '--log-level=error'],
      basicChalkFixture
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.messages).toEqual([]);
  });

  it('--quiet overrides --report-level=info for JSON messages', async () => {
    const {stdout, code} = await runCliProcess(
      [
        'analyze',
        '--json',
        '--quiet',
        '--log-level=error',
        '--report-level=info'
      ],
      basicChalkFixture
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.messages).toEqual([]);
  });

  it('JSON with --log-level=warn omits suggestions', async () => {
    const {stdout, code} = await runCliProcess(
      ['analyze', '--json', '--log-level=warn'],
      basicChalkFixture
    );
    expect(code).toBe(1);
    const parsed = JSON.parse(stdout);
    expect(parsed.messages.length).toBeGreaterThan(0);
    expect(
      parsed.messages.every(
        (m: {severity: string}) => m.severity !== 'suggestion'
      )
    ).toBe(true);
  });
});

describe('analyze fixable summary', () => {
  it('includes fixable-by-migrate summary when project has fixable replacement', async () => {
    const {stdout, stderr, code} = await runCliProcess(
      ['analyze', '--log-level=debug'],
      fixableTempDir
    );
    const output = stdout + stderr;
    expect(code).toBe(0);
    expect(output).toContain('fixable by');
    expect(output).toContain('npx @e18e/cli migrate');
  });
});

describe('analyze --categories', () => {
  it('exits 1 with helpful error for invalid --categories', async () => {
    const {stdout, stderr, code} = await runCliProcess(
      ['analyze', '--categories=invalid'],
      tempDir
    );
    expect(code).toBe(1);
    const output = stdout + stderr;
    expect(output).toContain('Invalid categories');
    expect(output).toContain('Valid values are');
    expect(output).toMatch(/native|preferred|micro-utilities|all/);
  });

  it('exits 1 for invalid category in comma-separated list', async () => {
    const {stdout, stderr, code} = await runCliProcess(
      ['analyze', '--categories=native,foo,preferred'],
      tempDir
    );
    expect(code).toBe(1);
    const output = stdout + stderr;
    expect(output).toContain('Invalid categories');
    expect(output).toContain('foo');
  });

  it('runs successfully with --categories=all', async () => {
    const {code} = await runCliProcess(
      ['analyze', '--categories=all', '--log-level=error'],
      tempDir
    );
    expect(code).toBe(0);
  });
});

describe('migrate --categories', () => {
  beforeAll(async () => {
    const nodeModules = path.join(basicChalkFixture, 'node_modules');
    if (!existsSync(nodeModules)) {
      execSync('npm install', {cwd: basicChalkFixture, stdio: 'pipe'});
    }
  });

  it('exits 1 with helpful error for invalid --categories', async () => {
    const {stdout, stderr, code} = await runCliProcess(
      ['migrate', '--categories=invalid'],
      tempDir
    );
    expect(code).toBe(1);
    const output = stdout + stderr;
    expect(output).toContain('Invalid categories');
  });

  it('--all --dry-run with --categories=native runs to completion and only considers native manifest', async () => {
    const {stdout, stderr, code} = await runCliProcess(
      ['migrate', '--all', '--dry-run', '--categories=native'],
      basicChalkFixture
    );
    expect(code).toBe(0);
    const output = stdout + stderr;
    expect(output).toContain('Migration complete');
    // Chalk is in preferred, not native; so with native-only we get 0 files migrated
    expect(output).toContain('0 files migrated');
  });
});

describe('migrate --all', () => {
  beforeAll(async () => {
    const nodeModules = path.join(basicChalkFixture, 'node_modules');
    if (!existsSync(nodeModules)) {
      execSync('npm install', {cwd: basicChalkFixture, stdio: 'pipe'});
    }
  });

  it('should migrate all fixable replacements with --all --dry-run when project has fixable deps', async () => {
    const {stdout, stderr, code} = await runCliProcess(
      ['migrate', '--all', '--dry-run'],
      basicChalkFixture
    );
    expect(code).toBe(0);
    const output = stdout + stderr;
    expect(output).toContain('Migration complete');
    expect(output).toContain('files migrated');
    expect(output).toContain('chalk');
  });

  it('should run to completion and show Migration complete when --all has no fixable replacements', async () => {
    const {stdout, stderr, code} = await runCliProcess(
      ['migrate', '--all'],
      tempDir
    );
    const output = stdout + stderr;
    expect(code).toBe(0);
    expect(output).toContain('Migration complete');
    expect(output).toContain('0 files migrated');
  });
});

describe('migrate with several packages', () => {
  let projectDir: string;

  beforeEach(async () => {
    projectDir = await createTempDir();
    await createTestPackage(projectDir, {
      name: 'several-packages',
      version: '1.0.0',
      type: 'module',
      dependencies: {chalk: '^4.0.0', 'is-odd': '^3.0.0'}
    });
    await fs.writeFile(
      path.join(projectDir, 'both.js'),
      `import chalk from 'chalk';\nimport isOdd from 'is-odd';\n\nconsole.log(chalk.red('hi'), isOdd(3));\n`
    );
    await fs.writeFile(
      path.join(projectDir, 'only-chalk.js'),
      `import chalk from 'chalk';\n\nconsole.log(chalk.red('hi'));\n`
    );
    await fs.writeFile(
      path.join(projectDir, 'only-is-odd.js'),
      `import isOdd from 'is-odd';\n\nconsole.log(isOdd(3));\n`
    );
  });

  afterEach(async () => {
    await cleanupTempDir(projectDir);
  });

  it.each([
    {args: ['chalk', 'is-odd']},
    {args: ['is-odd', 'chalk']},
    {args: ['--all']}
  ])('keeps the changes of every package with $args', async ({args}) => {
    const {code} = await runCliProcess(['migrate', ...args], projectDir);
    expect(code).toBe(0);

    const read = (name: string) =>
      fs.readFile(path.join(projectDir, name), 'utf8');

    const both = await read('both.js');
    expect(both).toContain(`from 'picocolors'`);
    expect(both).toContain(`console.log(pc.red('hi'), (3 % 2 !== 0));`);
    expect(both).not.toContain('is-odd');

    expect(await read('only-chalk.js')).toContain(`console.log(pc.red('hi'));`);
    expect(await read('only-is-odd.js')).toContain(
      'console.log((3 % 2 !== 0));'
    );
  });
});

describe('migrate in a monorepo', () => {
  const source = `import chalk from 'chalk';\n\nconsole.log(chalk.red('hi'));\n`;
  const ownFile = 'packages/a/index.js';
  const installedFiles = [
    'node_modules/dep/index.js',
    'packages/a/node_modules/dep/index.js'
  ];
  let projectDir: string;

  beforeEach(async () => {
    projectDir = await createTempDir();
    await createTestPackage(projectDir, {
      name: 'monorepo',
      version: '1.0.0',
      type: 'module',
      dependencies: {chalk: '^4.0.0'}
    });
    for (const file of [ownFile, ...installedFiles]) {
      const filePath = path.join(projectDir, file);
      await fs.mkdir(path.dirname(filePath), {recursive: true});
      await fs.writeFile(filePath, source);
    }
  });

  afterEach(async () => {
    await cleanupTempDir(projectDir);
  });

  it('leaves files in nested node_modules alone', async () => {
    const {code} = await runCliProcess(['migrate', 'chalk'], projectDir);
    expect(code).toBe(0);

    const read = (name: string) =>
      fs.readFile(path.join(projectDir, name), 'utf8');

    expect(await read(ownFile)).toContain(`from 'picocolors'`);
    for (const file of installedFiles) {
      expect(await read(file)).toBe(source);
    }
  });
});

describe('migrate with files that need no change', () => {
  const usesChalk = `import chalk from 'chalk';\n\nconsole.log(chalk.red('hi'));\n`;
  const unchanged = `console.log(1);\n`;
  let projectDir: string;

  beforeEach(async () => {
    projectDir = await createTempDir();
    await createTestPackage(projectDir, {
      name: 'unchanged-files',
      version: '1.0.0',
      type: 'module',
      dependencies: {chalk: '^4.0.0', 'is-odd': '^3.0.0'}
    });
    await fs.writeFile(path.join(projectDir, 'uses-chalk.js'), usesChalk);
    await fs.writeFile(path.join(projectDir, 'unchanged.js'), unchanged);
  });

  afterEach(async () => {
    await cleanupTempDir(projectDir);
  });

  it.each([{args: ['--all']}, {args: ['--all', '--dry-run']}])(
    'counts only changed files with $args',
    async ({args}) => {
      const {stdout, code} = await runCliProcess(
        ['migrate', ...args],
        projectDir
      );
      expect(code).toBe(0);
      expect(stdout).toContain('Migration complete - 1 files migrated.');
      expect(stdout).toMatch(/uses-chalk\.js.*\(1 migrated\)/);
      expect(stdout).toMatch(/unchanged\.js.*\(0 migrated\)/);
    }
  );

  it('does not write files without a change', async () => {
    const unchangedPath = path.join(projectDir, 'unchanged.js');
    // backdate so a rewrite is visible even with coarse timestamps
    const past = new Date('2020-01-01T00:00:00Z');
    await fs.utimes(unchangedPath, past, past);

    const {code} = await runCliProcess(['migrate', '--all'], projectDir);
    expect(code).toBe(0);

    expect((await fs.stat(unchangedPath)).mtimeMs).toBe(past.getTime());
    expect(
      await fs.readFile(path.join(projectDir, 'uses-chalk.js'), 'utf8')
    ).toContain('picocolors');
  });
});
