# FMCSA Carrier, Insurance & Risk Bulk Enricher

> **Public Beta:** Verify critical outputs independently while active hardening is underway.

**Zero-maintenance bulk vetting for U.S. motor carriers — USDOT/MC lookup, 7-dataset FMCSA compliance enrichment, and deterministic 0–100 double-brokering risk scoring, by [VelaGrid Labs](https://velagridlabs.com).**

Each carrier comes back as one audit-ready structured record: FMCSA census profile, federal out-of-service orders, operating-authority status and grant date, BIPD insurance filings, operating authority suspension notices, 24-month crash history, and an explainable **0–100 double-brokering risk score** where every point is documented. Grounded in authoritative U.S. DOT / FMCSA federal compliance records with zero LLM hallucinations — connect in 30 seconds for bulk batches, scheduled carrier-list re-checks, webhooks, n8n/Make, or AI agents over MCP without maintaining multi-dataset joins or rate-limit handling yourself.

---

## Use cases

- **Freight brokers and 3PLs:** screen a carrier list before tendering loads; catch carriers under a federal out-of-service order or without active operating authority, flag operating authority granted or USDOT numbers registered in the last 90 days ([how it is dated](#new-authority-detection)), motor carriers with zero trucks, and recent suspension notices.
- **Factoring and cargo insurance:** enrich a portfolio of USDOT numbers with fleet size, filings and crash counts.
- **Compliance teams:** re-run your approved-carrier list on a schedule and review score changes.
- **Sales and lead generation:** find carriers by name and state with registered phone, email and fleet size.
- **AI agents:** give an assistant a "check this carrier" tool through MCP.

---

## Input

Provide at least one of `dotNumbers`, `mcNumbers`, `usdotsText` or `searchQueries`.

```json
{
  "dotNumbers": ["264184"],
  "mcNumbers": ["MC-138328"],
  "searchQueries": ["Schneider National"],
  "stateFilter": "WI",
  "maxResultsPerQuery": 5
}
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `dotNumbers` | string[] | | USDOT numbers (1–9 digits) in any common form: `264184`, `USDOT#264184`, `USDOT 264184`, `DOT: 264184`, `US DOT 264184`, `000264184`, `264184.0`, `1,451,130`. A pasted CSV row (`"264184","ACME LLC"`, `ACME LLC,264184`, `USDOT#264184, MC-133655`) is one carrier; an entry listing several numbers (`264184, 239039`) is split. An entry labelled `MC-…` is looked up as a docket. Leading zeros and duplicates are removed. |
| `mcNumbers` | string[] | | `MC-123456`, `MC123456`, `MC#123456`, `MC 123456`, `MC - 123456`, `MX-…`, `FF-…`; bare digits mean MC. |
| `usdotsText` | string | | Pasted lines or a CSV/TSV table. A header naming a USDOT/DOT and/or MC/docket column limits reading to those columns (bare digits under MC mean MC); without one, each row gives one carrier. Lines with no valid number become free `error` rows. |
| `searchQueries` | string[] | | Legal or DBA name **prefix**, 2–80 characters. Active USDOT registrations first, then the closest name matches. **Every returned `ok` match is billed**, see [pricing](#pay-per-event-pricing). |
| `stateFilter` | string | | 2-letter US/CA/MX code. Applies to name searches only. |
| `maxResultsPerQuery` | integer 1–50 | `10` | Most carriers one name search can return, and bill. |
| `maxItems` | integer 1–5000 | `200` | Cap on records written, including free ones. |
| `includeInsurance` | boolean | `true` | Insurance filings. |
| `includeRevocations` | boolean | `true` | Suspension and revocation notices. |
| `includeCrashes` | boolean | `true` | 24-month crash history. |
| `maxConcurrency` | integer 1–10 | `3` | Inputs processed in parallel. |
| `socrataAppToken` | secret string | | Optional data.transportation.gov app token. |

---

## Output

One record per carrier. A carrier matched by several inputs appears (and is billed) once; USDOT lookups take precedence over docket lookups, then name searches. If a docket number is listed on several USDOT registrations, the active one is returned and the others are named in `enrichmentWarnings`.

Abridged example from a live run (contact email replaced):

```json
{
  "inputType": "mc",
  "inputValue": "MC-138328",
  "status": "ok",
  "dotNumber": "53467",
  "docketNumber": "MC-138328",
  "legalName": "WERNER ENTERPRISES INC",
  "statusCode": "A",
  "statusLabel": "Active",
  "usdotStatusLabel": "Active",
  "operatingStatus": "ACTIVE",
  "operatingStatusLabel": "Active",
  "operationType": "Interstate",
  "phyAddress": "14507 FRONTIER ROAD",
  "phyCity": "OMAHA",
  "phyState": "NE",
  "phone": "(402) 895-6640",
  "emailAddress": "contact@example.com",
  "powerUnits": 9863,
  "totalDrivers": 9107,
  "mcs150Date": "2024-07-23",
  "addDate": "1974-06-01",
  "authorityAgeDays": 19183,
  "authorityGrantDate": "1992-04-24",
  "authorityGrantAgeDays": 12646,
  "authorityHistoryStatus": "ok",
  "safetyRating": "Satisfactory",
  "insurance": {
    "status": "ok",
    "activeBipd": true,
    "bipdStatus": "active",
    "activeBipdPolicyCount": 3,
    "bipdCancellationNoticeCount": 0,
    "bipdCancellationDate": null,
    "policyCount": 4,
    "maxCoverageUsd": 4000000,
    "insurers": ["Ace American Insurance Company", "Self-Insured", "Palisades Insurance Company"],
    "filings": [
      {
        "formCode": "BMC-91X",
        "type": "BIPD",
        "coverageClass": "Excess",
        "coverageUsd": 4000000,
        "effectiveDate": "2025-08-01",
        "insurer": "Ace American Insurance Company",
        "isCancellationNotice": false,
        "state": "active",
        "cancellationDate": null
      }
    ]
  },
  "revocations": { "status": "ok", "count": 0, "recentOrderDate": null, "orders": [] },
  "crashes": { "status": "ok", "windowMonths": 24, "count": 695, "fatalities": 11, "injuries": 315, "towAways": 671 },
  "outOfService": { "status": "ok", "inEffect": false, "activeOrderCount": 0, "rescindedOrderCount": 0, "orders": [] },
  "operatingAuthority": { "status": "ok", "overall": "ACTIVE", "carrierAuthority": "ACTIVE", "brokerAuthority": "NONE_ON_FILE", "authorities": [ "…" ] },
  "riskScore": 4,
  "riskLevel": "LOW",
  "riskFlags": [
    { "code": "OVERDUE_MCS150", "severity": "high", "points": 18, "label": "Overdue MCS-150 Filing (> 24 Months)", "detail": "Last MCS-150 update was 2024-07-23." }
  ],
  "enrichmentWarnings": [],
  "carrierShieldUrl": "https://carriershield.velagridlabs.com/carrier/53467",
  "fetchedAt": "2026-12-08T21:19:10.768Z"
}
```

`status` is `ok`, `not_found` or `error`. Each of `insurance`, `revocations`, `crashes`, `outOfService` and `operatingAuthority` has its own `status`: `ok`, `unavailable` (the source failed) or `skipped`. The out-of-service and authority checks always run; they cannot be switched off.

### Out-of-service orders and operating status

`outOfService` lists FMCSA out-of-service orders (dataset `p2mt-9ige`). An order with no rescind date is **in effect** (`inEffect: true`): the carrier may not operate until FMCSA rescinds it, even though its USDOT number can still read Active. `latestOrderDate` and `latestOrderReason` describe the newest order in effect. Rescinded orders stay in `orders` as history and are not scored.

`operatingAuthority` summarises the carrier's operating authorities (dataset `inys-ebih`): `overall` is `ACTIVE` (any authority active), `PENDING`, `INACTIVE` (all inactive or withdrawn) or `NONE_ON_FILE`. That file covers only part of carriers, so `NONE_ON_FILE` means unknown, not inactive.

`operatingStatus` combines everything into one value you can act on:

| `operatingStatus` | Meaning |
| --- | --- |
| `OUT_OF_SERVICE` | A federal out-of-service order is in effect. `statusLabel` reads "Out of Service (federal order)"; `statusCode` and `usdotStatusLabel` keep the census USDOT status. |
| `USDOT_INACTIVE` | The USDOT registration is not active. |
| `AUTHORITY_INACTIVE` / `AUTHORITY_PENDING` | USDOT active, but no operating authority is active (all inactive, or only pending). `statusLabel` reads "Authority Inactive" or "Authority Pending" (priority: Out of Service > Authority Inactive > Authority Pending > Active); `usdotStatusLabel` keeps the census USDOT status. |
| `ACTIVE_UNVERIFIED` | USDOT active, but the out-of-service check did not answer this time. Do not treat the carrier as cleared. |
| `ACTIVE` | USDOT active and no out-of-service order in effect. |

### New-authority detection

`NEW_AUTHORITY_90D` looks at two dates and fires when **either** is 90 days old or less:

- **Authority grant** (`authorityGrantDate`, `authorityGrantAgeDays`): when the carrier's most recently granted operating authority was first granted, from FMCSA authority history (dataset `yu5v-wbh6`). This catches a USDOT number registered years ago that only now received its authority.
- **USDOT registration** (`addDate`, `authorityAgeDays`): when the USDOT number was added to the census.

The flag's `detail` names the date that triggered it. Good to know:

- An authority that is granted again after a suspension keeps its original date, so it is not reported as new.
- An established carrier that adds a further authority, such as broker authority, is flagged. The `detail` then also gives the date since which other authority has been on file.
- The public history does not cover every carrier. `authorityHistoryStatus` reads `no_grant_on_file` when it has no grant, and `unavailable` (with a warning) when it did not answer. Only the USDOT registration date is used then, so a recent grant can be missed.

### BIPD liability insurance and cancellations

`insurance.activeBipd` has three values, so "unknown" is never reported as "uninsured":

| `activeBipd` | `bipdStatus` | Meaning |
| --- | --- | --- |
| `true` | `active` | At least one BIPD filing (BMC-91 / BMC-91X) is in force today with no cancellation date. |
| `true` | `cancellation_pending` | Every in-force BIPD policy has a BMC-35 cancellation notice dated in the future (`bipdCancellationDate`). Coverage holds until then. |
| `false` | `cancelled` | A BMC-35 cancellation notice is in effect and no replacement BIPD filing is in force. |
| `false` | `not_yet_effective` | The only BIPD filings on record start in the future. |
| `null` | `unfiled` | The public insurance file has no BIPD filing for this carrier. Unknown, not uninsured: the file is partial. |

When the insurance section is `unavailable` or `skipped`, `activeBipd` and `bipdStatus` are `null`.

A BMC-35 is a notice of cancellation: its effective date is the date coverage **ends**, so it is never counted as coverage. `maxCoverageUsd`, `insurers` and `activeBipdPolicyCount` describe in-force BIPD policies only. Each filing carries `isCancellationNotice`, a `state` (`active`, `pending`, `cancelled`, `cancellation_effective` or `cancellation_scheduled`) and, for a cancelled or soon-cancelled policy, its `cancellationDate`. A notice cancels the policy with the same policy number; a separate policy, or a new filing on the same number that starts after the cancellation, keeps the carrier covered. `bipdCancellationNoticeCount` counts BIPD cancellation notices on file, including ones that have since been replaced.

---

## Risk score

Points are added up and clamped to 0–100: **LOW** 0–24, **MODERATE** 25–44, **HIGH** 45–69, **CRITICAL** 70+.

| Signal | Points |
| --- | --- |
| Federal out-of-service order in effect (`FMCSA_OUT_OF_SERVICE_ORDER`): always **CRITICAL**, score at least 85, removes the stability credits | +85 |
| Out-of-service orders on file, all rescinded (`OOS_ORDER_RESCINDED`, history only) | 0 |
| For-hire carrier or broker, every operating authority inactive / only pending; removes the stability credits | +45 |
| USDOT not active | +45 |
| Unsatisfactory safety rating | +45 |
| Operating authority granted or USDOT registered in the last 90 days / less than 180 days ago; the younger date counts, once | +25 / +12 |
| Active motor carrier with 0 power units, including carriers that also hold broker authority. Not applied to broker-only or other non-carrier entities (see below) | +25 |
| More than 4 drivers per power unit | +15 |
| MCS-150 older than 24 months / missing | +18 / +12 |
| Free webmail contact address | +8 |
| PO box, incomplete or undeliverable address, or no phone | +10 |
| Involuntary suspension notice in the last 12 months | +20 |
| Involuntary notices on 3 or more dates | +10 more |
| Voluntary suspension in the last 12 months | +5 |
| BIPD insurance cancelled (BMC-35 in effect, no replacement filing in force); also removes the two stability credits below | +25 |
| BIPD cancellation scheduled on every in-force policy | +10 |
| Active BIPD filing below $300,000 | +10 |
| No BIPD filing in the public file (`activeBipd: null`) | 0 |
| 3+ crashes and more than 0.5 per power unit (24 months) | +10 |
| Fatal crash, fleet under 100 units | +5 |
| Active, not rated Unsatisfactory, USDOT registered over 3 years ago, no authority granted in the last 180 days | −8 |
| Active, not rated Unsatisfactory, 10+ power units, no driver anomaly | −6 |

**Brokers and zero trucks:** brokers and freight forwarders normally run no trucks, so 0 power units is not a warning sign for them. The rule is skipped when the FMCSA census entity type (`carship`) lists only non-carrier roles (broker, freight forwarder, shipper, intermodal equipment provider, cargo tank facility) **and** no active motor carrier authority is on file. An entity registered as both carrier and broker is treated as a carrier.

A dataset that is unavailable or skipped never adds points. The out-of-service and operating-authority rules, the cancelled-insurance rule and the other registration-data rules match [CarrierShield](https://carriershield.velagridlabs.com). The zero-truck broker exemption and the new-authority rule above (authority grant date, day 90 counted as new) are not in CarrierShield yet, and the suspension, crash and other insurance rules are scored differently, so the two scores can differ.

---

## Read this before relying on the data

- **Insurance:** FMCSA's public insurance file does **not** cover every carrier. "No filing found" (`activeBipd: null`) is **not** proof a carrier is uninsured, so it adds **0 points**. A cancellation notice in effect is a positive finding and is scored. Always check the certificate of insurance.
- **Out-of-service orders:** an order without a rescind date is treated as in effect. If FMCSA lifted an order but has not yet published the rescind date, the carrier is still shown as out of service until the file updates.
- **Operating authority:** the public authority file does not cover every carrier. No record (`NONE_ON_FILE`) is not proof that authority is missing and adds **0 points**.
- **New authorities:** grant dates come from a public history file that does not cover every carrier. No `NEW_AUTHORITY_90D` flag is not proof that an authority is old; check `authorityHistoryStatus`.
- **Suspensions:** the public file starts in May 2026 and lists notices, which may since have been resolved.
- **Crashes:** records do not assign fault. Large fleets have large raw counts.
- The score is an automated screening aid built from public records. It is not legal advice, a credit rating, insurance verification or a finding of fraud. Verify operating authority and insurance directly before tendering freight.

---

## Pay-per-Event pricing

| Event | Price | Charged when |
| --- | --- | --- |
| `carrier-enriched` | **$0.004 per carrier** ($4 per 1,000) | A carrier record is delivered with `status: "ok"`. |

- **Name searches bill per match.** Each carrier a search returns with `status: "ok"` is one `carrier-enriched` event, up to `maxResultsPerQuery` per query (default 10, so at most $0.04 per query). Lower it for broad names, or use `dotNumbers` / `mcNumbers` when you know the carrier. A carrier already delivered in the same run is not billed again.
- **$0 for not-found, invalid input and failed lookups.** If every requested supplemental source fails for a carrier, the record is returned as `error` and not charged.
- If only some supplemental sources fail, the record is delivered as `ok` (charged), with the missing section marked `unavailable`.
- Set a maximum total charge on the run; the Actor stops cleanly when it is reached.
- Progress (`RUN_STATE`) is saved before every write and right after every charge, not only on periodic checkpoints, so a crash, timeout, abort, migration or resurrect never delivers or bills the same carrier twice within a run, and a carrier that reached your dataset is never left unbilled or billed again.
- `OUTPUT` is kept up to date during the run, written on abort, migration and shortly before the run timeout, and cumulative across resurrects: `status` (`succeeded`, `aborted`, `timeout`, `failed`), `runSegments`, and `charged` (the exact number of `carrier-enriched` events).

---

## Use with AI agents (MCP)

Connect through the [Apify MCP server](https://mcp.apify.com) from Claude, Cursor or any MCP client:

```json
{
  "mcpServers": {
    "apify": {
      "url": "https://mcp.apify.com/?actors=velagrid/fmcsa-carrier-enricher",
      "headers": { "Authorization": "Bearer YOUR_APIFY_API_TOKEN" }
    }
  }
}
```

Example prompt: *"Check MC-138328 and USDOT 264184. Which has the higher double-brokering risk, and why?"*

---

## Need a single lookup or a REST API?

[**CarrierShield**](https://carriershield.velagridlabs.com) by VelaGrid Labs offers free web lookups (for example [carriershield.velagridlabs.com/carrier/264184](https://carriershield.velagridlabs.com/carrier/264184)) and a [REST API](https://carriershield.velagridlabs.com/docs).

---

## Security and reliability

- Requests go only to `data.transportation.gov` over HTTPS, with redirects refused, timeouts, a response size cap and jittered retries on 429/5xx.
- Messy identifiers are normalized by one anchored, length-capped grammar (shared with CarrierShield); only 1–9 digit USDOT / 1–8 digit docket values ever reach a query, and search text is whitelisted and escaped.
- The optional app token is stored as a secret input and never logged.

Built and maintained by **VelaGrid Labs**. Not affiliated with or endorsed by the FMCSA or the U.S. Department of Transportation.
