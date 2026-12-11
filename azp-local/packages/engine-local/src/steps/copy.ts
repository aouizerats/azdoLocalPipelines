import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import picomatch from 'picomatch';
import type { StepContext, StepOutcome } from '../context';
import { listDirectory } from '../workspace';

export async function copyFiles(ctx: StepContext): Promise<StepOutcome> {
  const target = ctx.input('TargetFolder');
  if (!target) return { result: 'failed', message: 'CopyFiles@2 requires TargetFolder.' };
  if (ctx.boolInput('CleanTargetFolder', false) || ctx.boolInput('ignoreMakeDirErrors', false) || Number(ctx.input('retryCount') ?? '0') !== 0) {
    return { result: 'unsupported', message: 'CopyFiles@2 does not yet support CleanTargetFolder, ignoreMakeDirErrors or retries.' };
  }

  const source = ctx.resolve(ctx.input('SourceFolder') || ctx.backend.paths.sources);
  if (!(await ctx.backend.isDirectory(source))) return { result: 'failed', message: `CopyFiles@2 source folder does not exist: ${source}` };
  const contents = ctx.input('Contents') || '**';
  const lines = contents.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  const patterns: { source: string; flags: string; exclude: boolean }[] = [];
  for (const line of lines) {
    const exclude = line.startsWith('!');
    const pattern = (exclude ? line.slice(1) : line).replace(/\\/g, '/');
    if (!pattern || pattern.startsWith('/') || /^[A-Za-z]:/.test(pattern) || pattern.split('/').includes('..')) {
      return { result: 'unsupported', message: `CopyFiles@2 requires relative patterns without '..': ${line}` };
    }
    const regex = picomatch.makeRe(pattern, { dot: true, nocase: ctx.backend.os === 'Windows_NT' });
    patterns.push({ source: regex.source, flags: regex.flags, exclude });
  }

  const options = {
    source,
    target: ctx.resolve(target),
    patterns,
    flatten: ctx.boolInput('flattenFolders', false),
    overwrite: ctx.boolInput('OverWrite', false),
    preserveTimestamp: ctx.boolInput('preserveTimestamp', false),
  };
  const compiledPatterns = patterns.map(({ source: regex, flags, exclude }) => ({ regex: new RegExp(regex, flags), exclude }));
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'azpl-copy-files-'));
  try {
    const copied = await ctx.backend.copyOut(options.source, temporary, options.preserveTimestamp);
    if (!copied) return { result: 'failed', message: `CopyFiles@2 source folder does not exist: ${options.source}` };
    if (copied.skippedLinks > 0) ctx.warn(`${copied.skippedLinks} symbolic link(s) in ${options.source} were not copied.`);

    const files = listDirectory(temporary, options.preserveTimestamp);
    const selected: ReturnType<typeof listDirectory> = [];
    const destinations = new Set<string>();
    for (const file of files) {
      let matches = false;
      for (const pattern of compiledPatterns) {
        if (pattern.regex.test(file.rel)) matches = !pattern.exclude;
      }
      if (!matches) continue;

      const relative = options.flatten ? path.posix.basename(file.rel) : file.rel;
      const destination = ctx.backend.p.join(options.target, ...relative.split('/'));
      const destinationKey = ctx.backend.os === 'Windows_NT' ? destination.toLowerCase() : destination;
      if (!options.overwrite && (destinations.has(destinationKey) || await ctx.backend.exists(destination))) {
        ctx.log(`Skipping existing file: ${destination}`);
        continue;
      }
      destinations.add(destinationKey);
      selected.push({ ...file, rel: relative });
    }

    ctx.log(`Found ${selected.length} matching file(s)`);
    if (selected.length > 0) {
      await ctx.backend.copyIn(selected, options.target);
      for (const file of selected) {
        ctx.log(`Copied ${file.rel} to ${ctx.backend.p.join(options.target, ...file.rel.split('/'))}`);
      }
    }
    return { result: 'succeeded' };
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}
