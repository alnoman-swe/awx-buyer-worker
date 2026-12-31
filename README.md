# autoworx-buyer-worker

Shops supplier websites for Otto. It looks a product up (price, stock, link), or fills a cart and
stops. A person checks the cart and pays on the supplier's site.

    Otto (autoworx-copilot) ── POST /offers, /carts ──▶ worker ──▶ one Chromium per job ──▶ supplier site
    Otto settings (autoworx-platform) ── PUT /logins ──▶ encrypted login file

## What it can't do

These are enforced in code, not only in the prompt, and tested against a real browser on a
hostile fake shop (`test/shop.test.ts`).

| Rule | Where |
| --- | --- |
| Press a button or link that checks out or pays, by click or by Enter | `guards.ts` `startsCheckout` |
| Send a request that places an order, even from a harmless-looking button | `guards.ts` `placesOrder` |
| Change a cart while looking a product up | `guards.ts` `changesCart` |
| Open a WebSocket, where an order could go unread | `shop.ts` |
| Open a checkout page, or any page off the approved site | `shop.ts` |
| Type into a card field | `shop.ts` |
| Reach a payment company, the private network or this machine | `egress-proxy.ts` |
| Show a password to the model, a log or an API caller | `shop.ts`, `vault.ts` |
| Use a login on a site it wasn't saved for | `vault.ts` |
| Show the saved login in a live picture, or a job to anyone but its viewer | `shop.ts` `glance`, `watch.ts` |
| Report a name, quantity, price or total the open page doesn't show | `agent.ts` |

The rules match words and addresses, so an unusual shop could still name its order button something
new. Use supplier accounts **without a saved card or pay-on-account ordering** where you can.

## API

| Call | Key | Does |
| --- | --- | --- |
| `POST /carts` | `BUYER_WORKER_KEY` | `{companyId, allowedDomain, task, loginName?, stopBefore: "payment"}` → the cart |
| `POST /offers` | `BUYER_WORKER_KEY` | `{companyId, allowedDomain, query, loginName?}` → up to 5 `offers`, each with the page it was read from |
| `GET /watch/:id?viewer=&after=` | `BUYER_WORKER_KEY` | The page as it is now (JPEG) and the steps so far, for a job sent with `watch: {id, viewer}`. Until 2 minutes after it ends |
| `PUT /logins` | `BUYER_VAULT_KEY` | `{companyId, loginName, domain, username, password}` |
| `GET /logins?companyId=` | `BUYER_VAULT_KEY` | The sites with a saved login, never the login |
| `DELETE /logins` | `BUYER_VAULT_KEY` | `{companyId, loginName, domain}` |
| `GET /shots/:id.png` | none | A cart screenshot, for 24 hours, by an unguessable id |
| `GET /health` | none | |

`429` means busy or over the hourly limit; `502` means the site didn't work.

## Run

    npm ci
    PLAYWRIGHT_BROWSERS_PATH=0 npx playwright install chromium --only-shell
    npm test
    cp .env.example .env   # fill it in
    PLAYWRIGHT_BROWSERS_PATH=0 node --env-file=.env src/main.ts

There is no build step: Node 22.18+ runs the TypeScript directly.

## Deploy on Railway

1. Create a **separate project** for it. Services in one Railway project share a private network, and
   this one runs a browser on other people's websites. The proxy already blocks private addresses;
   the separate project is the second lock.
2. Deploy this repo (it has a Dockerfile) with 2 GB of memory (three browsers at once; lower `MAX_PARALLEL_CARTS` for less), and add a volume at `/data`.
3. Give it a public domain and set the variables in `.env.example`.
4. Keep **one replica**: logins and limits live in that one instance.

If the log says `chromium_sandbox_unavailable`, the host doesn't allow Chromium's own sandbox and the
container is the only wall around the browser. That is common on shared hosts. Set
`CHROMIUM_SANDBOX=on` to refuse to run that way.

## Known limits

- Numbers are checked against the whole page, not each item's own line. `stock` and `details` are the
  model's reading and are not checked.
- Sites that only work over WebSockets won't work.
- Live pictures are held in memory and taken only while somebody is looking. They show what the site
  shows a signed-in shop: its own prices, account name and address.
- Captchas and one-time codes: the job stops and says so.
- A cart filled without a login exists only in the worker's browser, so the shop gets the list and the
  screenshot, not a cart they can open. The reply says `loggedIn: false`.
- Suppliers may forbid automated use in their terms. Check before adding a site.
