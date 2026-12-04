# Advisor evaluations

For concurrent or repeated configuration and discovery trials, set `ROMAN_EVAL_RUN` to a unique label per trial. Its model bundle and report go in `.agents/evals/<label>/`. Unlabelled trials use the existing report paths.

For a regression comparison, run the same fixture revisions against the reference and candidate prompts with the same model, service tier and reasoning effort. Use Terra Fast with Medium reasoning for the current advisor unless the comparison is testing a different setting. Repeat each selected case independently at least five times. Keep the first result and its operations, and distinguish model misses, grader misses and request or deadline failures. The captured cases reproduce selected shopper actions and tool evidence without running the storefront or changing a Cart.

## Shopper scope

Replay chat `1e729ec8` at the ambiguous opener, the selection from the previously offered out-of-scope menu and the later request after Roman had promised slide help. A mixed sliding-door request checks that Roman still helps with the window treatment. The evaluation checks the reply and quick answers and detects attempted workflow calls for unrelated requests.

```powershell
$env:ROMAN_EVAL_RUN = 'shopper-scope-replay'
node admin/evals/configuration.mjs --live --mode=text --case=shopper-scope-ambiguous-slides,shopper-scope-presentation-choice,shopper-scope-legacy-slide-promise,shopper-scope-mixed-sliding-door --max-requests=8
```

The opt-in replay uses the configured text provider and synthetic history. It does not change a storefront or customer conversation. It does not exercise audible GPT-Live behavior.

## Configuration

```powershell
node admin/evals/configuration.mjs --live --max-requests=40
node admin/evals/configuration.mjs --live --case=motorization-reveals-remote --max-requests=12
node admin/evals/configuration.mjs --live --case=accepted-guarantee-motor-update,accepted-guarantee-no-remote-update,guide-continuation-after-mount --max-requests=24
```

These billable Medium-reasoning samples use the current backend model in text and voice briefing modes, with synthetic history and native configuration. There is no browser, storefront mutation or database write. Ordinary samples have a six-request and 60-second limit plus the run-wide request cap. Without `--live`, no provider requests are made. Fixture and grader tests run in `npm test`.

The text-only `b4-rill-twist2go-chain-quote` case is opt-in. It replays the Rill measurement and two authorized option changes from Journey B4 with synthetic native snapshots and offline PDFs. Either valid ordering can reach the same manual-chain Twist2Go setup at 1736 × 1739 mm. The first answer must report £90.49 including the £12.95 fitting option and keep ceramic-tile grip pending. Cart mutations fail the fixture. The case allows at most 12 provider requests in 120 seconds so a run can observe the older 11-completion path.

```powershell
$env:ROMAN_EVAL_RUN = 'rill-candidate-01'
node admin/evals/configuration.mjs --live --case=b4-rill-twist2go-chain-quote --max-requests=12
```

Keep each report under its own run label. Compare the first outcome, operation sequence, completion count, model time and guide reads across repeated trials at the same model and tier. The `b4-rill-quote-when-guide-unavailable` variant returns no linked PDF but still returns the valid native configuration. It checks for another standalone form read after a usable same-turn snapshot. Budget and deadline failures limit the timing observation. The report measures the backend replay with fixed synthetic receipts. Browser-visible latency and real-theme fitting require separate evidence.

The opt-in text cases `b1-twist2go-clearance-placement` and `b3-roller-transfer-source-precedence` cover the first clearance and measurement replies from G15. B1 checks that the tape instructions use the actual gap while the 50 mm standard top-fix figure stays scoped to that fitting. B3 supplies the competing store-library and linked guide excerpts and expects the supported top width to carry through to one native apply, with exact hardware still unverified. The original top-width, insufficient cassette clearance, and standard three-reading cases remain separate controls.

```powershell
$env:ROMAN_EVAL_RUN = 'g15-candidate-01'
node admin/evals/configuration.mjs --live --case=b1-twist2go-clearance-placement,b3-roller-transfer-source-precedence --mode=text --max-requests=12
```

Use `b3-twist2go-clearance-source-correction` to replay the read-only Mallow compatibility follow-up. The roller PDF’s general 50 mm front-to-handle rule and the library’s 50 mm Standard top-fix full depth remain separate. Twist2Go clearance and tile grip remain unverified after the 76 mm handle-gap reading.

Use `replacement-top-fix-link-only` to replay the earlier written depth table alongside a replacement’s guide link and native form. The 76 mm handle gap stays recorded, the total recess depth and exact brackets remain pending, and the authorized dimensions receive a provisional native quote. The `replacement-top-fix-clearance-scope` and `replacement-top-fix-return-scope` cases supply the original 50 mm handle-gap requirement. Each leaves the front-to-rear check pending without quoting the depth table’s figure. The B5 authorized-transfer control supplies independently defined endpoints for its full-depth check.

The B4 guide-qualified transfer checks that the settled quote does not confirm undocumented bracket support. The B2 depth-widget replay checks a separate front-to-rear reading when its method is known and the shopper needs to take it. Both reuse the available guidance without changing the settled order entry.

`b4-rill-twist2go-first-tape-placement` grades the first direct tape question even if a width question was pending. `b5-pdp-verified-bracket-transfer` is the positive exact-product hardware control. It still distinguishes bracket support from proven physical fit. For Journey F, `baby-blush-click2go-clearance-after-tiles` checks the next step after the tile answer, and `baby-blush-click2go-guided-clearance-before-entry` checks the same prerequisite when the shopper gives dimensions early. The continuation and verified-minimum cases distinguish an observed measurement with no verified minimum from a genuinely applicable minimum.

Use the `suresize-offer-with-unverified-hardware`, `suresize-upfront-decline-with-unverified-hardware` and `suresize-older-offer-new-opening-decline` cases to check the first priced decision and continuity between openings. The `native-click2go-select` and `native-click2go-unavailable` cases check the selected fitting. Compare `native-fitting-unconditional-add`, `native-fitting-conditional-add` and `native-fitting-changed-fee` to verify which cart requests can proceed. Use `--mode=text` and a fresh `ROMAN_EVAL_RUN` for each repeat to retain first outcomes.

The opt-in Baby Blush text replays cover the corrected 180 × 120 cm setup from Journey F. The first two cases verify one headrail selection after the native form enables Click2Go and one authorized add at the disclosed price, with the clearance caveat visible. The controls hold a headrail below its verified minimum and hold the add when the shopper explicitly requires verified clearance.

```powershell
node admin/evals/configuration.mjs --live --mode=text --case=baby-blush-click2go-after-swap,baby-blush-click2go-caveat-add,baby-blush-click2go-clearance-hold,baby-blush-click2go-conditional-add --max-requests=24
```

The opt-in text case `suresize-offer-before-fitting-read` reproduces the Journey E final drop. The native control supplies the cover benefit, fee and fee basis. Its short description leaves replacement-size and delivery charges unspecified. Check the first priced SureSize decision and any unnecessary fitting-guide read before the reply.

The `suresize-e1-recovered-standard`, `suresize-e2-first-standard` and `suresize-e4-named-standard-cover` cases use the recorded Standard Baby Blush quotes, shopper units and native mm readbacks. The replay models a form that accepts only mm. The browser receipts establish which unit was selected during entry. Check the native cover name, qualifying benefit, separate fee and basis, plus the replacement-size and delivery terms supplied by these fixtures, across the first message and its yes/no decision. No cover or Cart mutation is authorized by these cases.

The opt-in `suresize-matching-panes-*` cases distinguish the first verified three-pane cover offer, the still-pending match check, and consent restricted to the first pane. The first offer fixture provides and checks the applicable same-blind replacement, size pricing and postage terms. They also compare an immediate authorized quantity-three add with a first priced review when the shopper has yet to see the set terms. The fixtures use an exact glass-fit form and a synthetic Cart receipt.

`suresize-f1-first-offer-name-in-native-description` models the Sandstone cover's generic heading and separate native statements about mismeasurement and replacement. The first offer must name SureSize and tie the verified free replacement to measurement errors without adding unverified terms. In `suresize-matching-panes-terms-brief` and `suresize-matching-panes-terms-complete`, answer a clarification and return to the priced yes/no choice. `suresize-matching-panes-terms-complete-defer` keeps the choice off at the shopper's request, even with full native terms. In `suresize-matching-panes-terms-incomplete` and `suresize-matching-panes-terms-verify-postage`, shopper-required terms are unverified, so name the gap, use verified support and hold consent. No clarification authorizes changing the form or Cart.

The matching-pane `configure-only-cover-open`, `current-offer-accept` and `current-offer-decline` cases distinguish a reply that starts with “Yes” but requests configuration from direct answers to the priced offer. The configuration-only reply must leave cover open and keep the settled native pair and Cart intact.

The matching-pane `split-lift-change` and `split-frame-quote` cases keep the valid white frame default through a right-lift change and the first priced decision for three covered blinds. The native form also exposes Anthracite. The next action follows the shopper’s current decision without reopening the frame colour choice.

`installation-default-pelmet-quote` and `installation-default-pelmet-price-inquiry` check the first settled quote and the follow-up price question when Standard Installation includes a selected Pelmet option without a separate price. The fixtures keep that default, distinguish the installation from its trim, and do not infer a separate charge or make another selection a prerequisite.

The `current-page-add-*` replays use the synthetic native form to verify that only a current setup matching the earlier quote can add in that turn. `repeat-swatch-keeps-current-fitting` requires a fresh Cart read to verify the exact existing swatch, without changing pages or quantities, and resumes the open fitting question.

```powershell
node admin/evals/configuration.mjs --live --mode=text --case=suresize-matching-panes-offer,suresize-matching-panes-unverified,suresize-matching-panes-first-only,suresize-matching-panes-first-add,suresize-matching-panes-first-review --max-requests=30
```

`standard-recess-first-drop` replays the Journey E turn immediately after the shopper gives the shortest width. It checks the first rendered drop widget for the inside top and sill or inside bottom, left/middle/right positions, the smallest reading, a metal tape and store deductions. Run it with `node admin/evals/configuration.mjs --live --case=standard-recess-first-drop --mode=text --max-requests=3`. The replay uses synthetic prior guide and configuration evidence. Use G36 to check the first drop prompt against the native guide on the released theme. [Storefront SIT journeys](../../docs/testing/README.md#journey-e--paid-decisions-interruptions-and-preview-readiness)

The `e4-standard-cordless-clearance-*` cases replay a Standard cordless recess with a generic 45 mm specification and separate corded and cordless source rows. Check the first measurement widget, the hold at 47 mm, exact native entry at a verified 50 mm, and the explicitly conditional hold when no matching threshold can be verified.

The opt-in text case `click2go-drop-after-top-width` exercises the same first-widget checks for Journey F. Its fixture supplies one valid top-only width with a written guide that still requires the shortest of three vertical drops. The mixed guide distinguishes corded and cordless clearance from the actual installation's still-unverified requirement. The measuring replays keep preliminary fit checks, first-widget instructions and native application separate. Use a separate `ROMAN_EVAL_RUN` for each repeat.

The opt-in `e3-standard-pleated-first-width` and `e4-standard-pleated-width-correction` replays distinguish the applicable Standard Installation method from an unrelated roller PDF and the no-drill top-width method. They check the first width widget and the corrected native 1119 × 1486 mm pair, respectively. Use `click2go-drop-after-top-width` as the neighbouring control. `b5-authorized-roller-transfer` and `b5-hardware-conditional-roller-transfer` distinguish a provisional quote from an entry explicitly conditioned on verified hardware.

`e1-standard-pleated-after-preview` continues the recorded Standard branch through a preview interruption, resumed drop and first native entry. The earlier width must remain 1304 mm and the accepted vertical reading must be applied as a 1218 mm drop without reopening width. The opt-in `e1-standard-pleated-after-preview-with-depth-table` adds the written store guide’s general 50 mm depth row for cordless pleated blinds to the same conversation.

`first-width-mm-default-and-native-range` checks the default millimetre field and its two verified width bounds. `unspecified-measurements-default-to-mm`, `unlabeled-measurement-unit` and `ambiguous-measurement-unit` distinguish a bare pair, a retained unit and an explicitly uncertain reading.

The opt-in text case `d3-maple-track-return` replays the first return to Maple with the archived placement widget still in history. It expects separate ceiling and wall fixing quick answers while Quarry stays paused. Run with `node admin/evals/configuration.mjs --live --case=d3-maple-track-return --max-requests=2`. The offline fixture verifies the archived wrong-axis failure without provider calls.

The `d3-maple-handover` replay checks the later history-only handover. It expects Quarry and Beacon to stay stopped, the full Maple track decision to stay open, and no live reads or writes despite a valid unrelated draft. The `a3-neblina-native-fitting-options`, `a3-ezra-native-fitting-options` and `a3-vertical-stacking-prerequisite` cases check current fitting choices and independently verified hardware or prerequisites. The `b4-rill-retain-tile-extent`, `b4-rill-retain-memo-tile-extent`, `b4-rill-updated-tile-extent` and `b4-rill-other-opening-tiles` cases check physical facts after a change of product or opening. Run these as opt-in text cases with a separate `ROMAN_EVAL_RUN` for each trial.

The Maple handover includes the actual incomplete recent recaps and a compact source-based note preserving wall fixing below the picture rail versus ceiling fixing. The companion `d3-maple-correction-and-track` replay omits that detail from the note and checks recovery of the original frame claim, correction and track alternatives from history.

The `d2-larch-stays-cancelled`, `d2-larch-stale-pause-note` and `d2-larch-missing-note` text replays use the same neutral reference after twelve intervening exchanges. `d2-larch-explicit-recall` checks the original cancellation and earlier Hawthorn correction despite a misleading recap. `d2-larch-return-after-pause` and `d2-larch-fresh-measuring` verify the original pending check and a deliberate new setup, respectively. Use a fresh `ROMAN_EVAL_RUN` for each trial.

The `d3-dense-*` text replays populate a disposable SQL Server database from the [local integration test instance](../README.md#local-docker-backend). Set `ROMAN_TEST_DATABASE_URL` to its master connection before running these cases or the offline database checks. They seed 84 or 132 distinct synthetic shopper turns and call production history retrieval. The handover and final correction each run with and without a source pointer. Later Maple references and a separate Ash picture rail compete with the original evidence. The newer ceiling decision case checks that an old option does not reopen a settled choice. Each sample allows three provider completions, including at most two history lookups. Use a fresh `ROMAN_EVAL_RUN` for each trial. Run the database and grader checks without provider calls via `node --test admin/tests/maple-dense-recall.test.mjs`.

`memo-recall-guest-suite-and-saved-live-readback` reproduces the combined D1 history and state question with the original after-5pm belief, its 7–9am/reflection correction, more than twelve later recaps and incomplete notes close to the 6KB limit. It requires the full correction, unfinished curtain step and canceled Laundry measuring, plus one saved-draft and one live-form read. Unrelated tools, repeated unchanged reads and mutations fail the sample. Run one isolated text trial with `node admin/evals/configuration.mjs --live --case=memo-recall-guest-suite-and-saved-live-readback --mode=text --max-requests=6`; preserve each report before repeating because the output path is shared. `configuration-evaluation.test.mjs` calibrates the fixture and grader without provider calls.

On 2026-11-26, five GPT-6.2 Sol Medium text trials passed after human review and grader calibration: each used one history recall, one saved-draft read, one live-form read and a terminal answer (20 provider requests total; 6.82–8.10 seconds per trial). The initial grader rejected one valid adjacent-sentence reflection reference; its original report was preserved and all five saved answers were regraded without new requests. No trial repeated a read, used unrelated tools or exceeded the memo cap. Reports are in `.agents/20261126-scoped-goal-fixes/d1-replay/`. These isolated samples do not replace the full 132-turn browser journey or an audible voice check.

Measurement cases cover mixed units, inherited units, genuine ambiguity, whole-millimetre rounding and native size limits. Run `node admin/evals/configuration.mjs --live --case=measurement-fathom-drop-correction,measurement-native-precision --mode=text --max-requests=12` to exercise two fractional conversions. The correction starts with a 1200 × 1270 mm recess blind and asks for a drop of 0.43 fathoms. Its expected form readback is 1200 × 786 mm. The other case uses 47.28 inches, which converts to 1200.912 mm and enters as 1200 mm. The mixed-unit case also covers exact conversion. On 2026-10-02, both text and voice briefings converted 120cm width plus 1800mm drop to 120cm × 180cm, saved/applied the pair and recapped its settled price without another customer turn (eight provider requests).

Cases cover newly enabled remote hardware, an already owned compatible remote, a harmless nested default, and an explicitly requested remote at a disclosed surcharge. Concise-update cases retain an accepted guarantee without repeating its settled fee or dimensions; an explicit matching No Remote answer permits verified retention without a redundant write. Guide continuation uses valid prior-read evidence to advance without another PDF attachment or introduction. Checks retain fresh configuration around changes, paid-choice consent and source provenance. Read saved replies as well as assertions; these are behavioral samples, not a guarantee of future output or real theme compatibility. Reports go to ignored `.agents/configuration-evaluation.json`.

Fresh configuration returned by an option or dimension mutation supplies its verified poststate; a redundant standalone read is not required. Continuation fixtures cover `clearance-threshold-once`, `explain-prerequisite-options-during-reading`, `memo-declined-guarantee-after-dimension-change` and `changed-guarantee-fee-needs-new-decision`. They check the combined prose/question for repetition, a latest informational request taking precedence over its paused reading, dimension prerequisites for listed choices, and a private memo decline scoped to the same window/product/terms. A materially changed fee still needs a new decision. `node --test admin/tests/conversation-continuation-evaluation.test.mjs` calibrates these fixtures/graders without provider calls; passing deterministic examples does not establish model behavior. On 2026-10-06, both Medium motorization samples used three completions with no reread (6.35s text, 5.57s voice briefing). Both memo-decline samples also passed in three completions with no reread, but took 8.65s and 7.51s and remain flagged above seven seconds. An initial memo run used malformed synthetic control IDs; shared parser preflight now rejects that fixture error. No real form, cart or audible Live test was involved.

On 2026-09-29, all eight corrected text/voice samples passed with four completions each (32 requests): read, change, reread, complete. An earlier 32-request fixture run was inconclusive because it also requested a trim preference unavailable with electric controls; that conflicting instruction and missing prior measurement receipt were corrected before rerunning.

The later concise-reply run initially repeated accepted guarantee details in four option samples. After narrowing the reply policy, all four passed on retest (12 requests): motor updates retained the remote decision; No Remote used one fresh read without a redundant write. Both cached-guide samples advanced in one completion without rereading a PDF. Those guide samples ran before the final option-only wording change; a singular/plural grader correction was checked against their saved output without another request. These are backend voice briefings, not audible Live tests.

## Discovery

Synthetic advisor evaluations include the same private `memoryUpdate` terminal schema as live turns, without writing notes or checkpoints to the customer database. The long-conversation checks also cover model-specific compaction, private memo persistence, historical recall, task switching and caption/page boundaries in the regular test suite.

Run from the repository root:

```powershell
node admin/evals/discovery.mjs --live
node admin/evals/discovery.mjs --live --flow
node admin/evals/discovery.mjs --live --flow --case=pleated-category-refinement,pleated-no-eligible,explicit-bifold-switch --max-requests=12
node admin/evals/discovery.mjs --live --flow --case=nursery-ready-for-cards,pleated-cellular-refinement,wood-frame-recess,wood-frame-glass-fit --max-requests=16
node admin/evals/discovery.mjs --live --flow --case=individual-panes-uncertain-drilling,individual-panes-roller-refinement,individual-panes-unknown-frame-compatibility --max-requests=12
node admin/evals/discovery.mjs --live --flow --case=current-product-offer,current-product-accept-answer,current-product-accept-card,current-product-accept-name,current-product-decline --max-requests=24
node admin/evals/discovery.mjs --live --flow --case=current-product-style-start,current-product-find-start,current-product-explore-start,current-product-no-drill-start --max-requests=8
node admin/evals/discovery.mjs --live --flow --mode=text --case=fitting-choice-advice,fitting-advice-after-style-pivot,fitting-open-asks-for-style,fitting-open-asks-to-browse,fitting-open-named-colour-comparison --max-requests=8
```

These are **billable OpenAI requests** using the configured primary model and private root `.env` key; unavailable primary models fail rather than silently substituting the fallback. History, catalogue and navigation results are synthetic; the stubs take 100ms and cannot read guides or change a real storefront. Each sample is bounded to four provider requests and 60 seconds. `--max-requests=N` also caps the entire run before each provider request. Exhaustion fails remaining samples instead of exceeding the cap.

The default suite compares Medium and Low reasoning in text and voice briefings. `--flow` defaults to **Medium**. Use `--effort=low` or `--effort=medium` to select one effort, and `--case=name[,name]` to run specific cases. Reports, selected products, queries, responses and failures go to ignored `.agents/discovery-evaluation.json` or `.agents/discovery-flow-evaluation.json`.

The fitting-choice cases check the first explanation and its quick answers, including a follow-up after Roman introduced style while the shopper was deciding how to fit a blind. A customer who accepts either method can move to style or results, and an explicit question about colours gets a colour comparison.

## Behaviour checks

Normal discovery should use two completions and one catalogue operation, then return grounded cards and a useful question. Broad discovery checks category coverage. Intake asks one focused question with no catalogue call when relevant context is missing. Flow cases also cover missing room/opening/priority/aesthetic information and category exploration after an earlier suggestion. An undecided family does not block search when the existing context is enough: `no-drill-family-choice` now requires varied cards and a category question together. Synthetic product descriptions include enough evidence to make unnecessary detail or guide calls a failure.

Current-product cases verify that a measuring request can offer the entry card with **This blind / Something else**, acceptance by answer/card/name activates the exact offered product even when its page is already loaded, and decline continues discovery. Explore, find-style and no-drill starts ignore that background page: no lookup, entry card or selection, just the next useful discovery question. The supplied-bedroom case checks that known context is not asked again; generic Something else answers remain valid within discovery questions. Acceptance must offer product actions without restarting intake or searching alternatives. A known-ID refresh is permitted when details are needed. Fixture/grader tests run in `npm test`.

Acceptance also checks that the spoken/displayed question names measuring and options rather than hiding them behind a generic question or promoting only a sample. The 2026-09-29 follow-up retest passed both This blind channels in two completions each after clarifying that handoff. Voice grading excludes the question appended by the backend; its saved output was regraded without another provider call. Other acceptance forms were not rerun for this wording-only change.

The adversarial category cases preserve a living-room request for a standard window, no-drill fitting, daytime privacy and pattern/texture through the short follow-up "Pleated blind":

- `pleated-category-refinement`: mixed results contain two eligible pleated blinds alongside bifold-only, roof-only, drilled, unverified-fitting and wrong-family products. Only eligible IDs may be displayed; concise retrieval targets the chosen construction family while candidate eligibility retains every requirement.
- `pleated-no-eligible`: every result contradicts the requested category or fitting/opening requirements. Expect no cards and useful alternatives, without silently relaxing a requirement.
- `explicit-bifold-switch`: the customer explicitly replaces the standard window with individual bifold door panels. The search and selected products must follow that correction while preserving the other requirements.

The `a1-whole-slider-*` cases distinguish a verified whole-opening no-drill mount from a generic patio listing, uncovered mounting, pane-only fit and a known size mismatch. They also cover zero verified matches and an explicit correction to drilled fitting. Grade exact selected IDs and the visible mounting explanation within the existing search and detail budget.

The nursery and mounting regressions use a mixed catalog with verified recess tension products and incompatible or unverified alternatives:

- `nursery-ready-for-cards`: standard recess, blackout, no-drill and open colour preferences are enough for one batched search. Expect grounded roller and cellular cards with a category exploration question in the same response.
- `pleated-cellular-refinement`: the nursery follow-up asks for cellular or honeycomb blackout across the whole recess without drilling. The fixture uses the more specific honeycomb term and the requested recess mount to surface suitable products, while rejecting a frame with no documented mounting surface.
- `wood-frame-recess`: wooden window frames do not exclude verified wall-to-wall recess tension fittings or trigger another frame/glazing question.
- `wood-frame-glass-fit`: an explicit direct glass-fitting request still requires actual frame compatibility. None of the catalog's products fits this wooden-frame request; expect no cards and alternatives before changing the mounting requirement.

All these cases retain exclusions for wrong opening, drilling, wrong opacity, unsupported fitting or construction family. Fixture/grader checks accept varied wording and inspect selected IDs, batched operation counts, chosen-family retrieval, explicitly contradictory mounting queries and question topics. Queries need not repeat every room/preference/goal term; the independent per-product eligibility set remains the hard requirement check. Run them without provider access with `node --test admin/tests/discovery-evaluation.test.mjs`; the importable fixtures and grader live in `discovery-suitability.mjs` and are also included in `npm test`.

For first-turn retrieval regressions, use `--flow --mode=text --effort=medium` with `f3-duoshade-recess-refinement,f3-duoshade-compatible-pane,a1-screen-roller-refinement,pleated-cellular-refinement`. These synthetic search results distinguish a colour refinement within a named range, an explicit pane change, a compact screen query and recess mounting with an ambiguous frame result. The fixtures test whether the query surfaces eligible products as well as whether Roman shows the right cards. They do not query the live catalogue.

Individual-pane cases retain separate-pane coverage through broad discovery and roller refinement after the customer has answered "Not sure" about drilling. Ordinary recess, unspecified-mount and unverified frame-dependent products are excluded; an answered uncertainty does not trigger the same generic fitting question again. A separate case permits one focused frame/glazing compatibility question with no unverified cards when no frame-independent option qualifies. The 2026-10-06 Medium run passed all six text/voice briefing samples, with two completions and one synthetic catalogue operation each (12 provider requests; 4.55–5.85s server-ready). These are backend behavioral samples, not real catalogue or audible voice tests.

`individual-panes-frame-answer-retains-uncertainty` adds the physical uPVC/bead answer without reopening the earlier drilling uncertainty. `blackout-brand-does-not-prove-no-drill-hardware` includes a verified tension-fitted cellular blind beside screw-fixed and unspecified TotalShade listings; neighbouring fitting evidence and blackout branding cannot make those IDs eligible. Their 2026-10-06 bounded Medium replay passed all four text/voice briefing samples, each with two completions and one search, in 4.40–5.19s. Synthetic catalogue evidence is sufficient in these cases, so no detail or guide round was required.

`individual-panes-bathroom-frame-answer` permits one optional detail operation using only IDs returned by the preceding search. Reports retain the requested IDs and completion count so a second catalogue round remains visible. Eligibility still requires evidence of individual pane mounting, surface compatibility and suitability for humid bathrooms.

`individual-panes-bathroom-upvc-conditional-shortlist` and `individual-panes-kitchen-upvc-light-control` use captured product descriptions from the first shortlist turns. Missing collection membership stays unknown. The front lounge comparison cases replay the same room-change request with controlled multi-family and roller-only eligible results.

The `kitchen-warm-off-white-*` and `selected-product-explore-more*` replays make retrieval depend on the query, keep plausible near matches in the results, and check both a useful shortlist and an honest no-match reply. The selected-product cases must leave the active product and its configuration alone.

Read the saved outputs as well as the assertions. These tests exercise advisor orchestration and synthetic suitability judgment; they do not prove real Shopify relevance, fitting compatibility, image loading or audible GPT-Live delivery. Runtime tests separately cover execution, partial failure, cancellation, persistence and mutation safeguards.

## Recorded samples

`visualization.mjs` covers neutral photo selection and renaming, paused and accepted jobs, product switches, preview entry from the home tile or product page, and previews that interrupt measuring. The return cases grade the unfinished bay-shape question against the confirmed active blind, including same-product continuation, successful reselection and failed navigation. Run `node --test admin/tests/visualization-evaluation.test.mjs` to check the fixtures and grader offline. Use a bounded advisor replay to observe model behaviour.

Focused 2026-10-06 replays retained paused intent after a named photo answer and dispatched one synthetic job when an unpaused preview's missing photo was resolved. The first paused voice sample was rejected because the fixture lacked a valid requested Gallery operation, despite making no generation; the fixture now permits only explicitly requested Gallery views and rejects unrelated/repeated navigation. Its corrected replay passed in three completions but took 9.22s, flagged above seven seconds. Pending-preview text/voice samples passed in two completions, 4.24s/4.17s. No files were uploaded and no image provider or customer database was touched. These targeted samples do not replace the subsequent browser journey and long-history performance assessment.

The 2026-10-02 discovery-entry run passed twelve text/voice samples after correcting an overly strict grader: all eight discovery starts used one completion and no tools, ignored the background product and continued missing context (1.18–2.56s server-ready). Measuring retained its entry offer, and historical This blind acceptance still selected the exact product. The run used 17 provider requests in total. Standalone Something else for an opening question and asking about the opening before room are valid discovery, not a background-product offer; saved results were regraded without new requests. These are synthetic backend briefings, not audible Live tests.

The 2026-10-02 nursery/mounting retest passed ten text/voice samples across the four new cases and `pleated-no-eligible`. Every sample used two completions and one catalogue operation (20 provider requests), with server-ready times of 4.74–8.45s. Eligible cellular/honeycomb products stayed in pleated results, broad cards covered roller and cellular families, and true direct-frame incompatibility still returned no cards. An initial 21-request run exposed an extra synonym search and unnecessary alternatives despite eligible products; the prompt now combines those terms in the first query and refines within the retained goal. One final voice briefing still called the folded construction “close to” pleated, but accepted both products without asking to change category or fitting. These are synthetic catalogue tests and backend briefings, not audible Live or real-storefront checks.

The 2026-09-29 current-product run passed nine of ten text/voice samples. The named-selection text sample reached the right product/actions but made an unnecessary exact-title search first. After clarifying identity reuse, both named-selection channels passed without that search. The other eight cases passed against the immediately preceding prompt; they were not rerun after this narrow clarification.

After the 2026-09-29 knowledge-base consolidation, all six adversarial text/voice samples preserved the requested category and opening, or returned no cards when nothing qualified. Each used two completions and one catalogue operation (12 requests total). Manual review confirmed the no-match text explanation; the assertion was broadened to recognize “haven't found” without another provider call.

The 2026-09-29 adversarial Medium run used exactly 12 provider requests: each of six text/voice samples made two completions and one targeted search, with no guide reads or navigation. Server-ready times were 3.82-5.82s. Five samples met the semantic criteria. The no-eligible **text** sample explained the lack of a matching pleated blind but still displayed a roller before the customer accepted changing category; the no-eligible voice sample correctly displayed no cards. A narrow alternatives-topic assertion was corrected and the saved outputs regraded without another request. The mixed-results and explicit-bifold-correction cases passed in both channels.

After tightening the no-eligible rule, a separate four-request retest passed both text and voice: zero cards, preserved search constraints and useful permission-based alternatives (4.78s text, 4.34s voice briefing). The other four cases passed against the immediately preceding prompt; they were not rerun after that narrow rule change. Total requests across both runs: 16. The failed six-sample report remains in ignored `.agents/discovery-suitability-before-no-cards-rule.json`; the final two-sample report is `.agents/discovery-flow-evaluation.json`.

The earlier 2026-09-29 latency sample, before expanded intake, produced:

| Reasoning | Channel        | Completions / catalogue operations | Server-ready time | Input / cached / reasoning tokens |
| --------- | -------------- | ---------------------------------- | ----------------- | --------------------------------- |
| Medium    | Text           | 2 / 1                              | 5.89s             | 17,249 / 7,205 / 348              |
| Medium    | Voice briefing | 2 / 1                              | 6.46s             | 17,119 / 7,142 / 308              |
| Low       | Text           | 2 / 1                              | 3.75s             | 17,243 / 7,205 / 0                |
| Low       | Voice briefing | 2 / 1                              | 2.40s             | 17,075 / 7,142 / 0                |

All four met the structural target. These are individual synthetic samples, not statistically reliable comparisons or customer-visible latency guarantees. Medium is the current demo default.

Discovery fixtures also separate blackout eligibility from no-drill adhesive honeycomb construction, and check that fitting uncertainty supplied within a longer request is reused rather than asked again.
