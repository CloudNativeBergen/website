/**
 * Create the key pair konf-cfp signs its calls to the site with
 * (docs/SECRETS.md, "CFP effects key"):
 *   pnpm -s tsx scripts/cfp-effects-key.ts | fnox set KONF_PRODUCTION_SITE_EFFECTS_SIGNING_KEY
 * The private JWK goes to stdout, and never to a terminal. The public half goes
 * to stderr, as an entry for the site's CFP_PUBLIC_KEYS.
 */
import { generateKeyPairSync, randomUUID } from 'node:crypto'

if (process.stdout.isTTY) {
  console.error('Refusing to print the private key; pipe it on.')
  process.exit(1)
}
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const kid = `konf-cfp-${randomUUID().slice(0, 8)}`
process.stdout.write(
  JSON.stringify({ ...privateKey.export({ format: 'jwk' }), kid }),
)
console.error(
  JSON.stringify({ [kid]: publicKey.export({ type: 'spki', format: 'pem' }) }),
)
