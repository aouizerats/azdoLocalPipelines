import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildGraph, loadConfig, loadPipeline, RunView } from '@azp-local/core';
import type { FolderState, PipelineEntry } from '../src/model';

vi.mock('vscode', () => ({
  EventEmitter: class {
    event = () => ({ dispose() {} });
  },
  TreeItem: class {
    constructor(public label: string, public collapsibleState: number) {}
  },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  ThemeIcon: class {
    constructor(public id: string) {}
  },
  ThemeColor: class {
    constructor(public id: string) {}
  },
  Uri: { file: (file: string) => ({ fsPath: file }) },
  MarkdownString: class {
    constructor(public value: string) {}
    appendText(text: string) {
      this.value += text;
      return this;
    }
  },
}));

import { HistoryTree, PipelinesTree } from '../src/tree';

describe('PipelinesTree', () => {
  it('groups pipelines by non-empty workspace folder and retains their children', () => {
    const makeFolder = (root: string, name: string) => ({ root, name, pipelines: new Map() }) as FolderState;
    const first = makeFolder(path.resolve('first'), 'same-name');
    const second = makeFolder(path.resolve('second'), 'same-name');
    const empty = makeFolder(path.resolve('empty'), 'empty');
    const makeEntry = (folder: FolderState, name: string): PipelineEntry => {
      const file = path.join(folder.root, name);
      const readFile = (requested: string) => requested === file ? 'stages:\n- stage: build\n  jobs: []\n' : undefined;
      const config = loadConfig(folder.root, readFile);
      const loaded = loadPipeline(file, { workspaceRoot: folder.root, readFile, config });
      return { folder, file, loaded, graph: buildGraph(loaded.pipeline, loaded.staticVariables, config) };
    };
    const one = makeEntry(first, 'one.yml');
    const two = makeEntry(first, 'two.yml');
    const three = makeEntry(second, 'three.yml');
    for (const entry of [one, two, three]) entry.folder.pipelines.set(entry.file, entry);
    const model = { folders: [first, second, empty], onDidChange: () => ({ dispose() {} }) };
    const runs = { onDidChange: () => ({ dispose() {} }), latestFor: () => undefined };
    const tree = new PipelinesTree(model, runs);

    const groups = tree.getChildren();
    expect(groups.map((node) => node.kind)).toEqual(['repository', 'repository']);
    expect(tree.getTreeItem(groups[0])).toMatchObject({ label: 'same-name', id: `r:${first.root}`, tooltip: first.root, collapsibleState: 2 });
    expect(tree.getTreeItem(groups[1]).id).not.toBe(tree.getTreeItem(groups[0]).id);
    const pipelines = tree.getChildren(groups[0]);
    expect(pipelines).toEqual([{ kind: 'pipeline', entry: one }, { kind: 'pipeline', entry: two }]);
    expect(tree.getChildren(groups[1])).toEqual([{ kind: 'pipeline', entry: three }]);
    expect(tree.getTreeItem(pipelines[0])).toMatchObject({ label: 'one.yml', id: `p:${one.file}`, contextValue: 'pipeline' });
    expect(tree.getChildren(pipelines[0])).toEqual([{ kind: 'stage', entry: one, stage: one.graph.stages[0] }]);
  });

  it('shows each pipeline’s latest job and step status and opens that pipeline’s log', () => {
    const root = path.resolve('workspace');
    const folder = { root, name: 'workspace', pipelines: new Map() } as FolderState;
    const entries = ['one.yml', 'two.yml'].map((name) => {
      const file = path.join(root, name);
      const readFile = (requested: string) => requested === file ? 'steps:\n- script: echo hello\n' : undefined;
      const config = loadConfig(root, readFile);
      const loaded = loadPipeline(file, { workspaceRoot: root, readFile, config });
      return { folder, file, loaded, graph: buildGraph(loaded.pipeline, loaded.staticVariables, config) };
    });
    const states = entries.map((entry, index) => {
      const job = entry.graph.stages[0].jobs[0];
      const step = job.steps[0];
      const result = index === 0 ? 'failed' : 'succeeded';
      const view = new RunView([{ jobId: job.id, action: 'run' }]);
      view.apply({ type: 'step.finished', jobId: job.id, stepId: step.id, result, at: 1 });
      view.apply({ type: 'job.finished', jobId: job.id, result, at: 2 });
      view.apply({ type: 'run.finished', result, gaps: [], at: 3 });
      return { folder, pipeline: entry.loaded.pipeline, runId: `run-${index}`, live: false, view, logs: new Map<string, string[]>(), selection: 'pipeline' };
    });
    const tree = new PipelinesTree(
      { folders: [folder], onDidChange: () => ({ dispose() {} }) },
      { onDidChange: () => ({ dispose() {} }), latestFor: (entry) => states[entries.indexOf(entry)] },
    );
    for (const [index, entry] of entries.entries()) {
      const pipeline = { kind: 'pipeline' as const, entry };
      const job = tree.getChildren(pipeline)[0];
      const step = tree.getChildren(job)[0];
      expect(tree.getTreeItem(pipeline).description).toContain(`run-${index}`);
      expect(tree.getTreeItem(job).iconPath).toMatchObject({ id: index === 0 ? 'error' : 'pass' });
      expect(tree.getTreeItem(step).command).toEqual({ command: 'azpLocal.openLog', title: 'Open step log', arguments: [step] });
    }
  });

  it.each(['pending', 'running', 'succeeded'] as const)('shows the runtime image when available for a %s job', (state) => {
    const root = path.resolve('workspace');
    const folder = { root, name: 'workspace', pipelines: new Map() } as FolderState;
    const file = path.join(root, 'pipeline.yml');
    const expression = "$[ variables['BACKEND_BUILDER_IMAGE'] ]";
    const readFile = (requested: string) => requested === file ? `jobs:\n- job: Backend\n  container:\n    image: ${expression}\n  steps:\n  - script: echo build\n` : undefined;
    const config = loadConfig(root, readFile);
    const loaded = loadPipeline(file, { workspaceRoot: root, readFile, config });
    const entry = { folder, file, loaded, graph: buildGraph(loaded.pipeline, loaded.staticVariables, config) };
    const job = entry.graph.stages[0].jobs[0];
    const view = new RunView([{ jobId: job.id, action: 'run' }]);
    if (state !== 'pending') view.apply({ type: 'job.started', jobId: job.id, image: 'example/backend:tag', at: 1 });
    if (state === 'succeeded') view.apply({ type: 'job.finished', jobId: job.id, result: state, at: 2 });
    const tree = new PipelinesTree(
      { folders: [folder], onDidChange: () => ({ dispose() {} }) },
      { onDidChange: () => ({ dispose() {} }), latestFor: () => ({
        folder, pipeline: loaded.pipeline, runId: 'run-1', live: state !== 'succeeded', view, logs: new Map(), selection: 'pipeline',
      }) },
    );
    const node = tree.getChildren({ kind: 'pipeline', entry })[0];
    expect(tree.getTreeItem(node).tooltip).toMatchObject({
      value: expect.stringContaining(state === 'pending' ? 'Image pending' : '→ backend'),
    });
    expect(tree.getTreeItem(node).tooltip).toMatchObject({ value: expect.not.stringContaining(expression) });
    if (state !== 'pending') expect(tree.getTreeItem(node).tooltip).toMatchObject({ value: expect.not.stringContaining('example/backend:tag') });
  });

  describe('HistoryTree', () => {
    it('identifies each run by workspace folder and retains its pipeline and actions', () => {
      const roots = [path.resolve('first'), path.resolve('second')];
      const meta = {
        runId: 'run-1',
        buildId: 1,
        buildNumber: '1',
        pipelineFile: path.join(roots[0], 'ci', 'pipeline.yml'),
        selection: { kind: 'pipeline' as const },
        engine: 'local',
        startedAt: 1000,
        finishedAt: 2000,
        result: 'succeeded' as const,
      };
      const folders = roots.map((root, index) => ({
        root,
        name: `workspace-${index + 1}`,
        store: { listRuns: () => [{ ...meta, pipelineFile: path.join(root, 'ci', 'pipeline.yml') }] },
      }) as FolderState);
      const onChange = () => ({ dispose() {} });
      const tree = new HistoryTree(
        { folders, onDidChange: onChange },
        { activeRuns: new Set(), onDidChange: onChange, onDidFinish: onChange },
      );
      const nodes = tree.getChildren();
      expect(nodes).toHaveLength(2);
      for (const [index, node] of nodes.entries()) {
        const item = tree.getTreeItem(node);
        expect(item.description).toMatch(`workspace-${index + 1} · ${path.join('ci', 'pipeline.yml')} · `);
        expect(item.tooltip).toMatchObject({ value: expect.stringContaining(roots[index]) });
        expect(item.contextValue).toBe('run');
        expect(item.command).toEqual({ command: 'azpLocal.openRun', title: 'Open run', arguments: [node] });
      }
    });

    it('marks only the live run in its own workspace when run IDs collide', () => {
      const roots = [path.resolve('first'), path.resolve('second')];
      const folders = roots.map((root) => ({ root, name: path.basename(root) }) as FolderState);
      const file = path.join(roots[0], 'pipeline.yml');
      const readFile = (requested: string) => requested === file ? 'steps:\n- script: echo hello\n' : undefined;
      const config = loadConfig(roots[0], readFile);
      const { pipeline } = loadPipeline(file, { workspaceRoot: roots[0], readFile, config });
      const shown = { folder: folders[0], runId: 'run-0001', pipeline, view: new RunView([]), logs: new Map<string, string[]>(), live: true, selection: 'pipeline' };
      const onChange = () => ({ dispose() {} });
      const tree = new HistoryTree(
        { folders, onDidChange: onChange },
        { activeRuns: new Set([shown]), onDidChange: onChange, onDidFinish: onChange },
      );
      const meta = {
        runId: 'run-0001', buildId: 1, buildNumber: '1', pipelineFile: file,
        selection: { kind: 'pipeline' as const }, engine: 'local', startedAt: 1000, finishedAt: 2000, result: 'succeeded' as const,
      };
      const live = tree.getTreeItem({ folder: { ...folders[0] }, meta: { ...meta, finishedAt: undefined, result: undefined } });
      const other = tree.getTreeItem({ folder: folders[1], meta: { ...meta, pipelineFile: path.join(roots[1], 'pipeline.yml') } });
      const earlier = tree.getTreeItem({ folder: folders[0], meta: { ...meta, runId: 'run-0002' } });

      expect(live.iconPath).toMatchObject({ id: 'sync~spin' });
      expect(live.description).toContain(' · running · ');
      expect(other.iconPath).toMatchObject({ id: 'pass' });
      expect(other.description).not.toContain(' · running · ');
      expect(earlier.iconPath).toMatchObject({ id: 'pass' });
      shown.live = false;
      expect(tree.getTreeItem({ folder: folders[0], meta }).iconPath).toMatchObject({ id: 'pass' });
    });
  });

  it('returns no root nodes for an empty workspace', () => {
    const model = { folders: [], onDidChange: () => ({ dispose() {} }) };
    const runs = { onDidChange: () => ({ dispose() {} }), latestFor: () => undefined };
    expect(new PipelinesTree(model, runs).getChildren()).toEqual([]);
  });
});
