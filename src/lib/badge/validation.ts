import {
  extractBadge,
  verifyCredential,
  verifyCredentialJWT,
  didKeyToPublicKeyHex,
  decodeMultibase,
} from '@/lib/openbadges'
import type { SignedCredential } from '@/lib/openbadges/types'

// Outbound identification for issuer/key/achievement dereferencing. This is the
// PLATFORM talking to third-party hosts, not a tenant, so it names Konf.
const VALIDATOR_USER_AGENT = 'Konf-BadgeValidator/1.0'

export interface ValidationCheck {
  name: string
  status: 'success' | 'warning' | 'error'
  message: string
  details?: Record<string, unknown>
}

export interface ValidationResult {
  checks: ValidationCheck[]
  credential: SignedCredential | null
}

export async function validateBadge(svg: string): Promise<ValidationResult> {
  const checks: ValidationCheck[] = []
  let credential: SignedCredential
  let isJWT = false

  // Step 1: Extract credential from SVG
  try {
    const credentialData = extractBadge(svg)

    if (typeof credentialData === 'string') {
      isJWT = true
      const publicKey = process.env.BADGE_ISSUER_RSA_PUBLIC_KEY

      if (!publicKey) {
        checks.push({
          name: 'extraction',
          status: 'error',
          message: 'RSA public key not configured for JWT verification',
        })
        return { checks, credential: null }
      }

      try {
        credential = (await verifyCredentialJWT(
          credentialData,
          publicKey,
        )) as SignedCredential

        checks.push({
          name: 'extraction',
          status: 'success',
          message: 'JWT credential extracted and signature verified',
          details: {
            credentialId: credential.id,
            issuer:
              typeof credential.issuer === 'object'
                ? credential.issuer.name || credential.issuer.id
                : credential.issuer,
            format: 'JWT (Compact JWS)',
          },
        })
      } catch (jwtError) {
        checks.push({
          name: 'extraction',
          status: 'error',
          message:
            jwtError instanceof Error
              ? `JWT verification failed: ${jwtError.message}`
              : 'JWT verification failed',
        })
        return { checks, credential: null }
      }
    } else {
      credential = credentialData
      checks.push({
        name: 'extraction',
        status: 'success',
        message: 'Credential extracted successfully',
        details: {
          credentialId: credential.id,
          issuer:
            typeof credential.issuer === 'object'
              ? credential.issuer.name || credential.issuer.id
              : credential.issuer,
          format: 'Data Integrity Proof',
        },
      })
    }
  } catch (error) {
    checks.push({
      name: 'extraction',
      status: 'error',
      message:
        error instanceof Error ? error.message : 'Failed to extract credential',
    })
    return { checks, credential: null }
  }

  // Step 2: Validate credential structure
  const structureIssues: string[] = []

  if (!credential['@context']) {
    structureIssues.push('Missing @context')
  } else if (
    !credential['@context'].includes('https://www.w3.org/ns/credentials/v2')
  ) {
    structureIssues.push('Missing W3C Credentials v2 context')
  }

  if (!credential.type?.includes('VerifiableCredential')) {
    structureIssues.push('Missing VerifiableCredential type')
  }

  const issuerId =
    typeof credential.issuer === 'object'
      ? credential.issuer.id
      : credential.issuer

  if (!issuerId) {
    structureIssues.push('Missing issuer.id')
  }

  if (!credential.credentialSubject) {
    structureIssues.push('Missing credentialSubject')
  }

  if (!isJWT && (!credential.proof || credential.proof.length === 0)) {
    structureIssues.push('Missing Data Integrity Proof')
  }

  if (structureIssues.length > 0) {
    checks.push({
      name: 'structure',
      status: 'error',
      message: `Credential structure is invalid: ${structureIssues.join(', ')}`,
      details: { issues: structureIssues },
    })
  } else {
    checks.push({
      name: 'structure',
      status: 'success',
      message: 'Credential structure is valid (OpenBadges 3.0)',
    })
  }

  // Validate issuer, proof, achievement, URLs, and temporal validity
  await validateIssuerAndProof(credential, isJWT, issuerId, checks)
  await validateAchievement(credential, checks)
  validateURLFormat(credential, checks)
  validateTemporalValidity(credential, checks)

  return { checks, credential }
}

async function validateIssuerAndProof(
  credential: SignedCredential,
  isJWT: boolean,
  issuerId: string | undefined,
  checks: ValidationCheck[],
): Promise<void> {
  if (!issuerId) return

  const isDidKey = issuerId.startsWith('did:key:')

  if (isDidKey) {
    checks.push({
      name: 'issuer',
      status: 'success',
      message: 'DID-based issuer (self-sovereign identity)',
      details: {
        issuerId,
        type: 'did:key',
        note: 'DID-based issuers are self-describing and do not require HTTP endpoints',
      },
    })

    if (!isJWT && credential.proof && credential.proof.length > 0) {
      const proof = credential.proof[0]

      const expectedVmPrefix = issuerId
      if (!proof.verificationMethod.startsWith(expectedVmPrefix)) {
        checks.push({
          name: 'proof',
          status: 'error',
          message: 'Verification method does not match issuer DID',
          details: {
            expected: `${expectedVmPrefix}#...`,
            actual: proof.verificationMethod,
          },
        })
      } else {
        try {
          const publicKeyHex = didKeyToPublicKeyHex(issuerId)
          const outcome = await verifyCredential(credential, publicKeyHex)

          if (outcome.status === 'indeterminate') {
            // #859. Not a verdict: the key we verified against was unusable,
            // so report "could not evaluate" rather than a red X on a
            // credential we never actually checked.
            checks.push({
              name: 'proof',
              status: 'warning',
              message: `Could not evaluate the signature (${outcome.reason}) — this is not a statement about the credential`,
              details: {
                cryptosuite: proof.cryptosuite,
                verificationMethod: proof.verificationMethod,
                reason: outcome.reason,
                detail: outcome.detail,
              },
            })
          } else if (outcome.status === 'verified') {
            // The signature is cryptographically valid, but the trust anchor
            // is the credential's OWN did:key — i.e. it is self-asserted, not
            // verified against the conference's published issuer key. Surface
            // this as a warning with a distinct trust level so the UI never
            // presents a self-signed foreign credential the same way as one
            // verified against our published key.
            checks.push({
              name: 'proof',
              status: 'warning',
              message: `Self-asserted signature is cryptographically valid (${proof.cryptosuite}), but the issuer is a did:key — the credential signs itself and is NOT verified against a published issuer key`,
              details: {
                cryptosuite: proof.cryptosuite,
                created: proof.created,
                verificationMethod: proof.verificationMethod,
                didBased: true,
                signatureValid: true,
                trust: 'self-asserted',
              },
            })
          } else {
            checks.push({
              name: 'proof',
              status: 'error',
              message: `Cryptographic signature verification failed (${outcome.reason})`,
              details: {
                cryptosuite: proof.cryptosuite,
                verificationMethod: proof.verificationMethod,
                signatureValid: false,
                reason: outcome.reason,
                trust: 'self-asserted',
              },
            })
          }
        } catch (error) {
          checks.push({
            name: 'proof',
            status: 'error',
            message: `Signature verification error: ${error instanceof Error ? error.message : 'Unknown error'}`,
            details: {
              error: error instanceof Error ? error.message : String(error),
            },
          })
        }
      }
    } else if (isJWT) {
      checks.push({
        name: 'proof',
        status: 'success',
        message: 'JWT signature verified during extraction (RS256)',
        details: {
          cryptosuite: 'RS256 (JWT)',
          didBased: false,
          signatureValid: true,
        },
      })
    }
  } else {
    // HTTP(S)-based issuer
    try {
      const issuerResponse = await fetch(issuerId, {
        headers: {
          Accept: 'application/ld+json',
          'User-Agent': VALIDATOR_USER_AGENT,
        },
        signal: AbortSignal.timeout(5000),
      })

      if (!issuerResponse.ok) {
        checks.push({
          name: 'issuer',
          status: 'warning',
          message: `Issuer profile endpoint returned ${issuerResponse.status}`,
          details: { status: issuerResponse.status },
        })
      } else {
        const issuerProfile = await issuerResponse.json()
        checks.push({
          name: 'issuer',
          status: 'success',
          message: 'Issuer profile retrieved successfully',
          details: {
            issuerName: issuerProfile.name,
            hasVerificationMethod: !!issuerProfile.verificationMethod,
          },
        })

        if (credential.proof && credential.proof.length > 0) {
          const proof = credential.proof[0]
          const verificationMethod = issuerProfile.verificationMethod?.find(
            (vm: { id: string }) => vm.id === proof.verificationMethod,
          )

          if (!verificationMethod) {
            checks.push({
              name: 'proof',
              status: 'warning',
              message: 'Verification method not found in issuer profile',
              details: {
                expected: proof.verificationMethod,
                available:
                  issuerProfile.verificationMethod?.map(
                    (vm: { id: string }) => vm.id,
                  ) || [],
              },
            })
          } else {
            const publicKeyHex = await validateController(
              proof,
              verificationMethod,
              issuerId,
              checks,
            )

            if (publicKeyHex) {
              try {
                const outcome = await verifyCredential(credential, publicKeyHex)
                const verified = outcome.status === 'verified'

                if (outcome.status === 'indeterminate') {
                  // #859. The published key we fetched is unusable, so the
                  // proof was never evaluated — a warning, not a red X.
                  checks.push({
                    name: 'proof',
                    status: 'warning',
                    message: `Could not evaluate the proof (${outcome.reason}) — this is not a statement about the credential`,
                    details: {
                      cryptosuite: proof.cryptosuite,
                      verificationMethod: proof.verificationMethod,
                      reason: outcome.reason,
                      detail: outcome.detail,
                    },
                  })
                } else {
                  checks.push({
                    name: 'proof',
                    status: verified ? 'success' : 'error',
                    message: verified
                      ? `Proof signature verified against the issuer's published key (${proof.cryptosuite})`
                      : `Proof signature invalid (${proof.cryptosuite}: ${outcome.reason})`,
                    details: {
                      cryptosuite: proof.cryptosuite,
                      created: proof.created,
                      verificationMethod: proof.verificationMethod,
                      signatureValid: verified,
                      ...(verified ? {} : { reason: outcome.reason }),
                      // Trust anchor is the issuer's published key document,
                      // fetched from the HTTP(S) issuer profile — not the
                      // credential itself.
                      trust: verified ? 'issuer-key-verified' : 'unverified',
                    },
                  })
                }
              } catch (error) {
                checks.push({
                  name: 'proof',
                  status: 'error',
                  message: `Signature verification error: ${error instanceof Error ? error.message : 'Unknown error'}`,
                  details: {
                    cryptosuite: proof.cryptosuite,
                    verificationMethod: proof.verificationMethod,
                  },
                })
              }
            } else {
              checks.push({
                name: 'proof',
                status: 'warning',
                message:
                  'Could not verify proof — public key unavailable from key document',
                details: {
                  cryptosuite: proof.cryptosuite,
                  verificationMethod: proof.verificationMethod,
                },
              })
            }
          }
        }
      }
    } catch (error) {
      checks.push({
        name: 'issuer',
        status: 'error',
        message: `Failed to fetch issuer profile: ${error instanceof Error ? error.message : 'Unknown error'}`,
        details: {
          issuerId,
          errorType:
            error instanceof Error ? error.constructor.name : typeof error,
        },
      })
    }
  }
}

async function validateController(
  proof: { verificationMethod: string },
  verificationMethod: { controller?: string; publicKeyMultibase?: string },
  issuerId: string,
  checks: ValidationCheck[],
): Promise<string | null> {
  const controller = verificationMethod.controller
  const controllerIssues: string[] = []
  let publicKeyHex: string | null = null

  if (!controller) {
    controllerIssues.push('Missing controller on verification method')
  } else {
    if (controller !== issuerId) {
      controllerIssues.push('Controller does not match issuer.id')
    }
    if (
      !controller.startsWith('did:') &&
      !controller.endsWith('/api/badge/issuer')
    ) {
      controllerIssues.push(
        'HTTP(S) controller does not end with /api/badge/issuer',
      )
    }
  }

  if (verificationMethod.publicKeyMultibase) {
    // Embedded Multikey in the issuer profile (new format): the profile
    // entry IS the key document, no separate fetch required. Pass the
    // multibase string directly; verifyCredential strips the 0xed01 prefix.
    try {
      const decoded = decodeMultibase(verificationMethod.publicKeyMultibase)
      if (decoded.length !== 34 || decoded[0] !== 0xed || decoded[1] !== 0x01) {
        throw new Error('Invalid Ed25519 Multikey prefix or length')
      }
      publicKeyHex = verificationMethod.publicKeyMultibase
    } catch {
      controllerIssues.push('Failed to decode publicKeyMultibase')
    }
  } else {
    // Legacy format: dereference the verification method as a key document
    try {
      const keyDocResp = await fetch(proof.verificationMethod, {
        headers: {
          Accept: 'application/ld+json',
          'User-Agent': VALIDATOR_USER_AGENT,
        },
        signal: AbortSignal.timeout(4000),
      })
      if (keyDocResp.ok) {
        const keyDoc = await keyDocResp.json()
        if (keyDoc.controller && keyDoc.controller !== issuerId) {
          controllerIssues.push('Key document controller mismatch issuer.id')
        }
        if (!keyDoc.publicKeyMultibase) {
          controllerIssues.push('Missing publicKeyMultibase in key document')
        } else {
          try {
            const decoded = decodeMultibase(keyDoc.publicKeyMultibase)
            if (
              decoded.length !== 34 ||
              decoded[0] !== 0xed ||
              decoded[1] !== 0x01
            ) {
              throw new Error('Invalid Ed25519 Multikey prefix or length')
            }
            publicKeyHex = keyDoc.publicKeyMultibase
          } catch {
            controllerIssues.push('Failed to decode publicKeyMultibase')
          }
        }
      } else {
        controllerIssues.push(
          `Failed to fetch key document (${keyDocResp.status})`,
        )
      }
    } catch (e) {
      controllerIssues.push(
        `Key document fetch error: ${e instanceof Error ? e.message : 'Unknown error'}`,
      )
    }
  }

  if (controllerIssues.length > 0) {
    checks.push({
      name: 'controller',
      status: 'error',
      message: 'Controller / key document consistency issues',
      details: { issues: controllerIssues },
    })
    return null
  } else {
    checks.push({
      name: 'controller',
      status: 'success',
      message: 'Controller and key document are consistent',
      details: { controller },
    })
    return publicKeyHex
  }
}

async function validateAchievement(
  credential: SignedCredential,
  checks: ValidationCheck[],
): Promise<void> {
  const achievementId =
    credential.credentialSubject?.achievement?.id ||
    credential.credentialSubject?.achievement

  if (achievementId && typeof achievementId === 'string') {
    try {
      const achievementResponse = await fetch(achievementId, {
        headers: {
          Accept: 'application/ld+json',
          'User-Agent': VALIDATOR_USER_AGENT,
        },
        signal: AbortSignal.timeout(5000),
      })

      if (achievementResponse.ok) {
        const achievement = await achievementResponse.json()
        checks.push({
          name: 'achievement',
          status: 'success',
          message: 'Achievement definition retrieved',
          details: {
            name: achievement.name,
            hasCriteria: !!achievement.criteria,
          },
        })
      } else {
        checks.push({
          name: 'achievement',
          status: 'warning',
          message: `Achievement endpoint returned ${achievementResponse.status}`,
        })
      }
    } catch (error) {
      checks.push({
        name: 'achievement',
        status: 'warning',
        message: `Could not fetch achievement definition: ${error instanceof Error ? error.message : 'Unknown error'}`,
        details: {
          achievementId,
          errorType:
            error instanceof Error ? error.constructor.name : typeof error,
        },
      })
    }
  }
}

function validateURLFormat(
  credential: SignedCredential,
  checks: ValidationCheck[],
): void {
  const achievement = credential.credentialSubject?.achievement
  if (achievement && typeof achievement === 'object') {
    const urlIssues: string[] = []

    // Evidence lives at the credential top level per VC 2.0 / OB 3.0;
    // legacy badges nested it under achievement
    const evidence =
      credential.evidence ??
      (achievement as { evidence?: Array<{ id?: string }> }).evidence

    if (evidence && Array.isArray(evidence)) {
      evidence.forEach((item: { id?: string }, index: number) => {
        if (item.id?.includes('/api/badge/issuer')) {
          urlIssues.push(
            `Evidence[${index}] URL incorrectly contains /api/badge/issuer`,
          )
        }
      })
    }

    const issuerUrl =
      typeof credential.issuer === 'object' ? credential.issuer.url : undefined
    if (issuerUrl?.endsWith('/api/badge/issuer')) {
      urlIssues.push(
        'issuer.url should point to organization homepage, not /api/badge/issuer endpoint',
      )
    }

    if (urlIssues.length > 0) {
      checks.push({
        name: 'url-format',
        status: 'warning',
        message: 'URL format issues detected',
        details: { issues: urlIssues },
      })
    } else if (evidence || issuerUrl) {
      checks.push({
        name: 'url-format',
        status: 'success',
        message: 'Evidence and issuer URLs are correctly formatted',
      })
    }
  }
}

function validateTemporalValidity(
  credential: SignedCredential,
  checks: ValidationCheck[],
): void {
  if (credential.validFrom) {
    const validFromDate = new Date(credential.validFrom)
    const now = new Date()

    if (validFromDate > now) {
      checks.push({
        name: 'validity',
        status: 'warning',
        message: 'Credential is not yet valid',
        details: {
          validFrom: credential.validFrom,
          current: now.toISOString(),
        },
      })
    } else {
      checks.push({
        name: 'validity',
        status: 'success',
        message: 'Credential is currently valid',
        details: {
          validFrom: credential.validFrom,
        },
      })
    }
  }
}
