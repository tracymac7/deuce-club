// Single-tier CNY 1.90 lifetime Pro unlock via OPCPay (same verification invariants as RallyLens).
// Public price policy never authorizes a payment; every checkout and consumption re-verifies live SKU fields.

export function unlockPolicy(env) {
  const points = Number(env.OPCPAY_POINTS_PER_UNLOCK);
  return {
    enabled: true,
    priceFen: 190,
    unit: env.OPCPAY_POINTS_PER_UNLOCK ? 'POINT' : 'COUNT',
    units: Number.isSafeInteger(points) && points > 0 ? points : 1,
  };
}

const CAPABILITY_FLAGS = [
  'entitlement_query',
  'purchase_entry',
  'consumption',
  'purchase_request_query',
  'transaction_query',
];

export function matches(option, unit, units) {
  return (
    !!option &&
    typeof option.sku_id === 'string' &&
    !!option.sku_id.trim() &&
    option.billing_mode === 'QUANTITY' &&
    (!option.entitlement_rule || option.entitlement_rule === 'QUOTA') &&
    option.currency === 'CNY' &&
    /^1\.90?$/.test(String(option.price)) &&
    option.quota_unit === unit &&
    option.quota_amount === units
  );
}

export async function inspect(client, env) {
  const [caps, product] = await Promise.all([client.capabilities(), client.product()]);
  const features = Object.fromEntries(CAPABILITY_FLAGS.map((k) => [k, caps.capabilities?.[k] === true]));
  const options = Array.isArray(product.charging_options) ? product.charging_options : [];
  const pointMode = !!env.OPCPAY_POINTS_PER_UNLOCK;
  const unit = pointMode ? 'POINT' : 'COUNT';
  const units = pointMode ? Number(env.OPCPAY_POINTS_PER_UNLOCK) : 1;
  const found = options.filter(
    (o) => matches(o, unit, units) && (!env.OPCPAY_SKU_ID || env.OPCPAY_SKU_ID === o.sku_id)
  );
  const ready =
    caps.provider_configured === true &&
    features.entitlement_query &&
    features.purchase_entry &&
    features.consumption &&
    product.capability_status === 'ENABLED' &&
    product.billing_mode === 'QUANTITY' &&
    (!product.quota_unit || product.quota_unit === unit) &&
    Number.isSafeInteger(units) &&
    units > 0 &&
    (!pointMode || !!env.OPCPAY_SKU_ID) &&
    found.length === 1;

  const plan = ready
    ? {
        sku: found[0].sku_id,
        priceFen: Math.round(Number(found[0].price) * 100),
        unit,
        units,
        version: found[0].price_version == null ? null : String(found[0].price_version),
      }
    : null;

  return { ready, features, plan, product, options, provider: caps.provider_configured === true };
}
