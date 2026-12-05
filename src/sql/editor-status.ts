// The status bar item and the session menu of a SQL editor, as text.
import { withEnvironment } from '../connections/environment';
import type { ConnectionEnvironment } from '../connections/environment';
import { duckIcon } from '../status';
import type { SessionMode, TransactionState } from './session';

/** What a SQL document without a connection offers in the status bar and in its first CodeLens (#139). */
export const CONNECT_TO_DUCKLAKE = 'Connect to DuckLake';

/** The status bar text of a SQL editor without a connection: a click selects one. */
export const connectStatusContent = (): { text: string; tooltip: string } => ({
  text: `$(aantje-duck) ${CONNECT_TO_DUCKLAKE}`,
  tooltip: 'This SQL has no DuckLake connection. Click to select the connection that runs it.',
});

/**
 * The status bar text of an associated editor, e.g. `$(aantje-duck) Fixture · read/write`, plus the transaction state. A
 * connection whose profile is read-only has the padlock on its duck, whatever the mode of this session; the label of its
 * environment follows its name (`Fixture · prod · read/write`).
 */
export function queryStatusContent(state: {
  readonly connectionName: string;
  readonly mode: SessionMode;
  readonly inTransaction: TransactionState;
  readonly readOnly?: boolean;
  readonly environment?: ConnectionEnvironment;
}): { text: string; tooltip: string } {
  const mode = state.mode === 'read-only' ? 'read-only' : 'read/write';
  const transaction = state.inTransaction === 'none' ? '' : ` · transaction ${state.inTransaction}`;
  const note =
    state.inTransaction === 'none'
      ? ''
      : ` A transaction is ${state.inTransaction}; closing the editor rolls it back.`;
  return {
    text: `${duckIcon(state.readOnly)} ${withEnvironment(state.connectionName, state.environment)} · ${mode}${transaction}`,
    tooltip: `The SQL session of this editor runs on ${state.connectionName} (${mode}).${note} Click for the session menu.`,
  };
}

type QueryMenuAction = 'select' | 'toggle' | 'cancel' | 'close' | 'environment';

/** The menu entries behind the editor's status bar item. */
export function queryMenuItems(state: {
  readonly mode: SessionMode;
  readonly switchable: boolean;
  readonly running: boolean;
  readonly sessionOpen: boolean;
}): { label: string; action: QueryMenuAction }[] {
  return [
    { label: 'Select Connection...', action: 'select' as const },
    ...(state.switchable
      ? [
          {
            label:
              state.mode === 'read-only' ? 'Switch to a Read/Write Session' : 'Switch to a Read-only Session',
            action: 'toggle' as const,
          },
        ]
      : []),
    ...(state.running ? [{ label: 'Cancel Query', action: 'cancel' as const }] : []),
    ...(state.sessionOpen && !state.running ? [{ label: 'Close Session', action: 'close' as const }] : []),
    { label: 'Set Environment of Document...', action: 'environment' as const },
  ];
}
