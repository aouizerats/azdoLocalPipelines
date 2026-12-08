import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { StepContext } from '../src/context';
import { publish } from '../src/steps/artifacts';
import { extractTar, packBuffer, renameWithRetry } from '../src/workspace';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, createWriteStream: vi.fn(actual.createWriteStream), renameSync: vi.fn(actual.renameSync) };
});

const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
const tmp = realFs.mkdtempSync(path.join(os.tmpdir(), 'azpl-artifact-io-'));

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(fs.createWriteStream).mockReset().mockImplementation(realFs.createWriteStream);
  vi.mocked(fs.renameSync).mockReset().mockImplementation(realFs.renameSync);
});
afterAll(() => realFs.rmSync(tmp, { recursive: true, force: true }));

describe('artifact extraction', () => {
  it('waits for the output stream to close after finish', async () => {
    let releaseClose = () => {};
    let closeReady = () => {};
    const waitingForClose = new Promise<void>((resolve) => { closeReady = resolve; });
    vi.mocked(fs.createWriteStream).mockImplementation((file, options) => {
      const out = realFs.createWriteStream(file, options);
      const destroy = out._destroy.bind(out);
      out._destroy = (error, callback) => destroy(error, (destroyError) => {
        releaseClose = () => callback(destroyError);
        closeReady();
      });
      return out;
    });

    let completed = false;
    const extraction = extractTar(packBuffer('NugetPackage/package.nupkg', 'package'), path.join(tmp, 'extract'), false)
      .then((result) => { completed = true; return result; });
    await waitingForClose;
    try {
      expect(completed).toBe(false);
    } finally {
      releaseClose();
    }
    await expect(extraction).resolves.toEqual({ files: 1, skippedLinks: 0 });
    expect(realFs.readFileSync(path.join(tmp, 'extract', 'NugetPackage', 'package.nupkg'), 'utf8')).toBe('package');
  });

  it('propagates output and input stream errors', async () => {
    vi.mocked(fs.createWriteStream).mockImplementation(() => realFs.createWriteStream(path.join(tmp, 'missing-parent', 'file')));
    await expect(extractTar(packBuffer('file', 'content'), path.join(tmp, 'failed-extract'), false)).rejects.toMatchObject({ code: 'ENOENT' });
    vi.mocked(fs.createWriteStream).mockImplementation(realFs.createWriteStream);
    const failed = Readable.from((async function* () { throw new Error('archive read failed'); })());
    await expect(extractTar(failed, path.join(tmp, 'failed-input'), false)).rejects.toThrow('archive read failed');
  });

  it('closes the output before rejecting a broken archive stream', async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of packBuffer('package.nupkg', 'package')) chunks.push(chunk as Buffer);
    const archive = Buffer.concat(chunks);
    const source = new Readable({
      read() {
        this._read = () => {};
        this.push(archive.subarray(0, 514));
      },
    });
    let releaseClose = () => {};
    let closeReady = () => {};
    const waitingForClose = new Promise<void>((resolve) => { closeReady = resolve; });
    vi.mocked(fs.createWriteStream).mockImplementation((file, options) => {
      const out = realFs.createWriteStream(file, options);
      const destroy = out._destroy.bind(out);
      out._destroy = (error, callback) => destroy(error, (destroyError) => {
        releaseClose = () => callback(destroyError);
        closeReady();
      });
      out.on('open', () => source.destroy(new Error('archive read failed')));
      return out;
    });
    let completed = false;
    const extraction = extractTar(source, path.join(tmp, 'interrupted-extract'), false);
    const result = extraction.catch((error: Error) => { completed = true; return error; });
    await waitingForClose;
    try {
      expect(completed).toBe(false);
    } finally {
      releaseClose();
    }
    await expect(result).resolves.toMatchObject({ message: 'archive read failed' });
  });
});

describe('build artifact publication', () => {
  function context(name: string) {
    const runDir = path.join(tmp, name);
    const emit = vi.fn();
    const ctx: StepContext = {
      backend: {
        paths: { artifacts: 'source' },
        copyOut: async (_source: string, dest: string) => {
          realFs.writeFileSync(path.join(dest, 'package.nupkg'), 'package');
          return { files: 1, skippedLinks: 0 };
        },
      } as StepContext['backend'],
      io: { runDir } as StepContext['io'],
      job: { name: 'job', id: 'job' } as StepContext['job'],
      step: {} as StepContext['step'],
      vars: {} as StepContext['vars'],
      plan: {} as StepContext['plan'],
      settings: {} as StepContext['settings'],
      signal: new AbortController().signal,
      input: () => undefined,
      boolInput: (_name, fallback) => fallback,
      inputs: {},
      expand: (text) => text,
      resolve: (source: string) => source,
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      emit,
      exec: async () => ({ code: 0, sawStderr: false }),
      setVariable: vi.fn(),
      prependPath: vi.fn(),
      addPostStep: vi.fn(),
      jobStatus: () => 'Succeeded',
      findArtifact: () => undefined,
      listArtifacts: () => [],
    };
    return { ctx, runDir, emit };
  }

  it('does not rename the staged artifact until the extracted package closes', async () => {
    let releaseClose = () => {};
    let closeReady = () => {};
    const waitingForClose = new Promise<void>((resolve) => { closeReady = resolve; });
    vi.mocked(fs.createWriteStream).mockImplementation((file, options) => {
      const out = realFs.createWriteStream(file, options);
      const destroy = out._destroy.bind(out);
      out._destroy = (error, callback) => destroy(error, (destroyError) => {
        releaseClose = () => callback(destroyError);
        closeReady();
      });
      return out;
    });
    const { ctx, runDir, emit } = context('extract-and-publish');
    ctx.backend.copyOut = (_source, dest) => extractTar(packBuffer('package.nupkg', 'package'), dest, false);
    const result = publish(ctx, 'source', 'NugetPackage', 'build');
    await waitingForClose;
    try {
      expect(fs.renameSync).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    } finally {
      releaseClose();
    }
    await expect(result).resolves.toEqual({ result: 'succeeded' });
    expect(realFs.readFileSync(path.join(runDir, 'artifacts', 'NugetPackage', 'package.nupkg'), 'utf8')).toBe('package');
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('retries transient rename errors and publishes the staged files once', async () => {
    vi.useFakeTimers();
    const rename = vi.mocked(fs.renameSync);
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      rename.mockImplementationOnce(() => { throw Object.assign(new Error(code), { code }); });
    }
    const { ctx, runDir, emit } = context('retry-success');
    const result = publish(ctx, 'source', 'NugetPackage', 'build');
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual({ result: 'succeeded' });
    expect(rename).toHaveBeenCalledTimes(4);
    expect(realFs.readFileSync(path.join(runDir, 'artifacts', 'NugetPackage', 'package.nupkg'), 'utf8')).toBe('package');
    expect(realFs.readFileSync(path.join(runDir, 'artifact-types', 'NugetPackage'), 'utf8')).toBe('build');
    expect(emit).toHaveBeenCalledTimes(1);
    expect(realFs.readdirSync(path.join(runDir, 'artifacts'))).toEqual(['NugetPackage']);
  });

  describe('rename retry', () => {
    it('only accepts an existing destination when explicitly requested by cache saves', async () => {
      vi.useFakeTimers();
      const destination = path.join(tmp, 'existing-cache');
      realFs.writeFileSync(destination, 'existing');
      const error = Object.assign(new Error('locked'), { code: 'EPERM' });
      vi.mocked(fs.renameSync).mockImplementation(() => { throw error; });
      const strict = expect(renameWithRetry('source', destination)).rejects.toBe(error);
      await vi.runAllTimersAsync();
      await strict;
      const cache = expect(renameWithRetry('source', destination, { existingIsSuccess: true })).resolves.toBeUndefined();
      await vi.runAllTimersAsync();
      await cache;
      expect(fs.renameSync).toHaveBeenCalledTimes(18);
      expect(realFs.readFileSync(destination, 'utf8')).toBe('existing');
    });
  });

  it.each([{ code: 'EPERM', attempts: 9 }, { code: 'EINVAL', attempts: 1 }])(
    'reports $code after $attempts attempts without publishing',
    async ({ code, attempts }) => {
      vi.useFakeTimers();
      const error = Object.assign(new Error(code), { code });
      vi.mocked(fs.renameSync).mockImplementation(() => { throw error; });
      const { ctx, runDir, emit } = context(`failure-${code}`);
      const result = expect(publish(ctx, 'source', 'NugetPackage', 'build')).rejects.toBe(error);
      await vi.runAllTimersAsync();
      await result;
      expect(fs.renameSync).toHaveBeenCalledTimes(attempts);
      expect(realFs.readdirSync(path.join(runDir, 'artifacts'))).toEqual([]);
      expect(realFs.existsSync(path.join(runDir, 'artifact-types', 'NugetPackage'))).toBe(false);
      expect(emit).not.toHaveBeenCalled();
    },
  );
});
