import type { PickItem } from './ports';
import type { Answers, Field } from './wizard-answers';

// A question of the connection wizard, and the answers that several of its flows offer.

export interface Step {
  readonly field: Field;
  /** What the input asks; a function when the words depend on the earlier answers. */
  readonly prompt: string | ((answers: Answers) => string);
  readonly validate?: (value: string) => string | undefined;
  readonly password?: boolean;
  readonly choices?: readonly PickItem<string>[];
  /** Asks in its own way instead of an input or a pick; undefined cancels the flow. */
  readonly ask?: (heading: string, answers: Answers) => Promise<string | undefined>;
  /** The step does not apply to these answers and is not asked. */
  readonly skip?: (answers: Answers) => boolean;
}

export const DISCARD: PickItem<'cancel'> = {
  label: 'Cancel',
  description: 'Discard the connection',
  value: 'cancel',
};

export const EDIT_SETTINGS: PickItem<'edit'> = {
  label: 'Edit settings',
  description: 'Go back and change the values',
  value: 'edit',
};
