/** A pending deletion blocks transcription but remains visible until vault cleanup has succeeded. */
export async function removeCredential<T extends { token: string; removing: boolean }>(
  selected: T,
  save: (selection: T) => Promise<unknown>,
  clearVault: () => Promise<unknown>,
): Promise<T> {
  if (!selected.removing) await save({ ...selected, removing: true });
  await clearVault();
  const removed = { ...selected, token: "", removing: false };
  await save(removed);
  return removed;
}
