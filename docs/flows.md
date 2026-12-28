# Flowcharts

How the main things work, step by step. See [`architecture.md`](architecture.md) for the parts and [`reference.md`](reference.md) for the exact lists
(actions, permissions, routes, sheets). Diagrams render on GitHub (Mermaid).

> **Keep this file current.** When behaviour changes, change the matching diagram in the same pull request.

1. [Every web request](#1-every-web-request) · 2. [Signing in](#2-signing-in) · 3. [Who may do what](#3-who-may-do-what) · 4. [Recording a money entry](#4-recording-a-money-entry) ·
5. [Closing the day](#5-closing-the-day-one-box-at-a-time) · 6. [Share refund approval](#6-share-refund-approval) · 7. [A shop sale](#7-a-shop-sale-web-or-api) ·
8. [External API requests](#8-external-api-requests-v1) · 9. [Two-way sync with another app](#9-two-way-sync-with-another-app) · 10. [Outgoing delivery and retry](#10-outgoing-delivery-and-retry) ·
11. [Sheet and schema updates](#11-sheet-and-schema-updates) · 12. [Request log and tamper check](#12-request-log-and-tamper-check) ·
13. [Barcode scanning with the phone camera](#13-barcode-scanning-with-the-phone-camera)

## 1. Every web request

The browser sends `POST /api` with `{ action, data, token, requestId }`. The Worker answers with `{ ok, data }` or `{ ok:false, error }`.

<!-- diagram:every-web-request -->
![every web request](img/flows-every-web-request.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: every-web-request
flowchart TD
  A["POST /api"] --> B{"Known action?"}
  B -- "no" --> X["Refuse<br/>(the reason is logged)"]
  B -- "yes" --> C{"Open action?<br/>login, first admin"}
  C -- "yes" --> L["Run without a session<br/>(see Signing in)"]
  C -- "no" --> D["Check the signed<br/>session token"]
  D -- "bad or expired" --> X
  D -- "ok" --> E["Read from Apps Script<br/>users, groups, members, entries,<br/>and extra tabs the action needs"]
  E --> F{"User still exists, PIN not<br/>changed, not signed out?"}
  F -- "no" --> X
  F -- "yes" --> G["Work out the permissions"]
  G --> H{"Allowed for these<br/>permissions?"}
  H -- "no" --> X
  H -- "yes" --> I{"Feature switch on?"}
  I -- "off" --> X
  I -- "on" --> J{"Same requestId<br/>already saved?"}
  J -- "yes" --> R["Return the earlier result<br/>(nothing saved twice)"]
  J -- "no" --> K["Run the action: check amounts,<br/>balances and rules"]
  K --> M["Add the request-log row and<br/>outgoing messages to the batch"]
  M --> N["Commit with the<br/>version number"]
  N --> O{"Someone saved first?"}
  O -- "yes, up to 5 tries" --> E
  O -- "no" --> P["Answer the user"]
  P --> Q["Then: log reads and refusals,<br/>send outgoing messages"]
```

</details>
<!-- /diagram -->

The single "Refuse" box stands for different messages: sign in again, no permission, or the feature is off. Every refusal is recorded in the request log with its reason.

## 2. Signing in

<!-- diagram:signing-in -->
![signing in](img/flows-signing-in.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: signing-in
flowchart TD
  A["Username and PIN"] --> B["Count the attempt<br/>per name+machine and per name"]
  B --> C{"Lockout limit reached?"}
  C -- "yes" --> X["Refuse<br/>(too many tries, wrong name or PIN,<br/>or member login is off)"]
  C -- "no" --> D["Check the PIN<br/>(a fake hash for unknown names,<br/>so the time taken is the same)"]
  D --> E{"Correct?"}
  E -- "no" --> X
  E -- "yes" --> F{"Member-only account and<br/>member login switched off?"}
  F -- "yes" --> X
  F -- "no" --> G["Clear the attempt counters"]
  G --> H{"Old PIN storage format?"}
  H -- "yes" --> I["Upgrade the stored hash<br/>(same salt, nobody signed out)"]
  H -- "no" --> J["Issue a signed<br/>6-hour session token"]
  I --> J
  J --> K{"Must set own PIN first?<br/>(new member account)"}
  K -- "yes" --> L["Browser asks for a new PIN,<br/>then signs in again"]
  K -- "no" --> M["Load the screen<br/>for this user"]
```

</details>
<!-- /diagram -->

## 3. Who may do what

<!-- diagram:who-may-do-what -->
![who may do what](img/flows-who-may-do-what.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: who-may-do-what
flowchart TD
  U["User"] --> R{"Role admin?"}
  R -- "yes" --> ALL["Every permission"]
  R -- "no" --> OWN["The user's own extra permissions"]
  OWN --> GRP["+ the permission group they belong to"]
  GRP --> IMP["+ implied ones<br/>(closing the day includes seeing the cash figure and the close history)"]
  IMP --> SET["Final set of permissions"]
  ALL --> SET
  SET --> ST{"Any permission other than<br/>the member's own-account ones?"}
  ST -- "yes" --> WORK["Working screens:<br/>only the tabs and buttons they may use"]
  ST -- "no" --> OWNV["Member view:<br/>own balance, own entries, change PIN<br/>(each one is a permission too)"]
```

</details>
<!-- /diagram -->

Permissions are re-read from the Sheet on every request, so an admin's change applies immediately. A user who can manage users but is not an admin cannot create
admins or hand out `users.manage`. Feature switches (savings, shares, shop, API, outgoing messages, member login) sit on top of permissions.

## 4. Recording a money entry

<!-- diagram:recording-a-money-entry -->
![recording a money entry](img/flows-recording-a-money-entry.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: recording-a-money-entry
flowchart TD
  A["addTxn: type, amount,<br/>member, note"] --> B{"Permission<br/>txn.type?"}
  B -- "no" --> X["Refuse<br/>(the reason is logged)"]
  B -- "yes" --> C{"Needs approval?<br/>(share refund)"}
  C -- "yes" --> X
  C -- "no" --> D{"Feature for this type on?<br/>(savings, shares)"}
  D -- "no" --> X
  D -- "yes" --> E["Which cash box?<br/>shares box: buy and refund shares<br/>shop box: everything else"]
  E --> F{"That box already<br/>closed today?"}
  F -- "yes" --> X
  F -- "no" --> G["Parse the amount in satang<br/>(more than 0, within the limit)"]
  G --> H{"Money going out?"}
  H -- "yes" --> I{"Enough cash in this box?<br/>Enough savings or shares?"}
  I -- "no" --> X
  I -- "yes" --> J["Give it a receipt number<br/>and a UUID"]
  H -- "no" --> J
  J --> K["Save the entry<br/>(rows are never changed afterwards)"]
```

</details>
<!-- /diagram -->

A mistake is fixed by **voiding**: a new reversing entry in the same box (never an edit). Voiding a shop sale also puts the goods back into stock.

## 5. Closing the day, one box at a time

<!-- diagram:closing-the-day -->
![closing the day](img/flows-closing-the-day.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: closing-the-day
flowchart TD
  A["Finance counts the cash in one box"] --> B["closeDay: box, counted amount, note"]
  B --> C{"Box already closed today?"}
  C -- "yes" --> X1["Refuse"]
  C -- "no" --> D["Expected = sum of that box's entries"]
  D --> E{"Counted equals expected?"}
  E -- "no" --> F{"Reason written?"}
  F -- "no" --> X2["Refuse: write the reason"]
  F -- "yes" --> G["Save a closing row (counted, difference, box)"]
  E -- "yes" --> G
  G --> H["That box accepts no new entries today"]
  H --> I["Reopen: an admin can reopen the box<br/>(the closing row is marked reopened)"]
```

</details>
<!-- /diagram -->

The other box is not affected. Old closing rows without a box close both boxes.

## 6. Share refund approval

<!-- diagram:refund-states -->
![refund states](img/flows-refund-states.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: refund-states
stateDiagram-v2
  [*] --> Waiting : requestRefund (checks shares held, counting other waiting requests)
  Waiting --> Approved : decideRefund approve by a DIFFERENT person
  Waiting --> Rejected : decideRefund reject (reason required)
  Waiting --> Cancelled : cancelRefund by the person who asked
  Approved --> [*]
  Rejected --> [*]
  Cancelled --> [*]
```

</details>
<!-- /diagram -->

<!-- diagram:refund-approval -->
![refund approval](img/flows-refund-approval.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: refund-approval
flowchart TD
  A["Approver presses Approve"] --> B{"Same person as the requester?"}
  B -- "yes" --> X1["Refuse: someone else must approve<br/>(admins included)"]
  B -- "no" --> C{"Share box closed today?"}
  C -- "yes" --> X2["Refuse"]
  C -- "no" --> D{"Member still holds enough shares<br/>and the share box enough cash?"}
  D -- "no" --> X3["Refuse: request stays waiting"]
  D -- "yes" --> E["One save: the refund entry (share box)<br/>+ the Approved event with the entry UUID"]
```

</details>
<!-- /diagram -->

Every event is a new row in `คำขอคืนหุ้น`; nothing is edited. The status is the latest event.

## 7. A shop sale (web or API)

<!-- diagram:shop-sale -->
![shop sale](img/flows-shop-sale.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: shop-sale
flowchart TD
  A["Sale: lines of sku and quantity,<br/>optional member"] --> B["Permission shop.sell (web)<br/>or key scope sales.write (API)"]
  B --> C{"Shop feature on?"}
  C -- "no" --> X1["Refuse"]
  C -- "yes" --> D{"Already saved?<br/>(externalId or requestId)"}
  D -- "yes" --> R["Return the earlier sale"]
  D -- "no" --> E["Every product exists and is for sale?<br/>Quantities are whole numbers?"]
  E -- "no" --> X2["Refuse (nothing saved)"]
  E -- "yes" --> F["Price = stored price x quantity<br/>(any price sent is ignored)"]
  F --> G{"Shop box closed?<br/>Enough stock?"}
  G -- "yes" --> X3["Refuse (409)"]
  G -- "no" --> H["One save:<br/>a money entry (shop box, receipt number, UUID)<br/>+ a stock movement per line<br/>+ the request-log row<br/>+ outgoing messages (sales)"]
```

</details>
<!-- /diagram -->

Stock is never typed in. It is the sum of `ความเคลื่อนไหวสต็อก` (receive and void are plus, sale is minus).
Buying stock can be paid in the same save (an expense from the shop box).

## 8. External API requests (/v1)

Routes: `GET /v1/inventory`, `POST /v1/products`, `POST /v1/stock`, `POST /v1/sales`, `POST /v1/sales/void`.

<!-- diagram:external-api -->
![external api](img/flows-external-api.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: external-api
flowchart TD
  A["Request with Authorization: Bearer wrbl_id_secret"] --> B{"Key looks valid?"}
  B -- "no" --> X1["401"]
  B -- "yes" --> C["Look up the key by id,<br/>compare the hash in constant time"]
  C -- "wrong, disabled or deleted" --> X1
  C -- "ok" --> D{"Key has the scope for this route?"}
  D -- "no" --> X2["403"]
  D -- "yes" --> E{"API and shop features on?"}
  E -- "no" --> X3["503"]
  E -- "yes" --> F{"Write route:<br/>requestId present?"}
  F -- "no" --> X4["400"]
  F -- "yes" --> G["Validate everything first,<br/>then one atomic save"]
  G --> H["Answer 200 with the result<br/>(409 for stock or closed-day conflicts)"]
```

</details>
<!-- /diagram -->

Keys are made by the admin, shown once, stored as a hash, and each key lists what it may do.

## 9. Two-way sync with another app

The same message shapes go both ways. Changes that came in through an API key are not sent back to the app that used that key.

<!-- diagram:two-way-sync -->
![two way sync](img/flows-two-way-sync.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: two-way-sync
sequenceDiagram
  participant O as Other app
  participant W as This system
  participant S as Sheet
  participant P as Third app

  Note over O,W: Inbound
  O->>W: POST /v1/stock + API key
  W->>S: one save: stock, log, outbox
  W-->>O: 200
  W->>P: signed POST, same body
  Note over W,O: Not echoed back to the sender<br/>if its key is "do not echo to"

  Note over W,P: Outbound
  W->>S: one save: change + outbox
  W-->>W: answer the user first
  W->>O: signed POST (products, stock,<br/>sales or sales.void)
  O-->>W: 2xx = delivered
```

</details>
<!-- /diagram -->

| Direction | Body (same shape) | Header naming the matching endpoint |
|---|---|---|
| in and out | `{requestId, products:[...]}` | `/v1/products` |
| in and out | `{requestId, items:[{sku, kind, qty}]}` | `/v1/stock` |
| in and out | `{requestId, sales:[{externalId, memberId, lines}]}` | `/v1/sales` |
| in and out | `{requestId, voids:[{externalId, reason}]}` | `/v1/sales/void` |

Outgoing messages carry `X-WRBL-Event`, `X-WRBL-Path`, `X-WRBL-Delivery` (the `requestId`), `X-WRBL-Timestamp` and `X-WRBL-Signature`
(`sha256=` HMAC of `timestamp.body` with the connection secret).

## 10. Outgoing delivery and retry

<!-- diagram:delivery-states -->
![delivery states](img/flows-delivery-states.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: delivery-states
stateDiagram-v2
  [*] --> Waiting : queued in the same save as the change
  Waiting --> Sent : 2xx answer
  Waiting --> Waiting : failed, try again later<br/>(1, 5, 15 min, 1, 3, 6, 12, 24 h)
  Waiting --> Failed : 8 attempts used
  Failed --> Sent : admin presses Retry and it works
  Waiting --> Failed : connection deleted
  Sent --> [*]
```

</details>
<!-- /diagram -->

<!-- diagram:delivery-and-retry -->
![delivery and retry](img/flows-delivery-and-retry.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: delivery-and-retry
flowchart TD
  A["Message to send"] --> B{"Connection on?<br/>Webhooks feature on?"}
  B -- "no" --> X1["Not queued"]
  B -- "yes" --> C["Sign it and POST (10 second limit,<br/>redirects are not followed)"]
  C --> D{"2xx?"}
  D -- "yes" --> E["Mark Sent"]
  D -- "no" --> F["Count the attempt and set the next try time"]
  G["Cron every 5 minutes"] --> H["Pick waiting rows whose time has come"] --> C
```

</details>
<!-- /diagram -->

The receiver may see the same message more than once; it should use `requestId` to ignore repeats.

## 11. Sheet and schema updates

New sheets and new columns are a Worker-only change (`worker/schema.js`); the script only has to be the generic adapter.

<!-- diagram:schema-updates -->
![schema updates](img/flows-schema-updates.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: schema-updates
flowchart TD
  A["Any request: Worker reads from Apps Script"] --> B{"Script adapter version 4 or newer?"}
  B -- "no" --> X1["Skip new features,<br/>old behaviour keeps working"]
  B -- "yes" --> C{"Script's stored schema hash<br/>equals the Worker's?"}
  C -- "yes" --> D["Carry on"]
  C -- "no" --> E["Worker sends the schema (migrate)"]
  E --> F["Script creates missing tabs and<br/>adds new columns at the end only"]
  F --> G{"Change is safe?<br/>(no rename, reorder, delete, or loosening of rules)"}
  G -- "no" --> W["Skip that tab and warn"]
  G -- "yes" --> H["Store the new schema and hash"]
  W --> I["Read again and carry on"]
  H --> I
```

</details>
<!-- /diagram -->

## 12. Request log and tamper check

<!-- diagram:request-log -->
![request log](img/flows-request-log.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: request-log
flowchart TD
  A["Every request,<br/>allowed or refused"] --> B["Log row: own UUID, time, user,<br/>role, IP, action, outcome,<br/>raw request data, readable message,<br/>request id, transaction UUID"]
  B --> C{"A write?"}
  C -- "yes" --> D["Saved in the same batch<br/>as the data"]
  C -- "no (read or refusal)" --> E["Saved just after<br/>the answer"]
  D --> F["Script adds a signature:<br/>HMAC of this row and<br/>the previous signature"]
  E --> F
  G["Check the log (admin)"] --> H["Recompute every signature<br/>in order"]
  H --> I{"All match?"}
  I -- "yes" --> J["No edits or deleted rows"]
  I -- "no" --> K["Report the first row<br/>that does not match"]
```

</details>
<!-- /diagram -->

Two signature formats are accepted. Entries written before adapter 6 were signed keeping empty trailing cells and counting only the columns before the signature column; newer entries ignore empty trailing cells and sign every column except the signature. The check tries both for each entry, so old entries verify without being touched, while any real edit, deletion or reordering is still found.

PINs, tokens and secrets are never written to the log.

## 13. Barcode scanning with the phone camera

For sellers (`shop.sell`): Shop tab, then **ขาย (POS)**, then the camera box. Each product can have a barcode (set in the Products screen, or by scanning it into the form).
A scanner that acts as a keyboard (USB or Bluetooth) can type into the box on the same page.

<!-- diagram:scan-and-sell -->
![scan and sell](img/flows-scan-and-sell.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: scan-and-sell
flowchart TD
  A["Seller opens Shop, then POS,<br/>opens the camera box and taps Open camera"] --> B["Browser asks for the camera<br/>(first time only)"]
  B --> C{"Camera allowed?"}
  C -- "no" --> X["Show a clear Thai message<br/>(allow it in browser settings)"]
  C -- "yes" --> D{"Browser has its own<br/>barcode detector?<br/>(Chrome on Android)"}
  D -- "yes" --> E["Use it"]
  D -- "no" --> F["Load the bundled decoder (ZXing)<br/>once, from this site"]
  E --> G["Look at a picture about every 0.15 s<br/>(pictures never leave the phone)"]
  F --> G
  G --> H{"Same code still in view?"}
  H -- "yes" --> G
  H -- "no" --> I{"Barcode or SKU in the<br/>product list?"}
  I -- "no" --> J["Say so, low beep"]
  I -- "yes" --> K{"For sale and in stock?"}
  K -- "no" --> J
  K -- "yes" --> L["Add 1 to the cart, beep"]
  L --> G
  L --> M["Seller confirms: the normal sale<br/>(server price, one atomic save)"]
```

</details>
<!-- /diagram -->

The camera needs HTTPS and the browser's permission. The camera box is kept between redraws so the camera stays on after each sale. It is switched off when the seller
leaves the page, signs out, or hides the app. The server accepts a product barcode (unique, 3 to 40 letters or digits, kept as text so leading zeros survive) and the
external API accepts `{"barcode": "...", "qty": 1}` in a sale line instead of `sku`.

## 14. Automatic Apps Script update

Feature switch `autoUpdate`. The Worker carries a copy of `apps-script/Code.gs` (`worker/script-source.js`, built by `npm run script:build`). Every 30 minutes (cron) and
whenever an admin taps **Update now**, it compares the deployment's version description with the code it carries and, if different, updates the script through the Google Apps Script API.
It needs two Cloudflare secrets (the Google OAuth client id and secret) plus a one-time **Connect Google** button in the website (see the README); without them the feature does nothing.

<!-- diagram:script-auto-update -->
<!-- diagram:script-auto-update -->
![script auto update](img/flows-script-auto-update.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: script-auto-update
flowchart TD
  A["Cron (checks every 30 min),<br/>or admin taps Update now"] --> B{"Feature on and Google<br/>connected from the website?"}
  B -- "no" --> Z["Do nothing"]
  B -- "yes" --> C{"Another update running?<br/>(lock younger than 5 min)"}
  C -- "yes" --> Z
  C -- "no" --> D["Take the lock"]
  D --> E["Open the stored token (decrypted with<br/>API_SECRET), ask Google for a short access token"]
  E --> F{"Deployment already has<br/>this code's marker?"}
  F -- "yes" --> R["Release lock: current"]
  F -- "no" --> G["Replace only the Code file,<br/>keep appsscript.json"]
  G --> H["Save a new version<br/>(description = marker)"]
  H --> I["Point the same deployment at it<br/>(web address unchanged)"]
  I --> J{"Script answers with the<br/>expected adapter number?"}
  J -- "yes" --> K["Log: updated, release lock"]
  J -- "no" --> L["Point the deployment back<br/>to the old version, log, release lock"]
```

</details>
<!-- /diagram -->
<!-- /diagram -->

Safe by design: a HEAD deployment or a project without a `Code` file is refused before anything is written, every attempt is written to the request log (user `system`,
never a secret), and a failed check rolls back to the previous version.

**Connecting Google (once, from the website, no computer scripts):** the admin enters the Script ID and taps *Connect Google account*. The Worker returns a Google link with a signed,
10-minute `state`; Google sends the admin back to `/oauth/google/callback`; the Worker checks the `state`, swaps the code for a refresh token, encrypts it (AES-GCM, key derived from `API_SECRET`)
and stores it in Script Properties (`google:auth`). The deployment id is read from `APPS_SCRIPT_URL` (both the normal address and the school-domain form `/a/macros/<domain>/s/<id>/exec`); if it cannot be read the admin enters it once in the same screen. Disconnect deletes it.

## 15. Payment method, shift summary and charts

A sale is paid by **cash** or by **transfer / PromptPay** (web screen, and `payment` in `POST /v1/sales`: `"cash"` default or `"transfer"`).
A transfer is a full sale (stock, sales totals and the member's purchases count it) but it does **not** add cash to the shop box, so the day still closes on the real drawer count.
Cancelling a sale copies its payment method into the reversing entry. The sale row's column **ช่องทางชำระ** holds the method.

<!-- diagram:payment-and-shift -->
<!-- diagram:payment-and-shift -->
![payment and shift](img/flows-payment-and-shift.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: payment-and-shift
flowchart TD
  A["Seller confirms a sale"] --> B{"Payment?"}
  B -- "cash" --> C["Sale row: amount = total,<br/>cash effect = total"]
  B -- "transfer / PromptPay" --> D["Sale row: amount = total,<br/>cash effect = 0"]
  C --> E["Stock moves, same save"]
  D --> E
  E --> F["Shift summary (today):<br/>bills, total, cash, transfer"]
  E --> G["Drawer total in the shop box<br/>= cash sales only"]
  G --> H["Close day: counted cash<br/>vs the drawer total"]
```

</details>
<!-- /diagram -->
<!-- /diagram -->

The sales-today card at the top of the Shop screen shows today's bills, total, cash and transfer; the drawer total is shown only to people with `cash.view`.

**Charts** (Reports tab, *Graph*; permission `report.view`; action `chartData`): the server adds up income (sales including transfers, plus other income) and expense
(buying stock, other expenses) per day, or per month for *this year* and *all*. Cancelled entries are taken off their original type. Deposits, withdrawals, shares and opening cash are not
income or expense. The screen draws a line chart and category bars itself (no chart library, so the strict security policy is untouched).

**Colour themes**: five palettes (teal, ocean, plum, amber, graphite) chosen in Account menu; stored only in that device's browser, no server data.

## 16. POS screen

Shop tab, **ขาย (POS)** (permission `shop.sell`) is the one place for selling at the counter. It replaces the old separate tap-to-sell and scan screens.

<!-- diagram:pos-screen -->
<!-- diagram:pos-screen -->
![pos screen](img/flows-pos-screen.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: pos-screen
flowchart TD
  A["Open Shop, then POS<br/>(sales-today card on top)"] --> B["Add items: tap a product,<br/>type a name or SKU,<br/>scan with the camera,<br/>or shoot a USB scanner"]
  B --> C["Cart: change quantities,<br/>optional member"]
  C --> D{"Park this bill<br/>for later?"}
  D -- "yes" --> E["Saved on this device only<br/>(cleared at sign-out)"]
  E --> F["Resume from Parked bills"]
  F --> C
  D -- "no" --> G{"Payment"}
  G -- "cash" --> H["Quick cash buttons,<br/>change shown on screen"]
  G -- "transfer / PromptPay" --> I["No drawer cash"]
  H --> J["Server prices the sale,<br/>moves stock, one atomic save"]
  I --> J
  J --> K["Receipt: copy or print"]
  K --> L["Today's sales list:<br/>tap a sale to view or cancel it"]
```

</details>
<!-- /diagram -->
<!-- /diagram -->

Prices, stock and totals are always decided by the server; the received amount and change are only a convenience on the screen. A parked bill stores just SKUs, quantities and the member code in the
browser (`localStorage`) and is deleted at sign-out. Cancelling a sale needs `txn.void`, as before.

## 17. Money requisition (เบิกเงิน)

Feature switch `requisition`. Someone who needs cash for the co-op (for example to buy ingredients) asks for it; a **different** person approves and hands over the money. Permissions: `requisition.request` and
`requisition.approve`. Admins are not exempt: nobody approves their own request.

<!-- diagram:requisition-flow -->
<!-- diagram:requisition-flow -->
![requisition flow](img/flows-requisition-flow.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: requisition-flow
flowchart TD
  A["Requester: amount and purpose<br/>(Record tab, ขอเบิกเงิน)"] --> B{"Enough cash in the shop box<br/>after money already reserved<br/>by waiting requests?"}
  B -- "no" --> X["Refuse, show the most they can ask"]
  B -- "yes" --> C["Request saved as an event<br/>(sheet คำขอเบิกเงิน), cash reserved"]
  C --> D{"Approver: a different person<br/>with requisition.approve"}
  D -- "cancel (requester only)" --> E["Cancelled"]
  D -- "reject (reason needed)" --> F["Rejected"]
  D -- "approve" --> G{"Day open and cash still enough?"}
  G -- "no" --> X
  G -- "yes" --> H["Money entry เบิกเงิน:<br/>shop box cash goes down"]
  H --> I["Event: approved, with the entry id"]
  I --> J["Cancel the entry later with the normal void<br/>(reversing entry)"]
```

</details>
<!-- /diagram -->
<!-- /diagram -->

While a request waits, its amount is reserved, so total requests can never exceed the cash in the shop box. The money entry counts as an expense in reports and charts. The feature cannot be switched off while a request is waiting.
The share box is never used for requisitions. The rules about how the money is accounted for afterwards (receipts, returning change) are not built because the co-op's own rules are not known.

## 18. Export, statements, counting by denomination, year-end tools

Each has its own feature switch (Admin tab): `export`, `statement`, `denominations`, `yearEnd`.

**Export (`export`, permission `export.data`).** Admin tab, *ส่งออกข้อมูล (CSV)*: download members (with balances), all money entries, or the daily closings as a CSV file (opens in any spreadsheet).
The file holds member names, so only people with the permission can get it, and every download is in the request log. Cells that start with a formula character are prefixed so a spreadsheet will not run them.

**Member statement (`statement`).** In a member's dialog, *ใบสรุปบัญชี*: entries with running savings and share balances for a date range, opening and closing balances, shop purchases, and a print button.
Needs `members.history` (or the member's own `self.history`).

<!-- diagram:closing-by-denomination -->
<!-- diagram:closing-by-denomination -->
![closing by denomination](img/flows-closing-by-denomination.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: closing-by-denomination
flowchart TD
  A["Closing screen: open<br/>count by note and coin"] --> B["Enter how many of each:<br/>1000, 500, 100, 50, 20, 10,<br/>5, 2, 1, 0.50, 0.25"]
  B --> C["Screen adds them up<br/>and fills the counted amount"]
  C --> D["Close day"]
  D --> E{"Server: do the notes and coins<br/>add up to the counted amount?"}
  E -- "no" --> X["Refuse, show both totals"]
  E -- "yes" --> F["Closing saved with the breakdown<br/>(shown in the closings list)"]
```

</details>
<!-- /diagram -->
<!-- /diagram -->

<!-- diagram:year-end -->
<!-- diagram:year-end -->
![year end](img/flows-year-end.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: year-end
flowchart TD
  A["Members tab, Year-end tools"] --> B["Import a list<br/>(paste or .csv: name, class)"]
  A --> C["Promote classes<br/>(all classes move at once)"]
  A --> D["Close graduates of a class"]
  B --> E["Same checks as adding members<br/>(no duplicates, up to 200)"]
  C --> F["Each active member's class changes<br/>old class decides the new one"]
  D --> G{"Savings and shares<br/>both zero?"}
  G -- "yes" --> H["Account closed"]
  G -- "no" --> I["Skipped and listed,<br/>withdraw or refund first"]
```

</details>
<!-- /diagram -->
<!-- /diagram -->

Money entries are append-only, so closing or promoting never changes past entries; the old class and name stay on them.

## 19. SQLite main database with the Google Sheet as a synchronised copy

Admin tab, *ฐานข้อมูลหลัก (SQLite)*. A Cloudflare **Durable Object** holds a SQLite database and handles one request at a time. It speaks the same operations as the Apps Script adapter
(read, commit, query, migrate, verify, info, logTail), so every rule in the Worker is unchanged. A test sends identical operation sequences to the real Apps Script code and to the SQLite store and compares every reply.

<!-- diagram:sqlite-primary -->
<!-- diagram:sqlite-primary -->
![sqlite primary](img/flows-sqlite-primary.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: sqlite-primary
flowchart TD
  A["Before the move:<br/>the object forwards everything<br/>to Apps Script and the Sheet"] --> B["Admin taps Move to SQLite"]
  B --> C["Pause writes for a few seconds<br/>and copy every sheet, user, group,<br/>key and switch into SQLite"]
  C --> D{"Row counts equal and the Sheet itself<br/>says the request log is intact?"}
  D -- "no" --> X["Cancel, nothing changes,<br/>Sheet stays the main database"]
  D -- "yes" --> E["SQLite is the main database"]
  E --> F["Every read and write is answered<br/>by SQLite (works if Google is down)"]
  F --> G["Each saved change is queued<br/>in the same transaction"]
  G --> H["Queue is sent to Apps Script in order<br/>(repeat-safe, retried with back-off,<br/>also on the 5-minute cron)"]
  H --> I["Google Sheet copy is up to date"]
  E --> J{"Admin wants the Sheet<br/>as main again?"}
  J -- "queue empty" --> K["Switch back, Sheet is complete"]
  J -- "queue not empty" --> L["Refused until it is empty"]
```

</details>
<!-- /diagram -->
<!-- /diagram -->

Rules: the copy goes one way (SQLite to Sheet); edits made by hand in the Sheet are not read back and can be overwritten, and a hand edit of the request-log tab breaks the move: the Sheet's own check (the one behind *Activity log*) must pass, and the refusal names the first bad row. If the Sheet says the log is intact but SQLite recomputes different signatures, the old part is accepted as checked and only new entries are verified from the move onwards. The queue keeps its order, so
the chained request-log signatures come out identical in both places. If the Sheet refuses an item, the queue stops, the screen shows the error, and an admin can retry, or skip that item and then run *verify*.
Counts per sheet can be compared with *Check against Google Sheets*. Sessions, PINs and permissions carry over because users and keys are copied with the data and `API_SECRET` is unchanged.

## 20. Clearing a requisition, daily summary, reorder list, cost, discounts, alerts, sign-out

Every feature here has its own switch in the Admin tab (all on by default): `requisitionClearing`, `shareChart`, `dayReport`, `reorderList`, `profit`, `discounts`, `alerts`, `sessions`.

<!-- diagram:requisition-clearing -->
<!-- diagram:requisition-clearing -->
![requisition clearing](img/flows-requisition-clearing.png)

<details><summary>Diagram source (Mermaid; GitHub's website also draws it)</summary>

```mermaid
%% name: requisition-clearing
flowchart TD
  A["Approved requisition:<br/>cash is out of the shop box"] --> B["Requester spends it<br/>and brings receipt and change"]
  B --> C["A different person with<br/>requisition.approve opens the request"]
  C --> D["Enter what was really spent<br/>and what it was (receipt no.)"]
  D --> E{"Spent more than<br/>the approved amount?"}
  E -- "yes" --> X["Refuse: ask for a new<br/>requisition for the extra"]
  E -- "no" --> F{"Any change left?"}
  F -- "yes, and day is open" --> G["Money entry คืนเงินเบิก<br/>puts the change back in the shop box"]
  F -- "no" --> H["No money entry"]
  G --> I["Event เคลียร์เงิน saved<br/>(spent, returned, receipt note)"]
  H --> I
  I --> J["Reports and charts count only<br/>the amount really spent"]
```

</details>
<!-- /diagram -->
<!-- /diagram -->

**Clearing (`requisitionClearing`).** The person who clears must not be the requester. Spent can be 0 up to the approved amount; a receipt or item note is required. Each approved request shows *not cleared* or *cleared* in its list.
The two new columns of the requisition tab (`ใช้จริง`, `เงินคืน`) are filled by the clearing event.

**Share chart (`shareChart`).** In the monthly report, each member's share of all shares as a percentage. Only people who may see the member list get it (it contains names).

**Daily summary (`dayReport`, permission `report.view`).** Reports tab, *รายวัน*: sales (bills, cancelled, cash, transfer, by seller), other income and expense, requisitions and returned change, savings and shares movements, cash that should be in each box at the end of the day, and that day's closings. Printable for a teacher or committee.

**Reorder list (`reorderList`).** Shop > Stock: products at or below their reorder point with a suggested quantity (enough to reach twice the reorder point), printable, with a rough budget when costs are set.

**Cost and estimated profit (`profit`).** Products get a cost per unit (column `ต้นทุนต่อหน่วย`, set with permission `shop.products`; it is not sent through the external API). The monthly shop report shows an *estimate*: (current price minus current cost) times units sold, only for products with a cost, before discounts. It is not an accounting profit.

**Discounts (`discounts`, permission `shop.discount`).** The POS cart can take a discount in baht, smaller than the total. The sale is stored for the amount after the discount (the note says how much was discounted); stock and unit prices are unchanged. The same `discount` field works in `POST /v1/sales` and is sent on the outgoing `sales` event.

**Alerts (`alerts`).** When on, the connected apps can receive one-line messages: `alert.requisition`, `alert.refund` (a new request is waiting) and `alert.stock` (a product has just reached its reorder point; sent once per crossing). They are posted to the connection's address as `POST /v1/alerts` (outgoing only; there is no matching inbound route). Body: `{ "requestId": "...", "alerts": [{ "type": "...", "text": "..." , ...details }] }`, signed like every other outgoing message,
so a chat bot or any notifier can forward `text`. Choose the alert kinds on the connection (Admin tab > connections).

**Sessions (`sessions`).** Admin tab, *การเข้าใช้งาน*: each user's last sign-in time, a button to sign one person out, and one to sign everyone out (including yourself). Signed-out devices must enter the PIN again (the PIN is unchanged).
Sessions carry an issue time; sign-out stores a cut-off time and every older session stops working. Sessions issued before this feature existed count as oldest.

