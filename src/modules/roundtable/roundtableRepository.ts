import type pg from 'pg'
import { withTransaction } from '../../db/transaction.js'
import { HttpError } from '../../http/errors.js'
import type { RequestMeta } from '../../http/requestMeta.js'
import {
  findLatestSubmissionByEmail,
  findRoundtableByEmail,
  linkRoundtableIfUnlinked,
  lockRoundtableEmail,
  syncSurveyRoundtableFlags,
  type RoundtableRow,
} from './roundtableLinking.js'
import type { NormalizedRoundtableEventUpdate, NormalizedRoundtableRegistration } from './roundtableValidation.js'

export type RoundtableRegistrationCreateResult = {
  deduplicated: boolean
  id: string
  linkedSubmissionId: string | null
  registeredAt: string
}

export type RoundtableEvent = {
  eventLocation: string | null
  eventTime: string | null
  quarter: string
  updatedAt: string | null
  updatedByEmail: string | null
}

export interface RoundtableRepository {
  checkRegistration(email: string, quarter: string): Promise<{ registered: boolean }>
  createRegistration(input: NormalizedRoundtableRegistration, meta: RequestMeta): Promise<RoundtableRegistrationCreateResult>
  getEvent(quarter: string): Promise<RoundtableEvent>
  saveEvent(quarter: string, input: NormalizedRoundtableEventUpdate, updatedByEmail: string): Promise<RoundtableEvent>
}

type InsertedRegistrationRow = {
  id: string
  registered_at: Date
  submission_id: string | null
}

type SubmissionRow = {
  email: string
  id: string
  survey_version: string
}

type RoundtableEventRow = {
  event_location: string
  event_time: string
  quarter: string
  updated_at: Date
  updated_by_email: string | null
}

function mapEvent(quarter: string, row: RoundtableEventRow | undefined): RoundtableEvent {
  return {
    eventLocation: row?.event_location ?? null,
    eventTime: row?.event_time ?? null,
    quarter,
    updatedAt: row ? dateToIso(row.updated_at) : null,
    updatedByEmail: row?.updated_by_email ?? null,
  }
}

function dateToIso(value: Date | string) {
  return value instanceof Date ? value.toISOString() : value
}

function assertSamePayload(row: Pick<RoundtableRow, 'email' | 'payload_hash'>, input: NormalizedRoundtableRegistration) {
  if (row.email.trim().toLowerCase() !== input.email) {
    throw new HttpError(409, 'roundtable_idempotency_key_conflict', 'Mã đăng ký CEO Roundtable không khớp với email đăng ký.')
  }
  if (row.payload_hash && row.payload_hash !== input.payloadHash) {
    throw new HttpError(
      409,
      'roundtable_idempotency_key_conflict',
      'Roundtable registration idempotency key was already used with a different payload.',
    )
  }
}

async function findSubmissionForInput(client: pg.PoolClient, input: NormalizedRoundtableRegistration) {
  if (input.surveySubmissionIdempotencyKey) {
    const result = await client.query<SubmissionRow>(
      `
      SELECT id, email, survey_version
      FROM public.cwi_survey_submissions
      WHERE idempotency_key = $1
      LIMIT 1
      `,
      [input.surveySubmissionIdempotencyKey],
    )

    const row = result.rows[0]
    if (row && row.email.trim().toLowerCase() !== input.email) {
      throw new HttpError(409, 'roundtable_survey_email_mismatch', 'Email đăng ký CEO Roundtable phải trùng với email khảo sát.')
    }
    // A submission of another quarter belongs to another Roundtable.
    return row && row.survey_version === input.quarter ? row.id : null
  }

  const latest = await findLatestSubmissionByEmail(client, input.email, input.quarter)
  return latest?.id ?? null
}

async function findByIdempotencyKey(client: pg.PoolClient, key: string) {
  const result = await client.query<RoundtableRow>(
    `
    SELECT id, email, payload_hash, quarter, registered, registered_at, submission_id
    FROM public.cwi_roundtable_registrations
    WHERE idempotency_key = $1
      AND registered = true
    LIMIT 1
    `,
    [key],
  )

  return result.rows[0] ?? null
}

async function findBySurveyKey(client: pg.PoolClient, key: string) {
  const result = await client.query<RoundtableRow>(
    `
    SELECT id, email, payload_hash, quarter, registered, registered_at, submission_id
    FROM public.cwi_roundtable_registrations
    WHERE survey_submission_idempotency_key = $1
      AND registered = true
    LIMIT 1
    `,
    [key],
  )

  return result.rows[0] ?? null
}

async function completeExistingRegistration(client: pg.PoolClient, row: RoundtableRow, linkedSubmissionId: string | null, email: string) {
  const linkedRow = await linkRoundtableIfUnlinked(client, row, linkedSubmissionId)
  await syncSurveyRoundtableFlags(client, email, row.quarter)
  return linkedRow
}

export class PgRoundtableRepository implements RoundtableRepository {
  constructor(private readonly pool: pg.Pool) {}

  async checkRegistration(email: string, quarter: string) {
    const result = await this.pool.query<{ registered: boolean }>(
      `
      SELECT EXISTS (
        SELECT 1
        FROM public.cwi_roundtable_registrations
        WHERE lower(btrim(email)) = $1
          AND quarter = $2
          AND registered = true
      ) AS registered
      `,
      [email, quarter],
    )

    return { registered: Boolean(result.rows[0]?.registered) }
  }

  async getEvent(quarter: string) {
    const result = await this.pool.query<RoundtableEventRow>(
      `
      SELECT quarter, event_time, event_location, updated_by_email, updated_at
      FROM public.cwi_roundtable_events
      WHERE quarter = $1
      `,
      [quarter],
    )

    return mapEvent(quarter, result.rows[0])
  }

  async saveEvent(quarter: string, input: NormalizedRoundtableEventUpdate, updatedByEmail: string) {
    const result = await this.pool.query<RoundtableEventRow>(
      `
      INSERT INTO public.cwi_roundtable_events (quarter, event_time, event_location, updated_by_email)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (quarter) DO UPDATE
      SET event_time = EXCLUDED.event_time,
          event_location = EXCLUDED.event_location,
          updated_by_email = EXCLUDED.updated_by_email
      RETURNING quarter, event_time, event_location, updated_by_email, updated_at
      `,
      [quarter, input.eventTime, input.eventLocation, updatedByEmail],
    )

    return mapEvent(quarter, result.rows[0])
  }

  async createRegistration(input: NormalizedRoundtableRegistration, meta: RequestMeta): Promise<RoundtableRegistrationCreateResult> {
    return withTransaction(this.pool, async (client) => {
      if (input.idempotencyKey) {
        const existing = await findByIdempotencyKey(client, input.idempotencyKey)
        if (existing) {
          assertSamePayload(existing, input)
          await lockRoundtableEmail(client, input.email)
          const linkedSubmissionId = await findSubmissionForInput(client, input)
          const linkedRow = await completeExistingRegistration(client, existing, linkedSubmissionId, input.email)
          return {
            deduplicated: true,
            id: linkedRow.id,
            linkedSubmissionId: linkedRow.submission_id,
            registeredAt: dateToIso(linkedRow.registered_at),
          }
        }
      }

      await lockRoundtableEmail(client, input.email)

      // Re-read after the advisory lock so simultaneous requests cannot create two email registrations.
      if (input.idempotencyKey) {
        const existing = await findByIdempotencyKey(client, input.idempotencyKey)
        if (existing) {
          assertSamePayload(existing, input)
          const linkedSubmissionId = await findSubmissionForInput(client, input)
          const linkedRow = await completeExistingRegistration(client, existing, linkedSubmissionId, input.email)
          return {
            deduplicated: true,
            id: linkedRow.id,
            linkedSubmissionId: linkedRow.submission_id,
            registeredAt: dateToIso(linkedRow.registered_at),
          }
        }
      }

      const linkedSubmissionId = await findSubmissionForInput(client, input)
      const existingBySurveyKey = input.surveySubmissionIdempotencyKey
        ? await findBySurveyKey(client, input.surveySubmissionIdempotencyKey)
        : null

      if (existingBySurveyKey) {
        assertSamePayload(existingBySurveyKey, input)
        const linkedRow = await completeExistingRegistration(client, existingBySurveyKey, linkedSubmissionId, input.email)
        return {
          deduplicated: true,
          id: linkedRow.id,
          linkedSubmissionId: linkedRow.submission_id,
          registeredAt: dateToIso(linkedRow.registered_at),
        }
      }

      const existingByEmail = await findRoundtableByEmail(client, input.email, input.quarter)
      if (existingByEmail) {
        const linkedRow = await completeExistingRegistration(client, existingByEmail, linkedSubmissionId, input.email)
        return {
          deduplicated: true,
          id: linkedRow.id,
          linkedSubmissionId: linkedRow.submission_id,
          registeredAt: dateToIso(linkedRow.registered_at),
        }
      }

      const inserted = await client.query<InsertedRegistrationRow>(
        `
        INSERT INTO public.cwi_roundtable_registrations (
          submission_id,
          registered,
          full_name,
          email,
          position,
          idempotency_key,
          payload_hash,
          survey_submission_idempotency_key,
          source,
          client_ip_hash,
          user_agent,
          client_meta,
          linked_at,
          quarter,
          phone,
          company_name,
          survey_source_id,
          language
        )
        VALUES (
          $1, true, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb,
          CASE WHEN $1::uuid IS NULL THEN NULL ELSE now() END,
          $12, $13, $14,
          -- The source the browser remembered (an unknown or disabled code counts for none),
          -- else the source of the survey submission it is linked to.
          COALESCE(
            (SELECT source.id FROM public.cwi_survey_sources AS source WHERE source.code = $15 AND source.is_active),
            (SELECT linked.survey_source_id FROM public.cwi_survey_submissions AS linked WHERE linked.id = $1::uuid)
          ),
          COALESCE($16::text, (SELECT linked.language FROM public.cwi_survey_submissions AS linked WHERE linked.id = $1::uuid))
        )
        RETURNING id, registered_at, submission_id
        `,
        [
          linkedSubmissionId,
          input.fullName,
          input.email,
          input.position,
          input.idempotencyKey,
          input.payloadHash,
          input.surveySubmissionIdempotencyKey,
          meta.source,
          meta.clientIpHash,
          meta.userAgent,
          // The received code is kept with the client details even when it matches no source.
          JSON.stringify(input.sourceCode ? { ...input.clientMeta, surveySourceCode: input.sourceCode } : input.clientMeta),
          input.quarter,
          input.phone,
          input.companyName,
          input.sourceCode,
          input.language,
        ],
      )

      const row = inserted.rows[0]
      if (!row) {
        throw new HttpError(500, 'roundtable_insert_failed', 'Không tạo được đăng ký CEO Roundtable.')
      }

      await syncSurveyRoundtableFlags(client, input.email, input.quarter)

      return {
        deduplicated: false,
        id: row.id,
        linkedSubmissionId: row.submission_id,
        registeredAt: dateToIso(row.registered_at),
      }
    })
  }
}
