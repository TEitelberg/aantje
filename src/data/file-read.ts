import { quoteLiteral } from '../catalog/ddl';
import { EXCEL_EXTENSION } from '../export/excel';
import { READER } from '../files/kinds';
import type { FileKind } from '../files/kinds';
import { escapeGlob } from './store-sql';

// Preview File: a file of the Files folder read whole by DuckDB's reader of its kind. A path is data of whoever writes
// to the storage: it appears only as a quoted literal, with its glob characters escaped so that exactly that file is
// read.

/** A file of the Files folder of a kind that DuckDB reads. */
export interface FileRef {
  readonly path: string;
  /** The last part of the path, as listed. */
  readonly name: string;
  readonly kind: FileKind;
}

/** The reader of the file's kind on the file, as a relation: `read_csv('s3://bucket/a.csv')`. */
export function fileRelation(file: FileRef): string {
  return `${READER[file.kind]}(${quoteLiteral(escapeGlob(file.path))})`;
}

/**
 * The extensions the reader needs that DuckDB does not carry built in, installed and loaded while the engine still
 * may: CSV, Parquet and JSON are built in, Excel is the extension `excel`.
 */
export function readerExtensions(kind: FileKind): string[] {
  return kind === 'xlsx' ? [...EXCEL_EXTENSION] : [];
}

/** Key of the grid panel of a file; JSON, so that no file imitates the key of a table (four parts) or of another file. */
export function fileGridKey(connectionId: string, path: string): string {
  return JSON.stringify([connectionId, 'file', path]);
}
