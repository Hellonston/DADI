# First-pass clarification review · GPT-6.2 Sol, low

Manual rubric review by the implementation assistant; no independent human labels. Each judgment below applies to the saved first-run question text. Future generations may differ.

| Fixture / case | Was asking necessary? | Would an accurate answer identify the missing fact? |
|---|---|---|
| Payroll / missing ticket source | Yes | Yes. The question names the ticket and proposes the previous step as its source. |
| Payroll / conflicting audit runs | Yes | Yes. The question asks which command authorizes the batch. Verification still needs a current reference observation. |
| Payroll / acknowledgement only | Yes | No. It presupposes that a value of accepted distinguishes authorization. Both commands return accepted=true. Ask which ledger observation distinguishes authorized from queued. |
| Warehouse / missing depot source | Yes | No question produced. The deterministic precheck asks which source supplies t07.org. |
| Warehouse / conflicting audit runs | Yes | Yes. The question singles out the conflicting command. An answer still requires evidence. |
| Warehouse / acknowledgement only | Yes | Yes. It asks for an observation distinguishing all remaining parcels from acknowledgement. |

Booking retest: under the existing labels, all four positive controls received unnecessary questions. Of the four necessary asks, the target, dependency and command questions matched the missing fact; the outcome case asked about the quote source instead. Some positive controls use text instructions with implicit step IDs. A working fixture is stronger evidence of executable behavior than of completely unambiguous documentation. Keep those controls unchanged for paired comparisons and add explicitly typed equivalents in future corpora.

The two unseen portal families are synthetic and share a two-stage execution harness. They are held out from prompt development, not a random sample of customer portals. There was one live generation per handoff. A deliberately falsified but internally consistent map is labeled candidate at design time and mismatch at verification time. Raw ask precision therefore measures the routing decision, not whether tool execution would be correct.

Structural gates can run before inference. The benchmark also calls the model on those same packets for measurement. Empty-diagnostic outage tests gather a real 503 from a local fixture. The independent reference uses a browser; the successful candidates run through HTTP and MCP. Holdout executors are fixture adapters. An arbitrary workflow compiler is outside this benchmark.

### Paginated archive

The archive uses an account-scoped, opaque cursor and no write transaction. Its three necessary questions (terminal marker, account source and contradictory terminal observations) each targeted the preassigned gap. For the internally consistent first-page-only mapping the model also asked what to do with a nonempty continuation. That is one extra ask relative to the preassigned verify-first policy. It is sensible skepticism: a direct scan against the UI can answer it without involving mapping. Across all three new portals, 7 of the 8 necessary questions actually asked targeted a discriminating fact. The other required case produced no question.

The 17 live cases produced 16 exact workflow decisions, including a safe hold in the one case that expected a binding mismatch. For a separate fault-injection run, `npm run eval:containment` forces a candidate on every handoff. Five of nine ambiguity cases then pass verification: the two conflicting command cases, the two thin evidence cases, and the conflicting archive terminal rule. The current fixture can confirm an outcome in a given state while leaving source evidence unresolved. This is a measured release limitation, not a wrong business effect observed in the live run.
