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
