import type { BrowserCodeExecutionState } from './browser-code-runner.ts';

function summarizeActions(actions: string[]) {
  const runs: Array<{ action: string; count: number }> = [];
  for (const action of actions) {
    const last = runs.at(-1);
    if (last?.action === action) last.count += 1;
    else runs.push({ action, count: 1 });
  }
  const omittedRuns = Math.max(0, runs.length - 12);
  return {
    count: actions.length,
    runs: omittedRuns ? [...runs.slice(0, 4), ...runs.slice(-8)] : runs,
    ...(omittedRuns ? { omittedRuns } : {}),
  };
}

export function projectBrowserCodeEvidence(data: Record<string, unknown>) {
  const state = data.executionState as BrowserCodeExecutionState | undefined;
  if (!state || !Array.isArray(state.attemptedActions) || !Array.isArray(state.completedActions)) return data;
  const { attemptedActions, completedActions, ...outcome } = state;
  const sameSequence = attemptedActions.length === completedActions.length
    && attemptedActions.every((action, index) => action === completedActions[index]);
  if (attemptedActions.length < 4 && completedActions.length < 4) return data;
  const compactState = {
    ...outcome,
    completed: summarizeActions(completedActions),
    ...(!sameSequence ? { attempted: summarizeActions(attemptedActions) } : {}),
  };
  if (JSON.stringify(compactState).length >= JSON.stringify(state).length) return data;
  return {
    ...data,
    executionState: compactState,
  };
}
