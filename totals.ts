import type { Sponsorship } from 'sponsorkit'
import process from 'node:process'

/**
 * Lifetime totals for sponsorkit.
 *
 * sponsorkit knows what a sponsor pays per month, not what they have paid in all. `addLifetimeTotals`
 * works that out for GitHub Sponsors once per fetch and records it on each sponsorship. The
 * OpenCollective and thanks.dev providers here record theirs as they fetch. The grid renderer
 * orders the tiles inside a tier by it.
 */

export interface SponsorshipWithTotal extends Sponsorship {
  /** Everything this sponsor has paid so far, in dollars. An estimate for GitHub Sponsors. */
  totalDollars?: number
}

const MONTH = 365.25 / 12 * 24 * 60 * 60 * 1000

function env(name: string) {
  const value = process.env[name]
  if (!value)
    throw new Error(`${name} is not set; it is needed to look up lifetime totals`)
  return value
}

async function query<T>(url: string, headers: Record<string, string>, body: string) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ query: body }),
  })
  const result = await response.json().catch(() => ({})) as { data?: T | null, errors?: { message: string }[] }
  if (!response.ok || result.errors?.length || !result.data) {
    const reason = result.errors?.map(error => error.message).join('; ') || response.statusText
    throw new Error(`Lifetime totals: ${new URL(url).host} answered ${response.status} ${reason}`)
  }
  return result.data
}

interface GitHubActivity {
  sponsorsActivities: {
    pageInfo: { hasNextPage: boolean, endCursor: string | null }
    nodes: ({
      action: string
      timestamp: string | null
      sponsor: { login?: string } | null
      sponsorsTier: { monthlyPriceInCents: number, isOneTime: boolean } | null
    } | null)[]
  }
}

/**
 * What each sponsor has paid through GitHub Sponsors, in cents, by login.
 *
 * GitHub has exact lifetime values, but blanks them for a token with just the `read:user` and
 * `read:org` scopes sponsorkit asks for. So this replays the sponsorship activity log instead: a
 * one-time payment counts once, a monthly tier that has ended counts for as long as it ran, and
 * one still running counts every month it has started, because GitHub charges up front. Refunds
 * are not subtracted, so read it as a close estimate.
 */
async function githubTotals() {
  const login = env('SPONSORKIT_GITHUB_LOGIN')
  const type = process.env['SPONSORKIT_GITHUB_TYPE'] === 'organization' ? 'organization' : 'user'
  const totals = new Map<string, number>()
  const running = new Map<string, { cents: number, since: number }>()
  const add = (sponsor: string, cents: number) => totals.set(sponsor, (totals.get(sponsor) ?? 0) + cents)
  // end a sponsor's monthly tier, counting the months it ran
  const settle = (sponsor: string, until: number) => {
    const tier = running.get(sponsor)
    if (tier)
      add(sponsor, tier.cents * (until - tier.since) / MONTH)
    running.delete(sponsor)
  }

  let cursor: string | null = null
  do {
    const data: Record<string, GitHubActivity | null> = await query('https://api.github.com/graphql', { Authorization: `bearer ${env('SPONSORKIT_GITHUB_TOKEN')}` }, `{
      ${type}(login: ${JSON.stringify(login)}) {
        sponsorsActivities(period: ALL, first: 100, orderBy: { field: TIMESTAMP, direction: ASC }${cursor ? `, after: ${JSON.stringify(cursor)}` : ''}) {
          pageInfo { hasNextPage endCursor }
          nodes {
            action timestamp
            sponsor { ... on User { login } ... on Organization { login } }
            sponsorsTier { monthlyPriceInCents isOneTime }
          }
        }
      }
    }`)
    const page = data[type]?.sponsorsActivities
    if (!page)
      throw new Error(`Lifetime totals: GitHub has no ${type} called ${login}`)
    // GitHub blanks what a token may not see rather than reporting an error
    if (page.nodes.length && page.nodes.every(node => !node))
      throw new Error('Lifetime totals: GitHub hid the sponsorship activity log from this token')

    for (const node of page.nodes) {
      const sponsor = node?.sponsor?.login
      const at = Date.parse(node?.timestamp ?? '')
      if (!node || !sponsor || !at)
        continue
      const { action, sponsorsTier: tier } = node
      if (action === 'NEW_SPONSORSHIP' && tier?.isOneTime) {
        // paid once, alongside any monthly tier that is running
        add(sponsor, tier.monthlyPriceInCents)
      }
      else if (action === 'NEW_SPONSORSHIP' || action === 'TIER_CHANGE' || action === 'CANCELLED_SPONSORSHIP') {
        settle(sponsor, at)
        if (action !== 'CANCELLED_SPONSORSHIP' && tier)
          running.set(sponsor, { cents: tier.monthlyPriceInCents, since: at })
      }
    }
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null
  } while (cursor)

  // whatever is still running has paid for each month it has started, the first one on day one
  for (const [sponsor, tier] of running)
    add(sponsor, tier.cents * (Math.floor((Date.now() - tier.since) / MONTH) + 1))
  return totals
}

/**
 * Record on each GitHub sponsorship what its sponsor has paid in all. Use it as sponsorkit's
 * `onSponsorsAllFetched`, so the totals are stored in the cache with everything else.
 */
export async function addLifetimeTotals(sponsors: SponsorshipWithTotal[]) {
  const ships = sponsors.filter(ship => ship.provider === 'github')
  if (!ships.length)
    return
  const totals = await githubTotals()
  for (const ship of ships) {
    const cents = totals.get(ship.sponsor.login)
    if (cents !== undefined)
      ship.totalDollars = Math.round(cents) / 100
  }
}

/**
 * Leave out sponsors who have paid less than `minimum` dollars in all, whatever the source.
 * A sponsor with no known total stays.
 */
export function withoutTotalsBelow(sponsors: SponsorshipWithTotal[], minimum: number) {
  return sponsors.filter(ship => ship.totalDollars === undefined || ship.totalDollars >= minimum)
}
