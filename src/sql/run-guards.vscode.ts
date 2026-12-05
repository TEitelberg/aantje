import * as vscode from 'vscode';
import { groupedPlural, plural } from '../shell/numbers';
import type { GuardUi, UnfilteredQuestion } from './run-guards';

/** The questions of `run-guards.ts` in VS Code. */
export function guardUi(): GuardUi {
  return {
    async confirmUnfilteredWrite(question) {
      const once = 'Run Anyway';
      const always = 'Run Anyway for This Session';
      const choice = await vscode.window.showWarningMessage(
        unfilteredMessage(question),
        { modal: true, detail: unfilteredDetail(question) },
        once,
        always,
      );
      return choice === once ? 'run' : choice === always ? 'session' : 'cancel';
    },
    askCommitMessage,
  };
}

interface MessageItem extends vscode.QuickPickItem {
  /** The item of the typed text; the others are last messages. */
  readonly typed?: boolean;
}

/**
 * The commit message in a quick pick: the field starts empty and Enter on it runs without a message; a typed text is
 * the first item, the last messages of the connection follow. Escape cancels the run.
 */
function askCommitMessage(recent: readonly string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    const pick = vscode.window.createQuickPick<MessageItem>();
    pick.title = 'Commit message (optional)';
    pick.placeholder =
      'The message of the snapshots of this run. Empty runs without one; Escape cancels the run.';
    pick.ignoreFocusOut = true;
    const itemsFor = (typed: string): MessageItem[] => [
      typed === ''
        ? { label: 'Run without a commit message', typed: true, alwaysShow: true }
        : { label: typed, description: 'commit message', typed: true, alwaysShow: true },
      ...recent
        .filter((message) => message !== typed)
        .map((message): MessageItem => ({ label: message, description: 'recent' })),
    ];
    pick.items = itemsFor('');
    pick.onDidChangeValue((value) => (pick.items = itemsFor(value.trim())));
    let answer: string | undefined;
    pick.onDidAccept(() => {
      const [item] = pick.selectedItems;
      answer = !item || item.typed ? pick.value.trim() : item.label;
      pick.hide();
    });
    pick.onDidHide(() => {
      pick.dispose();
      resolve(answer);
    });
    pick.show();
  });
}

function unfilteredMessage(question: UnfilteredQuestion): string {
  if (question.keyword === 'DROP') return dropMessage(question);
  const { keyword, target, rows } = question;
  const hit = rows === undefined ? 'all rows' : `all ${groupedPlural(rows, 'row')}`;
  if (keyword === 'TRUNCATE') return `TRUNCATE removes ${hit} of ${target}.`;
  return `${keyword} without WHERE ${keyword === 'DELETE' ? 'removes' : 'changes'} ${hit} of ${target}.`;
}

function dropMessage(question: UnfilteredQuestion & { readonly keyword: 'DROP' }): string {
  const { object, target, rows, contents } = question;
  const drops = `DROP ${object} drops ${target}`;
  if (object === 'TABLE') {
    return `${drops} with ${rows === undefined ? 'all its rows' : `its ${groupedPlural(rows, 'row')}`}.`;
  }
  if (object !== 'SCHEMA') return `${drops}.`;
  if (!contents) return `${drops} with all that it holds.`;
  const counts = [
    [contents.tables, 'table'],
    [contents.views, 'view'],
    [contents.macros, 'macro'],
  ] as const;
  const held = counts.filter(([value]) => value > 0).map(([value, one]) => groupedPlural(value, one));
  if (held.length === 0) return `${drops}, which is empty.`;
  const last = held.pop() ?? '';
  return `${drops}, which holds ${held.length === 0 ? last : `${held.join(', ')} and ${last}`}.`;
}

// The way back that DuckLake keeps, until the snapshot before the statement is expired. Another catalog (an attached
// database, a temporary table, the tables of a module) keeps none, and the question names none.
function wayBack(question: UnfilteredQuestion): string | undefined {
  if (question.lake !== true) return undefined;
  if (question.keyword !== 'DROP') {
    return 'DuckLake keeps the old snapshot: Restore Table to Snapshot... brings the rows back until the snapshot is expired.';
  }
  if (question.object === 'SCHEMA') {
    return 'DuckLake keeps the old snapshot: what the schema holds can be read at it with AT (VERSION => n) until the snapshot is expired, but no command of aantje creates a dropped schema again.';
  }
  return 'DuckLake keeps the old snapshot: Restore Dropped Object... on its schema creates it again until the snapshot is expired.';
}

function unfilteredDetail(question: UnfilteredQuestion): string {
  const { ran } = question;
  return [ran > 0 ? `${plural(ran, 'statement')} of this run ran before it.` : undefined, wayBack(question)]
    .filter((line) => line !== undefined)
    .join('\n\n');
}
