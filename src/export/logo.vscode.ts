import * as vscode from 'vscode';
import type { ExportOrigin } from './html';

// The logo of aantje for the header of an HTML file (#504): media/logo.png of the VSIX, the picture of the report
// headers, as a data URI in the page, so that the file loads nothing from elsewhere. Read once.
let logo: Promise<string | undefined> | undefined;

/** The logo of aantje as a `data:image/png;base64,` URI; undefined when the file cannot be read. */
export function aantjeLogo(extensionUri: vscode.Uri): Promise<string | undefined> {
  logo ??= Promise.resolve(
    vscode.workspace.fs.readFile(vscode.Uri.joinPath(extensionUri, 'media', 'logo.png')),
  ).then(
    (bytes) => `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`,
    () => undefined,
  );
  return logo;
}

/** Where the rows of an HTML file come from, with the logo of aantje when the extension's folder is known. */
export async function withLogo(
  extensionUri: vscode.Uri | undefined,
  origin: Omit<ExportOrigin, 'logo'>,
): Promise<ExportOrigin> {
  const picture = extensionUri && (await aantjeLogo(extensionUri));
  return picture === undefined ? origin : { ...origin, logo: picture };
}
