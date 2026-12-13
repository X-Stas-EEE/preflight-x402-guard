// A before-payment hook for an x402 client: ask Preflight about a seller, stop the payment on a bad answer.
// The guard pays Preflight from the signer you give it, on fixed terms: nothing the server says can raise
// the price, change who gets paid or go past your limit.
import { x402Client } from "@x402/core/client";
import { decodePaymentRequiredHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/client";

export const VERSION = "0.1.0";

export const TERMS = Object.freeze({
  endpoint: "https://preflight.bruev.com/v1/check/seller",
  network: "eip155:8453", // Base mainnet
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // USDC
  payTo: "0x4aBF674f87ac715C924D11968c2b76cD74578d99", // Preflight
  maxPerCall: 10000n, // $0.01
  maxTimeoutSeconds: 600,
});

const VERDICTS = new Set(["proceed", "caution", "do_not_pay", "not_x402"]);
const USDC_BASE = new Set(["eip155:8453", "base"]);
const CACHE_CAP = 1000;
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const atomicFromUsd = (v, name) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a number of dollars, 0 or more`);
  return BigInt(Math.round(n * 1e6));
};
const usd = (atomic) => Number(atomic) / 1e6;

/** By default only scheme, host and path leave your machine: query strings often carry keys or user data. */
export function stripUrl(url) {
  const u = new URL(url);
  return `${u.protocol}//${u.host}${u.pathname}`;
}

function sellerUrl(paymentRequired, selected) {
  const v = paymentRequired?.resource?.url ?? selected?.resource;
  if (typeof v !== "string") return null;
  try { return ["https:", "http:"].includes(new URL(v).protocol) ? v : null; } catch { return null; }
}

/** The price in atomic USDC on Base, or null when it cannot be told in dollars. */
function priceOf(selected) {
  const raw = String(selected?.amount ?? selected?.maxAmountRequired ?? "");
  if (!/^\d{1,30}$/.test(raw) || !USDC_BASE.has(selected?.network) || !same(selected?.asset, TERMS.asset)) return null;
  return BigInt(raw);
}

/** True when Preflight was shown a different recipient than the one you are about to pay. */
function recipientDiffers(result, selected) {
  const line = (name) => result.checks?.find((c) => c?.name === name)?.evidence ?? "";
  const network = /(?:^|; )network=([^ ;]+)/.exec(line("x402.requirement_1"))?.[1];
  const shown = /^(0x[0-9a-fA-F]{8})…([0-9a-fA-F]{6})$/.exec(line("x402.payTo_1"));
  const mine = String(selected?.payTo ?? "").toLowerCase();
  if (!shown || network !== selected?.network || !mine) return false;
  return !(mine.startsWith(shown[1].toLowerCase()) && mine.endsWith(shown[2].toLowerCase()));
}

export function preflightGuard(client, {
  signer,
  maxSpendUsd = 0.1,
  checkAboveUsd = 0,
  block = ["do_not_pay"],
  checkRecipient = true,
  onUnavailable = "allow",
  cacheTtlMs = 24 * 3600e3,
  shareUrl = stripUrl,
  onResult = () => {},
  fetchImpl = fetch,
  timeoutMs = 45000,
} = {}) {
  if (typeof client?.onBeforePaymentCreation !== "function") throw new Error("preflightGuard needs an x402Client");
  if (!signer) throw new Error("preflightGuard needs a signer to pay for the checks");
  if (!["allow", "block"].includes(onUnavailable)) throw new Error('onUnavailable must be "allow" or "block"');
  if (!Array.isArray(block) || block.some((v) => !VERDICTS.has(v))) throw new Error(`block takes any of: ${[...VERDICTS].join(", ")}`);
  const maxSpend = atomicFromUsd(maxSpendUsd, "maxSpendUsd");
  const threshold = atomicFromUsd(checkAboveUsd, "checkAboveUsd");

  // our own client: without the guard, so paying for a check never triggers a check
  const payer = new x402Client();
  payer.register(TERMS.network, new ExactEvmScheme(signer));
  let spent = 0n; // every signed authorization counts, settled or not
  const cache = new Map(); // "url recipient" -> { at, promise }

  async function ask(target) {
    const url = `${TERMS.endpoint}?url=${encodeURIComponent(target)}`;
    const get = (headers = {}) => fetchImpl(url, {
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "user-agent": `preflight-x402-guard/${VERSION}`, accept: "application/json", ...headers },
    });
    const first = await get();
    if (first.status !== 402) throw new Error(`Preflight answered HTTP ${first.status}`);
    const required = decodePaymentRequiredHeader(first.headers.get("payment-required") ?? "");
    const offer = required?.x402Version === 2 && required.accepts?.find((a) => a?.scheme === "exact" && a.network === TERMS.network);
    if (!offer || !same(offer.asset, TERMS.asset) || !same(offer.payTo, TERMS.payTo)
      || ![undefined, "eip3009"].includes(offer.extra?.assetTransferMethod)
      || !/^\d{1,18}$/.test(String(offer.amount))
      || !(offer.maxTimeoutSeconds > 0 && offer.maxTimeoutSeconds <= TERMS.maxTimeoutSeconds)) {
      throw new Error("refused to pay for the check: unexpected payment terms");
    }
    const amount = BigInt(offer.amount);
    if (amount <= 0n || amount > TERMS.maxPerCall) throw new Error("refused to pay for the check: price above $0.01");
    if (spent + amount > maxSpend) throw new Error(`spending limit for checks reached ($${usd(spent)} of $${usd(maxSpend)})`);
    spent += amount; // reserved before the next await, so parallel payments cannot overshoot together
    let payment;
    try {
      payment = await payer.createPaymentPayload({ ...required, accepts: [offer] });
    } catch (e) {
      spent -= amount; // nothing was signed
      throw e;
    }
    const paid = await get({ "payment-signature": encodePaymentSignatureHeader(payment) });
    if (paid.status !== 200) throw new Error(`Preflight did not accept the request (HTTP ${paid.status})`);
    const result = await paid.json();
    if (!VERDICTS.has(result?.recommendation)) throw new Error("unreadable answer from Preflight");
    return { result, costUsd: usd(amount) };
  }

  client.onBeforePaymentCreation(async ({ paymentRequired, selectedRequirements: selected }) => {
    if (same(selected?.payTo, TERMS.payTo)) return; // paying Preflight itself
    const price = priceOf(selected);
    if (price !== null && price < threshold) return;

    let answer, cached = false, target = null;
    try {
      const full = sellerUrl(paymentRequired, selected);
      target = full && shareUrl(full);
      if (!target) throw new Error("the payment request names no web address to check");
      const key = `${target} ${selected?.network} ${selected?.payTo}`;
      let entry = cache.get(key);
      if (entry && Date.now() - entry.at < cacheTtlMs) cached = true;
      else {
        entry = { at: Date.now(), promise: ask(target) };
        cache.set(key, entry);
        if (cache.size > CACHE_CAP) cache.delete(cache.keys().next().value);
        entry.promise.catch(() => cache.delete(key)); // failures are not remembered
      }
      answer = await entry.promise;
    } catch (e) {
      const blocked = onUnavailable === "block";
      report({ url: target, checked: false, blocked, reason: e.message });
      return blocked ? { abort: true, reason: `Preflight check not made: ${e.message}` } : undefined;
    }

    const { result } = answer;
    const swapped = checkRecipient && recipientDiffers(result, selected);
    const blocked = swapped || block.includes(result.recommendation);
    const reason = swapped ? "the recipient differs from the one this address showed to Preflight" : result.summary;
    report({ url: target, checked: true, blocked, reason, recommendation: result.recommendation, cached, costUsd: cached ? 0 : answer.costUsd, result });
    if (blocked) return { abort: true, reason: `Preflight: ${swapped ? reason : `${result.recommendation}, ${reason}`}` };
  });

  function report(event) {
    try { onResult(event); } catch { /* a logging callback must not change what happens to the payment */ }
  }

  return { spentUsd: () => usd(spent) };
}
