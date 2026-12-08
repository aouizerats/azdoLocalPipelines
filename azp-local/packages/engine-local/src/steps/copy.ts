import picomatch from 'picomatch';
import type { StepContext, StepOutcome } from '../context';

const COPY_SCRIPT = String.raw`
const fs = require('fs');
const path = require('path');
const options = JSON.parse(process.env.AZP_COPY_OPTIONS);
const patterns = options.patterns.map(({ source, flags, exclude }) => ({ regex: new RegExp(source, flags), exclude }));
const files = [];
function walk(dir, relative, ancestors) {
  const real = fs.realpathSync(dir);
  if (ancestors.has(real)) throw new Error('Directory symlink cycle: ' + dir);
  const next = new Set(ancestors).add(real);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    const rel = relative ? relative + '/' + entry.name : entry.name;
    const stat = fs.statSync(file);
    if (stat.isDirectory()) walk(file, rel, next);
    else if (stat.isFile()) {
      let selected = false;
      for (const pattern of patterns) {
        if (pattern.regex.test(rel)) selected = !pattern.exclude;
      }
      if (selected) files.push({ file, rel, stat });
    }
  }
}
walk(options.source, '', new Set());
console.log('Found ' + files.length + ' matching file(s)');
for (const item of files) {
  const target = path.join(options.target, options.flatten ? path.basename(item.rel) : item.rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.copyFileSync(item.file, target, options.overwrite ? 0 : fs.constants.COPYFILE_EXCL);
  } catch (error) {
    if (!options.overwrite && error.code === 'EEXIST') {
      console.log('Skipping existing file: ' + target);
      continue;
    }
    throw error;
  }
  if (options.preserveTimestamp) fs.utimesSync(target, item.stat.atime, item.stat.mtime);
  console.log('Copied ' + item.rel + ' to ' + target);
}
`;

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
  const result = await ctx.exec(['node', '-e', COPY_SCRIPT], { env: { AZP_COPY_OPTIONS: JSON.stringify(options) } });
  return result.code === 0 ? { result: 'succeeded' } : { result: 'failed', message: `CopyFiles@2 failed with exit code ${result.code}.` };
}
