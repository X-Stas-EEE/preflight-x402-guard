// The real x402 client signs with a throwaway key; the network is a local stand-in, so nothing is spent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { encodePaymentRequiredHeader } from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { preflightGuard, stripUrl, TERMS } from "../src/guard.mjs";

const signer = privateKeyToAccount(generatePrivateKey());
const SELLER = "0x" + "ab".repeat(20);
const offer = (over = {}) => ({ scheme: "exact", network: TERMS.network, asset: TERMS.asset, amount: "5000", payTo: SELLER, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" }, ...over });
const required = (url, o) => ({ x402Version: 2, error: "payment required", resource: { url }, accepts: [o] });
const answer402 = (url, o) => new Response("{}", { status: 402, headers: { "payment-required": encodePaymentRequiredHeader(required(url, o)) } });
const result = (recommendation, shown = SELLER) => ({ recommendation, summary: "because", checks: [],
  offer: { network: TERMS.network, asset: TERMS.asset.toLowerCase(), pay_to: shown } });

function setup({ verdict = "proceed", shown, price = {}, preflight = {}, down = false, options = {} } = {}) {
  const asked = [], paidSeller = [], events = [];
  const guardFetch = async (url, init) => {
    if (down) throw new Error("unreachable");
    if (!init.headers["payment-signature"]) return answer402(TERMS.endpoint, offer({ payTo: TERMS.payTo, amount: "10000", ...preflight }));
    asked.push(new URL(url).searchParams.get("url"));
    return new Response(JSON.stringify(result(verdict, shown)), { status: 200 });
  };
  const sellerFetch = async (input, init) => {
    const req = new Request(input, init);
    if (!req.headers.get("payment-signature")) return answer402(req.url, offer(price));
    paidSeller.push(req.url);
    return new Response("goods");
  };
  const client = new x402Client();
  client.register(TERMS.network, new ExactEvmScheme(signer));
  const guard = preflightGuard(client, { signer, fetchImpl: guardFetch, onResult: (e) => events.push(e), ...options });
  return { pay: wrapFetchWithPayment(sellerFetch, client), guard, asked, paidSeller, events };
}

test("a good seller is paid; only host and path are sent; the answer is remembered", async () => {
  const s = setup();
  assert.equal(await (await s.pay("https://shop.example/v1/data?key=SECRET#x")).text(), "goods");
  await s.pay("https://shop.example/v1/data?key=OTHER");
  assert.deepEqual(s.asked, ["https://shop.example/v1/data"]);
  assert.equal(s.paidSeller.length, 2);
  assert.equal(s.guard.spentUsd(), 0.01);
  assert.deepEqual(s.events.map((e) => [e.cached, e.costUsd]), [[false, 0.01], [true, 0]]);
});

test("do_not_pay stops the payment, also from memory", async () => {
  const s = setup({ verdict: "do_not_pay" });
  for (let i = 0; i < 2; i++) await assert.rejects(s.pay("https://bad.example/x"), /Preflight: do_not_pay, because/);
  assert.equal(s.paidSeller.length, 0);
  assert.equal(s.asked.length, 1);
});

test("caution passes by default and can be blocked", async () => {
  await setup({ verdict: "caution" }).pay("https://a.example/");
  await assert.rejects(setup({ verdict: "caution", options: { block: ["do_not_pay", "caution"] } }).pay("https://a.example/"), /caution/);
});

test("a recipient other than the one Preflight was shown stops the payment", async () => {
  const s = setup({ shown: "0x" + "cd".repeat(20) });
  await assert.rejects(s.pay("https://swap.example/"), /recipient differs/);
  assert.equal(s.paidSeller.length, 0);
  await setup({ shown: "0x" + "cd".repeat(20), options: { checkRecipient: false } }).pay("https://swap.example/");
});

test("an address that only looks alike is another address; letter case is not", async () => {
  const alike = SELLER.slice(0, 10) + "0".repeat(26) + SELLER.slice(-6);
  await assert.rejects(setup({ shown: alike }).pay("https://look.example/"), /recipient differs/);
  await setup({ shown: "0x" + "AB".repeat(20) }).pay("https://case.example/");
});

test("Preflight unreachable: allowed by default, blocked if asked, never remembered", async () => {
  const open = setup({ down: true });
  await open.pay("https://a.example/");
  assert.deepEqual([open.paidSeller.length, open.events[0].checked], [1, false]);
  await assert.rejects(setup({ down: true, options: { onUnavailable: "block" } }).pay("https://a.example/"), /check not made: unreachable/);
});

test("the guard does not sign for Preflight on other terms", async () => {
  for (const preflight of [{ payTo: SELLER }, { amount: "20000" }, { asset: "0x" + "1".repeat(40) }, { maxTimeoutSeconds: 86400 }]) {
    const s = setup({ preflight, options: { onUnavailable: "block" } });
    await assert.rejects(s.pay("https://a.example/"), /refused to pay/);
    assert.equal(s.guard.spentUsd(), 0);
    assert.equal(s.asked.length, 0);
  }
});

test("the spending limit holds, also for parallel payments", async () => {
  const s = setup({ options: { maxSpendUsd: 0.02 } });
  await Promise.all([1, 2, 3, 4].map((i) => s.pay(`https://s${i}.example/`)));
  assert.equal(s.asked.length, 2);
  assert.equal(s.guard.spentUsd(), 0.02);
  assert.equal(s.paidSeller.length, 4); // the unchecked two are allowed by default
});

test("parallel payments to one seller buy one check", async () => {
  const s = setup();
  await Promise.all([1, 2, 3].map(() => s.pay("https://one.example/")));
  assert.equal(s.asked.length, 1);
});

test("cheap purchases can be skipped", async () => {
  const s = setup({ options: { checkAboveUsd: 0.01 } });
  await s.pay("https://cheap.example/"); // $0.005
  assert.equal(s.asked.length, 0);
});

test("a throwing callback changes nothing; bad options are refused", async () => {
  const s = setup({ verdict: "do_not_pay", options: { onResult: () => { throw new Error("boom"); } } });
  await assert.rejects(s.pay("https://bad.example/"), /do_not_pay/);
  assert.throws(() => preflightGuard(new x402Client(), {}), /signer/);
  assert.throws(() => preflightGuard(new x402Client(), { signer, onUnavailable: "maybe" }), /onUnavailable/);
  assert.throws(() => preflightGuard(new x402Client(), { signer, block: ["bad"] }), /block takes/);
  assert.equal(stripUrl("https://u:p@h.example:8443/a?b=1#c"), "https://h.example:8443/a");
});
