import { createHash } from 'node:crypto'
import { z } from 'zod'
import { HttpError } from '../../http/errors.js'
import { CURRENT_ROUNDTABLE_QUARTER } from './roundtableQuarter.js'
import { normalizePhoneNumber } from '../shared/phone.js'
import { SURVEY_LANGUAGES, type SurveyLanguage } from '../survey/surveyQuestions.js'
import { readSubmittedSurveySourceCode } from '../surveySources/surveySourceCode.js'

export type NormalizedRoundtableRegistration = {
  clientMeta: Record<string, unknown>
  companyName: string
  email: string
  fullName: string
  idempotencyKey: string | null
  // Language the registration form was shown in; null when the page did not say (pages
  // opened before it was sent).
  language: SurveyLanguage | null
  payloadHash: string
  phone: string
  position: string | null
  quarter: string
  // Invitation source code the browser remembered (surveySourceCode.ts); null when none or
  // not a valid code. Never rejects a registration.
  sourceCode: string | null
  surveySubmissionIdempotencyKey: string | null
}

// Not part of payloadHash: a retry with the same idempotency key from a page opened before
// these were sent must still match.
type HashedRoundtableRegistration = Omit<NormalizedRoundtableRegistration, 'language' | 'payloadHash' | 'sourceCode'>

export type NormalizedRoundtableEmailCheck = {
  email: string
}

export type NormalizedRoundtableEventUpdate = {
  eventLocation: string
  eventTime: string
}

const idempotencyKeySchema = z
  .string()
  .trim()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/)

const rawRoundtableRegistrationSchema = z
  .object({
    clientMeta: z.record(z.string(), z.unknown()).optional(),
    companyName: z.string().trim().min(1).max(200),
    email: z.string().trim().email().max(254),
    fullName: z.string().trim().min(1).max(160),
    idempotencyKey: idempotencyKeySchema.optional(),
    language: z.enum(SURVEY_LANGUAGES).optional(),
    phone: z.string().trim().min(8).max(32),
    position: z.string().trim().min(1).max(160).optional(),
    // Any value is accepted; an invalid one becomes null (readSubmittedSurveySourceCode).
    sourceCode: z.unknown().optional(),
    surveySubmissionIdempotencyKey: idempotencyKeySchema.optional(),
  })
  .strict()

const rawRoundtableEmailCheckSchema = z
  .object({
    email: z.string().trim().email().max(254),
  })
  .strict()

const rawRoundtableEventUpdateSchema = z
  .object({
    eventLocation: z.string().trim().min(1).max(300),
    eventTime: z.string().trim().min(1).max(300),
  })
  .strict()

function validationError(code: string, message: string, details?: Record<string, unknown>): never {
  throw new HttpError(422, code, message, details)
}

function normalizeEmail(value: string) {
  return value.trim().toLowerCase()
}

function normalizeText(value: string) {
  return value.trim().replace(/\s+/g, ' ')
}

// Same canonical form as the survey phone so both tables can be matched.
function normalizePhone(value: string) {
  const normalized = normalizePhoneNumber(value)
  if (normalized) return normalized

  validationError('invalid_roundtable_phone', 'Số điện thoại không hợp lệ.', {
    acceptedFormats: ['0901234567', '+84901234567'],
  })
}

function hashPayload(value: HashedRoundtableRegistration) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function normalizeRoundtableRegistration(payload: unknown, headerIdempotencyKey: string | null): NormalizedRoundtableRegistration {
  const parsed = rawRoundtableRegistrationSchema.safeParse(payload)

  if (!parsed.success) {
    validationError('invalid_roundtable_payload', 'Thông tin đăng ký CEO Roundtable không hợp lệ.', {
      issues: parsed.error.issues.map((issue) => ({
        message: issue.message,
        path: issue.path,
      })),
    })
  }

  const raw = parsed.data
  const idempotencyKey = raw.idempotencyKey ?? headerIdempotencyKey

  if (raw.idempotencyKey && headerIdempotencyKey && raw.idempotencyKey !== headerIdempotencyKey) {
    validationError('idempotency_key_mismatch', 'Mã chống gửi trùng trong nội dung và header không khớp.')
  }

  if (idempotencyKey) {
    const idempotencyKeyResult = idempotencyKeySchema.safeParse(idempotencyKey)
    if (!idempotencyKeyResult.success) {
      validationError('invalid_idempotency_key', 'Mã chống gửi trùng không hợp lệ.')
    }
  }

  const normalizedWithoutHash: HashedRoundtableRegistration = {
    clientMeta: raw.clientMeta ?? {},
    companyName: normalizeText(raw.companyName),
    email: normalizeEmail(raw.email),
    fullName: normalizeText(raw.fullName),
    idempotencyKey: idempotencyKey ?? null,
    phone: normalizePhone(raw.phone),
    position: raw.position ? normalizeText(raw.position) : null,
    quarter: CURRENT_ROUNDTABLE_QUARTER,
    surveySubmissionIdempotencyKey: raw.surveySubmissionIdempotencyKey ?? null,
  }

  return {
    ...normalizedWithoutHash,
    language: raw.language ?? null,
    payloadHash: hashPayload(normalizedWithoutHash),
    sourceCode: readSubmittedSurveySourceCode(raw.sourceCode),
  }
}

export function normalizeRoundtableEmailCheck(payload: unknown): NormalizedRoundtableEmailCheck {
  const parsed = rawRoundtableEmailCheckSchema.safeParse(payload)

  if (!parsed.success) {
    validationError('invalid_roundtable_email_check', 'Email đăng ký CEO Roundtable không hợp lệ.')
  }

  return { email: normalizeEmail(parsed.data.email) }
}

export function normalizeRoundtableEventUpdate(payload: unknown): NormalizedRoundtableEventUpdate {
  const parsed = rawRoundtableEventUpdateSchema.safeParse(payload)

  if (!parsed.success) {
    validationError('invalid_roundtable_event', 'Thời gian và Địa điểm là bắt buộc (tối đa 300 ký tự).')
  }

  return {
    eventLocation: normalizeText(parsed.data.eventLocation),
    eventTime: normalizeText(parsed.data.eventTime),
  }
}
