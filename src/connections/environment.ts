import { AantjeError } from '../errors';
import { isObject } from '../guards';
import type { PickItem, WizardUi } from './ports';

// The environment of a connection (#511): a label such as `prod` and a colour of the theme, on the connection in the
// tree, on the tabs of its SQL documents and in its status bar items. Only a marking: it changes no behaviour. This
// module is part of the webview bundles (through `profile.ts`): no Node.js, no VS Code.

/** The colours of an environment: the chart colours of the theme, which fit light, dark and high contrast themes. */
export const ENVIRONMENT_COLORS = [
  'charts.red',
  'charts.orange',
  'charts.yellow',
  'charts.green',
  'charts.blue',
  'charts.purple',
] as const;

export type EnvironmentColor = (typeof ENVIRONMENT_COLORS)[number];

export interface ConnectionEnvironment {
  readonly label: string;
  readonly color?: EnvironmentColor;
}

/** The labels that Add Connection and Edit Connection offer; any other text can be typed. */
export const OFFERED_LABELS: readonly string[] = ['dev', 'test', 'staging', 'prod'];

// Control and invisible format characters (bidi overrides, zero-width joiners) and line separators: they could reorder
// what is shown around the label.
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export function isEnvironmentColor(value: unknown): value is EnvironmentColor {
  return typeof value === 'string' && (ENVIRONMENT_COLORS as readonly string[]).includes(value);
}

/** The label of an environment: not empty, and without control or invisible characters. */
export function validateEnvironmentLabel(value: string): string | undefined {
  if (value.trim() === '') return 'Enter the name of the environment, for example qa.';
  return INVISIBLE.test(value)
    ? 'The name of the environment must not contain control or invisible characters.'
    : undefined;
}

/** The `environment` of an entry of `aantje.connections`; an environment that breaks a rule throws `INVALID_PROFILE`. */
export function parseEnvironment(raw: unknown): { environment?: ConnectionEnvironment } {
  if (raw === undefined) return {};
  if (!isObject(raw) || typeof raw.label !== 'string') {
    throw invalid(
      '"environment" must be an object with a "label", for example { "label": "prod", "color": "charts.red" }.',
    );
  }
  const message = validateEnvironmentLabel(raw.label);
  if (message !== undefined) throw invalid(`"environment": ${message}`);
  const { color } = raw;
  if (color !== undefined && !isEnvironmentColor(color)) {
    throw invalid(`"environment.color" must be one of ${ENVIRONMENT_COLORS.join(', ')}.`);
  }
  return { environment: { label: raw.label.trim(), ...(color === undefined ? {} : { color }) } };
}

/** What the setting holds of the environment of a profile: an explicit field list, as for the rest of the entry. */
export function environmentEntry(environment: ConnectionEnvironment | undefined): {
  environment?: Record<string, string>;
} {
  return environment === undefined
    ? {}
    : {
        environment: {
          label: environment.label,
          ...(environment.color === undefined ? {} : { color: environment.color }),
        },
      };
}

/**
 * The badge on the tab of a SQL document of the connection. A file decoration holds at most two characters, so the
 * badge is the first two letters or digits of the label, in capitals (`PR` for `prod`); undefined when it has none.
 */
export function environmentBadge(label: string): string | undefined {
  const letters = Array.from(label.toUpperCase()).filter((char) => /[\p{L}\p{N}]/u.test(char));
  return letters.length === 0 ? undefined : letters.slice(0, 2).join('');
}

/** The connection name with its environment, as the status bar items show it: `Sales · prod`. */
export function withEnvironment(name: string, environment: ConnectionEnvironment | undefined): string {
  return environment === undefined ? name : `${name} · ${environment.label}`;
}

/** The decoration of a SQL document of a connection with an environment: the colour on its title, the badge, the label. */
export function documentDecoration(
  environment: ConnectionEnvironment | undefined,
  connectionName: string,
): { readonly color?: EnvironmentColor; readonly badge?: string; readonly tooltip: string } | undefined {
  if (environment === undefined) return undefined;
  const badge = environmentBadge(environment.label);
  return {
    ...(environment.color === undefined ? {} : { color: environment.color }),
    ...(badge === undefined ? {} : { badge }),
    tooltip: `${connectionName} · ${environment.label}`,
  };
}

// The questions of the wizard.

/** The question of the environment, the last of Add Connection and Edit Connection. */
export const ENVIRONMENT_PROMPT = 'Environment of the connection (only a marking, it changes nothing)';

/** The answer of the label question that asks for a text of the user's own; no label can be it (no control characters). */
const OTHER = '\u0000';

/** The answers of the environment questions: the label (empty for none) and the colour (empty for none). */
export interface EnvironmentAnswers {
  environment: string;
  environmentColor: string;
}

/** What the questions start with: the environment of the edited profile, else none. */
export function environmentAnswers(environment: ConnectionEnvironment | undefined): EnvironmentAnswers {
  return { environment: environment?.label ?? '', environmentColor: environment?.color ?? '' };
}

/** The environment that the answers describe; an empty label is none, and an unknown colour none. */
export function environmentOf(answers: EnvironmentAnswers): { environment?: ConnectionEnvironment } {
  const label = answers.environment.trim();
  if (label === '') return {};
  const color = answers.environmentColor;
  return { environment: { label, ...(isEnvironmentColor(color) ? { color } : {}) } };
}

/** The colours of an environment as a pick, none first. */
export const COLOR_ITEMS: readonly PickItem<string>[] = [
  { label: 'None', description: 'The label only', value: '' },
  ...ENVIRONMENT_COLORS.map((color) => ({
    label: `${color.charAt(7).toUpperCase()}${color.slice(8)}`,
    description: color,
    value: color,
  })),
];

/** The question as the wizard runs it (the `Step` of `wizard.ts`). */
export interface EnvironmentStep {
  readonly field: 'environment' | 'environmentColor';
  readonly prompt: string;
  readonly choices?: readonly PickItem<string>[];
  readonly ask?: (heading: string, answers: EnvironmentAnswers) => Promise<string | undefined>;
  readonly skip?: (answers: EnvironmentAnswers) => boolean;
}

/** The label (offered or typed, or none), then its colour; the colour is not asked without a label. */
export function environmentSteps(ui: Pick<WizardUi, 'pick' | 'input'>): EnvironmentStep[] {
  return [
    {
      field: 'environment',
      prompt: ENVIRONMENT_PROMPT,
      ask: (heading, answers) => askLabel(ui, heading, answers.environment),
    },
    {
      field: 'environmentColor',
      prompt: 'Colour of the environment, on the label of the connection and on the tabs of its SQL editors',
      choices: COLOR_ITEMS,
      skip: (answers) => answers.environment.trim() === '',
    },
  ];
}

/**
 * Set Environment... of the explorer: the environment of a connection on its own, without the other questions of Edit
 * Connection. The label (offered or typed, or none), then its colour, each with the current one first. Undefined when
 * cancelled, `{}` for none.
 */
export async function askEnvironment(
  ui: Pick<WizardUi, 'pick' | 'input'>,
  heading: string,
  current: ConnectionEnvironment | undefined,
): Promise<{ environment?: ConnectionEnvironment } | undefined> {
  const label = await askLabel(ui, heading, current?.label ?? '');
  if (label === undefined) return undefined;
  if (label.trim() === '') return {};
  const now = current?.color ?? '';
  const colors = [
    ...COLOR_ITEMS.filter(({ value }) => value === now),
    ...COLOR_ITEMS.filter(({ value }) => value !== now),
  ];
  const color = await ui.pick(
    `${heading}: Colour of the environment, on the label of the connection and on the tabs of its SQL editors`,
    colors,
  );
  return color === undefined ? undefined : environmentOf({ environment: label, environmentColor: color });
}

// The current label first, so that Enter keeps it; a label of the user's own is offered as it is.
async function askLabel(
  ui: Pick<WizardUi, 'pick' | 'input'>,
  heading: string,
  current: string,
): Promise<string | undefined> {
  const own = current !== '' && !OFFERED_LABELS.includes(current);
  const items: PickItem<string>[] = [
    { label: 'None', description: 'No environment', value: '' },
    ...OFFERED_LABELS.map((label) => ({ label, value: label })),
    ...(own ? [{ label: current, description: 'Current', value: current }] : []),
    { label: 'Other...', description: 'A name of your own', value: OTHER },
  ];
  const ordered = [
    ...items.filter(({ value }) => value === current),
    ...items.filter(({ value }) => value !== current),
  ];
  const picked = await ui.pick(`${heading}: ${ENVIRONMENT_PROMPT}`, ordered);
  if (picked !== OTHER) return picked;
  return ui.input({
    title: heading,
    prompt: 'Name of the environment, for example qa or customer-test',
    value: own ? current : '',
    validate: validateEnvironmentLabel,
  });
}

function invalid(message: string): AantjeError {
  return new AantjeError('INVALID_PROFILE', message);
}
