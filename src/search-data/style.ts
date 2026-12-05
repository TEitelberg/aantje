import { SHELL_CSS } from '../shell/style';
import { ICON_BUTTON_CSS } from '../shell/svg-icon';

/** The Search Data stylesheet: the shell sheet plus the progress line, the columns with hits and their icons. */
export const SEARCH_CSS = `${SHELL_CSS}
p.progress { margin: 0 0 var(--aantje-control-gap); }
td.name, td.values { font-family: var(--vscode-editor-font-family); }
td.values { white-space: normal; max-width: 40em; overflow-wrap: anywhere; }
td.number { text-align: right; }
td.icons { padding-top: 0; padding-bottom: 0; }
td.icons button.icon + button.icon { margin-left: 2px; }
${ICON_BUTTON_CSS}
`;
