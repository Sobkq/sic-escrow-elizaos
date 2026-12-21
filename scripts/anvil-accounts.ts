// Parses the development accounts Anvil prints at startup. Kept in its own
// module so the demo and its unit test share one implementation: no key
// material is ever hardcoded, and a format change fails loudly instead of
// producing an account with an empty address.
export type AnvilAccount = { address: string; privateKey: string };

const KEY_LINE = /\((\d+)\)\s+(0x[0-9a-fA-F]{64})\b/;
const ADDRESS_LINE = /\((\d+)\)\s+(0x[0-9a-fA-F]{40})\b/;

/**
 * Tolerant of ordering, indentation and extra text around the entries: keys
 * and addresses are collected independently and joined by their Anvil index.
 * Throws when a key has no address (instead of returning `address: ""`).
 */
export function parseAnvilAccounts(output: string): AnvilAccount[] {
  const addresses = new Map<number, string>();
  const privateKeys = new Map<number, string>();
  for (const line of output.split(/\r?\n/)) {
    const key = line.match(KEY_LINE);
    if (key) {
      privateKeys.set(Number(key[1]), key[2]);
      continue;
    }
    const account = line.match(ADDRESS_LINE);
    if (account) addresses.set(Number(account[1]), account[2]);
  }
  return [...privateKeys.entries()]
    .sort(([left], [right]) => left - right)
    .map(([index, privateKey]) => {
      const address = addresses.get(index);
      if (!address) throw new Error(`Anvil printed private key #${index} without a matching address line.`);
      return { address, privateKey };
    });
}
