// What a question in VS Code says when an assistant asked for it through aantje's MCP server. Free of the VS Code API.

/** The question of a request says where it comes from: the user did not start it in VS Code. */
export const askedByAssistant = (message: string): string =>
  `An assistant asks through aantje's MCP server: ${message}`;
