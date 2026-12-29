/**
 * Derive konf-cfp's LATE_SUBMISSION_KEY from the site's
 * INVITATION_TOKEN_SECRET (docs/SECRETS.md, "Late submission key"):
 *   fnox get INVITATION_TOKEN_SECRET | pnpm -s tsx scripts/late-submission-key.ts | fnox set KONF_<ENV>_LATE_SUBMISSION_KEY
 * The secret comes in on stdin, never as an argument. The key goes to stdout,
 * and never to a terminal.
 */
import { readFileSync } from 'node:fs'
import { deriveLateSubmissionApiKey } from '../src/lib/proposal/late-submission-token'

const fail = (why: string): never => {
  console.error(why)
  process.exit(1)
}

if (process.stdin.isTTY) fail('Pipe INVITATION_TOKEN_SECRET into this script.')
if (process.stdout.isTTY) fail('Refusing to print the key; pipe it on.')
const secret = readFileSync(0, 'utf8').replace(/\r?\n$/, '')
if (!secret) fail('INVITATION_TOKEN_SECRET is empty.')
process.stdout.write(deriveLateSubmissionApiKey(secret))
