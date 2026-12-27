# Flowcharts

How the main things work, step by step. See [`architecture.md`](architecture.md) for the parts and [`reference.md`](reference.md) for the exact lists
(actions, permissions, routes, sheets). Diagrams render on GitHub (Mermaid).

> **Keep this file current.** When behaviour changes, change the matching diagram in the same pull request (see [`CLAUDE.md`](../CLAUDE.md)).

1. [Every web request](#1-every-web-request) · 2. [Signing in](#2-signing-in) · 3. [Who may do what](#3-who-may-do-what) · 4. [Recording a money entry](#4-recording-a-money-entry) ·
5. [Closing the day](#5-closing-the-day-one-box-at-a-time) · 6. [Share refund approval](#6-share-refund-approval) · 7. [A shop sale](#7-a-shop-sale-web-or-api) ·
8. [External API requests](#8-external-api-requests-v1) · 9. [Two-way sync with another app](#9-two-way-sync-with-another-app) · 10. [Outgoing delivery and retry](#10-outgoing-delivery-and-retry) ·
11. [Sheet and schema updates](#11-sheet-and-schema-updates) · 12. [Request log and tamper check](#12-request-log-and-tamper-check)

## 1. Every web request

The browser sends `POST /api` with `{ action, data, token, requestId }`. The Worker answers with `{ ok, data }` or `{ ok:false, error }`.

```mermaid
flowchart TD
  A["POST /api"] --> B{"Known action?"}
  B -- "no" --> X1["Refuse"]
  B -- "yes" --> C{"Open action?<br/>(login, first admin)"}
  C -- "yes" --> L["Run it without a session<br/>(see Signing in)"]
  C -- "no" --> D["Check the signed session token"]
  D -- "bad or expired" --> X2["Refuse: sign in again"]
  D -- "ok" --> E["Read from Apps Script<br/>users, groups, members, entries,<br/>plus extra sheets the action needs"]
  E --> F{"User still exists,<br/>PIN not changed since,<br/>not signed out?"}
  F -- "no" --> X2
  F -- "yes" --> G["Work out the user's permissions"]
  G --> H{"Action allowed<br/>for these permissions?"}
  H -- "no" --> X3["Refuse: no permission"]
  H -- "yes" --> I{"Feature switch on?"}
  I -- "off" --> X4["Refuse: feature is off"]
  I -- "on" --> J{"Same requestId already saved?"}
  J -- "yes" --> R["Return the earlier result<br/>(nothing is saved twice)"]
  J -- "no" --> K["Run the action:<br/>check amounts, balances, rules,<br/>collect the changes"]
  K --> M["Add the request-log row<br/>and any outgoing messages<br/>to the same batch"]
  M --> N["Commit with the version number"]
  N --> O{"Someone else saved first?"}
  O -- "yes, up to 5 tries" --> E
  O -- "no" --> P["Done: answer the user"]
  P --> Q["After the answer:<br/>log reads and refusals,<br/>send outgoing messages"]
```

Every refusal is also recorded in the request log (with the reason).

## 2. Signing in

```mermaid
flowchart TD
  A["Username and PIN"] --> B["Count this attempt<br/>per name+machine and per name overall"]
  B --> C{"Lockout limit reached?"}
  C -- "yes" --> X1["Refuse: wait 15 minutes"]
  C -- "no" --> D["Check the PIN<br/>(a fake hash is computed for unknown names,<br/>so the time taken is the same)"]
  D --> E{"Correct?"}
  E -- "no" --> X2["Refuse: name or PIN wrong"]
  E -- "yes" --> F{"Member-only account<br/>and member login switched off?"}
  F -- "yes" --> X3["Refuse: member login is off"]
  F -- "no" --> G["Clear the attempt counters"]
  G --> H{"Old PIN storage format?"}
  H -- "yes" --> I["Upgrade the stored hash<br/>(same salt, no one is signed out)"]
  H -- "no" --> J["Issue a signed 6-hour session token"]
  I --> J
  J --> K{"Must set own PIN first?<br/>(new member account)"}
  K -- "yes" --> L["Browser asks for a new PIN,<br/>then signs in again"]
  K -- "no" --> M["Load the screen for this user"]
```

## 3. Who may do what

```mermaid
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

Permissions are re-read from the Sheet on every request, so an admin's change applies immediately. A user who can manage users but is not an admin cannot create
admins or hand out `users.manage`. Feature switches (savings, shares, shop, API, outgoing messages, member login) sit on top of permissions.

## 4. Recording a money entry

```mermaid
flowchart TD
  A["addTxn: type, amount, member, note"] --> B{"Permission txn.type?"}
  B -- "no" --> X1["Refuse"]
  B -- "yes" --> C{"Type needs approval?<br/>(share refund)"}
  C -- "yes" --> X2["Refuse: use Request refund"]
  C -- "no" --> D{"Feature for this type on?<br/>(savings, shares)"}
  D -- "no" --> X3["Refuse: feature is off"]
  D -- "yes" --> E["Which cash box?<br/>shares box for buying and refunding shares,<br/>shop box for everything else"]
  E --> F{"That box already closed today?"}
  F -- "yes" --> X4["Refuse: reopen the day first"]
  F -- "no" --> G["Parse the amount in satang<br/>(more than 0, within the limit)"]
  G --> H{"Money going out?"}
  H -- "yes" --> I{"Enough cash in this box?<br/>Enough savings or shares for this member?"}
  I -- "no" --> X5["Refuse: not enough"]
  I -- "yes" --> J["Give it a receipt number and a UUID"]
  H -- "no" --> J
  J --> K["Save the entry<br/>(rows are never changed afterwards)"]
```

A mistake is fixed by **voiding**: a new reversing entry in the same box (never an edit). Voiding a shop sale also puts the goods back into stock.

## 5. Closing the day, one box at a time

```mermaid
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

The other box is not affected. Old closing rows without a box close both boxes.

## 6. Share refund approval

```mermaid
stateDiagram-v2
  [*] --> Waiting : requestRefund (checks shares held, counting other waiting requests)
  Waiting --> Approved : decideRefund approve by a DIFFERENT person
  Waiting --> Rejected : decideRefund reject (reason required)
  Waiting --> Cancelled : cancelRefund by the person who asked
  Approved --> [*]
  Rejected --> [*]
  Cancelled --> [*]
```

```mermaid
flowchart TD
  A["Approver presses Approve"] --> B{"Same person as the requester?"}
  B -- "yes" --> X1["Refuse: someone else must approve<br/>(admins included)"]
  B -- "no" --> C{"Share box closed today?"}
  C -- "yes" --> X2["Refuse"]
  C -- "no" --> D{"Member still holds enough shares<br/>and the share box enough cash?"}
  D -- "no" --> X3["Refuse: request stays waiting"]
  D -- "yes" --> E["One save: the refund entry (share box)<br/>+ the Approved event with the entry UUID"]
```

Every event is a new row in `คำขอคืนหุ้น`; nothing is edited. The status is the latest event.

## 7. A shop sale (web or API)

```mermaid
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

Stock is never typed in. It is the sum of `ความเคลื่อนไหวสต็อก` (receive and void are plus, sale is minus).
Buying stock can be paid in the same save (an expense from the shop box).

## 8. External API requests (/v1)

Routes: `GET /v1/inventory`, `POST /v1/products`, `POST /v1/stock`, `POST /v1/sales`, `POST /v1/sales/void`.

```mermaid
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

Keys are made by the admin, shown once, stored as a hash, and each key lists what it may do.

## 9. Two-way sync with another app

The same message shapes go both ways. Changes that came in through an API key are not sent back to the app that used that key.

```mermaid
sequenceDiagram
  participant O as Other app
  participant W as This system (Worker)
  participant S as Google Sheet
  participant P as Another connected app

  Note over O,W: Inbound: the other app calls the API
  O->>W: POST /v1/stock with its API key
  W->>S: one save: stock movements + log row + outbox rows
  W-->>O: 200 result
  W->>P: signed POST, same body (outbox: stock)
  Note over W,O: not sent to the app that sent it,<br/>if its key is chosen as "do not echo to"

  Note over W,P: Outbound: a change is made on the web
  W->>S: one save: change + outbox row per connection
  W-->>W: answer the user first
  W->>O: signed POST (products, stock, sales or sales.void)
  O-->>W: 2xx = delivered
```

| Direction | Body (same shape) | Header naming the matching endpoint |
|---|---|---|
| in and out | `{requestId, products:[...]}` | `/v1/products` |
| in and out | `{requestId, items:[{sku, kind, qty}]}` | `/v1/stock` |
| in and out | `{requestId, sales:[{externalId, memberId, lines}]}` | `/v1/sales` |
| in and out | `{requestId, voids:[{externalId, reason}]}` | `/v1/sales/void` |

Outgoing messages carry `X-WRBL-Event`, `X-WRBL-Path`, `X-WRBL-Delivery` (the `requestId`), `X-WRBL-Timestamp` and `X-WRBL-Signature`
(`sha256=` HMAC of `timestamp.body` with the connection secret).

## 10. Outgoing delivery and retry

```mermaid
stateDiagram-v2
  [*] --> Waiting : queued in the same save as the change
  Waiting --> Sent : 2xx answer
  Waiting --> Waiting : failed, try again later<br/>(1, 5, 15 min, 1, 3, 6, 12, 24 h)
  Waiting --> Failed : 8 attempts used
  Failed --> Sent : admin presses Retry and it works
  Waiting --> Failed : connection deleted
  Sent --> [*]
```

```mermaid
flowchart TD
  A["Message to send"] --> B{"Connection on?<br/>Webhooks feature on?"}
  B -- "no" --> X1["Not queued"]
  B -- "yes" --> C["Sign it and POST (10 second limit,<br/>redirects are not followed)"]
  C --> D{"2xx?"}
  D -- "yes" --> E["Mark Sent"]
  D -- "no" --> F["Count the attempt and set the next try time"]
  G["Cron every 5 minutes"] --> H["Pick waiting rows whose time has come"] --> C
```

The receiver may see the same message more than once; it should use `requestId` to ignore repeats.

## 11. Sheet and schema updates

New sheets and new columns are a Worker-only change (`worker/schema.js`); the script only has to be the generic adapter.

```mermaid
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

## 12. Request log and tamper check

```mermaid
flowchart TD
  A["Every request, allowed or refused"] --> B["Log row:<br/>own UUID, time, user, role, IP, action,<br/>outcome, raw request data, readable message,<br/>request id, transaction UUID"]
  B --> C{"A write?"}
  C -- "yes" --> D["Saved in the same batch as the data<br/>(no data change without a log row)"]
  C -- "no (read or refusal)" --> E["Saved just after the answer"]
  D --> F["Script adds a signature:<br/>HMAC of this row and the previous signature"]
  E --> F
  G["Check the log (admin)"] --> H["Recompute every signature in order"]
  H --> I{"All match?"}
  I -- "yes" --> J["No edits or deleted rows"]
  I -- "no" --> K["Report the first row that does not match"]
```

PINs, tokens and secrets are never written to the log.
