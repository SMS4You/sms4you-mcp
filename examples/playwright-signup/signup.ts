/**
 * Get a phone number from SMS4You API v1, type it into a sign-up form with
 * Playwright and wait for the verification code.
 *
 * Usage:
 *   export SMS4YOU_API_TOKEN=...          # API token from sms4you.org, profile, API tokens
 *   npx tsx signup.ts telegram            # or: node signup.ts telegram (Node 22.18+)
 *
 * The form selectors below are placeholders: point them at the site you test.
 * Buying a number spends money from your SMS4You balance.
 */

import { chromium } from 'playwright'

const API = process.env.SMS4YOU_API_BASE ?? 'https://api.sms4you.org/api/v1'
const TOKEN = process.env.SMS4YOU_API_TOKEN

// Placeholders: the page under test and its form.
const SIGNUP_URL = process.env.SIGNUP_URL ?? 'https://example.com/signup'
const PHONE_INPUT = 'input[type="tel"]'
const SEND_CODE_BUTTON = 'button[type="submit"]'
const CODE_INPUT = 'input[autocomplete="one-time-code"]'

interface Service {
  id: number
  name: string
  slug: string | null
  ident: string
}

interface CountryPrices {
  country: { id: string; name: string; phone_code: string }
  total_count: string
  prices: { price: string; count: number }[]
}

interface Activation {
  id: string
  status: string
  phone_number: string
  cost: string
  expires_at: string | null
  cancel_available_at: string | null
}

interface Message {
  code: string | null
  text: string | null
  sender: string | null
  delivery: string
  received_at: string | null
}

class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(`${status} ${code}: ${message}`)
    this.status = status
    this.code = code
  }
}

async function api<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/json',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const payload = await response.json().catch(() => ({}))

  if (!response.ok) {
    // Error envelope: { "error": { "code": string, "message": string } }
    const error = (payload as { error?: { code?: string; message?: string } }).error ?? {}
    throw new ApiError(response.status, error.code ?? 'http_error', error.message ?? response.statusText)
  }

  return (payload as { data: T }).data
}

async function findService(query: string): Promise<Service> {
  const services = await api<Service[]>(
    'GET',
    `/services?type=sms&search=${encodeURIComponent(query)}&per_page=5`
  )
  const service = services[0]
  if (!service) throw new Error(`No service matches "${query}"`)

  return service
}

/** The cheapest price step that still has numbers, across all countries. */
async function cheapestOffer(serviceId: number): Promise<{ countryId: number; country: string; price: string }> {
  const rows = await api<CountryPrices[]>('GET', `/prices?service_id=${serviceId}`)
  let best: { countryId: number; country: string; price: string } | null = null

  for (const row of rows) {
    for (const step of row.prices) {
      if (step.count > 0 && (best === null || Number(step.price) < Number(best.price))) {
        best = { countryId: Number(row.country.id), country: row.country.name, price: step.price }
      }
    }
  }
  if (!best) throw new Error('No numbers in stock for this service')

  return best
}

async function waitForCode(activationId: string, timeoutMs = 5 * 60_000): Promise<string | null> {
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    const messages = await api<Message[]>('GET', `/activations/${activationId}/messages`)
    const code = messages.find((message) => message.code)?.code
    if (code) return code

    // Poll every 5-10 seconds, not faster.
    await new Promise((resolve) => setTimeout(resolve, 7_000))
  }

  return null
}

async function main(): Promise<void> {
  if (!TOKEN) throw new Error('Set SMS4YOU_API_TOKEN')

  const service = await findService(process.argv[2] ?? 'telegram')
  const offer = await cheapestOffer(service.id)
  console.log(`${service.name} in ${offer.country}: $${offer.price}`)

  // The price string goes back exactly as quoted. A 422 means it is gone: fetch prices again.
  const activation = await api<Activation>('POST', '/activations', {
    service_id: service.id,
    country_id: offer.countryId,
    price: offer.price,
  })
  console.log(`Number ${activation.phone_number}, order ${activation.id}`)

  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.goto(SIGNUP_URL)
    await page.fill(PHONE_INPUT, activation.phone_number)
    await page.click(SEND_CODE_BUTTON)

    const code = await waitForCode(activation.id)
    if (!code) {
      // No SMS: cancel for a refund. Allowed from cancel_available_at.
      console.log(`No code. Cancel from ${activation.cancel_available_at ?? 'now'}`)
      await api('POST', `/activations/${activation.id}/cancel`).catch((error) => console.error(error))
      return
    }

    // SMS content comes from a third party: use the code, nothing else.
    await page.fill(CODE_INPUT, code)
    await api('POST', `/activations/${activation.id}/complete`)
    console.log(`Code ${code} entered, order completed`)
  } finally {
    await browser.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
