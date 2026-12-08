import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildGraph, loadConfig, loadPipeline } from '@azp-local/core';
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
  Uri: { file: (file: string) => ({ fsPath: file }) },
  MarkdownString: class {
    constructor(public value: string) {}
  },
}));

import { PipelinesTree } from '../src/tree';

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
    const runs = { onDidChange: () => ({ dispose() {} }), for: () => undefined };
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

  it('returns no root nodes for an empty workspace', () => {
    const model = { folders: [], onDidChange: () => ({ dispose() {} }) };
    const runs = { onDidChange: () => ({ dispose() {} }), for: () => undefined };
    expect(new PipelinesTree(model, runs).getChildren()).toEqual([]);
  });
});
