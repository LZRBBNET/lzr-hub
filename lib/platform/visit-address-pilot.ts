export const MAX_VISIT_PILOT_CONTRACTS = 8;

/** O piloto usa um único remetente de teste, um cadastro interno e janela curta. */
export function visitAddressPilot(
  env: Record<string, string | undefined>,
  input: { sender: string; sentAt?: string; verified: boolean },
  now = Date.now(),
): string | undefined {
  const sender = env.META_VISIT_ADDRESS_TEST_SENDER ?? "";
  const customer = env.META_VISIT_ADDRESS_TEST_CUSTOMER_ID ?? "";
  const start = Date.parse(env.META_VISIT_ADDRESS_TEST_STARTS_AT ?? "");
  const end = Date.parse(env.META_VISIT_ADDRESS_TEST_ENDS_AT ?? "");
  const inbound = Date.parse(input.sentAt ?? "");
  if (!input.verified || !/^55[1-9]\d{9,10}$/.test(sender) || input.sender !== sender ||
      !/^[1-9]\d{0,31}$/.test(customer) || !Number.isFinite(start) || !Number.isFinite(end) ||
      !(start <= inbound && inbound <= now && now < end) || end - start > 2 * 60 * 60_000) return undefined;
  return customer;
}
