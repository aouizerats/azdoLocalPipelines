import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { StepContext } from '../src/context';
import type { FileEntry } from '../src/workspace';
import { copyFiles } from '../src/steps/copy';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'azpl-copy-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('CopyFiles@2', () => {
  it('copies selected files without requiring Node.js in the job container', async () => {
    let copiedFiles: FileEntry[] = [];
    let copiedTarget = '';
    const sourceMtime = new Date('2020-01-02T03:04:05.000Z');
    const exec = vi.fn(async () => ({ code: 127, sawStderr: true }));
    const backend: StepContext['backend'] = {
      kind: 'host',
      os: 'Linux',
      arch: 'X64',
      label: 'host',
      basePath: '',
      pathDelimiter: ':',
      p: path.posix,
      paths: {
        workspace: '/workspace',
        sources: '/workspace/s',
        artifacts: '/workspace/a',
        binaries: '/workspace/b',
        temp: '/workspace/temp',
        tools: '/workspace/tools',
      },
      prepare: vi.fn(async () => {}),
      exec: vi.fn(async () => 127),
      mkdirp: vi.fn(async () => {}),
      exists: vi.fn(async () => false),
      isDirectory: vi.fn(async () => true),
      writeFile: vi.fn(async () => {}),
      readFile: vi.fn(async () => undefined),
      copyOut: vi.fn(async (_source: string, destination: string, preserveTimestamps?: boolean) => {
        const kept = path.join(destination, 'keep.ts');
        fs.writeFileSync(kept, 'kept');
        if (preserveTimestamps) fs.utimesSync(kept, sourceMtime, sourceMtime);
        fs.mkdirSync(path.join(destination, 'nested'), { recursive: true });
        fs.writeFileSync(path.join(destination, 'nested', 'skip.ts'), 'excluded');
        fs.writeFileSync(path.join(destination, 'notes.txt'), 'not selected');
        return { files: 3, skippedLinks: 0 };
      }),
      copyIn: vi.fn(async (files: FileEntry[], destination: string) => {
        copiedFiles = files;
        copiedTarget = destination;
      }),
      listFiles: vi.fn(async () => []),
      cacheSave: vi.fn(async () => false),
      cacheRestore: vi.fn(async () => false),
      dispose: vi.fn(async () => undefined),
    };
    const inputs = {
      SourceFolder: 'client',
      Contents: '**/*.ts\n!**/skip.ts',
      TargetFolder: 'output',
      preserveTimestamp: 'true',
    };
    const ctx: StepContext = {
      backend,
      io: {} as StepContext['io'],
      job: {} as StepContext['job'],
      step: {} as StepContext['step'],
      vars: {} as StepContext['vars'],
      plan: {} as StepContext['plan'],
      settings: {} as StepContext['settings'],
      signal: new AbortController().signal,
      input: (name, ...aliases) => {
        const key = Object.keys(inputs).find((candidate) => [name, ...aliases].some((value) => value.toLowerCase() === candidate.toLowerCase()));
        return key ? inputs[key as keyof typeof inputs] : undefined;
      },
      boolInput: (name, fallback) => {
        const value = Object.entries(inputs).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
        return value === undefined ? fallback : value.toLowerCase() === 'true';
      },
      inputs,
      expand: (text) => text,
      resolve: (target, base = '/workspace/s') => path.posix.resolve(base, target),
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      emit: vi.fn(),
      exec,
      setVariable: vi.fn(),
      prependPath: vi.fn(),
      addPostStep: vi.fn(),
      jobStatus: () => 'Succeeded',
      findArtifact: () => undefined,
      listArtifacts: () => [],
    };

    await expect(copyFiles(ctx)).resolves.toEqual({ result: 'succeeded' });
    expect(exec).not.toHaveBeenCalled();
    expect(copiedTarget).toBe('/workspace/s/output');
    expect(copiedFiles.map((file) => file.rel)).toEqual(['keep.ts']);
    expect(copiedFiles[0].mtime?.getTime()).toBe(sourceMtime.getTime());
  });
});
