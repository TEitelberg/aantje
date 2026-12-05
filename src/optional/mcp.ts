import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpCatalogEnv } from '../mcp/tools';

// The stand-in of the optional modules in the MCP server (#181): they add no tool. A module that brings data of its own
// registers tools of its own, and adds a short section to the notes that the server sends with `initialize`.
// The rules of the core hold for a tool of a module: it runs statements that aantje builds and that only read, under the
// time limit and with at most `aantje.mcp.maxRows` rows, in a session with the add-ons of the place `mcp`, and every call
// goes through `answer`, which logs it. A call that gives `answer` its arguments (`args`) and names a lake that the explorer
// has connected is recorded in the MCP Query History of that connection, with the statement only when that is SQL of the
// client; a `ToolError` says in its `outcome` whether aantje refused the call. The module gets what the tools of the core
// use in `env`, the client of the session among it.

/** What the optional modules give the MCP server. */
export interface OptionalMcp {
  /**
   * The notes of the modules for the client, one paragraph each; empty for none. Asked at the start of each session, so
   * a module that is off now adds none, like the tools it registers in that session. `env` is what `register` gets, so
   * that the notes name the tools that the session has.
   */
  readonly instructions: (env: McpCatalogEnv) => string;
  /** Registers the tools of the modules on the server of one session. */
  register(server: McpServer, env: McpCatalogEnv): void;
}

export const optionalMcp: OptionalMcp = { instructions: () => '', register: () => undefined };
