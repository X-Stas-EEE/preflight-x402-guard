# preflight-x402-guard

One call on your x402 client: before it pays a seller it has not checked, it asks [Preflight](https://preflight.bruev.com), and stops the payment if the answer is `do_not_pay`.

```js
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import { preflightGuard } from "preflight-x402-guard";

const signer = privateKeyToAccount(process.env.PRIVATE_KEY); // a dedicated wallet with a little USDC on Base
const client = new x402Client().register("eip155:8453", new ExactEvmScheme(signer));

preflightGuard(client, { signer, maxSpendUsd: 0.10, onResult: console.log });

const payingFetch = wrapFetchWithPayment(fetch, client);
await payingFetch("https://some-seller.example/api"); // checked first, then paid
```

## What it costs

A check is **$0.01 USDC on Base**, paid from `signer`. Many x402 purchases are cheaper than that, so:

- one check covers one address and recipient for 24 hours;
- `maxSpendUsd` (default $0.10) is the most the guard signs while your process runs;
- `checkAboveUsd` (default 0) skips purchases cheaper than this.

The guard signs only for Preflight's recipient, in USDC on Base, up to $0.01 per check. Nothing the server answers can change that.

## What it looks at

Preflight reads the seller's payment request without paying it and checks the recipient, price stability, TLS, the domain's age and registration, and who else is paid at the same wallet. It cannot tell whether what you buy is any good.

The guard also stops the payment when the recipient you are about to pay differs from the one that address showed to Preflight (compared by the first 8 and last 6 hex digits, on the same network).

## When no check can be made

Preflight is down, the limit is used up, or the payment request names no web address: **the payment goes ahead**, and `onResult` gets `checked: false`. Use `onUnavailable: "block"` to stop it instead.

## What leaves your machine

The seller's scheme, host and path. The query string, fragment and credentials in the address are removed, because they often carry keys or user data. If your paths are private too, pass `shareUrl: (url) => ...` and return what may be sent, or `null` to skip. An endpoint that only asks for payment when its query is present will come back as `not_x402`, which does not block.

Preflight's access log has no query strings or request bodies, so it does not record what you asked it to check.

## Options

| Option | Default | |
|---|---|---|
| `signer` | required | viem account (or any x402 EVM signer) that pays for checks |
| `maxSpendUsd` | `0.10` | limit on checks per process |
| `checkAboveUsd` | `0` | skip cheaper purchases (USDC on Base; other tokens are always checked) |
| `block` | `["do_not_pay"]` | add `"caution"` to be strict |
| `checkRecipient` | `true` | stop when the recipient differs |
| `onUnavailable` | `"allow"` | `"block"` to fail closed |
| `cacheTtlMs` | 24 h | how long an answer is reused |
| `shareUrl` | strips query | what is sent to Preflight |
| `onResult` | — | every decision, with the full answer |

`preflightGuard` returns `{ spentUsd() }`. A blocked payment surfaces as your client's "Payment creation aborted: Preflight: …" error.

MIT
