import type { CheckWorld, HostMap, Test } from "@anomaly/tear/host";

export function withCoverage<Action, Hosts extends HostMap>(
  test: Test<Action, undefined, Hosts>,
  cover: Readonly<Record<string, number>>,
  collect: (world: CheckWorld<undefined, Hosts>) => void
): Test<Action, undefined, Hosts> {
  return {
    ...test,
    cover,
    async check(world) {
      if (!test.check) {
        throw new Error(`Missing Spock check for ${test.id}`);
      }

      await test.check(world);

      if (world.step > 0) {
        collect(world);
      }
    },
  };
}

// Match by value so a new model input cannot silently turn into a default call.
export function mapAction<
  T extends { action: string; args: readonly string[] },
>(calls: readonly T[]) {
  return (action: string, args: readonly unknown[]) => {
    const call = calls.find(
      (entry) =>
        entry.action === action &&
        entry.args.length === args.length &&
        entry.args.every((value, index) => value === args[index])
    );

    if (!call) {
      throw new Error(
        `No implementation input for ${action} ${JSON.stringify(args)}`
      );
    }

    return call;
  };
}
