import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pseudoterminal, TaskDefinition } from 'vscode';
import { buildGraph, loadConfig, loadPipeline, type JobResult } from '@azp-local/core';
import type { FolderState, WorkspaceModel } from '../src/model';
import type { RunController } from '../src/runs';

const mocks = vi.hoisted(() => ({
  callbacks: [] as Array<(definition: TaskDefinition) => Promise<Pseudoterminal>>,
}));

vi.mock('vscode', () => ({
  EventEmitter: class<T> {
    private listeners: Array<(value: T) => void> = [];
    event = (listener: (value: T) => void) => {
      this.listeners.push(listener);
      return { dispose() {} };
    };
    fire(value: T) { for (const listener of this.listeners) listener(value); }
  },
  Task: class {},
  CustomExecution: class {
    constructor(callback: (definition: TaskDefinition) => Promise<Pseudoterminal>) {
      mocks.callbacks.push(callback);
    }
  },
}));

import { createPipelineTask } from '../src/tasks';

function setup() {
  const root = path.resolve('workspace');
  const file = path.join(root, 'pipeline.yml');
  const readFile = (name: string) => name === file ? 'steps:\n- script: echo hello\n' : undefined;
  const config = loadConfig(root, readFile);
  const loaded = loadPipeline(file, { workspaceRoot: root, readFile, config });
  const folder = { root, name: 'workspace', pipelines: new Map() } as FolderState;
  const entry = { folder, file, loaded, graph: buildGraph(loaded.pipeline, loaded.staticVariables, config) };
  folder.pipelines.set(file, entry);
  const model = {
    folders: [folder],
    entry: (name: string) => name === file ? entry : undefined,
    current: () => entry,
  } satisfies Pick<WorkspaceModel, 'folders' | 'entry' | 'current'>;
  const runs = {
    start: vi.fn<RunController['start']>(),
    cancel: vi.fn<RunController['cancel']>(),
  };
  return { model, runs };
}

async function openTask(definition: TaskDefinition) {
  const terminal = await mocks.callbacks.at(-1)!(definition);
  const output: string[] = [];
  terminal.onDidWrite((text) => output.push(text));
  const closed = new Promise<number | void>((resolve) => terminal.onDidClose!(resolve));
  terminal.open(undefined);
  return { code: await closed, output: output.join('') };
}

describe('azp-local task completion', () => {
  beforeEach(() => { mocks.callbacks.length = 0; });

  it.each([
    [undefined, 3],
    [false, 3],
    [true, 0],
    ['true', 3],
  ])('handles succeededWithGaps with resolved allowGaps=%s as exit %s', async (allowGaps, expected) => {
    const { model, runs } = setup();
    runs.start.mockImplementation(async (_entry, _selection, listener) => {
      listener?.({ type: 'run.finished', result: 'succeededWithGaps', gaps: ['Deploy was not run locally'], at: 1 });
      return 'succeededWithGaps';
    });
    const definition = { type: 'azp-local', pipeline: 'pipeline.yml' };
    createPipelineTask(definition, 2, 'Pipeline', model, runs);
    const outcome = await openTask({ ...definition, allowGaps });
    expect(outcome.code).toBe(expected);
    expect(outcome.output).toContain('Result: succeededWithGaps');
    expect(outcome.output).toContain('did not run as on Azure DevOps: Deploy was not run locally');
  });

  it.each([
    ['succeeded', 0],
    ['succeededWithIssues', 0],
    ['skipped', 0],
    ['failed', 1],
    ['canceled', 1],
    ['unsupported', 1],
    [undefined, 1],
  ] satisfies Array<[JobResult | undefined, number]>)('preserves %s as exit %s even with allowGaps', async (result, expected) => {
    const { model, runs } = setup();
    runs.start.mockResolvedValue(result);
    const definition = { type: 'azp-local', pipeline: 'pipeline.yml', allowGaps: true };
    createPipelineTask(definition, 2, 'Pipeline', model, runs);
    expect((await openTask(definition)).code).toBe(expected);
  });

  it('reports startup errors as failures even with allowGaps', async () => {
    const { model, runs } = setup();
    runs.start.mockRejectedValue(new Error('Could not start the job'));
    const definition = { type: 'azp-local', pipeline: 'pipeline.yml', allowGaps: true };
    createPipelineTask(definition, 2, 'Pipeline', model, runs);
    expect(await openTask(definition)).toEqual({ code: 1, output: 'Could not start the job\r\n' });
  });

  it('waits for the run controller to finish before allowing the next task', async () => {
    const { model, runs } = setup();
    let finish!: (result: JobResult) => void;
    const done = new Promise<JobResult>((resolve) => { finish = resolve; });
    runs.start.mockImplementation((_entry, _selection, listener) => {
      listener?.({ type: 'run.finished', result: 'succeededWithGaps', gaps: ['Deploy was not run locally'], at: 1 });
      return done;
    });
    const definition = { type: 'azp-local', pipeline: 'pipeline.yml', allowGaps: true };
    createPipelineTask(definition, 2, 'Pipeline', model, runs);
    const terminal = await mocks.callbacks.at(-1)!(definition);
    const close = vi.fn();
    terminal.onDidClose!(close);
    const closed = new Promise<number | void>((resolve) => terminal.onDidClose!(resolve));
    terminal.open(undefined);
    expect(runs.start).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    finish('succeededWithGaps');
    expect(await closed).toBe(0);
    expect(close).toHaveBeenCalledExactlyOnceWith(0);
  });
});
