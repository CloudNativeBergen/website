/**
 * Operator CLI for right-to-erasure Phase 1 (RunKonf/platform#52).
 *
 *   pnpm erase-speaker <speakerId> --actor "<who>"          # DRY RUN (default)
 *   pnpm erase-speaker <speakerId> --actor "<who>" --commit # writes
 *   pnpm erase-speaker <speakerId> --verify                 # verification only
 *   pnpm erase-speaker <speakerId> --verify --files <id,id> # + files a run kept
 *
 * DRY RUN IS THE DEFAULT AND `--commit` IS DELIBERATELY VERBOSE. This is the
 * one operation in the repo that cannot be undone by re-running it.
 *
 * Read `docs/SPEAKER_ERASURE_RUNBOOK.md` before using this. It covers who may
 * run it, how an out-of-band request is verified, and — the part the operator
 * has to get right when replying to the person — what Phase 1 does NOT erase.
 *
 * NOTE ON CACHES: `revalidateTag` needs a Next.js request scope, which a `tsx`
 * script has none of. The script therefore prints the tags rather than
 * pretending to revalidate them; the runbook has the manual step.
 */

import { UNSCHEDULE_ADVICE } from '@/lib/speaker/erasure-feedback'
import { acceptedSharedHandleLines } from '@/lib/speaker/erasure-mentions'
import {
  ERASED_NOT_VERIFIED,
  eraseSpeakerInPlace,
  verifySpeakerErasure,
  type ErasurePlan,
} from '@/lib/speaker/erasure'

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`)
  return index === -1 ? undefined : process.argv[index + 1]
}

function has(name: string): boolean {
  return process.argv.includes(`--${name}`)
}

function printPlan(plan: ErasurePlan): void {
  console.log(`\nSpeaker:        ${plan.speakerId}`)
  console.log(`Becomes:        "${plan.targetName}" / ${plan.targetSlug}`)
  console.log(`Email becomes:  ${plan.targetEmail}`)
  console.log(
    `Speaker fields: ${Object.keys(plan.speakerSet).length} replaced, ` +
      `${plan.speakerUnset.length} unset` +
      (plan.speakerSetIfMissing.erasedAt ? ', erasedAt written' : ''),
  )
  console.log(`Image asset:    ${plan.imageAssetId ?? '(none)'}`)
  console.log(
    `Marketing files (deleted unconditionally, ${plan.linkedFileIds.length}):`,
  )
  for (const id of plan.linkedFileIds) console.log(`  ${id}`)

  console.log(`\nDependent patches (${plan.documentPatches.length}):`)
  for (const patch of plan.documentPatches) {
    console.log(`  ${patch.type.padEnd(22)} ${patch.id}  — ${patch.reason}`)
  }

  console.log(`\nDependent deletes (${plan.documentDeletes.length}):`)
  for (const del of plan.documentDeletes) {
    console.log(`  ${del.type.padEnd(22)} ${del.id}  — ${del.reason}`)
  }

  if (plan.retainedBanking.length > 0) {
    console.log(
      `\nBanking details RETAINED (${plan.retainedBanking.length}) — ` +
        'these are NOT erased and must be named in the reply:',
    )
    for (const record of plan.retainedBanking) {
      const why =
        record.reason === 'paid'
          ? 'PAID — retained under legal obligation (Norwegian bookkeeping)'
          : 'UNRECOGNISED STATUS — retained by fail-closed rule, check by hand'
      console.log(
        `  travelSupport ${record.id}  status=${record.status}  ${why}`,
      )
    }
  }

  if (plan.sharedByLinkOnly.length > 0) {
    console.log(
      '\nHandles LEFT in unposted text — another speaker lists them (runbook 3c):',
    )
    for (const s of plan.sharedByLinkOnly)
      console.log(
        `  @${s.handle}  listed by ${s.listedBy.join(', ')}  in ${s.variantIds.join(', ')}`,
      )
  }

  console.log(
    `\nSession Feedback folded after the commit (${plan.feedbackFoldTalkIds.length} talk(s) with no other live speaker):`,
  )
  for (const id of plan.feedbackFoldTalkIds) console.log(`  talk ${id}`)
  if (plan.feedbackHeld.length > 0) {
    console.log(
      `\nSession Feedback HELD (${plan.feedbackHeld.length}) — re-run later (runbook, step 3d):`,
    )
    for (const held of plan.feedbackHeld)
      console.log(`  talk ${held.talkId}  ${held.reason}`)
  }
  if (plan.snapshotsHeld.length > 0) {
    console.log(
      `\nTalk profile snapshots NOT cleared (${plan.snapshotsHeld.length}) (runbook, step 3e):`,
    )
    for (const held of plan.snapshotsHeld)
      console.log(`  talk ${held.id}  ${held.reason}`)
  }

  if (plan.refusals.length > 0) {
    console.log('\nREFUSED:')
    for (const refusal of plan.refusals) console.log(`  - ${refusal}`)
  }
}

function printVerification(
  verification: Awaited<ReturnType<typeof verifySpeakerErasure>>,
): void {
  if (!verification) {
    console.log('\nVerification: speaker document not found.')
    return
  }
  console.log(
    `\nVerification: ${verification.clean ? 'CLEAN' : 'RESIDUAL DATA FOUND'}`,
  )
  console.log(JSON.stringify(verification.residual, null, 2))
}

async function main(): Promise<number> {
  const speakerId = process.argv[2]
  if (!speakerId || speakerId.startsWith('--')) {
    console.error(
      'Usage: pnpm erase-speaker <speakerId> --actor "<who>" [--commit [--accept-shared-handles]]\n' +
        '       pnpm erase-speaker <speakerId> --verify [--files <id,id>]\n\n' +
        'Read docs/SPEAKER_ERASURE_RUNBOOK.md first.',
    )
    return 1
  }

  if (has('verify')) {
    // Recorded marketing files are counted from the speaker; --files adds
    // ids by hand.
    const files = (arg('files') ?? '').split(',').filter(Boolean)
    printVerification(await verifySpeakerErasure(speakerId, [], files))
    // Do not overstate a standalone CLEAN (runbook, step 5 and 3c).
    console.log(
      '\nStandalone --verify cannot recount anything keyed on the person’s ' +
        'addresses, name or Bluesky account: invitations, sign-in tokens, ' +
        'ticket entries, the merge trail by email, and post variants naming ' +
        'them in plain text or recording their account under another ' +
        'reference; or a talk snapshot kept only under a duplicate merged ' +
        'into them. File the verification the commit printed.',
    )
    return 0
  }

  const commit = has('commit')
  const actor = arg('actor')
  if (commit && !actor) {
    console.error('--commit requires --actor "<who is running this>".')
    return 1
  }

  // The module needs RESEND_API_KEY on load. A dry run and --verify must work
  // without it, and a commit must stop here, while the addresses still exist.
  const audiences = commit
    ? await import('@/lib/speaker/audience-erasure')
    : null

  console.log(commit ? '=== ERASING (writes) ===' : '=== DRY RUN ===')

  const result = await eraseSpeakerInPlace({
    speakerId,
    actor: actor ?? 'dry-run',
    dryRun: !commit,
    acceptSharedHandles: has('accept-shared-handles'),
    // The commit erases the addresses, and the run can stop before it returns.
    beforeCommit: (plan) =>
      console.log(
        `\nAddresses about to be erased (keep until the run is done): ${plan.emails.join(', ') || 'no address'}`,
      ),
  })

  if (result.plan) printPlan(result.plan)

  // Only this run has the addresses: the commit erased them, so a re-run does
  // not. A failure is therefore printed for the operator to finish by hand.
  const emails = result.plan?.emails ?? []
  let audienceFailures: string[] = []
  if (audiences && result.committed) {
    // Before the calls, so that a run stopped halfway still leaves them.
    console.log(
      `\nRemoving from the speaker audiences: ${emails.join(', ') || 'no address'}`,
    )
    audienceFailures = await audiences.removeFromSpeakerAudiences(emails, null)
    if (audienceFailures.length > 0) {
      console.log(
        `\nNOT REMOVED from these speaker audiences (remove ${emails.join(', ')} by hand, runbook, step 2):`,
      )
      for (const failure of audienceFailures) console.log(`  - ${failure}`)
    }
  } else if (result.outcomeUnknown) {
    console.log(
      `\nSpeaker audiences NOT updated. If the re-run says "already erased", remove ${emails.join(', ')} from them by hand (runbook, step 2).`,
    )
  }

  if (result.err) {
    const outcome = result.committed
      ? 'ERASED, NOT VERIFIED. A later step failed'
      : result.outcomeUnknown
        ? 'OUTCOME UNKNOWN. The erasure was sent and may have been written'
        : 'FAILED'
    console.error(`\n${outcome}: ${result.err.message}`)
    if (result.committed || result.outcomeUnknown)
      console.error('Re-run with --commit (runbook, step 5).')
    return 1
  }

  if (!commit) {
    console.log('\nNothing was written. Re-run with --commit to apply.')
    return 0
  }

  console.log(
    `\nCommitted: ${result.committed}` +
      (result.plan && !result.committed
        ? result.plan.feedbackHeld.length > 0 ||
          result.plan.snapshotsHeld.length > 0
          ? ' (nothing to write now; some talks are still HELD, see above)'
          : ' (already erased — nothing to write)'
        : '') +
      (result.repairedPostVariants > 0
        ? ` (+${result.repairedPostVariants} post variant(s) saved during the run, repaired)`
        : ''),
  )
  console.log(
    `Image asset: ${
      result.imageAsset.id === null
        ? 'none'
        : result.imageAsset.deleted
          ? `deleted ${result.imageAsset.id}`
          : `NOT deleted (${result.imageAsset.id}, ` +
            `remainingReferences=${result.imageAsset.remainingReferences}) — ` +
            'see the runbook step on orphaned assets'
    }`,
  )
  const kept = result.linkedFiles.filter((f) => !f.deleted)
  console.log(
    `Marketing files: ${result.linkedFiles.length - kept.length} deleted` +
      (kept.length > 0
        ? `, ${kept.length} NOT deleted — recorded on the speaker; fix the ` +
          'cause and re-run with --commit to retry (see the runbook, step 3b)'
        : ''),
  )
  for (const file of kept) console.log(`  ${file.id}  ${file.error}`)
  const unfinished = result.feedbackFolds.filter(
    (f) => f.status === 'failed' || f.status === 'late',
  )
  const heldFolds = result.feedbackFolds.filter((f) => f.status === 'held')
  console.log(
    `Session Feedback: ${result.feedbackFolds.reduce((n, f) => n + f.responses, 0)} response(s) folded` +
      (unfinished.length > 0
        ? `, ${unfinished.length} talk(s) NOT finished — re-run with --commit (see the runbook, step 3d)`
        : '') +
      (heldFolds.length > 0
        ? `, ${heldFolds.length} talk(s) HELD (a version in a release that is not active, or releases that could not be listed) — ${UNSCHEDULE_ADVICE}; if the releases could not be listed, re-run once they list again (step 3d)`
        : ''),
  )
  const gained = result.feedbackFolds.filter((f) => f.status === 'ineligible')
  if (gained.length > 0)
    console.log(
      `  ${gained.length} talk(s) NOT folded: another live speaker was added during the run, so the feedback is theirs too`,
    )
  for (const fold of [...unfinished, ...heldFolds, ...gained])
    console.log(`  talk ${fold.talkId}  ${fold.status}  ${fold.error ?? ''}`)
  const accepted = acceptedSharedHandleLines(result.acceptedSharedHandles)
  if (accepted.length > 0) console.log(`\n${accepted.join('\n')}`)

  console.log(`\nCache tags to invalidate (see the runbook):`)
  for (const tag of result.cache.tags) console.log(`  ${tag}`)

  if (result.verification) printVerification(result.verification)
  else
    console.log(`\nVerification: speaker ${speakerId}: ${ERASED_NOT_VERIFIED}`)

  return result.verification?.clean && audienceFailures.length === 0 ? 0 : 1
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error)
    process.exit(1)
  },
)
