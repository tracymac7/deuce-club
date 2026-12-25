#!/usr/bin/env node
import { opcpay } from 'opcpay';
import { inspect } from '../worker/plans.js';

if (!process.env.opcpay_api_key) {
  console.error('未配置服务端环境变量 opcpay_api_key，未发起远程请求。');
  process.exitCode = 2;
} else {
  try {
    const data = await inspect(new opcpay(), process.env);
    const safe = (x) =>
      typeof x === 'number'
        ? x
        : typeof x === 'string' && !x.includes(process.env.opcpay_api_key)
          ? x.slice(0, 100)
          : undefined;
    const options = data.options.map((o) =>
      Object.fromEntries(
        ['sku_id', 'billing_mode', 'currency', 'price', 'quota_unit', 'quota_amount', 'price_version'].map((k) => [
          k,
          safe(o[k]),
        ])
      )
    );
    console.log(
      JSON.stringify(
        {
          provider: data.provider,
          features: data.features,
          status: safe(data.product.capability_status),
          options,
          ready: data.ready,
          selected: safe(data.plan?.sku),
        },
        null,
        2
      )
    );
    if (!data.ready) process.exitCode = 1;
  } catch {
    console.error('一人付只读检查失败，请检查网络、项目配置和服务端密钥。');
    process.exitCode = 1;
  }
}
