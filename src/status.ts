import { withEnvironment } from './connections/environment';
import type { ConnectionEnvironment } from './connections/environment';
import { plainFacts } from './tree/format';
import type { ConnectionState } from './tree/refs';

/** The tree's state of one connection, plus the name to show. */
export interface StatusBarState extends ConnectionState {
  readonly connectionName: string;
  /** The profile is read-only: the duck of the item has a padlock. */
  readonly readOnly?: boolean;
  /** The environment of the connection: its label follows the name. */
  readonly environment?: ConnectionEnvironment;
}

/** The duck of a status bar item, with the padlock of the explorer icon in its bottom right corner for a read-only connection. */
export const duckIcon = (readOnly: boolean | undefined): string =>
  readOnly === true ? '$(aantje-duck-locked)' : '$(aantje-duck)';

interface StatusBarContent {
  /** May contain codicons (`$(name)`). */
  readonly text: string;
  readonly tooltip: string;
}

/** Text and tooltip of the status bar item; the caller decides whether a connection shows. */
export function statusBarContent(state: StatusBarState): StatusBarContent {
  const name = state.connectionName;
  const shown = withEnvironment(name, state.environment);
  switch (state.status) {
    case 'connecting':
      return { text: `$(sync~spin) ${shown} · connecting…`, tooltip: `Connecting to ${name}…` };
    case 'disconnected':
      return { text: `$(debug-disconnect) ${shown} · disconnected`, tooltip: `${name} is not connected.` };
    case 'error':
      return {
        text: `$(error) ${shown} · connection failed`,
        tooltip: `The connection to ${name} failed. See the "aantje" output channel for details.`,
      };
    case 'connected':
      return connectedContent(shown, state);
  }
}

/** The connection for node-less commands: the one in use unless disconnected, else the first open, else the first. */
export function activeProfile<Profile extends { readonly id: string }>(
  profiles: readonly Profile[],
  inUse: string | undefined,
  statusOf: (profile: Profile) => ConnectionState['status'],
): Profile | undefined {
  return (
    profiles.find((profile) => profile.id === inUse && statusOf(profile) !== 'disconnected') ??
    profiles.find((profile) => statusOf(profile) === 'connected') ??
    profiles[0]
  );
}

function connectedContent(name: string, state: StatusBarState): StatusBarContent {
  if (state.plain) {
    // A DuckDB database without DuckLake has no snapshot to select (#512).
    return {
      text: [`${duckIcon(state.readOnly)} ${name}`, ...plainFacts(state.plain)].join(' · '),
      tooltip: `${name}: a DuckDB database without DuckLake${state.plain.inMemory ? ', in memory' : ''}.`,
    };
  }
  const latest = state.latestSnapshot === undefined ? '' : ` (@${state.latestSnapshot})`;
  const version = state.specVersion === undefined ? [] : [`DuckLake ${state.specVersion}`];
  const [shown, tooltip] =
    state.snapshot === 'latest'
      ? [`latest${latest}`, `Following the latest snapshot${latest}`]
      : [
          `@${state.snapshot} (pinned)`,
          `Pinned to snapshot @${state.snapshot}, not following the latest${latest}`,
        ];
  return {
    text: [`${duckIcon(state.readOnly)} ${name}`, ...version, shown].join(' · '),
    tooltip: `Select snapshot. ${tooltip}.`,
  };
}
