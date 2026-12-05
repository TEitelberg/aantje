import { HEADER_CSS, LAYOUT_CSS } from '../shell/style';
import { ICON_BUTTON_CSS } from '../shell/svg-icon';
import { KIND_VARIABLES } from './chart-colors';

// The square of each kind of operator in the Statistics table, in the colour that the charts give the kind.
const KIND_CSS = Object.entries(KIND_VARIABLES)
  .map(([kind, [variable, fallback]]) => `.kind-${kind} { background: var(${variable}, ${fallback}); }`)
  .join('\n');

/** The width of every data column of a grid until the user drags it (column-resize.ts); a longer text is cut with an ellipsis and has a tooltip. */
const COLUMN_PX = 200;

/**
 * The only stylesheet of the grid. It is inlined into the page (with the CSP nonce) and uses the theme variables of VS
 * Code and, for the statistics of the columns and a pressed button, the colours of aantje of the shell (LAYOUT_CSS).
 */
export const GRID_CSS = `${LAYOUT_CSS}${HEADER_CSS}
.app { height: 100%; }
.toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 16px; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); }
.tool-group { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; }
.toolbar button { white-space: nowrap; }
.toolbar button:not(.icon), .err button, .chart-choices button, .chart-note button, .stats-line button { padding: 2px 10px; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); border: 1px solid var(--vscode-button-border, transparent); border-radius: 2px; cursor: pointer; font: inherit; }
.toolbar button:not(.icon):hover, .err button:hover, .chart-choices button:hover, .chart-note button:hover, .stats-line button:hover { background: var(--vscode-button-secondaryHoverBackground); }
.toolbar button:focus-visible, .err button:focus-visible, .tab:focus-visible, input:focus-visible, select:focus-visible, summary:focus-visible, .chart-choices button:focus-visible, .chart-note button:focus-visible, .stats-line button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
button:disabled { opacity: 0.5; cursor: default; }
.status { margin-left: auto; color: var(--vscode-descriptionForeground); white-space: nowrap; }
.toolbar button.tool-icon { display: inline-flex; align-items: center; justify-content: center; padding: 3px 6px; line-height: 0; }
.toolbar button.tool-icon svg { display: block; flex: none; }
.toolbar button.tool-icon[aria-pressed="true"], .toolbar button.tool-icon[aria-pressed="true"]:hover { color: var(--aantje-on-selected); background: var(--aantje-selected); border-color: var(--aantje-selected); }
.search { position: relative; display: flex; align-items: center; max-width: 100%; }
.search input { box-sizing: border-box; width: 14em; max-width: 100%; margin: 0; padding: 1px 46px 1px 4px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); font: inherit; }
.search input::placeholder { color: var(--vscode-input-placeholderForeground); }
.search input[aria-invalid="true"] { border-color: var(--vscode-inputValidation-errorBorder, var(--vscode-errorForeground)); }
.toolbar .search button { position: absolute; top: 1px; bottom: 1px; display: flex; align-items: center; justify-content: center; padding: 0; color: var(--vscode-input-foreground); background: none; border: 1px solid transparent; border-radius: 3px; cursor: pointer; }
.toolbar .search button.clear-filter { right: 24px; width: 18px; opacity: 0.7; }
.toolbar .search button.clear-filter:hover { opacity: 1; background: none; }
.toolbar .search button.clear-filter[hidden] { display: none; }
.toolbar .search button.clear-filter svg { width: 14px; height: 14px; }
.toolbar .search button.regex { right: 2px; width: 20px; font-family: var(--vscode-editor-font-family); font-size: 11px; }
.toolbar .search button.regex:hover { background: var(--vscode-inputOption-hoverBackground, var(--vscode-toolbar-hoverBackground)); }
.toolbar .search button.regex[aria-pressed="true"] { color: var(--vscode-inputOption-activeForeground); background: var(--vscode-inputOption-activeBackground); border-color: var(--vscode-inputOption-activeBorder, transparent); }
.stats-line { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 8px; padding: 3px 8px; color: var(--vscode-descriptionForeground); border-bottom: 1px solid var(--vscode-panel-border); }
.stats-line[hidden] { display: none; }
.stats-line button { padding: 1px 8px; }
.scroll { flex: 1; min-height: 0; overflow: auto; scroll-padding-top: 4.5em; }
table { border-collapse: separate; border-spacing: 0; font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); }
th, td { padding: 2px 8px; border-right: 1px solid var(--vscode-panel-border); border-bottom: 1px solid var(--vscode-panel-border); white-space: nowrap; }
thead th { position: sticky; top: 0; z-index: 1; padding-top: 4px; text-align: left; font-weight: normal; background: var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-editor-background)); user-select: none; }
table.grid thead { position: sticky; top: 0; z-index: 1; }
table.grid thead th { position: relative; }
table.grid thead th .grip { position: absolute; top: 0; right: 0; bottom: 0; width: 6px; cursor: col-resize; touch-action: none; }
table.grid thead th .grip:hover, table.grid thead th.resizing .grip { background: var(--vscode-sash-hoverBorder, var(--vscode-focusBorder)); }
table.grid thead th.resizing, table.grid thead th.resizing * { cursor: col-resize; }
table.grid thead th, table.grid thead td { background: var(--vscode-editorGroupHeader-tabsBackground, var(--vscode-editor-background)); }
table.grid th, table.grid td { box-sizing: border-box; width: ${COLUMN_PX}px; min-width: ${COLUMN_PX}px; max-width: ${COLUMN_PX}px; overflow: hidden; text-overflow: ellipsis; }
table.grid .rn { box-sizing: content-box; width: auto; min-width: 0; max-width: none; }
table.grid .mk { box-sizing: content-box; width: 1.5em; min-width: 1.5em; max-width: 1.5em; }
thead th button { display: block; width: 100%; padding: 0; color: inherit; background: none; border: 0; font: inherit; text-align: left; cursor: pointer; }
.head { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
thead th button.head { display: flex; }
.head .name { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: bold; }
.head .type { flex: 0 1000 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--vscode-descriptionForeground); }
.head .mark { flex: none; }
thead input { display: block; box-sizing: border-box; width: 100%; min-width: 0; margin: 4px 0; padding: 1px 4px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); font: inherit; }
thead .filter { position: relative; margin: 4px 0; }
thead .filter input { margin: 0; padding-right: 20px; }
thead th .filter button.clear-filter { position: absolute; top: 0; right: 1px; bottom: 0; display: flex; align-items: center; justify-content: center; width: 18px; padding: 0; color: var(--vscode-input-foreground); background: none; border: 0; opacity: 0.7; cursor: pointer; }
thead th .filter button.clear-filter:hover { opacity: 1; }
thead th .filter button.clear-filter:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
thead th .filter button.clear-filter[hidden] { display: none; }
thead th .filter button.clear-filter svg { width: 14px; height: 14px; }
tr.stats td { vertical-align: top; padding-top: 4px; padding-bottom: 4px; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); white-space: normal; }
tr.stats[hidden] { display: none; }
svg.spark, div.spark { display: block; width: 100%; height: 28px; margin-bottom: 4px; }
svg.spark rect { fill: var(--aantje-navy); }
svg.spark rect.pick, .share-bar span.pick, .share-caption span.pick { cursor: pointer; }
svg.spark rect.pick:hover, .share-bar span.pick:hover { opacity: 0.7; }
.share-caption span.pick:hover { text-decoration: underline; }
svg.spark rect.pick:focus-visible, .share-bar span.pick:focus-visible, .share-caption span.pick:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
div.spark.shares { display: flex; flex-direction: column; justify-content: space-between; }
div.share-bar { display: flex; gap: 1px; height: 12px; }
div.share-bar span { flex: 1 1 0; min-width: 2px; background: var(--aantje-navy); }
div.share-bar span.alt { background: var(--aantje-ramp-3); }
div.share-bar span.other { background: var(--aantje-muted); opacity: 0.45; }
div.share-bar span.nulls { background: repeating-linear-gradient(135deg, var(--aantje-muted) 0 2px, transparent 2px 4px); }
div.share-caption { height: 14px; font-size: 11px; line-height: 14px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
div.share-caption span.share { color: var(--vscode-descriptionForeground); }
div.spark.distinct { display: flex; align-items: baseline; gap: 4px; line-height: 28px; white-space: nowrap; overflow: hidden; }
div.spark.distinct strong { font-size: 20px; font-weight: 600; color: var(--aantje-navy); }
div.spark.distinct span, div.spark.empty { font-size: 11px; color: var(--vscode-descriptionForeground); }
div.spark.empty { line-height: 28px; }
dl.facts { display: grid; grid-template-columns: 4.5em minmax(0, 1fr); column-gap: 8px; row-gap: 1px; margin: 0; }
dl.facts dt { color: var(--vscode-descriptionForeground); white-space: nowrap; }
dl.facts dd { margin: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
td { max-width: 40em; overflow: hidden; text-overflow: ellipsis; }
td.rn, th.rn { text-align: right; color: var(--vscode-descriptionForeground); }
td.num { text-align: right; }
td.null { color: var(--vscode-descriptionForeground); font-style: italic; opacity: 0.7; }
tbody tr:nth-child(even) { background: color-mix(in srgb, var(--vscode-editor-foreground) 5%, transparent); }
tbody tr:hover { background: var(--vscode-list-hoverBackground); }
td.mk, th.mk { width: 1.5em; padding: 2px 4px; text-align: center; font-weight: bold; }
tbody tr.chg-insert { background: var(--vscode-diffEditor-insertedTextBackground); }
tbody tr.chg-delete { background: var(--vscode-diffEditor-removedTextBackground); }
tbody tr.chg-update-before, tbody tr.chg-update-after { background: color-mix(in srgb, var(--vscode-editor-foreground) 10%, transparent); }
tr.chg-update-before td.changed:not(:focus) { background: var(--vscode-diffEditor-removedTextBackground); }
tr.chg-update-after td.changed:not(:focus) { background: var(--vscode-diffEditor-insertedTextBackground); }
td.changed { font-weight: bold; text-decoration: underline dotted; }
.summary { padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); color: var(--vscode-descriptionForeground); }
body.vscode-high-contrast tbody tr[class^="chg-"], body.vscode-high-contrast-light tbody tr[class^="chg-"], body.vscode-high-contrast tr td.changed:not(:focus), body.vscode-high-contrast-light tr td.changed:not(:focus) { background: none; }
body.vscode-high-contrast tr.chg-insert td, body.vscode-high-contrast-light tr.chg-insert td { box-shadow: inset 0 1px var(--vscode-diffEditor-insertedTextBorder, var(--vscode-contrastBorder)), inset 0 -1px var(--vscode-diffEditor-insertedTextBorder, var(--vscode-contrastBorder)); }
body.vscode-high-contrast tr.chg-delete td, body.vscode-high-contrast-light tr.chg-delete td { box-shadow: inset 0 1px var(--vscode-diffEditor-removedTextBorder, var(--vscode-contrastBorder)), inset 0 -1px var(--vscode-diffEditor-removedTextBorder, var(--vscode-contrastBorder)); }
body.vscode-high-contrast tr[class^="chg-update"] td, body.vscode-high-contrast-light tr[class^="chg-update"] td { box-shadow: inset 0 1px var(--vscode-contrastActiveBorder, var(--vscode-contrastBorder)), inset 0 -1px var(--vscode-contrastActiveBorder, var(--vscode-contrastBorder)); }
.tabbar { display: flex; align-items: center; border-bottom: 1px solid var(--vscode-panel-border); }
.tabs { display: flex; min-width: 0; overflow-x: auto; }
.tab { padding: 4px 12px; color: var(--vscode-tab-inactiveForeground); background: var(--vscode-tab-inactiveBackground); border: 0; border-right: 1px solid var(--vscode-tab-border, var(--vscode-panel-border)); border-bottom: 2px solid transparent; font: inherit; white-space: nowrap; cursor: pointer; }
.tab.selected { color: var(--vscode-tab-activeForeground); background: var(--vscode-tab-activeBackground); border-bottom-color: var(--vscode-focusBorder); }
.run { margin-left: auto; padding: 0 8px; color: var(--vscode-descriptionForeground); white-space: nowrap; }
.tabbar .open { margin-right: 8px; padding: 2px 10px; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); border: 1px solid var(--vscode-button-border, transparent); border-radius: 2px; cursor: pointer; font: inherit; white-space: nowrap; }
.tabbar .open:hover { background: var(--vscode-button-secondaryHoverBackground); }
.tabbar .open:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
.tabbar .open[hidden] { display: none; }
.pane, .result { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.banner { padding: 4px 8px; color: var(--vscode-editorWarning-foreground); border-bottom: 1px solid var(--vscode-panel-border); }
.plan { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.plan-tools { display: flex; align-items: center; gap: 6px; padding: 3px 8px; border-bottom: 1px solid var(--vscode-panel-border); }
.plan-tools button { min-width: 2.2em; padding: 1px 8px; color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); border: 1px solid var(--vscode-button-border, transparent); border-radius: 2px; cursor: pointer; font: inherit; }
.plan-tools button:hover { background: var(--vscode-button-secondaryHoverBackground); }
.plan-tools button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
.plan-tools .hint { margin-left: auto; color: var(--vscode-descriptionForeground); }
.plan-scroll { flex: 1; min-height: 0; overflow: auto; cursor: grab; }
.plan-scroll.dragging { cursor: grabbing; user-select: none; }
.statistics-scroll { flex: 1; min-height: 0; overflow: auto; }
table.statistics td.op { font-weight: 600; }
table.statistics td.details { max-width: 36em; color: var(--vscode-descriptionForeground); }
table.statistics th.num { text-align: right; }
.kind { display: inline-block; width: 0.7em; height: 0.7em; margin-right: 6px; border-radius: 2px; vertical-align: baseline; }
${KIND_CSS}
.profile-chart { flex: 1; min-height: 0; overflow: auto; padding: 6px 8px; }
.profile-chart.flame .chart { width: 100%; min-height: 160px; }
pre.text { flex: 1; min-height: 0; margin: 0; padding: 6px 8px; overflow: auto; font-family: var(--vscode-editor-font-family), "Cascadia Mono", Consolas, Menlo, "DejaVu Sans Mono", FreeMono, monospace; font-size: var(--vscode-editor-font-size); line-height: 1.2; white-space: pre; user-select: text; tab-size: 4; }
.messages-view { flex: 1; min-height: 0; overflow: auto; }
.chart-view { display: flex; flex-direction: column; flex: 1; min-height: 0; }
.chart-choices { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); }
.chart-choices .choice { display: inline-flex; align-items: center; gap: 4px; }
.chart-choices select, .y-pick summary { padding: 1px 4px; color: var(--vscode-dropdown-foreground); background: var(--vscode-dropdown-background); border: 1px solid var(--vscode-dropdown-border, var(--vscode-panel-border)); font: inherit; }
.chart-choices select:disabled { opacity: 0.5; }
.y-pick { position: relative; }
.y-pick summary { max-width: 18em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; list-style: none; }
.y-list { position: absolute; z-index: 2; top: 100%; left: 0; min-width: 12em; max-height: 20em; overflow: auto; padding: 4px; color: var(--vscode-dropdown-foreground); background: var(--vscode-dropdown-background); border: 1px solid var(--vscode-dropdown-border, var(--vscode-panel-border)); }
.y-list label { display: flex; align-items: center; gap: 6px; padding: 1px 2px; white-space: nowrap; }
.chart-note { display: flex; align-items: center; gap: 8px; padding: 4px 8px; color: var(--vscode-descriptionForeground); border-bottom: 1px solid var(--vscode-panel-border); }
.chart-note[hidden] { display: none; }
.chart-box { display: flex; flex: 1; min-height: 0; overflow: auto; padding: 4px 8px; }
.chart-box .result-chart { flex: 1; min-width: 0; }
${ICON_BUTTON_CSS}
div.tips { flex: 1; min-height: 0; overflow: auto; }
div.tips:focus { outline: none; }
table.tips { width: 100%; font-family: inherit; font-size: inherit; }
table.tips td { max-width: none; white-space: normal; vertical-align: top; overflow-wrap: anywhere; }
table.tips td.tip-kind, table.tips td.tip-action, table.tips th.tip-kind, table.tips th.tip-action { width: 22px; text-align: center; }
table.tips td.tip-kind span { display: inline-flex; color: var(--vscode-icon-foreground, var(--vscode-foreground)); }
table.tips td.tip-title { font-weight: 600; }
table.tips td.tip-facts { color: var(--vscode-descriptionForeground); }
table.messages { width: 100%; }
table.messages td.sql { max-width: 60em; }
table.messages td.num, table.messages th.num { text-align: right; }
td.st { text-align: center; font-weight: bold; }
td.st-ok { color: var(--vscode-testing-iconPassed, var(--vscode-editor-foreground)); }
td.st-error { color: var(--vscode-errorForeground); }
td.error { white-space: normal; }
td.error .message { margin-bottom: 4px; color: var(--vscode-errorForeground); white-space: pre-wrap; word-break: break-word; }
.end { padding: 6px 8px; color: var(--vscode-descriptionForeground); }
td:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
table.grid tbody td.in-range:not(:focus) { background: var(--vscode-list-inactiveSelectionBackground); color: var(--vscode-list-inactiveSelectionForeground); }
body.vscode-high-contrast table.grid tbody td.in-range:not(:focus), body.vscode-high-contrast-light table.grid tbody td.in-range:not(:focus) { outline: 1px dashed var(--vscode-contrastActiveBorder, var(--vscode-focusBorder)); outline-offset: -1px; }
.scroll.dragging { user-select: none; }
td mark.hit { color: inherit; background: var(--vscode-editor-findMatchHighlightBackground); border-radius: 1px; }
body.vscode-high-contrast td mark.hit, body.vscode-high-contrast-light td mark.hit { background: none; outline: 1px dotted var(--vscode-contrastActiveBorder, var(--vscode-contrastBorder)); }
tr.sizer { visibility: collapse; }
tbody:focus { outline: none; }
`;
