<a id="release-all-platforms-and-start-the-next-development-version"></a>
<a id="release-all-platforms"></a>

# Release Runbook

A full release request authorizes the documented dispatches, review,
publication, existing listing and website link updates, companion packages/tags,
and release fixes and version preparation for the selected destinations.
Use normal PR/CI gates in the core, `nibomo-plugins` and website repositories.
Version bumps, notes, guide edits and explanations have their own scope.
New listings and optional marketplace expansion require explicit scope.

A user-reserved action takes precedence. Verify the handoff and leave the
reserved action to the user, including [iOS final Submit](ios.md#user-reserved-final-submit).
Prefer API/CLI, then the browser for unsupported actions or diagnosed access
blockers. Ask for help with missing access, declarations or unresolved decisions
and continue independent work. Honor any narrower release scope the user sets.

## Select Release Scope

Before version preparation, preflight, builds or publication, check each versioned
surface in the requested [release inventory](mcp-and-plugins.md#release-inventory).
Independently verify the current publication or deployment and the identity and
state of any in-flight submission. Compare the intended payload separately with
each observed artifact or its exact source. Inspect shipped source, resources,
resolved dependencies, build configuration and reviewable metadata. Use unpacked
package contents where available and resolve uncertain inputs before deciding.

Judge each difference by its effect on behavior, installation or runtime
compatibility, security, and material provider or listing requirements. Shipped
docs or skills can be material when they change user or agent behavior. Wording
or documentation clarifications that keep the same guidance, version alignment,
and unrelated changes are immaterial when they have none of those effects.
When only immaterial differences remain against the live payload, keep the
verified publication and applicable evidence without a new artifact, version
bump or submission for that surface. Use the provider's metadata-only flow for
independent listing or subscription changes when available. Automatic
deployments continue through [normal CI](web-backend.md).

Keep an in-flight submission for the selected work when its payload and the
intended candidate are materially equivalent. Continue its normal review and
publication process. Consider replacement only for a material difference,
including a material removal or reversion.
Follow the provider's replacement rules and required approvals, honor user
reservations, and complete the applicable replacement checks before withdrawal.
Preserve unrelated active submissions. For approved versions awaiting publication,
follow the saved release mode when the exact approved build is selected for
publication. Otherwise preserve the approval and record the conflict and owner.
If provider limits prevent replacement, preserve the submission and record the
remaining action. When keeping the live
version leaves a materially different submission for the selected work in flight,
resolve that conflict before marking the surface complete. Within the same
safeguards, use an authorized hold or withdrawal where available, or record the
pending action and owner. For unpublished material work, recover a matching
rejected or withdrawn submission and its artifact when provider rules allow.

Recheck the comparisons for every affected surface when preflight, version
preparation or recovery changes its inputs. Bind acceptance evidence to the exact
artifact and relevant inputs under the [reuse rules](evidence.md#reuse-existing-artifacts).
Choose acceptance checks for affected behavior and install paths, including shared
inputs that the surface uses. Repeat affected checks when their inputs change and
run the required CI, signing and submission gates for any new artifact. Record
both comparisons where applicable and the decision in the
[ledger](evidence.md#release-ledger).
Tell Kirill which version or submission each surface keeps and why, including
the materiality decision for any minor differences.

## Standing Best-Effort Release Policy

Run the critical checks for each selected destination. Use targeted diagnostics
to investigate failures or verify changed behavior outside that selection.
After bounded diagnosis of unavailable infrastructure, destinations or local
tooling, record unexecuted checks, reasons, alternatives, coverage limits,
retained evidence and a dated operator decision for the exact source and
artifact in the [ledger](evidence.md#release-ledger).
Continue authorized publication on that decision, even when the readiness
report remains blocked. Reuse unchanged diagnoses and retry on remediation
or material new evidence.

Fix identifiable app/test defects, actionable build/toolchain/configuration
or security issues, and signing, archive, upload or publication failures
before the affected action. Preserve failed and skipped results and blocked
reports. Required CI, signing, artifact identity, store guards and the
[physical Android sessions selected at the release SHA](android.md) remain
mandatory.

## Required Reading

Read [shared evidence](evidence.md) and [versioning](versioning.md) for release
work. For a version-only change, read versioning. For each active channel
follow its procedure when you reach it. Use [release notes](release-notes.md)
and exception or legacy procedures when applicable.

- [iOS](ios.md) · [macOS](macos.md) · [Android](android.md)
- [Web and backend](web-backend.md) · [MCP and plugins](mcp-and-plugins.md)

## Release Sequence

1. [Select release scope](#select-release-scope) in the ledger and identify
   pending work to resume.
2. Complete [early preflight](#early-preflight) for the remaining work.
3. [Choose and verify versions](versioning.md#release-preparation) where new
   versions are needed. Pin release sources and prepare the applicable
   [store notes and GitHub changelog](release-notes.md).
4. Run the [selected flows](#required-reading) in parallel. For selected Apple
   binaries, dispatch the corresponding **iOS Release Build** or **macOS Release
   Build** after saved-workflow preflight, alongside local acceptance. Android's
   signed build runs alongside its native gate. Prepare metadata while builds run.
5. Before new submission or publication, reconcile the applicable build and
   native results, retain [readiness evidence](evidence.md#release-ledger), apply
   the [warning policy](#release-warning-policy) and complete provider checks.
   For a blocking failure, preserve its evidence, merge the
   fix through normal CI and repeat affected gates under
   [artifact reuse](evidence.md#resume-and-artifact-reuse) or
   [targeted recovery](evidence.md#targeted-recovery). Update the pinned SHA
   and notes as applicable. Ask the user when a fix affects a published artifact.
6. Confirm the final [scope](#select-release-scope) after all shipped inputs are pinned.
   Complete each selected channel at its [boundary](#release-inventory-and-completion).
   Preserve and verify app/companion [tags, Releases and package assets](versioning.md#github-tag-and-release)
   when required by a channel or at closeout. Apply the
   [development safeguards](versioning.md#release-closeout-and-development).
7. Report channel states, public links, release versions and source SHAs,
   decisions to keep existing versions or submissions, and remaining actions
   from the [ledger](evidence.md#release-ledger).
8. Clean the release record at the end of its [evidence lifetime](evidence.md#evidence-lifetime).

### Early preflight

For selected Apple, Android and web builds, follow the
[RaTeX dependency guide](../ratex-dependency.md#release-preflight-and-updates)
to compare sources and verify any replacement packages before repinning. Merge
any required consumer pin before affected release tests, builds or publication
and before or with version preparation. A required web pin deploys through
[normal CI](web-backend.md).

Check provider access, disk for the planned artifacts
and installed [iOS destinations](../ios-local-setup.md#local-testing-rules),
[Mac signing and desktop](macos.md#preflight-and-cloud-gates) and
[Android catalog destinations](../android-ci-cd.md#choose-the-device-run-devices)
as applicable. Resolve missing setup when needed.

### Optional Sentry monitoring and cleanup

Filter by project, environment and build. Archive only confirmed test noise
without production impact. Resolve verified fixes under the
[Sentry rules](../../AGENTS.md#data-sources-for-analysis) and record outcomes.

## Release Inventory and Completion

Apply these boundaries to the selected work. Track observed public availability
separately from required operator actions.

| Channel | Operator completion boundary |
| --- | --- |
| iOS and macOS binaries | Exact platform/version/build submitted for review with saved automatic release verified. In manual mode, complete available release actions and record actions awaiting approval as follow-up. |
| Android binaries | Required CI and the [physical Device Run gates](android.md) pass, applicable checks or coverage decisions are recorded, and the exact production version is public at the intended rollout scope. |
| Store metadata only | Intended listing or subscription changes reach the provider's required review or publication boundary. |
| Web/backend and MCP Registry | Intended runtime or registry version verified. |
| Established connectors, plugins and directories | Verify the retained publication, or verify acceptance of the exact update after required scans/checks pass. For OpenAI, verify [hosted MCP and package](mcp-and-plugins.md#openai) separately. |

A user-reserved action or [reviewer-disabled plugin publication](mcp-and-plugins.md#reviewer-disabled-plugin-publication)
leaves that channel and the overall release pending. Record its owner and next
condition, complete independent work and retain required tags and assets.
External review and propagation are follow-up after the applicable operator
boundary. [Reused live mobile artifacts](evidence.md#reuse-existing-artifacts)
count complete with their retained evidence.

## Release Warning Policy

Before a new publication/submission, fix release errors, identifiable app/test failures,
applicable security vulnerabilities, and actionable first-party, configuration,
build, compiler, lint, and toolchain warnings. Apply the [standing policy](#standing-best-effort-release-policy) to unavailable testing; it does not waive these defects or security, signing and publication failures.
Only the bounded warning exceptions below may remain.

Vendor-owned, non-actionable deprecation, tool, or runtime notices may remain
when supported stable compatible vendor versions have been assessed, no
behavior-preserving vendor-supported fix is available, and the required gates
pass. Classify simulator/platform runtime and optional cache/optimization
diagnostics from inspected evidence, not substring matching or severity labels;
these are distinct from compiler, lint, or test failures. Retain raw diagnostics
and investigate app/test failures regardless of apparent vendor ownership.
Fix supported actionable notices; do not suppress logs or downgrade toolchains
to obtain a clean report.

The standing payment exception covers unavoidable transitive upstream npm
deprecation notices in an official payment SDK, including an official
authentication SDK used for payment integration. First upgrade the SDK to the
latest supported stable vendor release and verify the affected flows. The
exception applies only if the notice remains and no vendor-supported fix exists.
Record the exact SDK and deprecated package versions, dependency chain, evidence
of the current supported stable SDK and absence of vendor-supported remediation,
affected-flow verification, and a security assessment with its evidence.
Deprecation does not establish the presence or absence of a vulnerability;
applicable security vulnerabilities still block release.

Compiler warnings require an explicitly named compatibility exception; vendor
ownership alone never qualifies. The Sentry
`enableReportNonFullyBlockingAppHangs = false` setter deprecation is an approved
example when retaining it preserves fully-blocking-only hang reporting and no
supported replacement preserves that behavior. Recheck the supported replacement
and affected flow every release. This does not exempt other compiler or lint
warnings, and a Sentry URL configuration mismatch is an actionable configuration
defect, not an unavoidable vendor notice.

For each exception, record in the [release ledger](evidence.md#release-ledger)
the exact notice, versions, owner and dependency/toolchain chain, upstream
remediation assessment, affected-flow and gate evidence, security assessment,
and reason it qualifies. Reassess each release and adopt supported fixes when
available. Reuse a retained diagnosis while the notice, relevant
component/toolchain versions and runtime context match; reinvestigate
materially changed evidence or behavior. Per-release assessments required
above, including the payment SDK upgrade/security check and the Sentry setter
recheck, still apply. Reuse documented qualifying decisions under this standing policy
without repeated user approval. Changes to product/security behavior, broader
dependency replacement, SDK forks or internal patches, and incompatible
dependency overrides require separate scope and authorization.
