import { delay, HttpResponse, type PathParams } from 'msw'
import type { Role } from '@/modules/auth/types'
import type { Paged, SortOrder } from '@/shared/api/types'
import { db } from '../db/store'
import type { OrgRecord, UserRecord } from '../db/types'
import { isUserBlocked } from './userFlags'

export interface MockContext {
  user: UserRecord
  org: OrgRecord | null
  role: Role
  isDemo: boolean
}

export function problem(status: number, title: string, detail?: string) {
  return HttpResponse.json({ type: `https://httpstatuses.io/${status}`, title, status, detail }, { status })
}

/** Ошибка тела запроса: превращается в 400/422 вместо 500 (см. handleBodyErrors) */
export class BodyError extends Error {
  constructor(
    public status: 400 | 422,
    public title: string,
    public errors?: { field: string; message: string }[],
  ) {
    super(title)
  }
}

/** Безопасное чтение JSON: пустое/битое тело или не объект → 400 */
export async function readJson(request: Request): Promise<unknown> {
  const text = await request.text().catch(() => '')
  // Как реальный API: пустое тело трактуется как {}
  if (!text.trim()) return {}
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new BodyError(400, 'Некорректный JSON в теле запроса')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BodyError(400, 'Тело запроса должно быть JSON-объектом')
  }
  return value
}


/** BodyError → 400/422; TypeError из-за отсутствующих полей ({}-тело) → 422, а не 500 */
export async function handleBodyErrors(run: () => Response | Promise<Response>): Promise<Response> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof BodyError) {
      const detail = error.errors?.map((e) => (e.field ? `${e.field}: ${e.message}` : e.message)).join('; ')
      return HttpResponse.json(
        { type: `https://httpstatuses.io/${error.status}`, title: error.title, status: error.status, detail, errors: error.errors },
        { status: error.status },
      )
    }
    if (error instanceof TypeError) return problem(422, 'Некорректные данные запроса', 'Не хватает обязательных полей.')
    throw error
  }
}

const TOKEN_PREFIX = 'mock.'

export const tokenFor = (userId: string, isDemo = false) =>
  isDemo ? `${TOKEN_PREFIX}demo:${userId}` : `${TOKEN_PREFIX}${userId}`

function parseMockToken(token: string): { userId: string; isDemo: boolean } | null {
  if (!token.startsWith(TOKEN_PREFIX)) return null
  const rest = token.slice(TOKEN_PREFIX.length)
  if (rest.startsWith('demo:')) return { userId: rest.slice(5), isDemo: true }
  return { userId: rest, isDemo: false }
}

/** Стоп-лист мутаций для демо-токена (SPEC §2.3), путь без префикса /api */
const DEMO_STOP: RegExp[] = [
  /^POST \/admin\/organizations\/[^/]+\/(approve|reject|block|unblock)$/,
  /^POST \/admin\/users\/[^/]+\/(reset-password|block|unblock)$/,
  /^POST \/admin\/references$/,
  /^POST \/admin\/references\/[^/]+\/toggle$/,
  /^POST \/integrations\/[^/]+\/(connect|disconnect|sync)$/,
  /^PUT \/integrations\/[^/]+$/,
  /^PUT \/settings\/profile$/,
  /^POST \/settings\/team\/invite$/,
  /^POST \/settings\/team\/[^/]+\/revoke$/,
  /^POST \/fc\/client-requests\/[^/]+\/[^/]+$/,
  /^POST \/seller\/fulfillments\/[^/]+\/connect$/,
  /^PUT \/billing\/tariffs\/[^/]+$/,
  /^POST \/warehouses\/[^/]+\/(zones|locations)$/,
  /^PUT \/staff\/[^/]+$/,
  /^POST \/staff\/[^/]+\/shifts$/,
  /^POST \/catalog\/products\/[^/]+\/archive$/,
  /^POST \/analytics\/slotting\/apply$/,
  /^POST \/stock\/writeoff$/,
  /^POST \/tasks\/[^/]+\/cancel$/,
  /^POST \/admin\/demo\/reset$/,
]

export function isDemoStopped(method: string, pathname: string) {
  const path = pathname.replace(/^\/api/, '') || pathname
  const key = `${method.toUpperCase()} ${path.replace(/\/+$/, '')}`
  return DEMO_STOP.some((re) => re.test(key))
}

export function resolveContext(request: Request): MockContext | Response {
  const header = request.headers.get('Authorization') ?? ''
  const token = header.replace(/^Bearer\s+/i, '')
  const parsed = parseMockToken(token)
  const user = parsed ? db.data.users.find((candidate) => candidate.id === parsed.userId) : undefined
  if (!user) return problem(401, 'Требуется авторизация')
  if (isUserBlocked(user.id))
    return problem(401, 'Учётная запись заблокирована', 'Обратитесь к администратору платформы.')
  if (user.isPlatformAdmin) return { user, org: null, role: 'platform_admin', isDemo: parsed!.isDemo }

  const organizationId = request.headers.get('X-Organization-Id')
  const membership =
    user.memberships.find((m) => m.organizationId === organizationId) ?? user.memberships[0]
  if (!membership) return problem(403, 'Нет доступа к организации')
  const org = db.data.organizations.find((o) => o.id === membership.organizationId) ?? null
  return { user, org, role: membership.role, isDemo: parsed!.isDemo }
}

export const latency = () => delay(150 + Math.random() * 300)

interface ResolverArgs {
  request: Request
  params: PathParams
  ctx: MockContext
  url: URL
}

export function withAuth(
  resolver: (args: ResolverArgs) => Response | Promise<Response>,
  options: { allowInactive?: boolean; roles?: Role[] } = {},
) {
  return async ({ request, params }: { request: Request; params: PathParams }) => {
    await latency()
    const ctx = resolveContext(request)
    if (ctx instanceof Response) return ctx
    if (ctx.org && ctx.org.status !== 'active' && !options.allowInactive) {
      return problem(403, 'Организация не активна', 'Доступ откроется после проверки администратором.')
    }
    if (options.roles && !options.roles.includes(ctx.role)) return problem(403, 'Недостаточно прав')
    const url = new URL(request.url)
    return handleBodyErrors(() => resolver({ request, params, ctx, url }))
  }
}

export function param(params: PathParams, name: string): string {
  const value = params[name]
  return Array.isArray(value) ? String(value[0]) : String(value ?? '')
}

export interface ListParams {
  page: number
  pageSize: number
  search: string
  sortField?: string
  sortOrder: SortOrder
}

export function listParams(url: URL, defaults: { sortField?: string; sortOrder?: SortOrder } = {}): ListParams {
  const get = (key: string) => url.searchParams.get(key) ?? undefined
  return {
    page: Math.max(1, Number(get('page') ?? 1) || 1),
    pageSize: Math.min(200, Math.max(1, Number(get('pageSize') ?? 25) || 25)),
    search: (get('search') ?? '').trim().toLowerCase(),
    sortField: get('sortField') ?? defaults.sortField,
    sortOrder: (get('sortOrder') as SortOrder | undefined) ?? defaults.sortOrder ?? 'desc',
  }
}

export function paginate<T>(items: T[], page: number, pageSize: number): Paged<T> {
  return {
    items: items.slice((page - 1) * pageSize, page * pageSize),
    total: items.length,
    page,
    pageSize,
  }
}

export function sortItems<T>(items: T[], field: string | undefined, order: SortOrder): T[] {
  if (!field) return items
  const direction = order === 'asc' ? 1 : -1
  return [...items].sort((a, b) => {
    const left = (a as Record<string, unknown>)[field]
    const right = (b as Record<string, unknown>)[field]
    if (left === right) return 0
    if (left === undefined || left === null) return 1
    if (right === undefined || right === null) return -1
    if (typeof left === 'number' && typeof right === 'number') return (left - right) * direction
    return String(left).localeCompare(String(right), 'ru') * direction
  })
}

export function countBy<T, K extends string>(items: T[], key: (item: T) => K): Partial<Record<K, number>> {
  const result: Partial<Record<K, number>> = {}
  for (const item of items) {
    const k = key(item)
    result[k] = (result[k] ?? 0) + 1
  }
  return result
}
