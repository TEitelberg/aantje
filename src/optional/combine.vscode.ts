import type { MoreFunctions } from '../sql/vocabulary';
import type { OptionalHost, OptionalService } from './types.vscode';

// The host of a build with several optional modules (#169): each module is created, registered and told of a pressed
// button on its own, and what they give the SQL editors and the language service is put together.

/** The functions of several modules for the language service: the rows one after the other, the positional counts merged. */
function mergedFunctions(all: readonly (MoreFunctions | undefined)[]): MoreFunctions | undefined {
  const found = all.filter((functions): functions is MoreFunctions => functions !== undefined);
  return found.length === 0
    ? undefined
    : {
        rows: found.flatMap((functions) => functions.rows),
        positional: Object.assign({}, ...found.map((functions) => functions.positional)) as Readonly<
          Record<string, number>
        >,
      };
}

/** One host of the hosts of the modules, in the order of the modules. */
export function combineHosts(hosts: readonly (OptionalHost | undefined)[]): OptionalHost {
  const own = hosts.filter((host): host is OptionalHost => host !== undefined);
  return {
    create(secrets, registerSecret, logger) {
      const services: OptionalService[] = own.map((host) => host.create(secrets, registerSecret, logger));
      return {
        addOns: async (context) =>
          (await Promise.all(services.map((service) => service.addOns(context)))).flat(),
        functions: async () =>
          mergedFunctions(await Promise.all(services.map((service) => service.functions()))),
        catalogs: async (connectionId) =>
          (
            await Promise.all(
              services.map((service) => service.catalogs?.(connectionId) ?? Promise.resolve([])),
            )
          ).flat(),
      };
    },
    register: (env) => own.flatMap((host) => host.register(env)),
    // A module ignores the button of another: the ids of the buttons start with the name of their module.
    resultAction(id, key, state) {
      for (const host of own) host.resultAction(id, key, state);
    },
  };
}
