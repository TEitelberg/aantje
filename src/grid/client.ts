/// <reference lib="dom" />
// The script of the data grid and of the results page (`dist/grid-client.js`). It routes the messages of the extension:
// `data` to the grid of a table preview (grid-view.ts), the results messages to the results page (results-page.ts).
import { isObject, own } from '../guards';
import { el } from '../shell/dom';
import { createApp } from '../shell/page';
import type { GridData } from '../data/types';
import { gridView } from './grid-view';
import type { HostPort } from './grid-view';
import { handOver } from './result-tab';
import type { ResultTab } from './result-tab';
import { fileStem } from './model';
import {
  isGridData,
  isGridHeading,
  isGridRequest,
  isPageSettings,
  isResultsMessage,
  isResultsUpdate,
  isSummaryState,
} from './protocol';
import type { GridHeading, PageSettings, WebviewMessage } from './protocol';
import { resultsPage } from './results-page';
import type { ResultsPage } from './results-page';

declare function acquireVsCodeApi(): {
  postMessage(message: WebviewMessage): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const vscode = acquireVsCodeApi();
// Until the extension sends the settings, those of a fresh install.
let settings: PageSettings = { markdownNull: 'empty' };
const host: HostPort = {
  post: (message) => vscode.postMessage(message),
  getState: () => vscode.getState(),
  setState: (state) => vscode.setState(state),
  settings: () => settings,
};
const app = createApp();
document.body.append(app);

/**
 * VS Code gives a command of the context menu of the page the `data-vscode-context` of the element under the mouse
 * and of everything around it: the id of the panel there brings the command back to this page.
 */
function namePanel(panel: string | undefined): void {
  if (panel === undefined) app.removeAttribute('data-vscode-context');
  else app.setAttribute('data-vscode-context', JSON.stringify({ aantjePanel: panel }));
}

// The grid of the preview; the statistics of its columns and the requests of the extension go to it.
let preview: ResultTab | undefined;

/**
 * The header of a grid of changes (#161), as a report has it: the logo of aantje, which the extension writes on the
 * body, the title and the line below it. The logo is decoration: the title says it.
 */
function gridHeader(heading: GridHeading): HTMLElement {
  const titles = el('div', 'titles');
  titles.append(el('h1', undefined, heading.title), el('p', 'subtitle', heading.subtitle));
  const box = el('div', 'heading');
  const logo = document.body.getAttribute('data-logo') ?? undefined;
  if (logo !== undefined) {
    const image = el('img', 'aantje-logo');
    image.alt = '';
    image.setAttribute('aria-hidden', 'true');
    image.src = logo;
    box.append(image);
  }
  box.append(titles);
  const header = el('header', 'grid-header');
  header.append(box);
  return header;
}

/**
 * `summary`: the extension computes the statistics of the columns of this grid (a table preview, or the rows of a
 * grid of changes). `heading`: the header above it.
 */
function show(data: GridData, summary: boolean, heading: GridHeading | undefined): void {
  const grid = gridView(host, data, {
    persist: true,
    fileStem: fileStem(data.table),
    ...(summary ? { summarize: () => host.post({ type: 'summarize' }) } : {}),
  });
  preview = grid;
  app.replaceChildren(...(heading ? [gridHeader(heading)] : []), ...grid.elements);
  grid.placed();
}

/** The rows of a grid, with whether it has statistics and the header of a grid of changes. */
function received(message: Record<string, unknown>): void {
  const data = own(message, 'data');
  if (!isGridData(data)) return;
  const heading = own(message, 'heading');
  show(data, own(message, 'summary') === true, isGridHeading(heading) ? heading : undefined);
}

let results: ResultsPage | undefined;
window.addEventListener('message', (event: MessageEvent<unknown>) => {
  const message = event.data;
  if (isObject(message) && own(message, 'type') === 'data') {
    received(message);
  } else if (isObject(message) && own(message, 'type') === 'summary') {
    const state = own(message, 'state');
    if (isSummaryState(state)) {
      preview?.grid?.summary(state);
    }
  } else if (isObject(message) && own(message, 'type') === 'settings') {
    const sent = own(message, 'settings');
    if (isPageSettings(sent)) {
      settings = sent;
      namePanel(sent.panel);
    }
  } else if (isGridRequest(message)) {
    // A result set of the results page, or the grid of a preview.
    if (message.set === undefined) handOver(preview?.grid, message);
    else results?.request(message);
  } else if (isResultsMessage(message)) {
    results ??= resultsPage(app, host);
    results.show(message);
  } else if (isResultsUpdate(message)) {
    results?.update(message);
  }
});
host.post({ type: 'ready' });
