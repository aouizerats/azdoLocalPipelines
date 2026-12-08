// checkout, publish and download: the steps that move files in and out of a job.
import * as fs from 'node:fs';
import * as path from 'node:path';
import picomatch from 'picomatch';
import type { StepContext, StepOutcome } from '../context';
import { listDirectory, listWorkspaceFiles, renameWithRetry } from '../workspace';

const megabytes = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const artifactLocks = new Map<string, Promise<void>>();

async function withArtifactLock<T>(key: string, action: () => Promise<T>): Promise<T> {
  const previous = artifactLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  artifactLocks.set(key, current);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (artifactLocks.get(key) === current) artifactLocks.delete(key);
  }
}

/**
 * Why an artifact name cannot be used, or undefined when it can. Names come from the YAML,
 * from variables a step sets and from `##vso[artifact.upload]` lines any process in a job
 * can print, so they are untrusted. A name is one folder name: no separators, no `..`, no
 * drive letters, none of the characters Azure DevOps also refuses, and nothing Windows
 * would read as a device or quietly trim.
 */
export function artifactNameProblem(name: string): string | undefined {
  if (!name.trim()) return 'An artifact name must not be empty.';
  if (name.length > 255) return 'An artifact name must be at most 255 characters.';
  // eslint-disable-next-line no-control-regex
  if (/[\\/":<>|*?\u0000-\u001f]/.test(name)) return `Artifact name '${name}' must not contain \\ / " : < > | * ? or control characters.`;
  if (name === '.' || name === '..') return `Artifact name '${name}' is not a folder name.`;
  if (/[. ]$/.test(name)) return `Artifact name '${name}' must not end with a dot or a space.`;
  if (RESERVED.test(name)) return `Artifact name '${name}' is reserved on Windows.`;
  return undefined;
}

/**
 * The host folder of an artifact inside `artifactsDir`, or undefined when the name is not
 * allowed or would land anywhere but directly inside that folder.
 */
export function artifactPath(artifactsDir: string, name: string): string | undefined {
  if (artifactNameProblem(name)) return undefined;
  const base = path.resolve(artifactsDir);
  const target = path.resolve(base, name);
  const rel = path.relative(base, target);
  if (!rel || path.isAbsolute(rel) || rel.startsWith('..') || rel.includes(path.sep) || path.dirname(target) !== base) return undefined;
  return target;
}

export async function checkout(ctx: StepContext, repository: string): Promise<StepOutcome> {
  const { backend, io } = ctx;
  if (repository === 'none') {
    ctx.log('Checkout is disabled for this job (checkout: none). The sources directory is empty.');
    return { result: 'succeeded' };
  }

  let root = io.workspaceRoot;
  if (repository !== 'self') {
    const mapped = Object.entries(io.config.repositories).find(([alias]) => alias.toLowerCase() === repository.toLowerCase())?.[1];
    if (!mapped) {
      return {
        result: 'unsupported',
        message: `Repository '${repository}' is not mapped to a local folder. Add it under 'repositories:' in .azp-local.yml.`,
      };
    }
    root = path.resolve(io.workspaceRoot, mapped);
  }

  // With several checkout steps each repository gets its own folder under the sources directory, as on Azure.
  const many = ctx.job.steps.filter((s) => s.run.kind === 'checkout' && s.run.repository !== 'none').length > 1;
  const dest = many ? backend.p.join(backend.paths.sources, path.basename(root)) : backend.paths.sources;

  if (io.config.workspace === 'mount' && repository === 'self' && backend.kind === 'container' && !many) {
    ctx.log(`The workspace ${root} is mounted at ${dest}. Steps change your working tree directly, and ignored files are visible to them.`);
    return { result: 'succeeded' };
  }

  const listing = await listWorkspaceFiles(root);
  const bytes = listing.files.reduce((sum, file) => {
    try {
      return sum + fs.statSync(file.abs).size;
    } catch {
      return sum;
    }
  }, 0);
  ctx.log(`Copying ${listing.files.length} files (${megabytes(bytes)}) from ${root}`);
  ctx.log(
    listing.source === 'git'
      ? 'Source: files git tracks plus untracked files that are not ignored, with history.'
      : 'Source: every file not matched by a .gitignore (this folder is not a git repository).',
  );
  if (listing.normaliseEol) ctx.log('Line endings are converted to LF, as git would store them (core.autocrlf is on).');
  await backend.copyIn(listing.files, dest, listing.normaliseEol && backend.kind === 'container');
  ctx.log(`Checked out to ${dest}`);
  return { result: 'succeeded' };
}

export async function publish(
  ctx: StepContext,
  sourcePath: string,
  artifactName: string,
  kind: 'build' | 'pipeline' = 'pipeline',
): Promise<StepOutcome> {
  const { backend, io } = ctx;
  const name = artifactName || ctx.job.name;
  const src = ctx.resolve(sourcePath || backend.paths.artifacts);
  const artifactsDir = path.join(io.runDir, 'artifacts');
  const dest = artifactPath(artifactsDir, name);
  const typeFile = artifactPath(path.join(io.runDir, 'artifact-types'), name);
  if (!dest || !typeFile) return { result: 'failed', message: artifactNameProblem(name) ?? `Artifact name '${name}' is not allowed.` };
  const lockKey = process.platform === 'win32' ? dest.toLowerCase() : dest;
  return withArtifactLock(lockKey, async () => {
    const storedKind = fs.existsSync(typeFile) ? fs.readFileSync(typeFile, 'utf8') : undefined;
    if (kind === 'pipeline' && fs.existsSync(dest)) {
      return { result: 'failed', message: `Artifact '${name}' already exists in this run. Artifact names must be unique.` };
    }
    if (kind === 'build' && (storedKind === 'pipeline' || (fs.existsSync(dest) && storedKind !== 'build'))) {
      return { result: 'failed', message: `Build artifact '${name}' cannot be merged with a pipeline artifact.` };
    }

    if (kind === 'pipeline') {
      const copied = await backend.copyOut(src, dest);
      if (!copied) return { result: 'failed', message: `Path does not exist: ${src}` };
      fs.mkdirSync(path.dirname(typeFile), { recursive: true });
      fs.writeFileSync(typeFile, 'pipeline');
      if (copied.skippedLinks > 0) ctx.warn(`${copied.skippedLinks} symbolic link(s) in ${src} were not copied into the artifact.`);
      ctx.log(`Published artifact '${name}': ${copied.files} file(s) from ${src}`);
      ctx.log(`Stored at ${dest}`);
      ctx.emit({ type: 'artifact', jobId: ctx.job.id, name, path: dest, files: copied.files });
      return { result: 'succeeded' };
    }

    fs.mkdirSync(artifactsDir, { recursive: true });
    const staged = fs.mkdtempSync(path.join(artifactsDir, `.${name}-`));
    try {
      const copied = await backend.copyOut(src, staged);
      if (!copied) return { result: 'failed', message: `Path does not exist: ${src}` };
      if (copied.skippedLinks > 0) ctx.warn(`${copied.skippedLinks} symbolic link(s) in ${src} were not copied into the artifact.`);

      if (!fs.existsSync(dest)) {
        await renameWithRetry(staged, dest);
      } else {
        if (!fs.statSync(dest).isDirectory()) {
          return { result: 'failed', message: `Artifact '${name}' cannot be merged because its destination is not a directory.` };
        }
        const existing = listDirectory(dest);
        const incoming = listDirectory(staged);
        const normalize = (relativePath: string) => (process.platform === 'win32' ? relativePath.toLowerCase() : relativePath);
        const collision = incoming.find((file) => {
          const incomingPath = normalize(file.rel);
          const target = path.join(dest, ...file.rel.split('/'));
          return (
            fs.existsSync(target) ||
            existing.some((existingFile) => {
              const existingPath = normalize(existingFile.rel);
              return (
                incomingPath === existingPath ||
                incomingPath.startsWith(`${existingPath}/`) ||
                existingPath.startsWith(`${incomingPath}/`)
              );
            })
          );
        });
        if (collision) {
          return { result: 'failed', message: `Artifact '${name}' cannot be merged: file collision at '${collision.rel}'.` };
        }

        const created: string[] = [];
        try {
          for (const file of incoming) {
            const target = path.join(dest, ...file.rel.split('/'));
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.copyFileSync(file.abs, target, fs.constants.COPYFILE_EXCL);
            created.push(target);
          }
        } catch (error) {
          for (const file of created) fs.rmSync(file, { force: true });
          throw error;
        }
      }

      fs.mkdirSync(path.dirname(typeFile), { recursive: true });
      fs.writeFileSync(typeFile, 'build');
      ctx.log(`Published build artifact '${name}': ${copied.files} file(s) from ${src}`);
      ctx.log(`Stored at ${dest}`);
      ctx.emit({ type: 'artifact', jobId: ctx.job.id, name, path: dest, files: copied.files });
      return { result: 'succeeded' };
    } finally {
      if (fs.existsSync(staged)) fs.rmSync(staged, { recursive: true, force: true });
    }
  });
}

export async function download(
  ctx: StepContext,
  opts: { source: string; artifact: string; targetPath?: string; patterns?: string; shortcut: boolean },
): Promise<StepOutcome> {
  const { backend } = ctx;
  if (opts.source === 'none') {
    ctx.log('Artifact download is disabled (download: none).');
    return { result: 'succeeded' };
  }
  if (opts.source !== 'current' && opts.source !== '') {
    return { result: 'unsupported', message: `Artifacts of pipeline resource '${opts.source}' live in Azure DevOps and cannot be downloaded locally.` };
  }
  const names = opts.artifact ? [opts.artifact] : ctx.listArtifacts();
  for (const name of names) {
    const problem = artifactNameProblem(name);
    if (problem) return { result: 'failed', message: problem };
  }
  if (names.length === 0) {
    ctx.log('No artifacts have been published in this run.');
    return { result: 'succeeded' };
  }
  const base = opts.targetPath ? ctx.resolve(opts.targetPath) : backend.paths.workspace;
  const patterns = (opts.patterns ?? '**').split(/\r?\n/).map((p) => p.trim()).filter(Boolean);
  const matches = picomatch(patterns.filter((p) => !p.startsWith('!')), { dot: true, ignore: patterns.filter((p) => p.startsWith('!')).map((p) => p.slice(1)) });

  for (const name of names) {
    const dir = ctx.findArtifact(name);
    if (!dir) {
      return { result: 'failed', message: `Artifact '${name}' was not found. The job that publishes it has not run, or did not get that far.` };
    }
    // `download:` always uses a folder per artifact; the task puts a single named artifact straight into its target.
    const dest = opts.shortcut || names.length > 1 ? backend.p.join(base, name) : base;
    const files = listDirectory(dir).filter((file) => matches(file.rel));
    await backend.copyIn(files, dest);
    ctx.log(`Downloaded artifact '${name}': ${files.length} file(s) to ${dest}`);
  }
  return { result: 'succeeded' };
}
