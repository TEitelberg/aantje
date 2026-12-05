/// <reference lib="dom" />
// The search box in the toolbar of a grid (#503): its text, the toggle `.*` that takes the text as a regular
// expression, and the X that empties it, as the filter boxes have one. What it finds is grid-search.ts.
import { el } from '../shell/dom';
import { searchTest } from './grid-search';
import type { SearchTest } from './grid-search';
import type { GridSearch } from './model';
import { clearButton } from './render';

/** What the box finds now; `key` changes with it, so that the grid draws its hits anew. */
export interface Found {
  readonly key: string;
  readonly test: SearchTest | undefined;
}

export interface SearchBox {
  readonly element: HTMLElement;
  /** Puts the focus into the box and selects its text: Ctrl+F in the grid. */
  readonly focus: () => void;
  /** What the box finds; while its text is no valid regular expression nothing, and the box is marked. */
  readonly found: () => Found;
  /** The search that the webview state keeps, while the box has text. */
  readonly kept: () => { readonly search?: GridSearch };
}

const TITLE =
  'Text to find in any column: the rows that hold it stay, as with a filter box. .* takes it as a regular expression.';

/** The box with `search`; `changed` gets each change, `typed` for a change by typing, which waits for a pause. */
export function searchBox(search: GridSearch, changed: (typed: boolean) => void): SearchBox {
  const input = el('input');
  input.placeholder = 'search';
  input.value = search.text;
  input.title = TITLE;
  input.setAttribute('aria-label', 'Search all columns');
  const regex = el('button', 'regex', '.*');
  regex.type = 'button';
  regex.title = 'Use Regular Expression';
  regex.setAttribute('aria-label', 'Use Regular Expression');
  regex.setAttribute('aria-pressed', String(search.regex));
  const clear = clearButton('Clear search', 'Clear the search', search.text === '');
  const current = (): GridSearch => ({
    text: input.value,
    regex: regex.getAttribute('aria-pressed') === 'true',
  });
  input.addEventListener('input', () => {
    clear.hidden = input.value === '';
    changed(true);
  });
  regex.addEventListener('click', () => {
    regex.setAttribute('aria-pressed', String(!current().regex));
    changed(false);
  });
  clear.addEventListener('click', () => {
    input.value = '';
    clear.hidden = true;
    changed(false);
    input.focus();
  });
  const box = el('div', 'search');
  box.append(input, clear, regex);
  return {
    element: box,
    focus: () => {
      input.focus();
      input.select?.();
    },
    found: () => {
      const now = current();
      const tested = searchTest(now);
      const error = tested && 'error' in tested ? tested.error : undefined;
      if (error === undefined) input.removeAttribute('aria-invalid');
      else input.setAttribute('aria-invalid', 'true');
      input.title = error ?? TITLE;
      const test = tested && 'test' in tested ? tested : undefined;
      return { key: test ? `${Number(now.regex)}:${now.text}` : '', test };
    },
    kept: () => (input.value === '' ? {} : { search: current() }),
  };
}
