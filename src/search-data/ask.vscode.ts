import * as vscode from 'vscode';
import { pickMany, pickOne } from '../pick.vscode';
import type { ColumnKind, MatchMode, SearchOptions } from './model';

type MatchItem = vscode.QuickPickItem & { readonly match: MatchMode };
type OptionItem = vscode.QuickPickItem & { readonly option: 'case' | Exclude<ColumnKind, 'text'> };

const MATCH_ITEMS: readonly MatchItem[] = [
  { match: 'contains', label: 'Contains', description: 'The value holds the text' },
  { match: 'whole', label: 'Whole value', description: 'The value is the text' },
  {
    match: 'regex',
    label: 'Regular expression',
    description: "DuckDB's regexp_matches finds the pattern in the value",
  },
];

const OPTION_ITEMS: readonly OptionItem[] = [
  { option: 'case', label: 'Case sensitive', description: 'Upper and lower case differ' },
  {
    option: 'scalar',
    label: 'Also numbers, dates and UUIDs',
    description: 'By their text, for example 4711 or 2026-12-04',
  },
  {
    option: 'nested',
    label: 'Also nested values',
    description: 'Structs, lists and maps by their JSON text',
  },
];

/**
 * Asks for the text and how to search: the match, then case and the columns besides the text columns. `where` names
 * the scope in the titles. Undefined when a step is cancelled.
 */
export async function askSearch(where: string): Promise<SearchOptions | undefined> {
  const title = (step: number): string => `Search Data in ${where} (${step}/3)`;
  const text = await vscode.window.showInputBox({
    title: title(1),
    prompt: 'The text to find in the data, for example a customer number, a mail address or an order id',
    ignoreFocusOut: true,
    validateInput: (value) => (value === '' ? 'Enter the text to search for.' : undefined),
  });
  if (text === undefined) return undefined;
  const match = await pickOne(MATCH_ITEMS, {
    title: title(2),
    placeholder: 'How a value matches the text',
    active: MATCH_ITEMS.slice(0, 1),
  });
  if (!match) return undefined;
  const chosen = await pickMany(OPTION_ITEMS, {
    title: title(3),
    placeholder: 'Text columns are always searched; press Enter to search them only, ignoring case',
  });
  if (!chosen) return undefined;
  const has = (option: OptionItem['option']): boolean => chosen.some((item) => item.option === option);
  return {
    text,
    match: match.match,
    caseSensitive: has('case'),
    kinds: [
      'text',
      ...(has('scalar') ? ['scalar' as const] : []),
      ...(has('nested') ? ['nested' as const] : []),
    ],
  };
}
