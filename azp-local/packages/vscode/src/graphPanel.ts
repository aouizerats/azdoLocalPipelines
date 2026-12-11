// Hosts the graph webview: one panel per pipeline file, fed by messages only.
import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Selection, SourceRef } from '@azp-local/core';
import { samePath, type PipelineEntry, type WorkspaceModel } from './model';
import { collectProblems } from './problems';
import type { RunController, ShownRun } from './runs';
import type { FromWebview, RunSnapshot, ToWebview } from './webview/protocol';

export function snapshot(run: ShownRun | undefined): RunSnapshot | undefined {
  if (!run) return undefined;
  const { view } = run;
  return {
    runId: run.runId,
    live: run.live,
    selection: run.selection,
    result: view.result,
    buildNumber: view.buildNumber,
    startedAt: view.startedAt,
    finishedAt: view.finishedAt,
    gaps: view.gaps,
    jobs: Object.fromEntries(
      [...view.jobs.values()].map((job) => [
        job.id,
        {
          state: job.state,
          reused: job.reused,
          image: job.image,
          message: job.message,
          container: job.container,
          startedAt: job.startedAt,
          finishedAt: job.finishedAt,
          steps: job.steps.map((step) => ({
            id: step.id,
            displayName: step.displayName,
            state: step.state,
            startedAt: step.startedAt,
            finishedAt: step.finishedAt,
            message: step.message,
            errors: step.issues.filter((i) => i.severity === 'error').length,
            warnings: step.issues.filter((i) => i.severity === 'warning').length,
          })),
        },
      ]),
    ),
    tests: view.tests.map(({ jobId, summary }) => ({
      jobId,
      title: summary.title,
      total: summary.total,
      passed: summary.passed,
      failed: summary.failed,
      skipped: summary.skipped,
      durationMs: summary.durationMs,
      failures: summary.cases.filter((c) => c.outcome === 'failed').map((c) => `${c.suite ? `${c.suite} > ` : ''}${c.name}`),
    })),
    coverage: view.coverage.map(({ jobId, summary }) => ({
      jobId,
      format: summary.format,
      linesCovered: summary.linesCovered,
      linesTotal: summary.linesTotal,
      branchesCovered: summary.branchesCovered,
      branchesTotal: summary.branchesTotal,
    })),
    artifacts: view.artifacts,
    summaries: view.summaries,
  };
}

export interface GraphActions {
  run(entry: PipelineEntry, selection: Selection): void;
  openLog(jobId: string, stepId: string, run: ShownRun | undefined): void;
  reveal(src: SourceRef): void;
  openShell(jobId: string, run: ShownRun | undefined): void;
}

interface GraphPanel {
  panel: vscode.WebviewPanel;
  file: string;
  selected?: ShownRun;
  focus?: string;
}

export class GraphPanels implements vscode.Disposable {
  private readonly panels = new Map<string, GraphPanel>();

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly model: WorkspaceModel,
    private readonly runs: RunController,
    private readonly actions: GraphActions,
  ) {
    model.onDidChange(() => this.refreshAll());
    runs.onDidChange(() => {
      for (const state of this.panels.values()) {
        const entry = this.model.entry(state.file);
        if (entry) this.post(state.panel, { type: 'run', run: snapshot(this.runFor(state, entry)) });
      }
    });
    vscode.workspace.onDidGrantWorkspaceTrust(() => this.refreshAll());
  }

  dispose(): void {
    this.panels.forEach(({ panel }) => panel.dispose());
  }

  private post(panel: vscode.WebviewPanel, message: ToWebview): void {
    void panel.webview.postMessage(message);
  }

  private refreshAll(): void {
    for (const state of this.panels.values()) this.sendModel(state);
  }

  private runFor(state: GraphPanel, entry: PipelineEntry): ShownRun | undefined {
    return state.selected ?? this.runs.latestFor(entry);
  }

  private sendModel(state: GraphPanel, focus?: string): void {
    const entry = this.model.entry(state.file);
    if (!entry) return;
    const run = this.runFor(state, entry);
    const title = `${entry.folder.name} · ${path.relative(entry.folder.root, entry.file)}`;
    state.panel.title = `Graph: ${title}`;
    this.post(state.panel, {
      type: 'model',
      graph: entry.graph,
      title,
      trusted: vscode.workspace.isTrusted,
      problems: collectProblems(entry.folder.root, entry.loaded.pipeline, entry.folder.config),
      run: snapshot(run),
      focus,
      // A finished run is drawn over the current file; say so when the two no longer match.
      stale: !!run && !run.live && JSON.stringify(run.pipeline.stages.map((s) => s.jobs.map((j) => j.id))) !== JSON.stringify(entry.loaded.pipeline.stages.map((s) => s.jobs.map((j) => j.id))),
    });
  }

  show(entry: PipelineEntry, focus?: string, selected?: ShownRun): void {
    const key = entry.file.toLowerCase();
    const existing = this.panels.get(key);
    if (existing) {
      existing.selected = selected;
      existing.focus = focus;
      existing.panel.reveal(undefined, true);
      this.sendModel(existing, focus);
      return;
    }
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const panel = vscode.window.createWebviewPanel('azpLocal.graph', `Graph: ${entry.folder.name} · ${path.relative(entry.folder.root, entry.file)}`, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [media],
    });
    panel.iconPath = vscode.Uri.joinPath(media, 'icon.svg');
    const state: GraphPanel = { panel, file: entry.file, selected, focus };
    this.panels.set(key, state);
    panel.onDidDispose(() => this.panels.delete(key));

    panel.webview.onDidReceiveMessage((message: FromWebview) => {
      const current = this.model.entry(state.file);
      if (!current) return;
      switch (message.type) {
        case 'ready':
          return this.sendModel(state, state.focus);
        case 'source':
          // Only files that belong to this pipeline (and its config file) can be opened from the graph.
          if (current.loaded.pipeline.files.some((f) => samePath(f, message.src.file)) || (current.folder.config.file && samePath(current.folder.config.file, message.src.file))) this.actions.reveal(message.src);
          return;
        case 'log':
          return this.actions.openLog(message.jobId, message.stepId, this.runFor(state, current));
        case 'run':
          state.selected = undefined;
          return this.actions.run(current, message.selection);
        case 'cancel':
          return void this.runs.cancel(this.runFor(state, current));
        case 'shell':
          return this.actions.openShell(message.jobId, this.runFor(state, current));
        case 'reveal': {
          const target = path.resolve(message.path);
          if (path.relative(current.folder.store.root, target).startsWith('..')) return; // only inside the run store
          const uri = vscode.Uri.file(target);
          if (message.kind === 'summary') void vscode.commands.executeCommand('markdown.showPreview', uri);
          else void vscode.commands.executeCommand('revealFileInOS', uri);
          return;
        }
        case 'command': {
          if (message.command === 'rerunFailed') {
            const run = this.runFor(state, current);
            const meta = run && run.folder.store.readMeta(run.runId);
            if (!run || !meta) {
              void vscode.window.showWarningMessage('The run is no longer available to re-run.');
              return;
            }
            void vscode.commands.executeCommand('azpLocal.rerunFailed', { folder: run.folder, meta });
            return;
          }
          const commands = { expand: 'azpLocal.expand', doctor: 'azpLocal.doctor', setInputs: 'azpLocal.setInputs' } as const;
          const command = commands[message.command];
          if (command) void vscode.commands.executeCommand(command, entry.file);
          return;
        }
      }
    });

    const nonce = crypto.randomBytes(16).toString('base64');
    const { webview } = panel;
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'graph.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'graph.js'));
    // No remote content, no inline script or style: the page is static and filled in through messages.
    webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Pipeline graph</title>
</head>
<body>
<div id="app">Loading pipeline graph…</div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;

  }
}
