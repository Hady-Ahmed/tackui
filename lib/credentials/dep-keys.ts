/** Legacy single-key dep names identify the vendor that stores the key. */
export function providerForDepKey(keyName: string): string {
  return keyName.endsWith("_api_key") ? keyName.slice(0, -"_api_key".length) : keyName;
}

/** With the provider known, the part after its prefix is the saved field. */
export function fieldForDepKey(provider: string, depKey: string): string {
  const prefix = `${provider}_`;
  return depKey.startsWith(prefix) ? depKey.slice(prefix.length) : depKey;
}
