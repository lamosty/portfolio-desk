/** IBKR may retain a last-trade time and zone; never accept an arbitrary date prefix. */
export function brokerContractDate(value: unknown): string | undefined {
  return typeof value === "string" && /^\d{8}(?: (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d [A-Za-z][A-Za-z0-9_+/-]*)?$/.test(value)
    ? value.slice(0, 8) : undefined;
}
