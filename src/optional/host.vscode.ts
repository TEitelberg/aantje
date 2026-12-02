import type { OptionalHost } from './types.vscode';

// The stand-in of the optional module in the extension host: it adds nothing.
export const optionalHost: OptionalHost = {
  create: () => ({
    addOns: () => Promise.resolve([]),
    functions: () => Promise.resolve(undefined),
  }),
  register: () => [],
  resultAction: () => undefined,
};
