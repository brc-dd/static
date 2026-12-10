import type { Provider, Sponsor } from 'sponsorkit'
import type { SponsorshipWithTotal } from './totals.ts'

/**
 * OpenCollective for sponsorkit, in place of its built-in provider.
 *
 * The built-in provider keeps only the latest payment from each account, so nothing after it can
 * say that one payment in particular was someone else's money. This one works from the whole list
 * of payments. A payment named in `forwarded` counts for the account it is listed under, and every
 * other payment counts for the account that made it.
 *
 * It also keeps a sender current through the month after its latest payment, where the built-in
 * provider stops at the end of the month it paid in. Someone who pays every month then stays
 * current between one payment and the next.
 */

export interface OpenCollectiveOptions {
  /**
   * Payments that one account passed on for another: transaction ids, listed under the slug of
   * the account the money was really from. A payment that is not listed stays with its sender.
   */
  forwarded?: Record<string, string[]>
}

/** What is asked about an account, the same as the built-in provider asks. */
const ACCOUNT = 'slug name type isIncognito imageUrl(height: 460, format: png) socialLinks { type url }'

interface Account {
  slug: string
  name: string | null
  type: string
  isIncognito: boolean | null
  imageUrl: string | null
  socialLinks: { type: string, url: string }[] | null
}

interface Payment {
  id: string
  createdAt: string
  amount: { value: number | null }
  fromAccount: Account | null
}

/** The kinds of link the built-in provider takes for a sponsor's address. The first one listed is used. */
const ADDRESSES = new Set(['WEBSITE', 'GITHUB', 'GITLAB', 'TWITTER', 'FACEBOOK', 'YOUTUBE', 'INSTAGRAM', 'LINKEDIN', 'DISCORD', 'TUMBLR'])

/** The calendar month a date falls in: `2026-11`. */
const monthOf = (date: Date) => date.toISOString().slice(0, 7)

async function ask<T>(key: string, query: string) {
  const response = await fetch('https://api.opencollective.com/graphql/v2', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Api-Key': key },
    body: JSON.stringify({ query }),
  })
  const result = await response.json().catch(() => ({})) as { data?: T | null, errors?: { message: string }[] }
  if (!response.ok || result.errors?.length || !result.data) {
    const reason = result.errors?.map(error => error.message).join('; ') || response.statusText
    throw new Error(`OpenCollective answered ${response.status} ${reason}`)
  }
  return result.data
}

async function describe(key: string, slug: string) {
  const { account } = await ask<{ account: Account | null }>(key, `{ account(slug: ${JSON.stringify(slug)}) { ${ACCOUNT} } }`)
  if (!account)
    throw new Error(`OpenCollective has no account called ${slug}`)
  return account
}

function toSponsor(account: Account): Sponsor {
  const links = account.socialLinks ?? []
  const address = links.find(link => ADDRESSES.has(link.type))?.url
  const github = links.find(link => link.type === 'GITHUB')?.url.match(/github\.com\/([^/]+)/)?.[1]
  return {
    type: account.type === 'INDIVIDUAL' ? 'User' : 'Organization',
    login: account.slug,
    name: account.name || account.slug,
    avatarUrl: account.imageUrl ?? '',
    linkUrl: `https://opencollective.com/${account.slug}`,
    ...(address ? { websiteUrl: address } : {}),
    socialLogins: { ...(github ? { github } : {}), opencollective: account.slug },
  }
}

/** Lists everyone who has paid this account through OpenCollective. Add it to sponsorkit's `providers`. */
export function openCollective(options: OpenCollectiveOptions = {}): Provider {
  return {
    name: 'opencollective',
    async fetchSponsors(config) {
      const { key, slug } = config.opencollective ?? {}
      if (!key || !slug)
        throw new Error('OpenCollective: the API key and the slug of the account that is paid are both needed')

      const payments: Payment[] = []
      for (let more = true; more;) {
        const data = await ask<{ account: { transactions: { totalCount: number, nodes: Payment[] } } | null }>(key, `{
          account(slug: ${JSON.stringify(slug)}) {
            transactions(limit: 1000, offset: ${payments.length}, type: CREDIT) {
              totalCount
              nodes { id createdAt amount { value } fromAccount { ${ACCOUNT} } }
            }
          }
        }`)
        const page = data.account?.transactions
        if (!page)
          throw new Error(`OpenCollective has no account called ${slug}`)
        payments.push(...page.nodes)
        more = page.nodes.length > 0 && payments.length < page.totalCount
      }

      const origin = new Map<string, string>()
      for (const [from, ids] of Object.entries(options.forwarded ?? {})) {
        for (const id of ids) {
          // a mistyped id would quietly leave the payment with its sender
          if (!payments.some(payment => payment.id === id))
            throw new Error(`OpenCollective: no payment has the id ${id}, listed as forwarded for ${from}`)
          origin.set(id, from)
        }
      }

      const paid = new Map<string, { account?: Account, payments: Payment[] }>()
      for (const payment of payments) {
        const sender = payment.fromAccount
        const from = origin.get(payment.id) ?? sender?.slug
        // what GitHub Sponsors pays out through OpenCollective is already counted on GitHub
        if (!from || from === 'github-sponsors')
          continue
        const group = paid.get(from) ?? { payments: [] }
        paid.set(from, group)
        group.payments.push(payment)
        if (sender?.slug === from)
          group.account = sender
      }

      // a payment keeps its sender current until the next month's would be due
      const now = new Date()
      const current = [monthOf(now), monthOf(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1)))]

      const ships: SponsorshipWithTotal[] = []
      for (const [from, group] of paid) {
        const own = group.payments.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        const first = own[0]
        const last = own.at(-1)
        if (!first || !last)
          continue
        // an account that has only ever paid through others is not described in the list
        const account = group.account ?? await describe(key, from)
        ships.push({
          sponsor: toSponsor(account),
          // the latest payment sets the tier, and nothing lately makes them a past sponsor
          monthlyDollars: current.includes(last.createdAt.slice(0, 7)) ? last.amount.value ?? 0 : -1,
          totalDollars: Math.round(own.reduce((sum, payment) => sum + (payment.amount.value ?? 0), 0) * 100) / 100,
          createdAt: first.createdAt,
          privacyLevel: account.isIncognito ? 'PRIVATE' : 'PUBLIC',
          isOneTime: false,
          raw: own,
        })
      }
      return ships
    },
  }
}
