/** The narrow-window form of the agent chips: how many are in each state. */
export function countByState<S extends string>(
  items: { label: string; state: S }[],
  order: readonly S[],
): { state: S; count: number; labels: string[] }[] {
  return order.flatMap((state) => {
    const labels = items.filter((i) => i.state === state).map((i) => i.label);
    return labels.length ? [{ state, count: labels.length, labels }] : [];
  });
}
