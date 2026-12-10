import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildGraph, loadConfig, loadPipeline, RunView } from '@azp-local/core';
import type { FolderState, PipelineEntry, WorkspaceModel } from '../src/model';
import type { RunController, ShownRun } from '../src/runs';
import type { FromWebview, ToWebview } from '../src/webview/protocol';

const mocks = vi.hoisted(() => ({ panels: [] as TestPanel[] }));

class TestPanel {
  constructor(public title: string) {
    Object.defineProperty(this.webview, 'html', { set: () => this.receive?.({ type: 'ready' }) });
  }
  messages: ToWebview[] = [];
  receive?: (message: FromWebview) => void;
  webview = {
    cspSource: 'test',
    asWebviewUri: (uri: string) => uri,
    postMessage: (message: ToWebview) => { this.messages.push(message); return Promise.resolve(true); },
    onDidReceiveMessage: (listener: (message: FromWebview) => void) => { this.receive = listener; },
    set html(_html: string) {},
  };
  onDidDispose() {}
  reveal() {}
  dispose() {}
}

vi.mock('vscode', () => ({
  Uri: { joinPath: (...parts: string[]) => path.join(...parts), file: (file: string) => file },
  ViewColumn: { Beside: 2 },
  window: {
    createWebviewPanel: (_type: string, title: string) => {
      const panel = new TestPanel(title);
      mocks.panels.push(panel);
      return panel;
    },
  },
  workspace: { isTrusted: true, onDidGrantWorkspaceTrust: () => ({ dispose() {} }) },
  commands: { executeCommand: vi.fn() },
}));

import { GraphPanels } from '../src/graphPanel';

describe('GraphPanels', () => {
  it('initializes each panel and keeps its run and log actions independent', () => {
    mocks.panels.length = 0;
    const root = path.resolve('workspace');
    const files = ['first.yml', 'second.yml'].map((name) => path.join(root, name));
    const readFile = (file: string) => files.includes(file) ? 'steps:\n- script: echo hello\n' : undefined;
    const config = loadConfig(root, readFile);
    const folder = { root, name: 'workspace', config } as FolderState;
    const entries: PipelineEntry[] = files.map((file) => {
      const loaded = loadPipeline(file, { workspaceRoot: root, readFile, config });
      return { folder, file, loaded, graph: buildGraph(loaded.pipeline, loaded.staticVariables, config) };
    });
    const makeRun = (entry: PipelineEntry, runId: string, live: boolean): ShownRun => ({
      folder, pipeline: entry.loaded.pipeline, runId, live, selection: 'pipeline', view: new RunView(), logs: new Map(),
    });
    const active = makeRun(entries[0], 'active', true);
    const other = makeRun(entries[1], 'other', false);
    const past = makeRun(entries[0], 'past', false);
    const latest = new Map([[files[0], active], [files[1], other]]);
    let update = () => {};
    const model = {
      entry: (file: string) => entries.find((entry) => entry.file === file),
      onDidChange: () => ({ dispose() {} }),
    } as unknown as WorkspaceModel;
    const runs = {
      latestFor: (entry: PipelineEntry) => latest.get(entry.file),
      onDidChange: (listener: () => void) => { update = listener; return { dispose() {} }; },
    } as unknown as RunController;
    const actions = { run: vi.fn(), openLog: vi.fn(), reveal: vi.fn(), openShell: vi.fn() };
    const panels = new GraphPanels({ extensionUri: root } as never, model, runs, actions);

    panels.show(entries[0]);
    panels.show(entries[1]);
    const [first, second] = mocks.panels;
    expect(first.receive).toBeDefined();
    expect(second.receive).toBeDefined();
    expect(first.title).toBe('Graph: workspace · first.yml');
    expect(second.title).toBe('Graph: workspace · second.yml');
    expect(first.messages.at(-1)).toMatchObject({ type: 'model', title: 'workspace · first.yml', graph: entries[0].graph, run: { runId: 'active', live: true } });
    expect(second.messages.at(-1)).toMatchObject({ type: 'model', title: 'workspace · second.yml', graph: entries[1].graph, run: { runId: 'other' } });

    panels.show(entries[0], undefined, past);
    update();
    expect(first.messages.at(-1)).toMatchObject({ type: 'run', run: { runId: 'past' } });
    expect(second.messages.at(-1)).toMatchObject({ type: 'run', run: { runId: 'other' } });
    second.receive!({ type: 'log', jobId: 'job', stepId: 'step' });
    expect(actions.openLog).toHaveBeenCalledWith('job', 'step', other);
    first.receive!({ type: 'shell', jobId: 'job' });
    expect(actions.openShell).toHaveBeenCalledWith('job', past);

    panels.show(entries[0], 'new-focus');
    expect(first.messages.at(-1)).toMatchObject({ type: 'model', run: { runId: 'active', live: true } });
    first.receive!({ type: 'ready' });
    expect(first.messages.at(-1)).toMatchObject({ type: 'model', focus: 'new-focus', run: { runId: 'active' } });
    panels.dispose();
  });
});
