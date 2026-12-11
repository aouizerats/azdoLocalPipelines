import * as path from 'node:path';
import * as vscode from 'vscode';
import { selectByName } from '@azp-local/core';
import { samePath, type PipelineEntry, type WorkspaceModel } from './model';
import type { RunController } from './runs';

export function createPipelineTask(
  definition: vscode.TaskDefinition,
  scope: vscode.WorkspaceFolder | vscode.TaskScope,
  name: string,
  model: Pick<WorkspaceModel, 'folders' | 'entry' | 'current'>,
  runs: Pick<RunController, 'start' | 'cancel'>,
): vscode.Task {
  return new vscode.Task(
    definition,
    scope,
    name,
    'azp-local',
    new vscode.CustomExecution(async (resolved): Promise<vscode.Pseudoterminal> => {
      const write = new vscode.EventEmitter<string>();
      const close = new vscode.EventEmitter<number>();
      let cancelEntry: PipelineEntry | undefined;
      return {
        onDidWrite: write.event,
        onDidClose: close.event,
        close: () => { if (cancelEntry) void runs.cancel(cancelEntry); },
        open: async () => {
          const say = (text: string) => write.fire(`${text.replace(/\r?\n/g, '\r\n')}\r\n`);
          try {
            const folder = typeof scope === 'object' ? model.folders.find((f) => samePath(f.root, scope.uri.fsPath)) : model.folders[0];
            const wanted = typeof resolved.pipeline === 'string' && folder ? path.resolve(folder.root, resolved.pipeline) : undefined;
            const entry = wanted ? model.entry(wanted) : folder && folder.pipelines.size === 1 ? [...folder.pipelines.values()][0] : model.current();
            if (!entry) throw new Error("No pipeline to run. Set 'pipeline' in the task to the file to run.");
            cancelEntry = entry;
            const selection = selectByName(entry.loaded.pipeline, { stage: resolved.stage, job: resolved.job });
            const names = new Map(entry.loaded.pipeline.stages.flatMap((s) => s.jobs).map((j) => [j.id, j.displayName]));
            const result = await runs.start(entry, selection, (event) => {
              if (event.type === 'log') say(`${names.get(event.jobId) ?? event.jobId} | ${event.line}`);
              else if (event.type === 'step.finished') say(`${names.get(event.jobId) ?? event.jobId} > ${event.stepId}: ${event.result}${event.message ? ` (${event.message})` : ''}`);
              else if (event.type === 'job.finished') say(`${names.get(event.jobId) ?? event.jobId}: job ${event.result}`);
              else if (event.type === 'run.finished') {
                say(`\nResult: ${event.result}`);
                for (const gap of event.gaps) say(`  did not run as on Azure DevOps: ${gap}`);
              }
            });
            close.fire(result === 'succeeded' || result === 'succeededWithIssues' || result === 'skipped' ? 0 : result === 'succeededWithGaps' ? (resolved.allowGaps === true ? 0 : 3) : 1);
          } catch (err) {
            say((err as Error).message);
            close.fire(1);
          }
        },
      };
    }),
  );
}
