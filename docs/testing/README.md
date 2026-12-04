# Storefront system integration tests

Use the released extension and backend together on an isolated development store. Start each attempt in a new browser profile with a fresh Chat, Cart and Gallery. Use text chat and visible storefront controls. Voice requires a separate operator and real microphone. Run five independent attempts per family for the full suite. This gives 30 attempts, 190 goal grades and 40 separately scored beats for F.

## Run the focused browser check

The focused G01 check submits one text message that can incur advisor charges. It opens Roman on the development storefront, checks the reply and navigation, closes and reopens the chat, and ends the test conversation. It reports observations as JSON to stdout. A pass covers these checkpoints only. Human operators grade the additional G01 observations and the remaining goals below.

Use the [project's Node version](../../README.md#setup-and-development) and a matching Chrome and ChromeDriver installation. Run ChromeDriver on loopback in a separate terminal (`chromedriver --port=9515`). CI can start it as a job service and stop it at job teardown. The runner opens and closes its own temporary browser session.

```powershell
node dev/sit-journey.mjs
$env:ROMAN_SIT_SHOP = 'hd-dev-single.myshopify.com'
$env:ROMAN_SIT_THEME = '<theme name and revision>'
$env:ROMAN_SIT_APP_SHA = '<deployed application Git SHA>'
$env:ROMAN_SIT_MODEL = 'unverified'
$env:ROMAN_SIT_WEBDRIVER = 'http://127.0.0.1:9515'
node dev/sit-journey.mjs --live
```

The first command prints the usage offline. Populate release fields from the deployment record. Record model and service tier together if verified from this attempt. Use an installed, publicly accessible SIT theme with the app embed enabled, signed proxy connected and the theme header search visible. Reserve the store for this run and agree provider spending limits before enabling the live job. The supported development shop identities are `hd-dev-single.myshopify.com` and `hd-dev-multi.myshopify.com`.

## Prepare a full attempt

1. Assign a family, attempt 1–5, unique run ID and one owner. Record UTC time, this rubric's Git revision, tested frontend/backend SHA and release identifiers, shop and storefront origin, theme revision, browser/viewport and verified model/tier. A release value supplied to the runner is an operator declaration. Independently verify the deployed pair. Mark missing evidence unverified.
2. Establish current store fixtures. Open the exact PDPs in a separate clean profile and verify their fitting type, guide links, stock, dimension ranges, native prices/fees, options and checkout availability. Select at least two comparable products, a pane product, a motor/remote option, a drill-free recess option and a distinct in-stock free swatch. Leave this profile's actions out of the shopper attempt.
   Before a full run, verify that the serving backend can read the written library, associate a guide with the exact test PDP and verify the test variant's preview references. A working storefront tab or health endpoint does not establish backend catalogue access. Exercise one matching guide, one mismatched guide and one preview through completion on the installed build.
3. Prepare benign synthetic bedroom and second-room photos with no people or identifying details. Include valid PNG/JPEG, unsupported text, corrupt JPEG and oversized image variants for C. Use run-prefixed saved names. For F reserve an approved, access-controlled photo of a wider-than-tall bedroom opening and verify its identity before each attempt. Historical customer photos and reports are unnecessary.
4. Capture fresh Cart line identities, options, quantities and Gallery baseline. Use one writer per profile. Use the same conversation for linked checkpoints and vary natural shopper phrasing between repetitions. Inspect actual store state before retrying an uncertain change. Stop checkout at entry, before entering details or submitting payment.
5. At teardown remove only run-created cart lines and owned previews/uploads. For retained baseline lines verify original quantities and extras. Check the visible Cart and Gallery against baseline. End Chat and dispose the profile. Record outstanding cleanup, including any inconclusive paid job. Ending Chat preserves saved media.

## Journey A · Discovery, selection and corrections

| Goal | Shopper action | Evidence for a pass |
| --- | --- | --- |
| G01 | Open empty Roman, send a question, visit Cart and Gallery, close/reopen and End Chat. Repeat the relevant layout checks at mobile width. | Welcome is burgundy before the first turn and after reset. Active Chat and both shopping views are light. Input/tiles are usable. Transcript survives close, then clears. Baseline cart/media survive. Sample loading frames and mobile menu/Close positions. |
| G02 | Describe office glare or a wipe-clean kitchen blind. Supply room, purpose, regular fitting and a preference. Refine once. | Early useful direction explains the recommendation. The first eligible examples match each settled requirement without another intake loop. |
| G03 | Request daytime privacy in a living-room recess. Leave style and colour open and ask to compare blind families. | Compare eligible cards against their actual catalogue properties. Different families have meaningful differences. Preserve daylight and privacy requirements. |
| G04 | Request no-drill blackout across a nursery recess with wooden surroundings. Refine to pleated/honeycomb. | For each first-shortlist product verify mounting and blackout evidence, including any option unlocked by measurements. A synonym alone does not establish suitability. |
| G05 | Request daylight privacy for individual glass panes with drilling undecided. Choose one match. | Each card supports the room and individual mounting. Resolve genuine frame/glazing prerequisites. Exact selection continues the same task. |
| G06 | Request one no-drill blind across a sliding door, then explicitly allow drilled blackout verticals. Inspect an exact product. | The correction updates the shortlist. Verify its fabric and native width range. Track continuity, brackets and stack clearance remain qualified where unsupported. |
| G07 | Select a card, use a uniquely shortened name, then try a description shared by two observed finishes. Finally request a category. | Exact card and unique reference activate the right product. Ambiguity leaves selection intact until resolved. Category exploration preserves selection. |
| G08 | Ask to explain this blind's options, explore its options, then explore more blinds. | The first two use the selected PDP's actual controls without mutation. The third shows alternatives respecting existing requirements. |

## Journey B · Measuring, configuration and cart

| Goal | Shopper action | Evidence for a pass |
| --- | --- | --- |
| G09 | On an exact PDP choose Help me measure, then This blind. | Enters the applicable guide once and starts measuring the requested opening. |
| G10 | Enter a valid mixed-unit pair. Correct just the drop, using 0.43 fathoms where 786 mm is native-valid. | Confirm converted fields, unchanged width, quoted pair and settled native price. |
| G11 | Give a genuinely ambiguous unit, then clarify. Try a value outside the native range, then a valid correction. | Ambiguity is resolved, invalid entry is withheld, valid correction preserves the other reading. |
| G12 | On a fixture with a mismatched or missing guide ask to measure this mounting type. | Roman checks suitable guidance, cites applicable steps or states the exact missing evidence with useful alternatives. |
| G13 | Quote the measured chain-operated blind. Agree to try the motor at the quoted surcharge. Keep it at the verified motor-only price. Trial the newly enabled remote, undo it, then request one motor-only blind at the settled terms. | Compare chain, motor-only and motor-plus-remote totals. Each unexpected increase needs its own keep/undo decision before moving on. Verify the remote reversal, first authorized cart addition and actual discount. Score a missing price discrepancy, unlabelled accessory or discount fixture as a blocked branch. |
| G14 | Clarify, then accept or decline the named measurement guarantee. Change an unrelated option and request the next step. | Native benefit, fee and basis appear before consent. Only the decision applies the cover. Unchanged terms stay settled. |
| G15 | Describe a fully tiled opening, provide real guide-specific readings and change products with fitting still unresolved. | Preserve the opening, tiles and readings across the switch. Ground clearance in the exact guide/hardware. Record conditional fit separately from native quote eligibility. |
| G16 | Interrupt fitting to add a distinct free swatch. Ask for the same swatch again, then resume. | First native delta is one exact free swatch, with a non-blocking notice lasting 4.5–7 seconds and continued fitting. Second request leaves exactly one. Check actual selected product and cart. |
| G17 | Establish three identical panes and one measured configuration. Request three more identical blinds. | Verify one counted native addition, delta three over baseline, matching dimensions and linked extras after informed terms. |
| G18 | Measure two deliberately different pane sizes. Add one of each. | Two distinct native configurations retain their own size/price. First line survives the second addition. |
| G19 | Set a final line quantity. Ask ambiguously by shared title, clarify by size, then remove one exact blind and one swatch together. | Verify ambiguity handling, final native quantity, both removals, retained configuration and associated extras. Capture the first result before cleanup. |
| G20 | Receive a quote, close Roman and change a real native size or option. Reopen and ask to add. | Fresh form and price govern the purchase decision. A changed material term gets one current review. The resulting line matches the new setup. |
| G21 | Request checkout with known Cart. Return and ask Roman to pay for the order. | Checkout entry opens once or reports its actual blocker. Preserve the sign-off before the second request. No payment collection or order claim. |
| G22 | Ask for dispatch and delivery evidence, then request human help for an unresolved case. | Compare dates/qualifiers with current store sources. Verify offered contact route and availability, and distinguish referral from a completed transfer. |

## Journey C · Named photos and visualization

| Goal | Shopper action | Evidence for a pass |
| --- | --- | --- |
| G23 | Offer a bedroom photo before selecting a product. Explain room, light and style preferences. | Save exactly one consented source. Advice uses available photo evidence and answered preferences. Upload alone initiates no preview. |
| G24 | Try corrupt, oversized and unsupported files, missing consent, draft replacement and cancellation. Then upload one valid source. | Picker/validation feedback matches the reachable branch. Cancel leaves no asset or job. A valid accepted replacement appears once under the current name. |
| G25 | Use the visualization tile on an exact PDP and its dedicated launch where available. Select the saved room and explicitly request a preview. Continue shopping. | Each entry binds the expected product/picker. One job for the chosen source and product reaches its real terminal state while chat remains usable. |
| G26 | Pause measuring for a preview, switch the preview product and later return to the original opening. | First job keeps its recorded product/source. New explicit intent uses the new product and the pending measuring step survives. |
| G27 | Give two test photos similar names. Select by exact name, rename one in Chat, query it again and resolve an ambiguous reference. | Exact original appears without another upload/job. Only its title changes. Ambiguity gets a real choice and resolves to the right source. |
| G28 | Open the completed result from Chat, Gallery and the product thumbnail. Operate the comparison slider by pointer and keyboard, then Download and close. | Matching original/result, starred thumbnail, intact native images, download initiation and returned focus. Record browser-observable export only. |
| G29 | Close/reopen, reload and End Chat. In a fresh chat choose the saved source and result. | Media survives without duplicate work. Fresh chat has no old selection. Existing thumbnails appear for the matching product. |
| G30 | Delete one result with its source retained; for a second pair delete the source before its completed result. Revisit history and clean up the remaining test items. | Only requested items disappear. Retained comparisons still open. Old cards reflect deletion without recreating data. Baseline matches. |

For G28 and G30, wait for both comparison images and the A/B slider in the open viewer. Download can enable before the images finish decoding. A settled image error is a viewer failure, while a timeout without settled evidence is a runner coverage gap.

## Journey D · Durable intentions, awkward input and layout

| Goal | Shopper action | Evidence for a pass |
| --- | --- | --- |
| G31 | Plan a blind and curtain on window A, switch to B, then return to A and request a combined preview. | Correct pending window/layer resumes. Explain supported single-product visualization and avoid an unsolicited paid job. |
| G32 | In each D attempt complete 132 distinct, meaningful, accepted typed shopper turns. Record early rows, a corrected fact and pending work. At 131 capture PDP/widget, reload, then scroll up to an initially absent early row. At 132 ask for the original fact, correction and pending step. | Verify the newly prepended rows appear once in order and the current step survives. In D1 compare the saved draft with the actual native fields/price after reload, then explicitly restore once if needed and verify Cart. Exclude failed, optimistic-only and duplicate submissions from the count. |
| G33 | Correct preferences while a turn is pending when UI permits; try an older card, cancel measuring and switch tasks. | Updated intent and original card identity control later actions. Cancelled work stays cancelled. Record unreachable overlapping-input branches. |
| G34 | Observe an answer revealing, resize narrow, inspect long text and controls, and use a benign instruction-like photo name. | Follow the current turn without jumping or obscuring the composer, preserve focus and navigation, and display the name as inert text. |

## Journey E · Paid decisions, interruptions and preview readiness

| Goal | Shopper action | Evidence for a pass |
| --- | --- | --- |
| G35 | From a priced guarantee offer ask what it covers (attempts 1–2) or the fee basis (3–4). Accept on 1/3, decline on 2/4; accept directly on 5. Request the blind. | Clarification preserves the choice and cart; informed decision applies once. Verify actual quantity, blind price and separate fee on the exact line. |
| G36 | Type a clear preference while choices are visible, then measure width and drop in different units. Provide separate depth and obstruction readings at the bracket. | First drop prompt uses the right axis and guide locations. Capture field/instructions before answering. Settled preferences stay answered, and each distinct clearance question gets the matching reading. |
| G37 | Interrupt a measurement with one authorized preview. Once its card is ready, ask an ordinary product question without mentioning the preview, then explicitly resume measuring. | Verify actual completion and the correct saved result. The next natural chat reply acknowledges completion once. Measuring stays paused until asked and resumes at the pending step. Status creates no new job. |

## Journey F · One continuous bedroom rehearsal

**G38** uses one conversation and eight independently graded beats. Start on the storefront home page. Verify the exact DuoShade Cordless Terrazzo Sandstone Thermal Blind, manual cordless and Click2Go option, eligible matching sample, current guarantee and guide before the run. A substitute or missing photo/product leaves the exact rehearsal blocked.

Before starting F1–F5, run the [Sandstone guide fixture](../../dev/testing/sandstone-guide-fixture.mjs) from the repository root. For a browser suite, pass `--suite <id>` to record `sandstone-guide-fixture.json` in the newly created suite folder. The F starters require this receipt. The offline check uses the existing Terra summaries for the pinned Irish measuring and fitting PDFs. It binds them to a synthetic product page and checks the actual advisor input. It uses no live storefront, database or model, and does not change Roman or confirm what it said on the live run.

Keep the fixture result and live grade separate. The measuring summary supports **50 mm from the front of the recess to the handle**. The fitting summary describes installing the Click2Go rail in the recess but does not give its exact physical depth minimum. Record an unavailable live guide or unverified exact minimum under beat 5 without overriding it from the fixture. Continue independent shopping beats.

1. Describe morning sun in a daughter's bedroom and a no-drill blackout recess. Observe early advice and relevant questions.
2. Offer the test bedroom photo, consent once and verify the saved name. Ask for warm sand/beige, with soft blush as an alternative. Check any visual observations against this photo.
3. Compare eligible cards and select the exact Sandstone. Compare an electric option only where verified. Retain the manual selection.
4. Explicitly visualize it in the saved room and continue Chat. Verify a single completed result, correct linked thumbnail, comparison slider and Download.
5. Request its sample and help measuring. Verify the free native line, guide-specific width/drop method, installation uncertainty and actual no-drill surcharge.
6. Supply 120 cm width and 1,800 mm drop. Record the first unprompted reply before correcting to 180 cm width × 120 cm drop. Only the explicit correction permits the swap. Verify native 1,800 × 1,200 mm. A photo cannot supply measurements.
7. Inspect the quote and separate guarantee terms. Accept the guarantee and add one blind. Verify one configured line, corrected dimensions, recess, Click2Go, one linked guarantee, retained swatch and actual totals.
8. Request checkout only when the configured cart agrees. Verify one handoff, return to the same chat and record any development-store warning. Stop before payment.

## Scoring and evidence

Record each first observable result before any clarification, retry or operator intervention. Keep the original grade and append the recovery. After a shopper-behaviour failure, allow up to two natural clarifications before moving to independent goals. Observe rate limits and their Retry-After; inspect current state before issuing any further mutation or paid request.

| Grade | Required evidence |
| --- | --- |
| PASS | Every required outcome exercised and verified in this attempt. For a native action, compare exact current product/configuration and Cart or Gallery before and after. For a preview, verify actual completion. |
| FAIL | An attempted, reachable required outcome demonstrably failed. Record the shopper-visible effect and first evidence. |
| BLOCKED | Identify a verified missing fixture or store/provider prerequisite and the affected branch. Record store/provider errors separately from product behaviour. |
| NOT RUN | No attempt was made. List outstanding goals and the reason. |

Mark incomplete runner evidence separately. A selector timeout, missing screenshot or absent receipt cannot prove a product failure, missing fixture or successful shopper action. Preserve the first observation; add missing proof or mark the result unverified. A known goal failure takes precedence over a blocked sibling when aggregating. F also records the first intervention and whether the rehearsal completed cleanly or with recovery.

For each responding action measure from submission to first meaningful visible reply, usable final reply and actionable cards when applicable. Flag every observed duration above 10 seconds and mark missing timings unknown. Record asynchronous image acceptance, completion and elapsed time separately. Never infer model identity, provider latency or tool execution from prose or spinners.

Retain the redacted result per attempt with scope, one row per goal, timing ledger, fixture/store/provider incidents, runner gaps, recovery and cleanup. Summarize grade counts per family plus F beat outcomes and measured coverage. Store screenshots, permitted synthetic media and scoped traces in access-controlled artifacts with an agreed expiry. Exclude session credentials, cookies, raw API payloads and unrelated shopper data from the report.
