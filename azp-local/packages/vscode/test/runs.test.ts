import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, loadPipeline, type RunEvent } from '@azp-local/core';
import type { FolderState, WorkspaceModel } from '../src/model';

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

vi.mock('@azp-local/engine-local', () => ({ LocalEngine: class {} }));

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
    expect(mocks.warning).toHaveBeenCalledWith('A local run is already in progress.', 'Cancel it');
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

  it('does not confuse runs with the same id in different folders', () => {
    const first = { root: path.resolve('first'), store: { readStepLog: () => 'first' } } as unknown as FolderState;
    const second = { root: path.resolve('second'), store: { readStepLog: () => 'second' } } as unknown as FolderState;
    const controller = new RunController({} as never, { folders: [first, second] } as WorkspaceModel);
    expect(controller.logText('job', 'step', 'same', second.root)).toBe('second');
    controller.dispose();
  });
});
