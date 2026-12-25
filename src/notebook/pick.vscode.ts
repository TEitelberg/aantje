import * as vscode from 'vscode';
import { DATA_FRAMES } from './python';
import type { DataFrameLibrary } from './python';

// Create Notebook asks for the library of the DataFrame of the query cell (#557); the last choice comes first.

const LAST = 'aantje.notebook.dataFrame';

export async function pickDataFrame(state: vscode.Memento): Promise<DataFrameLibrary | undefined> {
  const last = state.get<DataFrameLibrary>(LAST) === 'polars' ? 'polars' : 'pandas';
  const order: DataFrameLibrary[] = last === 'polars' ? ['polars', 'pandas'] : ['pandas', 'polars'];
  const picked = await vscode.window.showQuickPick(
    order.map((library) => ({
      label: DATA_FRAMES[library].name,
      description: `con.sql(QUERY).${DATA_FRAMES[library].method}()`,
      detail: `Installs duckdb and ${DATA_FRAMES[library].packages.split(' ').join(' and ')} in the kernel.`,
      library,
    })),
    { title: 'Create Notebook', placeHolder: 'The DataFrame of the query cell' },
  );
  if (picked === undefined) return undefined;
  await state.update(LAST, picked.library);
  return picked.library;
}
