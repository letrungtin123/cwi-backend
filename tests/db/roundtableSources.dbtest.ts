import { randomUUID } from 'node:crypto'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { AuditActor } from '../../src/modules/audit/adminAuditLog.js'
import type { AdminUser } from '../../src/modules/auth/authTypes.js'
import { PgAdminRepository } from '../../src/modules/admin/adminRepository.js'
import { PgExportRepository } from '../../src/modules/exports/exportRepository.js'
import { PgRoundtableRepository } from '../../src/modules/roundtable/roundtableRepository.js'
import { normalizeRoundtableRegistration } from '../../src/modules/roundtable/roundtableValidation.js'
import { normalizeSurveySubmission } from '../../src/modules/survey/submissionValidation.js'
import { LATEST_SURVEY_VERSION as QUARTER } from '../../src/modules/survey/surveyEditions.js'
import { PgSurveyRepository } from '../../src/modules/survey/surveyRepository.js'
import { PgSurveySourceRepository } from '../../src/modules/surveySources/surveySourceRepository.js'
import { databaseReachable, openRollbackDb, type RollbackDb } from './rollbackDb.js'

// Invitation sources ("nguồn mời") credited to CEO Roundtable registrations. Every write is rolled back.

const reachable = await databaseReachable()

const meta = { clientIpHash: null, idempotencyKey: null, source: 'db-test', userAgent: 'vitest' }
const CURSOR_SECRET = 'db-test-cursor-secret-0123456789abcdef'

function surveyAnswers() {
  return [
    ...Array.from({ length: 16 }, (_unused, index) => ({ answer: (index % 5) + 1, idx: index + 1 })),
    { answer: 'Cơ cấu tổ chức cồng kềnh, phản ứng chậm.', idx: 17 },
    { answer: 'Đưa AI vào quá trình ra quyết định của Ban điều hành.', idx: 18 },
    { answer: 'Các phòng ban phối hợp chậm chạp, có xu hướng đùn đẩy trách nhiệm.', idx: 19 },
    { answer: 'Chủ yếu ứng dụng để cắt giảm chi phí và thay thế các tác vụ thủ công.', idx: 20 },
    { answer: 'Cấu trúc tổ chức hiện tại quá cứng nhắc để tích hợp công nghệ mới.', idx: 21 },
    { answer: 'Có hệ thống báo cáo nhưng thường chậm trễ, chỉ phản ánh dữ liệu quá khứ.', idx: 22 },
    { answer: 'Từ 300 - <1000 tỉ VND', idx: 23 },
    { answer: 'https://example.com', idx: 24 },
  ]
}

type RegistrationRow = { language: string | null; submission_id: string | null; survey_source_id: string | null }

describe.skipIf(!reachable)('Roundtable invitation sources on the local database (rolled back)', () => {
  let db: RollbackDb
  let admin: PgAdminRepository
  let sources: PgSurveySourceRepository
  let roundtable: PgRoundtableRepository
  let actor: AuditActor
  let run: string

  beforeAll(() => {
    expect(reachable).toBe(true)
  })

  beforeEach(async () => {
    db = await openRollbackDb()
    admin = new PgAdminRepository(db.pool, CURSOR_SECRET)
    sources = new PgSurveySourceRepository(db.pool)
    roundtable = new PgRoundtableRepository(db.pool)
    run = randomUUID().slice(0, 8)
    const adminRow = await db.pool.query<{ display_name: string | null; email: string; id: string; role: string }>(
      'SELECT id, email, display_name, role FROM public.cwi_admin_users ORDER BY created_at LIMIT 1',
    )
    const user = adminRow.rows[0]
    if (!user) throw new Error('The local database needs at least one dashboard account for this test.')
    actor = { meta: { clientIpHash: null, userAgent: 'vitest' }, user: { displayName: user.display_name, email: user.email, id: user.id, role: user.role } as AdminUser }
  })

  afterEach(async () => {
    await db.close()
  })

  function emailFor(name: string) {
    return `dbtest-rt-${name}-${run}@example.test`
  }

  async function createSource(name: string, isActive = true) {
    const code = `db-rt-${name}-${run}`
    const result = await db.pool.query<{ id: string }>(
      'INSERT INTO public.cwi_survey_sources (code, name, is_active) VALUES ($1, $2, $3) RETURNING id',
      [code, `DB test ${name}`, isActive],
    )
    return { code, id: result.rows[0]!.id, name: `DB test ${name}` }
  }

  async function register(email: string, extra: Record<string, unknown> = {}) {
    const registration = normalizeRoundtableRegistration({
      clientMeta: { action: 'landing_roundtable_registration' }, companyName: 'Công ty Thử nghiệm', email, fullName: 'Khách Thử Nghiệm', phone: '0901234567', position: 'CEO', ...extra,
    }, `dbtest:${randomUUID()}`)
    return roundtable.createRegistration(registration, meta)
  }

  async function submit(email: string, options: { language?: 'en' | 'vi'; roundtable?: boolean; sourceCode?: string | null } = {}) {
    const submission = normalizeSurveySubmission({
      answers: surveyAnswers(),
      language: options.language ?? 'vi',
      participant: { companyName: 'Công ty Thử nghiệm', email, fullName: 'Người Thử Nghiệm', phone: '0901234567', position: 'CEO' },
      privacyConsent: 'yes',
      ...(options.roundtable ? { roundtableRegistration: { email, fullName: 'Người Thử Nghiệm', registered: true } } : {}),
      sourceCode: options.sourceCode ?? null,
      submissionStatus: 'full_private_report',
      surveyVersion: QUARTER,
    }, `dbtest:${randomUUID()}`)
    return new PgSurveyRepository(db.pool).createSubmission(submission, meta, null)
  }

  async function storedRegistration(id: string) {
    const result = await db.pool.query<RegistrationRow>(
      'SELECT survey_source_id, language, submission_id FROM public.cwi_roundtable_registrations WHERE id = $1',
      [id],
    )
    return result.rows[0]!
  }

  function listPage(filters: { search: string; sourceId?: string | 'none' }) {
    return admin.listRoundtableRegistrationsPage({ before: null, beforeId: null, limit: 10, linkStatus: null, quarter: QUARTER, ...filters })
  }

  it('credits a landing registration to the source and language of its link, and lists and exports it', async () => {
    const source = await createSource('landing')
    const email = emailFor('landing')
    const created = await register(email, { language: 'en', sourceCode: source.code.toUpperCase() })

    expect(await storedRegistration(created.id)).toEqual({ language: 'en', submission_id: null, survey_source_id: source.id })
    const page = await listPage({ search: email, sourceId: source.id })
    expect(page.items.map((item) => item.id)).toEqual([created.id])
    expect(page.items[0]).toMatchObject({ invitationSource: { id: source.id, name: source.name }, language: 'en' })
    expect((await listPage({ search: email, sourceId: 'none' })).items).toHaveLength(0)
    expect((await admin.getRoundtableRegistration(created.id)).clientMeta).toMatchObject({ surveySourceCode: source.code })

    const exports = new PgExportRepository(db.pool)
    const exported = await exports.listRoundtableBatch({ search: email, sourceId: source.id }, new Date(Date.now() + 60_000), null, 10)
    expect(exported.rows.map((row) => [row.id, row.survey_source_name])).toEqual([[created.id, source.name]])
    expect((await exports.listRoundtableBatch({ search: email, sourceId: 'none' }, new Date(Date.now() + 60_000), null, 10)).rows).toHaveLength(0)
    // Webinar rows go through the same SQL and never have a source.
    expect((await exports.listWebinarBatch({}, new Date(Date.now() + 60_000), null, 1)).rows.every((row) => row.survey_source_name === null)).toBe(true)
  })

  it('gives no credit to a disabled or unknown source and keeps the first source on a re-registration', async () => {
    const disabled = await createSource('off', false)
    const first = await createSource('first')
    const second = await createSource('second')

    const offEmail = emailFor('off')
    const off = await register(offEmail, { language: 'vi', sourceCode: disabled.code })
    expect(await storedRegistration(off.id)).toMatchObject({ language: 'vi', survey_source_id: null })
    const unknown = await register(emailFor('unknown'), { sourceCode: `nope-${run}` })
    expect(await storedRegistration(unknown.id)).toMatchObject({ language: null, survey_source_id: null })

    const email = emailFor('again')
    const original = await register(email, { language: 'vi', sourceCode: first.code })
    const again = await register(email, { language: 'en', sourceCode: second.code })
    expect(again).toMatchObject({ deduplicated: true, id: original.id })
    expect(await storedRegistration(original.id)).toMatchObject({ language: 'vi', survey_source_id: first.id })
  })

  it('inherits the source and language of the survey it is linked to, without overwriting its own', async () => {
    const source = await createSource('survey')
    const other = await createSource('other')

    // Registered first without a source or language, then the survey arrives with a source.
    const plainEmail = emailFor('plain')
    const plain = await register(plainEmail)
    const plainSubmission = await submit(plainEmail, { language: 'en', sourceCode: source.code })
    expect(await storedRegistration(plain.id)).toEqual({ language: 'en', submission_id: plainSubmission.id, survey_source_id: source.id })

    // Registered with its own source: the survey's source never replaces it.
    const ownEmail = emailFor('own')
    const own = await register(ownEmail, { language: 'vi', sourceCode: other.code })
    await submit(ownEmail, { language: 'en', sourceCode: source.code })
    expect(await storedRegistration(own.id)).toMatchObject({ language: 'vi', survey_source_id: other.id })

    // Registered at the end of the survey (after it was sent) with no remembered code.
    const endEmail = emailFor('end')
    const endSubmission = await submit(endEmail, { language: 'en', sourceCode: source.code })
    const end = await register(endEmail)
    expect(await storedRegistration(end.id)).toEqual({ language: 'en', submission_id: endSubmission.id, survey_source_id: source.id })

    // Registered inside the survey payload (older pages).
    const inlineEmail = emailFor('inline')
    const inline = await submit(inlineEmail, { language: 'en', roundtable: true, sourceCode: source.code })
    const inlineRow = await db.pool.query<RegistrationRow>(
      'SELECT survey_source_id, language, submission_id FROM public.cwi_roundtable_registrations WHERE email = $1',
      [inlineEmail],
    )
    expect(inlineRow.rows).toEqual([{ language: 'en', submission_id: inline.id, survey_source_id: source.id }])
  })

  it('counts registrations per source, quarter and form language, and blocks deleting a source that has any', async () => {
    const source = await createSource('count')
    const before = await sources.list(QUARTER)

    await register(emailFor('c1'), { language: 'en', sourceCode: source.code })
    await register(emailFor('c2'), { language: 'vi', sourceCode: source.code })
    await register(emailFor('c3'), { language: 'vi', sourceCode: source.code })
    // Another quarter: counted in its own quarter and the total.
    const older = await register(emailFor('c4'), { language: 'vi', sourceCode: source.code })
    await db.pool.query("UPDATE public.cwi_roundtable_registrations SET quarter = '2026Q3' WHERE id = $1", [older.id])
    await register(emailFor('c5'), { language: 'en' })

    const list = await sources.list(QUARTER)
    const item = list.items.find((entry) => entry.id === source.id)!
    expect(item.roundtableCountsByQuarter).toEqual({ '2026Q3': { en: 0, total: 1, vi: 1 }, [QUARTER]: { en: 1, total: 3, vi: 2 } })
    expect(item.totalRoundtableCount).toBe(4)
    expect(item.totalSubmissionCount).toBe(0)
    const unattributedBefore = before.unattributedRoundtableByQuarter[QUARTER] ?? { en: 0, total: 0, vi: 0 }
    expect(list.unattributedRoundtableByQuarter[QUARTER]).toEqual({ en: unattributedBefore.en + 1, total: unattributedBefore.total + 1, vi: unattributedBefore.vi })

    await expect(sources.delete(source.id, actor)).rejects.toMatchObject({ code: 'survey_source_in_use', statusCode: 409 })
    const unused = await createSource('unused')
    await expect(sources.delete(unused.id, actor)).resolves.toBeUndefined()
  })
})

describe('Roundtable sources database test guard', () => {
  it('reports whether the local database was reachable', () => {
    console.info(reachable ? 'local database reachable: suite ran' : 'local database NOT reachable: suite skipped')
    expect(typeof reachable).toBe('boolean')
  })
})
