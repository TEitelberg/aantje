import type * as Duckdb from '@duckdb/node-api';
import { quoteIdentifier } from '../catalog/ddl';
import { firstSchemaQuery, USE_LAKE } from '../data/attach';

// `USE lake` fails for a lake without the schema `main`; its first schema becomes the default then.
export async function useLake(connection: Duckdb.DuckDBConnection): Promise<void> {
  try {
    await connection.run(USE_LAKE);
  } catch (error) {
    const first = (await connection.runAndReadAll(firstSchemaQuery())).getRowsJson()[0]?.[0];
    if (typeof first !== 'string') throw error;
    await connection.run(`${USE_LAKE}.${quoteIdentifier(first)}`);
  }
}
