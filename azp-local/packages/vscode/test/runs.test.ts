import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildGraph, loadConfig, loadPipeline, type RunEvent, type RunMeta } from '@azp-local/core';
import type { FolderState, PipelineEntry, WorkspaceModel } from '../src/model';

const mocks = vi.hoisted(() => ({
  startRun: vi.fn(),
  cancel: vi.fn(),
  information: vi.fn(),
  warning: vi.fn(),
}));

vi.mock('vscode', () => ({
  EventEmitter: class {
    private listeners: Array<(value: never) => void> = [];
    event = (listener: (value: never) => void) => { this.listeners.push(listener); return { dispose() {} }; };
    fire(value: never) { for (const listener of this.listeners) listener(value); }
    dispose() {}
  },
  StatusBarAlignment: { Left: 1 },
  window: {
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    showInformationMessage: mocks.information,
    showWarningMessage: mocks.warning,
  },
  tests: { createTestController: () => ({ dispose() {} }) },
  commands: { executeCommand: vi.fn() },
  workspace: { isTrusted: true, getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }) },
}));

vi.mock('@azp-local/core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@azp-local/core')>(),
  createPlan: (pipeline: { stages: Array<{ jobs: unknown[] }> }) => ({
    jobs: pipeline.stages.flatMap((stage) => stage.jobs.map((job) => ({ job, action: 'run' }))),
  }),
  startRun: mocks.startRun,
}));

vi.mock('@azp-local/engine-local', () => ({
  JobConcurrencyLimiter: class { setLimit() {} },
  LocalEngine: class {},
}));

import { RunController } from '../src/runs';
import { snapshot } from '../src/graphPanel';

describe('RunController history during a run', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps the active run running, cancellable and reopenable while displaying history', async () => {
    const root = path.resolve('workspace');
    const file = path.join(root, 'pipeline.yml');
    const readFile = (name: string) => name === file ? 'steps:\n- script: echo hello\n' : undefined;
    const config = loadConfig(root, readFile);
    const loaded = loadPipeline(file, { workspaceRoot: root, readFile, config });
    const folder = {
      root, name: 'workspace', config,
      store: {
        nextBuildId: () => 1,
        revision: () => 1,
        readPipeline: () => loaded.pipeline,
        readPlan: () => [],
        readEvents: () => [{ type: 'run.finished', result: 'failed', gaps: [], at: 2 }],
        readStepLog: () => 'saved log\n',
      },
    } as unknown as FolderState;
    const entry = { folder, file, loaded };
    const model = {
      folders: [folder],
      onDidChange: () => ({ dispose() {} }),
      load: () => entry,
      inputs: () => ({ variables: {} }),
    } as unknown as WorkspaceModel;
    const context = { asAbsolutePath: (value: string) => value, globalStorageUri: { fsPath: root } };
    let finish!: (value: { result: 'succeeded'; gaps: string[] }) => void;
    const done = new Promise<{ result: 'succeeded'; gaps: string[] }>((resolve) => { finish = resolve; });
    let onEvent!: (event: RunEvent) => void;
    mocks.startRun.mockImplementation((args) => {
      onEvent = args.onEvent;
      return { runId: 'live', done, cancel: mocks.cancel };
    });
    const controller = new RunController(context as never, model);
    const running = controller.start(entry as never, { kind: 'pipeline' });
    const active = controller.shown!;
    const meta = {
      runId: 'past', pipelineFile: file, buildId: 1, buildNumber: '1',
      selection: { kind: 'pipeline' as const }, engine: 'local', startedAt: 1,
    };

    const past = controller.open(folder, meta);
    expect(past?.runId).toBe('past');
    expect(past?.view.result).toBe('failed');
    expect(snapshot(past)).toMatchObject({ runId: 'past', live: false, result: 'failed' });
    expect(controller.running).toBe(true);
    expect(controller.active).toBe(active);
    await controller.start(entry as never, { kind: 'pipeline' });
    expect(mocks.startRun).toHaveBeenCalledOnce();
    expect(mocks.information).toHaveBeenCalledWith(`A run of ${path.relative(root, file)} is already in progress.`);
    onEvent({ type: 'log', jobId: 'job', stepId: 'step', at: 1, line: 'live output', stream: 'out' });
    expect(controller.logText('job', 'step', 'live', root)).toContain('live output');
    expect(controller.logText('job', 'step', 'past', root)).toBe('saved log\n');
    await controller.cancel();
    expect(mocks.cancel).toHaveBeenCalledOnce();
    expect(controller.open(folder, { ...meta, runId: 'live' })).toBe(active);
    expect(snapshot(controller.shown)).toMatchObject({ runId: 'live', live: true });

    controller.open(folder, meta);
    finish({ result: 'succeeded', gaps: [] });
    await running;
    expect(controller.running).toBe(false);
    expect(controller.shown?.runId).toBe('past');
    controller.dispose();
  });

  it('runs different pipeline files concurrently and rejects a duplicate active file', async () => {
    const root = path.resolve('workspace');
    const files = [path.join(root, 'first.yml'), path.join(root, 'second.yml')];
    const readFile = (name: string) => files.includes(name) ? 'steps:\n- script: echo hello\n' : undefined;
    const config = loadConfig(root, readFile);
    const loaded = files.map((file) => loadPipeline(file, { workspaceRoot: root, readFile, config }));
    let buildId = 0;
    const folder = {
      root, name: 'workspace', config,
      store: { nextBuildId: () => ++buildId, revision: () => 1 },
    } as unknown as FolderState;
    const entries = files.map((file, index) => ({ folder, file, loaded: loaded[index] }));
    const model = {
      folders: [folder],
      onDidChange: () => ({ dispose() {} }),
      load: (_folder: FolderState, file: string) => entries.find((entry) => entry.file === file)!,
      inputs: () => ({ variables: {} }),
    } as unknown as WorkspaceModel;
    let runId = 0;
    const finish: Array<() => void> = [];
    mocks.startRun.mockImplementation(() => ({
      runId: `live-${++runId}`,
      done: new Promise((resolve) => finish.push(() => resolve({ result: 'succeeded', gaps: [] }))),
      cancel: mocks.cancel,
    }));
    const controller = new RunController({ asAbsolutePath: (value: string) => value, globalStorageUri: { fsPath: root } } as never, model);

    const first = controller.start(entries[0] as never, { kind: 'pipeline' });
    const second = controller.start(entries[1] as never, { kind: 'pipeline' });
    await controller.start(entries[0] as never, { kind: 'pipeline' });

    expect(mocks.startRun).toHaveBeenCalledTimes(2);
    expect(controller.activeRuns.size).toBe(2);
    expect(mocks.information).toHaveBeenCalledWith(`A run of ${path.relative(root, files[0])} is already in progress.`);
    finish.forEach((complete) => complete());
    await Promise.all([first, second]);
    expect(controller.activeRuns.size).toBe(0);
    controller.dispose();
  });

  it('does not confuse runs with the same id in different folders', () => {
    const first = { root: path.resolve('first'), store: { readStepLog: () => 'first' } } as unknown as FolderState;
    const second = { root: path.resolve('second'), store: { readStepLog: () => 'second' } } as unknown as FolderState;
    const controller = new RunController({} as never, { folders: [first, second], onDidChange: () => ({ dispose() {} }) } as unknown as WorkspaceModel);
    expect(controller.logText('job', 'step', 'same', second.root)).toBe('second');
    controller.dispose();
  });

  it('retains the latest status per pipeline independently of history selection and deletion', () => {
    const root = path.resolve('workspace');
    const files = [path.join(root, 'first.yml'), path.join(root, 'second.yml')];
    const readFile = (name: string) => files.includes(name) ? 'steps:\n- script: echo hello\n' : undefined;
    const config = loadConfig(root, readFile);
    const loaded = files.map((file) => loadPipeline(file, { workspaceRoot: root, readFile, config }));
    let history: RunMeta[] = [
      { runId: 'old', buildId: 1, buildNumber: '1', pipelineFile: files[0], selection: { kind: 'pipeline' }, engine: 'local', startedAt: 1, result: 'failed' },
      { runId: 'new', buildId: 2, buildNumber: '2', pipelineFile: files[0], selection: { kind: 'pipeline' }, engine: 'local', startedAt: 2, result: 'succeeded' },
      { runId: 'other', buildId: 3, buildNumber: '3', pipelineFile: files[1], selection: { kind: 'pipeline' }, engine: 'local', startedAt: 3, result: 'failed' },
    ];
    const listRuns = vi.fn(() => history);
    const folder = {
      root, name: 'workspace', config,
      store: {
        listRuns,
        readPipeline: (id: string) => loaded[id === 'other' ? 1 : 0].pipeline,
        readPlan: () => [{ jobId: 'job', action: 'run' }],
        readEvents: (id: string) => [{ type: 'job.finished', jobId: 'job', result: id === 'new' ? 'succeeded' : 'failed', at: 4 }],
      },
    } as unknown as FolderState;
    const entries: PipelineEntry[] = files.map((file, i) => ({
      folder, file, loaded: loaded[i], graph: buildGraph(loaded[i].pipeline, loaded[i].staticVariables, config),
    }));
    const controller = new RunController({} as never, { folders: [folder], onDidChange: () => ({ dispose() {} }) } as unknown as WorkspaceModel);

    expect(controller.latestFor(entries[0])).toMatchObject({ runId: 'new', view: { result: 'succeeded' } });
    expect(controller.latestFor(entries[1])).toMatchObject({ runId: 'other', view: { result: 'failed' } });
    controller.open(folder, history[0]);
    expect(controller.latestFor(entries[0])?.runId).toBe('new');
    expect(controller.latestFor(entries[1])?.runId).toBe('other');
    expect(listRuns).toHaveBeenCalledTimes(2);

    const active = { ...controller.latestFor(entries[0])!, runId: 'running', live: true };
    controller.activeRuns.add(active);
    expect(controller.latestFor(entries[0])?.runId).toBe('running');
    expect(controller.latestFor(entries[1])?.runId).toBe('other');
    controller.activeRuns.delete(active);

    history = history.filter((run) => run.runId !== 'new');
    controller.forget('new', folder);
    expect(controller.latestFor(entries[0])).toMatchObject({ runId: 'old', view: { result: 'failed' } });
    history = [];
    controller.clearHistory();
    expect(controller.latestFor(entries[0])).toBeUndefined();
    expect(controller.latestFor(entries[1])).toBeUndefined();
    controller.dispose();
  });
});
