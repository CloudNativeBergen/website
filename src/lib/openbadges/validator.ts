import Ajv2019 from 'ajv/dist/2019'
import addFormats from 'ajv-formats'
import { ValidationError } from './errors'
import type { Credential, SignedCredential, ValidationResult } from './types'
import officialSchema from './schema/json/ob_v3p0_achievementcredential_schema.json'

/**
 * OpenBadges 3.0 Credential Schema Validator
 *
 * Validates credentials against the official OpenBadges 3.0 JSON Schema from 1EdTech:
 * https://purl.imsglobal.org/spec/ob/v3p0/schema/json/ob_v3p0_achievementcredential_schema.json
 *
 * Uses Ajv2019 to support JSON Schema Draft 2019-09 (required by official schema)
 */

const ajv = new Ajv2019({
  strict: false,
  allErrors: true,
  verbose: true,
})

addFormats(ajv)

const validateSchema = ajv.compile(officialSchema)

const VC_V2_CONTEXT = 'https://www.w3.org/ns/credentials/v2'
const OB_V3_CONTEXT =
  'https://purl.imsglobal.org/spec/ob/v3p0/context-3.0.3.json'

function checkSemanticRules(
  credential: Credential | SignedCredential,
): Array<{ field: string; message: string; value?: unknown }> {
  const errors: Array<{ field: string; message: string; value?: unknown }> = []

  const ctx = credential['@context']
  if (
    !Array.isArray(ctx) ||
    ctx[0] !== VC_V2_CONTEXT ||
    ctx[1] !== OB_V3_CONTEXT
  ) {
    errors.push({
      field: '@context',
      message: `must be an array starting with [${VC_V2_CONTEXT}, ${OB_V3_CONTEXT}]`,
      value: ctx,
    })
  }

  const types = credential.type
  const hasVcType =
    Array.isArray(types) && types.includes('VerifiableCredential')
  const hasObType =
    Array.isArray(types) &&
    (types.includes('OpenBadgeCredential') ||
      types.includes('AchievementCredential'))
  if (!hasVcType || !hasObType) {
    errors.push({
      field: 'type',
      message:
        'must be an array containing VerifiableCredential and OpenBadgeCredential (or AchievementCredential)',
      value: types,
    })
  }

  const subject = credential.credentialSubject
  const hasSubjectId =
    typeof subject?.id === 'string' && subject.id.trim().length > 0
  const hasIdentifier =
    Array.isArray(subject?.identifier) && subject.identifier.length > 0
  if (!hasSubjectId && !hasIdentifier) {
    errors.push({
      field: 'credentialSubject',
      message: 'must include id or a non-empty identifier array',
      value: subject,
    })
  }

  if (credential.validFrom && credential.validUntil) {
    const fromMs = Date.parse(credential.validFrom)
    const untilMs = Date.parse(credential.validUntil)
    if (!Number.isNaN(fromMs) && !Number.isNaN(untilMs) && fromMs > untilMs) {
      errors.push({
        field: 'validUntil',
        message: 'must be greater than or equal to validFrom',
        value: credential.validUntil,
      })
    }
  }

  return errors
}

export function validateCredential(
  credential: Credential | SignedCredential,
): ValidationResult {
  const schemaValid = validateSchema(credential)

  const schemaErrors = schemaValid
    ? []
    : (validateSchema.errors || []).map((error) => {
        const field = error.instancePath || error.schemaPath
        const message = error.message || 'Validation error'

        return {
          field: field.replace(/^\//, '').replace(/\//g, '.'),
          message,
          value: error.data,
        }
      })

  const semanticErrors = checkSemanticRules(credential)
  const errors = [...schemaErrors, ...semanticErrors]

  if (errors.length === 0) {
    return { valid: true }
  }

  return { valid: false, errors }
}

export function assertValidCredential(
  credential: Credential | SignedCredential,
): void {
  const result = validateCredential(credential)

  if (!result.valid) {
    const errorMessages = result.errors
      ?.map((e) => `${e.field}: ${e.message}`)
      .join('\n')

    throw new ValidationError(
      `Credential validation failed:\n${errorMessages}`,
      { errors: result.errors },
    )
  }
}
